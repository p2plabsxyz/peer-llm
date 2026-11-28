// Two marks a request can carry, on meshes on a local DHT with fake engines:
// `agent: true`, a turn of an agent, which is never planned on a stranger's
// device, and `local: true`, which keeps a request on this device.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, waitFor, collect, failure, text } from './helpers/net.js'

let net
before(async () => { net = await testnet(29503) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]
let topics = 0
const publicTopic = () => `peer-llm-agent-turn-test-${process.pid}-${++topics}`

test('a request marked as an agent\'s turn is never planned on a public peer, whatever else it says', async (t) => {
  const model = fakeModel()
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', engine: new FakeEngine({ models: [model] }) })
  t.after(() => stranger.engine.close())
  await linkPublic([stranger, phone], publicTopic(), [{ serve: true }, { use: true }])

  // Without the mark it runs on the stranger's device: public use is on,
  // and nothing else has a model.
  const open = await collect(phone.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(open.final.route.public, true)
  assert.equal(text(open.events), 'Hello, world')
  assert.equal(stranger.engine.calls.length, 1)

  for (const extra of [{}, { public: true }, { public: undefined }, { mode: 'delegate', public: true }, { constraints: { minTrust: 0 }, public: true }]) {
    for (const ask of [{ model: model.id }, { model: 'auto' }, {}]) {
      const request = { ...ask, messages: MESSAGES, agent: true, ...extra }
      const plan = phone.plan(request)
      assert.equal(plan.ok, false, JSON.stringify(request))
      const { error, events } = await failure(phone.chat(request))
      assert.equal(error.code, 'ERR_NO_ROUTE')
      assert.equal(events.length, 0)
    }
  }
  const done = await failure(phone.complete({ model: model.id, prompt: 'Once', agent: true, public: true }))
  assert.equal(done.error.code, 'ERR_NO_ROUTE')
  assert.equal(stranger.engine.calls.length, 1)
  // Only `true` is the mark: anything else is a request like any other.
  for (const agent of [false, 'true', 1, null]) assert.equal(phone.plan({ model: model.id, agent }).route.public, true)
})

test('an agent\'s turn runs on the person\'s own devices as any private request does', async (t) => {
  const model = fakeModel()
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const own = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new FakeEngine({ models: [model], compute: 20 }) })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', engine: new FakeEngine({ models: [model], compute: 5000, memory: 64 * GiB }) })
  t.after(() => Promise.all([own, stranger].map((m) => m.engine.close())))
  await link([own, phone])
  await linkPublic([stranger, phone], publicTopic(), [{ serve: true }, { use: true }])

  for (const ask of [{ model: model.id }, { model: 'auto' }]) {
    const { events, final } = await collect(phone.chat({ ...ask, messages: MESSAGES, agent: true, public: true }))
    assert.equal(text(events), 'Hello, world')
    assert.deepEqual([final.route.executor, final.route.public], [own.id, false])
    // The route says it was planned as an agent's turn, from its first
    // event on: a caller behind a bridge checks that the mark arrived.
    assert.equal(events[0].route.agent, true)
    assert.equal(final.route.agent, true)
    assert.equal(phone.plan({ ...ask, messages: MESSAGES, agent: true }).route.agent, true)
  }
  assert.equal(stranger.engine.calls.length, 0)
  // A request without the mark has none in its route, and may go anywhere.
  for (const agent of [undefined, false, 'true', 1]) {
    const plain = await collect(phone.chat({ model: model.id, messages: MESSAGES, agent }))
    assert.equal('agent' in plain.events[0].route, false)
    assert.equal('agent' in plain.final.route, false)
  }
  // An answer that moved to another device keeps the mark.
  const second = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new FakeEngine({ models: [model], compute: 10, prefill: true }) })
  t.after(() => second.engine.close())
  await second.join(phone.invite(phone.meshes()[0].id))
  await second.private.swarm.flush()
  await waitFor(() => phone.peers().some((p) => p.id === second.id && p.memory && p.rtt !== null), { what: 'the second device' })
  own.engine.failAfter = 1
  const moved = await collect(phone.chat({ model: model.id, messages: MESSAGES, agent: true }))
  assert.equal(moved.final.route.recovered.length, 1)
  assert.deepEqual([moved.final.route.executor, moved.final.route.agent, moved.final.route.public], [second.id, true, false])
  own.engine.failAfter = null
  // With the person's own devices gone, it has nowhere to run.
  await Promise.all([own.close(), second.close()])
  const { error } = await failure(phone.chat({ model: model.id, messages: MESSAGES, agent: true, public: true }))
  assert.ok(['ERR_NO_ROUTE', 'ERR_PEER_GONE', 'ERR_NOT_CONNECTED'].includes(error.code), error.code)
  assert.equal(stranger.engine.calls.length, 0)
})

test('local: true keeps a request on this device, or it does not run', async (t) => {
  const model = fakeModel()
  const other = fakeModel({ name: 'Other-1B' })
  const desk = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new FakeEngine({ models: [model], compute: 5 }) })
  const studio = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [model, other], compute: 5000, memory: 64 * GiB }) })
  t.after(() => Promise.all([desk, studio].map((m) => m.engine.close())))
  await link([desk, studio])

  // Left to itself the mesh picks the faster device.
  assert.equal(desk.plan({ model: model.id }).executor, studio.id)
  for (const ask of [{ model: model.id }, { model: 'auto', messages: MESSAGES }, {}, { model: model.id, public: true }, { model: model.id, mode: 'delegate' }]) {
    const plan = desk.plan({ ...ask, local: true })
    assert.deepEqual([plan.ok, plan.executor, plan.route.local, plan.stages.map((s) => s.id)], [true, desk.id, true, [desk.id]], JSON.stringify(ask))
  }
  // No split with another device either.
  assert.equal(desk.plan({ model: model.id, mode: 'pipeline', local: true }).ok, false)
  const here = await collect(desk.chat({ model: model.id, messages: MESSAGES, local: true }))
  assert.deepEqual([here.final.route.executor, here.final.route.local], [desk.id, true])
  assert.equal(desk.engine.calls.length, 1)
  assert.equal(studio.engine.calls.length, 0)

  // A model this device does not have: nothing runs it.
  assert.equal(desk.plan({ model: other.id }).executor, studio.id)
  assert.equal(desk.plan({ model: other.id, local: true }).ok, false)
  assert.equal((await failure(desk.chat({ model: other.id, messages: MESSAGES, local: true }))).error.code, 'ERR_NO_ROUTE')
  // This device fails: the request fails with it, it does not move.
  desk.engine.refuse = { code: 'ERR_ENGINE', message: 'out of memory' }
  assert.equal((await failure(desk.chat({ model: model.id, messages: MESSAGES, local: true }))).error.code, 'ERR_ENGINE')
  desk.engine.refuse = null
  desk.engine.failAfter = 1
  assert.equal((await failure(desk.chat({ model: model.id, messages: MESSAGES, local: true }))).error.code, 'ERR_ENGINE')
  assert.equal(studio.engine.calls.length, 0)
  // Only `true` pins.
  for (const local of [false, 'true', 1, null]) assert.equal(desk.plan({ model: model.id, local }).executor, studio.id)
})
