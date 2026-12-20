// Weight hashes a pipeline head makes ahead of time (llama/hints.js), for a
// llama.cpp that reads them (GGML_RPC_HASHES) in place of hashing every
// tensor it sends a stage at every load.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { HINTS, GUARD, guardOffsets, makeHints, readyHints, pruneHints, takesHints } from '../lib/node/llama/hints.js'
import { readGGUF, tensorBytes } from '../lib/gguf.js'
import { buildModel, buildSplitModel } from './helpers/fake-hf.js'

function fnvRef (bytes) {
  let h = 0xcbf29ce484222325n
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return h.toString(16).padStart(16, '0')
}

// rpc_hash_guard as the llama.cpp patch has it, in BigInt.
function guardRef (bytes) {
  const size = BigInt(bytes.length)
  const block = BigInt(GUARD.block)
  const n = BigInt(GUARD.blocks)
  if (size <= n * block) return fnvRef(bytes)
  const parts = []
  for (let i = 0n; i < n; i++) {
    const offset = Number(i * (size - block) / (n - 1n))
    parts.push(bytes.subarray(offset, offset + GUARD.block))
  }
  return fnvRef(Buffer.concat(parts))
}

async function temp (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-hints-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function tensorsOf (file) {
  const buf = await fs.readFile(file)
  const header = await readGGUF(async (start, end) => buf.subarray(start, end), { fileSize: buf.length })
  return header.tensors.map((t) => {
    const start = header.dataOffset + t.offset
    return { name: t.name, bytes: buf.subarray(start, start + tensorBytes(t)) }
  })
}

test('guard blocks are spread from the first byte to the last, and a small tensor is guarded whole', () => {
  const size = 3 * 1024 * 1024 * 1024 + 12345
  const at = guardOffsets(size)
  assert.equal(at.length, GUARD.blocks)
  assert.equal(at[0], 0)
  assert.equal(at.at(-1), size - GUARD.block)
  for (let i = 1; i < at.length; i++) assert.ok(at[i] > at[i - 1])
  for (const [i, offset] of at.entries()) assert.equal(offset, Number(BigInt(i) * BigInt(size - GUARD.block) / BigInt(GUARD.blocks - 1)))
  assert.deepEqual(guardOffsets(GUARD.blocks * GUARD.block), [0])
})

test('each tensor of the least size or more gets its hash and guard as llama.cpp would make them, in a file only this account reads', async (t) => {
  const dir = await temp(t)
  const model = path.join(dir, 'model.gguf')
  await fs.writeFile(model, buildModel({ blocks: 2, experts: 4, embedding: 64, ff: 128 }))
  const out = path.join(dir, 'hashes')
  assert.equal(await readyHints([model], out, 1025), null)
  const made = await makeHints({ files: [model], dir: out, least: 1025, parallel: 3 })
  const tensors = (await tensorsOf(model)).filter((x) => x.bytes.length > 1024)
  assert.equal(made.tensors, tensors.length)
  assert.ok(tensors.some((x) => x.bytes.length > GUARD.blocks * GUARD.block), 'some tensors are guarded by blocks')
  const lines = (await fs.readFile(made.file, 'utf8')).split('\n').filter(Boolean)
  assert.deepEqual(lines, tensors.map((x) => `${fnvRef(x.bytes)} ${guardRef(x.bytes)} ${x.bytes.length} ${x.name}`))
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(made.file)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(out)).mode & 0o777, 0o700)
  }
  // Found again for the same files, under any path to them.
  assert.equal(await readyHints([model], out, 1025), made.file)
  const link = path.join(dir, 'link.gguf')
  await fs.symlink(model, link)
  assert.equal(await readyHints([link], out, 1025), made.file)
  // One made from another size lists other tensors: it is not this one.
  assert.equal(await readyHints([model], out), null)
  // A file written again is another version: its hashes are made anew.
  const later = new Date(Date.now() + 60_000)
  await fs.utimes(model, later, later)
  assert.equal(await readyHints([model], out, 1025), null)
  // The patch's own least: none of these tensors is 1 MiB.
  const none = await makeHints({ files: [model], dir: out })
  assert.equal(none.tensors, 0)
  assert.equal(await fs.readFile(none.file, 'utf8'), '')
  assert.equal(await readyHints([model], out), none.file)
  assert.equal(HINTS.least, 1024 * 1024)
})

test('a model in several files: every file\'s tensors, each from its own file', async (t) => {
  const dir = await temp(t)
  const shards = buildSplitModel({ blocks: 3, experts: 4 }, 3, { firstEmpty: true })
  const files = []
  for (const [i, buf] of shards.entries()) {
    const file = path.join(dir, `model-0000${i + 1}-of-00003.gguf`)
    await fs.writeFile(file, buf)
    files.push(file)
  }
  const made = await makeHints({ files, dir: path.join(dir, 'hashes'), least: 1025 })
  const want = []
  for (const file of files) for (const x of await tensorsOf(file)) if (x.bytes.length > 1024) want.push(`${fnvRef(x.bytes)} ${guardRef(x.bytes)} ${x.bytes.length} ${x.name}`)
  assert.deepEqual((await fs.readFile(made.file, 'utf8')).split('\n').filter(Boolean), want)
})

test('a file whose tensors run past its end is not hashed, and nothing is written', async (t) => {
  const dir = await temp(t)
  const model = path.join(dir, 'cut.gguf')
  const whole = buildModel({ blocks: 2, experts: 4 })
  await fs.writeFile(model, whole.subarray(0, whole.length - 1000))
  await assert.rejects(makeHints({ files: [model], dir: path.join(dir, 'hashes'), least: 1025 }), /past the end/)
  assert.deepEqual(await fs.readdir(path.join(dir, 'hashes')).catch(() => []), [])
  // A stop ends it the same way.
  const ok = path.join(dir, 'ok.gguf')
  await fs.writeFile(ok, whole)
  await assert.rejects(makeHints({ files: [ok], dir: path.join(dir, 'hashes'), least: 1025, signal: AbortSignal.abort() }), /Stopped/)
  assert.deepEqual(await fs.readdir(path.join(dir, 'hashes')).catch(() => []), [])
})

test('only the hash files used last are kept, and no half-written one', async (t) => {
  const dir = await temp(t)
  for (let i = 0; i < 5; i++) {
    const file = path.join(dir, `${String(i).repeat(32)}.txt`)
    await fs.writeFile(file, '')
    const at = new Date(Date.now() - (10 - i) * 60_000)
    await fs.utimes(file, at, at)
  }
  await fs.writeFile(path.join(dir, `${'a'.repeat(32)}.txt.999999.tmp`), '')
  await fs.writeFile(path.join(dir, 'notes.md'), 'not ours')
  await pruneHints(dir, 2)
  assert.deepEqual((await fs.readdir(dir)).sort(), [`${'3'.repeat(32)}.txt`, `${'4'.repeat(32)}.txt`, 'notes.md'])
})

test('a llama.cpp reads weight hashes only when its RPC code names GGML_RPC_HASHES', async (t) => {
  const dir = await temp(t)
  assert.equal(await takesHints(dir), false)
  await fs.writeFile(path.join(dir, 'llama-server'), Buffer.alloc(1000))
  await fs.writeFile(path.join(dir, 'libggml-rpc.so'), Buffer.alloc(1000))
  assert.equal(await takesHints(dir), false)
  // The name across the edge of two reads.
  const lib = Buffer.alloc(4 * 1024 * 1024 + 100)
  Buffer.from(HINTS.env).copy(lib, 4 * 1024 * 1024 - 5)
  await fs.writeFile(path.join(dir, 'libggml-rpc.so'), lib)
  assert.equal(await takesHints(dir), true)
  // Only the programs that run it count.
  const other = await temp(t)
  await fs.writeFile(path.join(other, 'README.md'), HINTS.env)
  assert.equal(await takesHints(other), false)
  assert.equal(await takesHints(null), false)
})
