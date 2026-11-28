// Models that read images: a device says which of its models do, with the
// size of the vision projector that loads with each, and a request with an
// image goes to one of them, counting that projector's memory.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { PNG_URL } from './helpers/pictures.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, collect, failure, tcpTransport } from './helpers/net.js'
import { projectorNeed } from '../lib/layers.js'
import { createServer } from '../lib/node/http.js'

let net
before(async () => { net = await testnet(27680) })
after(() => net.destroy())

const PICTURE = PNG_URL
const withImage = (text = 'What is in this picture?') => [{ role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: PICTURE } }] }]
const plainText = [{ role: 'user', content: 'hi' }]
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

test('a device tells its own devices which models read images, and requests with images go there', async (t) => {
  // The same weights, one with a vision projector of 600 MiB beside it.
  const eyes = { ...fakeModel({ name: 'Eyes-1B' }), vision: true, visionBytes: 600 * MiB }
  const words = fakeModel({ name: 'Words-1B' })
  const a = await createMesh(t, net.bootstrap, { name: 'A', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [eyes, words], memory: 8 * GiB }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: GiB }) })
  t.after(() => Promise.all([a, b].map((m) => m.engine.close?.())))
  await link([a, b])
  await waitFor(() => b.models().some((m) => m.id === eyes.id), { what: 'B to hear of A\'s models' })

  const seen = b.models().find((m) => m.id === eyes.id)
  assert.equal(seen.vision, true)
  assert.equal(seen.visionBytes, 600 * MiB)
  assert.equal(b.models().find((m) => m.id === words.id).vision, undefined)
  // Strangers hear it too: it is what the model can do, not what runs.
  assert.equal(a._advert('public').storage.models.find((m) => m.id === eyes.id).vision, true)

  // Its projector counts where it runs: planned from the advert, it needs
  // that much more than the same model without one.
  const needWith = b.plan({ model: eyes.id }).need.total
  const needWithout = b.plan({ model: words.id }).need.total
  assert.equal(needWith - needWithout, projectorNeed(600 * MiB))
  // And on the device that has it, as its engine plans it.
  assert.equal(a.plan({ model: eyes.id }).ok, true)

  // A request with an image, on Automatic: the model that reads images.
  const plan = b.plan({ model: 'auto', messages: withImage() })
  assert.equal(plan.ok, true, plan.reason)
  assert.equal(plan.model.id, eyes.id)
  assert.equal(plan.model.vision, true)
  const { final } = await collect(b.chat({ model: 'auto', messages: withImage() }))
  assert.equal(final.route.executor, a.id)
  assert.equal(a.engine.calls.at(-1).modelId, eyes.id)
  assert.equal(a.engine.calls.at(-1).body.messages[0].content[1].image_url.url, PICTURE)
})

test('the local API answers 400 for images a model does not read, on both APIs', async (t) => {
  const words = fakeModel({ name: 'Words-1B' })
  const mesh = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new FakeEngine({ models: [words], memory: 8 * GiB }) })
  const api = await createServer(mesh, { port: 0 })
  t.after(() => api.close())
  const post = async (path, body) => {
    const res = await fetch(api.url + path, { method: 'POST', body: JSON.stringify(body) })
    return { status: res.status, json: await res.json() }
  }
  const png = PICTURE.slice('data:image/png;base64,'.length)
  // Named, and auto with no model in reach that reads them: the same every
  // time, so not a 503 the OpenAI SDKs would retry.
  const named = await post('/v1/chat/completions', { model: 'words-1b:q4_0', messages: withImage() })
  assert.equal(named.status, 400)
  assert.deepEqual(named.json.error, { message: 'words-1b:q4_0 does not read images', type: 'invalid_request_error', param: null, code: null })
  const auto = await post('/v1/chat/completions', { model: 'auto', messages: withImage() })
  assert.equal(auto.status, 400)
  assert.equal(auto.json.error.message, 'None of the models on your devices reads images')
  for (const [path, body] of [['/api/chat', { model: 'words-1b', messages: [{ role: 'user', content: 'What is this?', images: [png] }] }], ['/api/generate', { model: 'words-1b', prompt: 'What is this?', images: [png] }]]) {
    const ollama = await post(path, body)
    assert.equal(ollama.status, 400, path)
    assert.deepEqual(ollama.json, { error: 'words-1b:q4_0 does not read images' })
  }
  assert.equal(mesh.engine.calls.length, 0)
})

test('a model named for an image must read images, and says so before anything loads', async (t) => {
  const eyes = { ...fakeModel({ name: 'Named-Eyes-1B' }), vision: true, visionBytes: 64 * MiB }
  const words = fakeModel({ name: 'Named-Words-1B' })
  const mesh = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new FakeEngine({ models: [eyes, words], memory: 8 * GiB }) })
  const refused = mesh.plan({ model: words.id, messages: withImage() })
  assert.equal(refused.ok, false)
  assert.equal(refused.cause, 'no-vision')
  assert.equal(refused.model.id, words.id)
  const { error } = await failure(mesh.chat({ model: words.id, messages: withImage() }))
  assert.equal(error.code, 'ERR_NO_ROUTE')
  assert.match(error.message, /does not read images/)
  assert.equal(mesh.engine.calls.length, 0)
  // Text to it is fine, and an image to the one that reads them.
  assert.equal(mesh.plan({ model: words.id, messages: plainText }).ok, true)
  assert.equal(mesh.plan({ model: words.id, messages: plainText }).model.vision, undefined)
  const { final } = await collect(mesh.chat({ model: eyes.id, messages: withImage() }))
  assert.equal(final.route.executor, mesh.id)
})
