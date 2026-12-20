// A stage fills its own RPC cache from where the model came from, before
// its head loads the model: each tensor of the stage's blocks that llama.cpp
// sends by hash (over HASH_OVER) is fetched by Range from the model's files
// on the Hub, in parallel, and kept under its hash (fill-worker.js). The
// head's llama-server then sends a hash for each, not the tensor, so the
// part does not come through the head's one connection at its speed: a
// spare taking over a part fetches it at the speed of its own.
//
// Only what the head names is fetched: its model's repo, revision and
// files, checked as a pull checks them, and never more bytes than the part
// it asked this device to hold. What it fetched is noted in an index beside
// the cache, so the next load of the same part fetches only what is gone.
import os from 'node:os'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { tensorBytes } from '../../gguf.js'
import { isRepo, isRevision, checkFilePath } from '../models/names.js'

export const FILL = Object.freeze({
  // llama.cpp's RPC client sends a hash for a tensor larger than this.
  hashOver: 10 * 1024 * 1024,
  // A head whose llama.cpp knows its hashes ahead (hints.js) sends one for
  // smaller tensors too, down to what it says: never below this.
  least: 1024 * 1024,
  // Tensors fetched at once.
  parallel: 8,
  // Tries for each tensor.
  tries: 3,
  // Files a model may have, and entries the index keeps.
  maxFiles: 64,
  maxIndex: 50_000
})

const INDEX = 'sources.json'
const BLOCK = /^blk\.(\d+)\./

// What a head sent, or null: { repo, revision, files, start, end }, and
// least, the smallest tensor it sends by hash, when it said one.
export function cleanSource (value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { repo, revision, files, start, end, least } = value
  if (!isRepo(repo) || !isRevision(revision)) return null
  if (!Array.isArray(files) || files.length === 0 || files.length > FILL.maxFiles) return null
  try {
    for (const f of files) checkFilePath(f)
  } catch {
    return null
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > 4096) return null
  const out = { repo, revision, files: files.slice(), start, end }
  // Within what a head's llama.cpp sends by hash: a smaller one would fetch
  // a stage's part tensor by tensor for nothing.
  if (Number.isSafeInteger(least)) out.least = Math.min(Math.max(least, FILL.least), FILL.hashOver + 1)
  return out
}

// The tensors of blocks [start, end) that llama.cpp sends by hash, from the
// headers of the model's files: [{ file, url, start, bytes, key }], start
// being where the tensor's bytes begin in its file.
export async function fillPlan (hf, source, { signal } = {}) {
  const out = []
  for (const file of source.files) {
    const header = await hf.header(source.repo, file, { revision: source.revision, signal })
    const url = hf.resolveUrl(source.repo, file, source.revision)
    for (const t of header.tensors) {
      const m = BLOCK.exec(t.name)
      if (!m) continue
      const block = Number(m[1])
      if (block < source.start || block >= source.end) continue
      const bytes = tensorBytes(t)
      if (!(bytes >= (source.least ?? FILL.hashOver + 1))) continue
      const start = header.dataOffset + t.offset
      out.push({ file, url, start, bytes, key: `${source.repo}@${source.revision}/${file}:${start}:${bytes}` })
    }
  }
  return out
}

async function readIndex (dir) {
  try {
    const data = JSON.parse(await fsp.readFile(path.join(dir, INDEX), 'utf8'))
    const out = new Map()
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [k, v] of Object.entries(data)) if (typeof k === 'string' && k.length <= 2048 && typeof v === 'string' && /^[0-9a-f]{16}$/.test(v)) out.set(k, v)
    }
    return out
  } catch {
    return new Map()
  }
}

async function writeIndex (dir, index) {
  // The latest kept, within bounds.
  const entries = [...index].slice(-FILL.maxIndex)
  const file = path.join(dir, INDEX)
  const temp = file + '.' + process.pid + '.tmp'
  await fsp.writeFile(temp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 })
  await fsp.rename(temp, file)
}

async function present (dir, hash, bytes) {
  const st = await fsp.stat(path.join(dir, hash)).catch(() => null)
  return !!st && st.isFile() && st.size === bytes
}

// Fills `dir` for `source` (cleanSource). limit: the most bytes fetched (the
// part's memory). Resolves to { tensors, fetched, kept, bytes, failed }: the
// tensors of the part, those fetched now, those already here, the bytes
// fetched and the tensors that could not be (the head sends those itself).
// Throws only when it cannot start: no headers, or more than limit to get.
export async function fillRpcCache ({ hf, dir, source, limit = Infinity, signal = null, parallel = FILL.parallel, log = () => {}, workerUrl = new URL('./fill-worker.js', import.meta.url) }) {
  const plan = await fillPlan(hf, source, { signal })
  const out = { tensors: plan.length, fetched: 0, kept: 0, bytes: 0, failed: 0 }
  await fsp.mkdir(dir, { recursive: true })
  const index = await readIndex(dir)
  const todo = []
  for (const t of plan) {
    const hash = index.get(t.key)
    if (hash && (await present(dir, hash, t.bytes))) {
      out.kept++
      // Read just now, so the cache keeps it as recently used.
      const now = new Date()
      await fsp.utimes(path.join(dir, hash), now, now).catch(() => {})
    } else {
      todo.push(t)
    }
  }
  const need = todo.reduce((n, t) => n + t.bytes, 0)
  if (need > limit) throw new Error(`The part needs ${need} bytes, more than the ${limit} lent`)
  if (todo.length === 0) return out
  const n = Math.max(1, Math.min(parallel, todo.length, Math.max(1, os.availableParallelism?.() ?? os.cpus().length)))
  const workers = Array.from({ length: n }, () => new Worker(workerUrl))
  let next = 0
  let seq = 0
  const stop = () => workers.forEach((w) => w.terminate())
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const run = (worker, job) => new Promise((resolve) => {
      const id = ++seq
      const onmessage = (msg) => {
        if (msg?.id !== id) return
        cleanup()
        resolve(msg)
      }
      const onexit = () => {
        cleanup()
        resolve({ id, error: 'stopped' })
      }
      const cleanup = () => {
        worker.off('message', onmessage)
        worker.off('exit', onexit)
        worker.off('error', onexit)
      }
      worker.on('message', onmessage)
      worker.on('exit', onexit)
      worker.on('error', onexit)
      worker.postMessage({ id, url: job.url, start: job.start, bytes: job.bytes, dir })
    })
    await Promise.all(workers.map(async (worker) => {
      while (next < todo.length && !signal?.aborted) {
        const t = todo[next++]
        let answer = null
        for (let attempt = 0; attempt < FILL.tries && !signal?.aborted; attempt++) {
          answer = await run(worker, t)
          if (answer.hash) break
        }
        if (answer?.hash) {
          index.delete(t.key)
          index.set(t.key, answer.hash)
          out.fetched++
          out.bytes += t.bytes
        } else {
          out.failed++
          if (!signal?.aborted) log(`could not fetch a tensor of ${t.file} (${answer?.error || 'stopped'})`)
        }
      }
    }))
  } finally {
    signal?.removeEventListener('abort', stop)
    stop()
    await writeIndex(dir, index).catch(() => {})
  }
  return out
}
