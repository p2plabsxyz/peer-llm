// Against the real Hugging Face Hub. Skipped unless PEER_LLM_LIVE_HF=1. Reads
// JSON listings and GGUF headers, never a model's weights: about 11 MB for
// Qwen3.5 0.8B and 15 MB for the 32 headers of a 1.5 TB Kimi K3.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { HFClient, groupFiles, pickProjector } from '../lib/node/models/hf.js'
import { STARTERS } from '../lib/node/models/store.js'
import { readGGUF, modelPlan } from '../lib/gguf.js'

const skip = process.env.PEER_LLM_LIVE_HF !== '1' && 'set PEER_LLM_LIVE_HF=1 to run against huggingface.co'
const REPO = 'ggml-org/Qwen3.5-0.8B-GGUF'
const SHA256 = '57d1997790d1744fba5b40a7317df71ea5e2acee28c47e78f0cce39c0703f8cf'
const KIMI = 'unsloth/Kimi-K3-GGUF'
const MiB = 1024 * 1024

// A client that counts the bytes of the ranges it reads, so a test can tell
// a header read from a download. Redirects carry the Range too; only the
// answer with the bytes counts.
function counting () {
  const asked = []
  const fetch = async (url, init) => {
    const res = await globalThis.fetch(url, init)
    const range = init.headers?.range
    if (range && (res.status === 206 || res.status === 200)) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)
      asked.push(m ? Number(m[2]) + 1 - Number(m[1]) : Infinity)
    }
    return res
  }
  return { hf: new HFClient({ token: process.env.HF_TOKEN || null, fetch }), asked }
}

test('live: search, list and plan a model from its header alone', { skip }, async (t) => {
  const { hf, asked } = counting()
  const results = await hf.search('Qwen3.5-0.8B', { limit: 50 })
  assert.ok(results.some((r) => r.repo === REPO), 'the search finds the repo')

  const { quants } = await hf.files(REPO)
  const q4 = quants.find((q) => q.quant === 'Q4_0')
  assert.deepEqual(q4.files, [{ path: 'Qwen3.5-0.8B-Q4_0.gguf', bytes: 563036064, sha256: SHA256 }])

  const info = await hf.info(REPO)
  assert.equal(info.architecture, 'qwen35')
  assert.equal(info.chatTemplate, true)

  const plan = await hf.plan(REPO, q4)
  assert.equal(plan.arch, 'qwen35')
  assert.equal(plan.blockCount, 24)
  assert.equal(plan.quant, 'Q4_0')
  assert.equal(plan.complete, true)
  // An 11 MB header, read in ranges that double as it goes on, out of a
  // 563 MB file.
  const read = asked.reduce((a, b) => a + b, 0)
  assert.ok(read <= 16 * MiB, `read ${read} bytes`)
  t.diagnostic(`${(read / MiB).toFixed(1)} MiB read in ${asked.length} ranges`)

  // The same plan as the local copy, when the test model is around.
  const local = process.env.PEER_LLM_TEST_MODEL
  if (local) {
    const fh = await fs.open(local)
    try {
      const { size } = await fh.stat()
      const read = async (start, end) => {
        const buf = Buffer.alloc(end - start)
        const { bytesRead } = await fh.read(buf, 0, end - start, start)
        return buf.subarray(0, bytesRead)
      }
      assert.deepEqual(plan, modelPlan([await readGGUF(read, { fileSize: size })]))
    } finally {
      await fh.close()
    }
  }
})

test('live: a 32-shard model is listed as one quantization and planned from 32 small reads', { skip }, async (t) => {
  const { hf, asked } = counting()
  const { quants, extras } = await hf.files(KIMI)
  const q = quants.find((x) => x.quant === 'UD-Q4_K_XL')
  assert.ok(q, `${KIMI} has UD-Q4_K_XL (it has ${quants.map((x) => x.quant).join(', ')})`)
  assert.equal(q.shards, 32)
  assert.equal(q.complete, true)
  assert.deepEqual(q.files.map((f) => f.path), Array.from({ length: 32 }, (_, i) => `UD-Q4_K_XL/Kimi-K3-UD-Q4_K_XL-${String(i + 1).padStart(5, '0')}-of-00032.gguf`))
  assert.ok(q.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)))
  assert.equal(q.bytes, q.files.reduce((n, f) => n + f.bytes, 0))
  assert.ok(q.bytes > 1e12, `${q.bytes} bytes`)
  // Every file falls in a group with a quantization. A quantization still
  // being uploaded may be incomplete, and the repo may add other kinds.
  assert.ok(quants.every((x) => x.quant), quants.filter((x) => !x.quant).map((x) => x.name).join(', '))
  assert.ok(extras.mmproj.length >= 1)

  const plan = await hf.plan(KIMI, q)
  assert.equal(plan.complete, true)
  assert.equal(plan.splitCount, 32)
  assert.ok(plan.blockCount > 0)
  // The headers account for all but a few megabytes of the files.
  assert.ok(plan.totalBytes <= q.bytes && plan.totalBytes > q.bytes - 64 * MiB, `${plan.totalBytes} of ${q.bytes}`)
  // The first file is the metadata alone (7 MB); 256 KiB covers each of
  // the other 31 headers.
  const read = asked.reduce((a, b) => a + b, 0)
  assert.ok(asked.length >= 32 && asked.length <= 40, `${asked.length} ranges`)
  assert.ok(read < 24 * MiB, `read ${read} bytes for 32 headers`)
  if (Array.isArray(plan.activeLayerBytes)) {
    const layers = plan.layerBytes.reduce((a, b) => a + b, 0)
    const active = plan.activeLayerBytes.reduce((a, b) => a + b, 0)
    assert.ok(active < layers / 4, 'a token reads a small part of a mixture-of-experts model')
  }
  t.diagnostic(`${plan.arch}, ${plan.blockCount} blocks, ${(plan.totalBytes / 1e9).toFixed(0)} GB, ${(read / MiB).toFixed(1)} MiB read in ${asked.length} ranges`)
})

test('live: the starter models are where the store expects them', { skip }, async () => {
  const hf = new HFClient({ token: process.env.HF_TOKEN || null })
  for (const s of STARTERS) {
    const tree = await hf.tree(s.repo)
    const file = tree.find((f) => f.path === s.file)
    assert.ok(file, `${s.repo} has ${s.file}`)
    assert.equal(file.bytes, s.bytes, s.file)
    assert.equal(file.sha256, s.sha256, s.file)
    // The vision projector a download brings along is the one the list
    // counts, and a model without one in its repo lists none.
    const picked = pickProjector(groupFiles(tree).extras.mmproj)
    assert.deepEqual(picked && { file: picked.path, bytes: picked.bytes }, s.mmproj ?? null, s.repo)
  }
})
