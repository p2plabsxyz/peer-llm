// Waiting for room: a request that waits on the device that runs it says so,
// on that device and on the one that asked, and a request that every device
// able to run it turns away as busy waits and asks again. The route says
// which devices run a request and the memory each holds for it.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, collect, tcpTransport } from './helpers/net.js'
import { memoryNeed } from '../lib/layers.js'

let net
before(async () => { net = await testnet(27720) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]
// Round trips on a busy machine can pass the 25 ms stage bound.
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }
// What LlamaEngine says while two runs wait before this one, then one.
const WAITS = [{ reason: 'memory', ahead: 1 }, { reason: 'memory', ahead: 0 }]

const waitsOf = (events) => events.filter((e) => e.waiting !== undefined).map((e) => e.waiting)
const textOf = (events) => events.map((e) => e.delta?.content || '').join('')
const need = (model) => Math.round(memoryNeed(model.plan, { contextLength: 8192 }).total)

test('a request that waits for room here says so, then answers', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], waits: WAITS })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', engine })
  const started = Date.now()
  const { events, final } = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  // Each one says nothing but that, before the answer and its route.
  assert.deepEqual(events.slice(0, 4), [
    { delta: {}, waiting: { reason: 'memory', ahead: 1 } },
    { delta: {}, waiting: { reason: 'memory', ahead: 0 } },
    { delta: {}, waiting: false },
    { delta: {}, route: final.route }
  ])
  assert.equal(textOf(events), 'Hello, world')
  // The wait here ends with the request's time: 10 minutes when it names none.
  const timeout = engine.calls[0].timeout
  assert.ok(timeout > 9 * 60_000 && timeout <= 10 * 60_000 - (Date.now() - started) + 1000, `waits up to ${timeout} ms`)
  // It runs here alone: the route says so, with what the planner counts it holds.
  assert.deepEqual(final.route.devices, [{ id: mac.id, name: 'Mac', bytes: need(model), self: true }])
})

test('a device that asks hears that the device running its request waits there', async (t) => {
  const model = fakeModel({ name: 'Waits-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, waits: WAITS, waitDelay: 100 }) })
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  t.after(() => Promise.all([lender, asker].map((m) => m.engine.close())))
  await link([lender, asker])
  await waitFor(() => asker.models().some((m) => m.id === model.id), { what: 'the asker to hear of the model' })

  // What the asker's planner counts from the lender's advert.
  const plan = asker.plan({ model: model.id })
  assert.deepEqual(plan.route.devices, [{ id: lender.id, name: 'Lender', bytes: Math.round(plan.need.total), self: false }])
  const { events, final } = await collect(asker.chat({ model: model.id, messages: MESSAGES, timeout: 120_000 }))
  assert.deepEqual(waitsOf(events), [...WAITS, false])
  // It waited there, and only then did the answer begin.
  const route = events.findIndex((e) => e.route)
  assert.ok(route > events.findIndex((e) => e.waiting === false))
  assert.equal(textOf(events), 'Hello, world')
  assert.equal(final.route.executor, lender.id)
  assert.equal(final.route.devices[0].self, false)
  // The lender waits for room as long as the request may run.
  assert.equal(lender.engine.calls[0].timeout, 120_000)
})

test('a request to a device short of memory waits, asks again, and runs once memory is back', async (t) => {
  const model = fakeModel({ name: 'Short-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, pressure: 'warn' }) })
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  t.after(() => Promise.all([lender, asker].map((m) => m.engine.close())))
  await link([lender, asker])
  await waitFor(() => asker.models().some((m) => m.id === model.id), { what: 'the asker to hear of the model' })

  const started = Date.now()
  const chat = asker.chat({ model: model.id, messages: MESSAGES })
  // The lender would swap to load it: busy, and no other device has it.
  assert.deepEqual((await chat.next()).value, { delta: {}, waiting: { reason: 'busy', ahead: 0 } })
  assert.equal(lender.engine.calls.length, 0)
  // Its other apps let go of their memory.
  lender.engine.pressure = 'normal'
  const { events, final } = await collect(chat)
  assert.ok(Date.now() - started >= 2000, 'asked again after a wait')
  assert.deepEqual(events[0], { delta: {}, waiting: false })
  assert.ok(events[1].route)
  assert.equal(textOf(events), 'Hello, world')
  assert.equal(final.route.executor, lender.id)
  // Busy is not a failure.
  assert.equal(asker.cooldowns.has(lender.id), false)
})

test('a waiting request that is stopped stops waiting, here and on the other device', async (t) => {
  const model = fakeModel({ name: 'Stop-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, waits: [{ reason: 'memory', ahead: 0 }], waitDelay: 60_000 }) })
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  t.after(() => Promise.all([lender, asker].map((m) => m.engine.close())))
  await link([lender, asker])
  await waitFor(() => asker.models().some((m) => m.id === model.id), { what: 'the asker to hear of the model' })

  const stop = new AbortController()
  const chat = asker.chat({ model: model.id, messages: MESSAGES }, { signal: stop.signal })
  assert.deepEqual((await chat.next()).value, { delta: {}, waiting: { reason: 'memory', ahead: 0 } })
  const next = chat.next()
  stop.abort()
  await assert.rejects(next, { code: 'ERR_ABORTED' })
  await waitFor(() => lender.engine.calls[0]?.aborted, { what: 'the lender to stop waiting' })
  assert.equal(lender.router.running, 0)
})

test('the route of a split names every device and the memory each holds', async (t) => {
  const model = fakeModel()
  const head = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const one = await createMesh(t, net.bootstrap, { name: 'One', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x11 }) })
  const two = await createMesh(t, net.bootstrap, { name: 'Two', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x22 }) })
  t.after(() => Promise.all([head, one, two].map((m) => m.engine.close())))
  await link([head, one, two])

  const plan = head.plan({ model: model.id })
  assert.equal(plan.mode, 'pipeline')
  const names = { [head.id]: 'Head', [one.id]: 'One', [two.id]: 'Two' }
  assert.deepEqual(plan.route.devices, plan.stages.map((s) => ({ id: s.id, name: names[s.id], bytes: Math.round(s.bytes), self: s.id === head.id })))
  assert.ok(plan.route.devices.length >= 2)
  assert.ok(plan.route.devices.every((d) => d.bytes > 0))
  // Together they hold the whole model.
  const total = plan.route.devices.reduce((sum, d) => sum + d.bytes, 0)
  assert.ok(total >= need(model), `${total} of ${need(model)}`)

  // The chat says the same, at its start and its end.
  const { events, final } = await collect(head.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(events.find((e) => e.route).route.devices, plan.route.devices)
  assert.deepEqual(final.route.devices, plan.route.devices)
})
