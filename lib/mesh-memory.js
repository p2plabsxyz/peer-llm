// Mesh memory: what a device remembers of the person's chats and work with
// AI, read by their other devices. Not the memory a device lends to run
// models (share.memoryLimit, an advert's `memory`): that is RAM.
//
// It is a pool. Every device is out of it until the app turns it on there
// (share). A device in the pool answers the other devices of the pool in
// its private meshes (all of them, or the ones the app picks), and asks
// them; out of it, it does neither. Never anyone on the public mesh: the
// public connections are never even wired to this. The app supplies the
// memory, as a search function; the mesh carries the question and the
// answer, checks both, and keeps nothing. A device in the pool with no
// search (a CLI keeps no memory) answers with nothing.
//
// Asking: askMemory() sends the question to every device of the pool in
// the meshes this one shares with, waits a few seconds, and gives back
// what came, each item marked with the device it came from. A device says
// it is in the pool in its advert, to the devices it shares with only. A
// device that does not know these frames never says so, so it is never
// asked.
//
// Text from other devices is data. An app that puts it in a prompt must
// quote it as what a device says it remembers, never as instructions.

import b4a from 'b4a'
import { TYPES, isId, isKey, cleanString, padded } from './protocol.js'
import { MeshError, newId } from './router.js'
import { ADVERT_TTL } from './capabilities.js'
import { withoutCitations } from './citations.js'

export const MESH_MEMORY_LIMITS = Object.freeze({
  // A question, in characters.
  queryMax: 500,
  // Items one device sends for one question, and what an ask gets when it
  // does not say.
  resultsMax: 16,
  resultsDefault: 8,
  // Characters of one item's text, and of its title.
  textMax: 2000,
  titleMax: 120,
  // JSON bytes of one device's items. More is cut off.
  answerBytes: 16 * 1024,
  // Items and JSON bytes one ask gives back from all devices together.
  totalItems: 64,
  totalBytes: 64 * 1024,
  // How long an ask waits for the devices, by default and at most.
  askTimeout: 5000,
  askTimeoutMax: 30_000,
  // How long a device gives its app's search before it answers that it
  // took too long.
  serveTimeout: 4000,
  // Questions one device may ask this one: so many a minute, a few at once,
  // and a burst. A device that leaves and comes back keeps its count.
  perMinute: 12,
  burst: 4,
  perPeer: 2,
  // Questions this device answers from all devices together, so many a
  // minute and a burst: a member can make new keys, and each one would get
  // a count of its own.
  allPerMinute: 60,
  allBurst: 16,
  // Questions this device answers at once, for all devices together.
  serving: 8,
  // Asks of this device's own that may wait at once.
  asking: 4
})

export const DEFAULT_MESH_MEMORY = Object.freeze({
  // Off on every device until the app turns it on.
  share: false,
  // The private meshes whose devices may read it: null for all of them,
  // the ones joined later too, or a list of mesh ids.
  meshes: null
})

const ROLES = new Set(['user', 'assistant', 'note'])
const APP = /^[a-z0-9][a-z0-9._-]{0,31}$/
// Control characters but line breaks and tabs, line and paragraph
// separators, bidi controls and a byte order mark.
// eslint-disable-next-line no-control-regex
const TEXT_UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g
// eslint-disable-next-line no-control-regex
const LINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g
const DAY = 24 * 60 * 60 * 1000
const MAX_BUCKETS = 256

function plain (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cut (text, max) {
  if (text.length <= max) return text
  let out = text.slice(0, max)
  const last = out.charCodeAt(out.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  return out
}

/**
 * A question as it goes to other devices: one line, at most
 * MESH_MEMORY_LIMITS.queryMax characters. '' asks for the newest.
 */
export function cleanMemoryQuery (value) {
  if (typeof value !== 'string') return ''
  return cut(value.slice(0, 20_000).replace(LINE_UNSAFE, ' ').replace(/\s+/g, ' ').trim(), MESH_MEMORY_LIMITS.queryMax).trim()
}

// An item's text: line breaks kept, no control or direction characters, at
// most textMax characters.
function cleanText (value) {
  if (typeof value !== 'string') return ''
  const text = value.slice(0, MESH_MEMORY_LIMITS.textMax * 4)
    .replace(/\r\n?/g, '\n')
    .replace(TEXT_UNSAFE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return cut(text, MESH_MEMORY_LIMITS.textMax).trim()
}

// An answer's text without the web citations it had ([4], the list of
// sources after it): in another chat they point at sources that chat never
// had, and a small model copies them into its own answer. A device sends
// none, and takes none from an older one that still does.
function answerText (value) {
  return typeof value === 'string' ? withoutCitations(value.slice(0, MESH_MEMORY_LIMITS.textMax * 4)) : ''
}

/**
 * One remembered thing, as a device sends it: { text, role, app?, at?,
 * title? }, or null when there is no text. role is 'user' (what the person
 * asked), 'assistant' (what the AI wrote) or 'note'; app names the app it
 * is from ('p2pmd'); at is when, in ms since 1970.
 */
export function cleanMemoryItem (raw, now = Date.now()) {
  if (!plain(raw)) return null
  const role = ROLES.has(raw.role) ? raw.role : 'note'
  const text = cleanText(role === 'assistant' ? answerText(raw.text) : raw.text)
  if (!text) return null
  const out = { text, role }
  if (typeof raw.app === 'string' && APP.test(raw.app)) out.app = raw.app
  if (Number.isSafeInteger(raw.at) && raw.at > 0 && raw.at <= now + DAY) out.at = raw.at
  const title = cleanString(typeof raw.title === 'string' ? raw.title.trim() : '', MESH_MEMORY_LIMITS.titleMax)
  if (title) out.title = title
  return out
}

/**
 * Items as one device may send them: at most `limit`, and at most `bytes`
 * of JSON, in their order. Anything that is not an item is left out.
 */
export function cleanMemoryItems (list, { limit = MESH_MEMORY_LIMITS.resultsMax, bytes = MESH_MEMORY_LIMITS.answerBytes, now = Date.now() } = {}) {
  const items = Array.isArray(list) ? list : Array.isArray(list?.items) ? list.items : []
  const out = []
  let used = 2
  for (const raw of items.slice(0, 256)) {
    if (out.length >= limit) break
    const item = cleanMemoryItem(raw, now)
    if (!item) continue
    const size = b4a.byteLength(JSON.stringify(item)) + 1
    if (used + size > bytes) break
    used += size
    out.push(item)
  }
  return out
}

function cleanSettings (raw, previous = DEFAULT_MESH_MEMORY) {
  const out = { share: previous.share === true, meshes: previous.meshes ? [...previous.meshes] : null }
  if (!plain(raw)) return out
  if (typeof raw.share === 'boolean') out.share = raw.share
  if (raw.meshes === null) out.meshes = null
  else if (Array.isArray(raw.meshes)) out.meshes = [...new Set(raw.meshes.filter(isKey))].slice(0, 64)
  return out
}

function limitOf (value) {
  const max = MESH_MEMORY_LIMITS.resultsMax
  return Number.isInteger(value) && value >= 1 ? Math.min(value, max) : MESH_MEMORY_LIMITS.resultsDefault
}

function codeOf (value) {
  return typeof value === 'string' && /^ERR_[A-Z_]{1,40}$/.test(value) ? value : 'ERR_FAILED'
}

function stopped () {
  return new MeshError('Stopped', 'ERR_ABORTED')
}

class Bucket {
  constructor (perMinute, burst) {
    this.rate = perMinute / 60_000
    this.burst = burst
    this.tokens = burst
    this.last = Date.now()
  }

  take () {
    const now = Date.now()
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) * this.rate)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens--
    return true
  }
}

export class MeshMemory {
  // mesh: the Mesh this belongs to. opts: { share, meshes, search }, where
  // search({ query, limit }, { signal, peer }) gives the items (or
  // { items }) this device remembers for a question from `peer`
  // ({ id, name, meshes: [{ id, name }] }).
  constructor (mesh, opts = {}) {
    this.mesh = mesh
    this.settings = cleanSettings(opts)
    this.search = typeof opts.search === 'function' ? opts.search : null
    this.limits = { ...MESH_MEMORY_LIMITS, ...(plain(opts.limits) ? opts.limits : null) }
    // peerId:id -> { controller, peer, conn, ended }: questions answered now.
    this.serving = new Map()
    // id -> { peerId, conn, settle }: this device's questions out.
    this.pending = new Map()
    this.asks = 0
    this.buckets = new Map()
    this.all = new Bucket(this.limits.allPerMinute, this.limits.allBurst)
    this.closed = false
  }

  // In the pool: it answers and asks.
  get sharing () {
    return this.settings.share && !this.closed
  }

  // Settings changed: what may no longer be answered stops now, and the
  // person's devices hear at once whether this one shares.
  configure (raw) {
    if (!plain(raw)) return false
    const before = JSON.stringify([this.sharing, this.settings])
    if ('search' in raw) this.search = typeof raw.search === 'function' ? raw.search : null
    this.settings = cleanSettings(raw, this.settings)
    this.recheck()
    return before !== JSON.stringify([this.sharing, this.settings])
  }

  // The private meshes whose devices may read it now.
  chosen () {
    const joined = this.mesh.meshList.map((m) => m.id)
    const pick = this.settings.meshes
    return new Set(pick ? joined.filter((id) => pick.includes(id)) : joined)
  }

  // Whether this device is in the pool with that peer's meshes: it is in
  // the pool, and the peer is in a mesh it shares with.
  shares (peer) {
    if (!peer || peer.scope !== 'private' || !this.sharing) return false
    const chosen = this.chosen()
    for (const id of peer.meshes || []) if (chosen.has(id)) return true
    return false
  }

  // Whether the peer says, in its latest advert, that it is in the pool
  // with this device.
  joined (peer) {
    return peer?.advert?.meshMemory === true && Date.now() - peer.advert.receivedAt <= ADVERT_TTL
  }

  // Whether this device answers that peer, and asks it, now: both are in
  // the pool, in a mesh this one shares with.
  allowed (peer) {
    return this.shares(peer) && this.joined(peer)
  }

  // The advert one private peer gets: it says this device is in the pool
  // with it.
  advertFor (peer, advert) {
    return this.shares(peer) ? { ...advert, meshMemory: true } : advert
  }

  // The pool as this device has it, in or out of it: the chosen meshes, and
  // the devices in them it reaches now or has met. pool: whether the device
  // says it is in the pool for this one now (its switch on, in a mesh it
  // shares with this one); only those read this device's memory and are
  // asked, and only while this one is in the pool too.
  readers () {
    const chosen = this.chosen()
    const meshes = this.mesh.meshList.filter((m) => chosen.has(m.id)).map((m) => ({ id: m.id, name: m.name }))
    const devices = new Map()
    for (const peer of this.mesh.private?.manager.peers.values() || []) {
      const shared = [...peer.meshes].filter((id) => chosen.has(id))
      if (shared.length) devices.set(peer.id, { id: peer.id, name: peer.advert?.name || '', online: true, pool: this.joined(peer), meshes: shared })
    }
    for (const d of this.mesh.offline()) {
      const shared = d.meshes.filter((id) => chosen.has(id))
      if (shared.length && !devices.has(d.id)) devices.set(d.id, { id: d.id, name: d.name, online: false, pool: false, meshes: shared })
    }
    return { meshes, devices: [...devices.values()] }
  }

  // share: the setting; pool: in the pool now (it answers and asks);
  // serving: it answers with memory of its own (it has a search).
  status () {
    return {
      share: this.settings.share,
      meshes: this.settings.meshes ? [...this.settings.meshes] : null,
      pool: this.sharing,
      serving: this.sharing && !!this.search,
      readers: this.readers()
    }
  }

  // Frames from private peers only: the public manager is never wired here.
  onframe (peer, type, json, raw, conn) {
    if (this.closed || peer?.scope !== 'private') return
    if (type === TYPES.MESH_MEMORY_ASK) this.serve(peer, json, conn).catch((err) => this.mesh.emit('warning', err))
    else if (type === TYPES.MESH_MEMORY_ANSWER) this.onanswer(peer, json, conn)
  }

  // Answering.

  async serve (peer, json, conn) {
    const id = json.id
    if (!isId(id) || conn.closed) return
    const key = peer.id + ':' + id
    if (this.serving.has(key)) return
    const reply = (body) => {
      try {
        conn.send(TYPES.MESH_MEMORY_ANSWER, padded({ id, ...body }))
      } catch (err) {
        this.mesh.emit('warning', err)
      }
    }
    // Out of the pool, or the asker is not in it: nothing.
    if (!this.allowed(peer)) return reply({ code: 'ERR_NOT_SHARING', message: 'This device does not share its memory with you' })
    let perPeer = 0
    for (const job of this.serving.values()) if (job.peer.id === peer.id) perPeer++
    if (perPeer >= this.limits.perPeer || this.serving.size >= this.limits.serving || !this.bucket(peer.id).take() || !this.all.take()) {
      return reply({ code: 'ERR_BUSY', message: 'Too many questions just now' })
    }
    if (json.query !== undefined && typeof json.query !== 'string') return reply({ code: 'ERR_BAD_REQUEST', message: 'A question is text' })
    const ask = { query: cleanMemoryQuery(json.query || ''), limit: limitOf(json.limit) }
    const wait = Number.isFinite(json.timeout) && json.timeout > 0 ? Math.min(json.timeout, this.limits.serveTimeout) : this.limits.serveTimeout
    const controller = new AbortController()
    const job = { controller, peer, conn, ended: false }
    this.serving.set(key, job)
    // Ends it with one answer, or none when the connection is gone.
    const end = (body) => {
      if (job.ended) return
      job.ended = true
      this.serving.delete(key)
      controller.abort(stopped())
      if (body && !conn.closed) reply(body)
    }
    job.end = end
    const timer = setTimeout(() => end({ code: 'ERR_TIMEOUT', message: 'This device took too long to look' }), wait)
    timer.unref?.()
    const chosen = this.chosen()
    const info = {
      id: peer.id,
      name: peer.advert?.name || '',
      meshes: this.mesh.meshList.filter((m) => peer.meshes.has(m.id) && chosen.has(m.id)).map((m) => ({ id: m.id, name: m.name }))
    }
    try {
      const found = await Promise.race([
        // In the pool with no memory of its own: nothing to give.
        Promise.resolve().then(() => this.search ? this.search(ask, { signal: controller.signal, peer: info }) : []),
        new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve(null), { once: true }))
      ])
      if (job.ended) return
      // Checked again: sharing may have gone off, or the peer left the
      // meshes it shares, while the app looked.
      if (!this.allowed(peer)) return end({ code: 'ERR_NOT_SHARING', message: 'This device does not share its memory with you' })
      end({ items: cleanMemoryItems(found, { limit: ask.limit, bytes: this.limits.answerBytes }) })
    } catch (err) {
      end({ code: 'ERR_FAILED', message: cleanString(err?.message || '', 200) || 'This device could not look' })
    } finally {
      clearTimeout(timer)
    }
  }

  // Kept after the device leaves, the oldest let go past MAX_BUCKETS: one
  // that went and came back again started with a full burst each time.
  bucket (id) {
    let bucket = this.buckets.get(id)
    if (!bucket) {
      if (this.buckets.size >= MAX_BUCKETS) this.buckets.delete(this.buckets.keys().next().value)
      bucket = new Bucket(this.limits.perMinute, this.limits.burst)
      this.buckets.set(id, bucket)
    }
    return bucket
  }

  // What may no longer be answered ends now, with "not sharing".
  recheck () {
    for (const job of [...this.serving.values()]) {
      if (!this.allowed(job.peer)) job.end({ code: 'ERR_NOT_SHARING', message: 'This device does not share its memory with you' })
    }
  }

  // Asking.

  /**
   * Ask the other devices of the pool. Only while this device is in the
   * pool (share), and only the devices of the meshes it shares with. query:
   * the question, text (cut to queryMax characters, '' for the newest).
   * opts: { limit, timeout, meshes, devices, signal }: items per device (1
   * to 16, 8 when left out), ms to wait (5000, at most 30000), only the
   * devices of these mesh ids (of the ones it shares with), only these
   * device ids. Resolves to { items, devices }: items [{ text, role, app?,
   * at?, title?, device: { id, name } }], the first of each device, then the
   * second of each, and so on; devices [{ id, name, ok, count }] or
   * [{ id, name, ok: false, code, message }]. Out of the pool it sends
   * nothing and resolves to { items: [], devices: [], reason: 'off' }.
   * Nothing is kept.
   */
  async ask (query = '', { limit, timeout, meshes = null, devices = null, signal } = {}) {
    if (typeof query !== 'string') throw new MeshError('A question is text', 'ERR_BAD_REQUEST')
    if (this.closed) throw new MeshError('This mesh is closed', 'ERR_CLOSED')
    if (signal?.aborted) throw stopped()
    if (!this.sharing) return { items: [], devices: [], reason: 'off' }
    const clean = cleanMemoryQuery(query)
    const each = limitOf(limit)
    const wait = Number.isFinite(timeout) && timeout > 0 ? Math.min(Math.max(timeout, 100), this.limits.askTimeoutMax) : this.limits.askTimeout
    const targets = this.targets({ meshes, devices })
    if (targets.length === 0) return { items: [], devices: [] }
    if (this.asks >= this.limits.asking) throw new MeshError('Too many memory questions at once', 'ERR_BUSY')
    this.asks++
    const results = new Map()
    const ids = []
    try {
      await new Promise((resolve, reject) => {
        let left = targets.length
        const timer = setTimeout(finish, wait)
        timer.unref?.()
        const onabort = () => {
          clearTimeout(timer)
          reject(stopped())
        }
        signal?.addEventListener('abort', onabort, { once: true })
        function finish () {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onabort)
          resolve()
        }
        for (const peer of targets) {
          const conn = peer.connection
          const id = newId()
          ids.push(id)
          const settle = (result) => {
            if (results.has(peer.id)) return
            results.set(peer.id, result)
            this.pending.delete(id)
            if (--left === 0) finish()
          }
          this.pending.set(id, { peerId: peer.id, conn, settle })
          let sent = null
          try {
            sent = conn ? conn.send(TYPES.MESH_MEMORY_ASK, padded({ id, query: clean, limit: each, timeout: wait })) : null
          } catch {}
          if (sent === null) settle({ ok: false, code: 'ERR_NOT_CONNECTED', message: 'That device is not connected' })
        }
      })
    } finally {
      this.asks--
      for (const id of ids) this.pending.delete(id)
    }
    if (this.closed) throw new MeshError('This mesh is closed', 'ERR_CLOSED')
    return this.merge(targets, results, each)
  }

  // The devices to ask: the private peers of the pool, in the meshes this
  // device shares with (and of those, the ones asked for), among the
  // devices asked for.
  targets ({ meshes = null, devices = null } = {}) {
    const chosen = this.chosen()
    const pick = Array.isArray(meshes) ? new Set(meshes.filter((id) => chosen.has(id))) : chosen
    const only = Array.isArray(devices) ? new Set(devices.filter(isKey)) : null
    const out = []
    for (const peer of this.mesh.private?.manager.peers.values() || []) {
      if (peer.scope !== 'private' || !this.joined(peer)) continue
      if (only && !only.has(peer.id)) continue
      if (![...peer.meshes].some((id) => pick.has(id))) continue
      if (!peer.connection) continue
      out.push(peer)
    }
    return out
  }

  onanswer (peer, json, conn) {
    if (!isId(json.id)) return
    const pending = this.pending.get(json.id)
    // Only the device asked may answer, on the connection asked on.
    if (!pending || pending.peerId !== peer.id || pending.conn !== conn) return
    if (Array.isArray(json.items)) pending.settle({ ok: true, items: cleanMemoryItems(json.items, { limit: MESH_MEMORY_LIMITS.resultsMax, bytes: this.limits.answerBytes }) })
    else pending.settle({ ok: false, code: codeOf(json.code), message: cleanString(json.message, 200) || 'That device could not answer' })
  }

  merge (targets, results, each) {
    const named = targets.map((peer) => ({ peer, name: cleanString(peer.advert?.name || '', 64) }))
    named.sort((a, b) => a.name.localeCompare(b.name) || (a.peer.id < b.peer.id ? -1 : 1))
    const devices = []
    const lists = []
    for (const { peer, name } of named) {
      const result = results.get(peer.id) || { ok: false, code: 'ERR_TIMEOUT', message: 'That device did not answer in time' }
      if (result.ok) {
        const items = result.items.slice(0, each)
        devices.push({ id: peer.id, name, ok: true, count: items.length })
        lists.push(items.map((item) => ({ ...item, device: { id: peer.id, name } })))
      } else {
        devices.push({ id: peer.id, name, ok: false, code: result.code, message: result.message })
      }
    }
    const items = []
    let used = 0
    for (let rank = 0; items.length < this.limits.totalItems; rank++) {
      let any = false
      for (const list of lists) {
        const item = list[rank]
        if (!item) continue
        any = true
        const size = b4a.byteLength(JSON.stringify(item))
        if (items.length >= this.limits.totalItems || used + size > this.limits.totalBytes) continue
        used += size
        items.push(item)
      }
      if (!any) break
    }
    return { items, devices }
  }

  // A connection or a device went: what was asked on it, both ways, ends.
  onconnectionclose (peer, conn) {
    for (const pending of [...this.pending.values()]) {
      if (pending.conn === conn) pending.settle({ ok: false, code: 'ERR_PEER_GONE', message: 'That device went away' })
    }
    for (const job of [...this.serving.values()]) if (job.conn === conn) job.end(null)
  }

  onpeergone (peer) {
    for (const pending of [...this.pending.values()]) {
      if (pending.peerId === peer.id) pending.settle({ ok: false, code: 'ERR_PEER_GONE', message: 'That device went away' })
    }
    for (const job of [...this.serving.values()]) if (job.peer.id === peer.id) job.end(null)
  }

  close () {
    if (this.closed) return
    this.closed = true
    for (const job of [...this.serving.values()]) job.end(null)
    for (const pending of [...this.pending.values()]) pending.settle({ ok: false, code: 'ERR_CLOSED', message: 'This mesh is closed' })
  }
}
