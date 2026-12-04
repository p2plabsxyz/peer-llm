// What the network benchmarks share: a local DHT testnet, meshes on it, a
// frame counter on every connection, a delay on the frames two devices send
// each other, and a delay on llama.cpp's own TCP to a stage.

import { createRequire } from 'node:module'
import net from 'node:net'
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

// Every frame `meshes` send each other held before it goes, pings and
// adverts too, as on a slower link: the round trip between two of them
// grows by twice the delay, and the mesh measures it so, as the scheduler
// then sees it. `ms` is the one-way delay in ms, or (fromId, toId) => ms for
// links of different lengths. add(meshes) takes in connections made since,
// those of a device that came back say; each connection is delayed once.
// Returns { add, undo, delays }: undo() sends what is still waiting and ends
// the delay; delays are the one-way delays frames really had.
export function delayLinks (meshes, ms) {
  const delayOf = typeof ms === 'function' ? ms : () => ms
  const wrapped = new WeakSet()
  const delays = []
  const undo = []
  const add = (list = meshes) => {
    const ids = new Set(list.map((m) => m.id))
    for (const mesh of list) {
      for (const conn of connections(mesh)) {
        const message = conn.message
        if (!message || wrapped.has(message) || !conn.peer || !ids.has(conn.peer.id)) continue
        const wait = delayOf(mesh.id, conn.peer.id)
        if (!(wait > 0)) continue
        wrapped.add(message)
        const send = message.send
        const line = new DelayLine((frame) => send.call(message, frame), wait, delays)
        message.send = (frame) => {
          line.push(frame)
          return true
        }
        undo.push(() => {
          message.send = send
          line.close()
        })
      }
    }
  }
  add(meshes)
  return { add, undo: () => { for (const f of undo.splice(0)) f() }, delays }
}

// Forget the round trips `meshes` measured to each other and wait until
// each has `samples` new ones to every other, so a plan made next sees the
// link as it is now. Resolves to { [fromName]: { [toName]: ms } }, the
// smallest of them, as the scheduler takes it.
export async function settleRtts (meshes, { samples = 3, timeout = 30_000 } = {}) {
  const ids = new Set(meshes.map((m) => m.id))
  const conns = () => meshes.flatMap((mesh) => connections(mesh).filter((c) => c.peer && ids.has(c.peer.id) && !c.closed).map((conn) => ({ mesh, conn })))
  for (const { conn } of conns()) {
    if (Array.isArray(conn.samples)) conn.samples.length = 0
    // A ping already on its way left before the link changed: its pong
    // would bring back the old round trip, or half of the new one.
    conn.pings?.clear()
  }
  await waitFor(() => meshes.every((mesh) => meshes.every((other) => other === mesh || conns().some(({ mesh: m, conn }) => m === mesh && conn.peer.id === other.id && conn.samples?.length >= samples))), { timeout, interval: 100, what: `${samples} round trips between every pair` })
  const out = {}
  for (const mesh of meshes) {
    const row = {}
    for (const peer of mesh.peers()) {
      if (!ids.has(peer.id)) continue
      const other = meshes.find((m) => m.id === peer.id)
      const min = mesh.private?.manager?.peers.get(peer.id)?.minRtt
      row[other?.name || peer.id.slice(0, 8)] = Number.isFinite(min) ? min : null
    }
    out[mesh.name || mesh.id.slice(0, 8)] = row
  }
  return out
}

// A TCP proxy on 127.0.0.1 in front of `port` (a pipeline stage's RPC
// server) that holds every chunk `delay` ms each way before it goes on, in
// order, as a slower link would: llama.cpp's own TCP gets a round trip of
// 2 * delay more. Change `delay` at any time. Resolves to { port, delay,
// close() }.
export async function delayProxy (target, delay = 0) {
  const sockets = new Set()
  const proxy = { port: 0, delay, close: null }
  const pipe = (from, to) => {
    const queue = []
    let timer = null
    const flush = () => {
      timer = null
      const now = performance.now()
      while (queue.length && queue[0].due <= now + 0.05) to.write(queue.shift().data)
      if (queue.length) timer = setTimeout(flush, Math.max(0, queue[0].due - performance.now()))
    }
    from.on('data', (data) => {
      if (!(proxy.delay > 0) && queue.length === 0) return to.write(data)
      queue.push({ data, due: performance.now() + proxy.delay })
      if (!timer) timer = setTimeout(flush, Math.max(0, queue[0].due - performance.now()))
    })
    from.on('end', () => setTimeout(() => to.end(), proxy.delay))
  }
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: '127.0.0.1', port: target })
    for (const s of [client, upstream]) {
      s.setNoDelay(true)
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
      s.on('error', () => { client.destroy(); upstream.destroy() })
    }
    pipe(client, upstream)
    pipe(upstream, client)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  proxy.port = server.address().port
  proxy.close = () => new Promise((resolve) => {
    for (const s of sockets) s.destroy()
    server.close(() => resolve())
  })
  return proxy
}
