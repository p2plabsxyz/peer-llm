// The models on this device, downloaded from Hugging Face or imported from a
// file the person already has.
//
// <dir>/index.json lists them. A downloaded model lives in <dir>/<id>/ under
// its original file names, so llama.cpp finds the other shards of a split
// model next to the first one. The id is the SHA-256 of the first file, which
// is also its Hugging Face LFS object id: the same file from any repo is the
// same model.

import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { readGGUF, modelPlan } from '../../gguf.js'
import { memoryNeed, projectorNeed } from '../../layers.js'
import { cleanString } from '../../protocol.js'
import { rename, removeAll } from '../files.js'
import { HFClient, abortError, groupFiles, pickGuesser, pickProjector } from './hf.js'
import { ModelError, isRepo, isRevision, checkFilePath, fileName, splitInfo, quantOf, sameQuant, kindOf, baseName, aliasFor } from './names.js'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const DAY = 24 * 60 * 60 * 1000
const KEY = /^[0-9a-f]{64}$/
const STAGING = /^\.staging-[0-9a-f]{32}$/
// Checksums of the files a download has finished and checked, in its folder,
// so a resumed download of a large model does not read them all again.
const VERIFIED = '.verified.json'
// What a download is, in its folder until it is done, so one cut off by
// quitting can be listed and picked up again, or deleted (listUnfinished).
const UNFINISHED = '.download.json'
const MAX_UNFINISHED_BYTES = 64 * 1024
const MAX_UNFINISHED_FILES = 1024
// A download leaves at least this much disk free.
const SPACE_MARGIN = GiB
// Parts of downloads nobody came back for within a week are dropped.
const STALE = 7 * DAY
// Progress goes out at most 4 times a second.
const PROGRESS_INTERVAL = 250
// Downloaded bytes are written in batches this large.
const FLUSH = MiB
const RETRIES = 5
const RETRY_DELAY = 1000
const MAX_RETRY_DELAY = 30_000
// As many files as split names can count ("-99999-of-99999").
const MAX_FILES = 99999

// Starter models: ggml-org's own conversions, checked against the Hub on
// 2026-12-22, the largest first, from one for 96 GB machines down to one for
// any computer. kv is the KV cache per token at an 8K context, from each
// file's header (Gemma 4 keeps most of its cache in a 512-token window), and
// vocab the vocabulary size, for the memory estimate.
// mmproj: the vision projector a download brings along, as pickProjector
// picks it, for the models that read images.
export const STARTERS = Object.freeze([
  { repo: 'ggml-org/gpt-oss-120b-GGUF', quant: 'MXFP4', file: 'gpt-oss-120b-MXFP4.gguf', bytes: 63387346208, sha256: '582bd40f6886200101f4c4ed9f25f3fe80cc14c86e9e2b37746cd8904a0c622d', kv: 73728, vocab: 201088, name: 'gpt-oss 120B', why: 'A very large model for computers with 96 GB or more. Quick for its size: only a small part of it works on each word.' },
  { repo: 'ggml-org/Qwen3.6-35B-A3B-GGUF', quant: 'Q4_K_M', file: 'Qwen3.6-35B-A3B-Q4_K_M.gguf', bytes: 20542732576, sha256: 'f4ffe03c9139e6a905a5d346f77d9fabdd179367c3280dfd005d1e75ca5ed8c8', kv: 20480, vocab: 248320, mmproj: { file: 'mmproj-Qwen3.6-35B-A3B-Q8_0.gguf', bytes: 614194304 }, name: 'Qwen3.6 35B', why: 'Strong answers, and quick for its size: 3B of its 35B parameters work on each word.' },
  { repo: 'ggml-org/Qwen3.8-27B-GGUF', quant: 'Q4_K_M', file: 'Qwen3.8-27B-Q4_K_M.gguf', bytes: 19403678976, sha256: '53c76c79094c8f908c185c12a7b341454be014f18bf43f140c4589890657c8cb', kv: 65536, vocab: 248320, mmproj: { file: 'mmproj-Qwen3.8-27B-Q8_0.gguf', bytes: 629247008 }, name: 'Qwen3.8 27B', why: 'Very good at writing, code and reasoning. All of it works on each word, so it is slower than the 35B.' },
  { repo: 'ggml-org/gemma-4-26B-A4B-it-GGUF', quant: 'Q4_0', file: 'gemma-4-26B-A4B-it-Q4_0.gguf', bytes: 14618145824, sha256: 'd208665ab1cd3a69f7a9a4bc59430e8448c8093d9b06334f566ac59d6d504a03', kv: 135680, vocab: 262144, mmproj: { file: 'mmproj-gemma-4-26B-A4B-it-Q8_0.gguf', bytes: 806408320 }, name: 'Gemma 4 26B', why: 'Good writing, and quick for its size: 4B of its 26B parameters work on each word.' },
  { repo: 'ggml-org/gpt-oss-20b-GGUF', quant: 'MXFP4', file: 'gpt-oss-20b-MXFP4.gguf', bytes: 12109566624, sha256: '27cd6c432c7672cb812a92f611cf3ba7bbc35928262bb1e1253ff4ee6ae35901', kv: 49152, vocab: 201088, name: 'gpt-oss 20B', why: 'Quick and good at reasoning, on computers with 16 GB or more.' },
  { repo: 'ggml-org/gemma-4-12B-it-GGUF', quant: 'Q4_0', file: 'gemma-4-12B-it-Q4_0.gguf', bytes: 7219673216, sha256: '3712b9bd32cae83a22f67ee7a4466d8d7a4f21646ac8a07d19bf9418e8767a70', kv: 200704, vocab: 262144, mmproj: { file: 'mmproj-gemma-4-12B-it-Q8_0.gguf', bytes: 158987648 }, name: 'Gemma 4 12B', why: 'A solid everyday model for computers with 16 GB.' },
  { repo: 'ggml-org/gemma-4-E4B-it-GGUF', quant: 'Q4_0', file: 'gemma-4-E4B-it-Q4_0.gguf', bytes: 4590807392, sha256: 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2', kv: 21504, vocab: 262144, mmproj: { file: 'mmproj-gemma-4-E4B-it-Q8_0.gguf', bytes: 559874848 }, name: 'Gemma 4 E4B', why: 'Good at writing and longer answers, at a size most laptops run well.' },
  { repo: 'ggml-org/Qwen3.5-4B-GGUF', quant: 'Q4_K_M', file: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: 3032091584, sha256: '217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14', kv: 32768, vocab: 248320, mmproj: { file: 'mmproj-Qwen3.5-4B-Q8_0.gguf', bytes: 366894560 }, name: 'Qwen3.5 4B', why: 'Small and capable: good answers on computers with 8 GB.' },
  { repo: 'ggml-org/gemma-4-E2B-it-GGUF', quant: 'Q4_0', file: 'gemma-4-E2B-it-Q4_0.gguf', bytes: 2841481184, sha256: '8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52', kv: 7680, vocab: 262144, mmproj: { file: 'mmproj-gemma-4-E2B-it-Q8_0.gguf', bytes: 557368096 }, name: 'Gemma 4 E2B', why: 'A smaller Gemma: good everyday answers and quick on most laptops.' },
  { repo: 'ggml-org/Qwen3-1.7B-GGUF', quant: 'Q4_K_M', file: 'Qwen3-1.7B-Q4_K_M.gguf', bytes: 1282439264, sha256: 'd2387ca2dbfee2ffabce7120d3770dadca0b293052bc2f0e138fdc940d9bc7b5', kv: 114688, vocab: 151936, name: 'Qwen3 1.7B', why: 'Small and quick, and it thinks a question through before it answers.' },
  { repo: 'ggml-org/Qwen3.5-0.8B-GGUF', quant: 'Q8_0', file: 'Qwen3.5-0.8B-Q8_0.gguf', bytes: 833590240, sha256: '49738991d8d1441056f9048043a518bf61ff8c83bb51eed9b621358f7797da30', kv: 12288, vocab: 248320, mmproj: { file: 'mmproj-Qwen3.5-0.8B-Q8_0.gguf', bytes: 115923616 }, name: 'Qwen3.5 0.8B', why: 'Tiny and fast: short answers on any computer.' },
  { repo: 'ggml-org/Qwen3.5-0.8B-GGUF', quant: 'Q4_0', file: 'Qwen3.5-0.8B-Q4_0.gguf', bytes: 563036064, sha256: '57d1997790d1744fba5b40a7317df71ea5e2acee28c47e78f0cce39c0703f8cf', kv: 12288, vocab: 248320, mmproj: { file: 'mmproj-Qwen3.5-0.8B-Q8_0.gguf', bytes: 115923616 }, name: 'Qwen3.5 0.8B', why: 'The smallest model here, for a computer with little memory to spare.' }
].map((s) => Object.freeze(s)))

function copy (entry) {
  return structuredClone(entry)
}

async function stat (file) {
  try { return await fs.stat(file) } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err }
}

function sleep (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal))
    const onabort = () => { clearTimeout(timer); reject(abortError(signal)) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onabort); resolve() }, ms)
    signal?.addEventListener('abort', onabort, { once: true })
  })
}

// Feed the first `size` bytes of a file to `hash`.
async function hashInto (hash, file, size, { signal, onbytes } = {}) {
  if (size <= 0) return
  try {
    for await (const chunk of createReadStream(file, { end: size - 1, highWaterMark: MiB, signal })) {
      hash.update(chunk)
      onbytes?.(chunk.byteLength)
    }
  } catch (err) {
    if (signal?.aborted) throw abortError(signal)
    throw err
  }
}

async function hashFile (file, size, opts) {
  const hash = createHash('sha256')
  await hashInto(hash, file, size, opts)
  return hash.digest('hex')
}

// A file's git blob id, which the Hub lists for a file kept outside LFS.
// Such files are small (the Hub keeps larger ones in LFS), so it is a second
// read of the file.
async function gitBlob (file, size, opts) {
  const hash = createHash('sha1')
  hash.update(`blob ${size}\0`)
  await hashInto(hash, file, size, opts)
  return hash.digest('hex')
}

// Whether a file of the size the listing said is the one it names: by its
// SHA-256, or by its git blob id when that is all there is. A Hub file the
// listing names neither for is not used.
async function matches (file, digest, local, signal) {
  if (file.sha256) return digest === file.sha256
  return !!file.blob && await gitBlob(local, file.bytes, { signal }) === file.blob
}

async function writeAll (fh, buf, position) {
  let done = 0
  while (done < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, done, buf.byteLength - done, position + done)
    done += bytesWritten
  }
}

async function writeAtomic (file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const fh = await fs.open(tmp, 'w')
    try {
      await fh.writeFile(data)
      await fh.sync()
    } finally {
      await fh.close()
    }
    await rename(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

async function readHeader (file, size, initial, raw = null) {
  const fh = await fs.open(file, 'r')
  try {
    const read = async (start, end) => {
      const buf = Buffer.alloc(end - start)
      const { bytesRead } = await fh.read(buf, 0, end - start, start)
      return buf.subarray(0, bytesRead)
    }
    return await readGGUF(read, { fileSize: size, initial, raw })
  } finally {
    await fh.close()
  }
}

// The vocabulary as the file has it: every token's text and type. A draft
// model guesses tokens for another model only with the same one (see the
// engine's guesses).
const VOCAB_KEYS = ['tokenizer.ggml.tokens', 'tokenizer.ggml.token_type']

function vocabHash (header) {
  const parts = VOCAB_KEYS.map((key) => header.raw?.[key])
  if (!parts[0]) return null
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(String(part?.byteLength ?? -1) + '\0')
    if (part) hash.update(part)
  }
  return hash.digest('hex')
}

function sum (list) {
  return list.reduce((a, b) => a + b, 0)
}

// The bytes one generated token reads: every block, of a mixture-of-experts
// block only the experts a token is sent to, and the output layer. The input
// embeddings are a lookup of one row per token. The planner counts it per
// block (activeLayerBytes); one that does not counts the whole model.
export function activeBytes (plan) {
  if (Array.isArray(plan.activeLayerBytes)) return Math.round(sum(plan.activeLayerBytes) + plan.outputBytes)
  return plan.totalBytes
}

// The bytes of a mixture of experts' experts, which the device that runs it
// may keep in RAM or on disk; 0 for a dense model.
export function expertBytes (plan) {
  const list = Array.isArray(plan?.expertLayerBytes) ? plan.expertLayerBytes : []
  const total = Math.round(sum(list.filter((n) => Number.isFinite(n) && n > 0)))
  return Number.isSafeInteger(total) ? total : 0
}

// A layer plan from local files, the first shard first. Only the first
// carries the vocabulary; the others' headers are a few kilobytes.
async function localPlan (files) {
  const headers = []
  for (const [i, { file, bytes }] of files.entries()) headers.push(await readHeader(file, bytes, i === 0 ? 2 * MiB : 256 * 1024, i === 0 ? VOCAB_KEYS : null))
  const plan = modelPlan(headers)
  const hash = vocabHash(headers[0])
  if (hash && plan.vocab) plan.vocab.hash = hash
  return plan
}

async function readVerified (folder) {
  const out = Object.create(null)
  let data
  try {
    data = JSON.parse(await fs.readFile(path.join(folder, VERIFIED), 'utf8'))
  } catch {
    return out
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out
  for (const [name, v] of Object.entries(data)) {
    if (v && typeof v.sha256 === 'string' && KEY.test(v.sha256) && Number.isSafeInteger(v.bytes)) out[name] = { sha256: v.sha256, bytes: v.bytes }
  }
  return out
}

// The record of a download still on its way or cut off, checked: a hand
// edit or a bad disk must not name a path outside its folder or a repo
// that is not one. null when there is none, or it cannot be used.
async function readUnfinished (folder) {
  let data
  try {
    const file = path.join(folder, UNFINISHED)
    const st = await stat(file)
    if (!st?.isFile() || st.size > MAX_UNFINISHED_BYTES) return null
    data = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1) return null
  if (!isRepo(data.repo)) return null
  const revision = data.revision === undefined ? 'main' : data.revision
  if (!isRevision(revision)) return null
  const quant = data.quant == null ? null : cleanString(data.quant, 32) || null
  const files = (list, kinds = null) => {
    if (!Array.isArray(list) || list.length > MAX_UNFINISHED_FILES) return null
    const out = []
    for (const f of list) {
      if (!f || typeof f !== 'object' || !Number.isSafeInteger(f.bytes) || f.bytes < 0) return null
      try { checkFilePath(f.path) } catch { return null }
      if (kinds && !kinds.includes(f.kind)) return null
      out.push(kinds ? { kind: f.kind, path: f.path, bytes: f.bytes } : { path: f.path, bytes: f.bytes })
    }
    return out
  }
  const model = files(data.files)
  const extras = files(data.extras ?? [], ['mmproj', 'mtp', 'dspark'])
  if (!model?.length || !extras) return null
  const at = Number.isFinite(data.at) ? data.at : 0
  return { repo: data.repo, revision, quant, files: model, extras, at }
}

/**
 * The downloads in a models folder that were cut off before they were done,
 * such as by quitting, and whose parts are still there, newest first:
 * [{ id, repo, revision, quant, name, received, total, at }]. owned: the ids
 * of the models the index lists; busy: the folders of downloads on their way.
 * Neither is one. Reads only, so it can tell while no store is open.
 */
export async function listUnfinished (dir, { owned = new Set(), busy = new Set() } = {}) {
  let names
  try { names = await fs.readdir(dir) } catch { return [] }
  const out = []
  for (const id of names) {
    if ((!KEY.test(id) && !STAGING.test(id)) || owned.has(id) || busy.has(id)) continue
    const folder = path.join(dir, id)
    const record = await readUnfinished(folder)
    if (!record) continue
    let received = 0
    let total = 0
    for (const f of [...record.files, ...record.extras]) {
      total += f.bytes
      const final = path.join(folder, fileName(f.path))
      const done = await stat(final).catch(() => null)
      if (done?.isFile() && done.size === f.bytes) {
        received += f.bytes
        continue
      }
      const part = await stat(final + '.part').catch(() => null)
      if (part?.isFile()) received += Math.min(part.size, f.bytes)
    }
    out.push({ id, repo: record.repo, revision: record.revision, quant: record.quant, name: baseName(fileName(record.files[0].path)), received, total, at: record.at })
  }
  return out.sort((a, b) => b.at - a.at)
}

/**
 * Deletes what one of listUnfinished's downloads left. Only a folder with
 * its record in it, never a model the index lists or a download on its way.
 * Returns whether it did.
 */
export async function discardUnfinished (dir, id, { owned = new Set(), busy = new Set() } = {}) {
  if (typeof id !== 'string' || (!KEY.test(id) && !STAGING.test(id)) || owned.has(id) || busy.has(id)) return false
  const folder = path.join(dir, id)
  if (!(await readUnfinished(folder))) return false
  await fs.rm(folder, { recursive: true, force: true })
  return true
}

function retryable (err) {
  if (err.code === 'ERR_NETWORK' || err.code === 'ERR_TIMEOUT' || err.code === 'ERR_HF_RATE_LIMIT') return true
  return err.code === 'ERR_HF_HTTP' && (err.status >= 500 || err.status === 408)
}

function gib (bytes) {
  return `${(bytes / GiB).toFixed(1)} GB`
}

function cleanFile (f, external) {
  if (!f || typeof f !== 'object' || typeof f.path !== 'string') return null
  if (external) {
    if (!path.isAbsolute(f.path)) return null
  } else {
    try { checkFilePath(f.path) } catch { return null }
  }
  if (!Number.isSafeInteger(f.bytes) || f.bytes < 0) return null
  return { path: f.path, bytes: f.bytes, sha256: typeof f.sha256 === 'string' && KEY.test(f.sha256) ? f.sha256 : null }
}

// index.json is ours, but a hand edit or a bad disk must not send a path
// outside the store, so every entry is checked as it loads.
function cleanEntry (raw) {
  if (!raw || typeof raw !== 'object' || !KEY.test(raw.id)) return null
  const external = raw.external === true
  // Never only some of a split model's files.
  const files = Array.isArray(raw.files) && raw.files.length <= MAX_FILES ? raw.files.map((f) => cleanFile(f, external)) : []
  if (files.length === 0 || files.includes(null)) return null
  const extras = []
  for (const x of Array.isArray(raw.extras) ? raw.extras.slice(0, 8) : []) {
    const f = cleanFile(x, external)
    if (f && (x.kind === 'mmproj' || x.kind === 'mtp' || x.kind === 'dspark')) extras.push({ kind: x.kind, ...f })
  }
  const num = (v, fallback) => (Number.isSafeInteger(v) && v >= 0 ? v : fallback)
  const str = (v, max) => (typeof v === 'string' ? cleanString(v, max) : null)
  return {
    id: raw.id,
    name: str(raw.name, 256) || baseName(files[0].path),
    alias: str(raw.alias, 128) || '',
    repo: isRepo(raw.repo) ? raw.repo : null,
    revision: isRevision(raw.revision) ? raw.revision : null,
    files,
    extras,
    bytes: sum(files.map((f) => f.bytes)),
    // Worked out again from the headers when the store opens.
    active: num(raw.active, null),
    quant: str(raw.quant, 32),
    arch: str(raw.arch, 64),
    layers: num(raw.layers, 0),
    ctx: num(raw.ctx, null),
    kv: num(raw.kv, 0),
    parameters: num(raw.parameters, 0),
    addedAt: num(raw.addedAt, 0),
    // Worked out again from the headers too; dense models have none.
    ...(num(raw.expertBytes, 0) > 0 ? { expertBytes: raw.expertBytes } : {}),
    // Whether its repo has a vision projector it could add: { path, bytes },
    // or false for none. Missing until someone asks.
    ...(raw.projector === false ? { projector: false } : cleanProjector(raw.projector)),
    ...(external ? { external: true } : {})
  }
}

function cleanProjector (raw) {
  if (!raw || typeof raw !== 'object' || !(Number.isSafeInteger(raw.bytes) && raw.bytes > 0)) return {}
  try {
    return { projector: { path: checkFilePath(raw.path), bytes: raw.bytes } }
  } catch {
    return {}
  }
}

function makeEntry ({ id, repo = null, revision = null, files, extras = [], quant, plan, external = false }) {
  return {
    id,
    // As cleanEntry has it: the file names are someone else's.
    name: cleanString(baseName(files[0].path), 256),
    alias: '',
    repo,
    revision,
    files: files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    extras: extras.map((x) => ({ kind: x.kind, path: x.path, bytes: x.bytes, sha256: x.sha256 })),
    bytes: sum(files.map((f) => f.bytes)),
    // What one generated token reads, the number speed follows.
    active: activeBytes(plan),
    // From names and headers anyone can write, so kept as cleanEntry keeps
    // them on the next start.
    quant: cleanString(quant || quantOf(fileName(files[0].path))?.quant || plan.quant || '', 32) || null,
    arch: cleanString(plan.arch, 64),
    layers: plan.blockCount,
    ctx: plan.contextLength ?? null,
    // KV cache bytes per token of context, all layers together.
    kv: Math.ceil(sum(plan.kvBytesPerToken)),
    parameters: plan.parameters,
    addedAt: Date.now(),
    ...(expertBytes(plan) > 0 ? { expertBytes: expertBytes(plan) } : {}),
    ...(external ? { external: true } : {})
  }
}

function sameFile (a, b) {
  return (a.sha256 && a.sha256 === b.sha256) || fileName(a.path).toLowerCase() === fileName(b.path).toLowerCase()
}

function missingExtras (entry, extras) {
  return extras.filter((x) => !entry.extras.some((e) => e.kind === x.kind && sameFile(e, x)))
}

// The first file of a large split model can hold its metadata alone, and the
// same metadata can come with other weights (a re-upload that fixed one
// shard). The id is then the same and the model is not.
function sameModel (entry, files) {
  return entry.files.length === files.length && entry.files.every((f, i) => {
    const g = files[i]
    return f.bytes === g.bytes && (!f.sha256 || !g.sha256 || f.sha256 === g.sha256)
  })
}

export class ModelStore extends EventEmitter {
  constructor ({ dir, hf = null, log = null, statfs = (p) => fs.statfs(p), retries = RETRIES, retryDelay = RETRY_DELAY } = {}) {
    super()
    if (typeof dir !== 'string' || !dir) throw new ModelError('A model store needs a folder', 'ERR_BAD_DIR')
    this.dir = path.resolve(dir)
    this.hf = hf || new HFClient()
    // log(line) like the engine's, or an object with info and warn like console.
    this._log = typeof log === 'function'
      ? (level, message) => log(`models: ${message}`)
      : (log && typeof log.warn === 'function' ? (level, message) => (log[level] || log.warn).call(log, `models: ${message}`) : () => {})
    this.statfs = statfs
    this.retries = retries
    this.retryDelay = retryDelay
    this.entries = new Map() // id -> entry, in the order they were added
    this.plans = new Map() // id -> modelPlan from the local headers
    this.jobs = new Map() // download key -> job
    // Stops imports when the store closes; downloads have their own.
    this.controller = new AbortController()
    this.opening = null
    this.saving = Promise.resolve()
    this.closed = false
  }

  ready () {
    if (!this.opening) this.opening = this._open()
    return this.opening
  }

  async _open () {
    await fs.mkdir(this.dir, { recursive: true })
    let changed = false
    for (const raw of await this._readIndex()) {
      const entry = cleanEntry(raw)
      if (!entry || this.entries.has(entry.id)) { changed = true; continue }
      const present = await this._present(entry)
      if (!present) {
        this._log('warn', `Dropping model ${entry.name}: its files are gone`)
        changed = true
        continue
      }
      if (present.extras.length !== entry.extras.length) { entry.extras = present.extras; changed = true }
      if (!entry.alias || [...this.entries.values()].some((e) => e.alias === entry.alias)) {
        entry.alias = this.alias(entry)
        changed = true
      }
      this.entries.set(entry.id, entry)
    }
    // Plans come from the local headers now, so plan(id) answers at once.
    for (const entry of this.entries.values()) {
      let active = entry.active ?? entry.bytes
      let experts = entry.expertBytes ?? 0
      try {
        const plan = await localPlan(this._modelFiles(entry))
        this.plans.set(entry.id, plan)
        active = activeBytes(plan)
        experts = expertBytes(plan)
      } catch (err) {
        this._log('warn', `Cannot read the GGUF header of ${entry.name}: ${err.message}`)
      }
      if (entry.active !== active) { entry.active = active; changed = true }
      if ((entry.expertBytes ?? 0) !== experts) {
        if (experts > 0) entry.expertBytes = experts
        else delete entry.expertBytes
        changed = true
      }
    }
    if (await this._sweep()) changed = true
    if (changed) await this._save()
  }

  async _readIndex () {
    const file = path.join(this.dir, 'index.json')
    let text
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
    try {
      const data = JSON.parse(text)
      if (data && data.version === 1 && Array.isArray(data.models)) return data.models
    } catch {}
    // Keep the unreadable index for the person to look at, start a new one.
    this._log('warn', 'The model index could not be read; starting a new one')
    await fs.rename(file, `${file}.bad`).catch(() => {})
    return []
  }

  // Model files must all be there at their recorded sizes; extras that went
  // missing are dropped from the entry.
  async _present (entry) {
    for (const f of entry.files) {
      const st = await stat(this._local(entry, f))
      if (!st || !st.isFile() || st.size !== f.bytes) return null
    }
    const extras = []
    for (const x of entry.extras) {
      const st = await stat(this._local(entry, x))
      if (st && st.isFile() && st.size === x.bytes) extras.push(x)
    }
    return { extras }
  }

  // Drop parts of downloads untouched for a week, and folders no model owns
  // once nothing in them moved for that long. A folder that holds a whole
  // checked model is taken back instead. Returns whether one was.
  async _sweep () {
    let names
    try { names = await fs.readdir(this.dir) } catch { return false }
    const now = Date.now()
    let adopted = false
    for (const name of names) {
      // Only housekeeping: what cannot be deleted now (a file another
      // program holds open, say) is tried again at the next start, and the
      // store opens either way.
      try {
        const full = path.join(this.dir, name)
        if (name.startsWith('index.json.') && name.endsWith('.tmp')) {
          const st = await stat(full)
          if (st && now - st.mtimeMs > DAY) await fs.rm(full, { force: true })
          continue
        }
        if (!KEY.test(name) && !STAGING.test(name)) continue
        if (this.jobs.has(name)) continue
        let files
        try { files = await fs.readdir(full) } catch { continue }
        let owned = this.entries.has(name)
        if (!owned && KEY.test(name) && await this._adopt(name)) owned = adopted = true
        let fresh = false
        for (const file of files) {
          // The list of checked files says nothing about whether a download
          // is still coming back.
          if (file.startsWith(VERIFIED) || file === UNFINISHED) continue
          const st = await stat(path.join(full, file))
          if (!st) continue
          const old = now - st.mtimeMs > STALE
          if (file.endsWith('.part') && old) {
            await fs.rm(path.join(full, file), { force: true })
            this._log('info', `Removed an unfinished download: ${name}/${file}`)
          } else if (!old) {
            fresh = true
          }
        }
        if (!owned && !fresh) await fs.rm(full, { recursive: true, force: true })
      } catch (err) {
        this._log('warn', `Could not clean up ${name} yet: ${err.message}`)
      }
    }
    return adopted
  }

  // A folder no entry owns, holding a whole model whose every file was
  // checked as it came in: its entry was lost, to an index that could not
  // be read or to another store on this folder that saved over it. Deleting
  // it would throw away a download of many gigabytes, so it is listed again,
  // without the repo it came from, which only the lost entry knew.
  async _adopt (id) {
    const folder = path.join(this.dir, id)
    const verified = await readVerified(folder)
    // Names from our own file, still kept to plain GGUF names in the folder.
    const usable = (name) => { try { return !name.includes('/') && !!checkFilePath(name) } catch { return false } }
    const first = Object.keys(verified).find((name) => usable(name) && kindOf(name) === 'model' && verified[name].sha256 === id)
    if (!first) return null
    const split = splitInfo(first)
    if (split && split.index !== 1) return null
    const shard = (i) => `${split.prefix}-${String(i).padStart(5, '0')}-of-${String(split.count).padStart(5, '0')}${first.slice(-5)}`
    const files = []
    let addedAt = 0
    for (const name of split ? Array.from({ length: split.count }, (_, i) => shard(i + 1)) : [first]) {
      const v = verified[name]
      const st = v ? await stat(path.join(folder, name)) : null
      if (!st || !st.isFile() || st.size !== v.bytes) return null
      files.push({ path: name, bytes: v.bytes, sha256: v.sha256 })
      addedAt = Math.max(addedAt, Math.round(st.mtimeMs))
    }
    const extras = []
    for (const [name, v] of Object.entries(verified)) {
      const kind = usable(name) ? kindOf(name) : null
      if (kind !== 'mmproj' && kind !== 'mtp' && kind !== 'dspark') continue
      const st = await stat(path.join(folder, name))
      if (st && st.isFile() && st.size === v.bytes) extras.push({ kind, path: name, bytes: v.bytes, sha256: v.sha256 })
    }
    let plan
    try {
      plan = await localPlan(files.map((f) => ({ file: path.join(folder, f.path), bytes: f.bytes })))
    } catch {
      return null
    }
    if (!plan.complete) return null
    const entry = makeEntry({ id, files, extras, plan })
    entry.addedAt = addedAt
    entry.alias = this.alias(entry)
    this.entries.set(id, entry)
    this.plans.set(id, plan)
    this._log('warn', `The model index had lost ${entry.name}; it is listed again`)
    return entry
  }

  _save () {
    const data = JSON.stringify({ version: 1, models: [...this.entries.values()] }, null, 2) + '\n'
    const run = this.saving.catch(() => {}).then(() => writeAtomic(path.join(this.dir, 'index.json'), data))
    this.saving = run
    return run
  }

  _find (ref) {
    if (typeof ref !== 'string' || !ref) return null
    return this.entries.get(ref) || [...this.entries.values()].find((e) => e.alias === ref) || null
  }

  _local (entry, file) {
    return entry.external ? file.path : path.join(this.dir, entry.id, fileName(file.path))
  }

  _modelFiles (entry) {
    return entry.files.map((f) => ({ file: this._local(entry, f), bytes: f.bytes }))
  }

  list () {
    return [...this.entries.values()].map(copy)
  }

  // By id or alias.
  get (ref) {
    const entry = this._find(ref)
    return entry ? copy(entry) : null
  }

  // The absolute path of a model's first file, the one llama.cpp opens.
  path (ref) {
    const entry = this._find(ref)
    return entry ? this._local(entry, entry.files[0]) : null
  }

  // The absolute paths of all of a model's files, first first, or null.
  files (ref) {
    const entry = this._find(ref)
    return entry ? entry.files.map((f) => this._local(entry, f)) : null
  }

  // The absolute path of a model's vision projector, MTP head or DSpark
  // guesser, if it has one.
  extraPath (ref, kind = 'mmproj') {
    const entry = this._find(ref)
    const extra = entry?.extras.find((x) => x.kind === kind)
    return extra ? this._local(entry, extra) : null
  }

  // Its size in bytes, or 0 when the model has none.
  extraBytes (ref, kind = 'mmproj') {
    const extra = this._find(ref)?.extras.find((x) => x.kind === kind)
    return extra && Number.isSafeInteger(extra.bytes) ? extra.bytes : 0
  }

  // Where a model pulled from the Hub came from, for a stage that fetches
  // its own part of it (llama/fill.js): { repo, revision, files }, or null
  // for one imported from the person's own files.
  source (ref) {
    const entry = this._find(ref)
    if (!entry || entry.external || !entry.repo || !entry.revision) return null
    return { repo: entry.repo, revision: entry.revision, files: entry.files.map((f) => f.path) }
  }

  // The layer plan from the model's own headers, read when it was added or
  // when the store opened.
  plan (ref) {
    const entry = this._find(ref)
    return entry ? this.plans.get(entry.id) || null : null
  }

  // "family:tag" from the first file's name, unique in this store. The
  // folders of an imported file are the person's own, not quantizations.
  alias (entry) {
    const file = entry.files?.[0]?.path || `${entry.name || 'model'}.gguf`
    const first = path.isAbsolute(file) ? fileName(file) : file
    const base = aliasFor(first, { repo: entry.repo, quant: entry.quant })
    const taken = new Set()
    for (const other of this.entries.values()) if (other.id !== entry.id && other.alias) taken.add(other.alias)
    let alias = base
    for (let n = 2; taken.has(alias); n++) alias = `${base}-${n}`
    return alias
  }

  // Starter models that fit in `memory` bytes, the largest first, one
  // quantization of each: the largest that fits. projector: the bytes of
  // the vision projector that comes with it, counted in need.
  // [{ repo, quant, file, name, why, bytes, sha256, projector, need, installed }]
  recommended ({ memory = Infinity, contextLength = 8192 } = {}) {
    // No memory free is room for nothing; only a missing number is no limit.
    const limit = typeof memory === 'number' && memory >= 0 ? memory : Infinity
    const out = []
    // By its file name too: the Hub may hold another build of it since.
    const installed = (s) => this.entries.has(s.sha256) || [...this.entries.values()].some((e) => e.repo === s.repo && e.files[0].path === s.file)
    for (const s of STARTERS) {
      if (out.some((r) => r.repo === s.repo)) continue
      const projector = s.mmproj?.bytes || 0
      const need = memoryNeed({
        blockCount: 1,
        layerBytes: [s.bytes],
        kvBytesPerToken: [s.kv],
        inputBytes: 0,
        outputBytes: 0,
        otherBytes: projectorNeed(projector),
        vocabSize: s.vocab
      }, { contextLength }).total
      if (need > limit) continue
      out.push({ repo: s.repo, quant: s.quant, file: s.file, name: s.name, why: s.why, bytes: s.bytes, sha256: s.sha256, ...(projector ? { projector } : {}), need, installed: installed(s) })
    }
    return out
  }

  // Downloads under way, for a progress list:
  // [{ repo, quant, received, total, file, files: [{ path, bytes }] }]
  // where file is the one coming in now. A split model is one download.
  downloads () {
    const out = []
    for (const job of this.jobs.values()) {
      if (job.controller.signal.aborted) continue
      out.push({
        repo: job.repo,
        quant: job.quant,
        received: job.received,
        total: job.total,
        file: job.file,
        files: [...job.model, ...job.extras].map((f) => ({ path: f.path, bytes: f.bytes }))
      })
    }
    return out
  }

  // Download a model from Hugging Face: { repo, quant } picks a quantization,
  // and its repo's vision projector comes along unless vision is false;
  // { repo, files } picks files (a vision projector or MTP head may be one).
  // A model the store has already gets only what it lacks, such as the
  // projector. Resolves with the store entry once every file is verified.
  async add ({ repo, quant = null, files = null, revision = 'main', vision = true } = {}, { onprogress, signal } = {}) {
    if (this.closed) throw new ModelError('The model store is closed', 'ERR_CLOSED')
    await this.ready()
    if (signal?.aborted) throw abortError(signal)
    if (!isRepo(repo)) throw new ModelError(`Not a Hugging Face model id: ${JSON.stringify(String(repo).slice(0, 200))}`, 'ERR_BAD_REPO')
    if (!isRevision(revision)) throw new ModelError(`Not a revision: ${JSON.stringify(String(revision).slice(0, 200))}`, 'ERR_BAD_REVISION')
    const chosen = await this._choose(repo, revision, { quant, files, vision: vision !== false, signal })
    const first = chosen.model[0]
    const id = first.sha256
    const key = id || '.staging-' + createHash('sha256').update(`${repo}\0${revision}\0${first.path}`).digest('hex').slice(0, 32)
    // Without a published checksum the id is only known after a download,
    // so a model from the same repo file stands in for it.
    const same = (e) => (id ? e.id === id : !e.external && e.repo === repo && e.files[0].path === first.path && e.files[0].bytes === first.bytes)

    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      // The listing took a while; the store may have closed meanwhile.
      if (this.closed) throw new ModelError('The model store is closed', 'ERR_CLOSED')
      let job = this.jobs.get(key)
      // A download on its way down is let go before a new one starts, so
      // two never write the same part file.
      if (job?.controller.signal.aborted) {
        await job.promise.catch(() => {})
        continue
      }
      // Whether this add started the download, with the extras it wants.
      let mine = false
      if (!job) {
        const existing = [...this.entries.values()].find(same)
        if (existing) {
          if (!sameModel(existing, chosen.model)) {
            throw new ModelError(`${existing.alias} starts with the same file as ${repo} ${chosen.quant || first.path} but has other weights; remove it to download this one`, 'ERR_CONFLICT')
          }
          const missing = missingExtras(existing, chosen.extras)
          if (missing.length === 0) return copy(existing)
          job = this._start(key, { repo, revision, quant: existing.quant, model: [], extras: missing, into: existing.id })
        } else {
          job = this._start(key, { repo, revision, quant: chosen.quant, model: chosen.model, extras: chosen.extras, into: null })
        }
        mine = true
      } else {
        const coming = job.into ? this.entries.get(job.into) : { files: job.model }
        if (coming && !sameModel(coming, chosen.model)) {
          throw new ModelError(`${repo} ${chosen.quant || first.path} starts with the same file as ${job.repo}${job.quant ? ` ${job.quant}` : ''}, which is downloading now, but has other weights; cancel that one to download this one`, 'ERR_CONFLICT')
        }
      }
      const entry = await this._join(job, { onprogress, signal })
      // A download another add started may not bring these extras; then
      // they come next.
      if (mine || missingExtras(entry, chosen.extras).length === 0) return entry
    }
  }

  // The vision projector a model here could add, as { path, bytes }, or
  // null when it has one already, has none in its repo, or came from no
  // repo. The repo is asked once per model, and the answer kept.
  async projector (ref, { signal } = {}) {
    await this.ready()
    const entry = this._find(ref)
    if (!entry || entry.external || !entry.repo) return null
    if (entry.extras.some((x) => x.kind === 'mmproj')) return null
    if (entry.projector !== undefined) return entry.projector ? { ...entry.projector } : null
    const { extras } = groupFiles(await this.hf.tree(entry.repo, { revision: entry.revision || 'main', signal }))
    const picked = pickProjector(extras.mmproj)
    const found = picked ? { path: picked.path, bytes: picked.bytes } : false
    const now = this.entries.get(entry.id)
    if (now && now.projector === undefined && !now.extras.some((x) => x.kind === 'mmproj')) {
      now.projector = found
      await this._save()
    }
    return found ? { ...found } : null
  }

  // Download the vision projector of a model here, the one projector()
  // names, and nothing else. Resolves with the entry, as add() does.
  async addProjector (ref, { onprogress, signal } = {}) {
    const projector = await this.projector(ref, { signal })
    const entry = this._find(ref)
    if (!entry || !projector) throw new ModelError('This model has no vision projector to add', 'ERR_NO_PROJECTOR')
    return this.add({ repo: entry.repo, revision: entry.revision || 'main', files: [entry.files[0].path, projector.path] }, { onprogress, signal })
  }

  async _choose (repo, revision, { quant, files, vision = true, guesses = true, signal }) {
    const all = await this.hf.tree(repo, { revision, signal })
    const { quants, extras: beside } = groupFiles(all)
    let group = null
    const extras = []
    if (Array.isArray(files) && files.length) {
      const byPath = new Map(all.map((f) => [f.path, f]))
      const picked = []
      for (const f of files) {
        const p = checkFilePath(typeof f === 'string' ? f : f?.path)
        const found = byPath.get(p)
        if (!found) throw new ModelError(`${repo} has no file ${p}`, 'ERR_HF_NOT_FOUND')
        const kind = kindOf(p)
        if (kind === 'mmproj' || kind === 'mtp' || kind === 'dspark') {
          if (extras.some((x) => x.kind === kind)) throw new ModelError(`Pick one ${kind} file`, 'ERR_BAD_PATH')
          extras.push({ kind, ...found })
        } else if (kind === 'model') {
          picked.push(found)
        } else {
          throw new ModelError(`${p} is not a model`, 'ERR_BAD_PATH')
        }
      }
      if (picked.length === 0) throw new ModelError('Pick the model file too, not only what goes with it', 'ERR_BAD_PATH')
      // One shard of a split model brings the others.
      group = quants.find((g) => g.files.some((f) => f.path === picked[0].path))
      if (picked.some((p) => !group.files.some((f) => f.path === p.path))) throw new ModelError('Pick the files of one model', 'ERR_BAD_PATH')
    } else {
      if (quants.length === 0) throw new ModelError(`${repo} has no GGUF models`, 'ERR_HF_NOT_FOUND')
      const have = quants.map((g) => g.quant || g.name).join(', ')
      let matches
      if (quant) {
        matches = quants.filter((g) => sameQuant(g.quant, quant))
        if (matches.length === 0) throw new ModelError(`${repo} has no ${quant} model (it has ${have})`, 'ERR_HF_NOT_FOUND')
      } else {
        // llama.cpp's -hf takes Q4_K_M when nobody says.
        matches = quants.length === 1 ? quants : quants.filter((g) => g.quant === 'Q4_K_M')
        if (matches.length === 0) throw new ModelError(`Pick a quantization of ${repo}: ${have}`, 'ERR_AMBIGUOUS')
      }
      if (matches.length > 1) throw new ModelError(`${repo} has more than one ${quant || 'Q4_K_M'} model; pick its files`, 'ERR_AMBIGUOUS')
      group = matches[0]
      // What reads images for it, if the repo has that.
      const projector = vision ? pickProjector(beside.mmproj) : null
      if (projector) extras.push({ kind: 'mmproj', ...projector })
      // What guesses ahead for it, if the repo has a DSpark guesser.
      const guesser = guesses ? pickGuesser(beside.dspark) : null
      if (guesser) extras.push({ kind: 'dspark', ...guesser })
    }
    if (!group.complete) throw new ModelError(`${repo} is missing shards of ${group.name}`, 'ERR_HF_NOT_FOUND')
    // Every file lands in one folder; names must not collide there, even on
    // a disk that ignores case.
    const names = new Set()
    for (const f of [...group.files, ...extras]) {
      const n = fileName(f.path).toLowerCase()
      if (names.has(n)) throw new ModelError(`Two files are named ${fileName(f.path)}`, 'ERR_BAD_PATH')
      names.add(n)
    }
    // Fresh objects: the job fills in checksums it computes.
    return { quant: group.quant, model: group.files.map((f) => ({ ...f })), extras }
  }

  _start (key, spec) {
    const files = [...spec.model, ...spec.extras]
    const job = {
      key,
      ...spec,
      controller: new AbortController(),
      waiters: new Set(),
      received: 0,
      base: 0,
      total: sum(files.map((f) => f.bytes)),
      file: files[0]?.path ?? null,
      verified: null,
      lastEmit: 0,
      cancelled: false
    }
    this.jobs.set(key, job)
    job.promise = this._run(job).finally(() => {
      if (this.jobs.get(key) === job) this.jobs.delete(key)
    })
    // Nobody may be waiting when it fails.
    job.promise.catch(() => {})
    return job
  }

  _join (job, { onprogress, signal }) {
    return new Promise((resolve, reject) => {
      const waiter = { onprogress }
      const onabort = () => {
        job.waiters.delete(waiter)
        // The last one waiting takes the download down. Its parts stay, so
        // the next add resumes them.
        if (job.waiters.size === 0) job.controller.abort(abortError(signal))
        reject(abortError(signal))
      }
      job.waiters.add(waiter)
      if (signal?.aborted) return onabort()
      signal?.addEventListener('abort', onabort, { once: true })
      job.promise.then((entry) => {
        signal?.removeEventListener('abort', onabort)
        resolve(copy(entry))
      }, (err) => {
        signal?.removeEventListener('abort', onabort)
        reject(err)
      })
    })
  }

  // Downloads cut off before they were done, such as by quitting, whose
  // parts are still here (listUnfinished). Adding one again picks it up.
  async unfinished () {
    await this.ready()
    return listUnfinished(this.dir, { owned: new Set(this.entries.keys()), busy: new Set(this.jobs.keys()) })
  }

  // Delete what one of them left. Returns whether it did.
  async discard (id) {
    await this.ready()
    return discardUnfinished(this.dir, id, { owned: new Set(this.entries.keys()), busy: new Set(this.jobs.keys()) })
  }

  // What this download is, kept in its folder until it is done. Only a
  // help for listing it later: a download goes on without it.
  async _markUnfinished (job, folder) {
    const record = {
      version: 1,
      repo: job.repo,
      revision: job.revision,
      quant: job.quant || null,
      files: job.model.map((f) => ({ path: f.path, bytes: f.bytes })),
      extras: job.extras.map((x) => ({ kind: x.kind, path: x.path, bytes: x.bytes })),
      at: Date.now()
    }
    await fs.writeFile(path.join(folder, UNFINISHED), JSON.stringify(record)).catch(() => {})
  }

  // Stop downloads of `repo` (one quantization, or all). Their parts are
  // deleted. Returns whether there was one.
  cancel (repo, quant = null) {
    let found = false
    for (const job of this.jobs.values()) {
      if (job.repo !== repo || (quant && !sameQuant(job.quant, quant))) continue
      job.cancelled = true
      job.controller.abort(new ModelError('The download was cancelled', 'ERR_CANCELLED'))
      found = true
    }
    return found
  }

  // The files of a model one after another, so a split model is one
  // download with one total. Nothing reaches the index until every shard is
  // in and checked.
  async _run (job) {
    const signal = job.controller.signal
    const files = [...job.model, ...job.extras]
    const folder = path.join(this.dir, job.into || job.key)
    try {
      // Room for the whole model up front, not shard by shard: a 32-shard
      // download that fills the disk at shard 20 helps nobody. Bytes already
      // here from an earlier run count as done.
      let present = 0
      for (const f of files) {
        const final = path.join(folder, fileName(f.path))
        const done = await stat(final)
        const part = done && done.size === f.bytes ? null : await stat(final + '.part')
        present += done && done.size === f.bytes ? f.bytes : part && part.size <= f.bytes ? part.size : 0
      }
      await this._checkSpace(job.total - present)
      if (signal.aborted) throw abortError(signal)
      await fs.mkdir(folder, { recursive: true })
      if (!job.into) await this._markUnfinished(job, folder)
      job.verified = await readVerified(folder)
      for (const f of files) {
        job.file = f.path
        await this._fetch(job, folder, f)
        job.base += f.bytes
        job.received = job.base
        this._progress(job)
      }
      job.received = job.total
      this._progress(job, true)
      return await this._register(job, folder)
    } catch (err) {
      if (job.cancelled) await this._discard(job, folder)
      else if (!job.into) await this._unmarkIfEmpty(folder)
      if (signal.aborted) throw signal.reason instanceof ModelError ? signal.reason : abortError(signal)
      throw err
    }
  }

  // A download that failed with nothing left to pick up, such as a file
  // whose checksum did not match, is not unfinished: its record goes.
  async _unmarkIfEmpty (folder) {
    let names
    try { names = await fs.readdir(folder) } catch { return }
    if (names.some((name) => name !== UNFINISHED && !name.startsWith(VERIFIED))) return
    await fs.rm(path.join(folder, UNFINISHED), { force: true }).catch(() => {})
  }

  // What a cancelled download leaves behind goes: its whole folder, or only
  // its own files when it was adding extras to a model already here.
  async _discard (job, folder) {
    if (!job.into) return fs.rm(folder, { recursive: true, force: true }).catch(() => {})
    for (const x of job.extras) {
      const final = path.join(folder, fileName(x.path))
      await fs.rm(final + '.part', { force: true }).catch(() => {})
      const entry = this.entries.get(job.into)
      if (!entry?.extras.some((e) => e.kind === x.kind && sameFile(e, x))) await fs.rm(final, { force: true }).catch(() => {})
    }
  }

  async _checkSpace (bytes) {
    if (bytes <= 0) return
    let st
    try {
      st = await this.statfs(this.dir)
    } catch (err) {
      this._log('warn', `Cannot tell how much disk space is free: ${err.message}`)
      return
    }
    const free = Number(st.bavail) * Number(st.frsize || st.bsize)
    if (!Number.isFinite(free)) return
    if (free < bytes + SPACE_MARGIN) {
      throw new ModelError(`Not enough disk space: the download needs ${gib(bytes)} plus ${gib(SPACE_MARGIN)} to spare, and ${gib(free)} is free`, 'ERR_NO_SPACE', { need: bytes + SPACE_MARGIN, free })
    }
  }

  _progress (job, force = false) {
    const now = Date.now()
    if (!force && now - job.lastEmit < PROGRESS_INTERVAL) return
    job.lastEmit = now
    const event = { repo: job.repo, quant: job.quant, received: job.received, total: job.total, file: job.file }
    this._emit('progress', event)
    for (const waiter of job.waiters) {
      try { waiter.onprogress?.(event) } catch {}
    }
  }

  // Listeners only hear about it: one that throws (a closed IPC channel,
  // say) must not fail a download or a removal that already happened.
  _emit (name, value) {
    try {
      this.emit(name, value)
    } catch (err) {
      this._log('warn', `A ${name} listener failed: ${err.message}`)
    }
  }

  // A file this download checked on an earlier run, recorded so a resumed
  // download of a large model does not read every finished shard again.
  async _verified (job, folder, file) {
    job.verified[fileName(file.path)] = { sha256: file.sha256, bytes: file.bytes }
    try {
      await writeAtomic(path.join(folder, VERIFIED), JSON.stringify(job.verified) + '\n')
    } catch (err) {
      // Only a shortcut for next time: without it the file is hashed again.
      this._log('warn', `Could not note that ${file.path} is complete: ${err.message}`)
    }
  }

  // One file into its folder: resumed from its part, retried when the
  // connection drops, checked against its checksum before it gets its name.
  async _fetch (job, folder, file) {
    const signal = job.controller.signal
    const name = fileName(file.path)
    const final = path.join(folder, name)
    const part = final + '.part'
    const done = await stat(final)
    if (done && done.size === file.bytes) {
      // Finished on an earlier run of a download that did not complete.
      const known = job.verified[name]
      if (file.sha256 && known && known.sha256 === file.sha256 && known.bytes === file.bytes) return
      const digest = await hashFile(final, file.bytes, { signal })
      if (await matches(file, digest, final, signal)) {
        file.sha256 = digest
        await this._verified(job, folder, file)
        return
      }
      // Another version of the file, from before the repo changed.
      await fs.rm(final, { force: true })
    }
    let state = null
    // The most bytes of this file in hand so far, -1 before the part is read.
    let furthest = -1
    for (let attempt = 0; ; attempt++) {
      try {
        // Bytes already in the part count as received while they are
        // hashed again, which takes a while for a large shard.
        state = await this._resume(part, file, state, signal, (size) => {
          job.received = job.base + size
          this._progress(job)
        })
        if (furthest < 0) furthest = state.size
        job.received = job.base + state.size
        if (state.size < file.bytes) await this._stream(job, file, part, state)
        break
      } catch (err) {
        if (signal.aborted) throw err
        if (err.code === 'ERR_SIZE') await fs.rm(part, { force: true })
        // A connection that got further than any before it starts the count
        // again, so a long download outlasts a flaky network. One that only
        // starts over (a server that ignores Range) still gives up.
        if (furthest >= 0 && state.size > furthest) { furthest = state.size; attempt = 0 }
        if (!retryable(err) || attempt >= this.retries) throw err
        this._log('warn', `Download of ${file.path} broke off (${err.message}); resuming`)
        await sleep(Math.min(this.retryDelay * 2 ** attempt, MAX_RETRY_DELAY), signal)
      }
    }
    const digest = state.hash.digest('hex')
    if (!(await matches(file, digest, part, signal))) {
      await fs.rm(part, { force: true })
      throw new ModelError(`${file.path} does not match its checksum, so it was deleted`, 'ERR_CHECKSUM', file.sha256 ? { expected: file.sha256, actual: digest } : { expected: file.blob })
    }
    file.sha256 = digest
    await rename(part, final)
    await this._verified(job, folder, file)
  }

  // Where a part file stands: the hash of the bytes in it and how many there
  // are. Bytes from an earlier run are hashed again before more are added.
  async _resume (part, file, state, signal, onsize) {
    const st = await stat(part)
    const size = st ? st.size : 0
    if (state && size >= state.size) {
      // Our own bytes from the last attempt. Anything after what the hash
      // has seen is cut off.
      if (size > state.size) await fs.truncate(part, state.size)
      return state
    }
    const hash = createHash('sha256')
    if (size > file.bytes) {
      await fs.rm(part, { force: true })
      return { hash, size: 0 }
    }
    onsize?.(size)
    await hashInto(hash, part, size, { signal })
    return { hash, size }
  }

  async _stream (job, file, part, state) {
    const signal = job.controller.signal
    const res = await this.hf.download(job.repo, file.path, { revision: job.revision, start: state.size, size: file.bytes, signal })
    if (res.status === 416) throw new ModelError(`${file.path} changed on Hugging Face since it was listed`, 'ERR_SIZE')
    if (res.start !== state.size) {
      // The server ignored the Range and sends the file from the start.
      state.hash = createHash('sha256')
      state.size = 0
    }
    let fh
    try {
      fh = await fs.open(part, state.size === 0 ? 'w' : 'r+')
    } catch (err) {
      await res.cancel?.()
      throw err
    }
    let pending = []
    let pendingBytes = 0
    const flush = async () => {
      if (pendingBytes === 0) return
      const buf = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes)
      pending = []
      pendingBytes = 0
      try {
        await writeAll(fh, buf, state.size)
      } catch (err) {
        if (err.code === 'ENOSPC') throw new ModelError('The disk is full; the download stopped and resumes from here', 'ERR_NO_SPACE', { cause: err })
        throw err
      }
      state.hash.update(buf)
      state.size += buf.byteLength
    }
    try {
      for await (const chunk of res.chunks) {
        if (state.size + pendingBytes + chunk.byteLength > file.bytes) throw new ModelError(`${file.path} is larger than listed`, 'ERR_SIZE')
        pending.push(chunk)
        pendingBytes += chunk.byteLength
        if (pendingBytes >= FLUSH) await flush()
        job.received = job.base + state.size + pendingBytes
        this._progress(job)
      }
      await flush()
      // On the disk before the file gets its final name, which the next run
      // takes as checked.
      if (state.size === file.bytes) await fh.sync()
    } catch (err) {
      // Bytes that arrived before the connection broke are good; keep them.
      if (err.code !== 'ERR_SIZE' && err.code !== 'ERR_NO_SPACE') await flush().catch(() => {})
      throw err
    } finally {
      await fh.close()
    }
    if (state.size < file.bytes) throw new ModelError(`The download of ${file.path} ended early`, 'ERR_NETWORK')
  }

  async _register (job, folder) {
    if (job.into) {
      const entry = this.entries.get(job.into)
      if (!entry) throw new ModelError('The model was removed during the download', 'ERR_NOT_FOUND')
      // An imported model's paths are absolute, as the person's files are
      // wherever they keep them; what came from Hugging Face is in the store.
      // One of each kind: llama.cpp takes one projector, and the one asked
      // for now takes the place of the one before.
      const replaced = []
      for (const x of job.extras) {
        const extra = { kind: x.kind, path: entry.external ? path.join(folder, fileName(x.path)) : x.path, bytes: x.bytes, sha256: x.sha256 }
        for (const e of entry.extras) if (e.kind === x.kind) replaced.push(this._local(entry, e))
        entry.extras = [...entry.extras.filter((e) => e.kind !== x.kind), extra]
      }
      await this._save()
      const kept = new Set(entry.extras.map((e) => this._local(entry, e)))
      for (const file of replaced) if (!kept.has(file)) await fs.rm(file, { force: true }).catch(() => {})
      return entry
    }
    const id = job.model[0].sha256
    if (folder !== path.join(this.dir, id)) {
      // A file without a published checksum: now its id is known.
      const target = path.join(this.dir, id)
      if (this.entries.has(id)) {
        await fs.rm(folder, { recursive: true, force: true })
        return this.entries.get(id)
      }
      await removeAll(target)
      await rename(folder, target)
      folder = target
    }
    // Done: the folder is the model's, no longer a download's.
    await fs.rm(path.join(folder, UNFINISHED), { force: true }).catch(() => {})
    if (this.entries.has(id)) return this.entries.get(id)
    let plan
    try {
      plan = await localPlan(job.model.map((f) => ({ file: path.join(folder, fileName(f.path)), bytes: f.bytes })))
      // The file names said every shard was there; the headers must agree,
      // or llama.cpp will not load it.
      if (!plan.complete) throw new Error(`its headers say the model is in ${plan.splitCount} files`)
    } catch (err) {
      await fs.rm(folder, { recursive: true, force: true })
      throw new ModelError(`${job.model[0].path} is not a usable GGUF file (${err.message})`, 'ERR_GGUF', { cause: err })
    }
    const entry = makeEntry({ id, repo: job.repo, revision: job.revision, files: job.model, extras: job.extras, quant: job.quant, plan })
    entry.alias = this.alias(entry)
    this.entries.set(id, entry)
    this.plans.set(id, plan)
    await this._save()
    this._emit('added', copy(entry))
    return entry
  }

  // Register a GGUF file already on this device without copying it. The
  // file is hashed for its id; a split model is imported from its first file.
  async importFile (file, { onprogress, signal } = {}) {
    if (this.closed) throw new ModelError('The model store is closed', 'ERR_CLOSED')
    await this.ready()
    const first = path.resolve(String(file))
    const st = await stat(first)
    if (st?.isDirectory()) throw new ModelError(`${first} is a folder: give the GGUF file in it`, 'ERR_NOT_FOUND')
    if (!st || !st.isFile()) throw new ModelError(`No such file: ${first}`, 'ERR_NOT_FOUND')
    let files = [{ path: first, bytes: st.size, sha256: null }]
    const split = splitInfo(first)
    if (split) {
      if (split.index !== 1) throw new ModelError('Import the first file of a split model', 'ERR_BAD_PATH')
      const ext = first.slice(-5)
      files = []
      for (let i = 1; i <= split.count; i++) {
        const p = `${split.prefix}-${String(i).padStart(5, '0')}-of-${String(split.count).padStart(5, '0')}${ext}`
        const s = await stat(p)
        if (!s || !s.isFile()) throw new ModelError(`A shard of the model is missing: ${p}`, 'ERR_NOT_FOUND')
        files.push({ path: p, bytes: s.size, sha256: null })
      }
    }
    // The header first: a file that is not GGUF is refused before hashing.
    let plan
    try {
      plan = await localPlan(files.map((f) => ({ file: f.path, bytes: f.bytes })))
    } catch (err) {
      throw new ModelError(`${first} is not a usable GGUF file (${err.message})`, 'ERR_GGUF', { cause: err })
    }
    // llama.cpp finds the other files of a split model by their names, so a
    // file whose header counts more of them than are here is no model.
    if (!plan.complete) {
      const n = String(plan.splitCount).padStart(5, '0')
      throw new ModelError(`${first} is one of the ${plan.splitCount} files of a split model; import its first file, named like model-00001-of-${n}.gguf, with the others beside it`, 'ERR_BAD_PATH')
    }
    const total = sum(files.map((f) => f.bytes))
    // The file's own name, or its header: the folders above it are the
    // person's, whatever they are called.
    const job = { repo: null, quant: quantOf(path.basename(first))?.quant || plan.quant, received: 0, total, file: null, lastEmit: 0, waiters: new Set([{ onprogress }]) }
    // Hashing a large file takes minutes; closing the store stops it.
    const stop = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal
    for (const f of files) {
      job.file = f.path
      f.sha256 = await hashFile(f.path, f.bytes, { signal: stop, onbytes: (n) => { job.received += n; this._progress(job) } })
    }
    if (stop.aborted) throw abortError(stop)
    this._progress(job, true)
    const id = files[0].sha256
    const existing = this.entries.get(id)
    if (existing) return copy(existing)
    const entry = makeEntry({ id, files, quant: job.quant, plan, external: true })
    entry.alias = this.alias(entry)
    this.entries.set(id, entry)
    this.plans.set(id, plan)
    await this._save()
    this._emit('added', copy(entry))
    return copy(entry)
  }

  // Forget a model. Downloaded files are deleted; imported ones are left
  // where they are.
  async remove (ref) {
    await this.ready()
    const entry = this._find(ref)
    if (!entry) return false
    const job = this.jobs.get(entry.id)
    if (job) {
      job.cancelled = true
      job.controller.abort(new ModelError('The model was removed', 'ERR_CANCELLED'))
      await job.promise.catch(() => {})
    }
    const folder = path.join(this.dir, entry.id)
    // Its list of checked files goes first, so a folder left behind is not
    // taken back as a lost model at the next start.
    if (!entry.external) await fs.rm(path.join(folder, VERIFIED), { force: true }).catch(() => {})
    this.entries.delete(entry.id)
    this.plans.delete(entry.id)
    await this._save()
    if (!entry.external) {
      // A file still open elsewhere (Windows) is left for the sweep at the
      // next start; the model is gone from the index either way.
      await fs.rm(folder, { recursive: true, force: true }).catch((err) => {
        this._log('warn', `Could not delete the files of ${entry.name} yet: ${err.message}`)
      })
    } else {
      // An imported model's own files stay where they are. A projector the
      // store downloaded for it is the store's, and goes.
      for (const x of entry.extras) {
        if (path.dirname(x.path) === folder) await fs.rm(x.path, { force: true }).catch(() => {})
      }
      await fs.rm(path.join(folder, VERIFIED), { force: true }).catch(() => {})
      await fs.rmdir(folder).catch(() => {})
    }
    this._emit('removed', copy(entry))
    return true
  }

  // Stop every download, keeping their parts for next time.
  async close () {
    this.closed = true
    this.controller.abort(new ModelError('The model store closed', 'ERR_ABORTED'))
    const jobs = [...this.jobs.values()]
    for (const job of jobs) job.controller.abort(new ModelError('The model store closed', 'ERR_ABORTED'))
    await Promise.all(jobs.map((job) => job.promise.catch(() => {})))
    await this.saving.catch(() => {})
  }
}
