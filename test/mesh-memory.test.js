// Memory as it is now: a model a device runs already is where requests for
// it go, whatever memory that device has left, so no second copy is loaded
// anywhere; and a device takes a part of a split model only when it has the
// memory for it now, not when it had it at its last advert.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, collect, tcpTransport } from './helpers/net.js'

let net
before(async () => { net = await testnet(27640) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]
// Round trips on a busy machine can pass the 25 ms stage bound.
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

function runsHere (mesh, other, modelId) {
  return mesh.graph().nodes.some((n) => n.id === other.id && n.running.includes(modelId))
}

test('a device that runs the model now gets the requests for it, though its free memory no longer holds the model', async (t) => {
  const model = fakeModel()
  // Its own chats loaded the model: what is left free cannot hold it again.
  const laptop = await createMesh(t, net.bootstrap, { name: 'Laptop', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * GiB, free: 300 * MiB, loaded: [model.id] }) })
  // A smaller device with room to lend for a split, and no copy of the model.
  const small = await createMesh(t, net.bootstrap, { name: 'Small', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 2 * GiB }) })
  t.after(() => Promise.all([laptop, small].map((m) => m.engine.close?.())))
  await link([laptop, small])
  await waitFor(() => runsHere(small, laptop, model.id), { what: 'the small device to hear the model runs on the laptop' })

  // Counting free memory alone, only the laptop and the small device together
  // hold it: a split, which would load a second copy and put part of it on
  // the small device. The copy that runs is used instead.
  const plan = small.plan({ model: model.id })
  assert.equal(plan.ok, true, plan.reason)
  assert.equal(plan.mode, 'delegate')
  assert.equal(plan.executor, laptop.id)
  assert.equal(plan.running, true)
  // The laptop plans its own request the same way.
  const own = laptop.plan({ model: model.id })
  assert.equal(own.mode, 'delegate')
  assert.equal(own.executor, laptop.id)

  const { final } = await collect(small.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(final.route.executor, laptop.id)
  assert.equal(laptop.engine.calls.length, 1)
  assert.equal(laptop.engine.calls[0].layout, null)
  assert.deepEqual(small.engine.stages, [])
})

test('a model that stops running here stops being sent here for nothing', async (t) => {
  const model = fakeModel({ name: 'Stops-1B' })
  const laptop = await createMesh(t, net.bootstrap, { name: 'Laptop', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * GiB, free: 300 * MiB, loaded: [model.id] }) })
  const small = await createMesh(t, net.bootstrap, { name: 'Small', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 2 * GiB }) })
  await link([laptop, small])
  await waitFor(() => runsHere(small, laptop, model.id), { what: 'the running model to be heard of' })
  // Let go of, as llama.cpp's idle timer does: the next advert says so at
  // once, and the laptop is planned by its memory again.
  laptop.engine.loaded = []
  laptop.engine.emit('instance', { model: model.id, key: 'local', state: 'stopped' })
  await waitFor(() => !runsHere(small, laptop, model.id), { what: 'the stop to be heard of' })
  const plan = small.plan({ model: model.id })
  assert.notEqual(plan.running, true)
})

test('strangers on the public mesh are not told which models run here', async (t) => {
  const model = fakeModel({ name: 'Private-1B' })
  const mesh = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new FakeEngine({ models: [model], loaded: [model.id] }) })
  await mesh._refreshCapabilities()
  assert.equal(mesh._advert('private').storage.models[0].running, true)
  assert.equal(mesh._advert('public').storage.models[0].running, undefined)
})

test('a device takes a part of a split model only with the memory for it now', async (t) => {
  const stage = await createMesh(t, net.bootstrap, { name: 'Stage', transport: tcpTransport, engine: new FakeEngine({ memory: 8 * GiB }) })
  await stage._refreshCapabilities()
  const head = { id: 'b'.repeat(64), scope: 'private' }
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), true)
  // Apps opened since its last advert took memory: a head planning from
  // that advert asks for more than is free now, and is turned away rather
  // than pushing this device into swap.
  stage.engine.free = 3 * GiB
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), false)
  assert.equal(await stage.pipelines.canStage(head, { budget: 3 * GiB }), true)
  // A part a little over what is free still fits within the slack.
  assert.equal(await stage.pipelines.canStage(head, { budget: 3.1 * GiB }), true)
})

test('a split whose stage cannot lend the planned part now fails as a refusal, not a swap', async (t) => {
  const model = fakeModel({ name: 'Split-1B' })
  // The head holds the model but not alone; the stage lends what is left.
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Stage', transport: tcpTransport, engine: new FakeEngine({ memory: 2 * GiB }) })
  t.after(() => Promise.all([h, s].map((m) => m.engine.close?.())))
  await link([h, s])
  await waitFor(() => h.graph().nodes.some((n) => n.id === s.id && n.capacity > GiB), { what: 'the head to hear what the stage lends' })
  const plan = h.plan({ model: model.id })
  assert.equal(plan.mode, 'pipeline', plan.reason)
  // The stage's memory goes to other apps before the head asks for its part.
  s.engine.free = 64 * MiB
  const err = await collect(h.chat({ model: model.id, messages: MESSAGES })).then(() => null, (e) => e)
  assert.ok(err, 'the chat fails')
  assert.deepEqual(s.engine.stages, [], 'the stage started nothing')
})
