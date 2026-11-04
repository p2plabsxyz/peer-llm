// What the network benchmarks share: a local DHT testnet, meshes on it, a
// frame counter on every connection, and a delay on the frames two devices
// send each other.

import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { Mesh } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { TYPES, typeName } from '../lib/protocol.js'
import { waitFor } from './common.js'

const require = createRequire(import.meta.url)
const createTestnet = require('hyperdht/testnet')

// Three DHT nodes on 127.0.0.1, the first on a fixed port below 30000.
export async function testnet (port) {
  const net = await createTestnet(3, { host: '127.0.0.1', port })
  return { bootstrap: net.bootstrap, destroy: () => net.destroy() }
}

export async function createMesh (bootstrap, opts = {}) {
  const mesh = new Mesh({ storage: new MemoryStorage(), bootstrap, lan: false, ...opts })
  await mesh.ready()
  return mesh
}

// Put meshes in one private mesh, one after the other: the first announces
// before the next looks it up. Resolves once every pair in `pairs` (all
// pairs by default) sees each other.
export async function link (meshes, { name = 'bench', pairs = null, timeout = 60_000 } = {}) {
  const [first, ...rest] = meshes
  const created = await first.create(name)
  await first.private.swarm.flush()
  for (const mesh of rest) {
    await mesh.join(created.code)
    await mesh.private.swarm.flush()
  }
  const wanted = pairs || meshes.flatMap((a) => meshes.filter((b) => b !== a).map((b) => [a, b]))
  await waitFor(() => wanted.every(([a, b]) => isLinked(a, b)), { timeout, what: `${meshes.length} meshes to connect` })
  return created
}

// `a` sees `b`, with its advert and a round trip.
export function isLinked (a, b) {
  const peer = a.peers().find((p) => p.id === b.id)
  return !!(peer && peer.memory && peer.rtt !== null)
}

// Every peer manager connection of a mesh, private and public.
export function connections (mesh) {
  const out = []
  for (const manager of [mesh.private?.manager, mesh.public?.manager]) {
    for (const conn of manager?.connections || []) out.push(conn)
  }
  return out
}

// Counts the frames meshes send, at the protomux message, so every frame the
// code sends is seen whichever path sent it. Pings, pongs and adverts are
// periodic upkeep, not part of a request, and are left out.
export class FrameCounter {
  constructor ({ skip = [TYPES.PING, TYPES.PONG, TYPES.ADVERT] } = {}) {
    this.skip = new Set(skip)
    this.wrapped = new WeakSet()
    this.counting = false
    this.reset()
  }

  reset () {
    this.frames = 0
    this.bytes = 0
    this.byType = {}
  }

  // Wrap the connections the meshes have now; call again after new ones.
  watch (meshes) {
    for (const mesh of meshes) {
      for (const conn of connections(mesh)) {
        const message = conn.message
        if (!message || this.wrapped.has(message)) continue
        this.wrapped.add(message)
        const send = message.send
        message.send = (frame, ...rest) => {
          if (this.counting) this.count(frame)
          return send.call(message, frame, ...rest)
        }
      }
    }
  }

  count (frame) {
    if (!frame || frame.byteLength < 1) return
    const type = frame[0]
    if (this.skip.has(type)) return
    const name = typeName(type) || String(type)
    this.frames++
    this.bytes += frame.byteLength
    this.byType[name] = (this.byType[name] || 0) + 1
  }

  start () {
    this.reset()
    this.counting = true
  }

  stop () {
    this.counting = false
    return { frames: this.frames, bytes: this.bytes, byType: { ...this.byType } }
  }
}

// Frames for one connection, sent `ms` after they were given, in order. A
// timer can run a millisecond or so late, so it is set to wake one early and
// the rest of the wait spins on setImmediate, which lets other work run in
// between. `delays` gets the delay each frame really had.
class DelayLine {
  constructor (send, ms, delays) {
    this.send = send
    this.ms = ms
    this.delays = delays
    this.queue = []
    this.timer = null
    this.immediate = null
  }

  push (frame) {
    const at = performance.now()
    this.queue.push({ frame, at, due: at + this.ms })
    if (!this.timer && !this.immediate) this.arm()
  }

  arm () {
    const wait = this.queue[0].due - performance.now()
    if (wait > 1.5) this.timer = setTimeout(() => { this.timer = null; this.fire() }, wait - 1)
    else this.immediate = setImmediate(() => { this.immediate = null; this.fire() })
  }

  fire () {
    const now = performance.now()
    while (this.queue.length && this.queue[0].due <= now + 0.05) {
      const item = this.queue.shift()
      if (this.delays.length < 100_000) this.delays.push(now - item.at)
      this.send(item.frame)
    }
    if (this.queue.length) this.arm()
  }

  // What is still waiting goes now, in order.
  close () {
    clearTimeout(this.timer)
    clearImmediate(this.immediate)
    this.timer = this.immediate = null
    for (const item of this.queue.splice(0)) this.send(item.frame)
  }
}

// Adds a one-way delay of `ms` to every frame of `types` that `meshes` send
// each other, as a slower link would: the round trip between two of them
// grows by 2 * ms. Other frames (pings among them) go at once. Returns
// { undo, delays }: undo() sends what is still waiting and ends the delay;
// delays are the one-way delays frames really had.
export function delayFrames (meshes, ms, types) {
  const ids = new Set(meshes.map((m) => m.id))
  const wanted = new Set(types)
  const delays = []
  const undo = []
  for (const mesh of meshes) {
    for (const conn of connections(mesh)) {
      const message = conn.message
      if (!message || !conn.peer || !ids.has(conn.peer.id) || !(ms > 0)) continue
      const send = message.send
      const line = new DelayLine((frame) => send.call(message, frame), ms, delays)
      message.send = (frame, ...rest) => {
        if (!wanted.has(frame?.[0])) return send.call(message, frame, ...rest)
        line.push(frame)
        // As a stream with room: the tunnels' own window limits what is in
        // flight.
        return true
      }
      undo.push(() => {
        message.send = send
        line.close()
      })
    }
  }
  return { undo: () => { for (const f of undo.splice(0)) f() }, delays }
}
