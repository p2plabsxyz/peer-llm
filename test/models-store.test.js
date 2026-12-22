import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ModelStore, STARTERS, activeBytes, expertBytes, listUnfinished, discardUnfinished } from '../lib/node/models/store.js'
import { HFClient } from '../lib/node/models/hf.js'
import { followStore } from '../lib/node/index.js'
import { EventEmitter } from 'node:events'
import { parseGGUF, modelPlan } from '../lib/gguf.js'
import { startFakeHF, buildModel, buildSplitModel, buildGGUF, modelTensors, sha256 } from './helpers/fake-hf.js'

// About 2 MB, so a download takes many chunks.
const q4 = buildModel({ name: 'Tiny', blocks: 4, ff: 2048, fileType: 2, seed: 11 })
const q8 = buildModel({ name: 'Tiny', blocks: 4, ff: 1024, fileType: 7, seed: 12 })
// Same file name as q4 in another repo, different bytes.
const copy = buildModel({ name: 'Tiny', blocks: 2, fileType: 2, seed: 13 })
const shards = buildSplitModel({ name: 'Tiny', blocks: 4, ff: 512, fileType: 15, seed: 14 }, 2)
const projector = buildGGUF({ metadata: { 'general.architecture': 'clip' }, tensors: modelTensors({ blocks: 1 }), seed: 15 })
const small = buildModel({ name: 'Small', blocks: 1, fileType: 2, seed: 16 })
// Like unsloth's large models: a folder per quantization, and a first file
// that holds the metadata alone.
const ud = buildSplitModel({ name: 'Tiny', blocks: 4, ff: 4096, fileType: 15, seed: 17 }, 3, { firstEmpty: true })
const UD = ud.map((_, i) => `UD-Q4_K_XL/Tiny-UD-Q4_K_XL-0000${i + 1}-of-00003.gguf`)
const UD_BYTES = ud.reduce((n, d) => n + d.byteLength, 0)
// A mixture-of-experts model: 8 experts, 2 of them per token, a dense first
// block and a shared expert.
const moe = buildModel({ arch: 'qwen3moe', name: 'Moe', blocks: 3, experts: 8, expertsUsed: 2, dense: 1, shared: true, fileType: 2, seed: 18 })
// A model with two vision projectors to choose from.
const vision = buildModel({ name: 'Vision', blocks: 1, fileType: 2, seed: 19 })
const projF16 = buildGGUF({ metadata: { 'general.architecture': 'clip' }, tensors: modelTensors({ blocks: 1 }), seed: 20 })
const projBF16 = buildGGUF({ metadata: { 'general.architecture': 'clip' }, tensors: modelTensors({ blocks: 1 }), seed: 21 })
// The UD model with other weights behind the same metadata-only first file,
// as a re-upload that fixed a shard would be.
const udFixed = buildSplitModel({ name: 'Tiny', blocks: 4, ff: 4096, fileType: 15, seed: 99 }, 3, { firstEmpty: true })
// File names that count two files, headers that count three.
const three = buildSplitModel({ name: 'Mis', blocks: 2, fileType: 15, seed: 22 }, 3)
const LONG = `Long-Q4_${'ABC_'.repeat(30)}K.gguf`

const REPO = 'test-org/Tiny-GGUF'
const DAY = 24 * 60 * 60 * 1000

function repos () {
  return {
    [REPO]: {
      files: [
        { path: 'Tiny-Q4_0.gguf', data: q4 },
        { path: 'Tiny-Q8_0.gguf', data: q8 },
        { path: 'Q4_K_M/Tiny-Q4_K_M-00001-of-00002.gguf', data: shards[0] },
        { path: 'Q4_K_M/Tiny-Q4_K_M-00002-of-00002.gguf', data: shards[1] },
        ...UD.map((p, i) => ({ path: p, data: ud[i] })),
        { path: 'mmproj-Tiny-F16.gguf', data: projector }
      ]
    },
    'test-org/Moe-GGUF': { files: [{ path: 'Moe-Q4_0.gguf', data: moe }] },
    'test-org/Copy-GGUF': { files: [{ path: 'Tiny-Q4_0.gguf', data: copy }] },
    'test-org/Mirror-GGUF': { files: [{ path: 'Mirror-Q4_0.gguf', data: q4 }] },
    'test-org/Two-GGUF': { files: [{ path: 'Two-Q4_0.gguf', data: copy }, { path: 'Two-Q8_0.gguf', data: small }] },
    // Kept outside LFS, so the listing has no checksum.
    'test-org/Small-GGUF': { files: [{ path: 'Small-Q4_0.gguf', data: small, lfs: false }] },
    'test-org/Broken-GGUF': { files: [{ path: 'Broken-Q4_0.gguf', data: Buffer.alloc(4096, 7) }] },
    'test-org/Vision-GGUF': { files: [{ path: 'Vision-Q4_0.gguf', data: vision }, { path: 'mmproj-Vision-F16.gguf', data: projF16 }, { path: 'mmproj-Vision-BF16.gguf', data: projBF16 }] },
    'test-org/Fixed-GGUF': { files: UD.map((p, i) => ({ path: p, data: udFixed[i] })) },
    'test-org/Mis-GGUF': { files: [{ path: 'Mis-Q4_K_M-00001-of-00002.gguf', data: three[0] }, { path: 'Mis-Q4_K_M-00002-of-00002.gguf', data: three[1] }] },
    'test-org/Long-GGUF': { files: [{ path: LONG, data: small }] }
  }
}

async function tmpdir (t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function setup (t, { store: storeOptions = {}, client = {}, more = {} } = {}) {
  const fake = await startFakeHF({ repos: { ...repos(), ...more } })
  const dir = await tmpdir(t, 'peer-llm-models-')
  const hf = new HFClient({ endpoint: fake.endpoint, idleTimeout: 2000, ...client })
  const store = new ModelStore({ dir, hf, retryDelay: 10, ...storeOptions })
  t.after(async () => {
    await store.close()
    await fake.close()
  })
  await store.ready()
  return { fake, dir, hf, store }
}

// CDN requests for one file of the main repo.
function gets (fake, file, repo = REPO) {
  return fake.requests({ server: 'cdn', path: `/cdn/${encodeURIComponent(`${repo}/${file}`)}` })
}

function base (file) {
  return file.slice(file.lastIndexOf('/') + 1)
}

// A plan from the store as gguf.modelPlan gives it, less the vocabulary
// hash only the store adds, which must be there.
function withoutHash (plan) {
  const { vocab: { hash, ...vocab }, ...rest } = plan
  assert.match(hash, /^[0-9a-f]{64}$/)
  return { ...rest, vocab }
}

async function exists (file) {
  return fs.stat(file).then(() => true, () => false)
}

async function settled (store) {
  while (store.jobs.size) await new Promise((resolve) => setTimeout(resolve, 5))
}

test('add downloads, verifies and indexes a model', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.options.delay = 15
  const events = []
  const progress = []
  const added = []
  store.on('progress', (e) => events.push({ ...e, at: Date.now() }))
  store.on('added', (e) => added.push(e))

  const started = Date.now()
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => progress.push(e) })
  const elapsed = Date.now() - started

  const id = sha256(q4)
  const plan = modelPlan([parseGGUF(q4, { fileSize: q4.byteLength })])
  assert.equal(typeof entry.addedAt, 'number')
  assert.deepEqual(entry, {
    id,
    name: 'Tiny-Q4_0',
    alias: 'tiny:q4_0',
    repo: REPO,
    revision: 'main',
    files: [{ path: 'Tiny-Q4_0.gguf', bytes: q4.byteLength, sha256: id }],
    extras: [],
    bytes: q4.byteLength,
    // A dense model: every block and the output layer, not the embeddings.
    active: plan.layerBytes.reduce((a, b) => a + b, 0) + plan.outputBytes,
    quant: 'Q4_0',
    arch: 'llama',
    layers: 4,
    ctx: 4096,
    kv: plan.kvBytesPerToken.reduce((a, b) => a + b, 0),
    parameters: plan.parameters,
    addedAt: entry.addedAt
  })
  assert.equal(store.path(id), path.join(dir, id, 'Tiny-Q4_0.gguf'))
  assert.ok((await fs.readFile(store.path(id))).equals(q4))
  assert.equal(await exists(store.path(id) + '.part'), false)
  assert.deepEqual(withoutHash(store.plan(id)), plan)
  assert.deepEqual(store.get(id), entry)
  assert.deepEqual(store.get('tiny:q4_0'), entry)
  assert.deepEqual(store.list(), [entry])

  assert.deepEqual(added, [entry])
  assert.ok(progress.length >= 2)
  assert.deepEqual(progress.at(-1), { repo: REPO, quant: 'Q4_0', received: q4.byteLength, total: q4.byteLength, file: 'Tiny-Q4_0.gguf' })
  // At most 4 a second, and a last one when it is done.
  assert.ok(events.length <= Math.ceil(elapsed / 250) + 2, `${events.length} events in ${elapsed} ms`)
  for (let i = 1; i < events.length - 1; i++) assert.ok(events[i].at - events[i - 1].at >= 249, 'throttled')

  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(index, { version: 1, models: [entry] })

  // Another store on the same folder finds it, plan included.
  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list(), [entry])
  assert.deepEqual(again.plan(id), store.plan(id))

  // Adding it again fetches nothing but the listing.
  const before = fake.log.length
  assert.deepEqual(await store.add({ repo: REPO, quant: 'q4_0', vision: false }), entry)
  assert.ok(fake.log.slice(before).every((r) => r.server === 'hub'))
})

test('a cut connection resumes with a Range request', async (t) => {
  const { fake, store } = await setup(t)
  fake.cutOnce(REPO, 'Tiny-Q4_0.gguf', 700_000)
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  assert.ok((await fs.readFile(store.path(entry.id))).equals(q4))
  const requests = gets(fake, 'Tiny-Q4_0.gguf')
  assert.equal(requests.length, 2)
  assert.equal(requests[0].range, null)
  const from = Number(/^bytes=(\d+)-$/.exec(requests[1].range)?.[1])
  assert.ok(from > 0 && from <= 700_000, requests[1].range)
})

test('a part left by an earlier run is hashed again and resumed', async (t) => {
  const { fake, dir, store } = await setup(t)
  const id = sha256(q4)
  await fs.mkdir(path.join(dir, id))
  await fs.writeFile(path.join(dir, id, 'Tiny-Q4_0.gguf.part'), q4.subarray(0, 500_000))
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  assert.equal(entry.id, id)
  assert.deepEqual(gets(fake, 'Tiny-Q4_0.gguf').map((r) => r.range), ['bytes=500000-'])
  assert.ok((await fs.readFile(store.path(id))).equals(q4))
})

test('a part with bad bytes fails the checksum and is deleted', async (t) => {
  const { dir, store } = await setup(t)
  const id = sha256(q4)
  const bad = Buffer.from(q4.subarray(0, 500_000))
  bad[1000] ^= 0xff
  await fs.mkdir(path.join(dir, id))
  await fs.writeFile(path.join(dir, id, 'Tiny-Q4_0.gguf.part'), bad)
  await assert.rejects(store.add({ repo: REPO, quant: 'Q4_0', vision: false }), { code: 'ERR_CHECKSUM' })
  assert.equal(await exists(path.join(dir, id, 'Tiny-Q4_0.gguf.part')), false)
  assert.equal(await exists(path.join(dir, id, 'Tiny-Q4_0.gguf')), false)
  assert.deepEqual(store.list(), [])
  // The next try starts over.
  assert.equal((await store.add({ repo: REPO, quant: 'Q4_0', vision: false })).id, id)
})

test('a download that does not match its checksum is deleted with an error', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.corrupt(REPO, 'Tiny-Q4_0.gguf')
  const err = await store.add({ repo: REPO, quant: 'Q4_0', vision: false }).catch((e) => e)
  assert.equal(err.code, 'ERR_CHECKSUM')
  assert.equal(err.expected, sha256(q4))
  assert.notEqual(err.actual, sha256(q4))
  const left = await fs.readdir(path.join(dir, sha256(q4))).catch(() => [])
  assert.deepEqual(left, [])
  assert.deepEqual(store.list(), [])
  assert.equal(await exists(path.join(dir, 'index.json')), false)
})

test('cancel stops a download and deletes its parts', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.options.delay = 20
  let started
  const first = new Promise((resolve) => { started = resolve })
  const pending = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => e.received > 0 && started() })
  await first
  assert.equal(store.cancel('test-org/Other-GGUF'), false)
  assert.equal(store.cancel(REPO, 'Q8_0'), false)
  assert.equal(store.cancel(REPO, 'q4_0'), true)
  await assert.rejects(pending, { code: 'ERR_CANCELLED', name: 'AbortError' })
  await settled(store)
  assert.equal(await exists(path.join(dir, sha256(q4))), false)
  assert.deepEqual(store.list(), [])
})

test('an aborted add keeps its part, and the next add resumes it', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.options.delay = 20
  const controller = new AbortController()
  const pending = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { signal: controller.signal, onprogress: (e) => e.received > 0 && controller.abort() })
  await assert.rejects(pending, { code: 'ERR_ABORTED', name: 'AbortError' })
  await settled(store)
  const part = await fs.stat(path.join(dir, sha256(q4), 'Tiny-Q4_0.gguf.part'))
  assert.ok(part.size > 0 && part.size < q4.byteLength, `part of ${part.size} bytes`)

  fake.options.delay = 0
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  assert.equal(gets(fake, 'Tiny-Q4_0.gguf').at(-1).range, `bytes=${part.size}-`)
  assert.ok((await fs.readFile(store.path(entry.id))).equals(q4))
})

// After quitting mid-download, nothing said a download was half done: the
// person had to find the same repo and quantization again.
test('a download cut off is listed as unfinished, here and after a restart, until it is done or deleted', async (t) => {
  const { fake, dir, store, hf } = await setup(t)
  fake.options.delay = 20
  const controller = new AbortController()
  const pending = store.add({ repo: REPO, quant: 'Q4_0' }, { signal: controller.signal, onprogress: (e) => e.received > 0 && controller.abort() })
  await assert.rejects(pending, { name: 'AbortError' })
  await settled(store)
  const id = sha256(q4)
  const [cut, ...more] = await store.unfinished()
  assert.deepEqual(more, [])
  assert.equal(cut.id, id)
  assert.equal(cut.repo, REPO)
  assert.equal(cut.quant, 'Q4_0')
  assert.equal(cut.name, 'Tiny-Q4_0')
  // The model and its projector, as the download had them.
  assert.equal(cut.total, q4.byteLength + projector.byteLength)
  assert.ok(cut.received > 0 && cut.received < cut.total, `${cut.received} of ${cut.total}`)
  // A restart: read from the folder alone, as an app does before it opens a store.
  assert.deepEqual(await listUnfinished(dir), [cut])
  const again = new ModelStore({ dir, hf, retryDelay: 10 })
  t.after(() => again.close())
  assert.deepEqual(await again.unfinished(), [cut])

  // While it downloads again it is not unfinished, and once done not either.
  fake.options.delay = 0
  const entry = await store.add({ repo: REPO, quant: 'Q4_0' })
  assert.deepEqual(await store.unfinished(), [])
  assert.equal(await exists(path.join(dir, entry.id, '.download.json')), false)
  // A model the index lists is never deleted as one.
  assert.equal(await store.discard(entry.id), false)
  assert.equal(await exists(store.path(entry.id)), true)
})

test('an unfinished download can be deleted, and only one', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.options.delay = 20
  const controller = new AbortController()
  await assert.rejects(store.add({ repo: REPO, quant: 'Q8_0', vision: false }, { signal: controller.signal, onprogress: (e) => e.received > 0 && controller.abort() }), { name: 'AbortError' })
  await settled(store)
  const [cut] = await store.unfinished()
  assert.equal(cut.id, sha256(q8))
  for (const bad of ['', '../x', 'a'.repeat(63), 42, null]) assert.equal(await store.discard(bad), false)
  assert.equal(await store.discard(cut.id), true)
  assert.equal(await exists(path.join(dir, cut.id)), false)
  assert.deepEqual(await store.unfinished(), [])
  assert.equal(await store.discard(cut.id), false)
  // A folder without its record is not a download's, and a record that names
  // a path outside its folder is not used.
  const other = path.join(dir, 'b'.repeat(64))
  await fs.mkdir(other)
  await fs.writeFile(path.join(other, 'x.gguf.part'), 'x')
  assert.equal(await discardUnfinished(dir, 'b'.repeat(64)), false)
  await fs.writeFile(path.join(other, '.download.json'), JSON.stringify({ version: 1, repo: REPO, files: [{ path: '../../etc/x.gguf', bytes: 1 }] }))
  assert.deepEqual(await listUnfinished(dir), [])
  assert.equal(await discardUnfinished(dir, 'b'.repeat(64)), false)
  assert.equal(await exists(other), true)
})

test('adds of the same model at once share one download', async (t) => {
  const { fake, store } = await setup(t)
  fake.options.delay = 5
  const a = []
  const b = []
  const [x, y] = await Promise.all([
    store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => a.push(e) }),
    store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => b.push(e) })
  ])
  assert.deepEqual(x, y)
  assert.equal(gets(fake, 'Tiny-Q4_0.gguf').length, 1)
  assert.ok(a.length > 0 && b.length > 0)
  assert.equal(b.at(-1).received, q4.byteLength)

  // The same file in another repo is the same model.
  const mirror = await store.add({ repo: 'test-org/Mirror-GGUF', quant: 'Q4_0' })
  assert.equal(mirror.id, x.id)
  assert.equal(gets(fake, 'Mirror-Q4_0.gguf', 'test-org/Mirror-GGUF').length, 0)
  assert.equal(store.list().length, 1)
})

test('one add giving up does not stop another waiting for the same download', async (t) => {
  const { fake, store } = await setup(t)
  fake.options.delay = 10
  const controller = new AbortController()
  const quitter = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { signal: controller.signal })
  const stayer = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => e.received > 0 && controller.abort() })
  await assert.rejects(quitter, { code: 'ERR_ABORTED' })
  const entry = await stayer
  assert.ok((await fs.readFile(store.path(entry.id))).equals(q4))
  assert.equal(gets(fake, 'Tiny-Q4_0.gguf').length, 1)
})

test('refuses a download the disk has no room for', async (t) => {
  const asked = []
  const free = { bavail: 1000, bsize: 4096 }
  const { fake, dir, store } = await setup(t, { store: { statfs: async (p) => { asked.push(p); return free } } })
  const err = await store.add({ repo: REPO, quant: 'Q4_0', vision: false }).catch((e) => e)
  assert.equal(err.code, 'ERR_NO_SPACE')
  assert.equal(err.need, q4.byteLength + 1024 ** 3)
  assert.equal(err.free, 4096 * 1000)
  assert.deepEqual(asked, [dir])
  assert.equal(fake.requests({ server: 'cdn' }).length, 0)
  assert.deepEqual(await fs.readdir(dir), [])

  // Enough for the model and the gigabyte to spare.
  free.bavail = Math.ceil((q4.byteLength + 1024 ** 3) / 4096)
  assert.equal((await store.add({ repo: REPO, quant: 'Q4_0', vision: false })).id, sha256(q4))
})

test('aliases are unique in the store', async (t) => {
  const { store } = await setup(t)
  const a = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const b = await store.add({ repo: 'test-org/Copy-GGUF', quant: 'Q4_0' })
  assert.notEqual(a.id, b.id)
  assert.equal(a.alias, 'tiny:q4_0')
  assert.equal(b.alias, 'tiny:q4_0-2')
  const another = { id: 'f'.repeat(64), files: [{ path: 'Tiny-Q4_0.gguf' }] }
  assert.equal(store.alias(another), 'tiny:q4_0-3')
  // A model's own alias is no clash.
  assert.equal(store.alias(store.get(b.id)), 'tiny:q4_0-2')
  await store.remove(a.id)
  assert.equal(store.alias(another), 'tiny:q4_0')
})

test('choosing what to download', async (t) => {
  const { store } = await setup(t)
  await assert.rejects(store.add({ repo: REPO, quant: 'Q2_K', vision: false }), (err) => err.code === 'ERR_HF_NOT_FOUND' && /Q4_0/.test(err.message))
  await assert.rejects(store.add({ repo: REPO, files: ['Missing-Q4_0.gguf'] }), { code: 'ERR_HF_NOT_FOUND' })
  await assert.rejects(store.add({ repo: REPO, files: ['mmproj-Tiny-F16.gguf'] }), { code: 'ERR_BAD_PATH' })
  await assert.rejects(store.add({ repo: REPO, files: ['Tiny-Q4_0.gguf', 'Tiny-Q8_0.gguf'] }), { code: 'ERR_BAD_PATH' })
  await assert.rejects(store.add({ repo: 'test-org/Two-GGUF' }), { code: 'ERR_AMBIGUOUS' })
  await assert.rejects(store.add({ repo: 'test-org/Missing-GGUF', quant: 'Q4_0' }), { code: 'ERR_HF_AUTH' })
  // One model in the repo, or Q4_K_M among several, needs no quantization.
  assert.equal((await store.add({ repo: 'test-org/Copy-GGUF' })).quant, 'Q4_0')
  assert.equal((await store.add({ repo: REPO })).quant, 'Q4_K_M')
})

test('paths that would leave the model folder are refused', async (t) => {
  const { store, dir } = await setup(t)
  await assert.rejects(store.add({ repo: REPO, files: ['../../escape.gguf'] }), { code: 'ERR_BAD_PATH' })
  await assert.rejects(store.add({ repo: REPO, files: ['/etc/passwd.gguf'] }), { code: 'ERR_BAD_PATH' })
  await assert.rejects(store.add({ repo: REPO, files: ['sub\\..\\..\\x.gguf'] }), { code: 'ERR_BAD_PATH' })
  await assert.rejects(store.add({ repo: '../x', quant: 'Q4_0' }), { code: 'ERR_BAD_REPO' })
  await assert.rejects(store.add({ repo: REPO, quant: 'Q4_0', vision: false, revision: '../../x' }), { code: 'ERR_BAD_REVISION' })

  // An index entry pointing outside the store is dropped when it opens.
  const id = 'a'.repeat(64)
  await fs.mkdir(path.join(dir, id))
  await fs.writeFile(path.join(dir, id, 'hosts.gguf'), 'x')
  await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify({ version: 1, models: [{ id, files: [{ path: '../../../etc/hosts.gguf', bytes: 1 }] }] }))
  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list(), [])
})

test('a plan hashes every token of the vocabulary, so a draft model can be checked against its target', async (t) => {
  const { store } = await setup(t)
  const outside = await tmpdir(t, 'peer-llm-vocab-')
  const add = async (name, opts) => {
    const file = path.join(outside, name)
    await fs.writeFile(file, buildModel(opts))
    return store.plan((await store.importFile(file)).id).vocab.hash
  }
  // The same vocabulary in a larger model, and in one with other weights.
  const small = await add('Small-Q4_0.gguf', { blocks: 2, vocab: 300 })
  assert.equal(await add('Large-Q4_0.gguf', { blocks: 6, vocab: 300, seed: 2 }), small)
  // Another size, one token's text or one token's type is another one.
  assert.notEqual(await add('Fewer-Q4_0.gguf', { blocks: 2, vocab: 299 }), small)
  const tokens = Array.from({ length: 300 }, (_, i) => (i === 150 ? 'other' : `tok${i}`))
  assert.notEqual(await add('Text-Q4_0.gguf', { blocks: 2, vocab: 300, extra: { 'tokenizer.ggml.tokens': tokens } }), small)
  const types = Array.from({ length: 300 }, (_, i) => (i === 7 ? 3 : 1))
  const typed = await add('Typed-Q4_0.gguf', { blocks: 2, vocab: 300, extra: { 'tokenizer.ggml.token_type': types } })
  assert.notEqual(typed, small)
  assert.notEqual(typed, await add('Typed2-Q4_0.gguf', { blocks: 2, vocab: 300, extra: { 'tokenizer.ggml.token_type': types.map((t, i) => (i === 8 ? 3 : t)) } }))
  // The plan keeps the hash, never the vocabulary itself.
  assert.ok(!JSON.stringify(store.plan(store.list()[0].id)).includes('tok150'))
})

test('importFile registers a local GGUF without copying it', async (t) => {
  const { store, dir } = await setup(t)
  const outside = await tmpdir(t, 'peer-llm-import-')
  const file = path.join(outside, 'My-Model-Q8_0.gguf')
  await fs.writeFile(file, q8)
  const progress = []
  const entry = await store.importFile(file, { onprogress: (e) => progress.push(e) })
  assert.equal(entry.id, sha256(q8))
  assert.equal(entry.external, true)
  assert.deepEqual(entry.files, [{ path: file, bytes: q8.byteLength, sha256: sha256(q8) }])
  assert.equal(entry.alias, 'my-model:q8_0')
  assert.equal(entry.quant, 'Q8_0')
  assert.equal(entry.repo, null)
  assert.equal(store.path(entry.id), file)
  assert.equal(store.plan(entry.id).blockCount, 4)
  assert.equal(entry.active, activeBytes(modelPlan([parseGGUF(q8, { fileSize: q8.byteLength })])))
  assert.equal(progress.at(-1).received, q8.byteLength)
  // Nothing was copied into the store.
  assert.deepEqual(await fs.readdir(dir), ['index.json'])
  assert.deepEqual(await store.importFile(file), entry)

  // Removing it leaves the file alone.
  assert.equal(await store.remove(entry.id), true)
  assert.ok((await fs.readFile(file)).equals(q8))

  // A folder name that looks like a quantization says nothing about the
  // file in it: the header does.
  const nested = path.join(outside, 'F16-models', 'My-Model.gguf')
  await fs.mkdir(path.dirname(nested))
  await fs.writeFile(nested, q4)
  const fromHeader = await store.importFile(nested)
  assert.equal(fromHeader.quant, 'Q4_0')
  assert.equal(fromHeader.alias, 'my-model:q4_0')
  assert.equal(await store.remove(fromHeader.id), true)
  assert.ok(await exists(nested))

  const junk = path.join(outside, 'junk.gguf')
  await fs.writeFile(junk, 'not a model')
  await assert.rejects(store.importFile(junk), { code: 'ERR_GGUF' })
  await assert.rejects(store.importFile(path.join(outside, 'missing.gguf')), { code: 'ERR_NOT_FOUND', message: /^No such file: / })
  // A folder is named as one, not as missing.
  await assert.rejects(store.importFile(outside), { code: 'ERR_NOT_FOUND', message: `${path.resolve(outside)} is a folder: give the GGUF file in it` })

  // A split model comes in from its first shard.
  for (let i = 0; i < 2; i++) await fs.writeFile(path.join(outside, `Split-Q4_K_M-0000${i + 1}-of-00002.gguf`), shards[i])
  await assert.rejects(store.importFile(path.join(outside, 'Split-Q4_K_M-00002-of-00002.gguf')), { code: 'ERR_BAD_PATH' })
  const split = await store.importFile(path.join(outside, 'Split-Q4_K_M-00001-of-00002.gguf'))
  assert.deepEqual(split.files.map((f) => f.sha256), [sha256(shards[0]), sha256(shards[1])])
  assert.equal(store.plan(split.id).splitCount, 2)

  // A shard under a name that does not say it is one, or names that count
  // fewer files than the header: llama.cpp would not load either.
  const lone = path.join(outside, 'lone.gguf')
  await fs.writeFile(lone, shards[0])
  await assert.rejects(store.importFile(lone), (err) => err.code === 'ERR_BAD_PATH' && /one of the 2 files/.test(err.message))
  for (let i = 0; i < 2; i++) await fs.writeFile(path.join(outside, `Mis-Q4_K_M-0000${i + 1}-of-00002.gguf`), three[i])
  await assert.rejects(store.importFile(path.join(outside, 'Mis-Q4_K_M-00001-of-00002.gguf')), (err) => err.code === 'ERR_BAD_PATH' && /one of the 3 files/.test(err.message))
  assert.deepEqual(store.list().map((e) => e.id), [split.id])

  // A store opened after a shard went away forgets the model.
  await fs.rm(path.join(outside, 'Split-Q4_K_M-00002-of-00002.gguf'))
  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list(), [])
})

test('opening drops models whose files are gone, and old parts', async (t) => {
  const { store, dir } = await setup(t)
  const kept = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const lost = await store.add({ repo: REPO, quant: 'Q8_0', vision: false })
  await fs.rm(store.path(lost.id))

  const old = new Date(Date.now() - 8 * DAY)
  const stale = path.join(dir, kept.id, 'Other-Q8_0.gguf.part')
  await fs.writeFile(stale, 'x')
  await fs.utimes(stale, old, old)
  const fresh = path.join(dir, 'b'.repeat(64), 'Fresh-Q4_0.gguf.part')
  await fs.mkdir(path.dirname(fresh))
  await fs.writeFile(fresh, 'x')
  const abandoned = path.join(dir, 'c'.repeat(64))
  await fs.mkdir(abandoned)
  for (const name of ['Old-00001-of-00002.gguf', 'Old-00002-of-00002.gguf.part']) {
    await fs.writeFile(path.join(abandoned, name), 'x')
    await fs.utimes(path.join(abandoned, name), old, old)
  }
  const unrelated = path.join(dir, 'notes', 'keep.part')
  await fs.mkdir(path.dirname(unrelated))
  await fs.writeFile(unrelated, 'x')
  await fs.utimes(unrelated, old, old)

  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list().map((e) => e.id), [kept.id])
  assert.equal(await exists(stale), false)
  assert.equal(await exists(fresh), true)
  assert.equal(await exists(abandoned), false)
  assert.equal(await exists(path.join(dir, lost.id)), false)
  assert.equal(await exists(unrelated), true)
  assert.ok(await exists(again.path(kept.id)))
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(index.models.map((e) => e.id), [kept.id])
})

test('a vision projector comes with its model, or later', async (t) => {
  const { fake, store } = await setup(t)
  const entry = await store.add({ repo: REPO, files: ['Tiny-Q4_0.gguf', 'mmproj-Tiny-F16.gguf'] })
  assert.deepEqual(entry.extras, [{ kind: 'mmproj', path: 'mmproj-Tiny-F16.gguf', bytes: projector.byteLength, sha256: sha256(projector) }])
  assert.equal(store.extraPath(entry.id), path.join(store.dir, entry.id, 'mmproj-Tiny-F16.gguf'))
  assert.equal(store.extraPath(entry.id, 'mtp'), null)
  assert.equal(entry.bytes, q4.byteLength)
  assert.equal(store.plan(entry.id).blockCount, 4)

  const plain = await store.add({ repo: REPO, quant: 'Q8_0', vision: false })
  assert.deepEqual(plain.extras, [])
  const withProjector = await store.add({ repo: REPO, files: ['Tiny-Q8_0.gguf', 'mmproj-Tiny-F16.gguf'] })
  assert.equal(gets(fake, 'Tiny-Q8_0.gguf').length, 1, 'the model is not fetched twice')
  assert.equal(withProjector.extras.length, 1)
  assert.deepEqual(store.get(plain.id).extras, withProjector.extras)
  assert.ok((await fs.readFile(store.extraPath(plain.id))).equals(projector))
})

test('a quantization brings its repo\'s vision projector along, unless asked not to', async (t) => {
  const { fake, store } = await setup(t)
  const VISION = 'test-org/Vision-GGUF'
  // F16 over BF16.
  const entry = await store.add({ repo: VISION, quant: 'Q4_0' })
  assert.deepEqual(entry.extras, [{ kind: 'mmproj', path: 'mmproj-Vision-F16.gguf', bytes: projF16.byteLength, sha256: sha256(projF16) }])
  assert.ok((await fs.readFile(store.extraPath(entry.id))).equals(projF16))
  assert.equal(gets(fake, 'mmproj-Vision-BF16.gguf', VISION).length, 0)
  // It has one: nothing to add.
  assert.equal(await store.projector(entry.id), null)
  // A repo without one: the model alone.
  const moe = await store.add({ repo: 'test-org/Moe-GGUF', quant: 'Q4_0' })
  assert.deepEqual(moe.extras, [])
})

test('a model downloaded without its projector gets only the projector later, and the repo is asked once', async (t) => {
  const { fake, store, dir } = await setup(t)
  const VISION = 'test-org/Vision-GGUF'
  const entry = await store.add({ repo: VISION, quant: 'Q4_0', vision: false })
  assert.deepEqual(entry.extras, [])
  const listings = () => fake.requests({ server: 'hub' }).filter((r) => r.path.includes('/tree/')).length
  const before = listings()
  assert.deepEqual(await store.projector(entry.id), { path: 'mmproj-Vision-F16.gguf', bytes: projF16.byteLength })
  assert.deepEqual(await store.projector(entry.id), { path: 'mmproj-Vision-F16.gguf', bytes: projF16.byteLength })
  assert.equal(listings(), before + 1, 'asked once')
  // Kept in the index, so a store opened later asks nothing.
  const again = new ModelStore({ dir, hf: store.hf, retryDelay: 10 })
  t.after(() => again.close())
  await again.ready()
  assert.deepEqual(await again.projector(entry.id), { path: 'mmproj-Vision-F16.gguf', bytes: projF16.byteLength })
  assert.equal(listings(), before + 1)
  await again.close()

  // Adding it fetches the projector and not the model again.
  const added = await store.addProjector(entry.id)
  assert.equal(added.id, entry.id)
  assert.equal(gets(fake, 'Vision-Q4_0.gguf', VISION).length, 1)
  assert.equal(gets(fake, 'mmproj-Vision-F16.gguf', VISION).length, 1)
  assert.deepEqual(added.extras.map((x) => x.path), ['mmproj-Vision-F16.gguf'])
  assert.equal(await store.projector(entry.id), null)

  // A repo without one says so once too; a model from no repo has none.
  const moe = await store.add({ repo: 'test-org/Moe-GGUF', quant: 'Q4_0' })
  assert.equal(await store.projector(moe.id), null)
  const n = listings()
  assert.equal(await store.projector(moe.id), null)
  assert.equal(listings(), n)
  assert.equal(store.get(moe.id).projector, false)
  assert.equal(await store.projector('no-such-model'), null)
  await assert.rejects(store.addProjector(moe.id), { code: 'ERR_NO_PROJECTOR' })
  await assert.rejects(store.addProjector(added.id), { code: 'ERR_NO_PROJECTOR' })
})

test('a projector note from a hand-edited index is checked as it loads', async (t) => {
  const { store, dir } = await setup(t)
  const entry = await store.add({ repo: 'test-org/Moe-GGUF', quant: 'Q4_0' })
  await store.close()
  const file = path.join(dir, 'index.json')
  const index = JSON.parse(await fs.readFile(file, 'utf8'))
  const opened = async (projector) => {
    index.models[0].projector = projector
    await fs.writeFile(file, JSON.stringify(index))
    const again = new ModelStore({ dir, hf: store.hf, retryDelay: 10 })
    await again.ready()
    const kept = again.get(entry.id).projector
    await again.close()
    return kept
  }
  assert.equal(await opened({ bytes: 5, path: '../../etc/passwd.gguf' }), undefined)
  assert.equal(await opened({ bytes: -5, path: 'mmproj-F16.gguf' }), undefined)
  assert.equal(await opened({ bytes: 5, path: '/etc/mmproj.gguf' }), undefined)
  assert.equal(await opened('yes'), undefined)
  assert.equal(await opened(false), false)
  assert.deepEqual(await opened({ bytes: 5, path: 'mmproj-F16.gguf', extra: 1 }), { path: 'mmproj-F16.gguf', bytes: 5 })
})

test('a split model downloads every shard into one folder', async (t) => {
  const { store } = await setup(t)
  // One shard brings the others.
  const entry = await store.add({ repo: REPO, files: ['Q4_K_M/Tiny-Q4_K_M-00002-of-00002.gguf'] })
  assert.equal(entry.id, sha256(shards[0]))
  assert.deepEqual(entry.files.map((f) => f.path), ['Q4_K_M/Tiny-Q4_K_M-00001-of-00002.gguf', 'Q4_K_M/Tiny-Q4_K_M-00002-of-00002.gguf'])
  assert.equal(store.path(entry.id), path.join(store.dir, entry.id, 'Tiny-Q4_K_M-00001-of-00002.gguf'))
  assert.ok((await fs.readFile(path.join(store.dir, entry.id, 'Tiny-Q4_K_M-00002-of-00002.gguf'))).equals(shards[1]))
  assert.equal(entry.quant, 'Q4_K_M')
  assert.equal(entry.alias, 'tiny:q4_k_m')
  assert.equal(entry.bytes, shards[0].byteLength + shards[1].byteLength)
  const plan = store.plan(entry.id)
  assert.equal(plan.splitCount, 2)
  assert.equal(plan.blockCount, 4)
  assert.equal(plan.complete, true)
})

test('a file without a published checksum gets its id once downloaded', async (t) => {
  const { fake, store, dir } = await setup(t)
  const entry = await store.add({ repo: 'test-org/Small-GGUF', quant: 'Q4_0' })
  assert.equal(entry.id, sha256(small))
  assert.equal(entry.files[0].sha256, sha256(small))
  assert.ok((await fs.readFile(store.path(entry.id))).equals(small))
  assert.deepEqual((await fs.readdir(dir)).sort(), [entry.id, 'index.json'])
  // Known now, so it is not fetched again.
  const before = fake.log.length
  assert.deepEqual(await store.add({ repo: 'test-org/Small-GGUF', quant: 'Q4_0' }), entry)
  assert.ok(fake.log.slice(before).every((r) => !r.path.includes('/resolve/')))
})

test('on Windows, a download a virus scanner holds for a moment still moves into place', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const { store, dir } = await setup(t)
  // Each rename fails twice first: the finished part file, its folder (the
  // file had no published checksum, so its id is known only now), and the
  // index.
  const real = fs.rename
  const tries = new Map()
  t.mock.method(fs, 'rename', async (from, to) => {
    const n = (tries.get(from) || 0) + 1
    tries.set(from, n)
    if (n <= 2) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), { code: 'EPERM' })
    return real(from, to)
  })
  const entry = await store.add({ repo: 'test-org/Small-GGUF', quant: 'Q4_0' })
  assert.equal(entry.id, sha256(small))
  assert.ok((await fs.readFile(store.path(entry.id))).equals(small))
  assert.deepEqual((await fs.readdir(dir)).sort(), [entry.id, 'index.json'])
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8')).models.map((m) => m.id), [entry.id])
  const moved = [...tries.keys()]
  assert.ok(moved.some((from) => from.endsWith('.part')))
  assert.ok(moved.some((from) => path.basename(from).startsWith('.staging-')))
  assert.ok(moved.some((from) => path.basename(from).startsWith('index.json.')))
})

test('a file outside LFS is checked against its git blob id', async (t) => {
  const { fake, store, dir } = await setup(t)
  // The listing names its blob id.
  const [file] = await store.hf.tree('test-org/Small-GGUF')
  assert.equal(file.sha256, null)
  assert.equal(file.blob, createHash('sha1').update(`blob ${small.byteLength}\0`).update(small).digest('hex'))
  // Bytes that are not those are deleted.
  fake.corrupt('test-org/Small-GGUF', 'Small-Q4_0.gguf')
  const err = await store.add({ repo: 'test-org/Small-GGUF', quant: 'Q4_0' }).catch((e) => e)
  assert.equal(err.code, 'ERR_CHECKSUM')
  assert.equal(err.expected, file.blob)
  assert.deepEqual(store.list(), [])
  assert.deepEqual((await fs.readdir(dir)).filter((n) => !n.startsWith('.staging-')), [])
  // A file left by an earlier run that is not those bytes is fetched again.
  const again = await setup(t)
  const staging = '.staging-' + createHash('sha256').update('test-org/Small-GGUF\0main\0Small-Q4_0.gguf').digest('hex').slice(0, 32)
  await fs.mkdir(path.join(again.dir, staging), { recursive: true })
  const other = Buffer.from(small)
  other[small.byteLength - 1] ^= 0xff
  await fs.writeFile(path.join(again.dir, staging, 'Small-Q4_0.gguf'), other)
  const entry = await again.store.add({ repo: 'test-org/Small-GGUF', quant: 'Q4_0' })
  assert.equal(entry.id, sha256(small))
  assert.ok((await fs.readFile(again.store.path(entry.id))).equals(small))
  assert.equal(again.fake.requests().filter((r) => r.path.includes('/resolve/')).length, 1)

  // One the listing gives no checksum of any kind for is not used.
  const bare = await startFakeHF({ repos: { 'test-org/Bare-GGUF': { files: [{ path: 'Bare-Q4_0.gguf', data: small, lfs: false, oid: 'not-a-blob-id' }] } } })
  t.after(() => bare.close())
  const unchecked = new ModelStore({ dir: await tmpdir(t, 'peer-llm-models-'), hf: new HFClient({ endpoint: bare.endpoint }), retryDelay: 10 })
  t.after(() => unchecked.close())
  await assert.rejects(unchecked.add({ repo: 'test-org/Bare-GGUF', quant: 'Q4_0' }), { code: 'ERR_CHECKSUM' })
  assert.deepEqual(unchecked.list(), [])
})

test('a download that is not GGUF is refused and removed', async (t) => {
  const { store, dir } = await setup(t)
  await assert.rejects(store.add({ repo: 'test-org/Broken-GGUF', quant: 'Q4_0' }), { code: 'ERR_GGUF' })
  assert.deepEqual(store.list(), [])
  assert.deepEqual(await fs.readdir(dir), [])
})

test('a stalled download times out and resumes', async (t) => {
  const { fake, store } = await setup(t, { client: { idleTimeout: 400 } })
  fake.stallOnce(REPO, 'Tiny-Q4_0.gguf', 300_000)
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const requests = gets(fake, 'Tiny-Q4_0.gguf')
  assert.equal(requests.length, 2)
  const from = Number(/^bytes=(\d+)-$/.exec(requests[1].range)?.[1])
  assert.ok(from > 0 && from <= 300_000, requests[1].range)
  assert.ok((await fs.readFile(store.path(entry.id))).equals(q4))
})

test('remove deletes a downloaded model', async (t) => {
  const { store, dir } = await setup(t)
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const removed = []
  store.on('removed', (e) => removed.push(e))
  assert.equal(await store.remove('tiny:q4_0'), true)
  assert.deepEqual(removed, [entry])
  assert.equal(await exists(path.join(dir, entry.id)), false)
  assert.equal(store.get(entry.id), null)
  assert.equal(store.path(entry.id), null)
  assert.equal(store.plan(entry.id), null)
  assert.equal(await store.remove(entry.id), false)
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(index.models, [])
})

test('recommended starter models fit the memory given, the largest size of each', async (t) => {
  const { store } = await setup(t)
  const all = store.recommended()
  assert.deepEqual(all.map((r) => `${r.repo}:${r.quant}`), [
    'ggml-org/gpt-oss-120b-GGUF:MXFP4',
    'ggml-org/Qwen3.6-35B-A3B-GGUF:Q4_K_M',
    'ggml-org/Qwen3.8-27B-GGUF:Q4_K_M',
    'ggml-org/gemma-4-26B-A4B-it-GGUF:Q4_0',
    'ggml-org/gpt-oss-20b-GGUF:MXFP4',
    'ggml-org/gemma-4-12B-it-GGUF:Q4_0',
    'ggml-org/gemma-4-E4B-it-GGUF:Q4_0',
    'ggml-org/Qwen3.5-4B-GGUF:Q4_K_M',
    'ggml-org/gemma-4-E2B-it-GGUF:Q4_0',
    'ggml-org/Qwen3-1.7B-GGUF:Q4_K_M',
    'ggml-org/Qwen3.5-0.8B-GGUF:Q8_0'
  ])
  // A 32 GB Mac with about 23 GB to give a model gets the larger ones too,
  // and an 8 GB one stops at the small ones.
  assert.equal(store.recommended({ memory: 23 * 1024 ** 3 })[0].repo, 'ggml-org/Qwen3.6-35B-A3B-GGUF')
  assert.equal(store.recommended({ memory: 20.5 * 1024 ** 3 })[0].repo, 'ggml-org/Qwen3.8-27B-GGUF')
  assert.equal(store.recommended({ memory: 5 * 1024 ** 3 })[0].repo, 'ggml-org/Qwen3.5-4B-GGUF')
  for (const r of all) {
    const s = STARTERS.find((x) => x.repo === r.repo && x.quant === r.quant)
    // A model that reads images says how large its vision projector is, and
    // needs the memory for it too.
    const keys = ['bytes', 'file', 'installed', 'name', 'need', 'quant', 'repo', 'sha256', 'why']
    assert.deepEqual(Object.keys(r).sort(), (s.mmproj ? [...keys, 'projector'] : keys).sort())
    if (s.mmproj) {
      assert.equal(r.projector, s.mmproj.bytes)
      assert.match(s.mmproj.file, /^mmproj-.*-Q8_0\.gguf$/)
      const without = store.recommended({ memory: r.need - 1 }).find((x) => x.repo === r.repo && x.quant === r.quant)
      assert.equal(without, undefined, 'the projector counts in what it needs')
    }
    assert.equal(r.bytes, s.bytes)
    assert.equal(r.file, s.file)
    assert.equal(r.sha256, s.sha256)
    assert.ok(r.name.length > 0 && r.why.length > 20, r.repo)
    assert.ok(!/[\u2014\u2013]/.test(r.why), 'no dashes in what people read')
    assert.ok(r.need > r.bytes && r.installed === false)
  }
  assert.deepEqual(all.map((r) => r.need), all.map((r) => r.need).slice().sort((a, b) => b - a))
  // One size of a model: the largest that fits.
  assert.deepEqual(store.recommended({ memory: 2.2 * 1024 ** 3 }).map((r) => r.file), ['Qwen3.5-0.8B-Q8_0.gguf'])
  assert.deepEqual(store.recommended({ memory: 1.9 * 1024 ** 3 }).map((r) => r.file), ['Qwen3.5-0.8B-Q4_0.gguf'])
  assert.deepEqual(store.recommended({ memory: 1024 ** 3 }), [])
  // No memory free is room for nothing; no number at all is no limit.
  assert.deepEqual(store.recommended({ memory: 0 }), [])
  assert.equal(store.recommended({ memory: null }).length, all.length)
  // A longer context needs more memory.
  assert.ok(store.recommended({ contextLength: 32768 })[0].need > all[0].need)
})

test('a starter model counts as downloaded after the Hub replaced its file', async (t) => {
  const repo = 'ggml-org/Qwen3.5-0.8B-GGUF'
  const { store } = await setup(t, { more: { [repo]: { files: [{ path: 'Qwen3.5-0.8B-Q8_0.gguf', data: q8 }] } } })
  const listed = () => store.recommended().filter((r) => r.installed).map((r) => r.repo)
  const other = await store.add({ repo: REPO, quant: 'Q8_0', vision: false })
  assert.deepEqual(listed(), [], 'the same bytes from another repository are another model')
  await store.remove(other.id)
  const entry = await store.add({ repo, quant: 'Q8_0' })
  assert.notEqual(entry.id, STARTERS.find((s) => s.repo === repo).sha256)
  assert.deepEqual(listed(), [repo])
  await store.remove(entry.id)
  assert.deepEqual(listed(), [])
})

test('a split model is one download with one total, indexed only once every shard is in', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.options.delay = 10
  fake.corrupt(REPO, UD[2])
  const events = []
  let during = null
  const err = await store.add({ repo: REPO, quant: 'ud-q4_k_xl', vision: false }, {
    onprogress: (e) => {
      events.push(e)
      during = during || store.downloads()
    }
  }).catch((e) => e)
  assert.equal(err.code, 'ERR_CHECKSUM')

  // While it ran: one download of three files, with one total.
  assert.equal(during.length, 1)
  assert.deepEqual({ ...during[0], received: 0, file: null }, {
    repo: REPO,
    quant: 'UD-Q4_K_XL',
    received: 0,
    total: UD_BYTES,
    file: null,
    files: UD.map((p, i) => ({ path: p, bytes: ud[i].byteLength }))
  })
  assert.ok(events.length >= 2)
  assert.ok(events.every((e) => e.total === UD_BYTES && e.quant === 'UD-Q4_K_XL'))
  for (let i = 1; i < events.length; i++) assert.ok(events[i].received >= events[i - 1].received, 'received only grows')
  assert.deepEqual(store.downloads(), [])

  // Two good shards are kept for next time, the bad one is gone, and
  // nothing is in the index, here or in a store opened on the folder. The
  // download is listed as unfinished, to pick up again.
  const folder = path.join(dir, sha256(ud[0]))
  assert.deepEqual((await fs.readdir(folder)).sort(), ['.download.json', '.verified.json', base(UD[0]), base(UD[1])])
  assert.deepEqual((await store.unfinished()).map((u) => [u.id, u.quant]), [[sha256(ud[0]), 'UD-Q4_K_XL']])
  assert.deepEqual(store.list(), [])
  assert.equal(await exists(path.join(dir, 'index.json')), false)
  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list(), [])
  await again.close()

  // Next time only the third shard comes, and a cut in it resumes.
  fake.repair(REPO, UD[2])
  fake.cutOnce(REPO, UD[2], 300_000)
  const before = [gets(fake, UD[0]).length, gets(fake, UD[1]).length]
  const entry = await store.add({ repo: REPO, quant: 'UD-Q4_K_XL', vision: false })
  assert.deepEqual([gets(fake, UD[0]).length, gets(fake, UD[1]).length], before, 'finished shards are not fetched again')
  const third = gets(fake, UD[2]).slice(1).map((r) => r.range)
  assert.equal(third[0], null)
  assert.match(third[1], /^bytes=\d+-$/)
  assert.equal(entry.id, sha256(ud[0]))
  assert.deepEqual(entry.files.map((f) => f.path), UD)
  assert.deepEqual(entry.files.map((f) => f.sha256), ud.map(sha256))
  assert.equal(entry.bytes, UD_BYTES)
  assert.equal(entry.alias, 'tiny:ud-q4_k_xl')
  for (const [i, p] of UD.entries()) assert.ok((await fs.readFile(path.join(folder, base(p)))).equals(ud[i]))
  const plan = store.plan(entry.id)
  assert.equal(plan.splitCount, 3)
  assert.equal(plan.complete, true)
  assert.deepEqual(withoutHash(plan), modelPlan(ud.map((d) => parseGGUF(d, { fileSize: d.byteLength }))))
  assert.deepEqual(store.downloads(), [])
})

test('finished shards from an earlier run are trusted only with a matching checksum', async (t) => {
  const { fake, dir, store } = await setup(t)
  const folder = path.join(dir, sha256(ud[0]))
  await fs.mkdir(folder)
  // Shard 1 finished before there was a list of checked files: hashed.
  await fs.writeFile(path.join(folder, base(UD[0])), ud[0])
  // Shard 2 is from an older version of the repo: the same size, other
  // bytes, noted with their own checksum.
  const old = Buffer.from(ud[1])
  old[old.byteLength - 1] ^= 0xff
  await fs.writeFile(path.join(folder, base(UD[1])), old)
  await fs.writeFile(path.join(folder, '.verified.json'), JSON.stringify({ [base(UD[1])]: { sha256: sha256(old), bytes: old.byteLength } }))

  const entry = await store.add({ repo: REPO, quant: 'UD-Q4_K_XL', vision: false })
  assert.equal(gets(fake, UD[0]).length, 0, 'shard 1 was checked, not fetched')
  assert.equal(gets(fake, UD[1]).length, 1, 'the old shard 2 was fetched again')
  assert.ok((await fs.readFile(path.join(folder, base(UD[1])))).equals(ud[1]))
  const verified = JSON.parse(await fs.readFile(path.join(folder, '.verified.json'), 'utf8'))
  assert.deepEqual(verified, Object.fromEntries(UD.map((p, i) => [base(p), { sha256: sha256(ud[i]), bytes: ud[i].byteLength }])))
  assert.equal(entry.id, sha256(ud[0]))
})

test('the disk must hold the whole split model, less what is already here', async (t) => {
  const free = { bavail: 0, bsize: 4096 }
  const { fake, dir, store } = await setup(t, { store: { statfs: async () => free } })
  // Room for a gigabyte and most of the model, not all of it.
  free.bavail = Math.floor((1024 ** 3 + UD_BYTES - 8192) / 4096)
  const err = await store.add({ repo: REPO, quant: 'UD-Q4_K_XL', vision: false }).catch((e) => e)
  assert.equal(err.code, 'ERR_NO_SPACE')
  assert.equal(err.need, UD_BYTES + 1024 ** 3)
  assert.equal(fake.requests({ server: 'cdn' }).length, 0, 'refused before the first shard')
  assert.deepEqual(await fs.readdir(dir), [])

  // Two shards in from an earlier run: only the third needs the room.
  const folder = path.join(dir, sha256(ud[0]))
  await fs.mkdir(folder)
  await fs.writeFile(path.join(folder, base(UD[0])), ud[0])
  await fs.writeFile(path.join(folder, base(UD[1])), ud[1])
  const entry = await store.add({ repo: REPO, quant: 'UD-Q4_K_XL', vision: false })
  assert.equal(entry.id, sha256(ud[0]))
  assert.deepEqual(fake.requests({ server: 'cdn' }).map((r) => r.path), gets(fake, UD[2]).map((r) => r.path))
})

test('active: what one token reads, all of a dense model and the routed experts of a MoE', async (t) => {
  const { dir, store } = await setup(t)
  const dense = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const densePlan = store.plan(dense.id)
  assert.equal(dense.active, densePlan.layerBytes.reduce((a, b) => a + b, 0) + densePlan.outputBytes)
  assert.ok(dense.active < dense.bytes)

  const entry = await store.add({ repo: 'test-org/Moe-GGUF', quant: 'Q4_0' })
  // From the tensors themselves: 2 of 8 experts, everything else in full,
  // the shared expert and the router included.
  let want = 0
  for (const x of parseGGUF(moe, { fileSize: moe.byteLength }).tensors) {
    if (x.name.startsWith('blk.')) want += /_exps\./.test(x.name) ? x.bytes / 4 : x.bytes
    else if (x.name === 'output.weight' || x.name === 'output_norm.weight') want += x.bytes
  }
  assert.equal(entry.active, want)
  const plan = store.plan(entry.id)
  assert.ok(entry.active < (plan.layerBytes.reduce((a, b) => a + b, 0) + plan.outputBytes) / 2, 'most of the experts rest')
  assert.equal(entry.arch, 'qwen3moe')

  // The planner's count per block is what counts; a planner without one
  // gives the whole model.
  assert.equal(entry.active, plan.activeLayerBytes.reduce((a, b) => a + b, 0) + plan.outputBytes)
  assert.equal(activeBytes({ ...plan, activeLayerBytes: plan.layerBytes.map(() => 10) }), 10 * plan.blockCount + plan.outputBytes)
  const { activeLayerBytes, ...bare } = plan
  assert.equal(activeBytes(bare), plan.totalBytes)

  // In the index, and worked out again for an index written without it.
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(index.models.map((m) => m.active), [dense.active, entry.active])
  for (const m of index.models) delete m.active
  await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify(index))
  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list().map((m) => m.active), [dense.active, entry.active])
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(saved.models.map((m) => m.active), [dense.active, entry.active])
  await again.close()
})

test('expertBytes: a mixture of experts keeps the size of its experts, a dense model has none', async (t) => {
  const { dir, store } = await setup(t)
  const dense = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  assert.equal(Object.hasOwn(dense, 'expertBytes'), false)
  const entry = await store.add({ repo: 'test-org/Moe-GGUF', quant: 'Q4_0' })
  // Every routed expert tensor: not the router, the shared expert or the
  // dense first block.
  let want = 0
  for (const x of parseGGUF(moe, { fileSize: moe.byteLength }).tensors) if (/^blk\.\d+\.ffn_(gate|up|down)_exps\./.test(x.name)) want += x.bytes
  assert.ok(want > 0)
  assert.equal(entry.expertBytes, want)
  assert.equal(expertBytes(store.plan(entry.id)), want)
  assert.ok(entry.expertBytes < entry.bytes)
  assert.equal(expertBytes({}), 0)
  assert.equal(expertBytes({ expertLayerBytes: [1, NaN, -2, 3] }), 4)
  // Worked out again for an index written without it, or with a wrong one;
  // a dense model gets none whatever the index says.
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  index.models[0].expertBytes = 12345
  delete index.models[1].expertBytes
  await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify(index))
  const again = new ModelStore({ dir, hf: store.hf })
  await again.ready()
  assert.deepEqual(again.list().map((m) => m.expertBytes), [undefined, want])
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(saved.models.map((m) => m.expertBytes), [undefined, want])
  // The parameter count is there for both, as it always was.
  assert.ok(again.list().every((m) => m.parameters > 0))
  await again.close()
})

test('downloads lists what is coming in until it is done or cancelled', async (t) => {
  const { fake, store } = await setup(t)
  fake.options.delay = 20
  assert.deepEqual(store.downloads(), [])
  let started
  const first = new Promise((resolve) => { started = resolve })
  const pending = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => e.received > 0 && started() })
  await first
  const now = store.downloads()
  assert.equal(now.length, 1)
  assert.deepEqual({ ...now[0], received: 0 }, { repo: REPO, quant: 'Q4_0', received: 0, total: q4.byteLength, file: 'Tiny-Q4_0.gguf', files: [{ path: 'Tiny-Q4_0.gguf', bytes: q4.byteLength }] })
  assert.ok(now[0].received > 0 && now[0].received < q4.byteLength)
  // A copy: changing it changes nothing in the store.
  now[0].files.length = 0
  assert.equal(store.downloads()[0].files.length, 1)

  assert.equal(store.cancel(REPO, 'Q4_0'), true)
  assert.deepEqual(store.downloads(), [], 'a cancelled download leaves the list at once')
  await assert.rejects(pending, { code: 'ERR_CANCELLED' })
  fake.options.delay = 0
  await store.add({ repo: REPO, quant: 'Q8_0', vision: false })
  assert.deepEqual(store.downloads(), [])
})

test('a file without a published checksum that finished on an earlier run is hashed, not fetched', async (t) => {
  const { fake, dir, store } = await setup(t)
  const staging = '.staging-' + createHash('sha256').update('test-org/Small-GGUF\0main\0Small-Q4_0.gguf').digest('hex').slice(0, 32)
  await fs.mkdir(path.join(dir, staging))
  await fs.writeFile(path.join(dir, staging, 'Small-Q4_0.gguf'), small)
  const entry = await store.add({ repo: 'test-org/Small-GGUF', quant: 'Q4_0' })
  assert.equal(entry.id, sha256(small))
  assert.equal(fake.requests().filter((r) => r.path.includes('/resolve/')).length, 0)
  assert.deepEqual((await fs.readdir(dir)).sort(), [entry.id, 'index.json'])
  assert.ok((await fs.readFile(store.path(entry.id))).equals(small))
})

test('a file that is not the size the listing said fails, and its part goes', async (t) => {
  class Stale extends HFClient {
    async tree (...args) {
      return (await super.tree(...args)).map((f) => (f.path === 'Tiny-Q8_0.gguf' ? { ...f, bytes: f.bytes + 7 } : f))
    }
  }
  const { fake, dir } = await setup(t)
  const store = new ModelStore({ dir: path.join(dir, 'other'), hf: new Stale({ endpoint: fake.endpoint }), retryDelay: 10 })
  t.after(() => store.close())
  await assert.rejects(store.add({ repo: REPO, quant: 'Q8_0', vision: false }), { code: 'ERR_SIZE' })
  assert.deepEqual(store.list(), [])
  const left = await fs.readdir(path.join(dir, 'other', sha256(q8))).catch(() => [])
  assert.deepEqual(left, [])
})

test('an add after close is refused, and close keeps the parts', async (t) => {
  const { fake, dir, store } = await setup(t)
  fake.options.delay = 20
  let started
  const first = new Promise((resolve) => { started = resolve })
  const pending = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { onprogress: (e) => e.received > 0 && started() })
  await first
  await store.close()
  await assert.rejects(pending, { code: 'ERR_ABORTED' })
  await assert.rejects(store.add({ repo: REPO, quant: 'Q4_0', vision: false }), { code: 'ERR_CLOSED' })
  const part = await fs.stat(path.join(dir, sha256(q4), 'Tiny-Q4_0.gguf.part'))
  assert.ok(part.size > 0)
})

// Every file under `dir` as if nothing had touched it for 8 days.
async function age (dir) {
  const old = new Date(Date.now() - 8 * DAY)
  for (const name of await fs.readdir(dir)) {
    const full = path.join(dir, name)
    if ((await fs.stat(full)).isDirectory()) await age(full)
    await fs.utimes(full, old, old)
  }
}

async function until (check) {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 5))
}

test('a model whose index entry was lost is listed again, not deleted', async (t) => {
  const { dir, store } = await setup(t)
  const split = await store.add({ repo: REPO, quant: 'UD-Q4_K_XL', vision: false })
  const single = await store.add({ repo: REPO, files: ['Tiny-Q4_0.gguf', 'mmproj-Tiny-F16.gguf'] })
  const plans = { [split.id]: store.plan(split.id), [single.id]: store.plan(single.id) }
  await store.close()
  await age(dir)
  // An index that cannot be read is put aside for the person to look at;
  // the models it listed are not thrown away with it.
  await fs.writeFile(path.join(dir, 'index.json'), '{"version": 1, "models": [')
  const again = new ModelStore({ dir, hf: store.hf })
  t.after(() => again.close())
  await again.ready()
  assert.ok(await exists(path.join(dir, 'index.json.bad')))
  const byId = Object.fromEntries(again.list().map((e) => [e.id, e]))
  assert.deepEqual(Object.keys(byId).sort(), [split.id, single.id].sort())
  for (const before of [split, single]) {
    const back = byId[before.id]
    // All but where it came from, which only the lost entry knew.
    assert.deepEqual({ ...back, repo: before.repo, revision: before.revision, addedAt: before.addedAt }, {
      ...before,
      files: before.files.map((f) => ({ ...f, path: base(f.path) }))
    })
    assert.equal(back.repo, null)
    assert.deepEqual(again.plan(before.id), plans[before.id])
    assert.ok(await exists(again.path(before.id)))
  }
  assert.equal(again.extraPath(single.id), path.join(dir, single.id, 'mmproj-Tiny-F16.gguf'))
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(index.models.map((m) => m.id).sort(), [split.id, single.id].sort())
  // A download that did not finish is still no model.
  const partial = path.join(dir, 'd'.repeat(64))
  await fs.mkdir(partial)
  await fs.writeFile(path.join(partial, base(UD[0])), ud[0])
  await fs.writeFile(path.join(partial, '.verified.json'), JSON.stringify({ [base(UD[0])]: { sha256: 'd'.repeat(64), bytes: ud[0].byteLength } }))
  await age(partial)
  const third = new ModelStore({ dir, hf: store.hf })
  await third.ready()
  assert.equal(third.list().length, 2)
  assert.equal(await exists(partial), false)
  await third.close()
})

test('a model another store on the folder saved over is found again', async (t) => {
  const { dir, store: node } = await setup(t)
  // The command line pulls a model while the node runs on the same folder.
  const cli = new ModelStore({ dir, hf: node.hf })
  const pulled = await cli.add({ repo: REPO, quant: 'Q8_0', vision: false })
  await cli.close()
  const own = await node.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))
  assert.deepEqual(index.models.map((m) => m.id), [own.id], 'the node saved over the pulled model')
  await node.close()
  await age(dir)
  const later = new ModelStore({ dir, hf: node.hf })
  t.after(() => later.close())
  await later.ready()
  assert.deepEqual(later.list().map((m) => m.alias).sort(), ['tiny:q4_0', 'tiny:q8_0'])
  assert.ok((await fs.readFile(later.path(pulled.id))).equals(q8))
})

test('a removed model whose files could not be deleted yet is not listed again', async (t) => {
  const { dir, store } = await setup(t)
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const folder = path.join(dir, entry.id)
  // As on Windows while llama.cpp still has the file open.
  const rm = fs.rm
  fs.rm = async (p, opts) => {
    if (p === folder) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' })
    return rm(p, opts)
  }
  try {
    assert.equal(await store.remove(entry.id), true)
  } finally {
    fs.rm = rm
  }
  assert.ok(await exists(path.join(folder, 'Tiny-Q4_0.gguf')))
  await age(folder)
  const again = new ModelStore({ dir, hf: store.hf })
  t.after(() => again.close())
  await again.ready()
  assert.deepEqual(again.list(), [])
  assert.equal(await exists(folder), false)
})

test('a leftover that cannot be deleted yet does not stop the store opening', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs a folder this user cannot write in' }, async (t) => {
  const { dir, store } = await setup(t)
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  await store.close()
  // As a file another program still holds open on Windows.
  const leftover = path.join(dir, 'e'.repeat(64))
  const inner = path.join(leftover, 'sub')
  await fs.mkdir(inner, { recursive: true })
  await fs.writeFile(path.join(inner, 'x.gguf'), 'x')
  await age(leftover)
  await fs.chmod(inner, 0o555)
  const logged = []
  const again = new ModelStore({ dir, hf: store.hf, log: (line) => logged.push(line) })
  t.after(() => again.close())
  try {
    await again.ready()
  } finally {
    await fs.chmod(inner, 0o755)
  }
  assert.deepEqual(again.list().map((e) => e.id), [entry.id])
  assert.ok(logged.some((l) => l.includes('Could not clean up')), logged.join('\n'))
  assert.ok(await exists(path.join(inner, 'x.gguf')), 'left for the next start')
})

test('a vision projector for an imported model is kept in the store', async (t) => {
  const { dir, store } = await setup(t)
  const outside = await tmpdir(t, 'peer-llm-import-')
  const file = path.join(outside, 'Tiny-Q4_0.gguf')
  await fs.writeFile(file, q4)
  const imported = await store.importFile(file)
  const entry = await store.add({ repo: REPO, files: ['Tiny-Q4_0.gguf', 'mmproj-Tiny-F16.gguf'] })
  assert.equal(entry.id, imported.id)
  assert.equal(entry.external, true)
  const inStore = path.join(dir, entry.id, 'mmproj-Tiny-F16.gguf')
  assert.deepEqual(entry.extras, [{ kind: 'mmproj', path: inStore, bytes: projector.byteLength, sha256: sha256(projector) }])
  assert.equal(store.extraPath(entry.id), inStore)
  assert.ok((await fs.readFile(inStore)).equals(projector))
  assert.equal(store.path(entry.id), file)
  const again = new ModelStore({ dir, hf: store.hf })
  t.after(() => again.close())
  await again.ready()
  assert.equal(again.extraPath(entry.id), inStore)

  // Removing the model leaves the person's file and takes the projector
  // the store downloaded for it.
  assert.equal(await store.remove(entry.id), true)
  assert.ok((await fs.readFile(file)).equals(q4))
  assert.equal(await exists(path.join(dir, entry.id)), false)
})

test('a projector asked for later takes the place of the one before', async (t) => {
  const { fake, store } = await setup(t)
  const first = await store.add({ repo: 'test-org/Vision-GGUF', files: ['Vision-Q4_0.gguf', 'mmproj-Vision-F16.gguf'] })
  const old = store.extraPath(first.id)
  assert.ok(await exists(old))
  const entry = await store.add({ repo: 'test-org/Vision-GGUF', files: ['Vision-Q4_0.gguf', 'mmproj-Vision-BF16.gguf'] })
  assert.equal(entry.id, first.id)
  assert.deepEqual(entry.extras, [{ kind: 'mmproj', path: 'mmproj-Vision-BF16.gguf', bytes: projBF16.byteLength, sha256: sha256(projBF16) }])
  assert.deepEqual(store.get(entry.id).extras, entry.extras)
  assert.equal(store.extraPath(entry.id), path.join(store.dir, entry.id, 'mmproj-Vision-BF16.gguf'))
  assert.ok((await fs.readFile(store.extraPath(entry.id))).equals(projBF16))
  assert.equal(await exists(old), false, 'the projector it replaced is deleted')
  assert.equal(gets(fake, 'Vision-Q4_0.gguf', 'test-org/Vision-GGUF').length, 1, 'the model is not fetched again')
  // The one it has now is no new download.
  const before = fake.requests({ server: 'cdn' }).length
  assert.deepEqual(await store.add({ repo: 'test-org/Vision-GGUF', files: ['Vision-Q4_0.gguf', 'mmproj-Vision-BF16.gguf'] }), entry)
  assert.equal(fake.requests({ server: 'cdn' }).length, before)
})

test('a model with the same first file but other weights does not pass for the one here', async (t) => {
  assert.equal(sha256(udFixed[0]), sha256(ud[0]), 'the metadata-only first files are the same')
  const { fake, store } = await setup(t)
  // While the first one is coming in, and once it is here.
  fake.options.delay = 10
  let started
  const downloading = new Promise((resolve) => { started = resolve })
  const pending = store.add({ repo: REPO, quant: 'UD-Q4_K_XL', vision: false }, { onprogress: (e) => e.received > 0 && started() })
  await downloading
  await assert.rejects(store.add({ repo: 'test-org/Fixed-GGUF', quant: 'UD-Q4_K_XL' }), (err) => err.code === 'ERR_CONFLICT' && /downloading now/.test(err.message))
  fake.options.delay = 0
  const entry = await pending
  const before = fake.requests({ server: 'cdn' }).length
  await assert.rejects(store.add({ repo: 'test-org/Fixed-GGUF', quant: 'UD-Q4_K_XL' }), (err) => err.code === 'ERR_CONFLICT' && err.message.includes(entry.alias))
  assert.equal(fake.requests({ server: 'cdn' }).length, before, 'nothing was downloaded')
  assert.deepEqual(store.list(), [entry])
  // Once the old one is gone, the new one comes.
  assert.equal(await store.remove(entry.id), true)
  const fixed = await store.add({ repo: 'test-org/Fixed-GGUF', quant: 'UD-Q4_K_XL' })
  assert.equal(fixed.id, entry.id)
  assert.deepEqual(fixed.files.map((f) => f.sha256), udFixed.map(sha256))
  assert.ok((await fs.readFile(path.join(store.dir, fixed.id, base(UD[2])))).equals(udFixed[2]))
})

test('a download whose headers count more files than came is refused and removed', async (t) => {
  const { dir, store } = await setup(t)
  await assert.rejects(store.add({ repo: 'test-org/Mis-GGUF', quant: 'Q4_K_M' }), (err) => err.code === 'ERR_GGUF' && /3 files/.test(err.message))
  assert.deepEqual(store.list(), [])
  assert.deepEqual(await fs.readdir(dir), [])
})

test('a model in more than 256 files keeps every one of them across a restart', async (t) => {
  const { dir, store } = await setup(t)
  const outside = await tmpdir(t, 'peer-llm-import-')
  const count = 257
  const parts = buildSplitModel({ name: 'Wide', blocks: 86, embedding: 32, ff: 32, vocab: 8, fileType: 15, seed: 23 }, count)
  const name = (i) => path.join(outside, `Wide-Q4_K_M-${String(i + 1).padStart(5, '0')}-of-${String(count).padStart(5, '0')}.gguf`)
  for (const [i, data] of parts.entries()) await fs.writeFile(name(i), data)
  const entry = await store.importFile(name(0))
  assert.equal(entry.files.length, count)
  assert.equal(store.plan(entry.id).complete, true)
  const again = new ModelStore({ dir, hf: store.hf })
  t.after(() => again.close())
  await again.ready()
  assert.deepEqual(again.get(entry.id), entry)
  assert.equal(again.plan(entry.id).complete, true)
})

test('a new entry is the entry the next start reads back', async (t) => {
  const { dir, store } = await setup(t)
  const entry = await store.add({ repo: 'test-org/Long-GGUF', files: [LONG] })
  assert.ok(entry.quant.length <= 32, entry.quant)
  const again = new ModelStore({ dir, hf: store.hf })
  t.after(() => again.close())
  await again.ready()
  assert.deepEqual(again.get(entry.id), entry)
})

test('a listener that throws fails no download and no removal', async (t) => {
  const logged = []
  const { store } = await setup(t, { store: { log: (line) => logged.push(line) } })
  for (const name of ['progress', 'added', 'removed']) store.on(name, () => { throw new Error('the channel is closed') })
  const entry = await store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  assert.ok((await fs.readFile(store.path(entry.id))).equals(q4))
  assert.deepEqual(store.list(), [entry])
  assert.equal(await store.remove(entry.id), true)
  assert.deepEqual(store.list(), [])
  for (const name of ['progress', 'added', 'removed']) assert.ok(logged.some((l) => l.includes(`${name} listener failed`)), name)
})

test('closing the store stops an import that is still hashing', async (t) => {
  const { store } = await setup(t)
  const outside = await tmpdir(t, 'peer-llm-import-')
  const file = path.join(outside, 'Big-Q4_0.gguf')
  await fs.writeFile(file, q4)
  // A real header, then 64 MiB of nothing (a sparse file) to hash.
  await fs.truncate(file, 64 * 1024 * 1024)
  let closing = null
  const pending = store.importFile(file, { onprogress: (e) => { if (e.received > 0 && !closing) closing = store.close() } })
  await assert.rejects(pending, { code: 'ERR_ABORTED' })
  assert.ok(closing, 'it closed while hashing')
  await closing
  assert.deepEqual(store.list(), [])
})

test('an add that wants a projector gets it, though another add started the download', async (t) => {
  // A listing that waits until the test lets it through.
  class Gated extends HFClient {
    gates = []
    async tree (...args) {
      const files = await super.tree(...args)
      await new Promise((resolve) => this.gates.push(resolve))
      return files
    }
  }
  const { fake, dir } = await setup(t)
  const hf = new Gated({ endpoint: fake.endpoint })
  const store = new ModelStore({ dir: path.join(dir, 'gated'), hf, retryDelay: 10 })
  t.after(() => store.close())
  // Slow enough that the first download is still coming in when the other
  // two have their listings.
  fake.options.delay = 50
  const controller = new AbortController()
  let started
  const downloading = new Promise((resolve) => { started = resolve })
  const first = store.add({ repo: REPO, quant: 'Q4_0', vision: false }, { signal: controller.signal, onprogress: (e) => e.received > 0 && started() })
  await until(() => hf.gates.length === 1)
  hf.gates.shift()()
  await downloading
  const plain = store.add({ repo: REPO, quant: 'Q4_0', vision: false })
  const withProjector = store.add({ repo: REPO, files: ['Tiny-Q4_0.gguf', 'mmproj-Tiny-F16.gguf'] })
  await until(() => hf.gates.length === 2)
  // Both find the first download let go of and still on its way down; the
  // plain add starts the next one, and the other joins it.
  controller.abort()
  for (const open of hf.gates.splice(0)) open()
  fake.options.delay = 0
  await assert.rejects(first, { code: 'ERR_ABORTED' })
  const [a, b] = await Promise.all([plain, withProjector])
  assert.equal(a.id, b.id)
  assert.deepEqual(a.extras, [])
  assert.deepEqual(b.extras.map((x) => x.path), ['mmproj-Tiny-F16.gguf'])
  assert.deepEqual(store.get(b.id).extras, b.extras)
})

test('a server that ignores Range and keeps breaking off is given up on', async (t) => {
  const { fake, store } = await setup(t)
  fake.options.ignoreRange = true
  // Cut at 300 kB and 600 kB by turns. Every try starts over from the first
  // byte, so after two none gets further than one before it.
  let n = 0
  const download = store.hf.download.bind(store.hf)
  store.hf.download = (repo, file, opts) => {
    fake.cutOnce(repo, file, n++ % 2 ? 600_000 : 300_000)
    return download(repo, file, opts)
  }
  const err = await store.add({ repo: REPO, quant: 'Q4_0', vision: false }).catch((e) => e)
  assert.equal(err.code, 'ERR_NETWORK')
  // Two tries that went further than any before, then the 5 retries.
  assert.equal(gets(fake, 'Tiny-Q4_0.gguf').length, 7)
  assert.deepEqual(store.list(), [])
})

test('a part file that cannot be made lets go of the connection', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs a folder this user cannot write in' }, async (t) => {
  const { fake, dir, store } = await setup(t)
  // The server sends part of the file and holds the rest, as a large one is
  // still coming in. A small file sent whole could reach the client first,
  // and its connection then waits for the next request, as it should.
  fake.stallOnce(REPO, 'Tiny-Q4_0.gguf', 64 * 1024)
  const folder = path.join(dir, sha256(q4))
  await fs.mkdir(folder)
  await fs.chmod(folder, 0o555)
  try {
    await assert.rejects(store.add({ repo: REPO, quant: 'Q4_0', vision: false }), { code: 'EACCES' })
  } finally {
    await fs.chmod(folder, 0o755)
  }
  assert.equal(gets(fake, 'Tiny-Q4_0.gguf').length, 1, 'the server answered')
  for (let i = 0; i < 100 && fake.openFor(REPO, 'Tiny-Q4_0.gguf') > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(fake.openFor(REPO, 'Tiny-Q4_0.gguf'), 0)
})

test('a node follows its store: a model added or removed is advertised, and a removed one stops running', async () => {
  const store = new EventEmitter()
  const forgotten = []
  let broadcasts = 0
  followStore(store, { engine: { forget: async (id) => { forgotten.push(id) } }, mesh: { _broadcastSoon: () => { broadcasts++ } } })
  store.emit('added', { id: 'a'.repeat(64) })
  store.emit('removed', { id: 'b'.repeat(64) })
  store.emit('removed', null)
  assert.equal(broadcasts, 3)
  assert.deepEqual(forgotten, ['b'.repeat(64)])
  // An engine that fails to stop it, or has no forget, breaks nothing.
  const quiet = new EventEmitter()
  followStore(quiet, { engine: { forget: async () => { throw new Error('busy') } }, mesh: {} })
  quiet.emit('removed', { id: 'c'.repeat(64) })
  followStore(quiet, { engine: {}, mesh: {} })
  quiet.emit('removed', { id: 'd'.repeat(64) })
  await new Promise((resolve) => setImmediate(resolve))
})
