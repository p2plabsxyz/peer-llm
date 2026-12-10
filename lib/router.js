// The router moves requests and their results between peers.
//
// Delegate: the requester sends REQUEST to one executor, which streams CHUNK
// frames back and ends with RESULT or ERROR. Before the answer, a CHUNK may
// say the request waits there for room ({ waiting }). Either side can stop
// it: the requester with CANCEL, the executor by timing out or going away.
// A request and its answer stay on the connection the request went out on,
// and end when that connection does: two connections to one device
// (internet and LAN) do not keep each other's order, and a reply must not
// arrive with a gap or shuffled.
//
// Stage chain: for backends that can evaluate a range of layers, ACTIVATION
// frames carry intermediate activations from stage to stage. The last stage
// answers the origin directly, or back along the route when it has no
// connection to the origin. Activations and the final output travel as the
// frame's raw payload. Like pipeline stages, only private peers take part.

import { EventEmitter } from 'events'
import b4a from 'b4a'
import { TYPES, MAX_RAW, isId, isKey, cleanString, hidePaths, padded, cleanWaiting, cleanBusyWhy } from './protocol.js'
import { cleanImageBody, cleanProgress, cleanImageInfo, checkPng } from './image.js'
import { randomBytes } from './secret.js'
import { cleanChatBody, cleanCompletionBody } from './body.js'

export const DEFAULTS = Object.freeze({
  // A request with no token for this long is stopped.
  idleTimeout: 120_000,
  // Once its first token is in, an answer that goes quiet this long has
  // stalled, and the device that asked moves it to another device. Long
  // enough for a slow model read from disk.
  stallTimeout: 60_000,
  // A device that went away without a word (its power cut, its program
  // killed) sends nothing more, not even the pong its connection owes.
  // After this long with nothing from the device running a request, its
  // connection is pinged; a device that answers no frame in probeTimeout
  // more is gone for the request, which moves. A live one answers a ping
  // at once, whatever its model is doing. 0 turns it off.
  probeAfter: 5000,
  probeTimeout: 5000,
  // An answer that was coming from another device and has sent nothing for
  // this long: the caller hears that the device is not answering and that
  // the mesh is still trying ({ waiting: { reason: 'silent' } }), instead of
  // nothing until it moves or ends. 0 says nothing.
  silentAfter: 8000,
  // The longest a request waits while every device that can run it is
  // short of memory (its system says so) before it ends with that. 0 waits
  // for the whole of its time.
  memoryWait: 60_000,
  // The longest a request may run, whatever it asks for.
  maxTimeout: 30 * 60_000,
  // What a request runs for when it does not say.
  defaultTimeout: 10 * 60_000,
  // Requests this device runs for others at once, and per peer. A
  // `concurrency` function, when given, says the most instead (the Mesh
  // gives one: as many as a model loaded here runs at once); strangers
  // together still get one fewer than maxConcurrent.
  maxConcurrent: 2,
  perPeerPrivate: 4,
  perPeerPublic: 1,
  // Generation limits for requests from public peers.
  publicMaxTokens: 2048,
  privateMaxTokens: 32768,
  servePublic: false,
  stageTimeout: 60_000
})

// A silent device mid-answer (Router.probe with a pace): pinged after this
// many of the answer's own gaps between words, never sooner than QUIET_MIN,
// and gone with no answer in ANSWER_RTTS round trips, never sooner than
// ANSWER_MIN, which leaves room for a lost ping to be sent again.
const PACE_QUIET = 8
const QUIET_MIN = 1000
const ANSWER_RTTS = 4
const ANSWER_MIN = 2000
const PACE_ALPHA = 0.2

export class MeshError extends Error {
  constructor (message, code = 'ERR_MESH', extra = {}) {
    super(message)
    this.name = 'MeshError'
    this.code = code
    Object.assign(this, extra)
  }
}

export function newId () {
  return b4a.toString(randomBytes(16), 'hex')
}

// A request body up to this size goes in the frame's control part, a larger
// one (a long chat, an inline image) in its raw part.
const INLINE_BODY = 192 * 1024

// The most an answer may hold, whatever the other device does: about a chunk
// per token asked for (a few more for the role and the parts that change
// from reasoning to text or to a tool call), and 32 MiB of text in all
// (UTF-8 bytes), reasoning and tool calls included. A device that sends more
// is broken or hostile, and the request stops before it fills this device's
// memory.
export const MAX_REPLY_TEXT = 32 * 1024 * 1024
const EXTRA_CHUNKS = 64
const REPLY_TOKENS = 32768
// The same bound adverts put on a device's token limit.
const MAX_REPLY_TOKENS = 1_000_000

function noop () {}

function stopped () {
  return new MeshError('Stopped', 'ERR_ABORTED')
}

function closed () {
  return new MeshError('Closed', 'ERR_CLOSED')
}

// stall: the answer had begun, so another device can carry it on.
function timedOut (message, stall) {
  return new MeshError(message, 'ERR_TIMEOUT', stall ? { stall: true } : {})
}

// Node fires a timer longer than 2^31 - 1 ms at once: a limit of Infinity
// means about 24 days, not no time at all.
function delay (ms) {
  return Math.min(ms, 2 ** 31 - 1)
}

// A small async queue: frames push, the consumer pulls.
class Inbox {
  constructor () {
    this.items = []
    this.waiting = null
    this.error = null
    this.done = false
  }

  push (item) {
    if (this.done) return
    if (this.waiting) { const w = this.waiting; this.waiting = null; w.resolve(item) } else this.items.push(item)
  }

  fail (err) {
    if (this.done) return
    this.done = true
    this.error = err
    if (this.waiting) { const w = this.waiting; this.waiting = null; w.reject(err) }
  }

  end () {
    if (this.done) return
    this.done = true
    if (this.waiting) { const w = this.waiting; this.waiting = null; w.resolve(null) }
  }

  next () {
    if (this.items.length) return Promise.resolve(this.items.shift())
    if (this.error) return Promise.reject(this.error)
    if (this.done) return Promise.resolve(null)
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject } })
  }
}

export class Router extends EventEmitter {
  // id: this device's private node id, the origin of its stage chains
  // managers: PeerManagers to listen on (private and public)
  // executor(request, { signal, peer }): async generator of { delta } events
  //   that ends with { done: true, finish_reason, usage, timings }, returned
  //   or yielded. Without one, this device runs nothing for others.
  // stages: optional { supportsPartial, run(model, stage, input) } backend
  constructor ({ id = null, managers = [], executor = null, stages = null, ...opts } = {}) {
    super()
    this.id = id
    this.opts = { ...DEFAULTS, ...opts }
    this.executor = executor
    this.stages = stages
    this.managers = []
    this.handlers = new Map() // manager -> its listeners
    this.outgoing = new Map() // id -> { peerId, conn, inbox, touch }
    this.incoming = new Map() // peerId:id -> { controller, peerId, conn }
    this.chains = new Map() // id -> { inbox, route }
    this.running = 0
    this.closed = false
    for (const m of managers) this.addManager(m)
  }

  get self () {
    return this.id || this.managers.find((m) => m.scope === 'private')?.id || null
  }

  addManager (manager) {
    if (this.handlers.has(manager)) return
    const handlers = {
      frame: (peer, type, json, raw, conn) => this.onframe(peer, type, json, raw, conn),
      'connection-close': (peer, conn) => this.onconnectionclose(peer, conn),
      'peer-remove': (peer) => this.onpeergone(peer)
    }
    for (const [event, fn] of Object.entries(handlers)) manager.on(event, fn)
    this.handlers.set(manager, handlers)
    this.managers.push(manager)
  }

  removeManager (manager) {
    const handlers = this.handlers.get(manager)
    if (!handlers) return
    for (const [event, fn] of Object.entries(handlers)) manager.off(event, fn)
    this.handlers.delete(manager)
    this.managers = this.managers.filter((m) => m !== manager)
  }

  peer (id) {
    for (const m of this.managers) {
      const p = m.peers.get(id)
      if (p) return p
    }
    return null
  }

  // Sends on `conn` when given (and nothing else, if it closed), otherwise on
  // the device's best connection. null when there is no open connection;
  // otherwise whether the stream has room for more.
  send (peerId, type, json, raw = null, conn = null) {
    const c = conn || this.peer(peerId)?.connection
    if (!c || c.closed) return null
    return c.send(type, json, raw)
  }

  // A stage chain is a split, and a split never runs through a relay: its
  // frames go only over a direct connection.
  sendDirect (peerId, type, json, raw = null) {
    const c = this.peer(peerId)?.connection
    if (!c || c.closed || c.relay) return null
    return c.send(type, json, raw)
  }

  // Run a request on another device. Yields { delta } events and returns the
  // final { done } event. Throws MeshError on refusal, failure or timeout.
  //
  // A request of kind 'image' asks for a picture: it yields { progress } and
  // returns { done: true, image, png }, the PNG checked. Only the latest
  // progress is kept until the caller reads it, and progress keeps the
  // request from timing out as silent.
  async * remote (peerId, request, { signal } = {}) {
    if (this.closed) throw closed()
    if (signal?.aborted) throw stopped()
    const conn = this.peer(peerId)?.connection
    if (!conn) throw new MeshError('That device is not connected', 'ERR_NOT_CONNECTED')
    const image = request.kind === 'image'
    const head = image ? { kind: 'image' } : { kind: request.kind || 'chat', model: { id: request.model?.id } }
    const text = JSON.stringify(request.body ?? null) || 'null'
    const body = b4a.byteLength(text) > INLINE_BODY ? b4a.from(text) : null
    if (body && body.byteLength > MAX_RAW) throw new MeshError('The request is too large to send to another device', 'ERR_TOO_LARGE')
    const id = newId()
    const inbox = new Inbox()
    const timeout = requestTimeout(request.timeout, this.opts)
    let idle = null
    let answering = false
    // The answer's pace: a moving average of the time between its words.
    let lastWord = 0
    let pace = null
    // Counted from the last frame that arrived, however slowly the caller
    // reads. Before the first token a model may still be loading; after it,
    // silence means the device stalled.
    const touch = (token = false) => {
      if (token) {
        answering = true
        const now = Date.now()
        if (lastWord) pace = pace === null ? now - lastWord : pace + PACE_ALPHA * (now - lastWord - pace)
        lastWord = now
      }
      clearTimeout(idle)
      const stall = answering
      const ms = stall && this.opts.stallTimeout > 0 ? this.opts.stallTimeout : this.opts.idleTimeout
      idle = setTimeout(() => inbox.fail(timedOut('The other device stopped answering', stall)), delay(ms))
      idle.unref?.()
    }
    // The executor's own limit ends it first; this one covers a device that
    // never says so.
    const hard = setTimeout(() => inbox.fail(new MeshError('The request took too long', 'ERR_TIMEOUT')), timeout + 5000)
    hard.unref?.()
    const onabort = () => inbox.fail(stopped())
    signal?.addEventListener('abort', onabort, { once: true })
    const probe = this.probe(conn, () => inbox.fail(new MeshError('The other device went away', 'ERR_PEER_GONE')), () => pace)
    // Counted as frames arrive, not as the caller reads them: a caller that
    // reads slowly must not let the queue grow either.
    const reply = { chunks: 0, text: 0, maxChunks: replyTokens(request.body) + EXTRA_CHUNKS }
    // A picture comes back no larger than was asked for.
    const asked = image ? { width: request.body?.width, height: request.body?.height } : null
    const pending = { peerId, conn, inbox, touch, reply, image, asked, cancelled: false }
    this.outgoing.set(id, pending)

    let finished = false
    try {
      const frame = body ? { id, ...head, timeout } : { id, ...head, body: request.body, timeout }
      const sent = this.send(peerId, TYPES.REQUEST, frame, body, conn)
      if (sent === null) throw new MeshError('That device is not connected', 'ERR_NOT_CONNECTED')
      touch()
      for (;;) {
        const event = await inbox.next()
        // Chunks already queued do not outlive a stop or a close.
        if (signal?.aborted) throw stopped()
        if (this.closed) throw closed()
        if (event === null) break
        if (event.done) { finished = true; return event }
        yield event
      }
      throw new MeshError('The other device closed the request', 'ERR_CLOSED')
    } finally {
      clearTimeout(idle)
      clearTimeout(hard)
      clearInterval(probe)
      signal?.removeEventListener('abort', onabort)
      this.outgoing.delete(id)
      if (!finished && !pending.cancelled) this.send(peerId, TYPES.CANCEL, { id }, null, conn)
    }
  }

  // Watches a connection a request is out on (probeAfter): pings it once
  // it has been quiet that long, and calls `gone` when nothing at all came
  // back in probeTimeout. Returns the timer, or null when it is off.
  //
  // pace(): the milliseconds between the words of the answer coming over
  // it, once they come (null before). An answer that has been coming at a
  // steady pace and stops is noticed sooner: quiet for PACE_QUIET times its
  // pace (at least QUIET_MIN), and no answer to the ping in ANSWER_RTTS
  // round trips (at least ANSWER_MIN). Never later than probeAfter and
  // probeTimeout. A live device answers a ping whatever its model does.
  probe (conn, gone, pace = null) {
    const { probeAfter, probeTimeout } = this.opts
    if (!(probeAfter > 0 && probeTimeout > 0) || typeof conn?.lastSeen !== 'number' || typeof conn.ping !== 'function') return null
    let pinged = 0
    const limits = () => {
      const ms = typeof pace === 'function' ? pace() : null
      if (!(ms > 0)) return { quiet: probeAfter, answer: probeTimeout }
      const rtt = Number.isFinite(conn.minRtt) ? conn.minRtt : Number.isFinite(conn.rtt) ? conn.rtt : probeTimeout
      return {
        quiet: Math.min(probeAfter, Math.max(QUIET_MIN, PACE_QUIET * ms)),
        answer: Math.min(probeTimeout, Math.max(ANSWER_MIN, ANSWER_RTTS * rtt))
      }
    }
    const tick = Math.min(probeAfter, probeTimeout, pace ? QUIET_MIN : Infinity)
    const timer = setInterval(() => {
      const now = Date.now()
      const { quiet, answer } = limits()
      // A frame came after the ping: it is there.
      if (pinged && conn.lastSeen >= pinged) pinged = 0
      if (!pinged) {
        if (now - conn.lastSeen >= quiet) {
          pinged = now
          conn.ping(now)
        }
        return
      }
      if (now - pinged >= answer) {
        clearInterval(timer)
        gone()
      }
    }, Math.max(20, Math.min(1000, Math.floor(tick / 4))))
    timer.unref?.()
    return timer
  }

  onframe (peer, type, json, raw, conn) {
    if (this.closed) return
    switch (type) {
      case TYPES.REQUEST: return this.guard(this.onrequest(peer, json, raw, conn))
      case TYPES.CANCEL: return this.oncancel(peer, json)
      case TYPES.CHUNK:
      case TYPES.RESULT:
      case TYPES.ERROR: return this.onreply(peer, type, json, raw, conn)
      case TYPES.ACTIVATION: return this.guard(this.onactivation(peer, json, raw, conn))
    }
  }

  // Handlers run off a frame event, where a rejection would have no one to
  // catch it.
  guard (promise) {
    promise.catch((err) => this.emit('warning', err))
  }

  onreply (peer, type, json, raw, conn) {
    if (!isId(json.id)) return
    const pending = this.outgoing.get(json.id)
    if (pending) {
      // Only the device the request went to may answer it, on the
      // connection it went out on.
      if (pending.peerId !== peer.id || pending.conn !== conn) return
      // Ended here already: what still arrives is dropped.
      if (pending.inbox.done) return
      pending.touch(type === TYPES.CHUNK && hasToken(json.delta))
      if (pending.image) return this.onimagereply(peer, pending, type, json, raw)
      if (type === TYPES.CHUNK && json.delta === undefined && json.waiting !== undefined) {
        // It waits there for room. Only the latest word on that is kept
        // until the caller reads it, so these never pile up.
        const waiting = cleanWaiting(json.waiting)
        if (waiting === undefined) return
        // Why a stranger's device waits is not its to say.
        if (waiting && peer.scope !== 'private') delete waiting.why
        const items = pending.inbox.items
        if (items.length > 0 && items.at(-1).waiting !== undefined) items[items.length - 1] = { waiting }
        else pending.inbox.push({ waiting })
        return
      }
      if (type === TYPES.CHUNK) {
        const delta = cleanDelta(json.delta)
        if (!delta) return
        const reply = pending.reply
        reply.chunks++
        reply.text += deltaBytes(delta)
        if (reply.chunks > reply.maxChunks || reply.text > MAX_REPLY_TEXT) {
          pending.inbox.fail(new MeshError('The other device sent a longer answer than was asked for', 'ERR_TOO_LONG'))
          // Stopped now, not once the caller reads up to here.
          pending.cancelled = true
          this.send(peer.id, TYPES.CANCEL, { id: json.id }, null, conn)
          return
        }
        pending.inbox.push({ delta })
      } else if (type === TYPES.RESULT) {
        const result = cleanResult(json)
        // Only the person's own devices name the devices of a split.
        if (peer.scope !== 'private') delete result.route?.devices
        pending.inbox.push({ done: true, ...result })
        pending.inbox.end()
      } else {
        // The other device ended it: there is nothing left to stop there.
        pending.cancelled = true
        pending.inbox.fail(new MeshError(cleanString(json.message, 500) || 'The other device could not run it', cleanCode(json.code), replyFailure(peer, json)))
      }
      return
    }
    const chain = this.chains.get(json.id)
    if (chain) {
      // Answers come from a stage of the route, the last one or one handing
      // it back, and never through a relay.
      if (peer.scope !== 'private' || conn?.relay || !chain.route.includes(peer.id)) return
      if (type === TYPES.ERROR) chain.inbox.fail(new MeshError(cleanString(json.message, 500) || 'A stage failed', cleanCode(json.code)))
      else if (type === TYPES.RESULT) chain.inbox.push({ done: true, ...cleanResult(json), output: raw || b4a.alloc(0) })
      return
    }
    // Handed back along a stage chain's route: never through a relay.
    if (type !== TYPES.CHUNK && !conn?.relay) this.relay(peer, type, json, raw)
  }

  // A picture job's answer: progress and waiting, kept only as the latest
  // until read, then the PNG as the RESULT's raw payload.
  onimagereply (peer, pending, type, json, raw) {
    const latest = (event, key) => {
      const items = pending.inbox.items
      if (items.length > 0 && items.at(-1)[key] !== undefined) items[items.length - 1] = event
      else pending.inbox.push(event)
    }
    if (type === TYPES.CHUNK) {
      const waiting = cleanWaiting(json.waiting)
      if (waiting !== undefined) return latest({ waiting }, 'waiting')
      const progress = cleanProgress(json.progress)
      if (progress) latest({ progress }, 'progress')
      return
    }
    if (type === TYPES.RESULT) {
      const image = cleanImageInfo(json.image)
      let checked
      try {
        checked = checkPng(raw, image, pending.asked)
      } catch (err) {
        pending.cancelled = true
        pending.inbox.fail(new MeshError(err.message, 'ERR_BAD_OUTPUT'))
        return
      }
      pending.inbox.push({ done: true, image: { ...image, width: checked.width, height: checked.height, bytes: checked.png.byteLength }, png: checked.png })
      pending.inbox.end()
      return
    }
    pending.cancelled = true
    pending.inbox.fail(new MeshError(cleanString(json.message, 500) || 'The other device could not make it', cleanCode(json.code), replyFailure(peer, json)))
  }

  oncancel (peer, json) {
    if (!isId(json.id)) return
    this.incoming.get(peer.id + ':' + json.id)?.controller.abort(stopped())
  }

  onconnectionclose (peer, conn) {
    for (const pending of this.outgoing.values()) {
      if (pending.conn === conn) pending.inbox.fail(new MeshError('The other device went away', 'ERR_PEER_GONE'))
    }
    for (const job of this.incoming.values()) {
      if (job.conn === conn) job.controller.abort(new MeshError('The device that asked went away', 'ERR_PEER_GONE'))
    }
  }

  onpeergone (peer) {
    if (this.peer(peer.id)) return
    for (const pending of this.outgoing.values()) {
      if (pending.peerId === peer.id) pending.inbox.fail(new MeshError('The other device went away', 'ERR_PEER_GONE'))
    }
    for (const job of this.incoming.values()) {
      if (job.peerId === peer.id) job.controller.abort(new MeshError('The device that asked went away', 'ERR_PEER_GONE'))
    }
    // A chain through a device that is gone cannot finish.
    for (const chain of this.chains.values()) {
      if (chain.route.includes(peer.id)) chain.inbox.fail(new MeshError('A device in the chain went away', 'ERR_PEER_GONE'))
    }
  }

  // Serving: run another device's request on this one.
  async onrequest (peer, json, raw, conn) {
    const id = json.id
    if (!isId(id) || conn.closed) return
    // Every answer goes back on the connection the request came on.
    // Answer chunks are padded: their sizes would show each token's length.
    const reply = (type, body, rawBody = null) => this.send(peer.id, type, type === TYPES.CHUNK ? padded({ id, ...body }) : { id, ...body }, rawBody, conn)
    const key = peer.id + ':' + id
    if (this.incoming.has(key)) return

    // Pictures are made only for the person's own devices.
    if (json.kind === 'image' && peer.scope !== 'private') return reply(TYPES.ERROR, { code: 'ERR_NOT_SERVING', message: 'Pictures are made only for your own devices' })
    if (!this.executor) return reply(TYPES.ERROR, { code: 'ERR_NOT_SERVING', message: 'This device does not run models for others' })
    const isPublic = peer.scope === 'public'
    if (isPublic && !this.opts.servePublic) return reply(TYPES.ERROR, { code: 'ERR_NOT_SERVING', message: 'This device does not run models for the public mesh' })

    let perPeer = 0
    let strangers = 0
    for (const job of this.incoming.values()) {
      if (job.peerId === peer.id) perPeer++
      if (job.public) strangers++
    }
    const peerLimit = isPublic ? this.opts.perPeerPublic : this.opts.perPeerPrivate
    // A stranger can show any number of node keys, so strangers together
    // take one request fewer than maxConcurrent: one is always left for the
    // person's own devices, which may take more while a model here runs
    // more at once (concurrency).
    const most = this.opts.concurrency?.() || this.opts.maxConcurrent
    if (perPeer >= peerLimit || this.running >= most || (isPublic && strangers >= this.opts.maxConcurrent - 1)) {
      return reply(TYPES.ERROR, { code: 'ERR_BUSY', message: 'This device is busy', ...(isPublic ? {} : { why: 'slots' }) })
    }

    let request
    try {
      request = cleanRequest(json, raw, { maxTokens: isPublic ? this.opts.publicMaxTokens : this.opts.privateMaxTokens })
    } catch (err) {
      return reply(TYPES.ERROR, { code: cleanCode(err.code), message: cleanString(err.message, 500) || 'Bad request' })
    }

    const controller = new AbortController()
    const job = { controller, peerId: peer.id, conn, public: isPublic }
    this.incoming.set(key, job)
    this.running++
    let idle = null
    let answering = false
    // Silence after the first token is a stall, which the device that asked
    // recovers from on another device.
    const touch = (token = false) => {
      if (token) answering = true
      clearTimeout(idle)
      const stall = answering
      idle = setTimeout(() => controller.abort(timedOut('No token in time', stall)), delay(this.opts.idleTimeout))
      idle.unref?.()
    }
    const hard = setTimeout(() => controller.abort(new MeshError('The request took too long', 'ERR_TIMEOUT')), Math.min(request.timeout, this.opts.maxTimeout))
    hard.unref?.()
    // Resolves when the request is stopped, so a run that does not notice the
    // stop cannot hold the answer back.
    const stop = new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve(STOPPED), { once: true }))
    let events = null
    let closed = false
    let finished = false
    let outcome = 'success'
    try {
      // In here, so a listener that throws ends this request and frees its
      // place.
      this.emit('serve-start', { peer, request })
      touch()
      events = this.executor(request, { signal: controller.signal, peer })
      for (;;) {
        const next = events.next()
        next.catch(noop)
        const step = await Promise.race([next, stop])
        if (step === STOPPED) break
        if (step.done || step.value?.done) {
          closed = step.done
          finished = true
          if (request.kind === 'image') this.sendImage(reply, step.value || {})
          else reply(TYPES.RESULT, cleanResult(step.value || {}))
          break
        }
        touch(hasToken(step.value?.delta))
        // How a picture is coming along, which also tells the device that
        // asked this one has not gone quiet.
        const progress = request.kind === 'image' ? cleanProgress(step.value?.progress) : null
        if (progress) {
          if (reply(TYPES.CHUNK, { progress }) === false) await Promise.race([waitDrain(conn), stop])
          continue
        }
        // It waits here for room: the device that asked hears so, which also
        // tells it this one has not gone quiet.
        const waiting = step.value?.delta ? undefined : cleanWaiting(step.value?.waiting)
        if (waiting && isPublic) delete waiting.why
        if (waiting !== undefined) {
          if (reply(TYPES.CHUNK, { waiting }) === false) await Promise.race([waitDrain(conn), stop])
          continue
        }
        if (!step.value?.delta) continue
        if (reply(TYPES.CHUNK, { delta: step.value.delta }) === false) await Promise.race([waitDrain(conn), stop])
      }
      if (!finished && controller.signal.aborted) {
        outcome = 'aborted'
        const reason = controller.signal.reason
        reply(TYPES.ERROR, reason instanceof MeshError ? failureFrame(reason, reason.code, '', isPublic) : { code: 'ERR_ABORTED', message: 'Stopped' })
      }
    } catch (err) {
      closed = true
      outcome = 'failure'
      reply(TYPES.ERROR, failureFrame(err, cleanCode(err.code), 'It failed on this device', isPublic))
    } finally {
      clearTimeout(idle)
      clearTimeout(hard)
      if (events && !closed) {
        // A run still busy ends once it sees the abort; one that already
        // gave its last event only needs closing.
        if (!finished && !controller.signal.aborted) controller.abort(stopped())
        events.return?.().catch(noop)
      }
      this.incoming.delete(key)
      this.running--
      this.emit('serve-end', { peer, request, outcome })
    }
  }

  // The picture as the RESULT's raw payload, checked first: a PNG of the size
  // it says, small enough for one frame.
  sendImage (reply, value) {
    let checked
    try {
      checked = checkPng(value.png, cleanImageInfo(value.image))
    } catch (err) {
      return reply(TYPES.ERROR, { code: 'ERR_BAD_OUTPUT', message: err.message })
    }
    const image = cleanImageInfo({ ...value.image, width: checked.width, height: checked.height, bytes: checked.png.byteLength })
    return reply(TYPES.RESULT, { finish_reason: 'stop', image }, checked.png)
  }

  // Stage chain, origin side: send input through route and wait for the
  // last stage's output. Resolves to { done, finish_reason, stages, output }.
  async runChain (route, model, input, { signal, timeout = this.opts.stageTimeout } = {}) {
    if (this.closed) throw closed()
    if (!Array.isArray(route) || route.length === 0 || route.length > 64 || !route.every(isKey)) throw new MeshError('Bad route', 'ERR_BAD_ROUTE')
    if (signal?.aborted) throw stopped()
    const self = this.self
    if (!self) throw new MeshError('This device has no id yet', 'ERR_NOT_READY')
    const id = newId()
    const inbox = new Inbox()
    this.chains.set(id, { inbox, route })
    const timer = setTimeout(() => inbox.fail(new MeshError('The pipeline took too long', 'ERR_TIMEOUT')), timeout)
    timer.unref?.()
    const onabort = () => inbox.fail(stopped())
    signal?.addEventListener('abort', onabort, { once: true })
    try {
      const frame = { id, model, stage: 0, origin: self, route }
      if (route[0] === self) await this.runStage(frame, input)
      else if (this.sendDirect(route[0], TYPES.ACTIVATION, frame, input) === null) throw new MeshError('The first stage is not connected', 'ERR_NOT_CONNECTED')
      const result = await inbox.next()
      if (!result) throw new MeshError('The pipeline closed', 'ERR_CLOSED')
      return result
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onabort)
      this.chains.delete(id)
    }
  }

  async onactivation (peer, json, raw, conn = null) {
    if (peer.scope !== 'private' || conn?.relay) return
    if (!isId(json.id) || !Array.isArray(json.route) || json.route.length > 64 || !json.route.every(isKey)) return
    if (!Number.isInteger(json.stage) || json.stage < 0 || json.stage >= json.route.length) return
    if (!isKey(json.origin)) return
    const self = this.self
    if (json.route[json.stage] !== self) return
    // A stage only accepts activations from the stage before it, or from the
    // origin for the first stage.
    const from = json.stage === 0 ? json.origin : json.route[json.stage - 1]
    if (peer.id !== from) return
    const frame = { id: json.id, model: json.model, stage: json.stage, origin: json.origin, route: json.route }
    await this.runStage(frame, raw || b4a.alloc(0))
  }

  async runStage (frame, input) {
    const self = this.self
    const back = (type, body, raw = null) => this.toOrigin(frame, type, { id: frame.id, ...body }, raw)
    if (!this.stages?.supportsPartial) {
      return back(TYPES.ERROR, { code: 'ERR_NO_PARTIAL', message: 'This device cannot run part of a model' })
    }
    let output
    try {
      output = await this.stages.run(frame.model, frame.stage, input)
    } catch (err) {
      return back(TYPES.ERROR, { code: cleanCode(err.code), message: cleanString(err.message, 500) || 'A stage failed' })
    }
    const next = frame.stage + 1
    try {
      if (next < frame.route.length) {
        const forward = { ...frame, stage: next }
        if (frame.route[next] === self) return await this.runStage(forward, output)
        if (this.sendDirect(frame.route[next], TYPES.ACTIVATION, forward, output) === null) {
          back(TYPES.ERROR, { code: 'ERR_NOT_CONNECTED', message: 'The next stage is not connected' })
        }
        return
      }
      back(TYPES.RESULT, { finish_reason: 'stop', stages: frame.route.length }, output)
    } catch (err) {
      // Too large for one frame, most likely.
      back(TYPES.ERROR, { code: cleanCode(err.code), message: cleanString(err.message, 500) || 'A stage failed' })
    }
  }

  // Results go straight to the origin when connected, otherwise back along
  // the route, each stage handing them to the one before.
  toOrigin (frame, type, body, raw = null) {
    const self = this.self
    if (frame.origin === self) {
      const chain = this.chains.get(frame.id)
      if (!chain) return
      if (type === TYPES.ERROR) chain.inbox.fail(new MeshError(body.message, body.code))
      else chain.inbox.push({ done: true, ...cleanResult(body), output: raw || b4a.alloc(0) })
      return
    }
    const payload = { ...body, origin: frame.origin, route: frame.route, at: frame.stage }
    if (this.sendDirect(frame.origin, type, payload, raw) !== null) return
    for (let i = frame.stage - 1; i >= 0; i--) {
      if (this.sendDirect(frame.route[i], type, { ...payload, at: i }, raw) !== null) return
    }
  }

  relay (peer, type, json, raw) {
    if (peer.scope !== 'private') return
    const self = this.self
    if (!isKey(json.origin) || !Array.isArray(json.route) || json.route.length > 64 || !json.route.every(isKey)) return
    if (!Number.isInteger(json.at) || json.route[json.at] !== self) return
    // Only a later stage of the same route may ask this device to relay.
    if (!json.route.slice(json.at + 1).includes(peer.id)) return
    const frame = { id: json.id, origin: json.origin, route: json.route, stage: json.at }
    const body = type === TYPES.ERROR
      ? { id: json.id, code: cleanCode(json.code), message: cleanString(json.message, 500) }
      : { id: json.id, ...cleanResult(json) }
    this.toOrigin(frame, type, body, raw)
  }

  // Ends everything in flight: requests out, runs for others, chains.
  close () {
    if (this.closed) return
    this.closed = true
    const err = closed()
    for (const pending of this.outgoing.values()) pending.inbox.fail(err)
    for (const chain of this.chains.values()) chain.inbox.fail(err)
    for (const job of this.incoming.values()) job.controller.abort(err)
    for (const m of [...this.managers]) this.removeManager(m)
  }
}

const STOPPED = Symbol('stopped')

function noProto (key, value) {
  return key === '__proto__' ? undefined : value
}

function waitDrain (conn) {
  return conn.closed ? Promise.resolve() : conn.waitDrain()
}

function requestTimeout (timeout, opts) {
  const t = Number.isFinite(timeout) && timeout > 0 ? Math.round(timeout) : opts.defaultTimeout
  return Math.max(1, Math.min(t, opts.maxTimeout))
}

function cleanCode (code) {
  return typeof code === 'string' && /^ERR_[A-Z_]{1,40}$/.test(code) ? code : 'ERR_FAILED'
}

// A delta with part of the answer in it, not the role alone.
function hasToken (delta) {
  if (!delta || typeof delta !== 'object') return false
  return (typeof delta.content === 'string' && delta.content.length > 0) ||
    (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
    (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
}

// What an ERROR frame says about a failure: its code and message, the stage
// of a pipeline that failed, and whether the answer stalled. The device that
// asked plans its next try with them.
// stranger: the device that asked is a public peer, which hears no why.
// No folder of this device goes out with it.
function failureFrame (err, code, fallback = '', stranger = false) {
  const out = { code, message: cleanString(typeof err?.message === 'string' ? hidePaths(err.message.slice(0, 2000)) : '', 500) || fallback }
  if (isKey(err?.peer)) out.peer = err.peer
  if (err?.stall === true) out.stall = true
  if (!stranger && code === 'ERR_BUSY' && cleanBusyWhy(err?.why)) out.why = err.why
  return out
}

// The same, read back on the device that asked. Only a private device runs
// a request as a pipeline, so only one names a stage, and only one says why
// it is busy. The stage it names is its word alone: what that is worth is
// for whoever plans with it to say (Mesh._namedStage).
function replyFailure (peer, json) {
  const extra = {}
  if (peer.scope === 'private' && isKey(json.peer)) extra.peer = json.peer
  if (json.stall === true) extra.stall = true
  if (peer.scope === 'private' && json.code === 'ERR_BUSY' && cleanBusyWhy(json.why)) extra.why = json.why
  return extra
}

function count (v) {
  return Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function cleanToolCalls (calls) {
  const out = []
  for (const call of calls.slice(0, 32)) {
    if (!call || typeof call !== 'object') continue
    const clean = {}
    if (Number.isInteger(call.index) && call.index >= 0 && call.index < 1024) clean.index = call.index
    if (typeof call.id === 'string') clean.id = call.id.slice(0, 128)
    if (call.type === 'function') clean.type = 'function'
    const fn = call.function && typeof call.function === 'object' ? call.function : null
    if (fn) {
      clean.function = {}
      if (typeof fn.name === 'string') clean.function.name = fn.name.slice(0, 128)
      if (typeof fn.arguments === 'string') clean.function.arguments = fn.arguments.slice(0, 256 * 1024)
    }
    out.push(clean)
  }
  return out
}

function cleanDelta (delta) {
  if (!delta || typeof delta !== 'object') return null
  const out = {}
  if (typeof delta.content === 'string') out.content = delta.content.slice(0, 64 * 1024)
  if (typeof delta.reasoning_content === 'string') out.reasoning_content = delta.reasoning_content.slice(0, 64 * 1024)
  if (Array.isArray(delta.tool_calls)) out.tool_calls = cleanToolCalls(delta.tool_calls)
  if (delta.role === 'assistant') out.role = 'assistant'
  return Object.keys(out).length ? out : null
}

// Bytes of text in a clean delta, whatever field carries them.
function deltaBytes (delta) {
  let n = utf8(delta.content) + utf8(delta.reasoning_content)
  for (const call of delta.tool_calls || []) {
    n += utf8(call.id) + utf8(call.function?.name) + utf8(call.function?.arguments)
  }
  return n
}

function utf8 (s) {
  return typeof s === 'string' && s.length > 0 ? b4a.byteLength(s) : 0
}

// Tokens a request asks for, as the chunks its answer may take.
function replyTokens (body) {
  const asked = body?.max_tokens ?? body?.max_completion_tokens
  return Number.isInteger(asked) && asked > 0 ? Math.min(asked, MAX_REPLY_TOKENS) : REPLY_TOKENS
}

const GUESSERS = new Set(['mtp', 'draft', 'ngram'])

function cleanGuesses (g) {
  if (!g || typeof g !== 'object' || Array.isArray(g) || !GUESSERS.has(g.kind)) return null
  const drafted = count(g.drafted)
  return { kind: g.kind, drafted, accepted: Math.min(drafted, count(g.accepted)) }
}

function cleanResult (r) {
  const out = { finish_reason: ['stop', 'length', 'tool_calls', 'content_filter'].includes(r.finish_reason) ? r.finish_reason : 'stop' }
  if (r.usage && typeof r.usage === 'object') {
    out.usage = {
      prompt_tokens: count(r.usage.prompt_tokens),
      completion_tokens: count(r.usage.completion_tokens)
    }
    out.usage.total_tokens = out.usage.prompt_tokens + out.usage.completion_tokens
  }
  if (r.timings && typeof r.timings === 'object') {
    out.timings = {}
    for (const k of ['prompt_n', 'prompt_ms', 'predicted_n', 'predicted_ms', 'predicted_per_second', 'prompt_per_second']) {
      if (typeof r.timings[k] === 'number' && Number.isFinite(r.timings[k])) out.timings[k] = r.timings[k]
    }
  }
  // How the device guessed tokens ahead (lib/guesses.js): its kind of
  // guesser, guesses made and guesses kept.
  const guesses = cleanGuesses(r.guesses)
  if (guesses) out.guesses = guesses
  if (r.route && typeof r.route === 'object' && !Array.isArray(r.route)) {
    out.route = {}
    if (r.route.mode === 'delegate' || r.route.mode === 'pipeline') out.route.mode = r.route.mode
    if (Number.isInteger(r.route.stages) && r.route.stages >= 0 && r.route.stages <= 64) out.route.stages = r.route.stages
    // A split: each device by name, the layers it ran and the bytes it held.
    const devices = cleanServedDevices(r.route.devices)
    if (devices) out.route.devices = devices
  }
  if (Number.isInteger(r.stages) && r.stages >= 0 && r.stages <= 64) out.stages = r.stages
  return out
}

const MAX_SERVED_DEVICES = 16
const MAX_BYTES = 2 ** 50

function cleanServedDevices (list) {
  if (!Array.isArray(list) || list.length === 0) return null
  const size = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= MAX_BYTES ? v : 0)
  return list.slice(0, MAX_SERVED_DEVICES).filter((d) => d && typeof d === 'object').map((d) => ({
    name: cleanString(d.name, 40),
    bytes: size(d.bytes),
    ...(Number.isInteger(d.layers) && d.layers >= 0 && d.layers <= 4096 ? { layers: d.layers } : {}),
    ...(size(d.modelBytes) > 0 ? { modelBytes: size(d.modelBytes) } : {})
  }))
}

function cleanRequest (json, rawBody, limits) {
  const kind = json.kind === 'completion' ? 'completion' : json.kind === 'image' ? 'image' : json.kind === 'chat' || json.kind === undefined ? 'chat' : null
  if (!kind) throw new MeshError('Unknown request kind', 'ERR_BAD_REQUEST')
  const timeout = Number.isInteger(json.timeout) && json.timeout > 0 ? json.timeout : DEFAULTS.defaultTimeout
  // A picture names its picture model in its body, if any; it is small and
  // always comes inline.
  if (kind === 'image') {
    if (rawBody) throw new MeshError('A picture request comes inline', 'ERR_BAD_REQUEST')
    try {
      return { kind, body: cleanImageBody(json.body), timeout }
    } catch (err) {
      throw new MeshError(err.message, 'ERR_BAD_REQUEST')
    }
  }
  if (!json.model || typeof json.model !== 'object' || !isKey(json.model.id)) throw new MeshError('The request names no model', 'ERR_BAD_REQUEST')
  let body = json.body
  if (body === undefined && rawBody) {
    try {
      const text = b4a.toString(rawBody)
      // As frames do: a "__proto__" key stays out of what is decoded, spelt
      // with \u escapes ("\u005f_proto__") too.
      body = text.includes('__proto__') || text.includes('\\u') ? JSON.parse(text, noProto) : JSON.parse(text)
    } catch {
      throw new MeshError('The request body is not JSON', 'ERR_BAD_REQUEST')
    }
  }
  const limit = { maxTokens: limits.maxTokens, defaultMaxTokens: Math.min(2048, limits.maxTokens) }
  const clean = kind === 'chat' ? cleanChatBody(body, limit) : cleanCompletionBody(body, limit)
  return { kind, model: { id: json.model.id }, body: clean, timeout }
}
