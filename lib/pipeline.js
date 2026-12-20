// Pipeline sessions: one model split across devices with llama.cpp's RPC
// backend.
//
// The head holds the model file and runs llama-server. Each other stage runs
// llama.cpp's RPC server on its own loopback and holds a contiguous range of
// layers. llama-server reaches each stage through a local TCP port on the
// head; every connection to that port becomes a tunnel over the encrypted
// mesh connection to the stage's RPC server. Per token the head sends each
// stage its input activations and reads the outputs back, so the stages talk
// to the head and not to each other.
//
// A tunnel is a byte stream, so it stays on the mesh connection it opened on:
// frames on two connections to one device (internet and LAN) can overtake
// each other. When that connection closes the tunnel closes, and llama-server
// sees its RPC connection drop.
//
// llama.cpp's RPC server trusts whoever drives it. Stages therefore only take
// part for peers of a private mesh, and the server listens on loopback where
// only the tunnel reaches it.
//
// llama-server aborts when one of its RPC connections drops, and macOS keeps
// a crash report for every abort. So whoever ends a session stops
// llama-server first and closes the tunnels after: the head on its own, and
// a stage that stops lending tells the head and waits a moment for it. When
// a stage goes away on its own, the head's tunnels to it stay open, carrying
// nothing, until llama-server has stopped (Tunnel.lose).

import { EventEmitter } from 'events'
import { TYPES, isId, MAX_RAW, cleanString, hidePaths } from './protocol.js'
import { MeshError, newId } from './router.js'

export const DEFAULTS = Object.freeze({
  prepareTimeout: 90_000,
  // A stage that fetches its part from where the model came from first
  // (llama/fill.js) gets this much longer for each byte of the part: as
  // slow as 50 MB/s. A stage that lost its power is still noticed in
  // seconds (probe).
  fillMsPerByte: 1 / 50_000,
  // Bytes in flight per tunnel before the sender stops reading its socket.
  window: 8 * 1024 * 1024,
  chunk: 1024 * 1024,
  // Bytes handed to the local socket are acknowledged together: once this
  // many wait, or this long after the first of them. llama.cpp's RPC is
  // thousands of small messages a second, and an ack for each one doubled
  // the frames a split sends. Small beside the window, so the sender still
  // stops within a window and a chunk.
  ackBytes: 256 * 1024,
  ackDelay: 20,
  // How long a tunnel whose other end finished may take to flush.
  lingerTimeout: 5000,
  // How long a stage that stops lending waits for its head to let go.
  leaveTimeout: 5000,
  // Tunnels a head may have open to this device's RPC server at once, ones
  // still closing included. llama-server keeps one connection to a stage,
  // and a second for a moment as it starts; each is a socket here, and up
  // to two windows of memory.
  maxTunnels: 8
})

const MAX_RELEASED = 256

function noop () {}

function gone (peerId) {
  return new MeshError('A device in the pipeline went away', 'ERR_PEER_GONE', { peer: peerId })
}

class Tunnel {
  // head: a tunnel from llama-server on this device to a stage, in a session
  // this device heads.
  constructor (pipelines, { id, peerId, conn, socket = null, session, head = false }) {
    this.pipelines = pipelines
    this.id = id
    this.peerId = peerId
    this.conn = conn
    this.socket = null
    this.session = session
    this.head = head
    // The other end is gone, and the socket waits for the session to close.
    this.lost = false
    // Bytes from the other end that arrive before the local socket is up.
    this.pending = []
    this.pendingBytes = 0
    this.ended = false
    this.inflight = 0
    this.maxInflight = 0
    this.pauses = 0
    this.paused = false
    // Bytes handed to the local socket that the other end has not been told
    // of yet (see ackBytes).
    this.unacked = 0
    this.ackTimer = null
    this.closed = false
    if (socket) this.attach(socket)
  }

  send (type, json, raw = null) {
    return this.pipelines.send(this.peerId, type, json, raw, this.conn)
  }

  attach (socket) {
    if (this.closed) {
      socket.destroy()
      return
    }
    this.socket = socket
    socket.on('data', (data) => this.ondata(data))
    socket.on('error', () => this.close(true))
    socket.on('close', () => this.close(true))
    const pending = this.pending
    this.pending = null
    this.pendingBytes = 0
    for (const raw of pending) this.write(raw)
    if (this.ended) this.finish()
  }

  ondata (data) {
    if (this.closed || this.lost) return
    const { chunk, window } = this.pipelines.opts
    for (let i = 0; i < data.byteLength; i += chunk) {
      const part = data.subarray(i, Math.min(i + chunk, data.byteLength))
      if (this.send(TYPES.TUNNEL_DATA, { tunnel: this.id }, part) === null) return this.lose(gone(this.peerId))
      this.inflight += part.byteLength
    }
    if (this.inflight > this.maxInflight) this.maxInflight = this.inflight
    if (this.inflight >= window && !this.paused) {
      this.paused = true
      this.pauses++
      this.socket.pause()
    }
  }

  onremote (raw) {
    if (this.closed || this.ended || this.lost || !raw) return
    // The other end sends at most a window ahead of its acks. One that keeps
    // sending anyway is not a llama.cpp tunnel.
    const limit = 2 * this.pipelines.opts.window
    if (!this.socket) {
      this.pendingBytes += raw.byteLength
      if (this.pendingBytes > limit) return this.close(true)
      this.pending.push(raw)
      return
    }
    if (this.socket.writableLength > limit) return this.close(true)
    this.write(raw)
  }

  // Acknowledged once the bytes are handed to the local socket, which is
  // what lets the other end send more: a large transfer's every ackBytes,
  // small messages' together every ackDelay.
  write (raw) {
    const bytes = raw.byteLength
    this.socket.write(raw, (err) => {
      if (err || this.closed) return
      this.unacked += bytes
      const { ackBytes, ackDelay } = this.pipelines.opts
      if (this.unacked >= ackBytes || !(ackDelay > 0)) return this.ack()
      if (this.ackTimer) return
      this.ackTimer = setTimeout(() => this.ack(), ackDelay)
      this.ackTimer.unref?.()
    })
  }

  ack () {
    clearTimeout(this.ackTimer)
    this.ackTimer = null
    // One ack never names more than a frame may carry: older devices hold
    // an ack to that.
    while (this.unacked > 0 && !this.closed) {
      const bytes = Math.min(this.unacked, MAX_RAW)
      this.unacked -= bytes
      this.send(TYPES.TUNNEL_ACK, { tunnel: this.id, bytes })
    }
  }

  onack (bytes) {
    this.inflight = Math.max(0, this.inflight - bytes)
    if (this.paused && this.inflight < this.pipelines.opts.window / 2) {
      this.paused = false
      this.socket?.resume()
    }
  }

  // The other end closed its side: deliver what it sent, then close. On the
  // head that end is a stage's RPC server, which llama-server cannot do
  // without.
  onend () {
    if (this.closed || this.ended) return
    this.ended = true
    if (this.head) return this.lose(new MeshError('A device in the pipeline ended its part', 'ERR_STAGE_ENDED', { peer: this.peerId }))
    if (this.socket) this.finish()
  }

  // The other end is gone: its device, the connection to it, or its side of
  // the tunnel. A stage's tunnel closes. The head's fails its session, and its
  // socket stays open, carrying nothing, for the session to close once
  // llama-server has stopped: cut now, llama-server would abort.
  lose (err) {
    if (this.closed || this.lost) return
    if (!this.head) return this.close(false)
    this.lost = true
    this.pipelines.fail(this.session, err)
  }

  finish () {
    const socket = this.socket
    this.close(false, true)
    this.pipelines.linger(socket)
    socket.end()
  }

  close (tellPeer, linger = false) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.ackTimer)
    this.ackTimer = null
    // After every TUNNEL_DATA this end sent, on the same connection.
    if (tellPeer && !this.lost) this.send(TYPES.TUNNEL_END, { tunnel: this.id })
    if (this.socket && !linger) this.socket.destroy()
    this.pending = null
    this.pipelines.tunnels.delete(this.id)
    this.session?.tunnels.delete(this.id)
    this.pipelines.emit('tunnel-close', this)
  }
}

export class Pipelines extends EventEmitter {
  // send(peerId, type, json, raw, conn): frame sender (Router.send)
  // peer(id): the connected Peer with that id, or null (Router.peer)
  // engine: { info(), startStage({ budget }) -> { port, stop() } }
  // transport: { listen(onSocket) -> { port, close() }, connect(port) -> socket }
  // canStage(peer, { budget }): whether this device lends layers to that peer now
  // stopHead(model, session): stops what runs on a session's endpoints
  //   (llama-server) before a failed session closes them; by default the
  //   engine's instance for that session, whose layout key is the session id
  // probe(conn, gone): watches a connection a stage is asked on, and calls
  // gone() when it goes silent (Router.probe); returns a timer to clear.
  // silent(id): whether a device has gone silent (Mesh._silent).
  // source(model): where a model came from, { repo, revision, files }, or
  //   null: a stage fetches its own part from there (engine.fillStage).
  constructor ({ send, peer = () => null, engine = null, transport = null, canStage = () => false, stopHead = null, probe = () => null, silent = () => false, source = () => null, ...opts } = {}) {
    super()
    this.opts = { ...DEFAULTS, ...opts }
    this.send = send
    this.source = source
    this.peer = peer
    this.probe = probe
    this.silent = silent
    this.engine = engine
    this.transport = transport
    this.canStage = canStage
    this.stopHead = stopHead || ((model, session) => this.engine?.release?.(model, session))
    this.tunnels = new Map()
    this.heads = new Map() // session -> head-side session
    this.stages = new Map() // session -> stage-side session
    this.waiting = new Map() // session:peer -> { peerId, resolve, reject, timer }
    this.lingering = new Set()
    // Stage requests being answered, so destroy() can wait for a server
    // still starting and stop it.
    this.preparing = new Set()
    // Sessions released before their request arrived: a head sends on its
    // best connection, and a release on a new LAN connection can overtake a
    // request on the internet one.
    this.released = new Set() // head:session
    // The last stage server's stop: the next start waits for it, since the
    // engine runs one at a time.
    this.stopping = Promise.resolve()
    this.closed = false
    // The engine says when a stage's RPC server dies.
    this.onstage = (event) => this.onstageevent(event)
    if (typeof engine?.on === 'function') engine.on('stage', this.onstage)
  }

  // Head side. stages: the scheduler's stages in device order, this device's
  // marked `head`. Returns { session, endpoints, split, head, peers, close() }
  // once every stage is ready; endpoints are in the same order as the other
  // stages. Aborting `signal` gives up on it and releases the stages.
  async open (model, stages, { signal } = {}) {
    if (this.closed) throw new MeshError('Closed', 'ERR_CLOSED')
    if (signal?.aborted) throw new MeshError('Stopped', 'ERR_ABORTED')
    if (!this.transport) throw new MeshError('This device cannot open tunnels', 'ERR_NO_TRANSPORT')
    const info = this.engine?.info?.()
    if (!info) throw new MeshError('No local engine', 'ERR_NO_ENGINE')
    if (!Array.isArray(stages) || stages.filter((s) => s?.head).length !== 1) throw new MeshError('A pipeline needs exactly one head', 'ERR_BAD_PLAN')
    const id = newId()
    const others = stages.filter((s) => !s.head)
    const session = { id, model, stages, listeners: [], tunnels: new Set(), peers: others.map((s) => s.id), failed: null, closed: false }
    this.heads.set(id, session)
    const onabort = () => this.close(id)
    signal?.addEventListener('abort', onabort, { once: true })
    try {
      await Promise.all(others.map((stage) => this.prepare(session, stage.id, stage, info)))
      for (const peerId of session.peers) {
        if (session.closed) break
        const listener = await this.transport.listen((socket) => this.openTunnel(session, peerId, socket))
        // Closed while the port opened: nothing else will close it.
        if (session.closed) {
          listener.close()
          break
        }
        session.listeners.push(listener)
      }
      if (session.failed) throw session.failed
      if (session.closed) throw new MeshError('Closed', 'ERR_CLOSED')
    } catch (err) {
      this.close(id)
      throw signal?.aborted ? new MeshError('Stopped', 'ERR_ABORTED') : err
    } finally {
      signal?.removeEventListener('abort', onabort)
    }
    return {
      session: id,
      endpoints: session.listeners.map((l) => `127.0.0.1:${l.port}`),
      split: stages.map((s) => s.layers),
      head: stages.findIndex((s) => s.head),
      peers: session.peers,
      close: () => this.close(id)
    }
  }

  prepare (session, peerId, stage, engine) {
    return new Promise((resolve, reject) => {
      const key = session.id + ':' + peerId
      // The stage's blocks, and where to fetch them, when the model came
      // from somewhere it can fetch from too.
      let source = null
      try { source = this.source(session.model) } catch {}
      // A head that sends small tensors by hash too says from what size, so
      // the stage fetches those as well.
      const fill = source && Number.isSafeInteger(stage.start) && Number.isSafeInteger(stage.end) && stage.end > stage.start
        ? { repo: source.repo, revision: source.revision, files: source.files, start: stage.start, end: stage.end, ...(Number.isSafeInteger(engine.hints) ? { least: engine.hints } : {}) }
        : null
      const wait = this.opts.prepareTimeout + (fill && Number.isFinite(stage.bytes) ? Math.ceil(stage.bytes * this.opts.fillMsPerByte) : 0)
      const timer = setTimeout(() => {
        this.waiting.delete(key)
        reject(new MeshError('A device did not get ready in time', 'ERR_TIMEOUT', { peer: peerId }))
      }, wait)
      timer.unref?.()
      // A stage may take a while to load its part, and answers pings all
      // the while; one that lost its power answers nothing, and is given up
      // on in seconds, not when its connection times out.
      const conn = this.peer(peerId)?.connection || null
      const watch = this.probe(conn, () => this.settle(key, new MeshError('A device in the plan went away', 'ERR_PEER_GONE', { peer: peerId })))
      this.waiting.set(key, { peerId, resolve, reject, timer, watch })
      // A split never runs through a relay: a stage this device reaches
      // only through another device's relay is not used.
      if (conn?.relay) return this.settle(key, new MeshError('A device in the plan is not connected directly', 'ERR_NOT_CONNECTED', { peer: peerId }))
      const sent = this.send(peerId, TYPES.STAGE_PREPARE, {
        session: session.id,
        model: { id: session.model, bytes: stage.bytes },
        engine: { build: engine.build, rpc: engine.rpc },
        budget: stage.bytes,
        ...(fill ? { source: fill } : {})
      })
      if (sent === null) this.settle(key, new MeshError('A device in the plan is not connected', 'ERR_NOT_CONNECTED', { peer: peerId }))
    })
  }

  openTunnel (session, peerId, socket) {
    // Closed: llama-server has stopped, or never started.
    if (this.closed || session.closed) return socket.destroy()
    // Never through a relay.
    const best = this.peer(peerId)?.connection || null
    const conn = best?.relay ? null : best
    const tunnel = new Tunnel(this, { id: newId(), peerId, conn, socket, session, head: true })
    this.tunnels.set(tunnel.id, tunnel)
    session.tunnels.add(tunnel.id)
    // A session that failed, or a stage with no connection now: held like
    // the session's other tunnels until llama-server has stopped.
    if (session.failed || !conn) return tunnel.lose(session.failed || gone(peerId))
    if (tunnel.send(TYPES.TUNNEL_OPEN, { tunnel: tunnel.id, session: session.id }) === null) tunnel.lose(gone(peerId))
  }

  close (sessionId) {
    const session = this.heads.get(sessionId)
    if (!session || session.closed) return
    session.closed = true
    this.heads.delete(sessionId)
    for (const id of [...session.tunnels]) this.tunnels.get(id)?.close(true)
    for (const l of session.listeners) l.close()
    for (const peerId of session.peers) this.send(peerId, TYPES.STAGE_RELEASE, { session: sessionId })
    for (const peerId of session.peers) this.settle(sessionId + ':' + peerId, new MeshError('Closed', 'ERR_CLOSED'))
  }

  // Resolve (err null) or reject a STAGE_PREPARE still waiting for its answer.
  settle (key, err) {
    const w = this.waiting.get(key)
    if (!w) return
    clearTimeout(w.timer)
    clearInterval(w.watch)
    this.waiting.delete(key)
    if (err) w.reject(err)
    else w.resolve()
  }

  // A stage of a session this device heads went silent (Mesh._local's watch
  // on its connection): the session fails as if it had gone.
  lose (sessionId, peerId) {
    const session = this.heads.get(sessionId)
    if (session && session.peers.includes(peerId)) this.fail(session, gone(peerId))
  }

  // A session that lost a device is no use to anyone: llama-server stops,
  // then its other stages are released.
  fail (session, err) {
    if (session.failed || session.closed) return
    session.failed = err
    this.emit('session-failed', session.id, err)
    Promise.resolve()
      .then(() => this.stopHead(session.model, session.id))
      .catch((error) => this.emit('warning', error))
      .finally(() => this.close(session.id))
  }

  // A socket whose tunnel ended, still sending what it was given.
  linger (socket) {
    this.lingering.add(socket)
    const timer = setTimeout(() => socket.destroy(), this.opts.lingerTimeout)
    timer.unref?.()
    socket.once('close', () => {
      clearTimeout(timer)
      this.lingering.delete(socket)
    })
  }

  onframe (peer, type, json, raw, conn) {
    if (this.closed) return
    switch (type) {
      case TYPES.STAGE_PREPARE: return this.track(this.onprepare(peer, json, conn))
      case TYPES.STAGE_READY: return this.onready(peer, json)
      case TYPES.STAGE_RELEASE: return this.onrelease(peer, json)
      case TYPES.TUNNEL_OPEN: return this.ontunnel(peer, json, conn)
      case TYPES.TUNNEL_DATA: return this.tunnelFor(peer, json, conn)?.onremote(raw)
      case TYPES.TUNNEL_ACK: {
        if (Number.isInteger(json.bytes) && json.bytes > 0 && json.bytes <= MAX_RAW) this.tunnelFor(peer, json, conn)?.onack(json.bytes)
        return
      }
      case TYPES.TUNNEL_END: return this.tunnelFor(peer, json, conn)?.onend()
      case TYPES.ERROR: return this.onerror(peer, json)
    }
  }

  track (promise) {
    const tracked = promise.catch((err) => this.emit('warning', err)).finally(() => this.preparing.delete(tracked))
    this.preparing.add(tracked)
  }

  tunnelFor (peer, json, conn) {
    if (!isId(json.tunnel)) return null
    const tunnel = this.tunnels.get(json.tunnel)
    return tunnel && tunnel.peerId === peer.id && tunnel.conn === conn ? tunnel : null
  }

  onready (peer, json) {
    if (!isId(json.session) || peer.scope !== 'private') return
    this.settle(json.session + ':' + peer.id, null)
  }

  onerror (peer, json) {
    if (!isId(json.session)) return
    const message = cleanString(json.message, 300) || 'A device refused'
    const reason = typeof json.code === 'string' && /^ERR_[A-Z_]{1,40}$/.test(json.code) ? json.code : 'ERR_FAILED'
    const key = json.session + ':' + peer.id
    if (this.waiting.has(key)) return this.settle(key, new MeshError(message, 'ERR_STAGE_REFUSED', { peer: peer.id, reason }))
    // A stage of a running session ended its part: its RPC server stopped,
    // or it stopped lending.
    const session = this.heads.get(json.session)
    if (session && session.peers.includes(peer.id)) this.fail(session, new MeshError(message, 'ERR_STAGE_ENDED', { peer: peer.id, reason }))
  }

  // Stage side.
  async onprepare (peer, json, conn = null) {
    if (!isId(json.session)) return
    const refuse = (code, message) => this.send(peer.id, TYPES.ERROR, { session: json.session, code, message })
    if (peer.scope !== 'private') return refuse('ERR_NOT_ALLOWED', 'Only private mesh peers can use this device for layers')
    // A split never runs through a relay: a head this device reaches only
    // through another device's relay gets no layers here.
    if (conn?.relay || peer.connection?.relay) return refuse('ERR_NOT_ALLOWED', 'A device reached through a relay cannot use this device for layers')
    // The head names the memory its part takes, and that is what is checked
    // against what this device lends: a part that names none is refused.
    if (!(Number.isFinite(json.budget) && json.budget > 0)) return refuse('ERR_BAD_REQUEST', 'A part needs to say how much memory it takes')
    const budget = json.budget
    if (!this.engine?.startStage || !this.transport || !(await this.canStage(peer, { budget }))) return refuse('ERR_NOT_SERVING', 'This device does not have that much memory to lend now')
    const info = this.engine.info?.()
    if (!info || json.engine?.build !== info.build || json.engine?.rpc !== info.rpc) {
      return refuse('ERR_ENGINE_MISMATCH', 'This device runs a different llama.cpp build')
    }
    const existing = this.stages.get(json.session)
    if (existing) {
      // Asked again: answer once the server is up (a start in progress
      // answers on its own).
      if (existing.head === peer.id && existing.server && !existing.leaving) this.send(peer.id, TYPES.STAGE_READY, { session: json.session })
      return
    }
    // The head let go of it already.
    if (this.released.delete(peer.id + ':' + json.session)) return
    // One session at a time: the engine runs one RPC server, and llama.cpp's
    // RPC server serves one client. A part held for a head that has gone
    // silent (its power went) is let go: that head will never release it.
    // So is one this same head asks again for with a new session while no
    // tunnel of the old one is open: it started again, and its old
    // llama-server, the one client the part had, is gone.
    for (const stage of [...this.stages.values()]) {
      const left = stage.head === peer.id ? stage.server && !stage.leaving && stage.tunnels.size === 0 : this.silent(stage.head)
      if (left) this.stopStage(stage)
    }
    if (this.stages.size > 0) return refuse('ERR_BUSY', 'This device is already lending its memory')
    // Held from here on, so a second head asking while this one starts is
    // turned away.
    const stage = { id: json.session, head: peer.id, server: null, tunnels: new Set(), leaving: null, fill: null }
    this.stages.set(stage.id, stage)
    let server
    try {
      await this.stopping
      if (this.stages.get(stage.id) !== stage) return
      server = await this.engine.startStage({ budget })
      // Its part, fetched from where the model came from before the head
      // loads it, so the head sends hashes and not the tensors. What could
      // not be fetched, the head sends as before.
      if (json.source && typeof this.engine.fillStage === 'function' && this.stages.get(stage.id) === stage && !stage.leaving) {
        stage.fill = new AbortController()
        this.emit('stage-fill', { session: stage.id, peer })
        await this.engine.fillStage({ source: json.source, budget, signal: stage.fill.signal })
        stage.fill = null
      }
    } catch (err) {
      if (this.stages.get(stage.id) === stage) this.stages.delete(stage.id)
      return refuse('ERR_STAGE_FAILED', cleanString(typeof err?.message === 'string' ? hidePaths(err.message.slice(0, 2000)) : '', 300) || 'Could not start')
    }
    // Released, or the head went away, while the server started.
    if (this.stages.get(stage.id) !== stage) {
      this.stopServer(server)
      return
    }
    // Lending ended while it started: the head was told already.
    if (stage.leaving) {
      stage.server = server
      this.stopStage(stage)
      return
    }
    stage.server = server
    this.emit('stage-start', { session: stage.id, peer })
    if (this.send(peer.id, TYPES.STAGE_READY, { session: stage.id }) === null) this.stopStage(stage)
  }

  ontunnel (peer, json, conn) {
    if (peer.scope !== 'private' || !isId(json.tunnel) || !isId(json.session)) return
    const stage = this.stages.get(json.session)
    if (!stage || stage.head !== peer.id || !stage.server || stage.leaving || this.tunnels.has(json.tunnel) || conn.closed) return
    // Never through a relay: the head is told it is closed.
    if (conn.relay) {
      this.send(peer.id, TYPES.TUNNEL_END, { tunnel: json.tunnel }, null, conn)
      return
    }
    // A head that opens more than llama.cpp ever does is told this one is
    // closed, and nothing is opened for it.
    if (stage.tunnels.size + this.lingering.size >= this.opts.maxTunnels) {
      this.send(peer.id, TYPES.TUNNEL_END, { tunnel: json.tunnel }, null, conn)
      return
    }
    // Registered before the local connect finishes: the head's first bytes
    // follow TUNNEL_OPEN straight away and wait in the tunnel until then.
    const tunnel = new Tunnel(this, { id: json.tunnel, peerId: peer.id, conn, session: stage })
    this.tunnels.set(tunnel.id, tunnel)
    stage.tunnels.add(tunnel.id)
    Promise.resolve().then(() => this.transport.connect(stage.server.port)).then(
      (socket) => tunnel.attach(socket),
      () => tunnel.close(true)
    )
  }

  onrelease (peer, json) {
    if (!isId(json.session) || peer.scope !== 'private') return
    const stage = this.stages.get(json.session)
    if (stage && stage.head === peer.id) return this.stopStage(stage)
    if (stage) return
    // Kept for a request still on its way; a head releases every stage of a
    // session it ends, so most of these never see one.
    this.released.add(peer.id + ':' + json.session)
    if (this.released.size > MAX_RELEASED) this.released.delete(this.released.values().next().value)
  }

  // tellHead: this side ends it, so the head hears each tunnel close.
  stopStage (stage, tellHead = false) {
    if (this.stages.get(stage.id) !== stage) return
    this.stages.delete(stage.id)
    stage.fill?.abort()
    clearTimeout(stage.leaving)
    stage.leaving = null
    for (const id of [...stage.tunnels]) this.tunnels.get(id)?.close(tellHead)
    if (stage.server) this.stopServer(stage.server)
    this.emit('stage-stop', { session: stage.id })
  }

  stopServer (server) {
    const stopped = Promise.resolve().then(() => server?.stop?.()).catch(noop)
    this.stopping = Promise.all([this.stopping, stopped]).then(noop)
  }

  // Every stage this device lends ends, as when lending is turned off. The
  // head hears it first and gets leaveTimeout to stop llama-server and
  // release the stage; one still starting stops now.
  stopStages () {
    for (const stage of [...this.stages.values()]) {
      if (stage.leaving) continue
      this.send(stage.head, TYPES.ERROR, { session: stage.id, code: 'ERR_NOT_SERVING', message: 'This device stopped lending its memory' })
      if (!stage.server) {
        this.stopStage(stage)
        continue
      }
      stage.leaving = setTimeout(() => this.stopStage(stage, true), this.opts.leaveTimeout)
      stage.leaving.unref?.()
    }
  }

  // The engine's RPC server for a stage died. Its tunnels closed with it;
  // the head hears now, not at its next request.
  onstageevent (event) {
    if (this.closed || event?.state !== 'crashed') return
    for (const stage of [...this.stages.values()]) {
      if (stage.server?.port !== event.port) continue
      this.send(stage.head, TYPES.ERROR, { session: stage.id, code: 'ERR_STAGE_CRASHED', message: 'llama.cpp stopped on the device lending its memory' })
      this.stopStage(stage, true)
    }
  }

  // A mesh connection closed: the tunnels on it end with it. One of a session
  // this device heads cannot move to another connection, so the session goes.
  // A part lent to the device at the other end with no tunnel left is let
  // go: its head started again, or its session went with the connection.
  // Held, it kept the memory from that head's next plan, which then ran
  // without it. A head that still wants a part asks again.
  onconnectionclose (peer, conn) {
    for (const tunnel of [...this.tunnels.values()]) if (tunnel.conn === conn) tunnel.lose(gone(peer.id))
    for (const stage of [...this.stages.values()]) {
      if (stage.head === peer.id && !stage.leaving && stage.tunnels.size === 0) this.stopStage(stage)
    }
  }

  onpeergone (peer) {
    for (const stage of [...this.stages.values()]) if (stage.head === peer.id) this.stopStage(stage)
    for (const [key, w] of [...this.waiting]) {
      if (w.peerId === peer.id) this.settle(key, new MeshError('A device in the plan went away', 'ERR_PEER_GONE', { peer: peer.id }))
    }
    for (const session of this.heads.values()) {
      if (session.peers.includes(peer.id)) this.fail(session, gone(peer.id))
    }
    for (const tunnel of [...this.tunnels.values()]) if (tunnel.peerId === peer.id) tunnel.lose(gone(peer.id))
  }

  // Ends everything. Resolves once every stage server this device started
  // has stopped, one still starting included.
  destroy () {
    if (!this.closed) {
      this.closed = true
      for (const id of [...this.heads.keys()]) this.close(id)
      for (const stage of [...this.stages.values()]) this.stopStage(stage)
      for (const tunnel of [...this.tunnels.values()]) tunnel.close(true)
      for (const socket of [...this.lingering]) socket.destroy()
      this.released.clear()
      this.engine?.off?.('stage', this.onstage)
    }
    // A request that was starting a server stops it before it settles.
    return Promise.allSettled([...this.preparing]).then(() => this.stopping)
  }
}
