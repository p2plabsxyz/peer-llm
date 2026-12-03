// Relays between the person's own devices, for two that cannot reach each
// other directly: both behind NATs that change their ports for every
// destination, as many mobile networks, offices and hotels do, where hole
// punching fails.
//
// Direct first, always. Hyperswarm dials a device directly. Only when the
// hole punch fails (HOLEPUNCH_ABORTED, CANNOT_HOLEPUNCH and the like) does
// it dial again with a relay. hyperdht goes on with the hole punch while
// the relayed connection runs, and moves the connection onto the direct
// path if the punch gets through.
//
// The relay is another device of the same private mesh: a desktop or laptop
// that reaches both devices directly. Never a stranger's device, never one
// of the public mesh, never a server. It runs blind-relay on its private
// swarm's DHT node, under a key of its own: it pairs the two devices' UDX
// streams in the native layer and passes their packets along. The
// connection stays end to end encrypted between the two devices (Noise), so
// the relay passes along bytes it cannot read. Its key signs the device's
// swarm key (signRelay), so a device of the mesh cannot pass another key off
// as its relay: another device's swarm key, or a stranger's.

import HyperDHT from 'hyperdht'
import relay from 'blind-relay'
import b4a from 'b4a'
import { signRelay } from './secret.js'

export const RELAY_LIMITS = Object.freeze({
  // Relay sockets this device takes at once, from all devices together and
  // from one. hyperdht opens one for each relayed connection.
  sessions: 32,
  perDevice: 8,
  // Connections relayed at once: each is a pair of streams.
  links: 32,
  // Pairings one relay socket may have waiting; hyperdht asks for one.
  pending: 4,
  // Bytes one device may send through one relayed connection in a minute.
  // Chats and pictures fit many times over.
  bytesPerMinute: 64 * 1024 * 1024,
  // How often the limits, and whether each device is still one of the
  // person's own, are checked.
  sweep: 5000
})

const MINUTE = 60_000

function noop () {}

function refused () {
  const err = new Error('That relay is not one of this person\'s own devices')
  err.code = 'ERR_RELAY_REFUSED'
  return err
}

function hex (key) {
  return b4a.isBuffer(key) ? b4a.toString(key, 'hex') : null
}

// A HyperDHT node for a mesh's swarm.
//
// hyperdht opens the socket to a relay on its own, with connect(key) and no
// options: for a dial this device made with a relay, and for one the other
// side named in its handshake. Only a relay that `allow(key)` says belongs
// to the person goes through; any other socket is closed before anything is
// sent on it. A dial whose relayThrough is a function asks it, with the key
// being dialled, which relay reaches that device.
//
// `onchange()` runs when a relay socket opens or closes: a connection may
// have moved onto a relay or off it. `ondial(key, socket, relayed)` runs for
// each dial with options, as Hyperswarm makes them: `relayed` says whether
// it goes through a relay.
export class MeshDHT extends HyperDHT {
  constructor (opts = {}, { allow = () => false, onchange = noop, ondial = noop } = {}) {
    super(opts)
    this.allowRelay = allow
    this.onrelaychange = onchange
    this.ondial = ondial
    // Open sockets to relays of the person's own.
    this.relaySockets = new Set()
    // The UDX stream of each connection a relay of theirs paired, and the
    // relay: { key, socket, host, port }, as relayOf reads it.
    this.relayedStreams = new WeakMap()
  }

  connect (remotePublicKey, opts) {
    if (opts === undefined) return this._relaySocket(remotePublicKey)
    // hyperdht picks the relay before connect returns.
    let relayed = !!opts.relayThrough && typeof opts.relayThrough !== 'function'
    if (typeof opts.relayThrough === 'function') {
      const pick = opts.relayThrough
      opts = {
        ...opts,
        relayThrough: () => {
          const key = pick(remotePublicKey)
          relayed = !!key
          return key
        }
      }
    }
    const socket = super.connect(remotePublicKey, opts)
    try {
      this.ondial(remotePublicKey, socket, relayed)
    } catch {}
    return socket
  }

  _relaySocket (key) {
    const socket = super.connect(key)
    socket.on('error', noop)
    let allowed = false
    try {
      allowed = this.allowRelay(key) === true
    } catch {}
    if (!allowed) {
      // hyperdht sets the socket up right after this returns, and gives up
      // on the relay when it closes.
      queueMicrotask(() => socket.destroy(refused()))
      return socket
    }
    this.relaySockets.add(socket)
    // hyperdht pairs the stream of the connection it relays through this
    // socket's blind-relay client, which it takes from the same place (one
    // per socket).
    relay.Client.from(socket, { id: socket.publicKey }).on('pair', (isInitiator, token, stream) => {
      const s = socket.rawStream
      if (s) this.relayedStreams.set(stream, { key: hex(socket.remotePublicKey), socket: s.socket, host: s.remoteHost, port: s.remotePort })
    })
    socket.once('open', () => this._changed())
    socket.once('close', () => {
      this.relaySockets.delete(socket)
      this._changed()
    })
    return socket
  }

  _changed () {
    try {
      this.onrelaychange()
    } catch {}
  }

  // The relay a connection runs through: { key, host, port } with the
  // relay's key, or null when it is direct. Only a connection whose UDX
  // stream a relay of the person's own paired, and only while that stream
  // still sends to the relay: hyperdht moves it onto a direct path once a
  // hole punch gets through. A direct connection to the relay's own device
  // goes to the same address from the same UDX socket, and is direct.
  relayOf (socket) {
    const raw = socket?.rawStream
    const r = raw ? this.relayedStreams.get(raw) : undefined
    if (!r || raw.socket !== r.socket || raw.remoteHost !== r.host || raw.remotePort !== r.port) return null
    return { key: r.key, host: r.host, port: r.port }
  }
}

// The relay this device runs for the person's own devices, on its private
// swarm's DHT node, under a key of its own.
//
// admit(key): the swarm key (hex) is one of the person's devices this one
//   reaches directly. Checked when a device connects, and again while it
//   stays.
// pairs(a, b): two such devices share a mesh, so they may be paired.
// onchange(): a device or a connection came or went.
//
// A pairing joins the two devices' UDX streams in the native layer: their
// packets pass through without reaching JavaScript here, and they are
// encrypted between the two devices all the way.
export class RelayServer {
  constructor (dht, { keyPair, admit = () => false, pairs = () => false, onchange = noop, limits = {} } = {}) {
    this.dht = dht
    this.keyPair = keyPair
    this.admit = admit
    this.pairs = pairs
    this.onchange = onchange
    this.limits = { ...RELAY_LIMITS, ...limits }
    // The relay's key signs the key of the DHT node it runs on, the device's
    // swarm key, which its connections to the other devices prove.
    this.proof = signRelay(keyPair, dht.defaultKeyPair.publicKey)
    this.relay = new relay.Server({ createStream: (opts) => dht.createRawStream({ ...opts, framed: true }) })
    this.server = null
    // { key, socket, session, tokens, links: Set of { stream, from, at } }
    this.sessions = new Set()
    // pairing token (hex) -> { sides: the sessions on either side,
    // waiting: the side told first, linked: the pairs let through }
    this.pairings = new Map()
    this.listening = false
    this.closed = false
    this.timer = null
  }

  get publicKey () {
    return this.keyPair.publicKey
  }

  // Streams relayed now: a relayed connection has one on either side.
  get streams () {
    let n = 0
    for (const entry of this.sessions) n += entry.links.size
    return n
  }

  // Connections relayed now.
  get links () {
    return Math.ceil(this.streams / 2)
  }

  // Devices relayed for now.
  get devices () {
    return new Set([...this.sessions].map((entry) => entry.key)).size
  }

  // The devices relayed between now, two by two, by their swarm keys (hex).
  pairsNow () {
    const out = []
    for (const pairing of this.pairings.values()) out.push(...pairing.linked)
    return out
  }

  async listen () {
    if (this.closed) return
    this.server = this.dht.createServer({
      // Turned away in the handshake: a device that is not one of the
      // person's own never gets a socket here.
      firewall: (remotePublicKey) => !this._admits(remotePublicKey)
    }, (socket) => this._onsocket(socket))
    await this.server.listen(this.keyPair)
    if (this.closed) {
      await this.server.close().catch(noop)
      return
    }
    this.listening = true
    this.timer = setInterval(() => this.sweep(), this.limits.sweep)
    this.timer.unref?.()
  }

  _admits (remotePublicKey) {
    const key = hex(remotePublicKey)
    if (this.closed || !key || this.sessions.size >= this.limits.sessions) return false
    let n = 0
    for (const entry of this.sessions) if (entry.key === key) n++
    if (n >= this.limits.perDevice) return false
    return this._admitted(key)
  }

  _admitted (key) {
    try {
      return this.admit(key) === true
    } catch {
      return false
    }
  }

  _onsocket (socket) {
    socket.on('error', noop)
    if (!this._admits(socket.remotePublicKey)) {
      socket.destroy()
      return
    }
    const entry = { key: hex(socket.remotePublicKey), socket, session: null, tokens: new Set(), links: new Set() }
    const session = this.relay.accept(socket, { id: socket.remotePublicKey })
    entry.session = session
    this.sessions.add(entry)
    session.on('error', noop)
    session.on('pair', (isInitiator, token, stream) => this._onpair(entry, hex(token), stream))
    session.once('close', () => {
      this.sessions.delete(entry)
      socket.destroy()
      // The other side of what it relayed has nothing left to talk to.
      this._cut(entry)
      this.onchange()
    })
    socket.once('close', () => session.destroy())
    this.onchange()
  }

  // blind-relay tells both ends of a pairing, one right after the other,
  // with the token they share, before any packet can pass. Once both are
  // known: two devices that share no mesh, a device paired with itself, or
  // a pairing past the limit get nothing through, and both sockets are
  // closed with their streams. A token used again is a new pairing, and is
  // checked on its own.
  _onpair (entry, token, stream) {
    if (!token) return
    entry.tokens.add(token)
    const pairing = this.pairings.get(token) || { sides: new Set(), waiting: null, linked: [] }
    pairing.sides.add(entry)
    this.pairings.set(token, pairing)
    const link = { stream, from: stream.bytesReceived || 0, at: Date.now() }
    entry.links.add(link)
    stream.once('close', () => {
      entry.links.delete(link)
      this.onchange()
    })
    const other = pairing.waiting
    if (!other) {
      pairing.waiting = entry
      return
    }
    pairing.waiting = null
    let ok = false
    try {
      ok = other !== entry && this.streams <= 2 * this.limits.links && this.pairs(other.key, entry.key) === true
    } catch {}
    if (!ok) {
      this._cut(entry)
      return
    }
    pairing.linked.push([other.key, entry.key])
    this.onchange()
  }

  // Closes a device's relay socket and, across each of its pairings, the
  // other device's.
  _cut (entry) {
    entry.session.destroy()
    for (const token of entry.tokens) {
      const pairing = this.pairings.get(token)
      this.pairings.delete(token)
      for (const other of pairing?.sides || []) if (other !== entry) other.session.destroy()
    }
    entry.tokens.clear()
  }

  // A device that left the mesh, or that this one no longer reaches
  // directly, is relayed for no more. So is one that waits on more
  // pairings than hyperdht ever asks for, or sends more than the limit
  // through a connection in a minute.
  sweep (now = Date.now()) {
    if (this.closed) return
    for (const entry of [...this.sessions]) {
      if (!this.sessions.has(entry)) continue
      if (!this._admitted(entry.key) || (entry.session._pairing?.size || 0) > this.limits.pending) {
        this._cut(entry)
        continue
      }
      for (const link of entry.links) {
        const bytes = link.stream.bytesReceived || 0
        if (bytes - link.from > this.limits.bytesPerMinute) {
          this._cut(entry)
          break
        }
        if (now - link.at >= MINUTE) {
          link.from = bytes
          link.at = now
        }
      }
    }
  }

  async close () {
    if (this.closed) return
    this.closed = true
    this.listening = false
    clearInterval(this.timer)
    for (const entry of [...this.sessions]) {
      entry.session.destroy()
      entry.socket.destroy()
    }
    this.sessions.clear()
    this.pairings.clear()
    if (this.server) await this.server.close().catch(noop)
  }
}
