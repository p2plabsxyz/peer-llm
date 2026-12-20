// Finding GGUF models on Hugging Face and reading their headers before
// anyone downloads them.
//
// Every request has a timeout and follows redirects by hand, so the token
// only ever goes to the Hub itself. Downloads redirect to a CDN, which must
// never see it.

import { readGGUF, modelPlan } from '../../gguf.js'
import { cleanString } from '../../protocol.js'
import { ModelError, isRepo, isRevision, checkFilePath, splitInfo, quantOf, sameQuant, kindOf, baseName } from './names.js'

export const HF_ENDPOINT = 'https://huggingface.co'

// How long the Hub may take to answer a request.
const TIMEOUT = 30_000
// A body that sends nothing for this long is stopped. Only silence stops a
// download, however long it takes.
const IDLE_TIMEOUT = 60_000
const MAX_REDIRECTS = 8
const MAX_JSON = 32 * 1024 * 1024
// The tree listing pages at 1000 files.
const MAX_PAGES = 50
// The first read of a header. The first file of a model carries the
// vocabulary, which makes its header up to ~10 MB; the other shards of a
// split model only name their tensors, a few kilobytes each.
const FIRST_READ = 2 * 1024 * 1024
const SHARD_READ = 256 * 1024
// The most of a header read from the Hub. Real ones stay under 16 MB; a
// file that says it needs more is no model anyone planned, and plan() reads
// several at once.
const MAX_HEADER = 64 * 1024 * 1024
// Headers read at once when planning a split model.
const PLAN_READS = 4
const SORTS = new Set(['downloads', 'likes', 'lastModified', 'trendingScore', 'createdAt'])
const SHA256 = /^[0-9a-f]{64}$/

export function abortError (signal) {
  const reason = signal?.reason
  if (reason instanceof ModelError) return reason
  return new ModelError('The request was aborted', 'ERR_ABORTED', { cause: reason })
}

// A signal that fires with the caller's signal or after `ms`.
function deadline (signal, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new ModelError('Hugging Face did not answer in time', 'ERR_TIMEOUT')), ms)
  const onabort = () => controller.abort(abortError(signal))
  if (signal?.aborted) onabort()
  else signal?.addEventListener('abort', onabort, { once: true })
  return {
    signal: controller.signal,
    clear () {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onabort)
    }
  }
}

// What a failed fetch or body read turns into: the abort reason when it was
// aborted, otherwise a network error.
function failure (err, signal) {
  if (signal?.aborted) return abortError(signal)
  if (err instanceof ModelError) return err
  const why = err?.cause?.code || err?.cause?.message || err?.message || 'network error'
  return new ModelError(`Could not reach Hugging Face (${why})`, 'ERR_NETWORK', { cause: err })
}

async function discard (res) {
  try { await res.body?.cancel() } catch {}
}

async function httpError (res, what) {
  const code = res.headers.get('x-error-code') || ''
  const message = cleanString(res.headers.get('x-error-message') || '', 200)
  await discard(res)
  const status = res.status
  const extra = { status, hfCode: code || null }
  if (code === 'GatedRepo') return new ModelError(`${what} is gated: accept its terms on Hugging Face and use a token`, 'ERR_HF_GATED', extra)
  // The Hub answers 401 for a repo that does not exist, so nobody can probe
  // for private ones.
  if (status === 401 || status === 403) return new ModelError(`${what} was not found on Hugging Face, or it is private`, 'ERR_HF_AUTH', extra)
  if (status === 404) return new ModelError(`${what} was not found on Hugging Face${message ? ` (${message})` : ''}`, 'ERR_HF_NOT_FOUND', extra)
  if (status === 429) return new ModelError('Hugging Face is limiting requests; try again in a few minutes', 'ERR_HF_RATE_LIMIT', extra)
  return new ModelError(`Hugging Face answered ${status}${message ? ` (${message})` : ''}`, 'ERR_HF_HTTP', extra)
}

function parseContentRange (value) {
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value || '')
  if (!m) return null
  return { start: Number(m[1]), end: Number(m[2]) + 1, total: m[3] === '*' ? null : Number(m[3]) }
}

// The body's length, or null for a chunked answer that does not say.
function contentLength (res) {
  const value = res.headers.get('content-length')
  return value !== null && /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
}

function nextLink (header) {
  for (const part of (header || '').split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part)
    if (m) return m[1]
  }
  return null
}

function count (v) {
  return Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function date (v) {
  return typeof v === 'string' && v.length < 64 && Number.isFinite(Date.parse(v)) ? v : null
}

function searchResult (item) {
  if (!item || typeof item !== 'object' || !isRepo(item.id)) return null
  const tags = Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string').slice(0, 64).map((t) => cleanString(t, 128)) : []
  return {
    repo: item.id,
    downloads: count(item.downloads),
    likes: count(item.likes),
    updated: date(item.lastModified) || date(item.createdAt),
    tags,
    pipeline: typeof item.pipeline_tag === 'string' ? cleanString(item.pipeline_tag, 64) : null,
    gated: !!item.gated
  }
}

// A file kept outside LFS has no SHA-256 in the listing, only its git blob
// id (SHA-1 of "blob <size>\0" and the bytes), which is checked instead.
const BLOB = /^[0-9a-f]{40}$/

function treeFile (item) {
  if (!item || item.type !== 'file' || typeof item.path !== 'string') return null
  try { checkFilePath(item.path) } catch { return null }
  if (!Number.isSafeInteger(item.size) || item.size < 0) return null
  const oid = item.lfs?.oid
  const sha256 = typeof oid === 'string' && SHA256.test(oid) ? oid : null
  const file = { path: item.path, bytes: item.size, sha256 }
  if (!sha256 && !item.lfs && typeof item.oid === 'string' && BLOB.test(item.oid)) file.blob = item.oid
  return file
}

function byShard (a, b) {
  return (splitInfo(a.path)?.index || 0) - (splitInfo(b.path)?.index || 0)
}

// Group a repo's GGUF files: one entry per quantization with every shard of
// a split model, plus the vision projectors and MTP heads beside them.
export function groupFiles (files) {
  const groups = new Map()
  const extras = { mmproj: [], mtp: [], dspark: [] }
  for (const file of files) {
    const kind = kindOf(file.path)
    if (kind === 'imatrix') continue
    const q = quantOf(file.path)
    if (kind !== 'model') {
      extras[kind].push({ ...file, quant: q ? q.quant : null })
      continue
    }
    const split = splitInfo(file.path)
    const key = split ? `${split.prefix}\0${split.count}` : file.path
    let group = groups.get(key)
    if (!group) {
      group = { quant: q ? q.quant : null, name: baseName(file.path), files: [], bytes: 0, shards: split ? split.count : 1, complete: false }
      groups.set(key, group)
    }
    group.files.push(file)
    group.bytes += file.bytes
  }
  const quants = [...groups.values()]
  for (const group of quants) {
    group.files.sort(byShard)
    group.complete = group.shards === 1
      ? group.files.length === 1
      : group.files.length === group.shards && group.files.every((f, i) => splitInfo(f.path).index === i + 1)
  }
  quants.sort((a, b) => a.bytes - b.bytes || a.name.localeCompare(b.name))
  for (const list of Object.values(extras)) list.sort((a, b) => a.bytes - b.bytes)
  return { quants, extras }
}

// The DSpark guesser to download with a model, from groupFiles' extras: a
// model trained with one (DeepSeek V4 Flash 0731) guesses several tokens a
// pass with it (lib/guesses.js). Q8_0 first, as llama.cpp finds it beside
// the model itself, then the smallest. null when the repo has none.
export function pickGuesser (list) {
  const files = (Array.isArray(list) ? list : []).filter((f) => f && typeof f.path === 'string' && Number.isSafeInteger(f.bytes) && f.bytes > 0)
  if (files.length === 0) return null
  const q8 = files.filter((f) => /q8_0/i.test(f.path)).sort((a, b) => a.bytes - b.bytes)
  return q8[0] || files.slice().sort((a, b) => a.bytes - b.bytes)[0]
}

// Vision projectors in the order one is picked: F16 runs on every backend,
// Q8_0 is smaller and does too, BF16 and F32 are larger.
const PROJECTORS = ['F16', 'Q8_0', 'BF16', 'F32']

// The vision projector to download with a model, from groupFiles' extras:
// by PROJECTORS, then the smallest. null when the repo has none.
export function pickProjector (list) {
  const files = (Array.isArray(list) ? list : []).filter((f) => f && typeof f.path === 'string' && Number.isSafeInteger(f.bytes) && f.bytes > 0)
  if (files.length === 0) return null
  const rank = (f) => {
    const i = PROJECTORS.findIndex((q) => sameQuant(f.quant, q))
    return i === -1 ? PROJECTORS.length : i
  }
  const best = files.slice().sort((a, b) => rank(a) - rank(b) || a.bytes - b.bytes || a.path.localeCompare(b.path))[0]
  return { path: best.path, bytes: best.bytes, sha256: best.sha256 ?? null, ...(best.blob ? { blob: best.blob } : {}) }
}

export class HFClient {
  constructor ({ endpoint = HF_ENDPOINT, token = null, fetch = globalThis.fetch, timeout = TIMEOUT, idleTimeout = IDLE_TIMEOUT } = {}) {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ModelError('The Hugging Face endpoint must be an http(s) URL', 'ERR_BAD_ENDPOINT')
    this.origin = url.origin
    this.endpoint = url.origin + url.pathname.replace(/\/+$/, '')
    this.token = token || null
    this._fetch = fetch
    this.timeout = timeout
    this.idleTimeout = idleTimeout
  }

  // One request, redirects followed by hand, until the answer's headers
  // arrive or `timeout` passes. The body is left for chunks() to read.
  async request (url, { headers = {}, signal } = {}) {
    const d = deadline(signal, this.timeout)
    const fetch = this._fetch
    let current = new URL(url)
    try {
      for (let hops = 0; ; hops++) {
        const h = { ...headers }
        // Only the Hub gets the token, never the CDN it redirects to.
        if (this.token && current.origin === this.origin) h.authorization = `Bearer ${this.token}`
        let res
        try {
          res = await fetch(current.href, { headers: h, redirect: 'manual', signal: d.signal })
        } catch (err) {
          throw failure(err, d.signal)
        }
        if (res.status < 300 || res.status >= 400 || res.status === 304) return res
        const location = res.headers.get('location')
        await discard(res)
        if (!location) throw new ModelError(`Hugging Face answered ${res.status} without a location`, 'ERR_HF_HTTP', { status: res.status })
        if (hops >= MAX_REDIRECTS) throw new ModelError('Hugging Face redirected too many times', 'ERR_HF_HTTP')
        const next = new URL(location, current)
        const downgrade = current.protocol === 'https:' && next.protocol !== 'https:'
        if (downgrade || (next.protocol !== 'https:' && next.protocol !== 'http:')) {
          throw new ModelError('Hugging Face redirected to an insecure address', 'ERR_HF_REDIRECT')
        }
        current = next
      }
    } finally {
      d.clear()
    }
  }

  // The body of an answer, chunk by chunk. Stops with ERR_TIMEOUT when the
  // server goes quiet and with the abort reason when `signal` fires.
  async * chunks (res, { signal } = {}) {
    // A 204 or a HEAD answer has no body at all.
    if (!res.body) return
    const reader = res.body.getReader()
    const onabort = () => reader.cancel().catch(() => {})
    signal?.addEventListener('abort', onabort, { once: true })
    let stalled = false
    let done = false
    try {
      for (;;) {
        if (signal?.aborted) throw abortError(signal)
        const timer = setTimeout(() => { stalled = true; reader.cancel().catch(() => {}) }, this.idleTimeout)
        let step
        try {
          step = await reader.read()
        } catch (err) {
          if (stalled) throw new ModelError('The download stalled', 'ERR_TIMEOUT')
          throw failure(err, signal)
        } finally {
          clearTimeout(timer)
        }
        // A cancelled reader ends the stream as if it were done.
        if (signal?.aborted) throw abortError(signal)
        if (stalled) throw new ModelError('The download stalled', 'ERR_TIMEOUT')
        if (step.done) { done = true; return }
        yield step.value
      }
    } finally {
      signal?.removeEventListener('abort', onabort)
      if (!done) reader.cancel().catch(() => {})
    }
  }

  // Up to `max` bytes of a body. The rest is never read, so a server that
  // ignores Range does not send a whole model.
  async _read (res, max, signal) {
    const parts = []
    let length = 0
    if (max > 0) {
      for await (const chunk of this.chunks(res, { signal })) {
        const part = chunk.byteLength > max - length ? chunk.subarray(0, max - length) : chunk
        parts.push(part)
        length += part.byteLength
        if (length >= max) break
      }
    } else {
      await discard(res)
    }
    return Buffer.concat(parts, length)
  }

  async _json (url, what, { signal } = {}) {
    const res = await this.request(url, { headers: { accept: 'application/json' }, signal })
    if (!res.ok) throw await httpError(res, what)
    if (Number(res.headers.get('content-length')) > MAX_JSON) {
      await discard(res)
      throw new ModelError('Hugging Face sent too large an answer', 'ERR_HF_BAD_ANSWER')
    }
    const body = await this._read(res, MAX_JSON + 1, signal)
    if (body.byteLength > MAX_JSON) throw new ModelError('Hugging Face sent too large an answer', 'ERR_HF_BAD_ANSWER')
    try {
      return { data: JSON.parse(body.toString('utf8')), link: res.headers.get('link') }
    } catch {
      throw new ModelError('Hugging Face sent an answer that is not JSON', 'ERR_HF_BAD_ANSWER')
    }
  }

  _repo (repo) {
    if (!isRepo(repo)) throw new ModelError(`Not a Hugging Face model id: ${JSON.stringify(String(repo).slice(0, 200))}`, 'ERR_BAD_REPO')
    return repo
  }

  _revision (revision) {
    if (!isRevision(revision)) throw new ModelError(`Not a revision: ${JSON.stringify(String(revision).slice(0, 200))}`, 'ERR_BAD_REVISION')
    return encodeURIComponent(revision)
  }

  // GGUF models matching `query`, most downloaded first by default.
  async search (query = '', { limit = 20, sort = 'downloads', signal } = {}) {
    const q = cleanString(String(query ?? ''), 200).trim()
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 20))
    const by = sort === 'updated' ? 'lastModified' : SORTS.has(sort) ? sort : 'downloads'
    const params = new URLSearchParams()
    if (q) params.set('search', q)
    params.set('filter', 'gguf')
    params.set('sort', by)
    params.set('direction', '-1')
    params.set('limit', String(n))
    // Without expand the Hub leaves out lastModified.
    for (const field of ['downloads', 'likes', 'lastModified', 'tags', 'pipeline_tag', 'gated']) params.append('expand[]', field)
    const { data } = await this._json(`${this.endpoint}/api/models?${params}`, 'The search', { signal })
    if (!Array.isArray(data)) throw new ModelError('Hugging Face sent an unexpected answer', 'ERR_HF_BAD_ANSWER')
    return data.slice(0, n).map(searchResult).filter(Boolean)
  }

  // Every GGUF file in a repo: [{ path, bytes, sha256, blob }]. sha256 is the
  // LFS object id, null for the rare file kept outside LFS, which has its
  // git blob id in `blob` instead.
  async tree (repo, { revision = 'main', signal } = {}) {
    this._repo(repo)
    let url = `${this.endpoint}/api/models/${repo}/tree/${this._revision(revision)}?recursive=true`
    const files = []
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const { data, link } = await this._json(url, repo, { signal })
      if (!Array.isArray(data)) throw new ModelError('Hugging Face sent an unexpected answer', 'ERR_HF_BAD_ANSWER')
      for (const item of data) {
        const file = treeFile(item)
        if (file) files.push(file)
      }
      const next = nextLink(link)
      // Pages must stay on the Hub, which is where the token goes.
      url = next && new URL(next, url).origin === this.origin ? new URL(next, url).href : null
    }
    return files
  }

  // A repo's GGUF files grouped by quantization:
  // { quants: [{ quant, name, files, bytes, shards, complete }], extras: { mmproj, mtp } }
  async files (repo, { revision = 'main', signal } = {}) {
    return groupFiles(await this.tree(repo, { revision, signal }))
  }

  // What the Hub knows about a model without reading any file.
  async info (repo, { signal } = {}) {
    this._repo(repo)
    const params = new URLSearchParams()
    for (const field of ['gguf', 'cardData', 'pipeline_tag']) params.append('expand[]', field)
    const { data } = await this._json(`${this.endpoint}/api/models/${repo}?${params}`, repo, { signal })
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ModelError('Hugging Face sent an unexpected answer', 'ERR_HF_BAD_ANSWER')
    const gguf = data.gguf && typeof data.gguf === 'object' ? data.gguf : {}
    const card = data.cardData && typeof data.cardData === 'object' ? data.cardData : {}
    const license = Array.isArray(card.license) ? card.license[0] : card.license
    const pipeline = data.pipeline_tag || card.pipeline_tag
    return {
      architecture: typeof gguf.architecture === 'string' ? cleanString(gguf.architecture, 64) : null,
      parameters: Number.isSafeInteger(gguf.total) && gguf.total > 0 ? gguf.total : null,
      contextLength: Number.isSafeInteger(gguf.context_length) && gguf.context_length > 0 ? gguf.context_length : null,
      license: typeof license === 'string' ? cleanString(license, 64) : null,
      pipeline: typeof pipeline === 'string' ? cleanString(pipeline, 64) : null,
      chatTemplate: typeof gguf.chat_template === 'string' && gguf.chat_template.length > 0
    }
  }

  resolveUrl (repo, file, revision = 'main') {
    this._repo(repo)
    checkFilePath(file)
    return `${this.endpoint}/${repo}/resolve/${this._revision(revision)}/${file.split('/').map(encodeURIComponent).join('/')}`
  }

  // Bytes [start, end) of a file as { bytes, total }, total being the file
  // size when the server says it.
  async range (repo, file, start, end, { revision = 'main', signal } = {}) {
    const url = this.resolveUrl(repo, file, revision)
    // fetch asks for an uncompressed answer itself when there is a Range.
    const res = await this.request(url, { headers: { range: `bytes=${start}-${end - 1}` }, signal })
    if (res.status === 206) {
      const range = parseContentRange(res.headers.get('content-range'))
      if (!range || range.start !== start) {
        await discard(res)
        throw new ModelError('Hugging Face sent the wrong part of the file', 'ERR_HF_RANGE')
      }
      return { bytes: await this._read(res, end - start, signal), total: range.total }
    }
    if (res.status === 200) {
      // A server that ignores Range sends the file from the start: read up
      // to `end` and stop there.
      const total = contentLength(res)
      const bytes = await this._read(res, end, signal)
      return { bytes: bytes.subarray(Math.min(start, bytes.byteLength)), total }
    }
    throw await httpError(res, `${repo}/${file}`)
  }

  // The GGUF header of one file, read with Range requests: 2 MiB first and
  // more while the header goes on (a large vocabulary makes it ~10 MB).
  async header (repo, file, { revision = 'main', size = null, signal, initial = FIRST_READ } = {}) {
    let first = null
    if (!Number.isSafeInteger(size) || size <= 0) {
      // The first answer says how large the file is.
      first = await this.range(repo, file, 0, initial, { revision, signal })
      size = first.total
    }
    const read = async (start, end) => {
      if (first && start === 0 && end <= first.bytes.byteLength) return first.bytes.subarray(0, end)
      return (await this.range(repo, file, start, end, { revision, signal })).bytes
    }
    return readGGUF(read, { fileSize: size, initial, max: MAX_HEADER })
  }

  // A layer plan for a model on the Hub from the headers of all its shards.
  // `files` is a quantization from files(), or its list of files. A model in
  // 32 shards costs 32 small reads, not 32 downloads.
  async plan (repo, files, { revision = 'main', signal } = {}) {
    const list = (Array.isArray(files) ? files : files?.files || [])
      .map((f) => (typeof f === 'string' ? { path: f, bytes: null } : f))
      .sort(byShard)
    if (list.length === 0) throw new ModelError('No files to plan', 'ERR_BAD_PATH')
    for (const f of list) checkFilePath(f.path)
    // One failed read stops the others.
    const controller = new AbortController()
    const onabort = () => controller.abort(abortError(signal))
    if (signal?.aborted) onabort()
    else signal?.addEventListener('abort', onabort, { once: true })
    const headers = new Array(list.length)
    let next = 0
    const worker = async () => {
      while (next < list.length && !controller.signal.aborted) {
        const i = next++
        const size = Number.isSafeInteger(list[i].bytes) && list[i].bytes > 0 ? list[i].bytes : null
        headers[i] = await this.header(repo, list[i].path, { revision, size, signal: controller.signal, initial: i === 0 ? FIRST_READ : SHARD_READ })
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(PLAN_READS, list.length) }, () => worker().catch((err) => {
        controller.abort(err)
        throw err
      })))
    } finally {
      signal?.removeEventListener('abort', onabort)
    }
    if (signal?.aborted) throw abortError(signal)
    return modelPlan(headers)
  }

  // A download from byte `start` to the end of the file. Resolves when the
  // server answers, with { status, start, total, chunks, cancel } where
  // chunks is the body as an async iterator, and cancel() lets go of a body
  // the caller will not read after all. A server that ignored the Range
  // answers 200 from byte 0; 416 means there is nothing past `start`. With
  // `size`, a file that is not that size any more fails with ERR_SIZE.
  async download (repo, file, { revision = 'main', start = 0, size = null, signal } = {}) {
    const url = this.resolveUrl(repo, file, revision)
    // The bytes as stored, so the length and the checksum are the file's.
    // With a Range, fetch asks for that itself.
    const headers = start > 0 ? { range: `bytes=${start}-` } : { 'accept-encoding': 'identity' }
    const res = await this.request(url, { headers, signal })
    const changed = () => new ModelError(`${file} changed on Hugging Face since it was listed`, 'ERR_SIZE')
    if (res.status === 416) {
      await discard(res)
      const total = parseContentRange(res.headers.get('content-range'))?.total ?? null
      if (size !== null && start < size) throw changed()
      return { status: 416, start, total, chunks: (async function * () {})(), cancel: async () => {} }
    }
    if (res.status !== 200 && res.status !== 206) throw await httpError(res, `${repo}/${file}`)
    let out
    if (res.status === 206) {
      const range = parseContentRange(res.headers.get('content-range'))
      if (!range || range.start !== start) {
        await discard(res)
        throw new ModelError('Hugging Face sent the wrong part of the file', 'ERR_HF_RANGE')
      }
      out = { status: 206, start, total: range.total }
    } else {
      out = { status: 200, start: 0, total: contentLength(res) }
    }
    if (size !== null && out.total !== null && out.total !== size) {
      await discard(res)
      throw changed()
    }
    out.chunks = this.chunks(res, { signal })
    // Until chunks is read, nothing else would close the connection.
    out.cancel = () => discard(res)
    return out
  }
}
