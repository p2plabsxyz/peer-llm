// Devices that lose their power mid-answer, several at once: nothing more
// leaves them, and their connections stay open and silent. An answer goes
// on while any device of the mesh can run it: the silent devices are left
// out of the next plans at once, and tries that never reached a device do
// not use up the answer's tries. Meshes on a local DHT with fake engines.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, once, collect, failure, text, tcpTransport } from './helpers/net.js'
import { MeshError } from '../lib/router.js'

let net
before(async () => { net = await testnet(23710) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'Count to twelve.' }]
const COUNT = Array.from({ length: 12 }, (_, i) => `${i ? ' ' : ''}${i + 1},`)
const ALL = COUNT.join('')
// Quick pings, so silence shows in a test's time, as it does in seconds
// on the defaults.
const QUICK = { peerOptions: { pingInterval: 100 }, limits: { probeAfter: 300, probeTimeout: 300 } }
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

function moves (events) {
  return events.filter((e) => e.recovered).map((e) => e.recovered)
}

// Everything a device sends from now on is lost, pongs and its pipeline
// tunnels too, as when its power is cut; its connections are not closed.
function powerCut (mesh) {
  for (const peer of mesh.private.manager.peers.values()) {
    for (const conn of peer.connections) conn.send = () => true
  }
  mesh.engine.proceed?.()
  mesh.engine.dead = true
}

// Reads a run until `n` words have come, then cuts the power of `victims`.
async function cutAfter (run, n, victims) {
  const events = []
  while (events.filter((e) => e.delta?.content).length < n) {
    const { value, done } = await run.next()
    assert.ok(!done, 'the answer ended before the cut')
    events.push(value)
  }
  const at = Date.now()
  for (const v of victims) powerCut(v)
  return { events, at }
}

async function rest (run, events) {
  for (;;) {
    const { value, done } = await run.next()
    if (done) return { events, final: value }
    events.push(value)
  }
}

test('a delegated answer whose device and the next ones all lose power goes on on one that is left', async (t) => {
  const model = fakeModel()
  const make = (name, compute, opts = {}) => createMesh(t, net.bootstrap, { name, ...QUICK, engine: new FakeEngine({ models: [model], compute, tokens: COUNT, prefill: true, delay: 5, ...opts }) })
  // The four fastest go at once; the slowest one is left.
  const first = await make('First', 1000, { pauseAfter: 3 })
  const dead = [await make('Second', 800), await make('Third', 700), await make('Fourth', 600)]
  const last = await make('Last', 50)
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone', ...QUICK })
  t.after(() => Promise.all([first, ...dead, last].map((m) => m.engine.close())))
  await link([first, ...dead, last, phone])
  assert.equal(phone.plan({ model: model.id }).executor, first.id)

  const run = phone.chat({ model: model.id, messages: MESSAGES })
  const { events, at } = await cutAfter(run, 3, [first, ...dead])
  const { final } = await rest(run, events)
  const took = Date.now() - at
  assert.equal(text(events), ALL)
  const [moved] = moves(events)
  assert.deepEqual([moved.from, moved.to, moved.code, moved.afterTokens], [first.id, last.id, 'ERR_PEER_GONE', 3])
  assert.equal(final.route.executor, last.id)
  // No try went to a device that had gone silent too.
  assert.deepEqual(dead.map((d) => d.engine.calls.length), [0, 0, 0])
  assert.ok(took < 3000, `${took} ms`)
})

test('tries that never reached their device do not use up the request\'s tries, up to six of them', async (t) => {
  const model = fakeModel()
  const devices = []
  for (let i = 0; i < 10; i++) devices.push(await createMesh(t, net.bootstrap, { name: `D${i}`, engine: new FakeEngine({ models: [model], compute: 100 + i, tokens: COUNT }) }))
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  t.after(() => Promise.all(devices.map((m) => m.engine.close())))
  await link([...devices, phone])
  // Every device it tries has gone by the time its request is sent.
  const tried = []
  phone.router.remote = async function * (id) {
    tried.push(id)
    throw new MeshError('Not connected to that device', 'ERR_NOT_CONNECTED')
  }
  const { error } = await failure(phone.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(error?.code, 'ERR_NOT_CONNECTED')
  // Its 3 tries and 6 more, each to another device: not all 10.
  assert.equal(tried.length, 9)
  assert.equal(new Set(tried).size, 9)
})

// Two devices that can lead a split, and four that lend: no device holds
// the model alone, a head with two stages does. The phone asks, and a head
// runs it for it; `first` is the head it plans, `other` the one left.
async function splitMesh (t) {
  const model = fakeModel()
  const opts = { transport: tcpTransport, scheduler: LOOSE, ...QUICK }
  const heads = []
  for (const [name, compute] of [['Head', 1000], ['Other', 900]]) {
    heads.push(await createMesh(t, net.bootstrap, { name, ...opts, engine: new FakeEngine({ models: [model], memory: 700 * MiB, compute, tokens: COUNT, prefill: true, delay: 20 }) }))
  }
  const stages = []
  for (const [name, stageKey] of [['One', 0x11], ['Two', 0x22], ['Three', 0x33], ['Four', 0x44]]) {
    // Faster than the heads, so the heads' parts go to them.
    stages.push(await createMesh(t, net.bootstrap, { name, ...opts, engine: new FakeEngine({ memory: 600 * MiB, compute: 5000, stageKey }) }))
  }
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone', scheduler: LOOSE, ...QUICK })
  t.after(() => Promise.all([...heads, ...stages].map((m) => m.engine.close())))
  await link([...heads, ...stages, phone])
  // The phone plans splits from the heads' round trips, which their
  // adverts bring: it waits until it could plan one with either head.
  await waitFor(() => heads.every((h) => phone.plan({ model: model.id }, { exclude: [h.id] }).ok), { what: 'the phone to see both heads', timeout: 30_000 })
  const executor = phone.plan({ model: model.id }).executor
  const first = heads.find((h) => h.id === executor)
  const other = heads.find((h) => h !== first)
  return { model, first, other, stages, phone }
}

for (const [what, withStage] of [['its head', false], ['its head and a stage', true]]) {
  test(`a split another device heads goes on elsewhere when ${what} loses power`, async (t) => {
    const { model, first, other, stages, phone } = await splitMesh(t)
    const run = phone.chat({ model: model.id, messages: MESSAGES })
    const { events, at } = await cutAfter(run, 3, [first])
    const lost = []
    if (withStage) {
      lost.push(stages.find((s) => first.sessions.get(model.id).peers.includes(s.id)))
      powerCut(lost[0])
    }
    const { final } = await rest(run, events)
    const took = Date.now() - at
    assert.equal(text(events), ALL)
    const [moved] = moves(events)
    assert.equal(moved.from, first.id)
    assert.equal(moved.to, other.id)
    assert.equal(moved.code, 'ERR_PEER_GONE')
    assert.equal(final.route.executor, other.id)
    assert.equal(final.route.served.mode, 'pipeline')
    // The new split leaves the lost stage out.
    for (const l of lost) assert.ok(!final.route.served.devices.some((d) => d.name === l.name))
    assert.ok(took < 5000, `${took} ms`)
  })
}

test('a stage that loses power mid-answer is noticed by its head in seconds, and the split is built again without it', async (t) => {
  const { model, first, other, stages, phone } = await splitMesh(t)
  // llama-server on the head waits for the stage that lost power, for good.
  first.engine.pauseAfter = 3
  const paused = once(first.engine, 'paused')
  const run = phone.chat({ model: model.id, messages: MESSAGES })
  const events = []
  while (events.filter((e) => e.delta?.content).length < 3) events.push((await run.next()).value)
  await paused
  first.engine.pauseAfter = null
  const lost = stages.find((s) => first.sessions.get(model.id).peers.includes(s.id))
  const at = Date.now()
  powerCut(lost)
  const { final } = await rest(run, events)
  const took = Date.now() - at
  assert.equal(text(events), ALL)
  const [moved] = moves(events)
  assert.deepEqual([moved.from, moved.code], [lost.id, 'ERR_PEER_GONE'])
  // Either head builds the new split: neither did anything wrong.
  assert.ok([first.id, other.id].includes(moved.to))
  assert.ok(!final.route.served.devices.some((d) => d.name === lost.name))
  // The stage's silence, not its connection's 20 s timeout.
  assert.ok(took < 5000, `${took} ms`)
})

// With the shipped probe settings (5 s quiet, 5 s for the ping's answer)
// and quick pings between the devices.
async function pair (t, fast = {}) {
  const model = fakeModel()
  const quick = { peerOptions: { pingInterval: 100 } }
  const f = await createMesh(t, net.bootstrap, { name: 'Fast', ...quick, engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, prefill: true, delay: 20, ...fast }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Slow', ...quick, engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true }) })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone', ...quick })
  t.after(() => Promise.all([f, s].map((m) => m.engine.close())))
  await link([f, s, phone])
  assert.equal(phone.plan({ model: model.id }).executor, f.id)
  return { model, f, s, phone }
}

test('an answer coming at a steady pace that goes silent moves within seconds of its own pace, not after the full ping wait', async (t) => {
  const { model, f, s, phone } = await pair(t)
  const run = phone.chat({ model: model.id, messages: MESSAGES })
  const { events, at } = await cutAfter(run, 4, [f])
  const { final } = await rest(run, events)
  const took = Date.now() - at
  assert.equal(text(events), ALL)
  assert.deepEqual(moves(events).map((m) => [m.from, m.to, m.code]), [[f.id, s.id, 'ERR_PEER_GONE']])
  assert.equal(final.route.executor, s.id)
  // Quiet for a second, then two for the ping's answer: not the ten that
  // 5 s and 5 s take.
  assert.ok(took >= 2500 && took < 6000, `${took} ms`)
})

test('an answer that pauses on a device that is alive keeps its device: the device answers the ping', async (t) => {
  const { model, f, phone } = await pair(t, { pauseAfter: 4 })
  const paused = once(f.engine, 'paused')
  const run = collect(phone.chat({ model: model.id, messages: MESSAGES }))
  await paused
  // Five times the time the pace-based probe waits before it pings.
  await new Promise((resolve) => setTimeout(resolve, 5000))
  f.engine.proceed()
  const { events, final } = await run
  assert.equal(text(events), ALL)
  assert.deepEqual(moves(events), [])
  assert.equal(final.route.executor, f.id)
})
