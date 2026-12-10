// The peer manager keeps the Resource Graph: who is connected, how to reach
// them, and whether they are still there.
//
// Every connection gets one peer-llm/1 protomux channel. Its open message
// carries, in a private mesh, one membership token per mesh, bound to this
// connection's handshake hash. Only once the other side's tokens prove a
// mesh in common does a side send its HELLO frame: its node key with a
// signature over the same handshake. So a connection that shares no mesh is
// closed before it learns who this device is, and one that cannot prove a
// node key is closed too. On the public mesh the open message has no
// tokens. After the hellos both sides advertise their capabilities and ping
// each other to measure round trips and delivery. A peer that stays silent
// is pruned.
// When a device joins or leaves a mesh it proves its new list on the
// connections it already has (MEMBERS), since Hyperswarm keeps one
// connection per device whatever topics they share.
//
// One device can be connected more than once, over the internet and on the
// LAN. Its connections share one Peer; each connection keeps its own order,
// so anything that streams (a reply, a tunnel) stays on the connection it
// started on and ends when that connection does ('connection-close').

import { EventEmitter } from 'events'
import b4a from 'b4a'
import c from 'compact-encoding'
import Protomux from 'protomux'
import { PROTOCOL, VERSION, TYPES, encodeFrame, decodeFrame, isKey, cleanString } from './protocol.js'
import { signHello, verifyHello, membershipToken, safeEqual, randomBytes } from './secret.js'
import { validateAdvert } from './capabilities.js'

export const DEFAULTS = Object.freeze({
  pingInterval: 5000,
  // Silence (no frame at all) before a connection is closed.
  timeout: 20_000,
  // How long a connection may take to open and say hello.
  helloTimeout: 10_000,
  // A connection this device dialled over the local network that hears
  // nothing at all back in this long was dropped on the other side before it
  // opened there (Connection.watchAnswer). 0 leaves it to the hello timeout.
  answerTimeout: 1000,
  maxPeers: 64,
  // Connections one device may hold at once: the internet and the LAN, with
  // room for a reconnect that overlaps the old connection.
  maxConnectionsPerPeer: 4,
  maxTokens: 16,
  // Frames a connection may send per second, and in a burst. Between private
  // peers, tunnel traffic and streamed tokens are not counted: a pipeline
  // moves thousands of small RPC messages a second, each with its ack.
  frameRate: 400,
  frameBurst: 800,
  maxErrors: 16,
  // Close the socket along with the peer-llm channel. A swarm the app shares
  // carries other protocols on the same sockets, so attach() can say no.
  closeSockets: true
})

const RTT_ALPHA = 0.2
// Round trips kept for the path latency: the smallest of the last few, no
// older than this. A ping that waits behind a bulk transfer on the same
// connection (a stage's layers going out) measures the queue, not the path.
const RTT_SAMPLES = 12
const RTT_WINDOW = 60_000
const DELIVERY_ALPHA = 0.1
const HELLO_MAX = 8 * 1024
// At most one advert a second per peer; a newer one waits for its turn.
const ADVERT_GAP = 1000
const UNCOUNTED = new Set([TYPES.TUNNEL_DATA, TYPES.TUNNEL_ACK, TYPES.CHUNK])
// { tokens, at, ask }: the meshes the sender is in now, proven as in the
// hello. Type 18 until protocol.js names it.
export const MEMBERS = TYPES.MEMBERS ?? 18
// { node, sig, app, at }: who the sender is, once the other side's tokens
// proved a mesh in common.
export const HELLO = TYPES.HELLO ?? 1
const TOKEN = /^[0-9a-f]{64}$/
// How long a device that left the last mesh it shared with a peer gives its
// MEMBERS to reach that peer before it closes the connection, so the peer
// knows it left rather than went offline.
const LEAVE_GRACE = 250

function noMeshInCommon () {
  return Object.assign(new Error('No mesh in common'), { code: 'ERR_NO_MESH_IN_COMMON' })
}

function noop () {}

class Bucket {
  constructor (rate, burst) {
    this.rate = rate
    this.burst = burst
    this.tokens = burst
    this.last = Date.now()
  }

  take () {
    const now = Date.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens--
    return true
  }
}

function stamp (at) {
  return Number.isSafeInteger(at) && at >= 0 ? at : 0
}

// IPv4 addresses on this device and its local network, as hyperdht counts
// them for its LAN shortcut: loopback, private, link-local and shared
// (100.64/10) ranges.
function isLocalHost (host) {
  const m = typeof host === 'string' && /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128)
}

function parseHello (raw) {
  if (!raw || raw.byteLength > HELLO_MAX) return null
  try {
    return JSON.parse(b4a.toString(raw))
  } catch {
    return null
  }
}

export class Connection {
  constructor (manager, socket, info = {}) {
    this.manager = manager
    this.socket = socket
    this.lan = !!info.lan
    this.ownsSocket = typeof info.closeSocket === 'boolean' ? info.closeSocket : !!manager.opts.closeSockets
    this.peer = null
    this.channel = null
    this.message = null
    this.closed = false
    this.opened = false
    // What the other side's open message proved ({ meshes }), and whether
    // its HELLO came.
    this.checked = null
    this.hello = false
    // A moving average for display, and recent samples for planning.
    this.rtt = null
    this.samples = [] // [{ rtt, at }], oldest first
    this.delivery = 1
    this.lastSeen = Date.now()
    this.pings = new Map()
    this.seq = 0
    this.errors = 0
    this.bucket = new Bucket(manager.opts.frameRate, manager.opts.frameBurst)
    this.drainWaiters = []
    this.onsocketclose = () => this.destroy()
    // Counted from the start: a socket whose handshake hangs goes too.
    this.helloTimer = setTimeout(() => this.destroy(new Error('No hello')), manager.opts.helloTimeout)
    this.helloTimer.unref?.()
    this.answerTimer = null
    // The relay it runs through, { key, host, port }, when another device
    // relays it (lib/relay.js).
    this.relayed = manager.relayAt(socket)
  }

  // The key of the relay it runs through, or null when it is direct. One
  // that hyperdht moves onto a direct path is direct from then on.
  get relay () {
    const r = this.relayed
    if (!r) return null
    const raw = this.socket.rawStream
    if (raw && (raw.remoteHost !== r.host || raw.remotePort !== r.port)) {
      this.relayed = null
      return null
    }
    return r.key
  }

  async start () {
    const opened = await this.socket.opened
    if (this.closed) return
    if (opened === false || this.socket.destroying || this.socket.destroyed || this.manager.closed) return this.destroy()
    this.watchAnswer()
    const mux = Protomux.from(this.socket)
    const channel = mux.createChannel({
      protocol: PROTOCOL,
      unique: true,
      handshake: c.raw,
      messages: [{ encoding: c.raw, onmessage: (frame) => this.onframe(frame) }],
      onopen: (hello) => this.onhello(hello),
      onclose: () => this.destroy(),
      ondrain: () => this.ondrain()
    })
    if (!channel) return this.destroy(new Error('Already connected on this socket'))
    this.channel = channel
    this.message = channel.messages[0]
    channel.open(b4a.from(JSON.stringify(this.manager.hello(this.socket))))
  }

  // hyperdht can hand over a connection this device dialled that the other
  // side has already let go of. On a local network it races its LAN shortcut
  // against holepunching, and the other side drops the stream when it cannot
  // tell its NAT type for the holepunch, even when the shortcut got through.
  // The handshake went over the DHT, so the socket opens here all the same,
  // and nothing ever comes back on it. Closed long before the hello timeout,
  // so the swarm can dial again. Not a relayed connection: it goes to the
  // relay's address, on the local network or not, and the other side's
  // first packets come only once both ends reached the relay.
  watchAnswer () {
    const ms = this.manager.opts.answerTimeout
    const raw = this.socket.rawStream
    if (!(ms > 0) || !this.ownsSocket || !this.socket.isInitiator || this.relayed) return
    // UDX counts every packet from the other side, acks included. Off the
    // local network a second without one says nothing.
    if (typeof raw?.packetsReceived !== 'number' || !isLocalHost(raw.remoteHost)) return
    this.answerTimer = setTimeout(() => {
      this.answerTimer = null
      if (this.closed || raw.packetsReceived > 0) return
      this.manager.emitSafe('unanswered', this)
      this.destroy(new Error('No answer'))
    }, ms)
    this.answerTimer.unref?.()
  }

  // The other side's open message. Runs inside protomux, which tears the
  // whole stream down on an exception (and rethrows programmer errors), so
  // nothing here may throw. This side says who it is only once the other
  // side's tokens prove a mesh in common.
  onhello (raw) {
    if (this.closed) return
    let checked = null
    try {
      checked = this.manager.check(parseHello(raw), this.socket)
      if (checked) this.send(HELLO, this.manager.identity(this.socket))
    } catch (err) {
      this.manager.emitSafe('warning', err)
      checked = null
    }
    // Closed once protomux has finished opening the channel, not from inside
    // its open callback.
    if (!checked) return this.destroySoon(new Error('Hello not accepted'))
    this.checked = checked
  }

  // The other side's HELLO, the one frame taken before the connection opens.
  onidentity (frame) {
    if (this.hello || !this.checked) return
    this.hello = true
    let proof = null
    try {
      const { type, json } = frame.byteLength <= HELLO_MAX ? decodeFrame(frame) : {}
      if (type === HELLO) proof = this.manager.verify(json, this.socket, this.checked)
    } catch (err) {
      this.manager.emitSafe('warning', err)
    }
    if (!proof) return this.destroy(new Error('Hello not accepted'))
    if (proof.peer.connections.size >= this.manager.opts.maxConnectionsPerPeer) return this.destroy(new Error('Too many connections from one device'))
    clearTimeout(this.helloTimer)
    this.helloTimer = null
    this.opened = true
    this.manager.addConnection(this, proof)
  }

  onframe (frame) {
    if (this.closed) return
    if (!this.opened) return this.onidentity(frame)
    this.lastSeen = Date.now()
    let decoded
    try {
      decoded = decodeFrame(frame)
    } catch (err) {
      return this.fault(err)
    }
    const { type, json, raw } = decoded
    const counted = this.manager.scope !== 'private' || !UNCOUNTED.has(type)
    if (counted && !this.bucket.take()) return this.fault(new Error('Too many frames'))
    if (type === TYPES.PING) {
      if (Number.isSafeInteger(json.seq)) this.send(TYPES.PONG, { seq: json.seq })
      return
    }
    if (type === TYPES.PONG) return this.onpong(json)
    if (type === TYPES.ADVERT) return this.manager.onadvert(this.peer, json)
    if (type === MEMBERS) return this.manager.onmembers(this, json)
    this.manager.emitSafe('frame', this.peer, type, json, raw, this)
  }

  onpong (json) {
    const sent = this.pings.get(json.seq)
    if (sent === undefined) return
    this.pings.delete(json.seq)
    const now = Date.now()
    const rtt = now - sent
    this.rtt = this.rtt === null ? rtt : this.rtt + RTT_ALPHA * (rtt - this.rtt)
    this.samples.push({ rtt, at: now })
    if (this.samples.length > RTT_SAMPLES) this.samples.shift()
    this.delivery += DELIVERY_ALPHA * (1 - this.delivery)
    this.manager.emitSafe('measure', this.peer, this)
  }

  // The path's round trip: the smallest recent sample. With none recent
  // (pongs stuck behind a long transfer) the average stands in.
  get minRtt () {
    const now = Date.now()
    let min = null
    for (const s of this.samples) {
      if (now - s.at <= RTT_WINDOW && (min === null || s.rtt < min)) min = s.rtt
    }
    return min ?? this.rtt
  }

  fault (err) {
    this.manager.emitSafe('protocol-error', this.peer, err)
    if (++this.errors > this.manager.opts.maxErrors) this.destroy(err)
  }

  ping (now = Date.now()) {
    if (!this.opened || this.closed) return
    if (now - this.lastSeen > this.manager.opts.timeout) return this.destroy(new Error('Peer went quiet'))
    // A ping that never came back counts against delivery.
    for (const [seq, sent] of this.pings) {
      if (now - sent > this.manager.opts.pingInterval * 2) {
        this.pings.delete(seq)
        this.delivery += DELIVERY_ALPHA * (0 - this.delivery)
      }
    }
    const seq = ++this.seq
    this.pings.set(seq, now)
    this.send(TYPES.PING, { seq })
  }

  // false when the stream wants a pause or the connection is closed. Throws
  // only for a frame too large to encode.
  send (type, json, raw = null) {
    if (this.closed || !this.message) return false
    return this.message.send(encodeFrame(type, json, raw))
  }

  get drained () {
    return !this.channel || this.channel.drained
  }

  waitDrain () {
    if (this.closed || this.drained) return Promise.resolve()
    return new Promise((resolve) => this.drainWaiters.push(resolve))
  }

  ondrain () {
    const waiters = this.drainWaiters
    this.drainWaiters = []
    for (const resolve of waiters) resolve()
  }

  destroySoon (err) {
    Promise.resolve().then(() => this.destroy(err))
  }

  destroy (err) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.helloTimer)
    this.helloTimer = null
    clearTimeout(this.answerTimer)
    this.answerTimer = null
    this.pings.clear()
    this.ondrain()
    this.socket.off?.('close', this.onsocketclose)
    try {
      if (this.channel && !this.channel.closed) this.channel.close()
    } catch (err) {
      this.manager.emitSafe('warning', err)
    }
    // The socket is shared with whatever else runs on the swarm (replication,
    // other protocols); only close it when nothing else uses it.
    if (this.ownsSocket) this.socket.destroy()
    this.manager.removeConnection(this, err)
  }
}

export class Peer {
  constructor (id, scope) {
    this.id = id
    this.scope = scope
    this.meshes = new Set()
    // When the proof the meshes come from was made, on the peer's clock.
    this.meshesAt = -1
    this.connections = new Set()
    this.advert = null
    this.advertAt = 0
    this.nextAdvert = null
    this.advertTimer = null
    this.app = ''
    this.connectedAt = Date.now()
  }

  // Direct before relayed, then LAN first, then the lowest round trip.
  get connection () {
    let best = null
    for (const conn of this.connections) {
      if (conn.closed || !conn.opened) continue
      if (!best) { best = conn; continue }
      const relayed = !!conn.relay
      if (relayed !== !!best.relay) { if (!relayed) best = conn; continue }
      if (conn.lan !== best.lan) { if (conn.lan) best = conn; continue }
      if ((conn.rtt ?? Infinity) < (best.rtt ?? Infinity)) best = conn
    }
    return best
  }

  // The moving average, which a transfer on the connection pushes up: for
  // display. Planning uses minRtt.
  get rtt () {
    return this.connection?.rtt ?? null
  }

  get minRtt () {
    return this.connection?.minRtt ?? null
  }

  get reliability () {
    return this.connection?.delivery ?? 0
  }

  get lan () {
    return !!this.connection?.lan
  }

  toJSON () {
    return {
      id: this.id,
      scope: this.scope,
      name: this.advert?.name || '',
      lan: this.lan,
      rtt: this.rtt,
      reliability: this.reliability,
      advert: this.advert
    }
  }
}

export class PeerManager extends EventEmitter {
  // scope: 'private' | 'public'
  // keyPair: this node's key for the scope
  // meshes(): [{ id, tokenKey }] the private meshes this node is in
  // advert(): this node's advert, sent on hello and by broadcastAdvert()
  // advertFor(peer, advert): the advert as one peer gets it, such as with a
  //   field only that peer may see (mesh memory), or null to send it as is
  // relayOf(socket): the relay a socket runs through, { key, host, port },
  //   or null when it is direct
  //
  // Events: peer-add, peer-update, peer-remove (peer, err), connection-close
  // (peer, conn, err), frame (peer, type, json, raw, conn), measure (peer,
  // conn), unanswered (conn) as a dialled connection nothing came back on
  // closes, protocol-error, refused, warning.
  constructor ({ scope, keyPair, meshes = () => [], meshName = () => '', app = '', advert = () => null, advertFor = null, relayOf = null, ...opts }) {
    super()
    this.scope = scope
    this.keyPair = keyPair
    this.id = b4a.toString(keyPair.publicKey, 'hex')
    this.meshes = meshes
    // id -> the name chosen for that mesh on this device, or ''.
    this.meshName = meshName
    this.app = cleanString(app, 64)
    this.getAdvert = advert
    this.advertFor = typeof advertFor === 'function' ? advertFor : null
    this.relayOf = typeof relayOf === 'function' ? relayOf : null
    this.opts = { ...DEFAULTS, ...opts }
    this.peers = new Map()
    this.connections = new Set()
    this.closed = false
    // Moves on with every change to this device's meshes, so a peer can tell
    // a newer list from one that crossed it on another connection.
    this.meshesAt = Date.now()
    this.timer = setInterval(() => this.tick(), this.opts.pingInterval)
    this.timer.unref?.()
  }

  // Listeners run inside socket and protomux callbacks: one that throws must
  // not take the connection, or the process, down with it.
  emitSafe (event, ...args) {
    try {
      this.emit(event, ...args)
    } catch (err) {
      if (event === 'warning') return
      try { this.emit('warning', err) } catch {}
    }
  }

  relayAt (socket) {
    if (!this.relayOf) return null
    try {
      return this.relayOf(socket) || null
    } catch {
      return null
    }
  }

  // info: { lan, closeSocket } for this socket. Returns the connection, or
  // null when it was turned away.
  attach (socket, info = {}) {
    const owns = typeof info.closeSocket === 'boolean' ? info.closeSocket : !!this.opts.closeSockets
    // Hyperswarm leaves errors to whoever takes the socket; one without a
    // listener would end the process.
    socket.on('error', noop)
    if (this.closed || socket.destroyed) {
      if (owns) socket.destroy()
      return null
    }
    if (this.connections.size >= this.opts.maxPeers * 2) {
      // Opening a connection takes no code, and one that never says hello
      // holds its place until the hello timeout. So when every place is
      // taken, the one that has waited longest without proving anything
      // makes room: whoever only dials cannot keep a device of the mesh
      // out. Devices that proved who they are stay; full of those, the new
      // one is turned away.
      let waiting = null
      for (const conn of this.connections) {
        if (!conn.opened && !conn.closed) { waiting = conn; break }
      }
      if (!waiting) {
        this.emitSafe('refused', 'too-many-connections')
        if (owns) socket.destroy()
        return null
      }
      waiting.destroy(new Error('Made room for a new connection'))
    }
    const conn = new Connection(this, socket, { ...info, closeSocket: owns })
    this.connections.add(conn)
    socket.once('close', conn.onsocketclose)
    conn.start().catch((err) => conn.destroy(err))
    return conn
  }

  // One token per mesh this device is in, bound to this connection.
  tokens (socket) {
    const tokens = []
    if (this.scope !== 'private') return tokens
    const hh = socket.handshakeHash
    for (const mesh of this.meshes().slice(0, this.opts.maxTokens)) {
      tokens.push(b4a.toString(membershipToken(mesh.tokenKey, hh, socket.publicKey), 'hex'))
    }
    // Pad to a multiple of four so the count says little about how many
    // meshes this device is in.
    while (tokens.length % 4 !== 0) tokens.push(b4a.toString(randomBytes(32), 'hex'))
    return tokens
  }

  // The meshes of this device that the other end's tokens prove it is in.
  proven (tokens, socket) {
    const shared = new Set()
    const received = tokens.filter((t) => typeof t === 'string' && TOKEN.test(t)).map((t) => b4a.from(t, 'hex'))
    if (received.length === 0) return shared
    for (const mesh of this.meshes()) {
      const expected = membershipToken(mesh.tokenKey, socket.handshakeHash, socket.remotePublicKey)
      if (received.some((t) => safeEqual(t, expected))) shared.add(mesh.id)
    }
    return shared
  }

  // The channel's open message: the tokens only. Nothing in it says who
  // this device is.
  hello (socket) {
    return { v: VERSION, tokens: this.tokens(socket) }
  }

  // { meshes } when the other side's open message proves, in a private
  // scope, at least one mesh in common (meshes null in a public one). null
  // otherwise.
  check (hello, socket) {
    if (this.closed || !hello || typeof hello !== 'object' || hello.v !== VERSION) return null
    if (this.scope !== 'private') return { meshes: null }
    if (!Array.isArray(hello.tokens) || hello.tokens.length > this.opts.maxTokens) return null
    const meshes = this.proven(hello.tokens, socket)
    return meshes.size > 0 ? { meshes } : null
  }

  // The HELLO frame: the node key, signed into this connection's handshake.
  identity (socket) {
    const hello = {
      node: this.id,
      sig: b4a.toString(signHello(this.keyPair, socket.handshakeHash, socket.publicKey), 'hex'),
      app: this.app
    }
    if (this.scope === 'private') hello.at = this.meshesAt
    return hello
  }

  // { peer, meshes, at, app } when a HELLO proves a node key, on a
  // connection whose open message `checked` passed. null otherwise.
  verify (hello, socket, { meshes = null } = {}) {
    if (this.closed || !hello || typeof hello !== 'object') return null
    if (!isKey(hello.node) || typeof hello.sig !== 'string' || !/^[0-9a-f]{128}$/.test(hello.sig)) return null
    if (hello.node === this.id) return null
    const nodeKey = b4a.from(hello.node, 'hex')
    if (!verifyHello(nodeKey, b4a.from(hello.sig, 'hex'), socket.handshakeHash, socket.remotePublicKey)) return null
    if (this.scope === 'private' && !(meshes?.size > 0)) return null

    let peer = this.peers.get(hello.node)
    if (!peer) {
      if (this.peers.size >= this.opts.maxPeers) return null
      peer = new Peer(hello.node, this.scope)
    }
    return { peer, meshes, at: stamp(hello.at), app: cleanString(hello.app, 64) }
  }

  addConnection (conn, { peer, meshes, at, app }) {
    conn.peer = peer
    const isNew = this.peers.get(peer.id) !== peer
    peer.connections.add(conn)
    peer.app = app
    this.peers.set(peer.id, peer)
    if (meshes) this.setMeshes(peer, meshes, at)
    this.sendAdvert(conn, peer)
    // The names of the meshes it proved it is in, for a device that joined
    // with a code and has none.
    if (this.scope === 'private' && this.namesFor(peer)) this.sendMembers(conn, false)
    conn.ping()
    this.emitSafe(isNew ? 'peer-add' : 'peer-update', peer)
  }

  // What a peer proved it is in, from a hello or a MEMBERS frame. Proofs on
  // two connections can cross; the one made last counts.
  // Returns whether the list changed.
  setMeshes (peer, meshes, at) {
    if (at < peer.meshesAt) return false
    const changed = peer.meshes.size !== meshes.size || [...meshes].some((id) => !peer.meshes.has(id))
    peer.meshesAt = at
    peer.meshes = meshes
    if (meshes.size === 0) this.dropPeer(peer, noMeshInCommon())
    return changed
  }

  dropPeer (peer, err) {
    for (const conn of [...peer.connections]) conn.destroy(err)
  }

  onmembers (conn, json) {
    const peer = conn.peer
    if (this.scope !== 'private' || !peer || !Array.isArray(json.tokens) || json.tokens.length > this.opts.maxTokens) return
    const changed = this.setMeshes(peer, this.proven(json.tokens, conn.socket), stamp(json.at))
    // A peer already connected that joined or left one of them. What it may
    // see of this device's advert can follow the meshes it is in.
    if (changed && peer.meshes.size > 0 && this.peers.get(peer.id) === peer) {
      this.emitSafe('peer-update', peer)
      this.sendAdvert(conn, peer)
    }
    // Names for the meshes it proved it is in, and only those. Older devices
    // send none, and ignore these.
    if (json.names && typeof json.names === 'object' && !Array.isArray(json.names) && this.peers.get(peer.id) === peer) {
      for (const [id, name] of Object.entries(json.names).slice(0, this.opts.maxTokens)) {
        if (peer.meshes.has(id) && typeof name === 'string' && name.length <= 256) this.emitSafe('mesh-name', peer, id, name)
      }
    }
    if (json.ask === true && !conn.closed) this.sendMembers(conn, false)
  }

  sendMembers (conn, ask) {
    try {
      const names = this.namesFor(conn.peer)
      conn.send(MEMBERS, { tokens: this.tokens(conn.socket), at: this.meshesAt, ask, ...(names && { names }) })
    } catch (err) {
      this.emitSafe('warning', err)
    }
  }

  // The names chosen here for the meshes this peer proved it is in: { id:
  // name }, or null for none.
  namesFor (peer) {
    if (this.scope !== 'private' || !peer) return null
    const mine = new Set(this.meshes().map((m) => m.id))
    const out = {}
    for (const id of peer.meshes) {
      if (!mine.has(id)) continue
      let name = ''
      try { name = this.meshName(id) } catch {}
      if (typeof name === 'string' && name) out[id] = name
    }
    return Object.keys(out).length > 0 ? out : null
  }

  // This device joined or left a mesh. Peers keep only the meshes it is
  // still in, and a peer with none in common goes. The others hear the new
  // list and answer with theirs: a mesh both joined while they were already
  // connected counts from then on.
  // A peer with none in common hears the list first, so it knows this device
  // left rather than went offline, and goes once that had a moment to get
  // there. Resolves once those are gone.
  announceMeshes () {
    if (this.closed || this.scope !== 'private') return Promise.resolve()
    this.meshesAt = Math.max(Date.now(), this.meshesAt + 1)
    const mine = new Set(this.meshes().map((m) => m.id))
    const leaving = []
    for (const peer of [...this.peers.values()]) {
      for (const id of [...peer.meshes]) if (!mine.has(id)) peer.meshes.delete(id)
      for (const conn of peer.connections) this.sendMembers(conn, peer.meshes.size > 0)
      if (peer.meshes.size === 0) leaving.push(peer)
    }
    if (leaving.length === 0) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        for (const peer of leaving) this.dropPeer(peer, Object.assign(new Error('Left the mesh'), { code: 'ERR_LEFT_MESH' }))
        resolve()
      }, LEAVE_GRACE)
      timer.unref?.()
    })
  }

  removeConnection (conn, err) {
    this.connections.delete(conn)
    const peer = conn.peer
    if (!peer || !peer.connections.delete(conn)) return
    this.emitSafe('connection-close', peer, conn, err || null)
    if (peer.connections.size > 0) {
      this.emitSafe('peer-update', peer)
      return
    }
    if (this.peers.get(peer.id) === peer) {
      this.peers.delete(peer.id)
      clearTimeout(peer.advertTimer)
      peer.advertTimer = null
      peer.nextAdvert = null
      this.emitSafe('peer-remove', peer, err || null)
    }
  }

  onadvert (peer, json) {
    const now = Date.now()
    // Rate limited, but the newest advert is kept for later rather than
    // dropped: it is what the peer can do now.
    const wait = peer.advertAt + ADVERT_GAP - now
    if (wait > 0) {
      peer.nextAdvert = json
      if (!peer.advertTimer) {
        peer.advertTimer = setTimeout(() => {
          peer.advertTimer = null
          const next = peer.nextAdvert
          peer.nextAdvert = null
          if (next && !this.closed && this.peers.get(peer.id) === peer) this.onadvert(peer, next)
        }, wait)
        peer.advertTimer.unref?.()
      }
      return
    }
    peer.advertAt = now
    const advert = validateAdvert(json, { scope: this.scope })
    if (!advert) return
    advert.receivedAt = now
    peer.advert = advert
    this.emitSafe('peer-update', peer)
  }

  // This device's advert as `peer` gets it.
  advertOf (peer, advert) {
    const scoped = this.linksFor(peer, advert)
    if (!this.advertFor) return scoped
    try {
      return this.advertFor(peer, scoped) || scoped
    } catch (err) {
      this.emitSafe('warning', err)
      return scoped
    }
  }

  sendAdvert (conn, peer) {
    try {
      const advert = this.getAdvert()
      if (advert) conn.send(TYPES.ADVERT, this.advertOf(peer, advert))
    } catch (err) {
      this.emitSafe('warning', err)
    }
  }

  // Called from a timer: an advert that cannot be made or does not fit a
  // frame is a warning, never an error thrown where nothing catches it.
  broadcastAdvert () {
    if (this.closed) return
    try {
      const advert = this.getAdvert()
      if (!advert) return
      for (const peer of this.peers.values()) peer.connection?.send(TYPES.ADVERT, this.advertOf(peer, advert))
    } catch (err) {
      this.emitSafe('warning', err)
    }
  }

  // Round trips (links) only to the devices a peer shares a mesh with, and
  // to itself, so one mesh learns nothing of another mesh's devices through
  // a device in both.
  linksFor (peer, advert) {
    if (this.scope !== 'private' || !advert?.links || typeof advert.links !== 'object') return advert
    const links = {}
    for (const other of this.peers.values()) {
      const key = other.id.slice(0, 16)
      if (!Object.hasOwn(advert.links, key)) continue
      if (other === peer || [...other.meshes].some((id) => peer.meshes.has(id))) links[key] = advert.links[key]
    }
    return { ...advert, links }
  }

  send (peerId, type, json, raw = null) {
    const conn = this.peers.get(peerId)?.connection
    if (!conn) return null
    return conn.send(type, json, raw)
  }

  tick () {
    const now = Date.now()
    for (const conn of [...this.connections]) conn.ping(now)
  }

  // Round trips this node measured, by peer id prefix, for its advert: the
  // path's, which others plan pipelines with. Not to a device reached only
  // through a relay: a split never runs through one.
  links () {
    const out = {}
    let n = 0
    for (const peer of this.peers.values()) {
      if (n >= 64) break
      if (peer.connection?.relay) continue
      const rtt = peer.minRtt
      if (rtt !== null) { out[peer.id.slice(0, 16)] = Math.round(rtt * 10) / 10; n++ }
    }
    return out
  }

  close () {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    for (const peer of this.peers.values()) clearTimeout(peer.advertTimer)
    for (const conn of [...this.connections]) conn.destroy()
  }
}
