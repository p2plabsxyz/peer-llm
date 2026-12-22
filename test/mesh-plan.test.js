// Planning around what runs now and what just failed: a loaded pipeline
// keeps serving, round trips stuck behind a transfer are not path latency,
// refusals say why, and a device that failed sits out for a while.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { MeshError } from '../lib/router.js'
import { schedule } from '../lib/scheduler.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, isLinked, waitFor, once, collect, failure, tcpTransport } from './helpers/net.js'

let net
before(async () => { net = await testnet(27580) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]
// Round trips on a busy machine can pass the 25 ms stage bound; tests that
// are about it set the round trips themselves.
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

// A head that cannot hold the model alone and two devices that lend: the
// three together hold it.
async function cluster (t, { head = {}, one = {}, two = {}, scheduler = LOOSE } = {}) {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler, engine: new FakeEngine({ models: [model], memory: 700 * MiB, ...head }) })
  const s1 = await createMesh(t, net.bootstrap, { name: 'One', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x11, ...one }) })
  const s2 = await createMesh(t, net.bootstrap, { name: 'Two', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x22, ...two }) })
  t.after(() => Promise.all([h, s1, s2].map((m) => m.engine.close())))
  await link([h, s1, s2])
  return { model, h, s1, s2 }
}

async function joinMesh (mesh, other) {
  await mesh.join(other.invite(other.meshes()[0].id))
  await mesh.private.swarm.flush()
  await waitFor(() => isLinked(other, mesh) && isLinked(mesh, other), { what: 'the new device to connect' })
}

// Sets the round trips `mesh` measured to `peer`, in ms, oldest first, and
// the average it shows. Its own pings stop, so no new sample comes in.
function measured (mesh, peer, samples, average = samples.at(-1)) {
  const manager = mesh.private.manager
  clearInterval(manager.timer)
  const conn = manager.peers.get(peer.id).connection
  const now = Date.now()
  conn.samples = samples.map((rtt) => ({ rtt, at: now }))
  conn.rtt = average
  return conn
}

function peer (mesh, other) {
  return mesh.peers().find((p) => p.id === other.id)
}

// What the scheduler alone makes of `mesh`'s graph now, with no pipeline
// running.
function fresh (mesh, model, request = {}) {
  const constraints = { ...mesh.schedulerOpts.constraints, minTrust: 1 }
  return schedule({ model: { id: model.id }, mode: 'auto', contextLength: 8192, constraints, ...request }, mesh.graph(), mesh._plan(mesh.resolveModel(model.id)))
}

test('a loaded pipeline keeps serving when this device could run the model partly in RAM', async (t) => {
  const { model, h } = await cluster(t, { head: { unified: false, ram: 4 * GiB } })
  await collect(h.chat({ messages: MESSAGES, mode: 'pipeline' }))
  assert.equal(h.engine.calls.length, 1)
  // From scratch, this device alone...
  const alone = fresh(h, model)
  assert.deepEqual({ mode: alone.mode, executor: alone.executor }, { mode: 'delegate', executor: h.id })
  assert.ok(alone.tiers.ram > 0)
  // ...but the model is not loaded a second time while the split runs.
  assert.deepEqual({ mode: h.plan({ model: model.id }).mode, live: h.plan({ model: model.id }).live }, { mode: 'pipeline', live: true })
  const again = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(again.final.route.mode, 'pipeline')
  assert.equal(h.engine.calls[1].layout.key, h.engine.calls[0].layout.key)
})

test('a loaded pipeline keeps serving when a new plan could not hold the model', async (t) => {
  // Lenders without a GPU: what they lend comes out of their free memory,
  // so once the layers are in, they offer little.
  const { model, h, s1, s2 } = await cluster(t, { one: { liveFree: true, gpu: false }, two: { liveFree: true, gpu: false } })
  const built = []
  h.on('pipeline', (info) => built.push(info))
  const first = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(first.final.route.mode, 'pipeline')
  const { key } = h.engine.calls[0].layout
  const running = h.sessions.get(model.id).stages

  for (const s of [s1, s2]) {
    await s._refreshCapabilities()
    s._broadcast()
  }
  await waitFor(() => [s1, s2].every((s) => peer(h, s).memory.budget < 100 * MiB), { what: 'the lenders to offer less' })
  // From scratch, the devices could not hold it...
  assert.equal(fresh(h, model).ok, false)
  // ...but the pipeline that holds it now runs it.
  const plan = h.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.live, true)
  assert.equal(plan.mode, 'pipeline')
  assert.equal(plan.executor, h.id)
  assert.deepEqual(plan.stages, running)
  assert.deepEqual(plan.route.stages.map((s) => s.id), running.map((s) => s.id))
  const again = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(again.final.finish_reason, 'stop')
  assert.deepEqual(again.final.route.stages.map((s) => s.id), running.map((s) => s.id))
  assert.equal(h.engine.calls[1].layout.key, key)
  assert.equal(built.length, 1)
  assert.equal(s1.engine.stages.length, 1)
  assert.equal(s2.engine.stages.length, 1)

  // Not for a request that may not use a pipeline, or leaves out a device of it.
  assert.equal(h.plan({ model: model.id, mode: 'delegate' }).ok, false)
  assert.equal(h.plan({ model: model.id }, { exclude: [s1.id] }).ok, false)
  assert.equal(h.plan({ model: model.id }, { exclude: [h.id] }).ok, false)
  assert.equal(h.plan({ model: model.id }, { local: true }).ok, false)
  // A pipeline still being built counts too.
  const entry = h.sessions.get(model.id)
  entry.opening = Promise.resolve()
  assert.equal(h.plan({ model: model.id }).live, true)
  entry.opening = null
  // One that failed does not.
  entry.failed = true
  assert.equal(h.plan({ model: model.id }).ok, false)
  entry.failed = false
})

test('a request from another device runs on the pipeline its head has loaded', async (t) => {
  const { model, h, s1, s2 } = await cluster(t, { one: { liveFree: true, gpu: false }, two: { liveFree: true, gpu: false } })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await joinMesh(phone, h)
  await collect(h.chat({ messages: MESSAGES }))
  for (const s of [s1, s2]) {
    await s._refreshCapabilities()
    s._broadcast()
  }
  await waitFor(() => [s1, s2].every((s) => peer(h, s).memory.budget < 100 * MiB), { what: 'the lenders to offer less' })
  const { final } = await collect(phone.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(final.route.executor, h.id)
  assert.deepEqual({ ...final.route.served, devices: undefined }, { mode: 'pipeline', stages: 3, devices: undefined })
  // The head says how it split it: every device by name, with its layers.
  assert.equal(final.route.served.devices.length, 3)
  assert.ok(final.route.served.devices.every((d) => d.name && Number.isInteger(d.layers) && d.layers > 0))
  assert.equal(h.engine.calls.length, 2)
  assert.equal(h.engine.calls[1].layout.key, h.engine.calls[0].layout.key)
})

test('a chat on a loaded pipeline reports the stages that run it', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  await collect(h.chat({ messages: MESSAGES }))
  const running = h.sessions.get(model.id).stages.map((s) => s.id)
  assert.deepEqual([...running].sort(), [h.id, s1.id, s2.id].sort())

  // A device joins that could hold the rest of the model on its own.
  const big = await createMesh(t, net.bootstrap, { name: 'Big', transport: tcpTransport, engine: new FakeEngine({ memory: 4 * GiB, compute: 1000 }) })
  t.after(() => big.engine.close())
  await joinMesh(big, h)
  // It is the nearest too, so it ranks first whatever the round trips were.
  measured(h, s1, [5])
  measured(h, s2, [5])
  measured(h, big, [1])
  // From scratch, the head and that one would do...
  assert.deepEqual(fresh(h, model).stages.map((s) => s.id).sort(), [h.id, big.id].sort())
  // ...but the pipeline that is up runs it, and the route says so.
  const plan = h.plan({ model: model.id })
  assert.equal(plan.live, true)
  assert.deepEqual(plan.route.stages.map((s) => s.id), running)
  const { final } = await collect(h.chat({ messages: MESSAGES }))
  assert.deepEqual(final.route.stages.map((s) => s.id), running)
  assert.equal(big.engine.stages.length, 0)
})

test('round trips stuck behind a transfer do not keep a device out of a pipeline', async (t) => {
  // The stage bound as it ships: 25 ms.
  const { model, h, s1, s2 } = await cluster(t, { scheduler: {} })
  // The head's pings waited behind layers going out: the average is far
  // past the bound, the path is not.
  const conns = [s1, s2].map((s) => measured(h, s, [2, 900, 1500], 1100))
  const plan = h.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.mode, 'pipeline')
  assert.ok(plan.estimate.latency <= 25, `latency ${plan.estimate.latency}`)
  // What the head shows is the average; what it plans with and advertises
  // is the path.
  assert.equal(peer(h, s1).rtt, 1100)
  assert.equal(h.private.manager.links()[s1.id.slice(0, 16)], 2)
  assert.equal(h._advert('private').links[s2.id.slice(0, 16)], 2)

  // Samples older than a minute do not count: with only slow ones left the
  // devices are too slow to split with, and the refusal says so.
  for (const conn of conns) conn.samples[0].at -= 61_000
  const late = h.plan({ model: model.id })
  assert.equal(late.ok, false)
  assert.equal(late.reason, 'not-enough-memory')
  assert.equal(late.cause, 'stage-latency')
  assert.equal(late.bound, 25)
  await assert.rejects(collect(h.chat({ messages: MESSAGES })), (err) => {
    assert.equal(err.code, 'ERR_NO_ROUTE')
    assert.equal(err.message, 'The devices that could share this model are too slow to split it with: their round trips are over 25 ms')
    return true
  })
  // With none left at all, the average stands in.
  for (const conn of conns) conn.samples = []
  assert.equal(h.private.manager.peers.get(s1.id).minRtt, 1100)
})

test('a refusal says why: memory, devices to split with, their build, round trips, or no model', async (t) => {
  const model = fakeModel()
  const huge = fakeModel({ name: 'Huge-70B', layers: 80, layerBytes: GiB })

  // Alone: it runs here, but a split needs another device that lends.
  const alone = await createMesh(t, [], { name: 'Alone', transport: tcpTransport, network: false, engine: new FakeEngine({ models: [model, huge] }) })
  assert.equal(alone.plan({ model: model.id }).ok, true)
  const split = alone.plan({ model: model.id, mode: 'pipeline' })
  assert.equal(split.reason, 'not-enough-memory')
  assert.equal(split.cause, 'no-lenders')
  await assert.rejects(collect(alone.chat({ model: model.id, mode: 'pipeline', messages: MESSAGES })), { code: 'ERR_NO_ROUTE', message: 'No other device lends memory to split this model with' })
  // Too big for anything: the memory it needs, in GB.
  const big = alone.plan({ model: huge.id })
  assert.equal(big.cause, 'memory')
  await assert.rejects(collect(alone.chat({ model: huge.id, messages: MESSAGES })), (err) => {
    assert.match(err.message, /^The connected devices do not have the \d+\.\d GB this model needs$/)
    return true
  })

  // Lenders that run another llama.cpp build cannot take part.
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model] }) })
  const other = await createMesh(t, net.bootstrap, { name: 'Other', transport: tcpTransport, engine: new FakeEngine({ build: 99999 }) })
  await link([h, other])
  const mismatch = h.plan({ model: model.id, mode: 'pipeline' })
  assert.equal(mismatch.cause, 'engine')
  await assert.rejects(collect(h.chat({ messages: MESSAGES, mode: 'pipeline' })), { message: 'The devices that lend memory run a different llama.cpp build' })

  // A device that cannot open tunnels cannot lead a split.
  const r = await createMesh(t, [], { name: 'NoTunnels', network: false, engine: new FakeEngine({ models: [model] }) })
  assert.equal(r.plan({ model: model.id, mode: 'pipeline' }).cause, 'no-head')
  await assert.rejects(collect(r.chat({ messages: MESSAGES, mode: 'pipeline' })), { message: 'No device that has this model can split it across devices' })

  // Not asked to split: the only device with the model is too small and
  // leads no splits. Memory is what is missing, until a device lends enough
  // for a split it could lead.
  const small = await createMesh(t, net.bootstrap, { name: 'Small', transport: tcpTransport, share: { stage: false }, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', scheduler: LOOSE })
  await link([small, asker])
  const short = asker.plan({ model: model.id })
  assert.equal(short.reason, 'not-enough-memory')
  assert.equal(short.cause, 'memory')
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, engine: new FakeEngine({ memory: 4 * GiB }) })
  t.after(() => lender.engine.close())
  await joinMesh(lender, small)
  await waitFor(() => isLinked(asker, lender) && asker.plan({ model: model.id }).cause === 'no-head', { what: 'the lender to count' })

  // The only device with the model is too far away.
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await joinMesh(phone, h)
  measured(phone, h, [300])
  const far = phone.plan({ model: model.id })
  assert.equal(far.ok, false)
  assert.equal(far.cause, 'latency')
  assert.equal(far.bound, 250)
  await assert.rejects(collect(phone.chat({ model: model.id, messages: MESSAGES })), { code: 'ERR_NO_ROUTE', message: 'The devices that can run this model are too far away: their round trips are over 250 ms' })
  const delegate = phone.plan({ model: model.id, mode: 'delegate' })
  assert.equal(delegate.reason, 'no-executor')
  assert.equal(delegate.cause, 'latency')

  // No model anywhere: the words apps look for.
  const empty = await createMesh(t, [], { name: 'Empty', network: false })
  await assert.rejects(collect(empty.chat({ messages: MESSAGES })), (err) => {
    assert.equal(err.code, 'ERR_NO_ROUTE')
    assert.match(err.message, /^No model to run/)
    return true
  })
})

test('a request kept to the person\'s own devices that only a stranger could run says so', async (t) => {
  const model = fakeModel({ name: 'Open-1B' })
  const huge = fakeModel({ name: 'Huge-70B', layers: 80, layerBytes: GiB })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', engine: new FakeEngine({ models: [model] }) })
  const me = await createMesh(t, net.bootstrap, { name: 'Me', engine: new FakeEngine({ models: [huge] }) })
  const bare = await createMesh(t, net.bootstrap, { name: 'Bare' })
  await linkPublic([stranger, me, bare], `peer-llm-plan-own-${process.pid}`, [{ serve: true }, { use: true }, { use: true }])
  await waitFor(() => me.models().length === 2 && bare.models().length === 1, { what: 'the stranger\'s model' })
  assert.equal(me.plan({ model: model.id }).route.public, true)

  // An agent's turn or a private question, by name or with auto, with a
  // model too big here or none at all.
  const SAYS = 'This stays on your own devices, and none of them can run it now'
  for (const [asker, ref] of [[me, model.id], [me, 'auto'], [bare, model.id], [bare, 'auto']]) {
    for (const kept of [{ public: false }, { agent: true }]) {
      const plan = asker.plan({ model: ref, messages: MESSAGES, ...kept })
      assert.equal(plan.ok, false)
      assert.equal(plan.cause, 'own-only', JSON.stringify({ asker: asker.name, ref, ...kept }))
    }
    await assert.rejects(collect(asker.chat({ model: ref, messages: MESSAGES, public: false })), { code: 'ERR_NO_ROUTE', message: SAYS })
  }
  assert.equal(stranger.engine.calls.length, 0)

  // Not when no stranger could run it either, nor only this device was
  // asked, nor with public use off.
  assert.equal(me.plan({ model: huge.id, public: false }).cause, 'memory')
  assert.notEqual(me.plan({ model: model.id, local: true }).cause, 'own-only')
  await me.setPublic({ use: false })
  assert.equal(me.plan({ model: 'auto', messages: MESSAGES, public: false }).cause, 'memory')
  await me.setPublic({ use: true })

  // A cause about the person's own device stays: its round trip.
  const far = await createMesh(t, net.bootstrap, { name: 'Far', engine: new FakeEngine({ models: [model] }) })
  await link([me, far])
  measured(me, far, [300])
  assert.equal(me.plan({ model: model.id, public: false }).cause, 'latency')
})

test('a device that fails sits out longer each time, up to ten minutes, and a success ends it', async (t) => {
  const mesh = await createMesh(t, [], { network: false })
  const id = 'ab'.repeat(32)
  const fail = (code = 'ERR_ENGINE', extra = {}) => mesh._cool(id, new MeshError('It failed', code, extra))
  const left = () => (mesh.cooldowns.get(id)?.until || 0) - Date.now()
  const near = (ms) => Math.abs(left() - ms) < 1000
  // As if the last failure was a while ago.
  const apart = () => { mesh.cooldowns.get(id).at -= 5000 }

  fail()
  assert.ok(near(60_000), `${left()}`)
  apart()
  fail()
  assert.ok(near(120_000), `${left()}`)
  for (const ms of [240_000, 480_000, 600_000, 600_000]) {
    apart()
    fail()
    assert.ok(near(ms), `${left()} for ${ms}`)
  }
  mesh._warm(id)
  assert.equal(mesh.cooldowns.has(id), false)

  // Failures close together are one: every request on a connection that
  // dropped fails at once.
  fail()
  fail()
  fail()
  assert.equal(mesh.cooldowns.get(id).strikes, 1)
  assert.ok(near(60_000), `${left()}`)
  mesh._warm(id)

  // One failure that reaches the mesh twice, from a run and from its
  // pipeline, counts once, however far apart.
  const err = new MeshError('A stage went away', 'ERR_PEER_GONE', { peer: id })
  mesh._cool(id, err)
  apart()
  mesh._cool(id, err)
  assert.equal(mesh.cooldowns.get(id).strikes, 1)
  mesh._warm(id)

  // Busy, the request's own errors, a stop and this device itself do not count.
  fail('ERR_BUSY')
  fail('ERR_STAGE_REFUSED', { reason: 'ERR_BUSY' })
  fail('ERR_BAD_REQUEST')
  fail('ERR_CONTEXT')
  fail('ERR_ABORTED')
  mesh._cool(mesh.id, new MeshError('Here', 'ERR_ENGINE'))
  mesh._cool('not a device', new MeshError('Bad', 'ERR_ENGINE'))
  assert.equal(mesh.cooldowns.size, 0)

  // Failures long past are forgotten.
  fail()
  apart()
  fail()
  mesh.cooldowns.get(id).until = Date.now() - 10 * 60_000 - 1
  apart()
  fail()
  assert.equal(mesh.cooldowns.get(id).strikes, 1)
  assert.ok(near(60_000))
  // And dropped from the list.
  mesh.cooldowns.get(id).until = Date.now() - 10 * 60_000 - 1
  mesh._reapSessions()
  assert.equal(mesh.cooldowns.size, 0)
})

test('two requests cut off by one disconnect are one failure', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], pauseAfter: 1 })
  t.after(() => engine.close())
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const e = await createMesh(t, net.bootstrap, { name: 'E', engine })
  await link([a, e])
  let waiting = 0
  const paused = new Promise((resolve) => engine.on('paused', () => { if (++waiting === 2) resolve() }))
  const chats = [a.chat({ messages: MESSAGES }), a.chat({ messages: MESSAGES })]
  for (const chat of chats) for (let i = 0; i < 3; i++) await chat.next()
  await paused
  await e.close()
  const results = await Promise.all(chats.map((chat) => failure(chat)))
  assert.deepEqual(results.map((r) => r.error?.code), ['ERR_PEER_GONE', 'ERR_PEER_GONE'])
  assert.equal(a.cooldowns.get(e.id).strikes, 1)
  assert.ok(a.cooldowns.get(e.id).until - Date.now() <= 60_000)
})

test('a device that failed before its first token sits out while another can run the request', async (t) => {
  const model = fakeModel()
  const fast = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [model], compute: 1000, refuse: { code: 'ERR_ENGINE', message: 'llama.cpp could not load it', times: 1 } }) })
  const slow = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50 }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([fast, slow, a])
  assert.equal(a.plan({ model: model.id }).executor, fast.id)

  const first = await collect(a.chat({ messages: MESSAGES }))
  assert.equal(first.final.route.executor, slow.id)
  const cooldown = peer(a, fast).cooldown
  assert.ok(cooldown > 55_000 && cooldown <= 60_000, `cooldown ${cooldown}`)
  assert.equal(peer(a, slow).cooldown, 0)

  // The next request goes to the slow one straight away.
  const plan = a.plan({ model: model.id })
  assert.equal(plan.executor, slow.id)
  assert.ok(plan.reasons.some((r) => r.id === fast.id && r.reason === 'cooldown'))
  await collect(a.chat({ messages: MESSAGES }))
  assert.equal(fast.engine.calls.length, 1)
  assert.equal(slow.engine.calls.length, 2)

  // With the slow one gone the fast one is all there is: it runs it, and
  // the success ends its cooldown.
  await slow.close()
  await waitFor(() => !peer(a, slow), { what: 'the slow one to go' })
  const { final } = await collect(a.chat({ messages: MESSAGES }))
  assert.equal(final.route.executor, fast.id)
  assert.equal(peer(a, fast).cooldown, 0)
  assert.equal(a.cooldowns.size, 0)
})

test('a stage whose RPC server crashed sits out of the next pipeline', async (t) => {
  const { model, h, s1, s2 } = await cluster(t)
  const s3 = await createMesh(t, net.bootstrap, { name: 'Three', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x33 }) })
  t.after(() => s3.engine.close())
  await joinMesh(s3, h)
  await collect(h.chat({ messages: MESSAGES }))
  const lost = h.sessions.get(model.id).peers[0]
  const lender = [s1, s2, s3].find((m) => m.id === lost)

  const failed = once(h.pipelines, 'session-failed')
  lender.engine.crashStage()
  const [, err] = await failed
  assert.equal(err.peer, lost)
  await waitFor(() => h.status().pipelines.length === 0, { what: 'the pipeline to go' })
  assert.ok(peer(h, lender).cooldown > 50_000)

  const { events } = await collect(h.chat({ messages: MESSAGES }))
  const used = events[0].route.stages.map((s) => s.id)
  assert.equal(used.includes(lost), false)
  assert.equal(used.length, 3)
  // The two that ran it did their part.
  for (const id of used) if (id !== h.id) assert.equal(h.peers().find((p) => p.id === id).cooldown, 0)
  assert.ok(peer(h, lender).cooldown > 50_000)
})

// A device without a model of its own, in the cluster's mesh, that sees the
// head can run the model as a split.
async function phoneFor (t, h, model) {
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone', scheduler: LOOSE })
  await joinMesh(phone, h)
  await waitFor(() => phone.plan({ model: model.id }).ok, { what: 'the phone to see the split' })
  return phone
}

test('a stage busy with another head makes the head that serves a request busy, not failed', async (t) => {
  const { model, h, s1 } = await cluster(t)
  // Another device, which lends nothing itself, holds s1 for a pipeline of
  // its own.
  const other = await createMesh(t, net.bootstrap, { name: 'Other', transport: tcpTransport, share: { stage: false }, engine: new FakeEngine({ memory: 700 * MiB }) })
  t.after(() => other.engine.close())
  await joinMesh(other, h)
  await waitFor(() => isLinked(other, s1), { what: 'the other head to reach s1' })
  const held = await other.pipelines.open(fakeModel({ name: 'Other-1B' }).id, [{ id: s1.id, layers: 4, bytes: 100 * MiB }, { id: other.id, layers: 4, head: true }])
  t.after(() => held.close())
  const phone = await phoneFor(t, h, model)

  // It waits and asks again, until its time runs out.
  const { error, events } = await failure(phone.chat({ model: model.id, messages: MESSAGES, timeout: 3000 }))
  assert.equal(error.code, 'ERR_BUSY')
  // A stage busy with other requests: the head is, for this one.
  assert.deepEqual(events, [{ delta: {}, waiting: { reason: 'busy', ahead: 0, why: 'slots', devices: [{ id: h.id, name: h.name, why: 'slots' }] } }])
  // Busy is not a failure, on either device.
  assert.equal(peer(phone, h).cooldown, 0)
  assert.equal(peer(h, s1).cooldown, 0)
  assert.equal(h.engine.calls.length, 0)
})

test('a head serving another device plans around a stage that could not start', async (t) => {
  const { model, h, s1 } = await cluster(t, { one: { stageError: 'out of memory' } })
  const phone = await phoneFor(t, h, model)

  const { error } = await failure(phone.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(error.code, 'ERR_STAGE_REFUSED')
  // The head heard which device failed, and its error told the phone: the
  // stage sits out on both, the head on neither.
  assert.ok(peer(h, s1).cooldown > 50_000, `cooldown ${peer(h, s1).cooldown}`)
  assert.equal(error.peer, s1.id)
  assert.ok(peer(phone, s1).cooldown > 50_000)
  assert.equal(peer(phone, h).cooldown, 0)

  // Another device lends: the head runs the next request without s1.
  const s3 = await createMesh(t, net.bootstrap, { name: 'Three', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x33 }) })
  t.after(() => s3.engine.close())
  await joinMesh(s3, h)
  const { final } = await collect(phone.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(final.route.executor, h.id)
  assert.deepEqual({ ...final.route.served, devices: undefined }, { mode: 'pipeline', stages: 3, devices: undefined })
  // The head says how it split it: every device by name, with its layers.
  assert.equal(final.route.served.devices.length, 3)
  assert.ok(final.route.served.devices.every((d) => d.name && Number.isInteger(d.layers) && d.layers > 0))
  assert.equal(s1.engine.stages.length, 0)
  assert.equal(s3.engine.stages.length, 1)
  assert.equal(peer(phone, h).cooldown, 0)
})

// A device that says, of every request sent to it, that a stage of its split
// failed: `target()` is the device it names.
function naming (mesh, target) {
  mesh._serve = async function * () { // eslint-disable-line require-yield
    throw new MeshError('A device in the pipeline went away', 'ERR_PEER_GONE', { peer: target() })
  }
}

test('a device\'s word that a stage of its split failed rests only a device that can be one', async (t) => {
  const model = fakeModel()
  const lender = (name) => createMesh(t, net.bootstrap, { name, transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB }) })
  // The asker has no model. One device of its mesh has it, another lends
  // memory for splits, a third lends none (no way to tunnel, as a phone).
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', scheduler: LOOSE })
  const executor = await createMesh(t, net.bootstrap, { name: 'Executor', transport: tcpTransport, engine: new FakeEngine({ models: [model], memory: 4 * GiB }) })
  const stage = await lender('Stage')
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone', engine: new FakeEngine({ memory: 600 * MiB }) })
  t.after(() => Promise.all([executor, stage, phone].map((m) => m.engine.close())))
  await link([asker, executor, stage, phone])
  // A device of another mesh of the asker's, which the executor is not in.
  const work = await asker.create('work')
  const other = await lender('Other')
  t.after(() => other.engine.close())
  await other.join(work.code)
  await other.private.swarm.flush()
  await waitFor(() => isLinked(asker, other) && isLinked(other, asker), { what: 'the device of the other mesh' })
  assert.equal(peer(asker, stage).roles.stage, true)
  assert.equal(peer(asker, phone).roles.stage, false)

  let target = other.id
  naming(executor, () => target)
  const ask = () => failure(asker.chat({ model: model.id, messages: MESSAGES }))
  const rests = (m) => peer(asker, m).cooldown > 0
  const forget = () => { asker.cooldowns.clear(); asker._named.clear() }

  // A device that shares no mesh with the executor is no stage of its
  // split: it stays in the plans, and the failure is the executor's own.
  assert.equal((await ask()).error.code, 'ERR_PEER_GONE')
  assert.equal(rests(other), false)
  assert.equal(rests(executor), true)
  // Nor is one that lends no memory for splits.
  forget()
  target = phone.id
  await ask()
  assert.equal(rests(phone), false)
  assert.equal(rests(executor), true)
  // Nor a device nobody here ever met: nothing is kept for it, and the
  // executor is left in the plans, as for a stage that went away for good.
  forget()
  target = 'ab'.repeat(32)
  await ask()
  assert.equal(asker.cooldowns.size, 0)
  // One that lends in a mesh with the executor can be: it rests, and the
  // executor does not, as when an honest head loses a stage.
  forget()
  target = stage.id
  const lost = await ask()
  assert.equal(lost.error.peer, stage.id)
  assert.equal(rests(stage), true)
  assert.equal(rests(executor), false)
  // The asker itself is never rested by anyone's word.
  forget()
  target = asker.id
  await ask()
  assert.equal(asker.cooldowns.has(asker.id), false)
  assert.equal(rests(executor), true)
})

test('a device is believed about failed stages three times a minute, then the failure is its own', async (t) => {
  const model = fakeModel()
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', scheduler: LOOSE })
  const executor = await createMesh(t, net.bootstrap, { name: 'Executor', transport: tcpTransport, engine: new FakeEngine({ models: [model], memory: 4 * GiB }) })
  const stages = []
  for (const name of ['One', 'Two', 'Three', 'Four', 'Five']) stages.push(await createMesh(t, net.bootstrap, { name, transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB }) }))
  t.after(() => Promise.all([executor, ...stages].map((m) => m.engine.close())))
  await link([asker, executor, ...stages])
  // It names another device each time it is asked.
  let asked = 0
  naming(executor, () => stages[asked++ % stages.length].id)
  const rested = () => stages.filter((s) => peer(asker, s).cooldown > 0).length

  // One request: three tries, each fails with a stage named, each believed.
  await failure(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(asked, 3)
  assert.equal(rested(), 3)
  assert.equal(peer(asker, executor).cooldown, 0)
  // The fourth in the minute is its own failure: no other device rests,
  // and it does.
  await failure(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(rested(), 3)
  assert.ok(peer(asker, executor).cooldown > 50_000)
  // However often it is asked.
  for (let i = 0; i < 3; i++) await failure(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(rested(), 3)
  // A minute on, it is believed again, and what it said before is let go.
  const later = Date.now() + 61_000
  assert.equal(asker._namedStage(executor.id, stages[4].id, later), stages[4].id)
  assert.equal(asker._named.get(executor.id).length, 1)
  // A stage whose last word that it lends is out of date is none.
  assert.equal(asker._namedStage(executor.id, stages[3].id, later + 10 * 60_000), executor.id)
  // Naming itself is its own failure, and counts for nothing.
  assert.equal(asker._namedStage(executor.id, executor.id), executor.id)
})

test('a device whose engine loses a GPU offers what is left at once', async (t) => {
  const engine = new FakeEngine({ models: [fakeModel()], memory: 8 * GiB })
  const mesh = await createMesh(t, [], { name: 'Lost', network: false, engine })
  t.after(() => engine.close())
  assert.equal(mesh.budget(), 8 * GiB)
  // llama.cpp could not start on the GPU: the engine says so, and the mesh
  // reads what is left well before its next look (every 10 s).
  engine.memory = 3 * GiB
  engine.emit('devices')
  await waitFor(() => mesh.budget() === 3 * GiB, { timeout: 2000, what: 'what is left' })
})
