// A stage fetching its own part of a model into the RPC cache (llama/fill.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fnvStart, fnvUpdate, fnvHex } from '../lib/node/llama/fnv.js'
import { cleanSource, fillPlan, fillRpcCache, FILL } from '../lib/node/llama/fill.js'

function fnvRef (bytes) {
  let h = 0xcbf29ce484222325n
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return h.toString(16).padStart(16, '0')
}

test('FNV-1a 64 as llama.cpp names a tensor, in one piece or several', () => {
  assert.equal(fnvHex(fnvStart()), 'cbf29ce484222325')
  assert.equal(fnvHex(fnvUpdate(fnvStart(), Buffer.from('a'))), 'af63dc4c8601ec8c')
  const bytes = Buffer.alloc(70_000)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 2654435761) >>> 24
  const whole = fnvHex(fnvUpdate(fnvStart(), bytes))
  assert.equal(whole, fnvRef(bytes))
  const s = fnvStart()
  for (let i = 0; i < bytes.length; i += 4097) fnvUpdate(s, bytes.subarray(i, i + 4097))
  assert.equal(fnvHex(s), whole)
})

test('a source from a head is taken only as a pull would take it', () => {
  const ok = { repo: 'org/Model-GGUF', revision: 'a'.repeat(40), files: ['Q4/model-00001-of-00002.gguf', 'Q4/model-00002-of-00002.gguf'], start: 0, end: 16 }
  assert.deepEqual(cleanSource(ok), ok)
  assert.equal(cleanSource({ ...ok, repo: '../etc' }), null)
  assert.equal(cleanSource({ ...ok, revision: 'main/../x' }), null)
  assert.equal(cleanSource({ ...ok, files: ['../../.ssh/id_ed25519'] }), null)
  assert.equal(cleanSource({ ...ok, files: ['/abs/model.gguf'] }), null)
  assert.equal(cleanSource({ ...ok, files: ['notes.txt'] }), null)
  assert.equal(cleanSource({ ...ok, files: [] }), null)
  assert.equal(cleanSource({ ...ok, files: Array(FILL.maxFiles + 1).fill('m.gguf') }), null)
  assert.equal(cleanSource({ ...ok, start: 5, end: 5 }), null)
  assert.equal(cleanSource({ ...ok, start: -1 }), null)
  assert.equal(cleanSource(null), null)
  assert.equal(cleanSource([ok]), null)
  // The least size a head sends by hash, kept within what llama.cpp sends
  // by hash: never tensor by tensor down to nothing, never above its own.
  assert.equal(cleanSource({ ...ok, least: 2 * 1024 * 1024 }).least, 2 * 1024 * 1024)
  assert.equal(cleanSource({ ...ok, least: 1 }).least, FILL.least)
  assert.equal(cleanSource({ ...ok, least: 2 ** 40 }).least, FILL.hashOver + 1)
  for (const least of ['1048576', 1.5, null, -1 / 0]) assert.equal('least' in cleanSource({ ...ok, least }), false, String(least))
})

// A model of one file: blocks 0 to 2, each with one tensor over the hash
// limit and one under it, served with Range by a local server standing in
// for the Hub.
const BIG = FILL.hashOver + 4096
function model () {
  const tensors = []
  let offset = 0
  for (let b = 0; b < 3; b++) {
    tensors.push({ name: `blk.${b}.ffn_up_exps.weight`, type: 0, elements: BIG / 4, offset, bytes: BIG })
    offset += BIG
    tensors.push({ name: `blk.${b}.attn_norm.weight`, type: 0, elements: 1024, offset, bytes: 4096 })
    offset += 4096
  }
  tensors.push({ name: 'output.weight', type: 0, elements: BIG / 4, offset, bytes: BIG })
  offset += BIG
  const dataOffset = 4096
  const file = Buffer.alloc(dataOffset + offset)
  for (let i = 0; i < file.length; i++) file[i] = (i * 31 + (i >> 11)) & 255
  return { header: { tensors, dataOffset }, file }
}

async function hub (file, { fail = 0 } = {}) {
  let failures = fail
  const seen = { ranges: 0 }
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    if (!m) { res.writeHead(200, { 'content-length': file.length }); return res.end(file) }
    if (failures > 0) { failures--; res.writeHead(500); return res.end() }
    seen.ranges++
    const start = Number(m[1])
    const end = Number(m[2])
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${file.length}`, 'content-length': end - start + 1 })
    res.end(file.subarray(start, end + 1))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const hf = {
    header: async () => built.header,
    resolveUrl: (repo, f, rev) => `${base}/${repo}/resolve/${rev}/${f}`
  }
  const built = { header: null }
  return { hf, built, seen, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('the plan is the tensors of its blocks that llama.cpp sends by hash', async () => {
  const { header } = model()
  const hf = { header: async () => header, resolveUrl: () => 'http://x/m.gguf' }
  const plan = await fillPlan(hf, { repo: 'o/m', revision: 'main', files: ['m.gguf'], start: 1, end: 3 })
  assert.deepEqual(plan.map((t) => t.start - header.dataOffset), [header.tensors[2].offset, header.tensors[4].offset])
  assert.ok(plan.every((t) => t.bytes === BIG))
  // A head that sends smaller tensors by hash too: those of its blocks as well.
  const more = await fillPlan(hf, { repo: 'o/m', revision: 'main', files: ['m.gguf'], start: 1, end: 3, least: 4096 })
  assert.deepEqual(more.map((t) => t.start - header.dataOffset), [2, 3, 4, 5].map((i) => header.tensors[i].offset))
})

test('a stage fetches its part into the cache under llama.cpp\'s names, once', async (t) => {
  const { header, file } = model()
  const h = await hub(file, { fail: 1 })
  h.built.header = header
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fill-'))
  t.after(async () => { await h.close(); await fs.rm(dir, { recursive: true, force: true }) })
  const source = { repo: 'o/m', revision: 'main', files: ['m.gguf'], start: 0, end: 2 }
  const first = await fillRpcCache({ hf: h.hf, dir, source, parallel: 2 })
  assert.deepEqual({ ...first }, { tensors: 2, fetched: 2, kept: 0, bytes: 2 * BIG, failed: 0 })
  for (const b of [0, 1]) {
    const start = header.dataOffset + header.tensors[b * 2].offset
    const name = fnvRef(file.subarray(start, start + BIG))
    const kept = await fs.readFile(path.join(dir, name))
    assert.ok(kept.equals(file.subarray(start, start + BIG)))
  }
  // No half-written file is left, and the next load fetches nothing.
  assert.deepEqual((await fs.readdir(dir)).filter((n) => n.startsWith('.fill-')), [])
  const ranges = h.seen.ranges
  const again = await fillRpcCache({ hf: h.hf, dir, source, parallel: 2 })
  assert.equal(again.kept, 2)
  assert.equal(again.fetched, 0)
  assert.equal(h.seen.ranges, ranges)
})

test('a stage never fetches more than it lends, nor goes on once stopped', async (t) => {
  const { header, file } = model()
  const h = await hub(file)
  h.built.header = header
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fill-'))
  t.after(async () => { await h.close(); await fs.rm(dir, { recursive: true, force: true }) })
  const source = { repo: 'o/m', revision: 'main', files: ['m.gguf'], start: 0, end: 3 }
  await assert.rejects(fillRpcCache({ hf: h.hf, dir, source, limit: 2 * BIG }), /more than/)
  assert.equal(h.seen.ranges, 0)
  const controller = new AbortController()
  controller.abort()
  const stopped = await fillRpcCache({ hf: h.hf, dir, source, signal: controller.signal })
  assert.equal(stopped.fetched, 0)
})
