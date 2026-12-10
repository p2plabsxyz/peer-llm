// Chats between meshes on a local DHT with fake engines: where a request
// runs, how it streams, stops and fails over, what the public mesh may do,
// and what the route, the model list and the status say.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from '../lib/node/http.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { request } from './helpers/fake-mesh.js'
import { testnet, createMesh, link, linkPublic, isLinked, waitFor, once, collect, failure, text, tcpTransport } from './helpers/net.js'

let net
before(async () => { net = await testnet(27550) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]
let topics = 0

// A public mesh of its own for each test.
function publicTopic () {
  return `peer-llm-test-${process.pid}-${++topics}`
}

async function joinMesh (mesh, other) {
  await mesh.join(other.invite(other.meshes()[0].id))
  await mesh.private.swarm.flush()
}

test('a chat runs on the device with the model and streams in order', async (t) => {
  const model = fakeModel({ name: 'Qwen3.5-0.8B-Q4_0' })
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [model] }) })
  await link([a, b])

  const body = { messages: MESSAGES, max_tokens: 10_000_000, temperature: 9, slot_id: 3, cache_prompt: true, n_probs: 5 }
  const { events, final } = await collect(a.chat({ model: 'qwen3.5-0.8b:q4_0', body }))
  // The route comes first, then the deltas in the order they were made.
  const { route } = events[0]
  assert.deepEqual(events[0].delta, {})
  assert.equal(route.mode, 'delegate')
  assert.equal(route.executor, b.id)
  assert.equal(route.executorName, 'Studio')
  assert.equal(route.local, false)
  assert.equal(route.public, false)
  assert.deepEqual(events.slice(1).map((e) => e.delta), [{ role: 'assistant' }, { content: 'Hello' }, { content: ',' }, { content: ' world' }])
  assert.equal(text(events), 'Hello, world')

  assert.equal(final.finish_reason, 'stop')
  assert.deepEqual(final.usage, { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 })
  assert.equal(final.timings.predicted_n, 3)
  const { served, ...rest } = final.route
  assert.deepEqual(rest, route)
  assert.deepEqual(served, { mode: 'delegate', stages: 1 })

  // Only known fields reached the engine, within the limits.
  const [call] = b.engine.calls
  assert.equal(call.layout, null)
  assert.deepEqual(Object.keys(call.body).sort(), ['max_tokens', 'messages', 'temperature'])
  assert.equal(call.body.max_tokens, 32768)
  assert.equal(call.body.temperature, 2)
  assert.equal(b.router.running, 0)
  assert.equal(a.router.outgoing.size, 0)
})

test('the body is cleaned before anything runs, on this device too', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model] })
  const a = await createMesh(t, net.bootstrap, { name: 'Desk', engine, network: false })

  const { events, final } = await collect(a.chat({ body: { messages: MESSAGES, top_k: 5000, logit_bias: { 1: 100 }, lora: [{ id: 0 }] } }))
  assert.equal(events[0].route.local, true)
  assert.equal(events[0].route.public, false)
  assert.equal(events[0].route.executorName, 'Desk')
  assert.equal(final.route.local, true)
  assert.equal(engine.calls[0].body.top_k, 1000)
  assert.equal(engine.calls[0].body.logit_bias, undefined)
  assert.equal(engine.calls[0].body.lora, undefined)

  const completion = await collect(a.complete({ prompt: 'Once', grammar: 'root ::= "x"', n_predict: 9 }))
  assert.equal(text(completion.events), 'Hello, world')
  assert.deepEqual(Object.keys(engine.calls[1].body).sort(), ['max_tokens', 'prompt'])
  assert.equal(engine.calls[1].kind, 'completion')

  // A body that cannot be cleaned never reaches the engine.
  await assert.rejects(collect(a.chat({ messages: [] })), { code: 'ERR_BAD_REQUEST' })
  await assert.rejects(collect(a.chat({ messages: [{ role: 'wizard', content: 'x' }] })), { code: 'ERR_BAD_REQUEST' })
  await assert.rejects(collect(a.complete({ prompt: 42 })), { code: 'ERR_BAD_REQUEST' })
  assert.equal(engine.calls.length, 2)
})

test('a schema that would freeze llama.cpp is refused from every source before the engine', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model] })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', engine, public: { enabled: true, serve: true } })
  const member = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', public: { enabled: true, use: true } })
  await link([lender, member])
  await linkPublic([lender, stranger], publicTopic(), [{ serve: true }, { use: true }])
  const schema = { type: 'string', pattern: '^(a?){1500}a{1500}$' }
  const body = { messages: MESSAGES, response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } }
  // This device's own request, the local API's Ollama `format`, a member's
  // and a stranger's, sent as they are.
  await assert.rejects(collect(lender.chat({ model: { id: model.id }, body })), { code: 'ERR_BAD_REQUEST', message: /pattern are not supported/ })
  const api = await createServer(lender, { port: 0 })
  t.after(() => api.close())
  const res = await request(api.url, { method: 'POST', path: '/api/chat', body: { model: model.id, messages: MESSAGES, format: schema, stream: false } })
  assert.equal(res.status, 400)
  assert.match(res.text, /pattern are not supported/)
  for (const [from, to] of [[member, lender.id], [stranger, lender.public.manager.id]]) {
    await assert.rejects(collect(from.router.remote(to, { kind: 'chat', model: { id: model.id }, body })), { code: 'ERR_BAD_REQUEST', message: /pattern are not supported/ })
  }
  assert.equal(engine.calls.length, 0)
})

test('strangers never take every slot, nor unload this device\'s models', async (t) => {
  const model = fakeModel()
  // The device that lends: its model answers one token, then waits.
  const engine = new FakeEngine({ models: [model], pauseAfter: 1 })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', engine })
  const own = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const strangers = [await createMesh(t, net.bootstrap, { name: 's1' }), await createMesh(t, net.bootstrap, { name: 's2' })]
  await link([lender, own])
  await linkPublic([lender, ...strangers], publicTopic(), [{ serve: true }, { use: true }, { use: true }])
  // Strangers hear they get one request fewer.
  assert.equal(lender._advert('public').policy.concurrency, 1)
  assert.equal(lender._advert('private').policy.concurrency, 2)
  const body = { messages: [{ role: 'user', content: 'Write a long story.' }], max_tokens: 2048 }
  const held = strangers[0].router.remote(lender.public.manager.id, { kind: 'chat', model: { id: model.id }, body })
  for (;;) { const { value } = await held.next(); if (value?.delta?.content) break }
  await assert.rejects(collect(strangers[1].router.remote(lender.public.manager.id, { kind: 'chat', model: { id: model.id }, body })), { code: 'ERR_BUSY' })
  const mine = own.router.remote(lender.id, { kind: 'chat', model: { id: model.id }, body: { ...body, max_tokens: 16 } })
  for (;;) { const { value } = await mine.next(); if (value?.delta?.content) break }
  assert.equal(lender.router.running, 2)
  // The stranger's run may not stop a model to load its own; the person's may.
  assert.deepEqual(engine.calls.map((c) => c.evict), [false, undefined])
  await held.return()
  await mine.return()
})

test('the person\'s devices hear how many requests this device takes at once now; strangers hear one', async (t) => {
  const engine = new FakeEngine({ models: [fakeModel()] })
  let most = 2
  engine.concurrency = () => most
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', engine })
  const policy = () => [lender._advert('private').policy.concurrency, lender._advert('public').policy.concurrency]
  assert.deepEqual(policy(), [2, 1])
  // A model loaded here runs six at once: the person's devices may send six.
  most = 6
  assert.deepEqual(policy(), [6, 1])
  assert.equal(lender.router.opts.concurrency(), 6)
  // An engine that says fewer than two, or nothing, leaves two.
  most = 1
  assert.deepEqual(policy(), [2, 1])
  delete engine.concurrency
  assert.deepEqual(policy(), [2, 1])
  // A number the app sets wins.
  engine.concurrency = () => 6
  await lender.configure({ limits: { maxConcurrent: 3 } })
  assert.deepEqual(policy(), [3, 2])
  assert.equal(lender.router.opts.concurrency(), 3)
})

test('a stop in the middle of a reply reaches the device that runs it', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], pauseAfter: 1 })
  t.after(() => engine.close())
  const a = await createMesh(t, net.bootstrap)
  const b = await createMesh(t, net.bootstrap, { engine })
  await link([a, b])

  const controller = new AbortController()
  const paused = once(engine, 'paused')
  const gen = a.chat({ messages: MESSAGES }, { signal: controller.signal })
  assert.ok((await gen.next()).value.route)
  assert.deepEqual((await gen.next()).value.delta, { role: 'assistant' })
  assert.deepEqual((await gen.next()).value.delta, { content: 'Hello' })
  await paused
  const aborted = once(engine, 'abort')
  const pending = gen.next()
  controller.abort()
  await assert.rejects(pending, { code: 'ERR_ABORTED' })
  const [call] = await aborted
  assert.equal(call.done, false)
  await waitFor(() => call.closed && b.router.running === 0 && b.router.incoming.size === 0, { what: 'the run to stop' })
  assert.equal(a.router.outgoing.size, 0)
})

test('the device running a chat going away ends it with an error', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], pauseAfter: 1 })
  t.after(() => engine.close())
  const a = await createMesh(t, net.bootstrap)
  const b = await createMesh(t, net.bootstrap, { engine })
  await link([a, b])

  const paused = once(engine, 'paused')
  const gen = a.chat({ messages: MESSAGES })
  for (let i = 0; i < 3; i++) await gen.next()
  await paused
  await b.close()
  const { error, events } = await failure(gen)
  // Tokens went out already: no other device takes over.
  assert.equal(error.code, 'ERR_PEER_GONE')
  assert.deepEqual(events, [])
  await waitFor(() => engine.calls[0].closed, { what: 'the run to stop' })
  assert.equal(engine.calls[0].aborted, true)
  assert.equal(a.router.outgoing.size, 0)
})

test('when only devices that lend nothing have the model, the error names them, not a download', async (t) => {
  const model = fakeModel({ name: 'Qwen3.5-0.8B-Q4_0' })
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [model] }), share: { enabled: false } })
  await link([a, b])
  await waitFor(() => a.peers().some((p) => p.name === 'Studio' && p.fresh), { what: 'Studio\'s advert' })

  for (const ref of [undefined, 'auto']) {
    const { error } = await failure(a.chat({ model: ref, messages: MESSAGES }))
    assert.equal(error.code, 'ERR_NO_ROUTE')
    assert.equal(error.message, 'Studio has a model but lends nothing now (lending is off there)')
  }
  const named = await failure(a.chat({ model: 'qwen3.5-0.8b:q4_0', messages: MESSAGES }))
  assert.equal(named.error.code, 'ERR_NO_ROUTE')
  assert.equal(named.error.message, 'qwen3.5-0.8b:q4_0 is on Studio, which lends nothing now (lending is off there)')
  // Why it lends nothing, as it says.
  await b.configure({ share: { enabled: false, why: 'battery' } })
  await waitFor(() => a.peers().some((p) => p.why === 'battery'), { what: 'the new reason' })
  assert.match((await failure(a.chat({ messages: MESSAGES }))).error.message, /lends nothing now \(it is on battery\)$/)
  // A model nobody has is still not on any device.
  const other = await failure(a.chat({ model: 'gemma-3-1b:q4_0', messages: MESSAGES }))
  assert.equal(other.error.message, 'That model is not on this device or any connected one')
  // Lending again, it runs there.
  await b.configure({ share: { enabled: true } })
  await waitFor(() => a.models().length === 1, { what: 'the model in reach' })
  assert.equal(text((await collect(a.chat({ messages: MESSAGES }))).events), 'Hello, world')
})

test('a device that refuses before the first token is planned around', async (t) => {
  const model = fakeModel()
  const fast = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [model], compute: 1000, refuse: { code: 'ERR_ENGINE', message: 'llama.cpp could not load it' } }) })
  const slow = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50 }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([fast, slow, a])
  assert.equal(a.plan({ model: model.id }).executor, fast.id)

  const reroutes = []
  a.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(a.chat({ messages: MESSAGES }))
  assert.equal(reroutes.length, 1)
  assert.equal(reroutes[0].from, fast.id)
  assert.equal(reroutes[0].error.code, 'ERR_ENGINE')
  assert.equal(events[0].route.executor, slow.id)
  assert.equal(final.route.executorName, 'Slow')
  assert.equal(text(events), 'Hello, world')
  assert.equal(fast.engine.calls.length, 1)
  assert.equal(slow.engine.calls.length, 1)
})

test('a device at its limit says it is busy, and the request goes elsewhere or fails', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], pauseAfter: 1 })
  t.after(() => engine.close())
  const b = await createMesh(t, net.bootstrap, { name: 'B', engine, limits: { maxConcurrent: 1 } })
  const a = await createMesh(t, net.bootstrap, { name: 'A' })
  const c = await createMesh(t, net.bootstrap, { name: 'C' })
  await link([b, a, c])

  const paused = once(engine, 'paused')
  const first = a.chat({ messages: MESSAGES })
  await first.next()
  await paused
  assert.equal(b.router.running, 1)
  // Nobody else has the model: it waits and asks b again, and when its time
  // runs out, busy is the answer.
  const started = Date.now()
  const { error, events } = await failure(c.chat({ messages: MESSAGES, timeout: 3000 }))
  assert.equal(error.code, 'ERR_BUSY')
  // It says why: every slot it runs others' requests in is taken.
  assert.equal(error.why, 'slots')
  assert.deepEqual(events, [{ delta: {}, waiting: { reason: 'busy', ahead: 0, why: 'slots', devices: [{ id: b.id, name: 'B', why: 'slots' }] } }])
  assert.ok(Date.now() - started >= 2000, 'it asked again after a wait')
  // Busy is not a failure: b does not sit out.
  assert.equal(c.peers().find((p) => p.id === b.id).cooldown, 0)

  // A slower device with the model takes it instead.
  const d = await createMesh(t, net.bootstrap, { name: 'D', engine: new FakeEngine({ models: [model], compute: 10 }) })
  await joinMesh(d, b)
  await waitFor(() => isLinked(c, d) && isLinked(d, c), { what: 'c and d to connect' })
  assert.equal(c.plan({ model: model.id }).executor, b.id)
  const { final } = await collect(c.chat({ messages: MESSAGES }))
  assert.equal(final.route.executor, d.id)

  engine.proceed()
  const rest = await collect(first)
  assert.equal(rest.final.finish_reason, 'stop')
  await waitFor(() => b.router.running === 0)
})

test('a public device never lends layers', async (t) => {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const p = await createMesh(t, net.bootstrap, { name: 'Stranger', transport: tcpTransport, engine: new FakeEngine({ memory: 64 * GiB }) })
  t.after(() => Promise.all([h, p].map((m) => m.engine.close())))
  await linkPublic([p, h], publicTopic(), [{ serve: true }, { use: true }])

  const stranger = h.peers().find((peer) => peer.scope === 'public')
  assert.equal(stranger.roles.stage, false)
  assert.equal(stranger.roles.delegate, true)
  assert.equal(stranger.name, '')
  const plan = h.plan({ model: model.id, public: true })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, 'not-enough-memory')

  // Asked anyway, it says no and starts nothing.
  await assert.rejects(h.pipelines.open(model.id, [{ id: p.public.manager.id, layers: 4, bytes: 100 * MiB }, { id: h.id, layers: 4, head: true }]), (err) => {
    assert.equal(err.code, 'ERR_STAGE_REFUSED')
    assert.equal(err.reason, 'ERR_NOT_ALLOWED')
    return true
  })
  assert.equal(p.engine.stages.length, 0)
})

test('a public request runs on the device it reaches alone; a private one may use its stages', async (t) => {
  // A big vocabulary: with its logits buffer the wide model does not fit b
  // alone, though from its advert it looks as if it does.
  const wide = fakeModel({ name: 'Wide-1B', vocabSize: 200_000 })
  const small = fakeModel({ name: 'Small-1B' })
  const b = await createMesh(t, net.bootstrap, { name: 'B', transport: tcpTransport, scheduler: { constraints: { maxStageLatencyMs: 1000 } }, engine: new FakeEngine({ models: [wide, small], memory: 1200 * MiB }) })
  const s = await createMesh(t, net.bootstrap, { name: 'S', transport: tcpTransport, engine: new FakeEngine({ memory: 2 * GiB }) })
  const r = await createMesh(t, net.bootstrap, { name: 'R' })
  const q = await createMesh(t, net.bootstrap, { name: 'Q' })
  t.after(() => Promise.all([b, s].map((m) => m.engine.close())))
  await link([b, s, r])
  await linkPublic([b, q], publicTopic(), [{ serve: true }, { use: true }])

  // q thinks b can run it, and b will not ask its own devices for a stranger.
  const planned = q.plan({ model: wide.id })
  assert.equal(planned.executor, b.public.manager.id)
  assert.equal(planned.route.public, true)
  const { error } = await failure(q.chat({ model: wide.id, messages: MESSAGES }))
  assert.equal(error.code, 'ERR_NO_ROUTE')
  assert.equal(b.engine.calls.length, 0)
  assert.equal(s.engine.stages.length, 0)

  // What fits b alone runs there for the stranger.
  const pub = await collect(q.chat({ model: small.id, messages: MESSAGES }))
  assert.equal(pub.final.route.public, true)
  assert.equal(pub.final.route.executor, b.public.manager.id)
  assert.deepEqual(pub.final.route.served, { mode: 'delegate', stages: 1 })
  assert.equal(b.engine.calls[0].layout, null)
  // A public request gets the public token limit.
  assert.equal(b.engine.calls[0].body.max_tokens, 2048)

  // r is in b's own mesh: b runs the wide one as the head of a pipeline.
  const own = await collect(r.chat({ model: wide.id, messages: MESSAGES }))
  assert.equal(own.final.route.executor, b.id)
  assert.equal(own.final.route.public, false)
  // How b split it, by name: the layers each device ran and its part of
  // the model. The stranger heard none of that.
  const { devices, ...served } = own.final.route.served
  assert.deepEqual(served, { mode: 'pipeline', stages: 2 })
  assert.deepEqual(devices.map((d) => d.name).sort(), ['B', 'S'])
  assert.equal(devices.reduce((sum, d) => sum + d.layers, 0), wide.layers)
  assert.ok(devices.every((d) => Object.keys(d).every((k) => ['name', 'bytes', 'layers', 'modelBytes'].includes(k))))
  assert.ok(devices.every((d) => d.modelBytes > 0 && d.bytes >= d.modelBytes))
  assert.equal(s.engine.stages.length, 1)
  assert.equal(b.engine.calls[1].layout.rpc.length, 1)
})

test('strangers run a request only when the person\'s own devices cannot', async (t) => {
  const model = fakeModel({ name: 'Shared-1B' })
  // The stranger's device is far faster: weighed together, it would win.
  const own = await createMesh(t, net.bootstrap, { name: 'Own', engine: new FakeEngine({ models: [model], compute: 5 }) })
  const h = await createMesh(t, net.bootstrap, { name: 'H' })
  const p = await createMesh(t, net.bootstrap, { name: 'P', engine: new FakeEngine({ models: [model], compute: 5000 }) })
  await link([own, h])
  await linkPublic([p, h], publicTopic(), [{ serve: true }, { use: true }])

  const planned = h.plan({ model: model.id })
  assert.equal(planned.executor, own.id)
  assert.equal(planned.route.public, false)
  const ran = await collect(h.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(ran.final.route.executor, own.id)
  assert.equal(p.engine.calls.length, 0)

  // With the person's own device gone, the stranger runs it.
  await own.close()
  await waitFor(() => !h.peers().some((peer) => peer.id === own.id), { what: 'the own device to go' })
  const open = h.plan({ model: model.id })
  assert.equal(open.ok, true)
  assert.equal(open.route.public, true)
  const pub = await collect(h.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(pub.final.route.public, true)
  assert.equal(pub.final.route.executor, p.public.manager.id)
  assert.equal(p.engine.calls.length, 1)
})

test('two different files with one name and quantization get an alias each, and each alias picks its own', async (t) => {
  const first = fakeModel({ name: 'Twin-1B-Q4_0' })
  const second = fakeModel({ name: 'Twin-1B-Q4_0', layers: 9 })
  assert.notEqual(first.id, second.id)
  const [low, high] = [first, second].sort((x, y) => (x.id < y.id ? -1 : 1))
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [first] }) })
  const c = await createMesh(t, net.bootstrap, { name: 'Server', engine: new FakeEngine({ models: [second] }) })
  await link([a, b, c])
  await waitFor(() => a.models().length === 2, { what: 'both twins' })
  const aliases = () => Object.fromEntries(a.models().map((m) => [m.id, m.alias]))
  // The one first by id keeps the plain alias; the other adds its id's start.
  assert.deepEqual(aliases(), { [low.id]: 'twin-1b:q4_0', [high.id]: `twin-1b:q4_0-${high.id.slice(0, 8)}` })
  assert.deepEqual(aliases(), aliases(), 'the same on every call')
  assert.equal(a.resolveModel('twin-1b:q4_0').id, low.id)
  assert.equal(a.resolveModel(`twin-1b:q4_0-${high.id.slice(0, 8)}`).id, high.id)
  assert.equal(a.plan({ model: `twin-1b:q4_0-${high.id.slice(0, 8)}` }).executor, c.id)
  // On a device that has one of them, its own keeps the plain alias.
  const own = Object.fromEntries(c.models().map((m) => [m.id, m.alias]))
  assert.equal(own[second.id], 'twin-1b:q4_0')
  assert.equal(own[first.id], `twin-1b:q4_0-${first.id.slice(0, 8)}`)
})

test('a stranger\'s file never takes the alias of the one the person\'s own device has', async (t) => {
  const [low, high] = [fakeModel({ name: 'Twin-1B-Q4_0' }), fakeModel({ name: 'Twin-1B-Q4_0', layers: 9 })].sort((x, y) => (x.id < y.id ? -1 : 1))
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const own = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [high] }) })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', engine: new FakeEngine({ models: [low] }) })
  await link([a, own])
  await linkPublic([stranger, a], publicTopic(), [{ serve: true }, { use: true }])
  await waitFor(() => a.models().length === 2, { what: 'both twins' })
  // The stranger's is first by id, yet the person's own keeps the plain alias.
  const aliases = Object.fromEntries(a.models().map((m) => [m.id, m.alias]))
  assert.deepEqual(aliases, { [high.id]: 'twin-1b:q4_0', [low.id]: `twin-1b:q4_0-${low.id.slice(0, 8)}` })
  const plan = a.plan({ model: 'twin-1b:q4_0' })
  assert.deepEqual([plan.executor, plan.route.public], [own.id, false])
})

test('models from every device carry aliases and are found by id, prefix, name or alias', async (t) => {
  const own = fakeModel({ name: 'Own-3B-Q8_0', quant: 'Q8_0', alias: 'mine:best' })
  // A mixture of experts: 17 GB, of which a token reads 2 GB.
  const moe = fakeModel({ name: 'Qwen3-30B-A3B-Q4_K_M', quant: 'Q4_K_M', layers: 48, layerBytes: 360 * MiB, active: 2000 * MiB })
  const dense = fakeModel({ name: 'Dense-17B-Q4_K_M', quant: 'Q4_K_M', layers: 48, layerBytes: 360 * MiB })
  const a = await createMesh(t, net.bootstrap, { name: 'A', engine: new FakeEngine({ models: [own] }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', engine: new FakeEngine({ models: [moe, dense], memory: 32 * GiB }) })
  const c = await createMesh(t, net.bootstrap, { name: 'C', engine: new FakeEngine({ models: [moe], memory: 256 * MiB }) })
  await link([a, b, c])

  const models = a.models()
  const mine = models.find((m) => m.id === own.id)
  assert.equal(mine.alias, 'mine:best')
  assert.equal(mine.local, true)
  assert.deepEqual(mine.peers, [])
  const theirs = models.find((m) => m.id === moe.id)
  assert.equal(theirs.alias, 'qwen3-30b-a3b:q4_k_m')
  assert.equal(theirs.local, false)
  assert.equal(theirs.active, 2000 * MiB)
  assert.deepEqual(theirs.peers.map((p) => p.name).sort(), ['B', 'C'])

  for (const ref of [moe.id, moe.id.slice(0, 8), 'Qwen3-30B-A3B-Q4_K_M', 'qwen3-30b-a3b:q4_k_m', 'QWEN3-30B-A3B:Q4_K_M', 'qwen3-30b-a3b', { id: moe.id }, { name: 'Qwen3-30B-A3B-Q4_K_M' }]) {
    assert.equal(a.resolveModel(ref)?.id, moe.id, `resolves ${JSON.stringify(ref)}`)
  }
  assert.equal(a.resolveModel('mine:best').id, own.id)
  assert.equal(a.resolveModel(moe.id.slice(0, 7)), null)
  assert.equal(a.resolveModel('nothing:here'), null)
  // No name: this device's own first.
  assert.equal(a.resolveModel().id, own.id)

  // The plan for a model a only knows from adverts reads at the speed of
  // what a token reads, with the memory need of the whole.
  const plan = a._plan(theirs)
  assert.equal(plan.activeBytes, 2000 * MiB)
  assert.equal(plan.activeLayerBytes.length, 48)
  assert.equal(Math.round(plan.activeLayerBytes.reduce((x, y) => x + y, 0)), 2000 * MiB)
  const fast = a.plan({ model: moe.id })
  const slow = a.plan({ model: dense.id })
  assert.equal(fast.executor, b.id)
  assert.equal(slow.executor, b.id)
  assert.ok(fast.estimate.msPerToken * 4 < slow.estimate.msPerToken, `${fast.estimate.msPerToken} vs ${slow.estimate.msPerToken}`)
  // Why c was not picked.
  assert.ok(fast.reasons.some((r) => r.id === c.id && r.reason === 'memory'))
})

test('status() says what this device is, has and sees', async (t) => {
  const model = fakeModel()
  const a = await createMesh(t, net.bootstrap, { name: 'A', engine: new FakeEngine({ models: [model] }), share: { memoryLimit: GiB } })
  const b = await createMesh(t, net.bootstrap, { name: 'B' })
  const created = await link([a, b])

  const status = a.status()
  assert.deepEqual(Object.keys(status).sort(), ['connected', 'engine', 'id', 'images', 'left', 'local', 'marks', 'meshMemory', 'meshes', 'models', 'name', 'network', 'offline', 'peers', 'pipelines', 'public', 'relay', 'scheduler', 'share'])
  // It relays for no device: a Mesh does so only when asked (createNodeMesh
  // asks).
  assert.deepEqual(status.relay, { on: false, serving: false, devices: 0, connections: 0 })
  // Mesh memory is off, and would be read by the one other device.
  assert.equal(status.meshMemory.share, false)
  assert.equal(status.meshMemory.serving, false)
  assert.deepEqual(status.meshMemory.readers.devices.map((d) => d.name), ['B'])
  // Both online: none offline, and no mesh left.
  assert.deepEqual(status.offline, [])
  assert.deepEqual(status.left, [])
  // No picture models anywhere here.
  assert.deepEqual(status.images, [])
  assert.equal(status.id, a.id)
  assert.equal(status.name, 'A')
  assert.equal(status.network, true)
  assert.deepEqual(status.connected, { private: true, lan: false, public: false })
  assert.deepEqual(status.meshes.map((m) => [m.id, m.name, m.linked]), [[created.id, 'test', false]])
  assert.deepEqual(status.public, { enabled: false, serve: false, use: false, topic: '', connected: false, seen: 0, lending: 0 })
  assert.deepEqual(status.marks, [])
  assert.deepEqual(status.share, { enabled: true, stage: true, memoryLimit: GiB, budget: GiB })
  assert.equal(status.scheduler.mode, 'auto')
  assert.equal(status.scheduler.contextLength, 8192)
  assert.deepEqual(status.engine, { name: 'llama.cpp', build: 12063, rpc: '8.0.1' })
  assert.equal(status.local.platform, 'test-fake')
  assert.deepEqual(status.pipelines, [])
  assert.equal(status.models.length, 1)
  assert.equal(status.models[0].alias, 'fake-1b:q4_0')
  assert.equal(status.models[0].local, true)
  const [peer] = status.peers
  assert.equal(peer.id, b.id)
  assert.equal(peer.name, 'B')
  assert.equal(peer.scope, 'private')
  assert.equal(peer.connections, 1)
  assert.equal(peer.fresh, true)
  assert.equal(peer.trust, 1)
  assert.equal(peer.mark, null)
  assert.ok(peer.rtt >= 0)
  // Reached directly, through no other device.
  assert.equal(peer.via, null)
  // JSON all the way: apps send it over IPC.
  assert.deepEqual(JSON.parse(JSON.stringify(status)), status)
})
