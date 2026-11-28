// Model "auto" through the local API over a real Mesh: OpenAI and Ollama
// clients name it like any model, the mesh picks one per request, and the
// answer names the model that ran. /v1/models lists it; /api/tags, which
// strict clients parse field by field, keeps to real files.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { PNG_BASE64 } from './helpers/pictures.js'
import { createServer } from '../lib/node/http.js'
import { Mesh } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { request, ndjson, openaiStream } from './helpers/fake-mesh.js'
import { testnet, createMesh, link, waitFor } from './helpers/net.js'

function sized (name, params, layers = 32) {
  const bytes = params * 4.89 / 8
  return fakeModel({ name, quant: 'Q4_K_M', layers, layerBytes: Math.floor((bytes - 64 * MiB) / layers) })
}

const TINY = sized('Tiny-1B', 1e9)
const SMALL = sized('Small-4B', 4e9)
const SMALL8 = sized('Small-8B', 8e9)
const MID = sized('Mid-14B', 14e9)
const alias = (m) => m.name.toLowerCase() + ':q4_k_m'

const HELLO = [{ role: 'user', content: 'hi' }]
const EVERYDAY = [{ role: 'user', content: 'Explain how a rainbow forms.' }]
const CODE = [{ role: 'user', content: 'Refactor this function and add unit tests:\n```js\nfunction total (items) {\n  let t = 0\n  for (const i of items) t += i.price;\n  return t;\n}\n```' }]
const PROOF = 'Prove that for every integer n ≥ 1, the sum 1^3 + 2^3 + ... + n^3 equals (n(n+1)/2)^2.'

async function start (t, { models = [TINY, SMALL, MID], memory = 64 * GiB, api = {} } = {}) {
  const engine = new FakeEngine({ models, memory })
  const mesh = new Mesh({ storage: new MemoryStorage(), network: false, name: 'Studio', engine })
  await mesh.ready()
  const server = await createServer(mesh, { port: 0, ...api })
  t.after(async () => {
    await server.close()
    await mesh.close()
    await engine.close()
  })
  return { url: server.url, mesh, engine }
}

const post = (url, path, body) => request(url, { method: 'POST', path, body })

let net
before(async () => { net = await testnet(23610) })
after(() => net.destroy())

// A phone whose pick for an everyday question is the faster device's model,
// on a device that fails before it answers; another device has a smaller
// model.
async function failingPick (t) {
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const fast = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [SMALL8], memory: 16 * GiB, compute: 1000, refuse: { code: 'ERR_ENGINE', message: 'llama.cpp could not load it', times: 1 } }) })
  const slow = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [SMALL], memory: 16 * GiB, compute: 50 }) })
  t.after(() => Promise.all([fast.engine.close(), slow.engine.close()]))
  await link([phone, fast, slow])
  await waitFor(() => phone.models().length === 2, { what: 'the phone to see both models' })
  const server = await createServer(phone, { port: 0 })
  t.after(() => server.close())
  assert.equal(phone.plan({ model: 'auto', messages: EVERYDAY }).model.id, SMALL8.id)
  return { url: server.url, fast, slow }
}

test('/v1/chat/completions: auto runs the smallest model up to the request, and the answer names it', async (t) => {
  const { url, engine } = await start(t)
  const easy = await post(url, '/v1/chat/completions', { model: 'auto', messages: HELLO })
  assert.equal(easy.status, 200)
  assert.equal(easy.json.model, alias(TINY))
  assert.equal(easy.json.choices[0].message.content, 'Hello, world')
  assert.equal(engine.calls[0].modelId, TINY.id)
  // The route header, as for any model.
  assert.deepEqual(JSON.parse(easy.headers['x-peer-llm-route']), { executor: 'Studio', mode: 'delegate', stages: 1 })

  // Streamed, every chunk names the model that runs it.
  const hard = await post(url, '/v1/chat/completions', { model: 'AUTO', messages: CODE, stream: true, stream_options: { include_usage: true } })
  assert.equal(hard.status, 200)
  const { chunks, done } = openaiStream(hard.text)
  assert.equal(done, true)
  assert.ok(chunks.length > 2)
  for (const chunk of chunks) assert.equal(chunk.model, alias(MID))
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content || '').join(''), 'Hello, world')
  assert.equal(engine.calls[1].modelId, MID.id)
  // The body the engine got is the client's, cleaned as for any model.
  assert.equal(engine.calls[1].body.messages[0].content, CODE[0].content)
})

test('/v1/completions with auto', async (t) => {
  const { url, engine } = await start(t)
  const res = await post(url, '/v1/completions', { model: 'auto', prompt: 'Once upon a time' })
  assert.equal(res.status, 200)
  assert.equal(res.json.model, alias(TINY))
  assert.equal(res.json.choices[0].text, 'Hello, world')
  assert.equal(engine.calls[0].kind, 'completion')
  assert.equal(engine.calls[0].modelId, TINY.id)
})

test('/api/chat and /api/generate with auto: every line names the model that runs', async (t) => {
  const { url, engine } = await start(t)
  const chat = await post(url, '/api/chat', { model: 'auto', messages: CODE })
  assert.equal(chat.status, 200)
  const lines = ndjson(chat.text)
  for (const line of lines) assert.equal(line.model, alias(MID))
  assert.equal(lines.at(-1).done, true)
  assert.equal(engine.calls[0].modelId, MID.id)

  // A proof: no 70B model here, so the largest that can run it.
  const proof = await post(url, '/api/generate', { model: 'auto', prompt: PROOF, stream: false })
  assert.equal(proof.status, 200)
  assert.equal(proof.json.model, alias(MID))
  assert.equal(proof.json.response, 'Hello, world')
  assert.equal(engine.calls[1].kind, 'chat')
  // Raw mode is a completion, assessed as one.
  const raw = await post(url, '/api/generate', { model: 'auto', prompt: 'Once upon a time', raw: true, stream: false })
  assert.equal(raw.json.model, alias(TINY))
  assert.equal(engine.calls[2].kind, 'completion')
  assert.equal(engine.calls[2].modelId, TINY.id)
  // An empty request only answers, as for any model.
  const load = await post(url, '/api/chat', { model: 'auto', messages: [] })
  assert.equal(load.json.done_reason, 'load')
  assert.equal(load.json.model, 'auto')
  assert.equal(engine.calls.length, 3)
  // /api/ps lists the models that ran, not "auto".
  const ps = await request(url, { path: '/api/ps' })
  assert.deepEqual(ps.json.models.map((m) => m.name).sort(), [alias(MID), alias(TINY)].sort())
})

test('/v1/models lists auto last; /api/tags keeps to real files; show and pull know it', async (t) => {
  const { url } = await start(t, { api: { contextLength: 16384 } })
  const list = await request(url, { path: '/v1/models' })
  assert.deepEqual(list.json.data.map((m) => m.id), [alias(TINY), alias(SMALL), alias(MID), 'auto'])
  const auto = list.json.data.at(-1)
  assert.equal(auto.object, 'model')
  assert.ok(Number.isInteger(auto.created))
  assert.equal(auto.owned_by, 'peer-llm')
  const one = await request(url, { path: '/v1/models/auto' })
  assert.equal(one.status, 200)
  assert.deepEqual(one.json, auto)

  // Zed's serde and Roo's zod check every entry, so no entry without a
  // file stands in /api/tags.
  const tags = await request(url, { path: '/api/tags' })
  assert.equal(tags.json.models.length, 3)
  assert.ok(tags.json.models.every((m) => m.name !== 'auto' && Number.isInteger(m.size) && m.size > 0 && /^[0-9a-f]{64}$/.test(m.digest)))

  // A client set to "auto" by hand still gets a show in the right types:
  // the longest context any model is served with.
  const show = await post(url, '/api/show', { model: 'auto' })
  assert.equal(show.status, 200)
  for (const k of ['parent_model', 'format', 'family', 'parameter_size', 'quantization_level']) assert.equal(typeof show.json.details[k], 'string', k)
  assert.equal(show.json.details.family, 'auto')
  assert.equal(show.json.model_info['general.architecture'], 'auto')
  assert.equal(show.json.model_info['auto.context_length'], 8192)
  assert.equal(show.json.parameters, 'num_ctx 8192')
  assert.deepEqual(show.json.capabilities, ['completion', 'tools'])
  const pull = await post(url, '/api/pull', { model: 'auto', stream: false })
  assert.deepEqual(pull.json, { status: 'success' })
})

test('no model at all: auto is not listed, and asking for it says there is none', async (t) => {
  const { url } = await start(t, { models: [] })
  const list = await request(url, { path: '/v1/models' })
  assert.deepEqual(list.json.data, [])
  assert.equal((await request(url, { path: '/v1/models/auto' })).status, 404)
  const openai = await post(url, '/v1/chat/completions', { model: 'auto', messages: HELLO })
  assert.equal(openai.status, 404)
  assert.match(openai.json.error.message, /^No model to run/)
  const ollama = await post(url, '/api/chat', { model: 'auto', messages: HELLO })
  assert.equal(ollama.status, 404)
  assert.match(ollama.json.error, /^No model to run/)
  assert.equal((await post(url, '/api/show', { model: 'auto' })).status, 404)
})

test('no model to run while one of the person\'s devices has one and lends nothing: it says which and why', async (t) => {
  const { url, mesh } = await start(t, { models: [] })
  const plan = mesh.plan.bind(mesh)
  mesh.plan = (request) => ({ ...plan(request), cause: 'not-lending', idle: [{ id: 'a'.repeat(64), name: 'Studio', why: 'off' }], ...(request.model !== 'auto' && { asked: request.model }) })
  const openai = await post(url, '/v1/chat/completions', { model: 'auto', messages: HELLO })
  assert.equal(openai.status, 404)
  assert.equal(openai.json.error.message, 'Studio has a model but lends nothing now (lending is off there)')
  const ollama = await post(url, '/api/chat', { model: 'qwen3:8b', messages: HELLO })
  assert.equal(ollama.status, 404)
  assert.equal(ollama.json.error, 'qwen3:8b is on Studio, which lends nothing now (lending is off there)')
})

test('when no model can run the request, the mesh says why', async (t) => {
  // Half a GiB holds none of them.
  const { url, engine } = await start(t, { memory: 512 * MiB })
  const res = await post(url, '/v1/chat/completions', { model: 'auto', messages: HELLO })
  assert.equal(res.status, 503)
  assert.match(res.json.error.message, /^The connected devices do not have the \d+\.\d GB this model needs$/)
  // Images and no model that reads them: the request's own doing, a 400.
  const roomy = await start(t)
  const picture = await post(roomy.url, '/api/chat', { model: 'auto', messages: [{ role: 'user', content: 'What is this?', images: [PNG_BASE64] }], stream: false })
  assert.equal(picture.status, 400)
  assert.equal(picture.json.error, 'None of the models on your devices reads images')
  assert.equal(engine.calls.length, 0)
  assert.equal(roomy.engine.calls.length, 0)
})

test('a model of its own called "auto" gets another name; "auto" stays the pick', async (t) => {
  const named = fakeModel({ name: 'Auto-1B', alias: 'auto' })
  const { url, engine } = await start(t, { models: [named, MID] })
  const tags = await request(url, { path: '/api/tags' })
  const names = tags.json.models.map((m) => m.name)
  assert.ok(names.includes('auto:' + named.id.slice(0, 8)), names.join(', '))
  assert.ok(!names.includes('auto'))
  const list = await request(url, { path: '/v1/models' })
  assert.equal(list.json.data.filter((m) => m.id === 'auto').length, 1)
  // By its own name it is that model; "auto" picks by the request.
  const own = await post(url, '/v1/chat/completions', { model: 'auto:' + named.id.slice(0, 8), messages: CODE })
  assert.equal(own.json.model, 'auto:' + named.id.slice(0, 8))
  assert.equal(engine.calls[0].modelId, named.id)
  const pick = await post(url, '/v1/chat/completions', { model: 'auto', messages: CODE })
  assert.equal(pick.json.model, alias(MID))
  assert.equal(engine.calls[1].modelId, MID.id)
})

test('a device that fails before it answers: auto moves the request to another model, and the answer names that one', async (t) => {
  const { url, fast, slow } = await failingPick(t)
  const res = await post(url, '/v1/chat/completions', { model: 'auto', messages: EVERYDAY })
  assert.equal(res.status, 200)
  assert.equal(res.json.model, alias(SMALL))
  assert.equal(res.json.choices[0].message.content, 'Hello, world')
  assert.equal(JSON.parse(res.headers['x-peer-llm-route']).executor, 'Slow')
  assert.equal(fast.engine.calls.length, 1)
  assert.equal(slow.engine.calls.length, 1)
})

test('streamed, the same move: every line names the model that ran, from the first', async (t) => {
  const { url, fast, slow } = await failingPick(t)
  const res = await post(url, '/api/chat', { model: 'auto', messages: EVERYDAY })
  assert.equal(res.status, 200)
  const lines = ndjson(res.text)
  assert.ok(lines.length > 1)
  for (const line of lines) assert.equal(line.model, alias(SMALL))
  assert.equal(lines.at(-1).done, true)
  assert.equal(fast.engine.calls.length, 1)
  assert.equal(slow.engine.calls.length, 1)
})
