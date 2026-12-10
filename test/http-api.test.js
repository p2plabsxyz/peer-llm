// The local API's discovery routes, in the shapes each client parses:
// Copilot, the Ollama VS Code extension, Continue, Cline, Roo, Zed, Open
// WebUI, LangChain and the OpenAI SDKs.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, OLLAMA_VERSION } from '../lib/node/http.js'
import { FakeMesh, QWEN, LLAMA, LLAMA_ALIAS, request, ndjson } from './helpers/fake-mesh.js'

async function start (t, opts = {}, mesh = new FakeMesh()) {
  const api = await createServer(mesh, { port: 0, ...opts })
  t.after(() => api.close())
  return { api, mesh, url: api.url }
}

const post = (url, path, body, headers) => request(url, { method: 'POST', path, body, headers })

// Zed's serde types: one wrong type drops the whole list.
function zedTag (m) {
  assert.equal(typeof m.name, 'string')
  assert.equal(typeof m.modified_at, 'string')
  assert.ok(Number.isInteger(m.size) && m.size >= 0, 'size is a u64')
  assert.equal(typeof m.digest, 'string')
  for (const k of ['format', 'family', 'parameter_size', 'quantization_level']) assert.equal(typeof m.details[k], 'string', k)
  assert.ok(m.details.families === undefined || Array.isArray(m.details.families))
}

// Roo's zod schema for /api/tags entries.
function rooTag (m) {
  assert.equal(typeof m.name, 'string')
  assert.equal(typeof m.model, 'string')
  assert.equal(typeof m.details.family, 'string')
  assert.equal(typeof m.details.parameter_size, 'string')
}

test('listens on loopback and reports its url', async (t) => {
  const { api } = await start(t)
  assert.ok(api.port > 0)
  assert.equal(api.url, `http://127.0.0.1:${api.port}`)
})

test('GET and HEAD / answer like Ollama', async (t) => {
  const { url } = await start(t)
  const get = await request(url, { path: '/' })
  assert.equal(get.status, 200)
  assert.equal(get.text, 'Ollama is running')
  assert.match(get.headers['content-type'], /^text\/plain/)
  // The Ollama Go client's heartbeat.
  const head = await request(url, { method: 'HEAD', path: '/' })
  assert.equal(head.status, 200)
  assert.equal(head.text, '')
  assert.equal(head.headers['content-length'], String('Ollama is running'.length))
})

test('/api/version passes Copilot and Open WebUI checks', async (t) => {
  const { url } = await start(t)
  const res = await request(url, { path: '/api/version' })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { version: OLLAMA_VERSION })
  assert.equal(OLLAMA_VERSION, '0.18.3')
  // Copilot: parseInt per dot segment, at least 0.6.4.
  const [a, b, c] = res.json.version.split('.').map((n) => parseInt(n, 10))
  assert.ok(a > 0 || (a === 0 && (b > 6 || (b === 6 && c >= 4))))
  // Open WebUI: tuple(map(int, re.sub(r'^v|-.*', '', v).split('.'))).
  assert.ok(res.json.version.replace(/^v|-.*/g, '').split('.').every((n) => /^\d+$/.test(n)))
  const head = await request(url, { method: 'HEAD', path: '/api/version' })
  assert.equal(head.status, 200)
  assert.equal(head.text, '')
})

test('/api/tags lists every reachable model in the shape strict clients need', async (t) => {
  const before = Date.now()
  const { url } = await start(t)
  const res = await request(url, { path: '/api/tags' })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^application\/json/)
  const { models } = res.json
  assert.equal(models.length, 2)
  for (const m of models) {
    zedTag(m)
    rooTag(m)
    // Copilot, Open WebUI and LangChain route by model, Zed and Cline by name.
    assert.equal(m.model, m.name)
    assert.ok(m.name.length > 0)
    // The ollama CLI prints the digest's first 12 characters.
    assert.match(m.digest, /^[0-9a-f]{64}$/)
    // A remote_host makes the Ollama extension treat the model as remote.
    assert.equal(m.remote_host, undefined)
    assert.ok(Array.isArray(m.capabilities))
    assert.ok(Number.isInteger(m.details.context_length))
    assert.ok(!Number.isNaN(Date.parse(m.modified_at)))
  }
  const [qwen, llama] = models
  assert.equal(qwen.name, 'qwen3.5:0.8b')
  assert.equal(qwen.size, QWEN.bytes)
  assert.equal(qwen.digest, QWEN.id)
  // Mesh.models() gives no time for a model, so each shows when the API
  // started.
  const started = Date.parse(qwen.modified_at)
  assert.ok(started >= before && started <= Date.now())
  assert.equal(llama.modified_at, qwen.modified_at)
  assert.deepEqual(qwen.details, {
    parent_model: '',
    format: 'gguf',
    family: 'qwen35',
    families: ['qwen35'],
    parameter_size: '0.8B',
    quantization_level: 'Q4_0',
    context_length: 8192
  })
  assert.deepEqual(qwen.capabilities, ['completion', 'tools', 'thinking'])
  // A peer's model has no alias: it gets the one the mesh would give it.
  assert.equal(llama.name, LLAMA_ALIAS)
  assert.equal(llama.details.parameter_size, '3B')
  assert.equal(llama.details.quantization_level, 'Q4_K_M')
  assert.deepEqual(llama.capabilities, ['completion', 'tools'])

  // A model that reads images says so, as Ollama does for apps that offer
  // attachments.
  const eyes = await start(t, {}, new FakeMesh({ models: [{ ...LLAMA, vision: true, visionBytes: 600 }] }))
  const seeing = (await request(eyes.url, { path: '/api/tags' })).json.models[0]
  assert.deepEqual(seeing.capabilities, ['completion', 'tools', 'vision'])
  const shown = await request(eyes.url, { method: 'POST', path: '/api/show', body: { model: seeing.name } })
  assert.ok(shown.json.capabilities.includes('vision'))

  const head = await request(url, { method: 'HEAD', path: '/api/tags' })
  assert.equal(head.status, 200)
  assert.equal(head.text, '')
})

test('/api/tags is an empty list, never null, with no models', async (t) => {
  const { url } = await start(t, {}, new FakeMesh({ models: [] }))
  const res = await request(url, { path: '/api/tags' })
  assert.deepEqual(res.json, { models: [] })
  assert.deepEqual((await request(url, { path: '/v1/models' })).json, { object: 'list', data: [] })
  assert.deepEqual((await request(url, { path: '/api/ps' })).json, { models: [] })
})

test('names stay unique when two devices have different files with one name', async (t) => {
  const local = { ...QWEN, alias: 'qwen3.5-0.8b:q4_0' }
  const twin = { ...QWEN, id: 'f'.repeat(64), alias: undefined, local: false, peers: [{ id: 'e'.repeat(64), name: 'Laptop', scope: 'private' }] }
  const other = { ...LLAMA, id: '0'.repeat(64) }
  const mesh = new FakeMesh({ models: [twin, local, LLAMA, other] })
  const { url } = await start(t, {}, mesh)
  const { models } = (await request(url, { path: '/api/tags' })).json
  const names = models.map((m) => m.name)
  assert.equal(new Set(names).size, names.length)
  // This device's model keeps its name; of two peers' models the lower id does.
  assert.equal(models.find((m) => m.digest === local.id).name, 'qwen3.5-0.8b:q4_0')
  assert.equal(models.find((m) => m.digest === twin.id).name, 'qwen3.5-0.8b:q4_0-ffffffff')
  assert.equal(models.find((m) => m.digest === other.id).name, LLAMA_ALIAS)
  assert.equal(models.find((m) => m.digest === LLAMA.id).name, LLAMA_ALIAS + '-' + LLAMA.id.slice(0, 8))
  // And each name finds its own model again.
  for (const m of models) assert.equal((await post(url, '/api/show', { model: m.name })).status, 200, m.name)
})

test('a peer cannot name its model so that two names come out the same', async (t) => {
  // Peers name their own models. One named like the name another model
  // would get once made unique, and one that differs only in case.
  const first = { ...QWEN, alias: 'x:y', id: '0'.repeat(64) }
  const squatter = { ...LLAMA, name: 'x:y-bbbbbbbb', quant: null, id: 'a'.repeat(64) }
  const twin = { ...LLAMA, name: 'x:y', quant: null, id: 'b'.repeat(64) }
  const shouting = { ...QWEN, alias: 'X:Y', id: 'c'.repeat(64), local: false }
  const { url } = await start(t, {}, new FakeMesh({ models: [twin, squatter, shouting, first] }))
  const { models } = (await request(url, { path: '/api/tags' })).json
  const names = models.map((m) => m.name.toLowerCase())
  assert.equal(new Set(names).size, 4, names.join(' '))
  assert.equal(models.find((m) => m.digest === first.id).name, 'x:y')
  assert.equal(models.find((m) => m.digest === squatter.id).name, 'x:y-bbbbbbbb')
  assert.equal(models.find((m) => m.digest === twin.id).name, 'x:y-bbbbbbbb-2')
  for (const m of models) {
    const show = await post(url, '/api/show', { model: m.name })
    assert.equal(show.status, 200, m.name)
    assert.equal((await request(url, { path: '/v1/models/' + encodeURIComponent(m.name) })).json.id, m.name)
  }
})

test('a model id that is not a sha256 still gets a 64-character digest', async (t) => {
  const odd = { ...LLAMA, id: 'not-a-hash' }
  const { url } = await start(t, {}, new FakeMesh({ models: [odd] }))
  const [m] = (await request(url, { path: '/api/tags' })).json.models
  assert.match(m.digest, /^[0-9a-f]{64}$/)
})

test('/api/show gives what Copilot, Zed, Continue, Roo and the Ollama extension read', async (t) => {
  const { url } = await start(t)
  for (const body of [{ model: 'qwen3.5:0.8b' }, { name: 'qwen3.5:0.8b' }, { model: '', name: 'qwen3.5:0.8b' }]) {
    const res = await post(url, '/api/show', body)
    assert.equal(res.status, 200, JSON.stringify(body))
    const show = res.json
    // Copilot: capabilities must be an array; context from <arch>.context_length.
    assert.ok(Array.isArray(show.capabilities))
    assert.ok(show.capabilities.includes('tools'))
    assert.ok(show.capabilities.includes('completion'))
    const arch = show.model_info['general.architecture']
    assert.equal(arch, 'qwen35')
    assert.equal(show.model_info[`${arch}.context_length`], 8192)
    assert.ok(Number.isInteger(show.model_info[`${arch}.context_length`]))
    assert.equal(Object.keys(show.model_info)[0], `${arch}.context_length`)
    // Copilot would show general.basename as the model's name.
    assert.equal(show.model_info['general.basename'], undefined)
    assert.equal(show.remote_model, undefined)
    assert.equal(show.remote_host, undefined)
    // Zed and the Ollama extension: num_ctx in parameters wins.
    assert.equal(typeof show.parameters, 'string')
    assert.equal(typeof show.modelfile, 'string')
    assert.equal(typeof show.template, 'string')
    // Continue's parser.
    const params = {}
    for (const line of show.parameters.split('\n')) {
      const parts = line.match(/^(\S+)\s+((?:".*")|\S+)$/)
      if (parts) params[parts[1]] = parts[2]
    }
    assert.equal(Number.parseInt(params.num_ctx), 8192)
    assert.ok(!show.template.includes('.Suffix'), 'no FIM until /infill works')
    assert.ok(!show.capabilities.includes('insert'))
    // Roo's zod schema.
    for (const k of ['parent_model', 'format', 'family', 'parameter_size', 'quantization_level']) assert.equal(typeof show.details[k], 'string', k)
    assert.equal(typeof show.model_info, 'object')
    // The Ollama extension's thinking policy.
    assert.ok(show.capabilities.includes('thinking'))
    assert.deepEqual(show.thinking, { values: [false, true], default: true })
    assert.ok(Date.parse(show.modified_at) <= Date.now())
    // No count from the mesh: the size comes from the name, and no
    // parameter_count is made up.
    assert.equal(show.details.parameter_size, '0.8B')
    assert.equal(show.model_info['general.parameter_count'], undefined)
  }

  const llama = (await post(url, '/api/show', { model: LLAMA_ALIAS })).json
  assert.equal(llama.model_info['llama.context_length'], 8192)
  assert.deepEqual(llama.capabilities, ['completion', 'tools'])
  assert.equal(llama.thinking, undefined)
})

// Mesh.models() passes neither on today (lib/mesh.js modelInfo); these
// show what the API does once it does.
test('a model\'s own time and parameter count show when the mesh passes them', async (t) => {
  const counted = { ...QWEN, parameters: 752393024 }
  const { url } = await start(t, {}, new FakeMesh({ models: [counted, LLAMA], extra: ['addedAt', 'parameters'] }))
  const show = (await post(url, '/api/show', { model: 'qwen3.5:0.8b' })).json
  assert.equal(show.model_info['general.parameter_count'], 752393024)
  assert.equal(show.details.parameter_size, '752.39M')
  assert.equal(show.modified_at, '2026-11-02T09:00:00.000Z')
  const [qwen, llama] = (await request(url, { path: '/api/tags' })).json.models
  assert.equal(qwen.modified_at, '2026-11-02T09:00:00.000Z')
  assert.equal(qwen.details.parameter_size, '752.39M')
  // A peer's model has no time here: it shows when the API started.
  assert.notEqual(llama.modified_at, qwen.modified_at)
  assert.ok(Date.parse(llama.modified_at) <= Date.now())
  const models = (await request(url, { path: '/v1/models' })).json.data
  assert.equal(models[0].created, Math.floor(QWEN.addedAt / 1000))
})

test('/api/show reports the served context, never more than the model has', async (t) => {
  const small = { ...LLAMA, ctx: 4096 }
  const { url } = await start(t, { contextLength: 32768 }, new FakeMesh({ models: [QWEN, small] }))
  const qwen = (await post(url, '/api/show', { model: 'qwen3.5:0.8b' })).json
  assert.equal(qwen.parameters, 'num_ctx 32768')
  assert.equal(qwen.model_info['qwen35.context_length'], 32768)
  const llama = (await post(url, '/api/show', { model: LLAMA_ALIAS })).json
  assert.equal(llama.parameters, 'num_ctx 4096')
  assert.equal(llama.model_info['llama.context_length'], 4096)
  const tags = (await request(url, { path: '/api/tags' })).json.models
  assert.deepEqual(tags.map((m) => m.details.context_length), [32768, 4096])
})

test('/api/show refuses unknown and missing models', async (t) => {
  const { url } = await start(t)
  const missing = await post(url, '/api/show', { model: 'nope:1b' })
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.json, { error: "model 'nope:1b' not found" })
  const none = await post(url, '/api/show', {})
  assert.equal(none.status, 400)
  assert.deepEqual(none.json, { error: 'model is required' })
})

test('Copilot\'s Ollama provider lists the models with tools and the served context', async (t) => {
  const { url } = await start(t, { contextLength: 32768 })
  // ollamaProvider.ts: version, tags, then /api/show { model } per model.
  assert.equal((await request(url, { path: '/api/version' })).status, 200)
  const { models } = (await request(url, { path: '/api/tags' })).json
  const listed = []
  for (const model of models) {
    const info = (await post(url, '/api/show', { model: model.model })).json
    const contextWindow = info?.model_info?.[`${info.model_info['general.architecture']}.context_length`] ?? 32768
    listed.push({
      id: model.model,
      name: info?.model_info?.['general.basename'] ?? info.remote_model ?? model.model,
      maxInputTokens: contextWindow - (contextWindow < 4096 ? Math.floor(contextWindow / 2) : 4096),
      toolCalling: info.capabilities.includes('tools'),
      vision: info.capabilities.includes('vision')
    })
  }
  assert.deepEqual(listed, [
    { id: 'qwen3.5:0.8b', name: 'qwen3.5:0.8b', maxInputTokens: 28672, toolCalling: true, vision: false },
    { id: LLAMA_ALIAS, name: LLAMA_ALIAS, maxInputTokens: 28672, toolCalling: true, vision: false }
  ])
})

test('model names resolve the ways clients send them', async (t) => {
  const { url } = await start(t)
  const cases = {
    'qwen3.5:0.8b': QWEN.id,
    'QWEN3.5:0.8B': QWEN.id,
    'qwen3.5': QWEN.id,
    'llama-3.2-3b-instruct': LLAMA.id,
    [LLAMA_ALIAS]: LLAMA.id,
    [LLAMA_ALIAS.toUpperCase()]: LLAMA.id,
    'Llama 3.2 3B Instruct': LLAMA.id,
    [QWEN.id]: QWEN.id,
    [LLAMA.id.slice(0, 12)]: LLAMA.id
  }
  for (const [name, id] of Object.entries(cases)) {
    const res = await post(url, '/api/show', { model: name })
    assert.equal(res.status, 200, name)
    assert.equal(res.json.details.family, id === QWEN.id ? 'qwen35' : 'llama', name)
  }
})

test('a model alias without a tag also answers to :latest', async (t) => {
  const plainName = { ...QWEN, alias: 'tiny' }
  const { url } = await start(t, {}, new FakeMesh({ models: [plainName] }))
  assert.equal((await request(url, { path: '/api/tags' })).json.models[0].name, 'tiny')
  assert.equal((await post(url, '/api/show', { model: 'tiny:latest' })).status, 200)
})

test('/api/ps lists models in use with their context, and keep_alive 0 drops them', async (t) => {
  const { url } = await start(t)
  assert.deepEqual((await request(url, { path: '/api/ps' })).json, { models: [] })
  const chat = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: 'hi' }], stream: false })
  assert.equal(chat.status, 200)
  const { models } = (await request(url, { path: '/api/ps' })).json
  assert.equal(models.length, 1)
  const [ps] = models
  assert.equal(ps.name, 'qwen3.5:0.8b')
  assert.equal(ps.model, 'qwen3.5:0.8b')
  assert.equal(ps.context_length, 8192)
  assert.equal(ps.size, QWEN.bytes)
  assert.equal(ps.size_vram, QWEN.bytes)
  assert.equal(ps.digest, QWEN.id)
  assert.equal(typeof ps.details.family, 'string')
  // Open WebUI parses it with datetime.fromisoformat.
  assert.match(ps.expires_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  const expires = Date.parse(ps.expires_at)
  assert.ok(expires > Date.now() + 4 * 60_000 && expires <= Date.now() + 5 * 60_000 + 1000)
  // The Ollama extension finds it by name, any case, without ":latest".
  assert.ok(models.some((m) => m.name.toLowerCase().replace(/:latest$/, '') === 'qwen3.5:0.8b'))

  const unload = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: [], keep_alive: 0 })
  assert.equal(unload.json.done_reason, 'unload')
  assert.deepEqual((await request(url, { path: '/api/ps' })).json, { models: [] })
})

test('/api/ps follows keep_alive as seconds or a Go duration', async (t) => {
  const { url } = await start(t)
  const say = (keepAlive) => post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: 'hi' }], stream: false, keep_alive: keepAlive })
  const expiry = async () => Date.parse((await request(url, { path: '/api/ps' })).json.models[0].expires_at) - Date.now()

  await say('1h30m')
  const long = await expiry()
  assert.ok(long > 89 * 60_000 && long <= 90 * 60_000)
  await say(120)
  const twoMinutes = await expiry()
  assert.ok(twoMinutes > 110_000 && twoMinutes <= 120_000)
  await say('30')
  const thirty = await expiry()
  assert.ok(thirty > 20_000 && thirty <= 30_000)
  await say(-1)
  assert.ok(await expiry() > 50 * 365 * 24 * 3600_000)
  // Longer than a date can hold is forever too, and /api/ps keeps working.
  for (const keepAlive of [1e300, '99999999999h', 9e15]) {
    await say(keepAlive)
    const ps = await request(url, { path: '/api/ps' })
    assert.equal(ps.status, 200, String(keepAlive))
    assert.match(ps.json.models[0].expires_at, /^\d{4}-\d\d-\d\dT/)
    assert.ok(await expiry() > 50 * 365 * 24 * 3600_000)
  }
  await say('0s')
  assert.deepEqual((await request(url, { path: '/api/ps' })).json, { models: [] })
})

test('a model time that is no date does not break the model lists', async (t) => {
  const odd = { ...QWEN, addedAt: 9e15 }
  const { url } = await start(t, {}, new FakeMesh({ models: [odd], extra: ['addedAt'] }))
  const tags = await request(url, { path: '/api/tags' })
  assert.equal(tags.status, 200)
  assert.ok(Date.parse(tags.json.models[0].modified_at) <= Date.now())
  assert.equal((await post(url, '/api/show', { model: 'qwen3.5:0.8b' })).status, 200)
  assert.equal((await request(url, { path: '/v1/models' })).status, 200)
})

test('/api/pull succeeds for a model the mesh has and 404s otherwise', async (t) => {
  const { url } = await start(t)
  const streamed = await post(url, '/api/pull', { model: 'qwen3.5:0.8b' })
  assert.equal(streamed.status, 200)
  assert.equal(streamed.headers['content-type'], 'application/x-ndjson')
  // ollama-js ends a pull stream on status "success".
  assert.deepEqual(ndjson(streamed.text), [{ status: 'success' }])
  const once = await post(url, '/api/pull', { name: LLAMA_ALIAS, stream: false })
  assert.deepEqual(once.json, { status: 'success' })
  const missing = await post(url, '/api/pull', { model: 'mistral:7b' })
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.json, { error: "model 'mistral:7b' not found" })
})

test('the Ollama extension\'s recommendations are an empty list', async (t) => {
  const { url } = await start(t)
  const res = await request(url, { path: '/api/experimental/model-recommendations' })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { recommendations: [] })
})

test('embeddings answer 501 in each family\'s error shape', async (t) => {
  const { url, mesh } = await start(t)
  for (const path of ['/api/embed', '/api/embeddings']) {
    const res = await post(url, path, { model: 'qwen3.5:0.8b', input: 'hi' })
    assert.equal(res.status, 501)
    assert.deepEqual(res.json, { error: 'Embeddings are not supported yet' })
  }
  const res = await post(url, '/v1/embeddings', { model: 'qwen3.5:0.8b', input: 'hi' })
  assert.equal(res.status, 501)
  assert.deepEqual(res.json, { error: { message: 'Embeddings are not supported yet', type: 'not_supported_error', param: null, code: null } })
  assert.equal(mesh.calls.length, 0)
})

test('/v1/models and /v1/models/{id} in the OpenAI shape', async (t) => {
  const { url } = await start(t)
  const list = await request(url, { path: '/v1/models' })
  assert.equal(list.status, 200)
  assert.equal(list.json.object, 'list')
  // Continue, Cline and Roo read data[].id. "auto" comes last: the mesh
  // picks a model per request (test/http-auto.test.js).
  assert.deepEqual(list.json.data.map((m) => m.id), ['qwen3.5:0.8b', LLAMA_ALIAS, 'auto'])
  for (const m of list.json.data) {
    assert.equal(m.object, 'model')
    assert.ok(Number.isInteger(m.created))
    assert.equal(typeof m.owned_by, 'string')
  }
  assert.ok(list.json.data[0].created <= Date.now() / 1000)
  for (const path of ['/v1/models/qwen3.5:0.8b', '/v1/models/qwen3.5%3A0.8b', '//v1/models/qwen3.5:0.8b/']) {
    const one = await request(url, { path })
    assert.equal(one.status, 200, path)
    assert.deepEqual(one.json, list.json.data[0])
  }
  const missing = await request(url, { path: '/v1/models/gpt-4o' })
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.json, { error: { message: "model 'gpt-4o' not found", type: 'not_found_error', param: null, code: null } })
  const bad = await request(url, { path: '/v1/models/%E0%A4%A' })
  assert.equal(bad.status, 404)
  assert.equal(bad.json.error.type, 'not_found_error')
})

test('/health', async (t) => {
  const { url } = await start(t)
  const res = await request(url, { path: '/health' })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { status: 'ok' })
})

test('unknown paths and methods get 404 and 405 in each family\'s shape', async (t) => {
  const { url, mesh } = await start(t)
  const ollama = await request(url, { path: '/api/delete', method: 'DELETE' })
  assert.equal(ollama.status, 404)
  assert.deepEqual(ollama.json, { error: '404 page not found' })
  const openai = await request(url, { path: '/v1/responses', method: 'POST', body: {} })
  assert.equal(openai.status, 404)
  assert.deepEqual(openai.json, { error: { message: 'Unknown request URL: POST /v1/responses', type: 'not_found_error', param: null, code: null } })

  // GET routes do nothing else: a GET to an inference route never runs it.
  const get = await request(url, { path: '/api/chat' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')
  assert.deepEqual(get.json, { error: 'Method not allowed' })
  const getOpenAI = await request(url, { path: '/v1/chat/completions' })
  assert.equal(getOpenAI.status, 405)
  assert.deepEqual(getOpenAI.json, { error: { message: 'Method not allowed', type: 'invalid_request_error', param: null, code: null } })
  assert.equal((await request(url, { path: '/api/pull' })).status, 405)
  const postTags = await post(url, '/api/tags', {})
  assert.equal(postTags.status, 405)
  assert.equal(postTags.headers.allow, 'GET, HEAD')
  assert.equal(mesh.calls.length, 0)
})

test('paths built from base URLs with slashes still route', async (t) => {
  const { url } = await start(t)
  for (const path of ['//api/tags', '/api/tags/', '/api//tags', '/api/tags?verbose=1', '//v1//models/', '/api/tags#x']) {
    const res = await request(url, { path })
    assert.equal(res.status, 200, path)
  }
})
