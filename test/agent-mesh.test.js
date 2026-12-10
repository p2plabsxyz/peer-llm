// Agents on real meshes: devices on a local DHT with scripted engines. Where
// an agent's turns may run (never on a stranger's device, and with "only
// this device" nowhere but here), and what happens when the device running
// the model dies between two tool calls.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { MessageChannel } from 'node:worker_threads'
import { FakeEngine, fakeModel, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, waitFor, collect, failure } from './helpers/net.js'
import { drain, toolTurns, reader, writer } from './helpers/agent-script.js'
import { runAgent, agentChat, agentModel, agentDraftRequest } from '../index.js'

let net
before(async () => { net = await testnet(29501) })
after(() => net.destroy())

const ASK = [{ role: 'user', content: 'Look it up, then save it.' }]
let topics = 0
const publicTopic = () => `peer-llm-agent-test-${process.pid}-${++topics}`

// An engine whose answer follows the chat it is given, as a model's does:
// `brain(body)` gives the deltas of the turn.
class ScriptEngine extends FakeEngine {
  constructor ({ brain, ...options }) {
    super(options)
    this.brain = brain
  }

  get tokens () {
    const call = this.calls.at(-1)
    return this.brain && call ? this.brain(call.body) : this.script
  }

  set tokens (value) {
    this.script = value
  }
}

const piece = (index, id, name, args) => ({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: args } }] })
// Looks something up, saves it, then says so. The call comes in two pieces,
// as llama-server streams it.
function brain (body) {
  const done = body.messages.filter((m) => m.role === 'tool').length
  if (done === 0) return [piece(0, 'r1', 'look_up', ''), { tool_calls: [{ index: 0, function: { arguments: '{"what":"tides"}' } }] }]
  if (done === 1) return [piece(0, 'w1', 'save', ''), { tool_calls: [{ index: 0, function: { arguments: '{"name":"Reading","text":"Two tides a day."}' } }] }]
  return ['Saved', ' it.']
}

// Kills `device` once `mesh` has been given the first piece of a tool call
// in its `nth` chat: the device dies part way through its turn, after a
// tool call went out, where the mesh carries no answer on.
function killMidCall (mesh, device, nth) {
  const chat = mesh.chat.bind(mesh)
  let turn = 0
  let killed = false
  mesh.chat = async function * (request, options) {
    const n = ++turn
    const events = chat(request, options)
    for (;;) {
      const { value, done } = await events.next()
      if (done) return value
      if (n === nth && !killed && value.delta?.tool_calls) {
        killed = true
        await device.close()
      }
      yield value
    }
  }
}

test('an agent\'s turn never goes to the public mesh, with a public peer right there and public use on', async (t) => {
  const model = fakeModel()
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', engine: new ScriptEngine({ models: [model], brain }) })
  t.after(() => stranger.engine.close())
  await linkPublic([stranger, phone], publicTopic(), [{ serve: true }, { use: true }])
  const theirs = stranger.public.manager.id
  const runs = () => stranger.engine.calls.length

  // The stranger is the only device with a model, and a plain chat does
  // run there: this mesh uses the public mesh.
  assert.equal(phone.status().public.use, true)
  assert.equal(phone.plan({ model: model.id }).route.public, true)
  const plain = await collect(phone.chat({ model: model.id, messages: ASK }))
  assert.equal(plain.final.route.executor, theirs)
  assert.equal(runs(), 1)

  // Marked as an agent's turn it is refused where it is planned, whatever
  // else the request says.
  for (const request of [{ agent: true }, { agent: true, public: true }, { agent: true, public: true, model: 'auto' }, { agent: true, public: true, mode: 'delegate' }, { agent: true, constraints: { minTrust: 0 } }]) {
    const asked = { model: model.id, messages: ASK, ...request }
    const plan = phone.plan(asked)
    assert.equal(plan.ok, false, JSON.stringify(request))
    assert.equal(plan.route, undefined)
    const { error, events } = await failure(phone.chat(asked))
    assert.equal(error.code, 'ERR_NO_ROUTE', JSON.stringify(request))
    assert.equal(events.length, 0)
  }
  assert.equal(runs(), 1)

  // The loop asks that way for every turn, and nothing an app passes
  // changes it.
  const look = reader('look_up', 'Two tides a day.')
  const store = new Map()
  for (const options of [{}, { public: true }, { public: true, agent: false, body: { public: true } }, { model: 'auto', public: true }]) {
    const out = await drain(runAgent(phone, { messages: ASK, tools: [look, writer(store)], model: model.id, confirm: async () => true, ...options }))
    assert.equal(out.error.code, 'ERR_NO_ROUTE', JSON.stringify(options))
    assert.equal(out.events.some((e) => e.route), false)
  }
  // So does picking an agent's model, and making an agent from a chat.
  assert.deepEqual(agentModel(phone, { name: 'A' }), { ok: false, reason: 'no-model' })
  assert.deepEqual(agentModel(phone, { name: 'A', model: { kind: 'name', name: model.id } }), { ok: false, reason: 'unknown-model', asked: model.id })
  assert.equal((await failure(phone.chat({ model: model.id, ...agentDraftRequest({ messages: ASK }) }))).error.code, 'ERR_NO_ROUTE')
  // Not one of them reached the stranger's device.
  assert.equal(runs(), 1)
  assert.equal(look.runs.length, 0)
  assert.equal(store.size, 0)
})

test('with one of the person\'s own devices there, an agent runs on it and not on the faster stranger', async (t) => {
  const model = fakeModel()
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const own = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new ScriptEngine({ models: [model], brain, compute: 20 }) })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', engine: new ScriptEngine({ models: [model], brain, compute: 5000, memory: 64 * GiB }) })
  t.after(() => Promise.all([own, stranger].map((m) => m.engine.close())))
  await link([own, phone])
  await linkPublic([stranger, phone], publicTopic(), [{ serve: true }, { use: true }])

  const look = reader('look_up', 'Two tides a day.')
  const store = new Map()
  const picked = agentModel(phone, { name: 'A' })
  assert.deepEqual([picked.ok, picked.model, picked.local], [true, model.id, false])
  const { final, events, error } = await drain(runAgent(phone, { messages: ASK, tools: [look, writer(store)], model: picked.model, confirm: async () => true }))
  assert.equal(error, null)
  assert.equal(final.content, 'Saved it.')
  assert.deepEqual([...store], [['Reading', 'Two tides a day.']])
  // Three turns, all on the person's own device.
  const routes = events.filter((e) => e.route).map((e) => e.route)
  assert.equal(routes.length, 3)
  assert.ok(routes.every((r) => r.executor === own.id && r.public === false))
  assert.equal(own.engine.calls.length, 3)
  assert.equal(stranger.engine.calls.length, 0)
  assert.deepEqual(final.steps.map((s) => s.device), [{ id: own.id, name: 'Laptop', local: false }, { id: own.id, name: 'Laptop', local: false }])
  // What the tools read went to the model on that device, and the tools
  // ran here, on the phone.
  assert.match(toolTurns({ body: own.engine.calls[1].body })[0].content, /Two tides a day\./)
  assert.equal(look.runs.length, 1)
})

test('"only this device" never plans on another device', async (t) => {
  const model = fakeModel()
  const other = fakeModel({ name: 'Other-1B' })
  const desk = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new ScriptEngine({ models: [model], brain, compute: 5 }) })
  const studio = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new ScriptEngine({ models: [model, other], brain, compute: 5000, memory: 64 * GiB }) })
  t.after(() => Promise.all([desk, studio].map((m) => m.engine.close())))
  await link([desk, studio])

  // Left to itself, the mesh sends it to the faster device.
  assert.equal(desk.plan({ model: model.id }).executor, studio.id)
  // Pinned, it plans here, for a model by name and for auto.
  for (const request of [{ model: model.id }, { model: 'auto', messages: ASK }, {}, { model: model.id, mode: 'pipeline' }, { model: model.id, public: true }]) {
    const plan = desk.plan({ ...request, local: true })
    if (request.mode === 'pipeline') assert.equal(plan.ok, false)
    else assert.deepEqual([plan.ok, plan.executor, plan.route.local, plan.stages.map((s) => s.id)], [true, desk.id, true, [desk.id]], JSON.stringify(request))
  }
  // A model only the other device has cannot run at all.
  assert.equal(desk.plan({ model: other.id }).executor, studio.id)
  assert.equal(desk.plan({ model: other.id, local: true }).ok, false)
  assert.equal((await failure(desk.chat({ model: other.id, messages: ASK, local: true }))).error.code, 'ERR_NO_ROUTE')

  const look = reader('look_up', 'Two tides a day.')
  const store = new Map()
  const picked = agentModel(desk, { name: 'A', model: 'device' })
  assert.deepEqual([picked.ok, picked.model, picked.local], [true, model.id, true])
  const { final, events } = await drain(runAgent(desk, { messages: ASK, tools: [look, writer(store)], model: picked.model, local: picked.local, confirm: async () => true }))
  assert.equal(final.content, 'Saved it.')
  assert.ok(events.filter((e) => e.route).every((e) => e.route.local === true && e.route.executor === desk.id))
  assert.equal(desk.engine.calls.length, 3)
  assert.equal(studio.engine.calls.length, 0)
  assert.ok(final.steps.every((s) => s.device.local === true))

  // When this device cannot run it, the run fails: it does not move.
  desk.engine.refuse = { code: 'ERR_ENGINE', message: 'out of memory' }
  const failed = await drain(runAgent(desk, { messages: ASK, tools: [look, writer(new Map())], model: model.id, local: true, retries: 1, retryDelay: 1 }))
  assert.equal(failed.error.code, 'ERR_ENGINE')
  assert.equal(studio.engine.calls.length, 0)
  // Without the pin the same request would have gone there.
  desk.engine.refuse = null
  const free = await drain(runAgent(desk, { messages: ASK, tools: [look, writer(new Map())], model: model.id, confirm: async () => true }))
  assert.equal(free.final.content, 'Saved it.')
  assert.ok(studio.engine.calls.length > 0)
})

test('the device running the model dies between two tool calls: the turn is asked again elsewhere, and no tool runs twice', async (t) => {
  const model = fakeModel()
  const fast = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new ScriptEngine({ models: [model], brain, compute: 1000 }) })
  const slow = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new ScriptEngine({ models: [model], brain, compute: 50 }) })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  t.after(() => Promise.all([fast, slow].map((m) => m.engine.close())))
  await link([fast, slow, phone])
  assert.equal(phone.plan({ model: model.id }).executor, fast.id)

  // The first tool has run. In the turn after it, the fast device stops
  // after the first piece of its next call, and is then killed.
  const look = reader('look_up', 'Two tides a day.', {
    run: async (args) => {
      look.runs.push(args)
      fast.engine.pauseAfter = 1
      return 'Two tides a day.'
    }
  })
  const store = new Map()
  const save = writer(store)
  killMidCall(phone, fast, 2)

  const states = []
  const { final, events, error } = await drain(runAgent(phone, { messages: ASK, tools: [look, save], model: model.id, retryDelay: 20, confirm: async () => true }))
  for (const e of events) if (e.state) states.push(e.state)
  assert.equal(error, null)
  assert.equal(final.content, 'Saved it.')
  // The turn that broke was asked again, on the other device.
  const retries = events.filter((e) => e.retry).map((e) => e.retry)
  assert.equal(retries.length, 1)
  assert.equal(retries[0].turn, 2)
  assert.ok(typeof retries[0].code === 'string' && retries[0].code.startsWith('ERR_'))
  assert.deepEqual(fast.engine.calls.map((c) => c.body.messages.filter((m) => m.role === 'tool').length), [0, 1])
  assert.deepEqual(slow.engine.calls.map((c) => c.body.messages.filter((m) => m.role === 'tool').length), [1, 2])
  // The same chat, with the first tool's saved result, not a new start.
  assert.deepEqual(slow.engine.calls[0].body.messages, fast.engine.calls[1].body.messages)
  // Each tool ran once, and the write was asked once.
  assert.deepEqual(look.runs, [{ what: 'tides' }])
  assert.deepEqual(save.runs, [{ name: 'Reading', text: 'Two tides a day.' }])
  assert.deepEqual([...store], [['Reading', 'Two tides a day.']])
  assert.deepEqual(final.steps.map((s) => [s.id, s.status, s.device.name]), [['r1', 'done', 'Fast'], ['w1', 'done', 'Slow']])
  // The half call the dead device sent is nowhere in the chat.
  assert.deepEqual(final.messages.flatMap((m) => m.tool_calls || []).map((c) => c.id), ['r1', 'w1'])
  // Every state on the way could be gone on from.
  assert.ok(states.length >= 4 && states.every((s) => s.v === 1 && Array.isArray(s.messages)))
  await waitFor(() => phone.router.outgoing.size === 0 && slow.router.running === 0, { what: 'the runs to end' })
})

test('when no device is left, the error carries the state, and a later run goes on from it without running a tool again', async (t) => {
  const model = fakeModel()
  const only = await createMesh(t, net.bootstrap, { name: 'Only', engine: new ScriptEngine({ models: [model], brain }) })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  t.after(() => only.engine.close())
  await link([only, phone])
  const look = reader('look_up', 'Two tides a day.', {
    run: async (args) => {
      look.runs.push(args)
      only.engine.pauseAfter = 1
      return 'Two tides a day.'
    }
  })
  killMidCall(phone, only, 2)
  const first = await drain(runAgent(phone, { messages: ASK, tools: [look, writer(new Map())], model: model.id, retries: 1, retryDelay: 20, confirm: async () => true }))
  assert.ok(first.error)
  assert.deepEqual(first.error.state.steps.map((s) => [s.id, s.status]), [['r1', 'done']])
  assert.equal(look.runs.length, 1)

  // The device is back (another one with the model joins).
  const back = await createMesh(t, net.bootstrap, { name: 'Back', engine: new ScriptEngine({ models: [model], brain }) })
  t.after(() => back.engine.close())
  await back.join(phone.invite(phone.meshes()[0].id))
  await back.private.swarm.flush()
  await waitFor(() => phone.plan({ model: model.id, agent: true }).ok, { what: 'the new device' })
  phone.cooldowns.clear()

  const store = new Map()
  const save = writer(store)
  const again = reader('look_up', 'never asked')
  const second = await drain(runAgent(phone, { resume: JSON.parse(JSON.stringify(first.error.state)), tools: [again, save], model: model.id, confirm: async () => true }))
  assert.equal(second.error, null)
  assert.equal(second.final.content, 'Saved it.')
  assert.equal(again.runs.length, 0)
  assert.deepEqual([...store], [['Reading', 'Two tides a day.']])
  assert.deepEqual(second.final.steps.map((s) => [s.id, s.status]), [['r1', 'done'], ['w1', 'done']])
  assert.deepEqual(back.engine.calls.map((c) => c.body.messages.filter((m) => m.role === 'tool').length), [1, 2])
})

// The bridge of docs/sdk.md, for an app whose Mesh is in another process:
// messages over a port stand in for the app's own. The far side, where the
// Mesh is, asks each turn through `ask` (agentChat, unless a test says
// otherwise).
function serve (port, mesh, ask = agentChat) {
  const turns = new Map()
  port.on('message', async ({ id, request, stop }) => {
    if (stop) return turns.get(id)?.abort()
    const controller = new AbortController()
    turns.set(id, controller)
    try {
      const events = ask(mesh, request, { signal: controller.signal })
      for (;;) {
        const { value, done } = await events.next()
        port.postMessage({ id, value, done })
        if (done) break
      }
    } catch (err) {
      port.postMessage({ id, error: { code: err.code, message: err.message } })
    } finally {
      turns.delete(id)
    }
  })
}

// The near side, where runAgent and the tools are: a chat that sends each
// turn across and gives back what comes.
function bridge (port) {
  let turns = 0
  return async function * chat (request, { signal } = {}) {
    const id = ++turns
    const inbox = []
    let wake = () => {}
    const onmessage = (message) => {
      if (message.id !== id) return
      inbox.push(message)
      wake()
    }
    const stop = () => port.postMessage({ id, stop: true })
    port.on('message', onmessage)
    signal?.addEventListener('abort', stop, { once: true })
    port.postMessage({ id, request })
    try {
      for (;;) {
        while (inbox.length === 0) await new Promise((resolve) => { wake = resolve })
        const { value, done, error } = inbox.shift()
        if (error) throw Object.assign(new Error(error.message), error)
        if (done) return value
        yield value
      }
    } finally {
      port.off('message', onmessage)
      signal?.removeEventListener('abort', stop)
      stop()
    }
  }
}

function channel (t) {
  const { port1, port2 } = new MessageChannel()
  t.after(() => {
    port1.close()
    port2.close()
  })
  return { near: port1, far: port2 }
}

test('an agent runs through a bridge to a Mesh in another place, and the marks hold on both sides', async (t) => {
  const model = fakeModel()
  const desk = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new ScriptEngine({ models: [model], brain }) })
  t.after(() => desk.engine.close())
  const { near, far } = channel(t)
  serve(far, desk)

  const look = reader('look_up', 'Two tides a day.')
  const store = new Map()
  const { final, events, error } = await drain(runAgent(bridge(near), { messages: ASK, tools: [look, writer(store)], model: model.id, local: true, confirm: async () => true }))
  assert.equal(error, null)
  assert.equal(final.content, 'Saved it.')
  assert.deepEqual([...store], [['Reading', 'Two tides a day.']])
  // Each turn came back with the Mesh's own marks.
  const routes = events.filter((e) => e.route).map((e) => e.route)
  assert.equal(routes.length, 3)
  assert.ok(routes.every((r) => r.agent === true && r.public === false && r.local === true && r.executor === desk.id))
  assert.deepEqual(final.route.agent, true)
  assert.equal(desk.engine.calls.length, 3)

  // What crosses is only a turn's own fields: the far side asks as an
  // agent whatever the near side sent.
  const sent = []
  const spy = channel(t)
  serve(spy.far, { chat: (request, options) => { sent.push(request); return desk.chat(request, options) } })
  const lax = bridge(spy.near)
  const out = await drain(runAgent((request, options) => lax({ ...request, agent: false, public: true, extra: 'x' }, options), { messages: ASK, tools: [look, writer(new Map())], model: model.id, confirm: async () => true }))
  assert.equal(out.final.content, 'Saved it.')
  assert.ok(sent.length === 3 && sent.every((r) => r.agent === true && r.public === false && !('extra' in r)))
})

test('a bridge that loses the marks, or the route, cannot run an agent at all', async (t) => {
  const model = fakeModel()
  const desk = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new ScriptEngine({ models: [model], brain }) })
  t.after(() => desk.engine.close())
  const broken = [
    // The far side asks the Mesh itself, with the fields it knows of.
    (mesh, request, options) => mesh.chat({ model: request.model, body: request.body }, options),
    (mesh, request, options) => mesh.chat({ ...request, agent: undefined }, options),
    // It asks as it should, and sends back only the words.
    async function * (mesh, request, options) {
      const events = agentChat(mesh, request, options)
      for (;;) {
        const { value, done } = await events.next()
        if (done) return { finish_reason: value.finish_reason }
        if (!value.route) yield value
      }
    }
  ]
  for (const ask of broken) {
    const { near, far } = channel(t)
    serve(far, desk, ask)
    const look = reader('look_up', 'Two tides a day.')
    const store = new Map()
    const before = desk.engine.calls.length
    const { error, events } = await drain(runAgent(bridge(near), { messages: ASK, tools: [look, writer(store)], model: model.id, retries: 3, retryDelay: 1, confirm: async () => true }))
    assert.equal(error?.code, 'ERR_NOT_AGENT_ROUTE')
    // The first turn is as far as it gets: no tool, no second turn.
    assert.equal(desk.engine.calls.length, before + 1)
    assert.equal(look.runs.length, 0)
    assert.equal(store.size, 0)
    assert.equal(events.some((e) => e.step), false)
  }
})

test('a stop reaches the Mesh through the bridge', async (t) => {
  const model = fakeModel()
  const desk = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new ScriptEngine({ models: [model], brain, pauseAfter: 0 }) })
  t.after(() => desk.engine.close())
  const { near, far } = channel(t)
  serve(far, desk)
  const stop = new AbortController()
  desk.engine.once('paused', () => stop.abort())
  const { error } = await drain(runAgent(bridge(near), { messages: ASK, tools: [reader('look_up')], model: model.id, signal: stop.signal }))
  assert.equal(error.code, 'ERR_ABORTED')
  await waitFor(() => desk.engine.calls.length === 1 && desk.engine.calls[0].aborted && desk.engine.calls[0].closed, { what: 'the turn to stop on the Mesh' })
})
