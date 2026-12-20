// Pipelines between meshes on a local DHT: stages lend memory through
// tunnels over the mesh connection, with fake engines whose "RPC server"
// answers every byte XOR its key.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { FakeEngine, fakeModel, MiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, once, collect, failure, dial, xor, tcpTransport } from './helpers/net.js'
import { DEFAULTS as PIPELINE_DEFAULTS } from '../lib/pipeline.js'
import { MeshError, newId } from '../lib/router.js'
import { TYPES } from '../lib/protocol.js'

let net
before(async () => { net = await testnet(27530) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]

// A head that cannot hold the model alone and two stages that lend: the
// model needs about 994 MiB with every device's reserve, the three hold it.
// Round trips on a busy machine can pass the 25 ms stage bound; latency is
// the scheduler's tests' business, not these.
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

async function cluster (t, { head = {}, one = {}, two = {} } = {}) {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 700 * MiB, ...head }) })
  const s1 = await createMesh(t, net.bootstrap, { name: 'One', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x11, ...one }) })
  const s2 = await createMesh(t, net.bootstrap, { name: 'Two', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x22, ...two }) })
  t.after(() => Promise.all([h, s1, s2].map((m) => m.engine.close())))
  await link([h, s1, s2])
  return { model, h, s1, s2 }
}

function stagesFor (h, s1, s2) {
  return [
    { id: s1.id, start: 0, end: 3, layers: 3, bytes: 300 * MiB, head: false },
    { id: s2.id, start: 3, end: 5, layers: 2, bytes: 250 * MiB, head: false },
    { id: h.id, start: 5, end: 8, layers: 3, bytes: 400 * MiB, head: true }
  ]
}

test('two stages lend their memory, and the tunnels carry bytes both ways', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())

  assert.equal(opened.endpoints.length, 2)
  assert.deepEqual(opened.split, [3, 2, 3])
  assert.equal(opened.head, 2)
  assert.deepEqual(opened.peers, [s1.id, s2.id])
  // Each stage started its server with the budget it was asked for.
  assert.equal(s1.engine.stages.length, 1)
  assert.equal(s1.engine.stages[0].budget, 300 * MiB)
  assert.equal(s2.engine.stages[0].budget, 250 * MiB)

  const [one, two] = await Promise.all(opened.endpoints.map((e) => dial(Number(e.split(':')[1]))))
  t.after(() => { one.socket.destroy(); two.socket.destroy() })
  one.socket.write('hello one')
  two.socket.write('hello two')
  assert.deepEqual(await one.read(9), xor(Buffer.from('hello one'), 0x11))
  assert.deepEqual(await two.read(9), xor(Buffer.from('hello two'), 0x22))

  // A second connection to one endpoint is its own tunnel.
  const again = await dial(Number(opened.endpoints[0].split(':')[1]))
  t.after(() => again.socket.destroy())
  again.socket.write('and again')
  assert.deepEqual(await again.read(9), xor(Buffer.from('and again'), 0x11))
  assert.equal(s1.engine.stages[0].connections, 2)
})

test('64 MiB through a tunnel never has more than the window in flight', async (t) => {
  // The stage reads slowly, so the head runs into the window.
  const { model, h, s1, s2 } = await cluster(t, { one: { stageReadDelay: 1 } })
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  const closed = { head: [], stage: [] }
  h.pipelines.on('tunnel-close', (tunnel) => closed.head.push(tunnel))
  s1.pipelines.on('tunnel-close', (tunnel) => closed.stage.push(tunnel))

  const size = 64 * MiB
  const data = randomBytes(size)
  const expected = createHash('sha256').update(xor(data, 0x11)).digest('hex')
  const client = await dial(Number(opened.endpoints[0].split(':')[1]))
  t.after(() => client.socket.destroy())
  client.socket.write(data)
  const received = await client.read(size, 60_000)
  assert.equal(createHash('sha256').update(received).digest('hex'), expected)

  client.socket.destroy()
  await waitFor(() => closed.head.length === 1 && closed.stage.length === 1, { what: 'both ends of the tunnel to close' })
  const { window, chunk } = PIPELINE_DEFAULTS
  const [head] = closed.head
  const [stage] = closed.stage
  assert.ok(head.pauses > 0, 'the head waited for acks')
  assert.ok(head.maxInflight <= window + chunk, `head had ${head.maxInflight} bytes in flight`)
  assert.ok(stage.maxInflight <= window + chunk, `stage had ${stage.maxInflight} bytes in flight`)
  assert.equal(s1.engine.stages[0].bytes, size)
})

test('small messages back and forth are acknowledged together, not one ack for each', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  // Every ack either end sends, and the bytes it names.
  const acks = { count: 0, bytes: 0 }
  for (const mesh of [h, s1]) {
    // A round trip here takes longer than the 20 ms on a slow computer, and
    // on Windows, whose timers tick in steps of about 15 ms: then each ack
    // goes before the next message comes, as it should. The test asks that
    // acks wait for more, not how fast this computer is.
    mesh.pipelines.opts.ackDelay = 250
    const send = mesh.pipelines.send
    mesh.pipelines.send = (peerId, type, json, raw, conn) => {
      if (type === TYPES.TUNNEL_ACK) { acks.count++; acks.bytes += json.bytes }
      return send(peerId, type, json, raw, conn)
    }
  }
  const tunnels = () => [...h.pipelines.tunnels.values(), ...s1.pipelines.tunnels.values()]

  // As llama.cpp's RPC talks to a stage: a small message, its answer, the
  // next one. 300 of them are 600 writes; an ack for each was 600 frames
  // more.
  const client = await dial(Number(opened.endpoints[0].split(':')[1]))
  t.after(() => client.socket.destroy())
  const message = Buffer.alloc(48, 7)
  for (let i = 1; i <= 300; i++) {
    client.socket.write(message)
    await waitFor(() => client.length >= i * 48, { interval: 1, what: `answer ${i}` })
  }
  assert.deepEqual(client.received(), xor(Buffer.alloc(300 * 48, 7), 0x11))
  assert.ok(acks.count < 150, `${acks.count} acks for 600 small writes`)
  // Every byte is acknowledged in the end: nothing stays counted in flight.
  await waitFor(() => acks.bytes === 600 * 48 && tunnels().every((tunnel) => tunnel.inflight === 0 && tunnel.unacked === 0), { what: 'the last bytes to be acknowledged' })
  assert.equal(tunnels().length, 2)

  // A large transfer is acknowledged as it goes, long before the delay: an
  // ack for at most every ackBytes and a chunk, none larger than a frame.
  const { ackBytes, chunk } = PIPELINE_DEFAULTS
  const before = { ...acks }
  const large = randomBytes(8 * MiB)
  client.socket.write(large)
  await waitFor(() => client.length >= 300 * 48 + large.byteLength, { timeout: 30_000, what: 'the large answer' })
  assert.ok(client.received().subarray(300 * 48).equals(xor(large, 0x11)))
  await waitFor(() => tunnels().every((tunnel) => tunnel.inflight === 0), { what: 'the transfer to be acknowledged' })
  assert.equal(acks.bytes - before.bytes, 2 * large.byteLength)
  assert.ok(acks.count - before.count >= Math.floor(2 * large.byteLength / (ackBytes + chunk)), `${acks.count - before.count} acks for 16 MiB`)
})

test('a head gets only so many tunnels to a stage at once, however many it asks for', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  const { maxTunnels } = PIPELINE_DEFAULTS
  const port = Number(opened.endpoints[0].split(':')[1])
  // As many as llama.cpp may ever hold all work.
  const clients = []
  for (let i = 0; i < maxTunnels; i++) clients.push(await dial(port))
  t.after(() => { for (const c of clients) c.socket.destroy() })
  for (const c of clients) c.socket.write('ping')
  for (const c of clients) assert.deepEqual(await c.read(4), xor(Buffer.from('ping'), 0x11))
  assert.equal(s1.engine.stages[0].connections, maxTunnels)

  // A head that is not llama.cpp asks for hundreds more, straight over the
  // mesh: each would be a socket to the RPC server and memory held for it.
  const ended = []
  h.private.manager.on('frame', (peer, type, json) => { if (type === TYPES.TUNNEL_END) ended.push(json.tunnel) })
  const asked = Array.from({ length: 300 }, () => newId())
  for (const tunnel of asked) h.router.send(s1.id, TYPES.TUNNEL_OPEN, { tunnel, session: opened.session })
  await waitFor(() => asked.every((id) => ended.includes(id)), { what: 'every one of them to be turned away' })
  assert.equal(s1.pipelines.tunnels.size, maxTunnels)
  assert.equal(s1.engine.stages[0].connections, maxTunnels)

  // One that closes makes room for one more.
  clients[0].socket.destroy()
  await waitFor(() => s1.pipelines.tunnels.size + s1.pipelines.lingering.size < maxTunnels, { what: 'the closed tunnel to go' })
  const again = await dial(port)
  t.after(() => again.socket.destroy())
  again.socket.write('more')
  assert.deepEqual(await again.read(4), xor(Buffer.from('more'), 0x11))

  // A connection past the most, through the head's own port, ends there
  // as a stage that ended its part: said out loud, not left to hang.
  const failed = once(h.pipelines, 'session-failed')
  const extra = await dial(port)
  t.after(() => extra.socket.destroy())
  const [, err] = await failed
  assert.equal(err.code, 'ERR_STAGE_ENDED')
  assert.equal(err.peer, s1.id)
})

test('releasing a session stops the stage servers and closes its ports', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  const client = await dial(Number(opened.endpoints[0].split(':')[1]))
  client.socket.write('x')
  await client.read(1)

  const stopped = Promise.all([once(s1.engine, 'stage-stop'), once(s2.engine, 'stage-stop')])
  opened.close()
  opened.close()
  await stopped
  await client.closed()
  await waitFor(() => s1.pipelines.stages.size === 0 && s2.pipelines.stages.size === 0 && s1.pipelines.tunnels.size === 0)
  await assert.rejects(dial(Number(opened.endpoints[1].split(':')[1])), { code: 'ECONNREFUSED' })
  assert.equal(h.pipelines.heads.size, 0)
  assert.equal(h.pipelines.tunnels.size, 0)
})

test('losing a stage fails the session and releases the others', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  const client = await dial(Number(opened.endpoints[0].split(':')[1]))
  client.socket.write('x')
  await client.read(1)

  const failed = once(h.pipelines, 'session-failed')
  const released = once(s1.engine, 'stage-stop')
  await s2.close()
  const [session, err] = await failed
  assert.equal(session, opened.session)
  assert.equal(err.code, 'ERR_PEER_GONE')
  assert.equal(err.peer, s2.id)
  await released
  await client.closed()
  assert.equal(h.pipelines.heads.size, 0)
})

test('a chat that needs three devices builds the pipeline once and hands llama.cpp the layout', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const built = []
  h.on('pipeline', (info) => built.push(info))

  const plan = h.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.mode, 'pipeline')
  assert.equal(plan.stages.length, 3)
  // A GPU head goes last: it keeps the output layer.
  assert.equal(plan.stages.at(-1).id, h.id)

  const { events, final } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(events[0].route.mode, 'pipeline')
  assert.equal(events[0].route.local, true)
  assert.deepEqual(events[0].route.stages.map((s) => s.name).sort(), ['Head', 'One', 'Two'])
  assert.equal(final.finish_reason, 'stop')
  // Each device of the split: the layers it runs and its part of the model,
  // which together are the whole model.
  const devices = events[0].route.devices
  assert.deepEqual(devices.map((d) => [d.name, d.layers]), plan.stages.map((s) => [s.id === h.id ? 'Head' : s.id === s1.id ? 'One' : 'Two', s.layers]))
  assert.equal(devices.reduce((sum, d) => sum + d.modelBytes, 0), model.plan.totalBytes)
  // The head keeps the input embedding, and as the last stage the output.
  const head = plan.stages.at(-1)
  assert.equal(devices.at(-1).modelBytes, head.layers * model.plan.layerBytes[0] + model.plan.inputBytes + model.plan.outputBytes)
  assert.ok(devices.every((d) => d.bytes >= d.modelBytes))

  const [call] = h.engine.calls
  const layout = call.layout
  assert.equal(layout.rpc.length, 2)
  assert.deepEqual(layout.split, plan.stages.map((s) => s.layers))
  assert.equal(layout.split.reduce((a, b) => a + b, 0), model.layers)
  assert.equal(layout.head, 2)
  // The endpoints reach the stages in device order.
  const keys = plan.stages.filter((s) => !s.head).map((s) => (s.id === s1.id ? 0x11 : 0x22))
  for (let i = 0; i < 2; i++) {
    const client = await dial(Number(layout.rpc[i].split(':')[1]))
    client.socket.write('ping')
    assert.deepEqual(await client.read(4), xor(Buffer.from('ping'), keys[i]))
    client.socket.destroy()
  }

  // The next chat uses the same pipeline.
  await collect(h.chat({ messages: MESSAGES }))
  assert.equal(h.engine.calls[1].layout.key, layout.key)
  assert.equal(built.length, 1)
  assert.equal(s1.engine.stages.length, 1)
  assert.equal(s2.engine.stages.length, 1)
  assert.deepEqual(h.status().pipelines.map((p) => p.model), [model.id])

  // Turning the network off ends it, here and on the stages.
  const stopped = Promise.all([once(s1.engine, 'stage-stop'), once(s2.engine, 'stage-stop')])
  await h.setNetwork(false)
  await stopped
  assert.deepEqual(h.engine.released.map(({ modelId, key }) => ({ modelId, key })), [{ modelId: model.id, key: layout.key }])
  assert.deepEqual(h.status().pipelines, [])
})

test('a stage that cannot start is planned around', async (t) => {
  // s1 is fast and idle, the others busy: it ranks first whatever the round
  // trips are.
  const { model, h, s1, s2 } = await cluster(t, { one: { compute: 1000, stageError: 'out of memory' }, two: { utilization: 0.5 } })
  const s3 = await createMesh(t, net.bootstrap, { name: 'Three', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x33, utilization: 0.5 }) })
  const code = h.invite(h.meshes()[0].id)
  await s3.join(code)
  await s3.private.swarm.flush()
  await waitFor(() => h.peers().some((p) => p.id === s3.id && p.memory && p.rtt !== null))

  const first = h.plan({ model: model.id })
  assert.ok(first.stages.some((s) => s.id === s1.id), 'the fast stage is picked first')
  const reroutes = []
  h.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(final.finish_reason, 'stop')
  assert.equal(reroutes.length, 1)
  assert.equal(reroutes[0].from, s1.id)
  assert.equal(reroutes[0].error.code, 'ERR_STAGE_REFUSED')
  assert.equal(events[0].route.stages.some((s) => s.id === s1.id), false)
  assert.equal(s1.engine.stages.length, 0)
  // The other stage of the first try may have started before it was
  // released; only the pipeline that ran is still up.
  const running = (m) => m.engine.stages.filter((s) => !s.stopped).length
  await waitFor(() => running(s2) === 1 && running(s3) === 1, { what: 'one server on each stage' })
})

test('a device lends to one session at a time, and only to private peers', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  // s2 asks s1 for a stage while h holds it.
  const other = fakeModel({ name: 'Other' })
  s2.engine.list.push(other)
  await assert.rejects(s2.pipelines.open(other.id, [{ id: s1.id, layers: 4, bytes: 100 * MiB }, { id: s2.id, layers: 4, head: true }]), (err) => {
    assert.equal(err.code, 'ERR_STAGE_REFUSED')
    assert.equal(err.reason, 'ERR_BUSY')
    return true
  })
  // Lending turned off ends what is lent now.
  const stopped = once(s1.engine, 'stage-stop')
  await s1.configure({ share: { stage: false } })
  await stopped
  await assert.rejects(s2.pipelines.open(other.id, [{ id: s1.id, layers: 4, bytes: 100 * MiB }, { id: s2.id, layers: 4, head: true }]), { reason: 'ERR_NOT_SERVING' })
})

// The key a stage's fake RPC server answers with, by its place in the layout.
function stageKey (h, s1, model, i) {
  return h.sessions.get(model.id).peers[i] === s1.id ? 0x11 : 0x22
}

test('a pipeline goes when llama.cpp crashes under it, and the next chat builds a new one', async (t) => {
  const { h, s1, s2 } = await cluster(t)
  const built = []
  h.on('pipeline', (info) => built.push(info))
  await collect(h.chat({ messages: MESSAGES }))
  const first = h.engine.calls[0].layout.key

  const stopped = Promise.all([once(s1.engine, 'stage-stop'), once(s2.engine, 'stage-stop')])
  h.engine.refuse = { code: 'ERR_ENGINE_CRASHED', message: 'llama.cpp stopped while answering' }
  await assert.rejects(collect(h.chat({ messages: MESSAGES })), { code: 'ERR_ENGINE_CRASHED' })
  await stopped
  assert.deepEqual(h.status().pipelines, [])
  assert.ok(h.engine.released.some((r) => r.key === first && r.done))

  h.engine.refuse = null
  const { events, final } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(final.finish_reason, 'stop')
  assert.equal(events[0].route.mode, 'pipeline')
  assert.notEqual(h.engine.calls.at(-1).layout.key, first)
  assert.equal(built.length, 2)
})

test('a stage llama.cpp cannot reach is planned around, and its pipeline goes', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const s3 = await createMesh(t, net.bootstrap, { name: 'Three', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x33 }) })
  await s3.join(h.invite(h.meshes()[0].id))
  await s3.private.swarm.flush()
  await waitFor(() => h.peers().some((p) => p.id === s3.id && p.memory && p.rtt !== null))
  await collect(h.chat({ messages: MESSAGES }))
  const { layout } = h.engine.calls[0]
  const lost = h.sessions.get(model.id).peers[0]

  // llama.cpp names the endpoint; the mesh knows whose it is.
  const reroutes = []
  h.on('reroute', (info) => reroutes.push(info))
  h.engine.refuse = { code: 'ERR_STAGE_UNREACHABLE', message: 'Pipeline stage 1 did not answer', endpoint: layout.rpc[0], times: 1 }
  const { events } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(reroutes.length, 1)
  assert.equal(reroutes[0].from, lost)
  assert.equal(reroutes[0].error.peer, lost)
  assert.equal(events[0].route.stages.some((s) => s.id === lost), false)
  assert.ok(h.engine.released.some((r) => r.key === layout.key))
  assert.notEqual(h.engine.calls.at(-1).layout.key, layout.key)
  assert.ok([s1.id, s2.id, s3.id].includes(lost))
})

test('a pipeline that goes stops llama-server before its tunnels close', async (t) => {
  const { model, h, s1, s2 } = await cluster(t, { head: { releaseDelay: 150 } })
  await collect(h.chat({ messages: MESSAGES }))
  const { layout } = h.engine.calls[0]
  const key = stageKey(h, s1, model, 0)
  // A connection like the one llama-server keeps to its first stage.
  const client = await dial(Number(layout.rpc[0].split(':')[1]))
  client.socket.write('ping')
  await client.read(4)
  let closedAt = 0
  client.socket.once('close', () => { closedAt = Date.now() })
  const releasing = once(h.engine, 'release')
  const releasedAt = once(h.engine, 'released').then(() => Date.now())

  const dropped = h._dropSession(model.id)
  await releasing
  // While llama-server stops, the tunnel under it still carries bytes.
  client.socket.write('pong')
  assert.deepEqual((await client.read(8)).subarray(4), xor(Buffer.from('pong'), key))
  assert.equal(h.pipelines.heads.size, 1)
  await dropped
  await client.closed()
  assert.ok(closedAt >= await releasedAt, 'the tunnel closed after llama-server stopped')
  assert.equal(h.pipelines.heads.size, 0)
  assert.equal(h.engine.released.length, 1)
  await waitFor(() => s1.pipelines.stages.size === 0 && s2.pipelines.stages.size === 0, { what: 'the stages to be released' })

  // Closing the mesh keeps the same order.
  await collect(h.chat({ messages: MESSAGES }))
  const again = h.engine.calls.at(-1).layout
  const second = await dial(Number(again.rpc[0].split(':')[1]))
  let secondClosedAt = 0
  second.socket.once('close', () => { secondClosedAt = Date.now() })
  const secondReleasedAt = once(h.engine, 'released').then(() => Date.now())
  await h.close()
  await second.closed()
  assert.ok(secondClosedAt >= await secondReleasedAt)
  assert.deepEqual(h.engine.released.map((r) => r.key), [layout.key, again.key])
})

test('a stage that goes away keeps the tunnels to it open until llama-server has stopped', async (t) => {
  const { model, h, s1, s2 } = await cluster(t, { head: { releaseDelay: 150 } })
  await collect(h.chat({ messages: MESSAGES }))
  const { layout } = h.engine.calls[0]
  const peers = h.sessions.get(model.id).peers
  const lost = peers[0] === s1.id ? s1 : s2
  const keys = peers.map((id) => (id === s1.id ? 0x11 : 0x22))
  // Connections like the ones llama-server keeps to its stages.
  const clients = await Promise.all(layout.rpc.map((e) => dial(Number(e.split(':')[1]))))
  for (const client of clients) {
    client.socket.write('ping')
    await client.read(4)
  }
  const closedAt = [0, 0]
  clients.forEach((client, i) => client.socket.once('close', () => { closedAt[i] = Date.now() }))
  const failed = once(h.pipelines, 'session-failed')
  const releasing = once(h.engine, 'release')
  const releasedAt = once(h.engine, 'released').then(() => Date.now())

  await lost.close()
  const [, err] = await failed
  assert.equal(err.code, 'ERR_PEER_GONE')
  assert.equal(err.peer, lost.id)
  await releasing
  // While llama-server stops, its connection to the lost stage stays open,
  // and the one to the other stage still carries bytes.
  assert.equal(clients[0].socket.destroyed, false)
  clients[1].socket.write('pong')
  assert.deepEqual((await clients[1].read(8)).subarray(4), xor(Buffer.from('pong'), keys[1]))
  await Promise.all(clients.map((client) => client.closed()))
  const released = await releasedAt
  assert.ok(closedAt.every((at) => at >= released), `tunnels closed ${closedAt.map((at) => at - released).join(' and ')} ms after llama-server stopped`)
  assert.equal(h.engine.released.length, 1)
  assert.equal(h.pipelines.heads.size, 0)
  assert.equal(h.pipelines.tunnels.size, 0)
})

test('a run on a pipeline fails at once when a stage goes away, though llama-server stops first', async (t) => {
  const { model, h, s1, s2 } = await cluster(t, { head: { releaseDelay: 1000, pauseAfter: 1 } })
  const run = failure(h.chat({ messages: MESSAGES }))
  await waitFor(() => h.sessions.get(model.id)?.active === 1 && h.engine.calls.length === 1, { what: 'the run to start' })
  const peers = h.sessions.get(model.id).peers
  const lost = peers[0] === s1.id ? s1 : s2
  const releasedAt = once(h.engine, 'released').then(() => Date.now())

  const lostAt = Date.now()
  await lost.close()
  const { error } = await run
  const failedAt = Date.now()
  assert.equal(error.code, 'ERR_PEER_GONE')
  assert.equal(error.peer, lost.id)
  // The caller heard well before llama-server was stopped.
  assert.ok(failedAt - lostAt < 800, `the run failed ${failedAt - lostAt} ms after the stage went away`)
  assert.ok(await releasedAt >= failedAt)
  assert.equal(h.engine.released.length, 1)
})

test('a stage whose RPC server dies keeps its tunnel open until llama-server has stopped', async (t) => {
  const { model, h, s1 } = await cluster(t, { head: { releaseDelay: 150 } })
  await collect(h.chat({ messages: MESSAGES }))
  const { layout } = h.engine.calls[0]
  const client = await dial(Number(layout.rpc[h.sessions.get(model.id).peers.indexOf(s1.id)].split(':')[1]))
  client.socket.write('ping')
  await client.read(4)
  let closedAt = 0
  client.socket.once('close', () => { closedAt = Date.now() })
  const releasedAt = once(h.engine, 'released').then(() => Date.now())

  // The stage tells the head, and its side of the tunnel ends.
  s1.engine.crashStage()
  await client.closed()
  assert.ok(closedAt >= await releasedAt, 'the tunnel closed after llama-server stopped')
  assert.equal(h.engine.released.length, 1)
  assert.equal(h.pipelines.tunnels.size, 0)
})

test('a stage whose RPC server dies ends the session at once', async (t) => {
  const { h, s1, s2 } = await cluster(t)
  await collect(h.chat({ messages: MESSAGES }))
  const key = h.engine.calls[0].layout.key
  const failed = once(h.pipelines, 'session-failed')
  const released = once(s2.engine, 'stage-stop')
  s1.engine.crashStage()
  const [session, err] = await failed
  assert.equal(session, key)
  assert.equal(err.code, 'ERR_STAGE_ENDED')
  assert.equal(err.reason, 'ERR_STAGE_CRASHED')
  assert.equal(err.peer, s1.id)
  await released
  await waitFor(() => h.status().pipelines.length === 0 && s1.pipelines.stages.size === 0)
  assert.ok(h.engine.released.some((r) => r.key === key))
  assert.equal(h.engine.released.length, 1)
  // s1 sits out for a while, but nothing else can hold the model.
  const cooldown = () => h.peers().find((p) => p.id === s1.id).cooldown
  assert.ok(cooldown() > 50_000, `cooldown ${cooldown()}`)

  const { final } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(final.finish_reason, 'stop')
  assert.notEqual(h.engine.calls.at(-1).layout.key, key)
  assert.ok(final.route.stages.some((s) => s.id === s1.id))
  // It did its part: the cooldown is over.
  assert.equal(cooldown(), 0)
})

test('a stage that stops lending tells the head, which stops llama-server before letting go', async (t) => {
  const { h, s1 } = await cluster(t, { head: { releaseDelay: 100 } })
  await collect(h.chat({ messages: MESSAGES }))
  const order = []
  h.engine.on('released', () => order.push('released'))
  s1.engine.on('stage-stop', () => order.push('stage-stop'))
  const failed = once(h.pipelines, 'session-failed')
  const started = Date.now()
  await s1.configure({ share: { stage: false } })
  const [, err] = await failed
  assert.equal(err.code, 'ERR_STAGE_ENDED')
  assert.equal(err.reason, 'ERR_NOT_SERVING')
  await waitFor(() => order.includes('stage-stop'), { what: 'the stage to stop' })
  assert.deepEqual(order, ['released', 'stage-stop'])
  // The head let go well before the stage would have gone on its own.
  assert.ok(Date.now() - started < PIPELINE_DEFAULTS.leaveTimeout)
  assert.equal(h.status().pipelines.length, 0)
})

test('a stage whose head never lets go stops after leaveTimeout anyway', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  s1.pipelines.opts.leaveTimeout = 200
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  const client = await dial(Number(opened.endpoints[0].split(':')[1]))
  client.socket.write('x')
  await client.read(1)
  // This head does not answer: it hears nothing.
  h.pipelines.onerror = () => {}
  const stopped = once(s1.engine, 'stage-stop')
  s1.pipelines.stopStages()
  await stopped
  // Its tunnel ends on the head's side too.
  await client.closed()
  assert.equal(s1.pipelines.stages.size, 0)
})

test('llama-server stopping between chats drops its pipeline, and the next chat builds a new one', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  await collect(h.chat({ messages: MESSAGES }))
  const key = h.engine.calls[0].layout.key

  // A model running on this device alone, or another pipeline, is not this one.
  h.engine.crashInstance(model.id, 'local')
  h.engine.crashInstance(model.id, 'ff'.repeat(16))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.status().pipelines.length, 1)

  const stopped = Promise.all([once(s1.engine, 'stage-stop'), once(s2.engine, 'stage-stop')])
  h.engine.crashInstance(model.id, key)
  await stopped
  assert.deepEqual(h.status().pipelines, [])
  assert.equal(h.pipelines.heads.size, 0)

  const { events, final } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(final.finish_reason, 'stop')
  assert.equal(events[0].route.mode, 'pipeline')
  assert.notEqual(h.engine.calls.at(-1).layout.key, key)
})

test('a pipeline dropped while it is built gives up and releases its stages', async (t) => {
  const { model, h, s1, s2 } = await cluster(t, { one: { stageStartDelay: 200 } })
  const listening = once(s1.engine, 'stage-listen')
  let up = false
  s1.engine.once('stage-start', () => { up = true })
  const run = failure(h.chat({ messages: MESSAGES }))
  await listening
  assert.ok(h.sessions.get(model.id)?.opening)

  const stopped = Promise.all([once(s1.engine, 'stage-stop'), once(s2.engine, 'stage-stop')])
  await h._dropSession(model.id, new MeshError('Dropped for this test', 'ERR_CLOSED'))
  // Let go at once, not once the slow stage is up.
  assert.equal(up, false)
  assert.equal(h.pipelines.heads.size, 0)
  const { error } = await run
  assert.equal(error.code, 'ERR_CLOSED')
  assert.equal(error.message, 'Dropped for this test')
  await stopped
  await waitFor(() => s1.pipelines.stages.size === 0 && s2.pipelines.stages.size === 0)
  // Nothing ran on the half-built pipeline, and both stages are free again.
  assert.equal(h.engine.calls.length, 0)
  const { final } = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(final.finish_reason, 'stop')
  assert.equal(h.engine.calls.length, 1)
})

test('a release that overtakes its request starts nothing', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const session = 'ab'.repeat(16)
  // As when the release goes out on a new LAN connection and the request is
  // still on its way over the internet.
  h.router.send(s1.id, TYPES.STAGE_RELEASE, { session })
  h.router.send(s1.id, TYPES.STAGE_PREPARE, { session, model: { id: model.id, bytes: 100 * MiB }, engine: h.engine.info(), budget: 100 * MiB })
  // A real request after them finds the device free.
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  assert.equal(s1.engine.stages.length, 1)
  assert.deepEqual([...s1.pipelines.stages.keys()], [opened.session])
})

test('a part that names no memory, or more than is lent, is refused', async (t) => {
  // The device lends at most 1 GiB, of 16.
  const { model, h, s1 } = await cluster(t, { one: { memory: 16 * 1024 * MiB } })
  await s1.configure({ share: { memoryLimit: 1024 * MiB } })
  async function ask (budget) {
    const session = randomBytes(16).toString('hex')
    const answer = new Promise((resolve) => {
      const on = (peer, type, json) => {
        if (json?.session !== session) return
        h.private.manager.off('frame', on)
        resolve(type === TYPES.STAGE_READY ? 'STAGE_READY' : json.code)
      }
      h.private.manager.on('frame', on)
    })
    const json = { session, model: { id: model.id, bytes: 100 * MiB }, engine: h.engine.info() }
    if (budget !== undefined) json.budget = budget
    h.router.send(s1.id, TYPES.STAGE_PREPARE, json)
    const result = await answer
    h.router.send(s1.id, TYPES.STAGE_RELEASE, { session })
    await waitFor(() => s1.pipelines.stages.size === 0)
    return result
  }
  for (const budget of [undefined, 0, -1, null, '1', Infinity]) assert.equal(await ask(budget), 'ERR_BAD_REQUEST', String(budget))
  assert.equal(await ask(8 * 1024 * MiB), 'ERR_NOT_SERVING')
  assert.equal(await ask(100 * MiB), 'STAGE_READY')
  assert.deepEqual(s1.engine.stages.map((s) => s.budget), [100 * MiB])
  assert.equal(s1._canStage(0), false)
  assert.equal(s1._canStage(undefined), false)
})

test('a stage server still starting when its device closes is stopped before close() ends', async (t) => {
  const { model, h, s1, s2 } = await cluster(t, { one: { stageStartDelay: 200 } })
  const listening = once(s1.engine, 'stage-listen')
  const opening = h.pipelines.open(model.id, stagesFor(h, s1, s2)).then(() => null, (err) => err)
  const [stage] = await listening
  await s1.close()
  // The port is closed already: nothing of the stage outlives the mesh.
  assert.equal(stage.stopped, true)
  await assert.rejects(dial(stage.port), { code: 'ECONNREFUSED' })
  // The head hears the stage went away, and lets go of the other one.
  const err = await opening
  assert.equal(err?.code, 'ERR_PEER_GONE')
  assert.equal(err.peer, s1.id)
  await waitFor(() => s2.pipelines.stages.size === 0 && s2.engine.stages.every((s) => s.stopped), { what: 'the other stage to stop' })
})

test('a stage fetches its blocks from where the model came from before it says it is ready', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const source = { repo: 'org/Model-GGUF', revision: 'b'.repeat(40), files: ['Q4/m-00001-of-00002.gguf', 'Q4/m-00002-of-00002.gguf'] }
  h.pipelines.source = (id) => (id === model.id ? source : null)
  // Its llama.cpp sends tensors from 1 MiB up by hash: the stages hear it.
  const info = h.engine.info.bind(h.engine)
  h.engine.info = () => ({ ...info(), hints: 1024 * 1024 })
  const fills = []
  for (const s of [s1, s2]) {
    s.engine.fillStage = async (args) => {
      fills.push({ who: s.id, source: args.source, budget: args.budget, started: s.engine.stages.length })
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const opened = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => opened.close())
  fills.sort((a, b) => (a.who === s1.id ? -1 : 1))
  assert.deepEqual(fills.map((f) => [f.source.start, f.source.end, f.budget]), [[0, 3, 300 * MiB], [3, 5, 250 * MiB]])
  assert.deepEqual(fills[0].source.files, source.files)
  assert.equal(fills[0].source.repo, source.repo)
  assert.ok(fills.every((f) => f.source.least === 1024 * 1024))
  // Its RPC server was up first, and the head waited for the fetch.
  assert.ok(fills.every((f) => f.started === 1))
})

test('a head that starts again gets the parts its old llama-server held', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const first = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  // The head forgets it, as one whose program was killed and started again
  // does: its stages still hold the old session, with no tunnel open.
  const forgotten = h.pipelines.heads.get(first.session)
  t.after(() => forgotten.listeners.forEach((l) => l.close()))
  h.pipelines.heads.delete(first.session)
  const second = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  t.after(() => second.close())
  assert.notEqual(second.session, first.session)
  assert.equal(s1.engine.stages.length, 2)
  assert.equal(s1.engine.stages[0].stopped, true)
  assert.equal(s1.engine.stages[1].stopped, false)
})

test('a part whose head\'s connection closed with no tunnel open is let go, and what the device lends is told again', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const first = await h.pipelines.open(model.id, stagesFor(h, s1, s2))
  // The head's program was killed: it forgot the session, and no tunnel of
  // its llama-server is open.
  const forgotten = h.pipelines.heads.get(first.session)
  t.after(() => forgotten.listeners.forEach((l) => l.close()))
  h.pipelines.heads.delete(first.session)
  const refresh = s1._refreshCapabilities.bind(s1)
  const reads = []
  s1._refreshCapabilities = (opts) => { reads.push(opts); return refresh(opts) }
  // Another device's connection closing leaves it be.
  const other = s1.pipelines.peer(s2.id)
  s1.pipelines.onconnectionclose(other, other.connection)
  assert.equal(s1.pipelines.stages.size, 1)
  const head = s1.pipelines.peer(h.id)
  s1.pipelines.onconnectionclose(head, head.connection)
  assert.equal(s1.pipelines.stages.size, 0)
  await waitFor(() => s1.engine.stages[0].stopped, { what: 'the part to stop' })
  // Read fresh once its server stopped, so the next plan counts that memory.
  await waitFor(() => reads.some((o) => o?.fresh === true), { what: 'a fresh read' })
})
