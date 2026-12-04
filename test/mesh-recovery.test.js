// Answers that move part way: a device that fails or stalls after the first
// token hands the answer to another device, which carries it on from what
// the caller has. Meshes on a local DHT with fake engines; an engine with
// `prefill` continues an answer the way llama.cpp's assistant prefill does.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, once, collect, failure, text, tcpTransport } from './helpers/net.js'

let net
before(async () => { net = await testnet(23010) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'Count to twelve.' }]
// "1, 2, ... 12,", a number a token.
const COUNT = Array.from({ length: 12 }, (_, i) => `${i ? ' ' : ''}${i + 1},`)
const ALL = COUNT.join('')
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

function peer (mesh, other) {
  return mesh.peers().find((p) => p.id === other.id)
}

function reasoning (events) {
  return events.map((e) => e.delta?.reasoning_content || '').join('')
}

function moves (events) {
  return events.filter((e) => e.recovered).map((e) => e.recovered)
}

// The phone forgets what the last answer taught it, which device failed and
// which one is fast, so the fast one runs the next answer first again. The
// answer the fast device was moved off can still end a moment later and mark
// it again, later still on a busy machine, so forget until it stays forgotten.
async function forget (a, model, first) {
  for (let i = 0; i < 100; i++) {
    a.cooldowns.clear()
    a.observed.clear()
    if (a.plan({ model: model.id }).executor === first.id) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(a.plan({ model: model.id }).executor, first.id)
}

// A phone and two devices with the model; the fast one runs it first.
async function devices (t, { fast = {}, slow = {}, phone = {} } = {}) {
  const model = fakeModel()
  const f = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, ...fast }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true, ...slow }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Phone', ...phone })
  t.after(() => Promise.all([f, s].map((m) => m.engine.close())))
  await link([f, s, a])
  assert.equal(a.plan({ model: model.id }).executor, f.id)
  return { model, a, f, s }
}

// A head that cannot hold the model alone and three devices that lend: the
// head and any two of them hold it.
async function cluster (t, head = {}) {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 700 * MiB, tokens: COUNT, prefill: true, ...head }) })
  const stages = []
  for (const [name, stageKey] of [['One', 0x11], ['Two', 0x22], ['Three', 0x33]]) {
    stages.push(await createMesh(t, net.bootstrap, { name, transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey }) }))
  }
  t.after(() => Promise.all([h, ...stages].map((m) => m.engine.close())))
  await link([h, ...stages])
  return { model, h, stages }
}

test('an answer cut off by its device goes on on another one, from where it stopped', async (t) => {
  const { model, a, f, s } = await devices(t, { fast: { failAfter: 4 } })
  const reroutes = []
  a.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(a.chat({ model: model.id, body: { messages: MESSAGES, max_tokens: 100 } }))

  // Every event has a delta, so a reader of delta.content needs nothing new.
  assert.ok(events.every((e) => e.delta && typeof e.delta === 'object'))
  assert.equal(events[0].route.executor, f.id)
  const at = events.findIndex((e) => e.recovered)
  assert.deepEqual(events[at], { delta: {}, recovered: { from: f.id, fromName: 'Fast', to: s.id, toName: 'Slow', afterTokens: 4, code: 'ERR_ENGINE' } })
  assert.equal(text(events.slice(0, at)), '1, 2, 3, 4,')
  assert.equal(text(events), ALL)
  assert.equal(events.filter((e) => e.delta.role).length, 1)
  assert.equal(moves(events).length, 1)

  // The other device was asked to go on from the text so far, with the
  // tokens that are left.
  const [call] = s.engine.calls
  assert.deepEqual(call.body.messages, [...MESSAGES, { role: 'assistant', content: '1, 2, 3, 4,' }])
  assert.equal(call.body.max_tokens, 96)
  assert.equal(call.tokens, 8)

  assert.equal(final.finish_reason, 'stop')
  assert.equal(final.route.executor, s.id)
  assert.equal(final.route.executorName, 'Slow')
  assert.deepEqual(final.route.recovered, [events[at].recovered])
  assert.deepEqual(final.route.served, { mode: 'delegate', stages: 1 })
  // Both parts' tokens.
  assert.deepEqual(final.usage, { prompt_tokens: 3, completion_tokens: 12, total_tokens: 15 })
  assert.deepEqual(reroutes.map((r) => [r.from, r.error.code]), [[f.id, 'ERR_ENGINE']])
  assert.ok(peer(a, f).cooldown > 50_000)
  await waitFor(() => a.router.outgoing.size === 0 && f.router.running === 0 && s.router.running === 0, { what: 'both runs to end' })
})

test('a chat that had finished thinking goes on with its reasoning closed', async (t) => {
  const tokens = [{ reasoning_content: 'Count' }, { reasoning_content: ' up.' }, ...COUNT.slice(0, 4)]
  const { model, a, s } = await devices(t, { fast: { tokens, failAfter: 4 }, slow: { tokens } })
  const { events } = await collect(a.chat({ model: model.id, body: { messages: MESSAGES, max_tokens: 50 } }))
  assert.equal(reasoning(events), 'Count up.')
  assert.equal(text(events), '1, 2, 3, 4,')
  const [call] = s.engine.calls
  assert.deepEqual(call.body.messages.at(-1), { role: 'assistant', content: '1, 2,', reasoning_content: 'Count up.' })
  // Reasoning tokens count against max_tokens too.
  assert.equal(call.body.max_tokens, 46)
})

test('a completion goes on from its prompt and the text so far', async (t) => {
  const { model, a, s } = await devices(t, { fast: { failAfter: 3 } })
  const { events, final } = await collect(a.complete({ model: model.id, body: { prompt: 'Count: ', max_tokens: 40 } }))
  assert.equal(text(events), ALL)
  const [call] = s.engine.calls
  assert.equal(call.kind, 'completion')
  assert.deepEqual(call.body, { prompt: 'Count: 1, 2, 3,', max_tokens: 37 })
  assert.equal(final.route.recovered.length, 1)
})

test('an answer cut off while it was still thinking goes on inside the thinking, and nothing is said twice', async (t) => {
  const tokens = [{ reasoning_content: 'Let' }, { reasoning_content: ' me' }, { reasoning_content: ' count.' }, ...COUNT.slice(0, 3)]
  const { model, a, s } = await devices(t, { fast: { tokens, failAfter: 2 }, slow: { tokens } })
  const { events } = await collect(a.chat({ model: model.id, body: { messages: MESSAGES, max_tokens: 50 } }))
  assert.equal(reasoning(events), 'Let me count.')
  assert.equal(text(events), '1, 2, 3,')
  assert.equal(moves(events)[0].afterTokens, 2)
  // The thinking so far, with no text yet: llama.cpp goes on inside it.
  const [call] = s.engine.calls
  assert.deepEqual(call.body.messages, [...MESSAGES, { role: 'assistant', content: '', reasoning_content: 'Let me' }])
  assert.equal(call.body.max_tokens, 48)
  assert.equal(call.resumed, 2)
})

test('an answer that goes on from its text is passed on as it comes, even when it begins the way the answer did', async (t) => {
  // Qwen writes a number a digit a token: "11 apples" is "1", "1", " apples".
  const tokens = ['1', '1', ' apples']
  const { model, a, s } = await devices(t, { fast: { tokens, failAfter: 1 }, slow: { tokens } })
  const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(text(events), '11 apples')
  assert.equal(s.engine.calls[0].tokens, 2)
})

test('an answer the caller began goes on in the caller\'s own message, as text or as parts', async (t) => {
  const { model, a, f, s } = await devices(t, { fast: { failAfter: 3 } })
  for (const start of ['Counting: ', [{ type: 'text', text: 'Counting: ' }]]) {
    await forget(a, model, f)
    const { events } = await collect(a.chat({ model: model.id, messages: [...MESSAGES, { role: 'assistant', content: start }] }))
    assert.equal(text(events), ALL)
    // llama.cpp refuses two assistant messages at the end, and a template
    // puts a blank line between parts.
    const { messages } = s.engine.calls.at(-1).body
    assert.equal(messages.length, 2)
    assert.deepEqual(messages[1].content, typeof start === 'string' ? 'Counting: 1, 2, 3,' : [{ type: 'text', text: 'Counting: 1, 2, 3,' }])
  }
})

test('an answer under a grammar goes on only while it has no text', async (t) => {
  const thinking = [{ reasoning_content: 'Let' }, { reasoning_content: ' me' }, { reasoning_content: ' count.' }, ...COUNT.slice(0, 3)]
  const { model, a, f, s } = await devices(t, { fast: { failAfter: 2 }, slow: { tokens: thinking } })
  const body = { messages: MESSAGES, response_format: { type: 'json_object' } }
  const cut = await failure(a.chat({ model: model.id, body }))
  assert.equal(cut.error.code, 'ERR_ENGINE')
  assert.equal(text(cut.events), '1, 2,')
  assert.equal(s.engine.calls.length, 0)

  // Only thinking had gone out: the request starts over.
  await forget(a, model, f)
  f.engine.tokens = thinking
  const { events } = await collect(a.chat({ model: model.id, body }))
  assert.equal(moves(events).length, 1)
  assert.equal(reasoning(events), 'Let me count.')
  assert.equal(text(events), '1, 2, 3,')
})

test('a request error where the answer would go on leaves the failure that cut it off', async (t) => {
  const { model, a, s } = await devices(t, { fast: { failAfter: 3 }, slow: { refuse: { code: 'ERR_CONTEXT', message: 'request (9000 tokens) exceeds the available context size (8192 tokens)' } } })
  const { error, events } = await failure(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(error.code, 'ERR_ENGINE')
  assert.equal(text(events), '1, 2, 3,')
  assert.equal(moves(events).length, 0)
  // The request did not fit there, which is not that device failing.
  assert.equal(peer(a, s).cooldown, 0)
})

test('the device that carries an answer on gets what is left of the request\'s time', async (t) => {
  const { model, a, s } = await devices(t, { fast: { failAfter: 3, delay: 20 } })
  const asked = []
  s.router.on('serve-start', ({ request }) => asked.push(request.timeout))
  const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES, timeout: 5000 }))
  assert.equal(text(events), ALL)
  assert.equal(asked.length, 1)
  assert.ok(asked[0] > 4000 && asked[0] < 5000, `${asked[0]} ms`)
})

test('an answer whose time is up when its device fails is not carried on', async (t) => {
  // The phone runs it itself, where no limit stops a run.
  const model = fakeModel()
  const a = await createMesh(t, net.bootstrap, { name: 'Phone', engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, delay: 60, failAfter: 4 }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true }) })
  t.after(() => s.engine.close())
  await link([a, s])
  assert.equal(a.plan({ model: model.id }).executor, a.id)
  const { error, events } = await failure(a.chat({ model: model.id, messages: MESSAGES, timeout: 150 }))
  assert.equal(error.code, 'ERR_ENGINE')
  assert.equal(text(events), '1, 2, 3, 4,')
  assert.equal(s.engine.calls.length, 0)
  assert.equal(peer(a, s).cooldown, 0)
})

test('an answer that moves gets tries of its own', async (t) => {
  // One refuses before the answer begins, one cuts it off, one will not
  // carry it on, and the last one does.
  const model = fakeModel()
  const make = (name, compute, opts = {}) => createMesh(t, net.bootstrap, { name, engine: new FakeEngine({ models: [model], compute, tokens: COUNT, prefill: true, ...opts }) })
  const d1 = await make('One', 1000, { refuse: { code: 'ERR_ENGINE' } })
  const d2 = await make('Two', 500, { failAfter: 3 })
  const d3 = await make('Three', 200, { refuse: { code: 'ERR_ENGINE' } })
  const d4 = await make('Four', 50)
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([d1, d2, d3, d4, a])
  const { events, final } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(moves(events).map((m) => [m.from, m.to]), [[d2.id, d4.id]])
  assert.equal(text(events), ALL)
  assert.equal(final.route.executor, d4.id)
})

test('an answer cut off by its device\'s own time limit goes on while the request has time', async (t) => {
  // The device's own limit for a request, shorter than the request's.
  const model = fakeModel()
  const f = await createMesh(t, net.bootstrap, { name: 'Fast', limits: { maxTimeout: 400 }, engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, delay: 50 }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  t.after(() => Promise.all([f, s].map((m) => m.engine.close())))
  await link([f, s, a])
  assert.equal(a.plan({ model: model.id }).executor, f.id)
  const { events, final } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  const [moved] = moves(events)
  assert.equal(moved.code, 'ERR_TIMEOUT')
  assert.equal(moved.from, f.id)
  assert.equal(moved.to, s.id)
  assert.equal(text(events), ALL)
  assert.equal(final.route.executor, s.id)
})

test('a device that sees its own answer stall says so, and the answer goes on', async (t) => {
  // The phone would wait a minute; the device notices first, by its own
  // stall limit and then by its router's idle limit.
  const { model, a, f } = await devices(t, { fast: { pauseAfter: 3 } })
  for (const limits of [{ stallTimeout: 200 }, { stallTimeout: 0, idleTimeout: 300 }]) {
    await forget(a, model, f)
    await f.configure({ limits })
    const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
    const [moved] = moves(events)
    assert.equal(moved?.code, 'ERR_TIMEOUT', JSON.stringify(limits))
    assert.equal(moved.from, f.id)
    assert.equal(text(events), ALL)
  }
})

test('a stall limit of Infinity never fires', async (t) => {
  const { model, a, f } = await devices(t, { fast: { delay: 5 }, phone: { limits: { stallTimeout: Infinity } } })
  await f.configure({ limits: { stallTimeout: Infinity } })
  const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(moves(events).length, 0)
  assert.equal(text(events), ALL)
})

test('an answer this device was running goes on on another device', async (t) => {
  const model = fakeModel()
  const a = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, failAfter: 5 }) })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true }) })
  await link([a, b])
  const { events, final } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(events[0].route.local, true)
  assert.deepEqual(moves(events), [{ from: a.id, fromName: 'Desk', to: b.id, toName: 'Studio', afterTokens: 5, code: 'ERR_ENGINE' }])
  assert.equal(text(events), ALL)
  assert.equal(final.route.executor, b.id)
  assert.equal(final.route.local, false)
})

test('no recovery after a tool call, for the request\'s own errors, out of time, or with recover: false', async (t) => {
  const { model, a, f, s } = await devices(t, { fast: { failAfter: 2 } })
  const call = { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'look', arguments: '{' } }] }
  const cases = [
    { what: 'a tool call went out', tokens: ['Looking', call, '}'], code: 'ERR_ENGINE' },
    { what: 'recover: false', request: { recover: false }, code: 'ERR_ENGINE' },
    { what: 'a request error', failCode: 'ERR_CONTEXT', code: 'ERR_CONTEXT' },
    // The other device's own limit ends it: the request ran out of time.
    { what: 'out of time', failAfter: null, delay: 100, request: { timeout: 250 }, code: 'ERR_TIMEOUT' }
  ]
  for (const c of cases) {
    await forget(a, model, f)
    Object.assign(f.engine, { tokens: c.tokens || COUNT, failCode: c.failCode || 'ERR_ENGINE', failAfter: c.failAfter === undefined ? 2 : c.failAfter, delay: c.delay || 0 })
    const { error, events } = await failure(a.chat({ model: model.id, messages: MESSAGES, ...c.request }))
    assert.equal(error?.code, c.code, c.what)
    assert.ok(text(events).length > 0 || events.some((e) => e.delta.tool_calls), c.what)
    assert.equal(moves(events).length, 0, c.what)
  }
  assert.equal(s.engine.calls.length, 0)
})

test('no recovery from an answer longer than was asked for, or from the caller\'s stop', async (t) => {
  const many = Array.from({ length: 100 }, (_, i) => ` ${i}`)
  const { model, a, f, s } = await devices(t, { fast: { tokens: many } })
  const long = await failure(a.chat({ model: model.id, body: { messages: MESSAGES, max_tokens: 4 } }))
  assert.equal(long.error.code, 'ERR_TOO_LONG')
  assert.equal(moves(long.events).length, 0)

  await forget(a, model, f)
  Object.assign(f.engine, { tokens: COUNT, pauseAfter: 2 })
  const controller = new AbortController()
  const paused = once(f.engine, 'paused')
  const gen = a.chat({ model: model.id, messages: MESSAGES }, { signal: controller.signal })
  // The route, the role and two tokens.
  for (let i = 0; i < 4; i++) await gen.next()
  await paused
  const pending = gen.next()
  controller.abort()
  await assert.rejects(pending, { code: 'ERR_ABORTED' })
  await waitFor(() => f.engine.calls.at(-1).closed, { what: 'the run to stop' })
  assert.equal(s.engine.calls.length, 0)
})

test('an answer moves at most twice', async (t) => {
  const model = fakeModel()
  const make = (name, compute, opts = {}) => createMesh(t, net.bootstrap, { name, engine: new FakeEngine({ models: [model], compute, tokens: COUNT, prefill: true, ...opts }) })
  const d1 = await make('One', 1000, { failAfter: 2 })
  const d2 = await make('Two', 500, { failAfter: 2 })
  const d3 = await make('Three', 200, { failAfter: 2 })
  const d4 = await make('Four', 50)
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([d1, d2, d3, d4, a])
  const { error, events } = await failure(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(error.code, 'ERR_ENGINE')
  assert.deepEqual(moves(events).map((m) => [m.from, m.to, m.afterTokens]), [[d1.id, d2.id, 2], [d2.id, d3.id, 4]])
  assert.equal(text(events), '1, 2, 3, 4, 5, 6,')
  assert.equal(d4.engine.calls.length, 0)
})

test('a device that will not carry the answer on is passed over, and the move names the one that did', async (t) => {
  const model = fakeModel()
  const make = (name, compute, opts = {}) => createMesh(t, net.bootstrap, { name, engine: new FakeEngine({ models: [model], compute, tokens: COUNT, prefill: true, ...opts }) })
  const d1 = await make('One', 1000, { failAfter: 3 })
  const d2 = await make('Two', 500, { refuse: { code: 'ERR_ENGINE', message: 'llama.cpp could not load it' } })
  const d3 = await make('Three', 50)
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([d1, d2, d3, a])
  const reroutes = []
  a.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(moves(events), [{ from: d1.id, fromName: 'One', to: d3.id, toName: 'Three', afterTokens: 3, code: 'ERR_ENGINE' }])
  assert.equal(text(events), ALL)
  assert.deepEqual(reroutes.map((r) => r.from), [d1.id, d2.id])
  assert.equal(d2.engine.calls.length, 1)
  assert.equal(final.route.executor, d3.id)
})

test('an answer whose model the mesh picked goes on with that model, or with the one it picks next', async (t) => {
  const small = fakeModel({ name: 'Small-1B' })
  const large = fakeModel({ name: 'Large-30B-Q4_K_M', quant: 'Q4_K_M', layers: 48, layerBytes: 360 * MiB })
  const f = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [small], compute: 1000, tokens: COUNT, failAfter: 3 }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [small], compute: 50, tokens: COUNT, prefill: true }) })
  const b = await createMesh(t, net.bootstrap, { name: 'Big', engine: new FakeEngine({ models: [large], memory: 32 * GiB, tokens: COUNT, prefill: true }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([f, s, b, a])
  const planned = a.plan({ model: 'auto', messages: MESSAGES })
  assert.equal(planned.model.id, small.id)
  assert.equal(planned.executor, f.id)

  const { events, final } = await collect(a.chat({ model: 'auto', messages: MESSAGES }))
  assert.equal(text(events), ALL)
  assert.equal(moves(events)[0].to, s.id)
  // The same model: the move names none.
  assert.equal(moves(events)[0].model, undefined)
  assert.equal(final.route.executor, s.id)
  // Why the mesh picked the model stays on the route.
  assert.equal(final.route.choice.model.id, small.id)
  assert.equal(b.engine.calls.length, 0)

  // With no other device for that model, the answer goes on with the one
  // the mesh picks now, from where it stopped.
  await s.close()
  await waitFor(() => !a.peers().some((p) => p.id === s.id), { what: 'the slow one to go' })
  a.cooldowns.clear()
  a.observed.clear()
  // Picked again without the fast device, it is the large model.
  assert.equal(a.plan({ model: 'auto', messages: MESSAGES }, { exclude: [f.id] }).model.id, large.id)
  const again = await collect(a.chat({ model: 'auto', messages: MESSAGES }))
  assert.equal(text(again.events), ALL)
  const [moved] = moves(again.events)
  assert.deepEqual([moved.from, moved.to, moved.afterTokens], [f.id, b.id, 3])
  assert.deepEqual(moved.model, { id: large.id, name: large.name, alias: a.models().find((m) => m.id === large.id).alias })
  assert.deepEqual(b.engine.calls[0].body.messages.at(-1), { role: 'assistant', content: '1, 2, 3,' })
  assert.equal(again.final.route.executor, b.id)
  assert.equal(again.final.route.choice.model.id, large.id)
  assert.deepEqual(again.final.route.recovered, [moved])
})

test('an answer for a model asked by name goes on with that model only', async (t) => {
  const small = fakeModel({ name: 'Small-1B' })
  const large = fakeModel({ name: 'Large-30B-Q4_K_M', quant: 'Q4_K_M', layers: 48, layerBytes: 360 * MiB })
  const f = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [small], compute: 1000, tokens: COUNT, failAfter: 3 }) })
  const b = await createMesh(t, net.bootstrap, { name: 'Big', engine: new FakeEngine({ models: [large], memory: 32 * GiB, tokens: COUNT, prefill: true }) })
  const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([f, b, a])
  const { error, events } = await failure(a.chat({ model: small.id, messages: MESSAGES }))
  assert.equal(error.code, 'ERR_ENGINE')
  assert.equal(text(events), '1, 2, 3,')
  assert.equal(b.engine.calls.length, 0)
})

test('any failure of a device part way moves the answer, as one before it begins would', async (t) => {
  const { model, a, f, s } = await devices(t, { fast: { failAfter: 3 } })
  // Short of memory and stopped, a run the app lost, a model let go, a
  // device that stopped lending or turned busy, bad output, and failures
  // with codes of their own.
  for (const code of ['ERR_ENGINE', 'ERR_NOT_FOUND', 'ERR_NO_MODEL', 'ERR_NO_ENGINE', 'ERR_NOT_SERVING', 'ERR_BUSY', 'ERR_BAD_OUTPUT', 'ERR_MESH', 'ERR_SOMETHING_NEW']) {
    await forget(a, model, f)
    f.engine.failCode = code
    const calls = s.engine.calls.length
    const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
    const [moved] = moves(events)
    assert.equal(moved?.code, code, code)
    assert.equal(moved.to, s.id, code)
    assert.equal(text(events), ALL, code)
    assert.equal(s.engine.calls.length, calls + 1, code)
  }
})

test('an answer whose only other device is busy waits for it, without a word, and goes on', async (t) => {
  const { model, a, s } = await devices(t, { fast: { failAfter: 3 }, slow: { refuse: { code: 'ERR_BUSY', message: 'This device is busy', times: 1 } } })
  const started = Date.now()
  const { events, final } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  // Asked again after BUSY_WAIT.
  assert.ok(Date.now() - started >= 1900, `${Date.now() - started} ms`)
  assert.equal(text(events), ALL)
  assert.deepEqual(moves(events).map((m) => [m.toName, m.afterTokens]), [['Slow', 3]])
  // The caller has its text: no waiting line under it.
  assert.equal(events.filter((e) => e.waiting !== undefined).length, 0)
  assert.equal(s.engine.calls.length, 2)
  assert.equal(final.route.executor, s.id)
  // Busy is not a failure.
  assert.equal(peer(a, s).cooldown, 0)
})

// Everything a device sends from now on is lost, pongs too, as when its
// program is killed or frozen and its connections are not closed.
function silence (mesh) {
  for (const peer of mesh.private.manager.peers.values()) {
    for (const conn of peer.connections) conn.send = () => true
  }
}

test('a device that goes silent mid-answer is left behind once a ping goes unanswered, long before the stall limit', async (t) => {
  const { model, a, f, s } = await devices(t, { fast: { pauseAfter: 3 }, phone: { limits: { probeAfter: 300, probeTimeout: 300 } } })
  const run = a.chat({ model: model.id, messages: MESSAGES })
  const events = []
  while (events.filter((e) => e.delta?.content).length < 3) events.push((await run.next()).value)
  const quiet = Date.now()
  silence(f)
  for (;;) {
    const { value, done } = await run.next()
    if (done) break
    events.push(value)
  }
  const took = Date.now() - quiet
  const [moved] = moves(events)
  assert.equal(moved.from, f.id)
  assert.equal(moved.to, s.id)
  assert.equal(moved.code, 'ERR_PEER_GONE')
  assert.equal(moved.afterTokens, 3)
  assert.equal(text(events), ALL)
  // About probeAfter and probeTimeout, not the 60 s stall limit or the 20 s
  // a silent connection takes to close.
  assert.ok(took >= 300 && took < 3000, `${took} ms`)
})

test('a device that is slow but alive answers the pings and keeps its answer', async (t) => {
  // Each token, the first one too (a long prompt being read), comes well
  // after the probe would give up on a device that did not answer it.
  const { model, a, f } = await devices(t, { fast: { delay: 900, tokens: ['Slow', ' and', ' steady'] }, phone: { limits: { probeAfter: 200, probeTimeout: 200 } } })
  const reroutes = []
  a.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.deepEqual(moves(events), [])
  assert.deepEqual(reroutes, [])
  assert.equal(text(events), 'Slow and steady')
  assert.equal(final.route.executor, f.id)
})

test('a device that stalls after its first token is left behind after stallTimeout; before it the idle timeout holds', async (t) => {
  const { model, a, f } = await devices(t, { fast: { pauseAfter: 3 }, phone: { limits: { stallTimeout: 300, idleTimeout: 1500 } } })
  const started = Date.now()
  const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  const took = Date.now() - started
  const [moved] = moves(events)
  assert.equal(moved.code, 'ERR_TIMEOUT')
  assert.equal(moved.afterTokens, 3)
  assert.equal(text(events), ALL)
  assert.ok(took >= 300 && took < 1500, `${took} ms`)
  // The device that stalled was told to stop.
  await waitFor(() => f.engine.calls[0].closed && f.engine.calls[0].aborted, { what: 'the stalled run to stop' })

  // With no token yet the model may still be loading: the idle timeout
  // applies, and the request starts over.
  await forget(a, model, f)
  f.engine.pauseAfter = 0
  const t0 = Date.now()
  const slow = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  const waited = Date.now() - t0
  assert.ok(waited >= 1450, `${waited} ms`)
  assert.equal(moves(slow.events)[0].afterTokens, 0)
  assert.equal(text(slow.events), ALL)
})

// A device asleep mid-answer left the one that asked with nothing new on
// screen for a minute. The caller hears that it is not answering, once,
// while the mesh goes on trying, and that it waits no more when words come.
test('a device that goes quiet mid-answer is said to be silent, until the answer moves and goes on', async (t) => {
  const { model, a, f } = await devices(t, { fast: { pauseAfter: 3 }, phone: { limits: { stallTimeout: 600, idleTimeout: 3000, silentAfter: 150 } } })
  const { events } = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  const waits = events.filter((e) => e.waiting !== undefined).map((e) => e.waiting)
  assert.deepEqual(waits, [{ reason: 'silent', ahead: 0, devices: [{ id: f.id, name: f.name }] }, false])
  // It came after the words the device did send, and before the move.
  const at = events.findIndex((e) => e.waiting?.reason === 'silent')
  const said = events.slice(0, at).filter((e) => typeof e.delta?.content === 'string' && e.delta.content).length
  assert.equal(said, 3)
  assert.ok(events.findIndex((e) => e.recovered) > at)
  assert.equal(text(events), ALL)

  // The stall ended that try and another followed: said once, not twice.
  assert.equal(events.filter((e) => e.waiting?.reason === 'silent').length, 1)

  // A steady answer says nothing of the kind, and 0 turns it off.
  await forget(a, model, f)
  f.engine.pauseAfter = null
  const steady = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(steady.events.some((e) => e.waiting?.reason === 'silent'), false)
  await forget(a, model, f)
  f.engine.pauseAfter = 3
  await a.configure({ limits: { stallTimeout: 300, idleTimeout: 3000, silentAfter: 0 } })
  const off = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(off.events.some((e) => e.waiting?.reason === 'silent'), false)
  assert.equal(text(off.events), ALL)

  // A device that is gone at once (its connection closed) is named when
  // another one takes the answer on, sooner than silentAfter.
  await forget(a, model, f)
  f.engine.pauseAfter = 3
  await a.configure({ limits: { stallTimeout: 3000, idleTimeout: 3000, silentAfter: 2000 } })
  const paused = once(f.engine, 'paused')
  const run = collect(a.chat({ model: model.id, messages: MESSAGES }))
  await paused
  await f.close()
  const lost = await run
  assert.deepEqual(lost.events.filter((e) => e.waiting !== undefined).map((e) => e.waiting), [{ reason: 'silent', ahead: 0, devices: [{ id: f.id, name: f.name }] }, false])
  assert.equal(text(lost.events), ALL)
})

test('a pipeline that loses a stage part way builds another, and the answer goes on', async (t) => {
  const { model, h, stages } = await cluster(t, { pauseAfter: 3 })
  const paused = once(h.engine, 'paused')
  const run = collect(h.chat({ model: model.id, messages: MESSAGES }))
  await paused
  h.engine.pauseAfter = null
  const first = h.engine.calls[0].layout
  const lost = stages.find((m) => m.id === h.sessions.get(model.id).peers[0])
  await lost.close()
  const { events, final } = await run
  assert.deepEqual(moves(events), [{ from: lost.id, fromName: lost.name, to: h.id, toName: 'Head', afterTokens: 3, code: 'ERR_PEER_GONE' }])
  assert.equal(text(events), ALL)
  // A new pipeline without the lost stage carried it on.
  const second = h.engine.calls[1]
  assert.notEqual(second.layout.key, first.key)
  assert.deepEqual(second.body.messages.at(-1), { role: 'assistant', content: '1, 2, 3,' })
  assert.equal(final.route.mode, 'pipeline')
  assert.ok(!final.route.stages.some((s) => s.id === lost.id))
  assert.ok(h.engine.released.some((r) => r.key === first.key))
  assert.ok(h.cooldowns.has(lost.id))
})

test('a split that loses its only other device goes on on one device that holds the model, whatever the run mode', async (t) => {
  // Run mode "split" set on Studio, which holds the whole model, and one
  // device that lends memory for the split.
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Studio', transport: tcpTransport, scheduler: { ...LOOSE, mode: 'pipeline' }, engine: new FakeEngine({ models: [model], tokens: COUNT, prefill: true, pauseAfter: 3 }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Home server', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x11 }) })
  t.after(() => Promise.all([h, s].map((m) => m.engine.close())))
  await link([h, s])
  const paused = once(h.engine, 'paused')
  const run = collect(h.chat({ model: model.id, messages: MESSAGES }))
  await paused
  h.engine.pauseAfter = null
  assert.deepEqual(h.sessions.get(model.id).peers, [s.id])
  await s.close()
  const { events, final } = await run
  assert.deepEqual(moves(events), [{ from: s.id, fromName: 'Home server', to: h.id, toName: 'Studio', afterTokens: 3, code: 'ERR_PEER_GONE' }])
  assert.equal(text(events), ALL)
  // Studio carried it on alone, from where it was.
  const second = h.engine.calls[1]
  assert.equal(second.layout, null)
  assert.deepEqual(second.body.messages.at(-1), { role: 'assistant', content: '1, 2, 3,' })
  assert.equal(final.route.mode, 'delegate')
  assert.equal(final.route.executor, h.id)
  // The next answer is split again, as the mode says, once a device lends.
  assert.equal(h.plan({ model: model.id }).ok, false)
})

test('a split whose only other device fails before the first words runs on one device that holds the model', async (t) => {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Studio', transport: tcpTransport, scheduler: { ...LOOSE, mode: 'pipeline' }, engine: new FakeEngine({ models: [model], tokens: COUNT }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Home server', transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: 0x11, stageError: 'out of memory' }) })
  t.after(() => Promise.all([h, s].map((m) => m.engine.close())))
  await link([h, s])
  assert.equal(h.plan({ model: model.id }).mode, 'pipeline')
  const reroutes = []
  h.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(h.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(reroutes.length, 1)
  assert.equal(reroutes[0].from, s.id)
  assert.equal(text(events), ALL)
  assert.deepEqual(moves(events), [])
  assert.equal(final.route.mode, 'delegate')
  assert.equal(final.route.executor, h.id)
})

test('a split whose other devices all refuse before the first words runs on one device too, past its tries', async (t) => {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Studio', transport: tcpTransport, scheduler: { ...LOOSE, mode: 'pipeline' }, engine: new FakeEngine({ models: [model], tokens: COUNT }) })
  const lenders = []
  for (const [name, key] of [['Home server', 0x11], ['Office', 0x22], ['Laptop', 0x33]]) {
    lenders.push(await createMesh(t, net.bootstrap, { name, transport: tcpTransport, engine: new FakeEngine({ memory: 600 * MiB, stageKey: key, stageError: 'out of memory' }) }))
  }
  t.after(() => Promise.all([h, ...lenders].map((m) => m.engine.close())))
  await link([h, ...lenders])
  await waitFor(() => lenders.every((s) => h.plan({ model: model.id }, { exclude: lenders.filter((o) => o !== s).map((o) => o.id) }).ok), { what: 'a split with each' })
  const reroutes = []
  h.on('reroute', (info) => reroutes.push(info))
  const { events, final } = await collect(h.chat({ model: model.id, messages: MESSAGES }))
  // Each refused once, more than the request's tries, and none used them up.
  assert.deepEqual(reroutes.map((r) => r.from).sort(), lenders.map((s) => s.id).sort())
  assert.equal(text(events), ALL)
  assert.equal(final.route.mode, 'delegate')
  assert.equal(final.route.executor, h.id)
})

test('a head running another device\'s answer names the stage it lost, and the answer goes on there', async (t) => {
  const { model, h, stages } = await cluster(t, { pauseAfter: 3 })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone', scheduler: LOOSE })
  await phone.join(h.invite(h.meshes()[0].id))
  await phone.private.swarm.flush()
  // The phone plans splits from the head's round trips, which its adverts
  // bring: it waits until it could plan one without any single stage.
  await waitFor(() => stages.every((s) => phone.plan({ model: model.id }, { exclude: [s.id] }).ok), { what: 'the phone to see every split' })
  const paused = once(h.engine, 'paused')
  const run = collect(phone.chat({ model: model.id, messages: MESSAGES }))
  await paused
  h.engine.pauseAfter = null
  const lost = stages.find((m) => m.id === h.sessions.get(model.id).peers[0])
  await lost.close()
  const { events, final } = await run
  const [moved] = moves(events)
  assert.equal(moved.from, lost.id)
  assert.equal(moved.to, h.id)
  assert.equal(moved.code, 'ERR_PEER_GONE')
  assert.equal(text(events), ALL)
  assert.equal(final.route.executor, h.id)
  assert.deepEqual({ ...final.route.served, devices: undefined }, { mode: 'pipeline', stages: 3, devices: undefined })
  // The head says how it split it: every device by name, with its layers.
  assert.equal(final.route.served.devices.length, 3)
  assert.ok(final.route.served.devices.every((d) => d.name && Number.isInteger(d.layers) && d.layers > 0))
  // The head did nothing wrong, and is not left out.
  assert.equal(phone.cooldowns.has(h.id), false)
  assert.ok(phone.cooldowns.has(lost.id))
})

test('a pipeline here that stalls is built again, with no stage blamed', async (t) => {
  const { model, h } = await cluster(t, { pauseAfter: 3 })
  await h.configure({ limits: { stallTimeout: 300 } })
  const paused = once(h.engine, 'paused')
  const run = collect(h.chat({ model: model.id, messages: MESSAGES }))
  await paused
  h.engine.pauseAfter = null
  const first = h.engine.calls[0].layout
  const { events } = await run
  const [moved] = moves(events)
  assert.deepEqual([moved.from, moved.to, moved.code], [h.id, h.id, 'ERR_TIMEOUT'])
  assert.equal(text(events), ALL)
  assert.ok(h.engine.released.some((r) => r.key === first.key))
  assert.notEqual(h.engine.calls[1].layout.key, first.key)
  assert.equal(h.cooldowns.size, 0)
})
