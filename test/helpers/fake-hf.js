// A small stand-in for the Hugging Face Hub, for tests: search, tree
// listings, model info and downloads with Range support. Downloads of LFS
// files redirect to a second server on another port, the way the Hub
// redirects to its CDN, so tests can check the token never goes there.
//
// Also builds small GGUF files with the real layout, so the parser, the
// planner and the store see what they would see in a real model.

import http from 'node:http'
import { createHash } from 'node:crypto'

// GGUF value types.
const T = { UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12 }

// A value with an explicit GGUF type ('uint16', 'int32', ...), for keys
// like split.count.
export function typed (type, value) {
  return { gguf: T[type.toUpperCase()], value }
}

class Writer {
  constructor () {
    this.parts = []
    this.length = 0
  }

  push (buf) { this.parts.push(buf); this.length += buf.byteLength }
  u8 (v) { const b = Buffer.alloc(1); b.writeUInt8(v); this.push(b) }
  u16 (v) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.push(b) }
  i32 (v) { const b = Buffer.alloc(4); b.writeInt32LE(v); this.push(b) }
  u32 (v) { const b = Buffer.alloc(4); b.writeUInt32LE(v); this.push(b) }
  f32 (v) { const b = Buffer.alloc(4); b.writeFloatLE(v); this.push(b) }
  u64 (v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); this.push(b) }
  string (s) { const b = Buffer.from(s, 'utf8'); this.u64(b.byteLength); this.push(b) }

  scalar (type, v) {
    switch (type) {
      case T.UINT8: return this.u8(v)
      case T.UINT16: return this.u16(v)
      case T.INT32: return this.i32(v)
      case T.UINT32: return this.u32(v)
      case T.FLOAT32: return this.f32(v)
      case T.BOOL: return this.u8(v ? 1 : 0)
      case T.STRING: return this.string(v)
      case T.UINT64: return this.u64(v)
      default: throw new Error(`fake-hf cannot write GGUF type ${type}`)
    }
  }

  buffer () { return Buffer.concat(this.parts, this.length) }
}

function typeOf (v) {
  if (typeof v === 'string') return T.STRING
  if (typeof v === 'boolean') return T.BOOL
  if (Number.isInteger(v)) return v > 0xffffffff ? T.UINT64 : v < 0 ? T.INT32 : T.UINT32
  return T.FLOAT32
}

function writeKV (w, key, value) {
  w.string(key)
  if (value && typeof value === 'object' && 'gguf' in value) {
    w.u32(value.gguf)
    return w.scalar(value.gguf, value.value)
  }
  if (Array.isArray(value)) {
    const itemType = value.length ? typeOf(value[0]) : T.INT32
    w.u32(T.ARRAY)
    w.u32(itemType)
    w.u64(value.length)
    for (const item of value) w.scalar(itemType, item)
    return
  }
  const type = typeOf(value)
  w.u32(type)
  w.scalar(type, value)
}

// Deterministic bytes, so files differ and corruption shows in checksums.
function fill (buf, seed) {
  let x = (seed * 2654435761) >>> 0 || 1
  for (let i = 0; i < buf.byteLength; i++) {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    buf[i] = x & 0xff
  }
  return buf
}

// The tensors of a small llama-style model, all F32. With `experts`, blocks
// from `dense` on are mixture-of-experts blocks the way llama.cpp stores
// them: a router, the experts stacked in one tensor per projection
// (ffn_*_exps, experts last) and, with `shared`, a shared expert.
export function modelTensors ({ blocks = 2, embedding = 64, vocab = 32, ff = 128, tied = false, experts = 0, dense = 0, shared = false } = {}) {
  const tensors = [{ name: 'token_embd.weight', dims: [embedding, vocab] }]
  for (let i = 0; i < blocks; i++) {
    tensors.push({ name: `blk.${i}.attn_norm.weight`, dims: [embedding] })
    tensors.push({ name: `blk.${i}.attn_q.weight`, dims: [embedding, embedding] })
    if (experts > 0 && i >= dense) {
      tensors.push({ name: `blk.${i}.ffn_gate_inp.weight`, dims: [embedding, experts] })
      tensors.push({ name: `blk.${i}.ffn_gate_exps.weight`, dims: [embedding, ff, experts] })
      tensors.push({ name: `blk.${i}.ffn_up_exps.weight`, dims: [embedding, ff, experts] })
      tensors.push({ name: `blk.${i}.ffn_down_exps.weight`, dims: [ff, embedding, experts] })
      if (shared) tensors.push({ name: `blk.${i}.ffn_down_shexp.weight`, dims: [ff, embedding] })
    } else {
      tensors.push({ name: `blk.${i}.ffn_down.weight`, dims: [ff, embedding] })
    }
  }
  tensors.push({ name: 'output_norm.weight', dims: [embedding] })
  if (!tied) tensors.push({ name: 'output.weight', dims: [embedding, vocab] })
  return tensors
}

// A GGUF v3 file: metadata, tensor infos, padding, then tensor data.
export function buildGGUF ({ metadata = {}, tensors = [], alignment = 32, seed = 1 } = {}) {
  const w = new Writer()
  w.u32(0x46554747)
  w.u32(3)
  w.u64(tensors.length)
  const entries = Object.entries(metadata)
  w.u64(entries.length)
  for (const [key, value] of entries) writeKV(w, key, value)
  let offset = 0
  const sizes = []
  for (const t of tensors) {
    const elements = t.dims.reduce((a, b) => a * b, 1)
    const bytes = elements * 4
    w.string(t.name)
    w.u32(t.dims.length)
    for (const d of t.dims) w.u64(d)
    w.u32(0)
    w.u64(offset)
    sizes.push(bytes)
    offset += Math.ceil(bytes / alignment) * alignment
  }
  const header = w.buffer()
  const dataOffset = Math.ceil(header.byteLength / alignment) * alignment
  const out = Buffer.alloc(dataOffset + offset)
  header.copy(out, 0)
  fill(out.subarray(dataOffset), seed)
  return out
}

export function modelMetadata ({ arch = 'llama', name = 'Test Model', blocks = 2, embedding = 64, heads = 4, kvHeads = 2, context = 4096, fileType = 0, vocab = 32, tokens = null, chatTemplate = '{{ messages }}', experts = 0, expertsUsed = 2, extra = {} } = {}) {
  const md = {
    'general.architecture': arch,
    'general.name': name,
    'general.file_type': fileType,
    [`${arch}.block_count`]: blocks,
    [`${arch}.context_length`]: context,
    [`${arch}.embedding_length`]: embedding,
    [`${arch}.attention.head_count`]: heads,
    [`${arch}.attention.head_count_kv`]: kvHeads
  }
  if (experts > 0) {
    md[`${arch}.expert_count`] = experts
    md[`${arch}.expert_used_count`] = expertsUsed
  }
  // A long vocabulary makes the header large, as real ones are (~10 MB).
  md['tokenizer.ggml.tokens'] = Array.from({ length: tokens ?? vocab }, (_, i) => `tok${i}`)
  if (chatTemplate) md['tokenizer.chat_template'] = chatTemplate
  return Object.assign(md, extra)
}

// A complete small model in one file.
export function buildModel (opts = {}) {
  return buildGGUF({ metadata: modelMetadata(opts), tensors: modelTensors(opts), seed: opts.seed ?? 1 })
}

// The same model split into `count` shards the way gguf-split does it: all
// metadata in the first, split keys in every one. With `firstEmpty` the
// first shard holds the metadata and no tensors, as unsloth's large models
// do (a 7 MB first file, then 50 GB ones).
export function buildSplitModel (opts = {}, count = 2, { firstEmpty = false } = {}) {
  const tensors = modelTensors(opts)
  const from = firstEmpty ? 1 : 0
  const shards = []
  for (let i = 0; i < count; i++) {
    const n = count - from
    const own = i < from ? [] : tensors.slice(Math.floor((i - from) * tensors.length / n), Math.floor((i - from + 1) * tensors.length / n))
    const split = {
      'split.no': typed('uint16', i),
      'split.count': typed('uint16', count),
      'split.tensors.count': typed('int32', tensors.length)
    }
    const metadata = i === 0 ? { ...modelMetadata(opts), ...split } : split
    shards.push(buildGGUF({ metadata, tensors: own, seed: (opts.seed ?? 1) * 100 + i }))
  }
  return shards
}

// The id git gives a file's bytes, as the Hub lists it for one outside LFS.
export function gitBlob (buf) {
  return createHash('sha1').update(`blob ${buf.byteLength}\0`).update(buf).digest('hex')
}

export function sha256 (buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function listen (server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function json (res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.byteLength, ...headers })
  res.end(data)
}

function hubError (res, status, message, code = null) {
  const headers = { 'x-error-message': message }
  if (code) headers['x-error-code'] = code
  json(res, status, { error: message }, headers)
}

// repos: { 'org/name': { files: [{ path, data, lfs = true, oid }], downloads,
// likes, lastModified, tags, pipeline, gated, gguf, cardData } }
export async function startFakeHF ({ repos = {}, token = null, pageSize = 0, searchExtra = [] } = {}) {
  const log = []
  const cuts = new Map() // file key -> byte offset to cut the connection at, once
  const stalls = new Map() // file key -> byte offset after which nothing more is sent
  const corrupt = new Set()
  const carried = [] // { key, socket } for each file request the CDN answered
  const options = { ignoreRange: false, chunk: 64 * 1024, delay: 0 }

  for (const [id, repo] of Object.entries(repos)) {
    repo.id = id
    for (const f of repo.files) {
      if (f.lfs === undefined) f.lfs = true
      f.sha256 = sha256(f.data)
    }
  }

  const findFile = (repoId, file) => repos[repoId]?.files.find((f) => f.path === file)
  const authorized = (req) => token !== null && req.headers.authorization === `Bearer ${token}`

  // Send a file, honouring Range, with the cut and stall hooks.
  function sendFile (req, res, key, f) {
    let data = f.data
    if (corrupt.has(key)) {
      data = Buffer.from(data)
      data[data.byteLength - 1] ^= 0xff
    }
    const size = data.byteLength
    let start = 0
    let end = size
    let status = 200
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
    if (range && !options.ignoreRange) {
      start = Number(range[1])
      end = range[2] ? Math.min(size, Number(range[2]) + 1) : size
      if (start >= size) {
        res.writeHead(416, { 'content-range': `bytes */${size}` })
        return res.end()
      }
      status = 206
    }
    const headers = { 'content-type': 'application/octet-stream', 'content-length': end - start, 'accept-ranges': 'bytes', etag: `"${f.sha256}"` }
    if (status === 206) headers['content-range'] = `bytes ${start}-${end - 1}/${size}`
    res.writeHead(status, headers)
    if (req.method === 'HEAD') return res.end()
    const cut = cuts.get(key)
    const stall = stalls.get(key)
    stalls.delete(key)
    let pos = start
    const step = () => {
      if (res.destroyed) return
      if (cut !== undefined && pos >= cut) {
        cuts.delete(key)
        res.socket.destroy()
        return
      }
      if (stall !== undefined && pos >= stall) return // leave it hanging
      if (pos >= end) return res.end()
      let next = Math.min(end, pos + options.chunk)
      if (cut !== undefined && cut > pos) next = Math.min(next, cut)
      if (stall !== undefined && stall > pos) next = Math.min(next, stall)
      const ok = res.write(data.subarray(pos, next))
      pos = next
      const go = () => (options.delay ? setTimeout(step, options.delay) : setImmediate(step))
      if (ok) go()
      else res.once('drain', go)
    }
    step()
  }

  const cdn = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://cdn')
    log.push({ server: 'cdn', method: req.method, path: url.pathname, range: req.headers.range || null, authorization: req.headers.authorization || null, encoding: req.headers['accept-encoding'] || null })
    const m = /^\/cdn\/(.+)$/.exec(url.pathname)
    const key = m ? decodeURIComponent(m[1]) : ''
    const slash = key.indexOf('/', key.indexOf('/') + 1)
    const f = slash > 0 ? findFile(key.slice(0, slash), key.slice(slash + 1)) : null
    if (!f || url.searchParams.get('sig') !== 'ok') return hubError(res, 403, 'Bad signature')
    carried.push({ key, socket: req.socket })
    sendFile(req, res, key, f)
  })

  let cdnOrigin = ''
  const hub = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://hub')
    const entry = { server: 'hub', method: req.method, path: url.pathname, search: url.search, range: req.headers.range || null, authorization: req.headers.authorization || null }
    log.push(entry)
    let m
    if (url.pathname === '/api/models') {
      const q = (url.searchParams.get('search') || '').toLowerCase()
      const sort = url.searchParams.get('sort') || 'downloads'
      const limit = Number(url.searchParams.get('limit')) || 1000
      const expand = new Set(url.searchParams.getAll('expand[]'))
      const list = Object.values(repos)
        .filter((r) => r.id.toLowerCase().includes(q))
        .sort((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0))
        .slice(0, limit)
        .map((r) => {
          const out = { _id: createHash('md5').update(r.id).digest('hex').slice(0, 24), id: r.id }
          if (expand.has('downloads')) out.downloads = r.downloads ?? 0
          if (expand.has('likes')) out.likes = r.likes ?? 0
          if (expand.has('lastModified')) out.lastModified = r.lastModified ?? '2026-10-01T00:00:00.000Z'
          if (expand.has('tags')) out.tags = r.tags ?? ['gguf']
          if (expand.has('pipeline_tag') && r.pipeline) out.pipeline_tag = r.pipeline
          if (expand.has('gated')) out.gated = r.gated ?? false
          return out
        })
      return json(res, 200, [...list, ...searchExtra])
    }
    if ((m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/([^/]+)$/.exec(url.pathname))) {
      const repo = repos[m[1]]
      if (!repo) return hubError(res, 401, 'Invalid username or password.')
      if (decodeURIComponent(m[2]) !== 'main') return hubError(res, 404, `Invalid rev id: ${decodeURIComponent(m[2])}`, 'RevisionNotFound')
      const dirs = new Set()
      const items = [{ type: 'file', oid: '0'.repeat(40), size: 12, path: '.gitattributes' }]
      for (const f of repo.files) {
        const parts = f.path.split('/')
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
        // A file outside LFS is listed with its git blob id, as the Hub does.
        const item = { type: 'file', oid: f.lfs ? sha256(f.path).slice(0, 40) : (f.oid ?? gitBlob(f.data)), size: f.data.byteLength, path: f.path }
        if (f.lfs) item.lfs = { oid: f.sha256, size: f.data.byteLength, pointerSize: 134 }
        items.push(item)
      }
      items.push({ type: 'file', oid: '1'.repeat(40), size: 440, path: 'README.md' })
      const all = [...[...dirs].map((d) => ({ type: 'directory', oid: '2'.repeat(40), size: 0, path: d })), ...items]
      if (!pageSize) return json(res, 200, all)
      const cursor = Number(url.searchParams.get('cursor')) || 0
      const page = all.slice(cursor, cursor + pageSize)
      const headers = {}
      if (cursor + pageSize < all.length) {
        headers.link = `<http://${req.headers.host}${url.pathname}?recursive=true&cursor=${cursor + pageSize}>; rel="next"`
      }
      return json(res, 200, page, headers)
    }
    if ((m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(url.pathname))) {
      const repo = repos[m[1]]
      if (!repo) return hubError(res, 401, 'Invalid username or password.')
      const out = { _id: 'x', id: repo.id }
      const expand = new Set(url.searchParams.getAll('expand[]'))
      if (expand.has('gguf') && repo.gguf) out.gguf = repo.gguf
      if (expand.has('cardData') && repo.cardData) out.cardData = repo.cardData
      if (expand.has('pipeline_tag') && repo.pipeline) out.pipeline_tag = repo.pipeline
      return json(res, 200, out)
    }
    if ((m = /^\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(url.pathname))) {
      const repo = repos[m[1]]
      if (!repo) return hubError(res, 401, 'Invalid username or password.')
      if (repo.gated && !authorized(req)) return hubError(res, 401, `Access to model ${repo.id} is restricted.`, 'GatedRepo')
      const file = m[3].split('/').map(decodeURIComponent).join('/')
      const f = findFile(m[1], file)
      if (!f) return hubError(res, 404, 'Entry not found', 'EntryNotFound')
      const key = `${repo.id}/${f.path}`
      // Small files come from the Hub itself, LFS files from the CDN.
      if (!f.lfs) return sendFile(req, res, key, f)
      res.writeHead(302, {
        location: `${cdnOrigin}/cdn/${encodeURIComponent(key)}?sig=ok`,
        'x-linked-size': f.data.byteLength,
        'x-linked-etag': `"${f.sha256}"`,
        'content-length': 0
      })
      return res.end()
    }
    hubError(res, 404, 'Not found')
  })

  const cdnPort = await listen(cdn)
  cdnOrigin = `http://127.0.0.1:${cdnPort}`
  const hubPort = await listen(hub)

  return {
    endpoint: `http://127.0.0.1:${hubPort}`,
    cdnOrigin,
    repos,
    log,
    options,
    // Drop the connection once when a download of `file` reaches `at`.
    cutOnce (repo, file, at) { cuts.set(`${repo}/${file}`, at) },
    // Stop sending `file` after `at` bytes on the next request, keeping the
    // connection open.
    stallOnce (repo, file, at) { stalls.set(`${repo}/${file}`, at) },
    corrupt (repo, file) { corrupt.add(`${repo}/${file}`) },
    repair (repo, file) { corrupt.delete(`${repo}/${file}`) },
    requests (filter = {}) {
      return log.filter((e) => Object.entries(filter).every(([k, v]) => e[k] === v))
    },
    // Connections to the CDN still open that carried a request for `file`,
    // to check the client let go of one. A spare one the client opened and
    // never used (undici 6 does, for a few seconds) is not counted.
    openFor (repo, file) {
      return new Set(carried.filter((c) => c.key === `${repo}/${file}` && !c.socket.destroyed).map((c) => c.socket)).size
    },
    async close () {
      for (const server of [hub, cdn]) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    }
  }
}
