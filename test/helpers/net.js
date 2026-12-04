// Test networks: a local DHT, meshes on it, direct encrypted connections
// between peer managers, and small helpers to wait and to read streams.

import { beforeEach, afterEach } from 'node:test'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import net from 'node:net'
import { Mesh } from '../../lib/mesh.js'
import { MemoryStorage } from '../../lib/storage.js'
import { tcpTransport } from '../../lib/node/tunnel.js'

const require = createRequire(import.meta.url)
const createTestnet = require('hyperdht/testnet')
const NoiseSecretStream = require('@hyperswarm/secret-stream')

export { tcpTransport }

// Eight DHT nodes on 127.0.0.1, the first on a fixed port. Every test file
// uses its own port, below 30000, so files can run side by side. With 3,
// hyperdht's NAT check never decides and a lookup gets only 2 answers, so
// devices can take seconds to meet. From 9 the NAT check skips nodes.
export async function testnet (port, size = 8) {
  const net = await createTestnet(size, { host: '127.0.0.1', port })
  return { bootstrap: net.bootstrap, destroy: () => net.destroy() }
}

// A Mesh on the test network, closed when the test ends.
export async function createMesh (t, bootstrap, opts = {}) {
  const mesh = new Mesh({ storage: new MemoryStorage(), bootstrap, ...opts })
  t.after(() => mesh.close())
  await mesh.ready()
  return mesh
}

// Put meshes in one private mesh. The first creates it and announces before
// the next looks it up; joining one after the other avoids two devices
// looking each other up at once.
export async function link (meshes, name = 'test') {
  const [first, ...rest] = meshes
  const created = await first.create(name)
  await first.private.swarm.flush()
  for (const mesh of rest) {
    await mesh.join(created.code)
    await mesh.private.swarm.flush()
  }
  await waitFor(() => meshes.every((m) => meshes.every((o) => o === m || isLinked(m, o))), { what: 'meshes to connect' })
  return created
}

// Put meshes on one public mesh, named for the test so tests do not meet.
// `opts` are each mesh's public settings (serve, use).
export async function linkPublic (meshes, topic, opts = []) {
  for (let i = 0; i < meshes.length; i++) {
    await meshes[i].setPublic({ enabled: true, topic, ...opts[i] })
    await meshes[i].public.discovery.flushed()
  }
  const sees = (m, o) => {
    const peer = m.peers().find((p) => p.scope === 'public' && p.memory && p.rtt !== null && p.id === o.public.manager.id)
    return !!peer
  }
  await waitFor(() => meshes.every((m) => meshes.every((o) => o === m || sees(m, o))), { what: 'public peers to connect' })
}

// `a` sees `b` with an advert and a round trip.
export function isLinked (a, b) {
  const peer = a.peers().find((p) => p.id === b.id)
  return !!(peer && peer.memory && peer.rtt !== null)
}

export async function waitFor (fn, { timeout = 10_000, interval = 10, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(interval)
  }
}

// Node 24's test runner keeps the process up while a test waits. Node 22's
// lets it end once nothing else holds it, and cancels the test, and a peer
// manager's timers hold nothing, nor do connections made in memory. A file of
// such tests calls this once: each test then holds the process itself, for
// at most `ms` after it starts.
export function holdEachTest (ms = 60_000) {
  let running = 0
  let timer = null
  beforeEach(() => {
    running++
    clearTimeout(timer)
    timer = setTimeout(() => {}, ms)
  })
  afterEach(() => {
    if (--running > 0) return
    clearTimeout(timer)
    timer = null
  })
}

export function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function once (emitter, event, filter = () => true) {
  return new Promise((resolve) => {
    const on = (...args) => {
      if (!filter(...args)) return
      emitter.off(event, on)
      resolve(args)
    }
    emitter.on(event, on)
  })
}

// Read a generator to the end: the events and the value it returns.
export async function collect (gen) {
  const events = []
  for (;;) {
    const { value, done } = await gen.next()
    if (done) return { events, final: value }
    events.push(value)
  }
}

// Read until it throws; resolves to the error and the events before it.
export async function failure (gen) {
  const events = []
  try {
    for (;;) {
      const { value, done } = await gen.next()
      if (done) return { error: null, events, final: value }
      events.push(value)
    }
  } catch (error) {
    return { error, events }
  }
}

export function text (events) {
  return events.map((e) => e.delta?.content || '').join('')
}

// Two peer managers connected directly over an encrypted stream in memory,
// as Hyperswarm would hand them a connection. `lan` marks it as a LAN one.
export function pair (a, b, { lan = false } = {}) {
  const left = new NoiseSecretStream(true)
  const right = new NoiseSecretStream(false)
  left.rawStream.pipe(right.rawStream).pipe(left.rawStream)
  left.on('error', () => {})
  right.on('error', () => {})
  const connA = a.attach(left, { lan })
  const connB = b.attach(right, { lan })
  return {
    left,
    right,
    connA,
    connB,
    destroy () {
      left.destroy()
      right.destroy()
    }
  }
}

// What keeps this process alive, by kind: Node's sockets and servers, and
// timers that are not unref'd. The DHT's UDP sockets are not Node handles;
// openFiles() counts those.
const LIVE = new Set(['TCPSocketWrap', 'TCPServerWrap', 'UDPWrap', 'Timeout', 'Immediate'])

export function liveHandles () {
  const counts = { files: openFiles() || 0 }
  for (const type of process.getActiveResourcesInfo()) {
    if (LIVE.has(type)) counts[type] = (counts[type] || 0) + 1
  }
  return counts
}

// Whether `counts` holds no more of anything than `limit`. HyperDHT keeps a
// few short timers for a moment after a swarm closes, so tests wait for the
// process to get back to what it held with the test network alone.
export function atMost (counts, limit) {
  return Object.entries(counts).every(([type, n]) => n <= (limit[type] || 0))
}

// Open file descriptors of this process: sockets included.
export function openFiles () {
  try {
    return fs.readdirSync('/dev/fd').length
  } catch {
    return null
  }
}

// A client socket to a local port, with everything it reads.
export function dial (port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, noDelay: true })
    const chunks = []
    let length = 0
    socket.on('data', (d) => { chunks.push(d); length += d.byteLength })
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.off('error', reject)
      socket.on('error', () => {})
      resolve({
        socket,
        get length () { return length },
        received: () => Buffer.concat(chunks),
        // Resolves with the first `bytes` bytes read.
        read: (bytes, timeout) => waitFor(() => (length >= bytes ? Buffer.concat(chunks).subarray(0, bytes) : null), { what: `${bytes} bytes`, timeout }),
        closed: () => new Promise((resolve) => socket.destroyed ? resolve() : socket.once('close', resolve))
      })
    })
  })
}

export function xor (buf, key) {
  const out = Buffer.allocUnsafe(buf.byteLength)
  for (let i = 0; i < buf.byteLength; i++) out[i] = buf[i] ^ key
  return out
}
