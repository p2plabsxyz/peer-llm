// Models that read images: a device says which of its models do, with the
// size of the vision projector that loads with each, and a request with an
// image goes to one of them, counting that projector's memory.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, collect, failure, tcpTransport } from './helpers/net.js'
import { projectorNeed } from '../lib/layers.js'

let net
before(async () => { net = await testnet(27680) })
after(() => net.destroy())

const PICTURE = 'data:image/png;base64,iVBORw0KGgo='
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
