// Weight hashes a pipeline head knows ahead of time. llama.cpp's RPC client
// names each tensor over 10 MiB that it sends a stage by its FNV-1a hash
// (fnv.js), so a stage that has the tensor in its cache is sent the hash and
// not the tensor. It hashes all of the tensor's bytes for that, on one
// thread, at every load: minutes for a model of a hundred GB, which a stage
// taking over a part of a split waits for even when its whole part is in its
// cache. Here they are hashed once, on several threads, and kept: one file
// per version of the model's files, which a llama.cpp built with the
// GGML_RPC_HASHES patch reads in place of hashing. That build also sends by
// hash the smaller tensors the file lists, from HINTS.least up: sent whole,
// a model's few GB of them took minutes over a link busy with a load.
//
// A line per tensor: `hash guard size name`, hash and guard in hex. guard is
// the hash of GUARD.blocks blocks of GUARD.block bytes spread evenly over the
// tensor, first and last included (rpc_hash_guard in the patch): llama.cpp
// checks a line still names the bytes it has before it uses it, and hashes
// all of them when not.
import os from 'node:os'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { readGGUF, tensorBytes } from '../../gguf.js'

export const HINTS = Object.freeze({
  // Tensors of this many bytes or more are listed (RPC_HINT_MIN in the
  // patch). Smaller ones are a few MB of a model, sent whole.
  least: 1024 * 1024,
  // Hash files kept, the ones used last.
  keep: 16,
  // Threads that hash at once, at most.
  parallel: 16,
  // The variable llama.cpp reads the file's path from. A build whose
  // programs have this text in them reads it.
  env: 'GGML_RPC_HASHES'
})

export const GUARD = Object.freeze({ blocks: 16, block: 4096 })

// A GGUF tensor name llama.cpp keeps (GGML_MAX_NAME is 64, the last byte
// its end) that fits on a line.
const NAME = /^[\x21-\x7e]{1,63}$/
const HEADER = 2 * 1024 * 1024
const MAX_HEADER = 256 * 1024 * 1024

// Where in a tensor of `size` bytes its guard blocks start.
export function guardOffsets (size) {
  if (size <= GUARD.blocks * GUARD.block) return [0]
  const span = size - GUARD.block
  const out = []
  for (let i = 0; i < GUARD.blocks; i++) out.push(Math.floor(i * span / (GUARD.blocks - 1)))
  return out
}

async function readHeader (file, size) {
  const fh = await fsp.open(file, 'r')
  try {
    const read = async (start, end) => {
      const buf = Buffer.alloc(end - start)
      const { bytesRead } = await fh.read(buf, 0, end - start, start)
      return buf.subarray(0, bytesRead)
    }
    return await readGGUF(read, { fileSize: size, initial: HEADER, max: MAX_HEADER })
  } finally {
    await fh.close()
  }
}

// What names this version of the files: each one's real path, size, time it
// was last written and inode, and the least size listed. A file pulled
// again, or changed, gets a new name, so a file of hashes is never used for
// other bytes, nor one that lists fewer tensors.
async function versionOf (files, least) {
  const h = createHash('sha256')
  h.update(`least\0${least}\0`)
  const out = []
  for (const file of files) {
    const real = await fsp.realpath(file)
    const st = await fsp.stat(real)
    if (!st.isFile()) throw new Error(`${path.basename(file)} is not a file`)
    h.update(`${real}\0${st.size}\0${st.mtimeMs}\0${st.ino}\0`)
    out.push({ file: real, size: st.size, mtimeMs: st.mtimeMs })
  }
  return { key: h.digest('hex').slice(0, 32), files: out }
}

// The file of hashes for `files` (the model's GGUF files, first first) in
// `dir`, or null when there is none yet.
export async function readyHints (files, dir, least = HINTS.least) {
  if (!Array.isArray(files) || files.length === 0) return null
  try {
    const { key } = await versionOf(files, least)
    const file = path.join(dir, `${key}.txt`)
    const st = await fsp.stat(file)
    if (!st.isFile()) return null
    // Used just now, so pruning keeps it.
    const now = new Date()
    await fsp.utimes(file, now, now).catch(() => {})
    return file
  } catch {
    return null
  }
}

// The tensors llama.cpp would send by hash: [{ file, start, bytes, name }].
async function hintPlan (files, least) {
  const out = []
  for (const { file, size } of files) {
    const header = await readHeader(file, size)
    for (const t of header.tensors) {
      const bytes = tensorBytes(t)
      if (!(bytes >= least) || !NAME.test(t.name)) continue
      const start = header.dataOffset + t.offset
      if (!(start + bytes <= size)) throw new Error(`${t.name} ends past the end of ${path.basename(file)}`)
      out.push({ file, start, bytes, name: t.name })
    }
  }
  return out
}

// Hashes the tensors of `files` and writes them to `dir`. Resolves to
// { file, tensors, bytes, ms }, or throws: a file that changed while it was
// read, a worker that failed, a stop (signal). least: the size from which a
// tensor is listed; parallel: threads at most.
export async function makeHints ({ files, dir, least = HINTS.least, parallel = HINTS.parallel, signal = null, workerUrl = new URL('./hint-worker.js', import.meta.url) }) {
  const began = Date.now()
  const version = await versionOf(files, least)
  const plan = await hintPlan(version.files, least)
  // The largest first, so the last thread to finish does not start late on
  // a big one.
  const todo = plan.slice().sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))
  const lines = new Map()
  const cores = Math.max(1, os.availableParallelism?.() ?? os.cpus().length)
  const n = Math.min(Math.max(1, parallel), todo.length, cores)
  const workers = Array.from({ length: n }, () => new Worker(workerUrl))
  const stop = () => workers.forEach((w) => w.terminate())
  signal?.addEventListener('abort', stop, { once: true })
  let next = 0
  let seq = 0
  let failed = null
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
      worker.postMessage({ id, file: job.file, start: job.start, bytes: job.bytes, guard: guardOffsets(job.bytes), block: GUARD.block })
    })
    await Promise.all(workers.map(async (worker) => {
      while (next < todo.length && !failed && !signal?.aborted) {
        const t = todo[next++]
        const answer = await run(worker, t)
        if (!answer.hash || !answer.guard) {
          failed = failed || new Error(`could not hash ${t.name} (${answer.error || 'stopped'})`)
          return
        }
        lines.set(t.name, `${answer.hash} ${answer.guard} ${t.bytes} ${t.name}`)
      }
    }))
  } finally {
    signal?.removeEventListener('abort', stop)
    stop()
  }
  if (signal?.aborted) throw new Error('Stopped')
  if (failed) throw failed
  // Read while it changed: these may not be its bytes.
  const after = await versionOf(files, least)
  if (after.key !== version.key) throw new Error('The model changed while it was hashed')
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${version.key}.txt`)
  const temp = `${file}.${process.pid}.tmp`
  const text = plan.map((t) => lines.get(t.name) + '\n').join('')
  await fsp.writeFile(temp, text, { mode: 0o600 })
  await fsp.rename(temp, file)
  await pruneHints(dir).catch(() => {})
  return { file, tensors: plan.length, bytes: plan.reduce((s, t) => s + t.bytes, 0), ms: Date.now() - began }
}

// Keeps the HINTS.keep files used last, and no file left from a write that
// never finished.
export async function pruneHints (dir, keep = HINTS.keep) {
  const names = await fsp.readdir(dir).catch(() => [])
  const files = []
  for (const name of names) {
    const file = path.join(dir, name)
    if (/^[0-9a-f]{32}\.txt\.\d+\.tmp$/.test(name)) {
      const pid = Number(name.split('.')[2])
      if (pid !== process.pid) await fsp.rm(file, { force: true }).catch(() => {})
      continue
    }
    if (!/^[0-9a-f]{32}\.txt$/.test(name)) continue
    const st = await fsp.stat(file).catch(() => null)
    if (st?.isFile()) files.push({ file, at: st.mtimeMs })
  }
  files.sort((a, b) => b.at - a.at)
  for (const { file } of files.slice(keep)) await fsp.rm(file, { force: true }).catch(() => {})
}

// Whether the llama.cpp in `binDir` reads GGML_RPC_HASHES: its RPC code, in
// llama-server or in a library beside it, has the name in it.
export async function takesHints (binDir) {
  if (!binDir) return false
  const names = await fsp.readdir(binDir).catch(() => [])
  const needle = Buffer.from(HINTS.env)
  for (const name of names) {
    if (!/^(?:lib)?ggml-rpc[^/]*\.(?:so(?:\.[\d.]+)?|dylib|dll)$|^llama-server(?:\.exe)?$/.test(name)) continue
    if (await contains(path.join(binDir, name), needle)) return true
  }
  return false
}

async function contains (file, needle) {
  let fh = null
  try {
    fh = await fsp.open(file, 'r')
    const chunk = Buffer.alloc(4 * 1024 * 1024)
    let carry = Buffer.alloc(0)
    for (let pos = 0; ;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos)
      if (bytesRead === 0) return false
      const view = Buffer.concat([carry, chunk.subarray(0, bytesRead)])
      if (view.includes(needle)) return true
      carry = view.subarray(Math.max(0, view.length - needle.length + 1))
      pos += bytesRead
    }
  } catch {
    return false
  } finally {
    await fh?.close().catch(() => {})
  }
}
