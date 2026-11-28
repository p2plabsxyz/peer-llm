// Private meshes on a local DHT: who gets in, what they learn about each
// other, leaving, and running with the network off.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import Hyperswarm from 'hyperswarm'
import { Mesh } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { PeerManager } from '../lib/peer-manager.js'
import { createKeyPair, createSecret, decodeInvite, deriveMesh, encodeInvite } from '../lib/secret.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, isLinked, waitFor, sleep, once, failure, collect, dial, openFiles, liveHandles, atMost, tcpTransport } from './helpers/net.js'

let net
// What the process holds with the test network alone.
let quiet
before(async () => {
  net = await testnet(27510)
  quiet = liveHandles()
})
after(() => net.destroy())

// Every socket, server and timer the meshes of a test had is gone.
function nothingLeft () {
  return waitFor(() => atMost(liveHandles(), quiet), { timeout: 5000, what: `${JSON.stringify(liveHandles())} to be back to ${JSON.stringify(quiet)}` })
}

test('with the network off a mesh opens no socket, and its meshes still work', async (t) => {
  const storage = new MemoryStorage()
  // LAN discovery asked for too: with the network off it does not start.
  const mesh = new Mesh({ storage, network: false, lan: true, name: 'Offline', engine: new FakeEngine({ models: [fakeModel()] }) })
  t.after(() => mesh.close())
  await mesh.ready()

  const home = await mesh.create('home')
  assert.match(home.code, /^aimesh1[a-z0-9]+$/)
  const work = await mesh.join(encodeInvite(createSecret()), 'work')
  const linked = await mesh.joinSecret(createSecret(), 'linked')
  assert.equal(mesh.invite(home.id), home.code)
  assert.deepEqual(mesh.meshes().map((m) => [m.name, m.linked]), [['home', false], ['work', false], ['linked', true]])
  assert.equal(await mesh.leave(work.id), true)
  assert.equal(await mesh.leave(work.id), false)
  await mesh.setPublic({ enabled: true, serve: true })
  await mesh.configure({ name: 'Still offline', share: { stage: false } })
  assert.equal(mesh.private, null)
  assert.equal(mesh.public, null)
  const status = mesh.status()
  assert.equal(status.network, false)
  assert.equal(status.name, 'Still offline')
  assert.deepEqual(status.connected, { private: false, lan: false, public: false })
  assert.equal(status.public.enabled, true)
  assert.deepEqual(status.peers, [])
  // Requests run on this device.
  const run = mesh.chat({ messages: [{ role: 'user', content: 'hi' }] })
  for (;;) {
    const { value, done } = await run.next()
    if (done) {
      assert.equal(value.route.local, true)
      break
    }
  }
  assert.ok(atMost(liveHandles(), quiet), JSON.stringify(liveHandles()))

  // What was saved is there after a restart; a linked mesh is not saved.
  await mesh.close()
  await mesh.close()
  const again = new Mesh({ storage, network: false })
  t.after(() => again.close())
  await again.ready()
  assert.equal(again.id, mesh.id)
  assert.deepEqual(again.meshes().map((m) => [m.id, m.name]), [[home.id, 'home']])
  assert.notEqual(linked.id, home.id)
  await assert.rejects(mesh.create('late'), { code: 'ERR_CLOSED' })
  await assert.rejects(mesh.leave(home.id), { code: 'ERR_CLOSED' })
  await assert.rejects(mesh.setNetwork(true), { code: 'ERR_CLOSED' })
})

test('devices with one code connect, prove who they are, swap adverts and measure round trips', async (t) => {
  const model = fakeModel({ name: 'Qwen3.5-0.8B-Q4_0', quant: 'Q4_0' })
  const a = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [model] }) })
  const b = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const created = await link([a, b])
  assert.deepEqual(b.meshes().map((m) => m.id), [created.id])

  const seenByA = a.peers().find((p) => p.id === b.id)
  assert.equal(seenByA.name, 'Laptop')
  assert.equal(seenByA.scope, 'private')
  assert.equal(seenByA.trust, 1)
  assert.equal(seenByA.connections, 1)
  assert.ok(seenByA.rtt >= 0)
  // b has no engine: it uses the mesh but runs nothing.
  assert.deepEqual(seenByA.roles, { delegate: false, stage: false })
  assert.equal(seenByA.engine, null)

  const seenByB = b.peers().find((p) => p.id === a.id)
  assert.equal(seenByB.name, 'Studio')
  assert.equal(seenByB.roles.delegate, true)
  assert.deepEqual(seenByB.engine, { name: 'llama.cpp', build: 12063, rpc: '8.0.1' })
  assert.deepEqual(seenByB.models.map((m) => m.id), [model.id])

  // A's first round trip to b goes out in an advert, for others to plan with.
  await waitFor(() => b.graph().nodes.find((n) => n.id === a.id)?.links[b.id] >= 0, { what: 'the link in the advert' })
})

test('a model or a GPU with a name far too long still goes out in the advert, cut, and never stops the adverts', async (t) => {
  // A model file names itself, and an app's own engine may say anything of
  // its hardware: megabytes of either made the advert too large for a
  // frame, so the device never showed what it has, and the advert that goes
  // out every 30 seconds threw from its timer.
  const long = fakeModel({ name: 'Long-1B' })
  Object.assign(long, { name: 'N'.repeat(400 * 1024), arch: 'a'.repeat(300 * 1024), quant: 'Q'.repeat(300 * 1024) })
  const fine = fakeModel({ name: 'Fine-1B' })
  const engine = new FakeEngine({ models: [long, fine] })
  const capabilities = engine.capabilities.bind(engine)
  engine.capabilities = async (...args) => {
    const caps = await capabilities(...args)
    return { ...caps, devices: Array.from({ length: 40 }, () => ({ kind: 'gpu', api: 'metal', name: 'G'.repeat(400 * 1024), memory: 1, free: 1 })) }
  }
  const a = await createMesh(t, net.bootstrap, { name: 'Studio', engine })
  const b = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const warnings = []
  a.on('warning', (err) => warnings.push(err))
  await link([a, b])
  const seen = b.peers().find((p) => p.id === a.id)
  assert.deepEqual(seen.models.map((m) => m.id), [long.id, fine.id])
  assert.equal(seen.models[0].name, 'N'.repeat(128))
  assert.equal(seen.models[0].arch, '')
  assert.equal(seen.models[0].quant, null)
  assert.deepEqual(seen.devices.map((d) => d.name), Array(8).fill('G'.repeat(64)))
  // The advert on the timer, as it goes out: small, nothing thrown or warned.
  assert.ok(JSON.stringify(a.private.manager.getAdvert()).length < 16 * 1024)
  a._broadcast()
  assert.deepEqual(warnings, [])
})

test('a device that knows the topic but has no token for it is turned away', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const created = await a.create('home')
  await a.private.swarm.flush()
  const added = []
  a.private.manager.on('peer-add', (peer) => added.push(peer.id))

  // The topic is not the secret: it is what goes to the DHT.
  const { topic } = deriveMesh(decodeInvite(created.code))
  const eve = new PeerManager({ scope: 'private', keyPair: createKeyPair(), meshes: () => [{ id: 'guess', tokenKey: createSecret() }] })
  const swarm = new Hyperswarm({ bootstrap: net.bootstrap })
  t.after(async () => {
    eve.close()
    await swarm.destroy()
  })
  const sockets = []
  swarm.on('connection', (socket, info) => {
    sockets.push(socket)
    eve.attach(socket, info)
  })
  swarm.join(topic, { server: false, client: true })
  await swarm.flush()
  await waitFor(() => sockets.length > 0, { what: 'eve to reach a' })
  await waitFor(() => sockets.every((s) => s.destroyed), { what: 'the connection to close' })
  assert.deepEqual(added, [])
  assert.equal(a.peers().length, 0)
  assert.equal(eve.peers.size, 0)
})

test('a device of another mesh on the same topic is turned away', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const b = await createMesh(t, net.bootstrap, { name: 'B' })
  const home = await a.create('home')
  await a.private.swarm.flush()
  await b.create('elsewhere')
  // b looks a up under a's topic, but its token is for its own mesh.
  const sockets = []
  b.private.swarm.on('connection', (socket) => sockets.push(socket))
  b.private.swarm.join(deriveMesh(decodeInvite(home.code)).topic, { server: false, client: true })
  await b.private.swarm.flush()
  await waitFor(() => sockets.length > 0, { what: 'b to reach a' })
  await waitFor(() => sockets.every((s) => s.destroyed), { what: 'the connection to close' })
  await sleep(100)
  assert.equal(a.peers().length, 0)
  assert.equal(b.peers().length, 0)
})

test('leaving a mesh drops the devices that shared only that one', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const b = await createMesh(t, net.bootstrap, { name: 'B' })
  const c = await createMesh(t, net.bootstrap, { name: 'C' })
  const one = await link([a, b], 'one')
  const two = await link([a, b, c], 'two')
  assert.equal(a.peers().length, 2)
  // a and b were connected before 'two': they told each other about it.
  await waitFor(() => a.private.manager.peers.get(b.id)?.meshes.size === 2, { what: 'a to see b in both meshes' })

  // b is in both: it stays.
  assert.equal(await a.leave(one.id), true)
  await sleep(100)
  assert.deepEqual(a.peers().map((p) => p.id).sort(), [b.id, c.id].sort())

  // The last one: everyone goes, and a closes its network.
  await a.leave(two.id)
  await waitFor(() => b.peers().every((p) => p.id !== a.id) && c.peers().every((p) => p.id !== a.id), { what: 'a to leave' })
  assert.deepEqual(a.peers(), [])
  assert.equal(a.private, null)
  assert.equal(a.status().connected.private, false)
  // b and c are still together.
  assert.ok(isLinked(b, c))
  assert.deepEqual(a.meshes(), [])
})

test('a device in two meshes tells neither about the other\'s devices, nor lends one\'s memory to the other', async (t) => {
  const model = fakeModel()
  // X is in Home with Z and in Club with Y. X has the model but cannot hold
  // it alone; Z lends memory for a part of it.
  const x = await createMesh(t, net.bootstrap, { name: 'X', transport: tcpTransport, scheduler: { constraints: { maxStageLatencyMs: 1000 } }, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const z = await createMesh(t, net.bootstrap, { name: 'Z', transport: tcpTransport, engine: new FakeEngine({ memory: 1200 * MiB, stageKey: 0x11 }) })
  const y = await createMesh(t, net.bootstrap, { name: 'Y', transport: tcpTransport })
  t.after(() => Promise.all([x, z].map((m) => m.engine.close())))
  await link([x, z], 'Home')
  await link([x, y], 'Club')
  await waitFor(() => isLinked(x, y) && isLinked(y, x) && isLinked(x, z), { what: 'both meshes' })

  // X's adverts carry its round trips, each peer's only for the devices it
  // shares a mesh with.
  const prefix = (m) => m.id.slice(0, 16)
  await waitFor(() => Object.hasOwn(x.private.manager.links(), prefix(z)) && Object.hasOwn(x.private.manager.links(), prefix(y)), { what: 'X to measure both' })
  const seen = (by) => by.private.manager.peers.get(x.id)?.advert?.links
  await waitFor(() => seen(y) && Object.hasOwn(seen(y), prefix(y)) && seen(z) && Object.hasOwn(seen(z), prefix(z)), { what: 'adverts with links', timeout: 40_000 })
  assert.equal(Object.hasOwn(seen(y), prefix(z)), false)
  assert.equal(Object.hasOwn(seen(z), prefix(y)), false)

  // X's own chat splits the model with Z.
  const own = await collect(x.chat({ model: { id: model.id }, messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(own.final.route.mode, 'pipeline')
  assert.ok(own.final.route.stages.some((s) => s.id === z.id))
  // Y's request to X may not use Z, which shares no mesh with Y: built
  // again or reused, no pipeline with Z runs it.
  const { error } = await failure(y.router.remote(x.id, { kind: 'chat', model: { id: model.id }, body: { messages: [{ role: 'user', content: 'hi' }] } }))
  assert.ok(['ERR_NO_ROUTE', 'ERR_BUSY'].includes(error?.code), String(error?.code) + ' ' + error?.message)
  assert.equal(z.engine.stages.length, 1)
})

test('a mesh joined while already connected for another counts on both sides, and leaving either ends it', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const b = await createMesh(t, net.bootstrap, { name: 'B' })
  const one = await link([a, b], 'one')
  const meshesOf = (x, y) => [...(x.private.manager.peers.get(y.id)?.meshes || [])].sort()

  // One connection carries both: Hyperswarm keeps one per device.
  const two = await a.create('two')
  await b.join(two.code)
  await waitFor(() => meshesOf(a, b).length === 2 && meshesOf(b, a).length === 2, { what: 'both to see the second mesh' })
  assert.deepEqual(meshesOf(a, b), [one.id, two.id].sort())
  assert.equal(a.peers()[0].connections, 1)

  // a leaves the first: they still share the second.
  await a.leave(one.id)
  await waitFor(() => meshesOf(b, a).length === 1, { what: 'b to hear a left' })
  assert.deepEqual(meshesOf(b, a), [two.id])
  assert.deepEqual(meshesOf(a, b), [two.id])
  assert.ok(isLinked(a, b) && isLinked(b, a))

  // b leaves the second: nothing in common, the connection goes on both sides.
  await b.leave(two.id)
  await waitFor(() => a.peers().length === 0 && b.peers().length === 0, { what: 'the connection to go' })
  // b is still in 'one', alone; a still in 'two', alone.
  assert.deepEqual(b.meshes().map((m) => m.id), [one.id])
  assert.deepEqual(a.meshes().map((m) => m.id), [two.id])
})

test('setNetwork turns the network on and off, and the last call wins', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'A', network: false })
  const b = await createMesh(t, net.bootstrap, { name: 'B' })
  const created = await a.create('home')
  assert.equal(a.private, null)
  await b.join(created.code)
  await b.private.swarm.flush()
  const files = openFiles()

  await Promise.all([a.setNetwork(true), a.setNetwork(true)])
  assert.ok(a.private)
  await a.private.swarm.flush()
  await waitFor(() => isLinked(a, b) && isLinked(b, a), { what: 'a and b to connect' })
  assert.equal(a.status().network, true)

  await a.setNetwork(false)
  await a.setNetwork(false)
  assert.equal(a.private, null)
  assert.deepEqual(a.peers(), [])
  await waitFor(() => b.peers().length === 0, { what: 'b to see a go' })
  if (files !== null) assert.equal(openFiles(), files)

  // Calls that race end where the last one asked.
  await Promise.all([a.setNetwork(true), a.setNetwork(false), a.setNetwork(true)])
  assert.ok(a.private)
  await a.private.swarm.flush()
  await waitFor(() => isLinked(a, b), { what: 'a and b to connect again' })
  await Promise.all([a.setNetwork(false), a.setNetwork(true), a.setNetwork(false)])
  assert.equal(a.private, null)
  // Meshes and settings stay through it all.
  assert.deepEqual(a.meshes().map((m) => m.id), [created.id])
})

test('the public mesh comes and goes with its setting and with the network', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const files = openFiles()
  const swarms = []
  assert.equal(a.public, null)
  await a.setPublic({ enabled: true })
  assert.ok(a.public)
  swarms.push(a.public.swarm)
  const topic = a.public.topic
  await a.setPublic({ topic: 'another' })
  assert.notDeepEqual(a.public.topic, topic)
  swarms.push(a.public.swarm)
  await a.setNetwork(false)
  assert.equal(a.public, null)
  await a.setNetwork(true)
  assert.ok(a.public)
  assert.equal(a.public.name, 'another')
  swarms.push(a.public.swarm)
  await a.setPublic({ enabled: false })
  assert.equal(a.public, null)
  // No private mesh, so nothing else runs either.
  assert.equal(a.private, null)
  // Each public swarm went with its setting, sockets and all.
  assert.equal(new Set(swarms).size, 3)
  assert.ok(swarms.every((swarm) => swarm.destroyed))
  if (files !== null) await waitFor(() => openFiles() <= files, { what: 'the public sockets to close' })
})

test('close() is complete: after it the process has nothing left open', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], pauseAfter: 1 })
  const lender = new FakeEngine({ memory: 2 * GiB })
  const a = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, engine, transport: tcpTransport, public: { enabled: true } })
  const b = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, engine: lender, transport: tcpTransport })
  await a.ready()
  await b.ready()
  await link([a, b])
  // b lends a stage, with a tunnel open through it...
  const opened = await a.pipelines.open(model.id, [{ id: b.id, layers: 4, bytes: 300 * MiB }, { id: a.id, layers: 4, head: true }])
  const client = await dial(Number(opened.endpoints[0].split(':')[1]))
  client.socket.write('x')
  await client.read(1)
  // ...and is in the middle of a request when they close.
  const paused = once(engine, 'paused')
  const run = b.chat({ messages: [{ role: 'user', content: 'hi' }] })
  await run.next()
  await paused
  await Promise.all([a.close(), a.close(), b.close()])
  await assert.rejects(run.next(), (err) => ['ERR_PEER_GONE', 'ERR_CLOSED'].includes(err.code))
  await client.closed()
  assert.equal(a.private, null)
  assert.equal(a.public, null)
  assert.equal(a.router.managers.length, 0)
  assert.equal(b.router.outgoing.size, 0)
  assert.ok(lender.stages.every((s) => s.stopped))
  assert.equal(engine.calls[0].aborted, true)
  await nothingLeft()
})

test('a mesh closed while it opens stops there and leaves nothing open', async (t) => {
  const storage = new MemoryStorage()
  const first = new Mesh({ storage, bootstrap: net.bootstrap })
  await first.create('home')
  await first.close()
  // Saved meshes make the next one start a swarm as it opens.
  for (const wait of [0, 1, 5, 20]) {
    const mesh = new Mesh({ storage, bootstrap: net.bootstrap })
    const ready = mesh.ready()
    if (wait) await sleep(wait)
    await mesh.close()
    await ready
    assert.equal(mesh.private, null)
    await assert.rejects(mesh.create('late'), { code: 'ERR_CLOSED' })
  }
  await nothingLeft()
})

test('devices lost in the middle of a reply and of a pipeline leave nothing behind on the one that stays', async (t) => {
  const model = fakeModel()
  const other = fakeModel({ name: 'Other-1B' })
  const engines = {
    h: new FakeEngine({ models: [model], memory: 700 * MiB, pauseAfter: 1 }),
    s1: new FakeEngine({ memory: 600 * MiB }),
    s2: new FakeEngine({ memory: 600 * MiB }),
    e: new FakeEngine({ models: [other], pauseAfter: 1 })
  }
  // h heads a pipeline over s1 and s2, and e runs a reply for h.
  const h = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name: 'Head', engine: engines.h, transport: tcpTransport, scheduler: { constraints: { maxStageLatencyMs: 1000 } } })
  const s1 = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name: 'One', engine: engines.s1, transport: tcpTransport })
  const s2 = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name: 'Two', engine: engines.s2, transport: tcpTransport })
  const e = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name: 'Executor', engine: engines.e })
  const meshes = [h, s1, s2, e]
  t.after(async () => {
    await Promise.all(meshes.map((m) => m.close()))
    await Promise.all(Object.values(engines).map((engine) => engine.close()))
  })
  for (const m of meshes) await m.ready()
  await link(meshes)

  // A reply from e, in the middle of it.
  const pausedE = once(engines.e, 'paused')
  const remote = h.chat({ model: other.id, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal((await remote.next()).value.route.executor, e.id)
  await pausedE
  // A reply here on the pipeline, in the middle of it, with a connection
  // through a tunnel like the one llama-server keeps to its stage.
  const pausedH = once(engines.h, 'paused')
  const local = h.chat({ model: model.id, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal((await local.next()).value.route.mode, 'pipeline')
  assert.deepEqual((await local.next()).value.delta, { role: 'assistant' })
  assert.deepEqual((await local.next()).value.delta, { content: 'Hello' })
  // Waits at the pause, then fails.
  const stopped = local.next().then(() => null, (err) => err)
  await pausedH
  const lost = h.sessions.get(model.id).peers[0]
  const stage = lost === s1.id ? s1 : s2
  const kept = stage === s1 ? s2 : s1
  const { layout } = engines.h.calls[0]
  const client = await dial(Number(layout.rpc[0].split(':')[1]))
  client.socket.write('x')
  await client.read(1)

  await Promise.all([e.close(), stage.close()])
  const one = await failure(remote)
  assert.equal(one.error.code, 'ERR_PEER_GONE')
  const err = await stopped
  assert.equal(err?.code, 'ERR_PEER_GONE')
  assert.equal(err.peer, lost)
  await client.closed()

  // Nothing of either is left on h, and the stage that stays let go.
  await waitFor(() => h.sessions.size === 0 && h._drops.size === 0 && h._releases.size === 0, { what: 'the pipeline to go' })
  assert.equal(h.router.outgoing.size, 0)
  assert.equal(h.router.incoming.size, 0)
  assert.equal(h.pipelines.heads.size, 0)
  assert.equal(h.pipelines.tunnels.size, 0)
  assert.equal(h.pipelines.waiting.size, 0)
  assert.equal(h.pipelines.listenerCount('session-failed'), 1)
  assert.ok(engines.h.calls.every((call) => call.closed))
  assert.deepEqual(engines.h.released.map((r) => r.key), [layout.key])
  await waitFor(() => kept.pipelines.stages.size === 0 && kept.pipelines.tunnels.size === 0 && engines[kept === s1 ? 's1' : 's2'].stages.every((s) => s.stopped), { what: 'the other stage to stop' })
  assert.deepEqual(h.peers().map((p) => p.id), [kept.id])
  // Both sit out for a while if they come back.
  assert.ok(h.cooldowns.has(e.id) && h.cooldowns.has(lost))

  await Promise.all(meshes.map((m) => m.close()))
  await Promise.all(Object.values(engines).map((engine) => engine.close()))
  await nothingLeft()
})

test('a mesh looks its topic up again soon after it joins, and not after it leaves', async (t) => {
  const counted = (mesh) => {
    const [discovery] = [...mesh.private.topics.values()]
    const seen = { lookups: 0 }
    const refresh = discovery.refresh.bind(discovery)
    discovery.refresh = (...args) => { seen.lookups++; return refresh(...args) }
    return seen
  }
  const a = await createMesh(t, net.bootstrap, { lookAgain: [150, 300] })
  await a.create('again')
  const seen = counted(a)
  await waitFor(() => seen.lookups === 2, { what: 'two more lookups' })
  await sleep(200)
  assert.equal(seen.lookups, 2)

  const b = await createMesh(t, net.bootstrap, { lookAgain: [150] })
  const { id } = await b.create('gone')
  const gone = counted(b)
  await b.leave(id)
  await sleep(300)
  assert.equal(gone.lookups, 0)
})
