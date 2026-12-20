import test from 'node:test'
import assert from 'node:assert/strict'
import { HFClient, groupFiles, pickGuesser, pickProjector } from '../lib/node/models/hf.js'
import { parseGGUF, modelPlan } from '../lib/gguf.js'
import { startFakeHF, buildModel, buildSplitModel, buildGGUF, modelTensors, sha256 } from './helpers/fake-hf.js'

const tiny = buildModel({ name: 'Tiny', blocks: 2, fileType: 2, seed: 1 })
const tinyQ8 = buildModel({ name: 'Tiny', blocks: 2, fileType: 7, seed: 2 })
const shards = buildSplitModel({ name: 'Tiny', blocks: 4, fileType: 15, seed: 3 }, 2)
// A vocabulary this long puts the header past the first 2 MiB read.
const big = buildModel({ name: 'Big', blocks: 2, tokens: 200_000, seed: 4 })
const projector = buildGGUF({ metadata: { 'general.architecture': 'clip' }, tensors: modelTensors({ blocks: 1 }), seed: 5 })

function repos () {
  return {
    'test-org/Tiny-GGUF': {
      downloads: 500,
      likes: 7,
      lastModified: '2026-10-19T15:35:39.000Z',
      tags: ['gguf', 'llama.cpp'],
      pipeline: 'text-generation',
      gguf: { total: 123456, architecture: 'llama', context_length: 4096, chat_template: '{{ messages }}' },
      cardData: { license: 'apache-2.0', pipeline_tag: 'text-generation' },
      files: [
        { path: 'Tiny-Q4_0.gguf', data: tiny },
        { path: 'Tiny-Q8_0.gguf', data: tinyQ8 },
        { path: 'Q4_K_M/Tiny-Q4_K_M-00002-of-00002.gguf', data: shards[1] },
        { path: 'Q4_K_M/Tiny-Q4_K_M-00001-of-00002.gguf', data: shards[0] },
        { path: 'Tiny-IQ2_XXS-00001-of-00003.gguf', data: tiny },
        { path: 'mmproj-Tiny-F16.gguf', data: projector },
        { path: 'mtp-Tiny-Q4_0.gguf', data: projector },
        { path: 'imatrix.gguf', data: Buffer.from('not a model') }
      ]
    },
    'test-org/Big-Header-GGUF': { downloads: 50, files: [{ path: 'Big-Q4_0.gguf', data: big }] },
    'other/Tiny-Chat-GGUF': { downloads: 900, likes: 1, files: [{ path: 'chat-Q4_0.gguf', data: tiny }] },
    'test-org/Gated-GGUF': { downloads: 1, gated: true, files: [{ path: 'Gated-Q4_0.gguf', data: tiny }] }
  }
}

async function setup (t, opts = {}) {
  const fake = await startFakeHF({ repos: repos(), ...opts })
  t.after(() => fake.close())
  const hf = new HFClient({ endpoint: fake.endpoint, timeout: 5000, idleTimeout: 2000, ...opts.client })
  return { fake, hf }
}

test('search parses results and drops what it cannot use', async (t) => {
  const { fake, hf } = await setup(t, {
    searchExtra: [
      { id: '../../etc/passwd', downloads: 5 },
      { id: 'ok/Odd-Types-GGUF', downloads: -3, likes: 'many', lastModified: 'yesterday', tags: ['gguf', 7, { x: 1 }], pipeline_tag: 42 },
      null,
      'junk'
    ]
  })
  const results = await hf.search('tiny', { limit: 10 })
  assert.deepEqual(results.map((r) => r.repo), ['other/Tiny-Chat-GGUF', 'test-org/Tiny-GGUF', 'ok/Odd-Types-GGUF'])
  assert.deepEqual(results[1], {
    repo: 'test-org/Tiny-GGUF',
    downloads: 500,
    likes: 7,
    updated: '2026-10-19T15:35:39.000Z',
    tags: ['gguf', 'llama.cpp'],
    pipeline: 'text-generation',
    gated: false
  })
  assert.deepEqual(results[2], { repo: 'ok/Odd-Types-GGUF', downloads: 0, likes: 0, updated: null, tags: ['gguf'], pipeline: null, gated: false })

  const [req] = fake.requests({ path: '/api/models' })
  const params = new URLSearchParams(req.search)
  assert.equal(params.get('search'), 'tiny')
  assert.equal(params.get('filter'), 'gguf')
  assert.equal(params.get('sort'), 'downloads')
  assert.equal(params.get('direction'), '-1')
  assert.equal(params.get('limit'), '10')
  assert.ok(params.getAll('expand[]').includes('lastModified'))

  const one = await hf.search('', { limit: 1, sort: 'likes' })
  assert.equal(one.length, 1)
  const last = new URLSearchParams(fake.requests({ path: '/api/models' }).at(-1).search)
  assert.equal(last.get('sort'), 'likes')
  assert.equal(last.has('search'), false)
})

test('files groups quantizations, split shards and extras', async (t) => {
  const { hf } = await setup(t)
  const { quants, extras } = await hf.files('test-org/Tiny-GGUF')
  const byQuant = Object.fromEntries(quants.map((q) => [q.quant, q]))
  assert.deepEqual(Object.keys(byQuant).sort(), ['IQ2_XXS', 'Q4_0', 'Q4_K_M', 'Q8_0'])

  assert.deepEqual(byQuant.Q4_0, {
    quant: 'Q4_0',
    name: 'Tiny-Q4_0',
    files: [{ path: 'Tiny-Q4_0.gguf', bytes: tiny.byteLength, sha256: sha256(tiny) }],
    bytes: tiny.byteLength,
    shards: 1,
    complete: true
  })
  const split = byQuant.Q4_K_M
  assert.equal(split.shards, 2)
  assert.equal(split.complete, true)
  assert.deepEqual(split.files.map((f) => f.path), ['Q4_K_M/Tiny-Q4_K_M-00001-of-00002.gguf', 'Q4_K_M/Tiny-Q4_K_M-00002-of-00002.gguf'])
  assert.equal(split.bytes, shards[0].byteLength + shards[1].byteLength)
  assert.equal(split.files[0].sha256, sha256(shards[0]))
  // One shard of three is not a model yet.
  assert.equal(byQuant.IQ2_XXS.complete, false)
  assert.equal(byQuant.IQ2_XXS.shards, 3)

  assert.deepEqual(extras.mmproj.map((x) => [x.path, x.quant]), [['mmproj-Tiny-F16.gguf', 'F16']])
  assert.deepEqual(extras.mtp.map((x) => [x.path, x.quant]), [['mtp-Tiny-Q4_0.gguf', 'Q4_0']])
  const all = [...quants.flatMap((q) => q.files), ...extras.mmproj, ...extras.mtp].map((f) => f.path)
  assert.ok(!all.includes('imatrix.gguf'))
  assert.ok(!all.includes('README.md'))
  // Smallest first.
  assert.deepEqual(quants.map((q) => q.bytes), quants.map((q) => q.bytes).slice().sort((a, b) => a - b))
})

test('tree follows pagination and ignores unsafe paths', async (t) => {
  const { hf } = await setup(t, { pageSize: 3 })
  const files = await hf.tree('test-org/Tiny-GGUF')
  assert.equal(files.length, 8)
  assert.ok(files.every((f) => f.path.endsWith('.gguf')))

  const listing = [
    { type: 'file', path: '../evil.gguf', size: 10, lfs: { oid: 'a'.repeat(64) } },
    { type: 'file', path: '/abs.gguf', size: 10 },
    { type: 'file', path: 'win\\dows.gguf', size: 10 },
    { type: 'file', path: 'ok.gguf', size: -1 },
    { type: 'file', path: 'fine-Q4_0.gguf', size: 10, lfs: { oid: 'NOT-HEX' } },
    { type: 'directory', path: 'sub', size: 0 }
  ]
  const fetch = async () => new Response(JSON.stringify(listing), { headers: { 'content-type': 'application/json' } })
  const files2 = await new HFClient({ endpoint: 'https://hub.test', fetch }).tree('a/b')
  assert.deepEqual(files2, [{ path: 'fine-Q4_0.gguf', bytes: 10, sha256: null }])
  assert.deepEqual(groupFiles(files2).quants.map((q) => q.quant), ['Q4_0'])
})

test('info reads the Hub metadata', async (t) => {
  const { hf } = await setup(t)
  assert.deepEqual(await hf.info('test-org/Tiny-GGUF'), {
    architecture: 'llama',
    parameters: 123456,
    contextLength: 4096,
    license: 'apache-2.0',
    pipeline: 'text-generation',
    chatTemplate: true
  })
  assert.deepEqual(await hf.info('test-org/Big-Header-GGUF'), {
    architecture: null, parameters: null, contextLength: null, license: null, pipeline: null, chatTemplate: false
  })
})

test('resolve URLs, and refusing paths outside the repo', async () => {
  const hf = new HFClient()
  assert.equal(hf.resolveUrl('ggml-org/Qwen3.5-0.8B-GGUF', 'Qwen3.5-0.8B-Q4_0.gguf'), 'https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_0.gguf')
  assert.equal(hf.resolveUrl('a/b', 'Q4 K/x y.gguf', 'refs/pr/1'), 'https://huggingface.co/a/b/resolve/refs%2Fpr%2F1/Q4%20K/x%20y.gguf')
  for (const bad of ['../x.gguf', 'a/../../x.gguf', '/etc/x.gguf', 'a\\x.gguf', 'x.bin', '']) {
    assert.throws(() => hf.resolveUrl('a/b', bad), { code: 'ERR_BAD_PATH' }, bad)
  }
  assert.throws(() => hf.resolveUrl('../b', 'x.gguf'), { code: 'ERR_BAD_REPO' })
  assert.throws(() => hf.resolveUrl('a/b', 'x.gguf', '../main'), { code: 'ERR_BAD_REVISION' })
  await assert.rejects(hf.header('a/b', '../../x.gguf'), { code: 'ERR_BAD_PATH' })
  await assert.rejects(hf.files('not a repo'), { code: 'ERR_BAD_REPO' })
})

test('header reads a large GGUF header with Range requests, not the file', async (t) => {
  const { fake, hf } = await setup(t)
  const header = await hf.header('test-org/Big-Header-GGUF', 'Big-Q4_0.gguf')
  const local = parseGGUF(big, { fileSize: big.byteLength })
  assert.equal(header.headerBytes, local.headerBytes)
  assert.ok(header.headerBytes > 2 * 1024 * 1024, 'the header is larger than the first read')
  assert.equal(header.metadata['general.name'], 'Big')
  assert.deepEqual(header.tensors.map((x) => x.bytes), local.tensors.map((x) => x.bytes))

  const reads = fake.requests({ server: 'cdn' })
  assert.ok(reads.length >= 2, 'the read grew')
  assert.ok(reads.every((r) => /^bytes=\d+-\d+$/.test(r.range)), 'every read is a Range request')
  const fetched = reads.reduce((n, r) => {
    const [a, b] = r.range.slice(6).split('-').map(Number)
    return n + Math.min(b + 1, big.byteLength) - a
  }, 0)
  assert.ok(fetched < header.dataOffset + 2 * 1024 * 1024, `fetched ${fetched} bytes`)

  // With the size known up front, the plan matches the local file's.
  const plan = await hf.plan('test-org/Big-Header-GGUF', [{ path: 'Big-Q4_0.gguf', bytes: big.byteLength }])
  assert.deepEqual(plan, modelPlan([local]))
})

test('plan reads every shard of a split model', async (t) => {
  const { hf } = await setup(t)
  const { quants } = await hf.files('test-org/Tiny-GGUF')
  const group = quants.find((q) => q.quant === 'Q4_K_M')
  const plan = await hf.plan('test-org/Tiny-GGUF', group)
  const local = modelPlan(shards.map((s) => parseGGUF(s, { fileSize: s.byteLength })))
  assert.deepEqual(plan, local)
  assert.equal(plan.blockCount, 4)
  assert.equal(plan.splitCount, 2)
  assert.equal(plan.complete, true)
  assert.equal(plan.quant, 'Q4_K_M')
})

test('a server that ignores Range still gives the header', async (t) => {
  const { fake, hf } = await setup(t)
  fake.options.ignoreRange = true
  const header = await hf.header('test-org/Big-Header-GGUF', 'Big-Q4_0.gguf', { size: big.byteLength })
  assert.equal(header.metadata['general.name'], 'Big')
})

test('a header that claims hundreds of megabytes is refused, not fetched', async () => {
  // 30 million strings: at least 240 MB of header in a 1 GiB file.
  const head = Buffer.alloc(64)
  let o = head.writeUInt32LE(0x46554747, 0)
  o = head.writeUInt32LE(3, o)
  o = head.writeBigUInt64LE(0n, o)
  o = head.writeBigUInt64LE(1n, o)
  o = head.writeBigUInt64LE(3n, o)
  o += head.write('big', o)
  o = head.writeUInt32LE(9, o)
  o = head.writeUInt32LE(8, o)
  head.writeBigUInt64LE(30_000_000n, o)
  const size = 1024 ** 3
  let asked = 0
  const fetch = async (url, init) => {
    const [a, b] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range).slice(1).map(Number)
    asked += b + 1 - a
    const body = Buffer.alloc(b + 1 - a)
    if (a === 0) head.copy(body)
    return new Response(body, { status: 206, headers: { 'content-range': `bytes ${a}-${b}/${size}` } })
  }
  const hf = new HFClient({ endpoint: 'https://hub.test', fetch })
  await assert.rejects(hf.header('a/b', 'm.gguf', { size }), { code: 'ERR_GGUF' })
  assert.ok(asked <= 2 * 1024 * 1024, `asked for ${asked} bytes`)
})

test('the token goes to the Hub and never to the CDN', async (t) => {
  const { fake } = await setup(t, { token: 'hf_secret' })
  const hf = new HFClient({ endpoint: fake.endpoint, token: 'hf_secret' })
  await hf.files('test-org/Gated-GGUF')
  await hf.header('test-org/Gated-GGUF', 'Gated-Q4_0.gguf')
  const hub = fake.requests({ server: 'hub' })
  const cdn = fake.requests({ server: 'cdn' })
  assert.ok(hub.length >= 2 && cdn.length >= 1)
  assert.ok(hub.every((r) => r.authorization === 'Bearer hf_secret'))
  assert.ok(cdn.every((r) => r.authorization === null))

  const anonymous = new HFClient({ endpoint: fake.endpoint })
  await assert.rejects(anonymous.header('test-org/Gated-GGUF', 'Gated-Q4_0.gguf'), { code: 'ERR_HF_GATED', status: 401 })
})

test('Hub errors become clear errors', async (t) => {
  const { hf } = await setup(t)
  await assert.rejects(hf.files('test-org/Missing-GGUF'), { code: 'ERR_HF_AUTH', status: 401 })
  await assert.rejects(hf.files('test-org/Tiny-GGUF', { revision: 'nope' }), { code: 'ERR_HF_NOT_FOUND', hfCode: 'RevisionNotFound' })
  await assert.rejects(hf.header('test-org/Tiny-GGUF', 'Missing-Q4_0.gguf'), { code: 'ERR_HF_NOT_FOUND', hfCode: 'EntryNotFound' })
  // An answer with no body at all is a bad answer, not a crash.
  const empty = new HFClient({ endpoint: 'https://hub.test', fetch: async () => new Response(null, { status: 204 }) })
  await assert.rejects(empty.search('x'), { code: 'ERR_HF_BAD_ANSWER' })
  await assert.rejects(empty.files('a/b'), { code: 'ERR_HF_BAD_ANSWER' })
})

test('timeouts, stalls and aborts', async (t) => {
  // An answer that never comes.
  const never = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const slow = new HFClient({ endpoint: 'https://hub.test', fetch: never, timeout: 50 })
  await assert.rejects(slow.info('a/b'), { code: 'ERR_TIMEOUT' })

  const controller = new AbortController()
  const pending = new HFClient({ endpoint: 'https://hub.test', fetch: never }).info('a/b', { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { code: 'ERR_ABORTED', name: 'AbortError' })

  // A body that stops halfway.
  const { fake } = await setup(t)
  fake.stallOnce('test-org/Big-Header-GGUF', 'Big-Q4_0.gguf', 100_000)
  const hf = new HFClient({ endpoint: fake.endpoint, idleTimeout: 100 })
  const started = Date.now()
  await assert.rejects(hf.header('test-org/Big-Header-GGUF', 'Big-Q4_0.gguf'), { code: 'ERR_TIMEOUT' })
  assert.ok(Date.now() - started < 2000)
})

test('redirects: followed by hand, never downgraded to http, never endless', async () => {
  const seen = []
  const fetch = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization || null, redirect: init.redirect })
    if (url.startsWith('https://hub.test/a/b/resolve/')) return new Response(null, { status: 302, headers: { location: 'http://cdn.test/file' } })
    return new Response('x')
  }
  const hf = new HFClient({ endpoint: 'https://hub.test', token: 't', fetch })
  await assert.rejects(hf.range('a/b', 'm.gguf', 0, 10), { code: 'ERR_HF_REDIRECT' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].redirect, 'manual')
  assert.equal(seen[0].auth, 'Bearer t')

  const loop = async (url) => new Response(null, { status: 302, headers: { location: url } })
  await assert.rejects(new HFClient({ endpoint: 'https://hub.test', fetch: loop }).info('a/b'), /too many times/)
})

test('groups unsloth-style repos: a folder per quantization, UD names, many shards', () => {
  const sha = (n) => n.toString(16).padStart(64, '0')
  const listing = []
  let n = 1
  // As in unsloth/Kimi-K3-GGUF: a 7 MB first file with the metadata alone,
  // then files of about 49 GB.
  const add = (folder, count, size) => {
    for (let i = 1; i <= count; i++) {
      const shard = `${String(i).padStart(5, '0')}-of-${String(count).padStart(5, '0')}`
      listing.push({ path: `${folder}/Kimi-K3-${folder}-${shard}.gguf`, bytes: i === 1 ? 6934144 : size, sha256: sha(n++) })
    }
  }
  add('UD-Q4_K_XL', 32, 49024073184)
  add('UD-Q1_0', 11, 48704075008)
  add('UD-TQ1_0', 12, 47000000000)
  add('UD-IQ1_M', 15, 48284490176)
  listing.push({ path: 'mmproj-BF16.gguf', bytes: 904449056, sha256: sha(n++) })
  listing.push({ path: 'mmproj-F16.gguf', bytes: 903244832, sha256: sha(n++) })
  // Only the folder names the quantization here.
  listing.push({ path: 'BF16/Plain-00001-of-00002.gguf', bytes: 10, sha256: sha(n++) })
  listing.push({ path: 'BF16/Plain-00002-of-00002.gguf', bytes: 10, sha256: sha(n++) })
  // Grouping must not lean on the listing order.
  listing.reverse()

  const { quants, extras } = groupFiles(listing)
  const by = Object.fromEntries(quants.map((q) => [q.quant, q]))
  assert.deepEqual(Object.keys(by).sort(), ['BF16', 'UD-IQ1_M', 'UD-Q1_0', 'UD-Q4_K_XL', 'UD-TQ1_0'])
  const q4 = by['UD-Q4_K_XL']
  assert.equal(q4.name, 'Kimi-K3-UD-Q4_K_XL')
  assert.equal(q4.shards, 32)
  assert.equal(q4.complete, true)
  assert.deepEqual(q4.files.map((f) => f.path), Array.from({ length: 32 }, (_, i) => `UD-Q4_K_XL/Kimi-K3-UD-Q4_K_XL-${String(i + 1).padStart(5, '0')}-of-00032.gguf`))
  assert.equal(q4.bytes, 6934144 + 31 * 49024073184)
  assert.equal(by['UD-Q1_0'].shards, 11)
  assert.equal(by['UD-TQ1_0'].shards, 12)
  assert.equal(by.BF16.name, 'Plain')
  assert.deepEqual(extras.mmproj.map((x) => [x.path, x.quant]), [['mmproj-F16.gguf', 'F16'], ['mmproj-BF16.gguf', 'BF16']])

  // A missing shard leaves the quantization incomplete.
  const gap = groupFiles(listing.filter((f) => !f.path.includes('UD-Q1_0-00007')))
  assert.equal(gap.quants.find((q) => q.quant === 'UD-Q1_0').complete, false)
  assert.equal(gap.quants.find((q) => q.quant === 'UD-Q4_K_XL').complete, true)
})

function uncompressed (request) {
  return /^identity(, ?identity)*$/.test(request.encoding || '')
}

// 32 shards like a large unsloth model: the first holds only the metadata,
// the rest hold the tensors.
function manyShards () {
  const shards = buildSplitModel({ name: 'Many', blocks: 31, ff: 4096, fileType: 15, seed: 21, tokens: 2000 }, 32, { firstEmpty: true })
  return shards.map((data, i) => ({ path: `UD-Q4_K_XL/Many-UD-Q4_K_XL-${String(i + 1).padStart(5, '0')}-of-00032.gguf`, data }))
}

test('plan reads the header of every one of 32 shards, a small read each', async (t) => {
  const files = manyShards()
  const fake = await startFakeHF({ repos: { 'test-org/Many-GGUF': { files } } })
  t.after(() => fake.close())
  const hf = new HFClient({ endpoint: fake.endpoint })
  const { quants } = await hf.files('test-org/Many-GGUF')
  assert.equal(quants.length, 1)
  assert.equal(quants[0].quant, 'UD-Q4_K_XL')
  assert.equal(quants[0].shards, 32)

  const plan = await hf.plan('test-org/Many-GGUF', quants[0])
  assert.deepEqual(plan, modelPlan(files.map((f) => parseGGUF(f.data, { fileSize: f.data.byteLength }))))
  assert.equal(plan.complete, true)
  assert.equal(plan.splitCount, 32)
  assert.equal(plan.blockCount, 31)

  const reads = fake.requests({ server: 'cdn' })
  assert.equal(reads.length, 32, 'one read per shard')
  assert.ok(reads.every((r) => uncompressed(r)), 'ranges are asked for uncompressed')
  let large = 0
  for (const [i, f] of files.entries()) {
    const own = reads.filter((r) => r.path === `/cdn/${encodeURIComponent(`test-org/Many-GGUF/${f.path}`)}`)
    assert.equal(own.length, 1, f.path)
    const [a, b] = own[0].range.slice(6).split('-').map(Number)
    assert.equal(a, 0)
    if (i === 0) continue
    // No vocabulary past the first shard, so 256 KiB covers each header.
    assert.ok(b + 1 <= 256 * 1024, `${f.path}: read ${b + 1} bytes`)
    if (f.data.byteLength > 256 * 1024) large++
  }
  assert.ok(large >= 29, `${large} shards larger than one read`)
})

test('a shard that cannot be read stops the plan, and so does an abort', async (t) => {
  const files = manyShards()
  const fake = await startFakeHF({ repos: { 'test-org/Many-GGUF': { files } } })
  t.after(() => fake.close())
  const hf = new HFClient({ endpoint: fake.endpoint })
  const { quants } = await hf.files('test-org/Many-GGUF')

  // Shard 6 goes away after the listing.
  fake.repos['test-org/Many-GGUF'].files.splice(5, 1)
  const err = await hf.plan('test-org/Many-GGUF', quants[0]).catch((e) => e)
  assert.equal(err.code, 'ERR_HF_NOT_FOUND')
  const resolves = fake.requests({ server: 'hub' }).filter((r) => r.path.includes('/resolve/'))
  assert.ok(resolves.length < 20, `${resolves.length} reads started`)

  const controller = new AbortController()
  const pending = hf.plan('test-org/Many-GGUF', quants[0], { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { code: 'ERR_ABORTED', name: 'AbortError' })
  await assert.rejects(hf.plan('test-org/Many-GGUF', []), { code: 'ERR_BAD_PATH' })
  await assert.rejects(hf.plan('test-org/Many-GGUF', ['../x.gguf']), { code: 'ERR_BAD_PATH' })
})

test('a download whose file changed size since the listing fails', async (t) => {
  const { fake, hf } = await setup(t)
  await assert.rejects(hf.download('test-org/Tiny-GGUF', 'Tiny-Q4_0.gguf', { size: tiny.byteLength + 1 }), { code: 'ERR_SIZE' })
  await assert.rejects(hf.download('test-org/Tiny-GGUF', 'Tiny-Q4_0.gguf', { start: 10, size: tiny.byteLength - 1 }), { code: 'ERR_SIZE' })
  // Past the end of a file that shrank.
  await assert.rejects(hf.download('test-org/Tiny-GGUF', 'Tiny-Q4_0.gguf', { start: tiny.byteLength + 5, size: tiny.byteLength + 10 }), { code: 'ERR_SIZE' })
  const ok = await hf.download('test-org/Tiny-GGUF', 'Tiny-Q4_0.gguf', { start: 100, size: tiny.byteLength })
  assert.equal(ok.status, 206)
  assert.equal(ok.total, tiny.byteLength)
  const parts = []
  for await (const chunk of ok.chunks) parts.push(chunk)
  assert.ok(Buffer.concat(parts).equals(tiny.subarray(100)))
  const whole = (await hf.download('test-org/Tiny-GGUF', 'Tiny-Q4_0.gguf')).chunks[Symbol.asyncIterator]()
  assert.ok((await whole.next()).value.byteLength > 0)
  await whole.return()
  assert.ok(fake.requests({ server: 'cdn' }).every((r) => uncompressed(r)))
})

test('pickProjector: F16, then Q8_0, BF16 and F32, then the smallest', () => {
  const f = (path, bytes) => ({ path, bytes, sha256: 'a'.repeat(64), quant: groupFiles([{ path, bytes }]).extras.mmproj[0].quant })
  const unsloth = [f('mmproj-BF16.gguf', 198), f('mmproj-F16.gguf', 195), f('mmproj-F32.gguf', 384)]
  assert.deepEqual(pickProjector(unsloth), { path: 'mmproj-F16.gguf', bytes: 195, sha256: 'a'.repeat(64) })
  // ggml-org ships BF16 and Q8_0: Q8_0 runs on every backend and is smaller.
  assert.equal(pickProjector([f('mmproj-Model-BF16.gguf', 931), f('mmproj-Model-Q8_0.gguf', 629)]).path, 'mmproj-Model-Q8_0.gguf')
  // Names in any case.
  assert.equal(pickProjector([f('mmproj-SmolVLM-f16.gguf', 181), f('mmproj-SmolVLM-Q8_0.gguf', 99)]).path, 'mmproj-SmolVLM-f16.gguf')
  assert.equal(pickProjector([f('mmproj-Model-BF16.gguf', 931), f('mmproj-Model-F32.gguf', 1800)]).path, 'mmproj-Model-BF16.gguf')
  // No label it knows: the smallest.
  assert.equal(pickProjector([{ path: 'mmproj-b.gguf', bytes: 9 }, { path: 'mmproj-a.gguf', bytes: 5 }]).path, 'mmproj-a.gguf')
  assert.equal(pickProjector([]), null)
  assert.equal(pickProjector(null), null)
  assert.equal(pickProjector([{ path: 'mmproj-a.gguf', bytes: 0 }, { bytes: 9 }]), null)
})

test('pickGuesser: a DSpark guesser comes along, Q8_0 first, then the smallest', () => {
  const { extras } = groupFiles([
    { path: 'UD-Q4_K_XL/DeepSeek-V4-Flash-0731-UD-Q4_K_XL-00001-of-00002.gguf', bytes: 10 },
    { path: 'UD-Q4_K_XL/DeepSeek-V4-Flash-0731-UD-Q4_K_XL-00002-of-00002.gguf', bytes: 20 },
    { path: 'dspark/dspark-DeepSeek-V4-Flash-0731-BF16.gguf', bytes: 113 },
    { path: 'dspark-DeepSeek-V4-Flash-0731-Q8_0.gguf', bytes: 109 }
  ])
  assert.equal(extras.dspark.length, 2)
  assert.equal(pickGuesser(extras.dspark).path, 'dspark-DeepSeek-V4-Flash-0731-Q8_0.gguf')
  assert.equal(pickGuesser([{ path: 'dspark-x-BF16.gguf', bytes: 9 }, { path: 'dspark-x-F16.gguf', bytes: 7 }]).path, 'dspark-x-F16.gguf')
  assert.equal(pickGuesser([]), null)
  assert.equal(pickGuesser([{ path: 'dspark-x.gguf', bytes: 0 }]), null)
})
