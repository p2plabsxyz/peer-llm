// Waiting for room: a request that waits on the device that runs it says so,
// on that device and on the one that asked, and a request that every device
// able to run it turns away as busy waits and asks again. The route says
// which devices run a request and the memory each holds for it.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, waitFor, collect, failure, tcpTransport } from './helpers/net.js'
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
  // Each wait names the device it waits on.
  const there = [{ id: lender.id, name: 'Lender' }]
  assert.deepEqual(waitsOf(events), [...WAITS.map((w) => ({ ...w, devices: there })), false])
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
  // The lender would swap to load it: busy, and no other device has it. It
  // says why, and the asker names it.
  assert.deepEqual((await chat.next()).value, { delta: {}, waiting: { reason: 'busy', ahead: 0, why: 'memory', devices: [{ id: lender.id, name: 'Lender', why: 'memory' }] } })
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

// A lender of Short-1B under memory pressure, and a device that asks it.
async function shortOfMemory (t, asker = {}) {
  const model = fakeModel({ name: 'Short-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, pressure: 'warn' }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Asker', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }), ...asker })
  t.after(() => Promise.all([lender, a].map((m) => m.engine.close())))
  await link([lender, a])
  await waitFor(() => a.models().some((m) => m.id === model.id), { what: 'the asker to hear of the model' })
  return { model, lender, asker: a }
}

test('when every device that can run it is short of memory, the request ends after memoryWait, saying so', async (t) => {
  const { model, lender, asker } = await shortOfMemory(t, { limits: { memoryWait: 1500 } })
  const started = Date.now()
  const { error, events } = await failure(asker.chat({ model: model.id, messages: MESSAGES }))
  const took = Date.now() - started
  assert.equal(error.code, 'ERR_BUSY')
  assert.equal(error.why, 'memory')
  assert.equal(error.message, 'Lender is short of memory: close some apps there, or pick a smaller model')
  // It asked again meanwhile, and said why it waited each time.
  assert.ok(waitsOf(events).length >= 1 && waitsOf(events).every((w) => w.why === 'memory'))
  assert.ok(took >= 1500 && took < 6000, `${took} ms`)
  assert.equal(lender.engine.calls.length, 0)
})

test('a lender whose every slot is taken says so; the request waits for one and runs', async (t) => {
  const model = fakeModel({ name: 'Full-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, limits: { maxConcurrent: 1 }, engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, pauseAfter: 1 }) })
  const one = await createMesh(t, net.bootstrap, { name: 'One', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  const two = await createMesh(t, net.bootstrap, { name: 'Two', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  t.after(() => Promise.all([lender, one, two].map((m) => m.engine.close())))
  await link([lender, one, two])
  await waitFor(() => [one, two].every((m) => m.models().some((x) => x.id === model.id)), { what: 'both to hear of the model' })
  // One holds the lender's only slot.
  const first = one.chat({ model: model.id, messages: MESSAGES })
  const firstDone = collect(first)
  await waitFor(() => lender.engine.calls.length === 1, { what: 'the first run' })
  const chat = two.chat({ model: model.id, messages: MESSAGES })
  assert.deepEqual((await chat.next()).value, { delta: {}, waiting: { reason: 'busy', ahead: 0, why: 'slots', devices: [{ id: lender.id, name: 'Lender', why: 'slots' }] } })
  lender.engine.pauseAfter = null
  lender.engine.proceed()
  assert.equal(textOf((await firstDone).events), 'Hello, world')
  const { events } = await collect(chat)
  assert.equal(textOf(events), 'Hello, world')
})

test('a lender that has to load the model says so, and the answer follows', async (t) => {
  const model = fakeModel({ name: 'Cold-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, loadDelay: 1200 }) })
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  t.after(() => Promise.all([lender, asker].map((m) => m.engine.close())))
  await link([lender, asker])
  await waitFor(() => asker.models().some((m) => m.id === model.id), { what: 'the asker to hear of the model' })
  const cold = await collect(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(waitsOf(cold.events), [{ reason: 'busy', ahead: 0, why: 'loading', devices: [{ id: lender.id, name: 'Lender', why: 'loading' }] }, false])
  assert.equal(textOf(cold.events), 'Hello, world')
  // Loaded, the next one says nothing of it.
  const warm = await collect(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(waitsOf(warm.events), [])
})

test('a model that has to load on this device says so, naming no device, and the answer follows', async (t) => {
  const model = fakeModel({ name: 'Cold-here-1B' })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', engine: new FakeEngine({ models: [model], loadDelay: 1200 }) })
  const cold = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(waitsOf(cold.events), [{ reason: 'busy', ahead: 0, why: 'loading' }, false])
  assert.equal(textOf(cold.events), 'Hello, world')
  // Loaded, the next one says nothing of it.
  const warm = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(waitsOf(warm.events), [])
})

test('a split this device heads says the model is loading while it is built, and the answer follows', async (t) => {
  const model = fakeModel({ name: 'Split-here-1B' })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', transport: tcpTransport, scheduler: { ...LOOSE, mode: 'pipeline' }, engine: new FakeEngine({ models: [model], loadDelay: 1200 }) })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x21 }) })
  t.after(() => Promise.all([mac, lender].map((m) => m.engine.close())))
  await link([mac, lender])
  const cold = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(cold.events.find((e) => e.route)?.route.mode, 'pipeline')
  assert.deepEqual(waitsOf(cold.events), [{ reason: 'busy', ahead: 0, why: 'loading' }, false])
  assert.equal(textOf(cold.events), 'Hello, world')
  // Built, the next one on it says nothing of it.
  const warm = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(warm.events.find((e) => e.route)?.route.mode, 'pipeline')
  assert.deepEqual(waitsOf(warm.events), [])
})

test('a model that loads here in less than 400 ms says nothing of it', async (t) => {
  const model = fakeModel({ name: 'Quick-1B' })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', engine: new FakeEngine({ models: [model], loadDelay: 50 }) })
  const { events } = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(waitsOf(events), [])
  assert.equal(textOf(events), 'Hello, world')
})

test('a stranger hears only that a device is busy, never why', async (t) => {
  const model = fakeModel({ name: 'Public-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', engine: new FakeEngine({ models: [model], memory: 4 * 1024 * MiB, pressure: 'warn' }) })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', limits: { memoryWait: 1000 } })
  t.after(() => lender.engine.close())
  await linkPublic([lender, stranger], `peer-llm-test-${process.pid}-busy`, [{ serve: true }, { use: true }])
  await waitFor(() => stranger.models().some((m) => m.id === model.id), { what: 'the stranger to hear of the model' })
  const chat = stranger.chat({ model: model.id, messages: MESSAGES, timeout: 3000 })
  const { value } = await chat.next()
  assert.equal(value.waiting.reason, 'busy')
  assert.equal(value.waiting.why, undefined)
  assert.equal(value.waiting.devices[0].why, undefined)
  const { error } = await failure(chat)
  assert.equal(error.why, undefined)
  assert.doesNotMatch(error.message, /memory/i)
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
  assert.deepEqual((await chat.next()).value, { delta: {}, waiting: { reason: 'memory', ahead: 0, devices: [{ id: lender.id, name: 'Lender' }] } })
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
  assert.deepEqual(plan.route.devices.map(({ layers, modelBytes, ...d }) => d), plan.stages.map((s) => ({ id: s.id, name: names[s.id], bytes: Math.round(s.bytes), self: s.id === head.id })))
  // And the layers each one runs, its part of the model within what it holds.
  assert.deepEqual(plan.route.devices.map((d) => d.layers), plan.stages.map((s) => s.layers))
  assert.ok(plan.route.devices.every((d) => d.modelBytes > 0 && d.modelBytes <= d.bytes))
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
