// Model 'auto' on real meshes with fake engines: each request runs on the
// smallest model that is up to it, on this device or another, the route
// says what was picked and why, a failure before the first token can move
// the request to another model, and the person's own devices come before
// strangers'.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { PNG_URL } from './helpers/pictures.js'
import { Mesh } from '../lib/mesh.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, waitFor, collect, failure, text } from './helpers/net.js'
import { smallModel } from '../lib/web/need.js'

let net
before(async () => { net = await testnet(23510) })
after(() => net.destroy())

// A model the size of a Q4_K_M file of that many parameters, which is how
// the mesh tells its tier when no count is given.
function sized (name, params, layers = 32) {
  const bytes = params * 4.89 / 8
  return fakeModel({ name, quant: 'Q4_K_M', layers, layerBytes: Math.floor((bytes - 64 * MiB) / layers) })
}

const TINY = sized('Tiny-1B', 1e9)
const SMALL = sized('Small-4B', 4e9)
const SMALL8 = sized('Small-8B', 8e9)
const MID = sized('Mid-14B', 14e9)
const MID32 = sized('Mid-32B', 32e9)
const BIG = sized('Big-70B', 70e9, 80)

const ask = (content) => [{ role: 'user', content }]
const HELLO = ask('hi')
const EVERYDAY = ask('Explain how a rainbow forms.')
const CODE = ask('Refactor this function and add unit tests:\n```js\nfunction total (items) {\n  let t = 0\n  for (const i of items) t += i.price;\n  return t;\n}\n```')
const PROOF = ask('Prove that for every integer n ≥ 1, the sum 1^3 + 2^3 + ... + n^3 equals (n(n+1)/2)^2.')

function alias (m) {
  return m.name.toLowerCase() + ':q4_k_m'
}

async function device (t, opts = {}) {
  const mesh = await createMesh(t, opts.network === false ? [] : net.bootstrap, opts)
  if (mesh.engine) t.after(() => mesh.engine.close())
  return mesh
}

test('on one device, each request runs on the smallest model that is up to it', async (t) => {
  const engine = new FakeEngine({ models: [BIG, MID, SMALL, TINY], memory: 64 * GiB })
  const mesh = await device(t, { name: 'Studio', network: false, engine })
  const cases = [
    [HELLO, TINY, 1, ['greeting']],
    [EVERYDAY, SMALL, 2, ['open-ended']],
    [CODE, MID, 3, ['code', 'design']],
    [PROOF, BIG, 4, ['proof', 'math']]
  ]
  for (const [messages, model, level, reasons] of cases) {
    const plan = mesh.plan({ model: 'auto', messages })
    assert.equal(plan.ok, true)
    assert.equal(plan.model.id, model.id)
    const choice = { model: { id: model.id, name: model.name, alias: alias(model) }, tier: level, level, reasons }
    assert.deepEqual(plan.route.choice, choice)
    assert.deepEqual(plan.choice, choice)
    assert.equal(plan.route.local, true)

    const { events, final } = await collect(mesh.chat({ model: 'auto', messages }))
    // The route comes first, as for any model, and says what was picked.
    assert.deepEqual(events[0].delta, {})
    assert.deepEqual(events[0].route.choice, choice)
    assert.equal(text(events), 'Hello, world')
    assert.deepEqual(final.route.choice, choice)
    assert.equal(final.finish_reason, 'stop')
    assert.equal(engine.calls.at(-1).modelId, model.id)
  }
  // Any case.
  assert.equal(mesh.plan({ model: 'AUTO', messages: HELLO }).model.id, TINY.id)
})

// The web search searches a small model's way (smallModel), and the apps
// ask the plan how big its model is: it said only its name, so to them
// no model was ever small.
test('a plan says how big its model is, so a small one is known as one', async (t) => {
  const engine = new FakeEngine({ models: [BIG, TINY], memory: 64 * GiB })
  const mesh = await device(t, { network: false, engine })
  const tiny = mesh.plan({ model: 'auto', messages: HELLO })
  assert.equal(tiny.model.id, TINY.id)
  assert.equal(tiny.model.bytes, mesh.models().find((m) => m.id === TINY.id).bytes)
  assert.equal(smallModel(tiny.model), true)
  assert.equal(smallModel(mesh.plan({ model: BIG.id, messages: HELLO }).model), false)
  // The pick, as pages hear it, stays which model and not its size.
  assert.deepEqual(tiny.choice.model, { id: TINY.id, name: TINY.name, alias: alias(TINY) })
})

test('no model named keeps its meaning: this device\'s first model, and no choice in the route', async (t) => {
  const engine = new FakeEngine({ models: [MID, TINY], memory: 64 * GiB })
  const mesh = await device(t, { network: false, engine })
  const { events, final } = await collect(mesh.chat({ messages: HELLO }))
  assert.equal(engine.calls[0].modelId, MID.id)
  assert.equal(events[0].route.choice, undefined)
  assert.equal(final.route.choice, undefined)
  assert.equal(mesh.plan({ model: MID.id, messages: HELLO }).choice, undefined)
  // A model whose alias starts with "auto" is still that model by its alias.
  const named = fakeModel({ name: 'Auto-1B', alias: 'auto:latest' })
  const other = await device(t, { network: false, engine: new FakeEngine({ models: [named, TINY], memory: 64 * GiB }) })
  assert.equal(other.plan({ model: 'auto:latest' }).model.id, named.id)
  assert.equal(other.plan({ model: 'auto:latest' }).choice, undefined)
  assert.ok(other.plan({ model: 'auto', messages: HELLO }).choice)
})

test('a request harder than any model that fits runs on the largest that does', async (t) => {
  // 6 GiB: the 4B model fits, the 14B and 70B ones do not.
  const engine = new FakeEngine({ models: [BIG, MID, SMALL, TINY], memory: 6 * GiB })
  const mesh = await device(t, { network: false, engine })
  for (const messages of [CODE, PROOF]) {
    const plan = mesh.plan({ model: 'auto', messages })
    assert.equal(plan.model.id, SMALL.id)
    assert.equal(plan.route.choice.tier, 2)
    assert.ok(plan.route.choice.level >= 3)
  }
  const { final } = await collect(mesh.chat({ model: 'auto', messages: PROOF }))
  assert.equal(final.route.choice.model.id, SMALL.id)
  assert.equal(engine.calls[0].modelId, SMALL.id)
})

test('nothing can run it: the refusal says what the smallest model is missing', async (t) => {
  const mesh = await device(t, { network: false, engine: new FakeEngine({ models: [MID, SMALL], memory: 1 * GiB }) })
  const plan = mesh.plan({ model: 'auto', messages: HELLO })
  assert.equal(plan.ok, false)
  assert.equal(plan.reason, 'not-enough-memory')
  assert.equal(plan.model.id, SMALL.id)
  assert.deepEqual(plan.choice, { model: null, tier: null, level: 1, reasons: ['greeting'] })
  const { error } = await failure(mesh.chat({ model: 'auto', messages: HELLO }))
  assert.equal(error.code, 'ERR_NO_ROUTE')
  assert.match(error.message, /^The connected devices do not have the \d+\.\d GB this model needs$/)
  // No model at all: the words apps look for.
  const empty = await device(t, { network: false })
  const none = await failure(empty.chat({ model: 'auto', messages: HELLO }))
  assert.equal(none.error.code, 'ERR_NO_ROUTE')
  assert.match(none.error.message, /^No model to run/)
  // Models, but planning failed for each: not "download one".
  mesh._plan = () => { throw new Error('a broken layer plan') }
  const broken = mesh.plan({ model: 'auto', messages: HELLO })
  assert.equal(broken.ok, false)
  assert.equal(broken.reason, 'no-route')
})

test('images need a model that reads them', async (t) => {
  const eyes = sized('Eyes-2B', 2e9)
  const mesh = await device(t, { network: false, engine: new FakeEngine({ models: [eyes, MID], memory: 64 * GiB }) })
  const picture = [{ role: 'user', content: [{ type: 'text', text: 'What is in this picture? Describe it in detail and compare it with a typical street scene.' }, { type: 'image_url', image_url: { url: PNG_URL } }] }]
  // No model here says it reads images.
  const refused = mesh.plan({ model: 'auto', messages: picture })
  assert.equal(refused.ok, false)
  assert.equal(refused.cause, 'vision')
  assert.deepEqual(refused.choice.reasons.includes('images'), true)
  const { error } = await failure(mesh.chat({ model: 'auto', messages: picture }))
  assert.equal(error.code, 'ERR_NO_ROUTE')
  assert.equal(mesh.engine.calls.length, 0)
  // One does: it runs the request, small as it is.
  const models = mesh.models.bind(mesh)
  mesh.models = () => models().map((m) => (m.id === eyes.id ? { ...m, vision: true } : m))
  const plan = mesh.plan({ model: 'auto', messages: picture })
  assert.equal(plan.model.id, eyes.id)
  assert.ok(plan.route.choice.level > plan.route.choice.tier)
  const { final } = await collect(mesh.chat({ model: 'auto', messages: picture }))
  assert.equal(final.route.choice.model.id, eyes.id)
})

test('completions, plans without a body, and a context that must fit', async (t) => {
  // Trained on 128K tokens where the others have 8K; a little larger than
  // the 4B model, so slower.
  const long = { ...sized('Long-5B', 5e9), ctx: 131072 }
  const engine = new FakeEngine({ models: [TINY, SMALL, long], memory: 64 * GiB })
  const mesh = await device(t, { network: false, engine, scheduler: { contextLength: 32768 } })
  // A prompt alone is a completion.
  const story = mesh.plan({ model: 'auto', prompt: 'Once upon a time' })
  assert.equal(story.model.id, TINY.id)
  const { final } = await collect(mesh.complete({ model: 'auto', prompt: 'Once upon a time' }))
  assert.equal(final.route.choice.model.id, TINY.id)
  assert.equal(engine.calls[0].kind, 'completion')
  // About 15K tokens: only the long model holds it, though the 4B one
  // would be faster.
  const doc = ask('Summarize this report:\n' + 'The committee reviewed the quarterly figures and noted rising costs. '.repeat(900))
  const plan = mesh.plan({ model: 'auto', messages: doc })
  assert.equal(plan.model.id, long.id)
  assert.ok(plan.route.choice.reasons.includes('long document'))
  assert.ok(mesh.plan({ model: SMALL.id, messages: doc }).estimate.msPerToken < plan.estimate.msPerToken)
  // A request may serve a longer context: then the 8K models still do not fit.
  assert.equal(mesh.plan({ model: 'auto', messages: doc, contextLength: 65536 }).model.id, long.id)
  // Past what any model here is served with, all are left to try, and the
  // engine says how long the prompt was.
  const huge = ask('Summarize this report:\n' + 'The committee reviewed the quarterly figures and noted rising costs. '.repeat(3000))
  assert.equal(mesh.plan({ model: 'auto', messages: huge }).model.id, long.id)
  assert.equal(mesh.plan({ model: 'auto', messages: huge, contextLength: 8192 }).ok, true)
})

test('across devices: the smallest model up to the request, wherever it is', async (t) => {
  const phone = await device(t, { name: 'Phone', engine: new FakeEngine({ models: [TINY], memory: 4 * GiB, compute: 50 }) })
  const laptop = await device(t, { name: 'Laptop', engine: new FakeEngine({ models: [SMALL8], memory: 16 * GiB, compute: 120 }) })
  const desktop = await device(t, { name: 'Desktop', engine: new FakeEngine({ models: [MID32], memory: 32 * GiB, compute: 300 }) })
  await link([phone, laptop, desktop])
  await waitFor(() => phone.models().length === 3, { what: 'the phone to see every model' })

  const cases = [[HELLO, TINY, phone], [EVERYDAY, SMALL8, laptop], [CODE, MID32, desktop], [PROOF, MID32, desktop]]
  for (const [messages, model, where] of cases) {
    const { events, final } = await collect(phone.chat({ model: 'auto', messages }))
    assert.equal(final.route.executor, where.id, model.name)
    assert.equal(final.route.choice.model.id, model.id)
    assert.equal(events[0].route.choice.model.id, model.id)
    assert.equal(where.engine.calls.at(-1).modelId, model.id)
  }
  assert.equal(phone.engine.calls.length, 1)
  assert.equal(laptop.engine.calls.length, 1)
  assert.equal(desktop.engine.calls.length, 2)
  // A device left out of a plan takes its models with it: a level 3 request
  // falls back to the laptop's 8B model.
  const without = phone.plan({ model: 'auto', messages: CODE }, { exclude: [desktop.id] })
  assert.equal(without.model.id, SMALL8.id)
  assert.equal(without.executor, laptop.id)
})

test('a device that fails before its first token: auto plans again, and may pick another model', async (t) => {
  const phone = await device(t, { name: 'Phone' })
  const fast = await device(t, { name: 'Fast', engine: new FakeEngine({ models: [SMALL8], memory: 16 * GiB, compute: 1000, refuse: { code: 'ERR_ENGINE', message: 'llama.cpp could not load it', times: 1 } }) })
  // Slow per token in fact too, so the speed the phone sees from it never
  // makes it the faster choice: only the failure keeps the other one out.
  const slow = await device(t, { name: 'Slow', engine: new FakeEngine({ models: [SMALL], memory: 16 * GiB, compute: 50, delay: 25 }) })
  await link([phone, fast, slow])
  await waitFor(() => phone.models().length === 2, { what: 'the phone to see both models' })
  assert.equal(phone.plan({ model: 'auto', messages: EVERYDAY }).model.id, SMALL8.id)

  const { final } = await collect(phone.chat({ model: 'auto', messages: EVERYDAY }))
  assert.equal(final.route.executor, slow.id)
  assert.equal(final.route.choice.model.id, SMALL.id)
  assert.equal(fast.engine.calls.length, 1)
  assert.equal(slow.engine.calls.length, 1)
  // The failed device sits out, so the next request goes to the other
  // model straight away.
  assert.equal(phone.plan({ model: 'auto', messages: EVERYDAY }).model.id, SMALL.id)
})

test('the person\'s own devices first: a stranger\'s model only when none of theirs can run it', async (t) => {
  const own = await device(t, { name: 'Own', engine: new FakeEngine({ models: [SMALL], memory: 16 * GiB }) })
  const asker = await device(t, { name: 'Asker' })
  const stranger = await device(t, { name: 'Stranger', engine: new FakeEngine({ models: [BIG], memory: 64 * GiB }) })
  await link([own, asker])
  await linkPublic([stranger, asker], `peer-llm-auto-${process.pid}`, [{ serve: true }, { use: true }])
  await waitFor(() => asker.models().length === 2, { what: 'the asker to see both models' })

  // A proof wants the 70B model, but the person's 4B one can run it.
  const plan = asker.plan({ model: 'auto', messages: PROOF })
  assert.equal(plan.model.id, SMALL.id)
  assert.equal(plan.route.public, false)
  assert.equal(plan.route.choice.tier, 2)
  const { final } = await collect(asker.chat({ model: 'auto', messages: PROOF }))
  assert.equal(final.route.executor, own.id)
  assert.equal(stranger.engine.calls.length, 0)
  // Not allowed to use strangers: the same.
  assert.equal(asker.plan({ model: 'auto', messages: PROOF, public: false }).model.id, SMALL.id)

  // The person's device is gone: the stranger's model, and the route says so.
  await own.close()
  await waitFor(() => !asker.peers().some((p) => p.id === own.id), { what: 'the own device to go' })
  const open = asker.plan({ model: 'auto', messages: PROOF })
  assert.equal(open.model.id, BIG.id)
  assert.equal(open.route.public, true)
  assert.equal(asker.plan({ model: 'auto', messages: PROOF, public: false }).ok, false)
  const pub = await collect(asker.chat({ model: 'auto', messages: PROOF }))
  assert.equal(pub.final.route.public, true)
  assert.equal(pub.final.route.choice.model.id, BIG.id)
  assert.equal(stranger.engine.calls.length, 1)
})

test('strangers\' adverts cannot make auto plan without end', async (t) => {
  // Two strangers list 64 models each that nothing can run, nor can the
  // person's own model run here.
  const listed = (who) => Array.from({ length: 64 }, (_, i) => sized(`${who}-${i}-70B`, 70e9, 80))
  const asker = await device(t, { name: 'Asker', engine: new FakeEngine({ models: [MID], memory: 1 * GiB }) })
  const strangers = [
    await device(t, { name: 'A', engine: new FakeEngine({ models: listed('A'), memory: 1 * GiB }) }),
    await device(t, { name: 'B', engine: new FakeEngine({ models: listed('B'), memory: 1 * GiB }) })
  ]
  await linkPublic([...strangers, asker], `peer-llm-auto-many-${process.pid}`, [{ serve: true }, { serve: true }, { use: true }])
  await waitFor(() => asker.models().length === 129, { what: 'every model' })

  const planned = []
  const plan = asker.plan.bind(asker)
  asker.plan = (request, opts) => {
    if (request.model !== 'auto') planned.push({ id: request.model, open: request.public })
    return plan(request, opts)
  }
  assert.equal(asker.plan({ model: 'auto', messages: PROOF }).ok, false)
  // The first pass plans only the person's own model; the second at most
  // 64 of the strangers'.
  assert.deepEqual([...new Set(planned.filter((p) => !p.open).map((p) => p.id))], [MID.id])
  assert.equal(new Set(planned.filter((p) => p.open && p.id !== MID.id).map((p) => p.id)).size, 64)
})

test('auto never crosses the wire: other devices get the model it picked', async (t) => {
  const phone = await device(t, { name: 'Phone' })
  const laptop = await device(t, { name: 'Laptop', engine: new FakeEngine({ models: [SMALL8, TINY], memory: 16 * GiB }) })
  await link([phone, laptop])
  await waitFor(() => phone.models().length === 2, { what: 'the phone to see the models' })
  await collect(phone.chat({ model: 'auto', messages: EVERYDAY }))
  assert.equal(laptop.engine.calls[0].modelId, SMALL8.id)
  // A device asked for "auto" by id does not have it.
  assert.equal(laptop._models().some((m) => m.id === 'auto'), false)
  assert.ok(Mesh.prototype._planAuto)
})
