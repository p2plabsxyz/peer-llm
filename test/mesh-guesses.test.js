// Guessing tokens ahead through the mesh: the plan counts this device's
// guesser in its memory and says so in the route, the engine is told how to
// guess, another device's counts come back checked, a stranger's request may
// guess on this device, and an answer that moves goes on with or without
// guesses there. Meshes on a local DHT with fake engines.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, collect, text } from './helpers/net.js'

let net
before(async () => { net = await testnet(23810) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'Count to twelve.' }]
const COUNT = Array.from({ length: 12 }, (_, i) => `${i ? ' ' : ''}${i + 1},`)
const MTP = { kind: 'mtp', bytes: 200 * MiB, tokenBytes: 50 * MiB }
const NGRAM = { kind: 'ngram', bytes: 16 * MiB, tokenBytes: 0 }

let topics = 0
function publicTopic () {
  return `peer-llm-guesses-${process.pid}-${++topics}`
}

test('a run here counts the guesser in this device\'s memory, says so in the route, and tells the engine', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], memory: 4 * GiB, guesses: [MTP, NGRAM] })
  const mesh = await createMesh(t, net.bootstrap, { name: 'Studio', engine, network: false })
  const plan = mesh.plan({ model: model.id })
  assert.equal(plan.executor, mesh.id)
  assert.deepEqual(plan.guess, { kind: 'mtp', bytes: MTP.bytes + NGRAM.bytes, ngram: true })
  assert.equal(plan.route.guesses, 'mtp')
  assert.equal(plan.route.devices[0].bytes, Math.round(plan.need.total + MTP.bytes + NGRAM.bytes))
  const { events, final } = await collect(mesh.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.equal(events.find((e) => e.route).route.guesses, 'mtp')
  assert.deepEqual(engine.calls[0].guess, { kind: 'mtp', ngram: true })
  assert.deepEqual(final.guesses, { kind: 'mtp', drafted: 8, accepted: 6 })
})

test('without room for the guesser beside the model, the plan leaves it out rather than fill the device', async (t) => {
  const model = fakeModel()
  const probe = await createMesh(t, net.bootstrap, { name: 'Probe', engine: new FakeEngine({ models: [model] }), network: false })
  const total = probe.plan({ model: model.id }).need.total
  // Room for n-gram lookup and not for the prediction blocks.
  const engine = new FakeEngine({ models: [model], memory: total + 100 * MiB, guesses: [MTP, NGRAM] })
  const mesh = await createMesh(t, net.bootstrap, { name: 'Tight', engine, network: false })
  const plan = mesh.plan({ model: model.id })
  assert.deepEqual(plan.guess, { kind: 'ngram', bytes: NGRAM.bytes, ngram: true })
  assert.ok(plan.route.devices[0].bytes <= total + 100 * MiB)
  await collect(mesh.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.deepEqual(engine.calls[0].guess, { kind: 'ngram', ngram: true })
  // No room for any: the engine is told not to guess.
  const bare = new FakeEngine({ models: [model], memory: total, guesses: [MTP, NGRAM] })
  const none = await createMesh(t, net.bootstrap, { name: 'Full', engine: bare, network: false })
  assert.equal(none.plan({ model: model.id }).guess, undefined)
  assert.equal(none.plan({ model: model.id }).route.guesses, undefined)
  await collect(none.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.equal(bare.calls[0].guess, null)
  // An engine that cannot say what it guesses with is told nothing.
  const old = new FakeEngine({ models: [model] })
  const plain = await createMesh(t, net.bootstrap, { name: 'Old', engine: old, network: false })
  await collect(plain.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.equal(old.calls[0].guess, undefined)
})

test('another device guesses as it decides, and its counts reach the device that asked, checked', async (t) => {
  const model = fakeModel()
  const lender = await createMesh(t, net.bootstrap, { name: 'Desk', engine: new FakeEngine({ models: [model], memory: 8 * GiB, guesses: [MTP, NGRAM] }) })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  t.after(() => lender.engine.close())
  await link([lender, phone])
  const plan = phone.plan({ model: model.id })
  assert.equal(plan.executor, lender.id)
  // The phone does not know how the desk will guess.
  assert.equal(plan.guess, undefined)
  assert.equal(plan.route.guesses, undefined)
  const { events, final } = await collect(phone.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.ok(text(events).length > 0)
  assert.deepEqual(lender.engine.calls[0].guess, { kind: 'mtp', ngram: true })
  assert.deepEqual(final.guesses, { kind: 'mtp', drafted: 8, accepted: 6 })
})

test('a stranger\'s request may guess on this device, within the memory it lends', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], memory: 8 * GiB, guesses: [MTP, NGRAM] })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', engine, public: { enabled: true, serve: true } })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', public: { enabled: true, use: true } })
  await linkPublic([lender, stranger], publicTopic(), [{ serve: true }, { use: true }])
  const { final } = await collect(stranger.router.remote(lender.public.manager.id, { kind: 'chat', model: { id: model.id }, body: { messages: MESSAGES, max_tokens: 4096 } }))
  // Delegated only, at most 2048 tokens, as every stranger's request; the
  // guesser is this device's own work.
  assert.equal(engine.calls[0].layout, null)
  assert.equal(engine.calls[0].body.max_tokens, 2048)
  assert.deepEqual(engine.calls[0].guess, { kind: 'mtp', ngram: true })
  assert.deepEqual(final.guesses, { kind: 'mtp', drafted: 8, accepted: 6 })
  // Lending less than the model and its guesser take: it runs without them.
  const need = lender.plan({ model: model.id }).need.total
  await lender.configure({ share: { memoryLimit: need + 1 } })
  await collect(stranger.router.remote(lender.public.manager.id, { kind: 'chat', model: { id: model.id }, body: { messages: MESSAGES } }))
  assert.equal(engine.calls[1].guess, null)
})

test('a guess count from another device is checked as it comes', async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], memory: 8 * GiB })
  // A device that says anything at all about its guesses.
  engine.run = async function * () {
    yield { delta: { role: 'assistant' } }
    yield { delta: { content: 'Hi' } }
    return { done: true, finish_reason: 'stop', usage: { prompt_tokens: 1, completion_tokens: 1 }, timings: { predicted_n: 1, draft_n: 'many', draft_n_accepted: -3 }, guesses: { kind: 'telepathy', drafted: 1e12, accepted: 5 } }
  }
  const lender = await createMesh(t, net.bootstrap, { name: 'Odd', engine })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await link([lender, phone])
  const { final } = await collect(phone.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.equal(final.guesses, undefined)
  assert.equal(final.timings.draft_n, undefined)
  engine.run = async function * () {
    yield { delta: { content: 'Hi' } }
    return { done: true, finish_reason: 'stop', guesses: { kind: 'draft', drafted: 10, accepted: 99, path: '/Users/me/models/d.gguf' } }
  }
  const second = await collect(phone.chat({ model: model.id, body: { messages: MESSAGES } }))
  assert.deepEqual(second.final.guesses, { kind: 'draft', drafted: 10, accepted: 10 })
})

test('an answer that moves goes on on a device that guesses, and on one that does not', async (t) => {
  const model = fakeModel()
  // The fast device guesses and fails after four tokens; the slow one does
  // not guess and carries the answer on. Then the other way round.
  for (const [fastGuesses, slowGuesses] of [[[MTP, NGRAM], null], [null, [MTP, NGRAM]]]) {
    const f = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, failAfter: 4, memory: 8 * GiB, guesses: fastGuesses }) })
    const s = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true, memory: 8 * GiB, guesses: slowGuesses }) })
    const a = await createMesh(t, net.bootstrap, { name: 'Phone' })
    t.after(() => Promise.all([f, s].map((m) => m.engine.close())))
    await link([f, s, a])
    assert.equal(a.plan({ model: model.id }).executor, f.id)
    const { events, final } = await collect(a.chat({ model: model.id, body: { messages: MESSAGES, max_tokens: 100 } }))
    assert.equal(text(events), COUNT.join(''))
    assert.equal(final.route.recovered.length, 1)
    assert.equal(final.route.recovered[0].to, s.id)
    // The end says how the device that finished it guessed, if it did.
    if (slowGuesses) assert.deepEqual(final.guesses, { kind: 'mtp', drafted: 8, accepted: 6 })
    else assert.equal(final.guesses, undefined)
    assert.deepEqual(s.engine.calls[0].guess, slowGuesses ? { kind: 'mtp', ngram: true } : undefined)
    await Promise.all([f.close(), s.close(), a.close()])
  }
})
