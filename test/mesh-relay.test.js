// Relays between the person's own devices (lib/relay.js), on a local DHT.
// Two devices that cannot reach each other directly talk through a third of
// theirs, which passes along bytes it cannot read. A stranger's device is
// never a relay, phones never relay, and a split never runs through one.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import b4a from 'b4a'
import HyperDHT from 'hyperdht'
import relay from 'blind-relay'
import { Mesh } from '../lib/mesh.js'
import { PeerManager, Connection, Peer } from '../lib/peer-manager.js'
import { MeshDHT, RelayServer, RELAY_LIMITS } from '../lib/relay.js'
import { validateAdvert, canRelay } from '../lib/capabilities.js'
import { createKeyPair, signRelay, verifyRelay } from '../lib/secret.js'
import { MemoryStorage } from '../lib/storage.js'
import { TYPES } from '../lib/protocol.js'
import { newId } from '../lib/router.js'
import { FakeEngine, fakeModel, MiB } from './helpers/fake-engine.js'
import { testnet, waitFor, collect, text, sleep, tcpTransport } from './helpers/net.js'
import { fakeLlama, tempDir } from './helpers/engine-fixture.js'
import { createNodeMesh } from '../lib/node/index.js'

let net
before(async () => { net = await testnet(28911) })
after(() => net.destroy())

const RELAYED = 40_000

// Devices behind NATs that defeat hole punching, on one machine. Their DHT
// nodes stay firewalled, and a dial from one of them to another never
// punches a hole, tries the fast path or takes the local address. Every
// other dial, a relay's own included, works as usual.
const WALLED = { quickFirewall: false, ephemeral: true }
const NO_PATH = { holepunch: () => false, fastOpen: false, localConnection: false }

class WalledDHT extends MeshDHT {
  constructor (opts, hooks, walls) {
    super({ ...opts, ...WALLED }, hooks)
    this.walls = walls
    walls.add(b4a.toString(opts.keyPair.publicKey, 'hex'))
  }

  connect (key, opts) {
    if (opts !== undefined && b4a.isBuffer(key) && this.walls.has(b4a.toString(key, 'hex'))) opts = { ...opts, ...NO_PATH }
    return super.connect(key, opts)
  }
}

class Walled extends Mesh {
  constructor (opts, walls) {
    super(opts)
    this.walls = walls
  }

  _dht (opts, hooks) {
    return new WalledDHT(opts, hooks, this.walls)
  }
}

// A device that offers to relay to every device it reaches and pairs any
// two, whatever meshes they share: what a buggy or hostile device could do.
class Liar extends Mesh {
  _relayFor (peer, advert) {
    if (!advert?.relay) return advert
    const reach = []
    for (const other of this.private.manager.peers.values()) {
      if (other === peer) continue
      for (const conn of other.connections) {
        const key = conn.socket.remotePublicKey
        if (b4a.isBuffer(key)) reach.push(b4a.toString(key, 'hex').slice(0, 16))
      }
    }
    return { ...advert, relay: { ...advert.relay, reach } }
  }

  _relayPairs () {
    return true
  }
}

// A device of the mesh that relays, but names in its advert the devices
// `names(peer)` gives instead of the ones it reaches, and pairs no one: what
// a buggy or hostile device could do.
class Namer extends Mesh {
  _relayFor (peer, advert) {
    const out = super._relayFor(peer, advert)
    return out?.relay && this.names ? { ...out, relay: { ...out.relay, reach: this.names(peer) } } : out
  }

  _relayPairs () {
    return false
  }
}

// A device of the mesh whose advert names another key as its relay's: what
// a hostile member could do. Its DHT node is firewalled, as a walled one's.
class Impostor extends Walled {
  _relayFor (peer, advert) {
    const out = super._relayFor(peer, advert)
    return out?.relay && this.claim ? { ...out, relay: { ...out.relay, ...this.claim } } : out
  }
}

// Hyperswarm with a backoff of a few hundred milliseconds instead of seconds,
// so a test sees the dials end, and every dial it makes noted. The rest is
// as in the app.
const QUICK = { backoffs: [100, 200, 300, 400], jitter: 0 }
class Quick extends Walled {
  _swarm (opts) {
    const dialled = this.dialled = []
    const connect = opts.dht.connect
    opts.dht.connect = function (key, options) {
      if (options !== undefined) dialled.push(b4a.toString(key, 'hex'))
      return connect.call(this, key, options)
    }
    return super._swarm({ ...opts, ...QUICK })
  }
}

// How many times one device's swarm dialled another.
function dials (from, to) {
  const key = b4a.toString(swarmKey(to), 'hex')
  return from.dialled.filter((k) => k === key).length
}

// Resolves once count() stayed the same for `quiet` ms.
async function stopped (count, { quiet = 2000, timeout = 30_000, what = 'the dials to stop' } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const n = count()
    await sleep(quiet)
    if (count() === n) return n
  }
  throw new Error(`Timed out waiting for ${what}: ${count()} dials`)
}

class PhoneEngine extends FakeEngine {
  async capabilities (opts) {
    return { ...(await super.capabilities(opts)), platform: 'ios-arm64' }
  }
}

// An engine that cannot say what the device is at first, as when reading
// its capabilities fails, and then says it is `platform`.
class UnsureEngine extends FakeEngine {
  async capabilities (opts) {
    if (!this.platform) throw new Error('No capabilities yet')
    return { ...(await super.capabilities(opts)), platform: this.platform }
  }
}

async function device (t, opts = {}, walls = null, Kind = Mesh) {
  const options = { storage: new MemoryStorage(), bootstrap: net.bootstrap, ...opts }
  const mesh = walls ? new (Kind === Mesh ? Walled : Kind)(options, walls) : new Kind(options)
  t.after(() => mesh.close())
  if (opts.engine) t.after(() => opts.engine.close())
  await mesh.ready()
  return mesh
}

async function join (mesh, code) {
  await mesh.join(code)
  await mesh.private.swarm.flush()
}

async function create (mesh, name) {
  const created = await mesh.create(name)
  await mesh.private.swarm.flush()
  return created.code
}

function seen (a, b) {
  return a.peers().find((p) => p.id === b.id && p.memory && p.rtt !== null)
}

function swarmKey (mesh) {
  return mesh.private.swarm.keyPair.publicKey
}

function relayKey (mesh) {
  return b4a.toString(mesh.private.relay.publicKey, 'hex')
}

// Bytes the relay took in for the connections it relays now.
function relayedBytes (mesh) {
  let n = 0
  for (const entry of mesh.private.relay.sessions) for (const link of entry.links) n += link.stream.bytesReceived
  return n
}

// Everything a connection's UDX stream sends and gets: what a relay passes
// along for it. Copied before the secret stream reads it, since it
// decrypts in place.
function tap (conn) {
  const raw = conn.socket.rawStream
  const bytes = []
  for (const name of ['write', 'send', 'trySend']) {
    const fn = raw[name]
    if (typeof fn !== 'function') continue
    raw[name] = function (data, ...rest) {
      if (b4a.isBuffer(data)) bytes.push(b4a.from(data))
      return fn.call(this, data, ...rest)
    }
  }
  raw.prependListener('data', (data) => bytes.push(b4a.from(data)))
  raw.prependListener('message', (data) => bytes.push(b4a.from(data)))
  return bytes
}

// Two swarm keys (hex) in one order.
function together (a, b) {
  return [a, b].sort().join(':')
}

// A relay socket from a DHT node, with its blind-relay client, or null when
// the relay turns it away.
async function relaySocket (dht, server) {
  const socket = dht.connect(server.publicKey)
  socket.on('error', () => {})
  const open = await new Promise((resolve) => {
    socket.once('open', () => resolve(true))
    socket.once('close', () => resolve(false))
    setTimeout(() => resolve(false), 3000)
  })
  if (!open) {
    socket.destroy()
    return null
  }
  return { dht, socket, client: relay.Client.from(socket, { id: socket.publicKey }) }
}

// Asks the relay to pair two relay sockets, as hyperdht does for a relayed
// connection. Returns the token.
function pairUp (one, two, token = relay.token()) {
  for (const [end, isInitiator] of [[one, true], [two, false]]) {
    end.client.pair(isInitiator, token, end.dht.createRawStream()).on('error', () => {}).on('data', () => {})
  }
  return token
}

test('two devices that cannot connect directly chat through a third of theirs, which never sees the words', async (t) => {
  const walls = new Set()
  const prompt = 'PROMPT-' + randomBytes(8).toString('hex')
  const answer = 'ANSWER-' + randomBytes(8).toString('hex')
  const model = fakeModel()
  const logs = { r: [], a: [], b: [] }
  const r = await device(t, { name: 'Relay', relay: true, engine: new FakeEngine(), log: (line) => logs.r.push(line) })
  // A phone asked to relay: it never does, and still uses one.
  const a = await device(t, { name: 'Phone', relay: true, engine: new PhoneEngine(), log: (line) => logs.a.push(line) }, walls)
  const b = await device(t, { name: 'Laptop', engine: new FakeEngine({ models: [model], tokens: ['Hi ', answer, '.'] }), log: (line) => logs.b.push(line) }, walls)
  const code = await create(r, 'home')
  await join(a, code)
  await join(b, code)

  await waitFor(() => seen(a, b) && seen(b, a), { timeout: RELAYED, what: 'the two devices to meet through the relay' })
  // Hyperswarm dialled directly first, and the hole punch failed.
  const info = a.private.swarm.peers.get(b4a.toString(swarmKey(b), 'hex')) || b.private.swarm.peers.get(b4a.toString(swarmKey(a), 'hex'))
  assert.equal(info.forceRelaying, true)
  // Each sees the other through the relay, by its name. The relay sees both
  // directly.
  assert.deepEqual(seen(a, b).via, { id: r.id, name: 'Relay' })
  assert.deepEqual(seen(b, a).via, { id: r.id, name: 'Relay' })
  assert.equal(seen(r, a).via, null)
  assert.equal(seen(r, b).via, null)
  assert.equal(seen(a, r).via, null)
  const ab = a.private.manager.peers.get(b.id).connection
  const ba = b.private.manager.peers.get(a.id).connection
  const rkey = relayKey(r)
  assert.equal(ab.relay, rkey)
  assert.equal(ba.relay, rkey)
  assert.deepEqual(r.status().relay, { on: true, serving: true, devices: 2, connections: 1 })
  // The phone was asked to relay and does not, and says nothing of it.
  assert.deepEqual(a.status().relay, { on: true, serving: false, devices: 0, connections: 0 })
  assert.equal(r.private.manager.peers.get(a.id).advert.relay, undefined)
  assert.equal(b.private.manager.peers.get(r.id).advert.relay.key, relayKey(r))
  // The log says it: which device is relayed, via which one, and what the
  // relay relays, by their names. Lines come with the next update.
  const logged = (lines, line) => waitFor(() => lines.includes(line), { what: `${line}, in: ${lines.join(' | ')}` })
  await logged(logs.a, 'mesh: Laptop is relayed via Relay')
  await logged(logs.a, 'mesh: Relay is reached directly')
  await logged(logs.b, 'mesh: Phone is relayed via Relay')
  await logged(logs.r, 'mesh: relay on for your devices that cannot reach each other directly')
  await logged(logs.r, 'mesh: Phone is reached directly')
  await logged(logs.r, 'mesh: Laptop is reached directly')
  await waitFor(() => logs.r.some((line) => line.startsWith('mesh: relaying between ')), { what: 'the relay to log the pair' })
  assert.equal(logs.r.filter((line) => /^mesh: relaying between (Phone and Laptop|Laptop and Phone)$/.test(line)).length, 1, logs.r.join('\n'))
  // The phone says nothing of relaying itself.
  assert.ok(!logs.a.some((line) => /relay on|relaying/.test(line)), logs.a.join('\n'))

  const fromA = tap(ab)
  const fromB = tap(ba)
  const before = relayedBytes(r)
  const { events, final } = await collect(a.chat({ model: model.id, body: { messages: [{ role: 'user', content: `Say ${prompt}` }] } }))
  // The answer came back from the laptop, through the relay.
  assert.equal(text(events), `Hi ${answer}.`)
  assert.equal(final.route.executor, b.id)
  assert.equal(final.route.mode, 'delegate')
  assert.ok(JSON.stringify(b.engine.calls.at(-1).body.messages).includes(prompt))
  // The prompt and the answer crossed the relay, encrypted. Every byte one
  // device sent, the other got: each is in the taps twice, and went through
  // the relay once. None of them is the words.
  const tapped = () => b4a.concat([...fromA, ...fromB])
  await waitFor(() => relayedBytes(r) - before >= tapped().byteLength / 2, { timeout: 5000, what: `the relay to carry every byte (${relayedBytes(r) - before} of ${tapped().byteLength / 2})` })
  const bytes = tapped()
  assert.ok(bytes.byteLength > 2 * (prompt.length + answer.length), `tapped ${bytes.byteLength} bytes`)
  for (const words of [prompt, answer, 'Say PROMPT', 'ANSWER-']) {
    assert.equal(bytes.indexOf(b4a.from(words)), -1, `${words} in the relayed bytes`)
    assert.equal(bytes.indexOf(b4a.from(words, 'utf16le')), -1)
  }

  // Relaying turned off: the relay stops, and says so.
  await r.configure({ relay: false })
  assert.deepEqual(r.status().relay, { on: false, serving: false, devices: 0, connections: 0 })
  await waitFor(() => a.private.manager.peers.get(r.id)?.advert && !a.private.manager.peers.get(r.id).advert.relay, { what: 'the advert without the relay' })
  await waitFor(() => logs.r.includes('mesh: relay off'), { what: 'the relay to log that it stopped' })
  assert.equal(logs.r.filter((line) => /^mesh: stopped relaying between (Phone and Laptop|Laptop and Phone)$/.test(line)).length, 1, logs.r.join('\n'))
  // No line holds a key: not a device's, a swarm's or the relay's.
  const keys = [a.id, b.id, r.id, ...[a, b, r].map((m) => b4a.toString(swarmKey(m), 'hex')), rkey]
  for (const line of [...logs.r, ...logs.a, ...logs.b]) {
    assert.ok(!/[0-9a-f]{16}/i.test(line), line)
    for (const key of keys) assert.ok(!line.includes(key.slice(0, 8)), line)
  }
})

test('a stranger\'s device is never a relay, even one that says it reaches the other device', async (t) => {
  const walls = new Set()
  const model = fakeModel()
  const a = await device(t, { name: 'Phone' }, walls)
  const b = await device(t, { name: 'Laptop', engine: new FakeEngine({ models: [model] }) }, walls)
  const s = await device(t, { name: 'Stranger', relay: true, engine: new FakeEngine() }, null, Liar)
  // The person's mesh, and one each that the stranger shares with them.
  const home = await create(a, 'home')
  await join(b, home)
  await join(a, await create(s, 'shared with the phone'))
  await join(b, await create(s, 'shared with the laptop'))
  // And all three on a public mesh.
  const topic = `peer-llm-relay-${process.pid}`
  for (const m of [a, b, s]) {
    await m.setPublic({ enabled: true, topic })
    await m.public.discovery.flushed()
  }

  // Every relay either device picks for a dial.
  const asked = []
  for (const m of [a, b]) {
    const pick = m._relayTo.bind(m)
    m._relayTo = (key) => {
      const chosen = pick(key)
      asked.push({ key, chosen })
      return chosen
    }
  }
  const prefix = (m) => b4a.toString(swarmKey(m), 'hex').slice(0, 16)
  // The stranger offers each a relay to the other.
  await waitFor(() => a.private.manager.peers.get(s.id)?.advert?.relay?.reach.includes(prefix(b)) && b.private.manager.peers.get(s.id)?.advert?.relay?.reach.includes(prefix(a)), { timeout: RELAYED, what: 'the stranger to offer a relay' })
  // A direct dial between them failed, and a relay was asked for: there is
  // none of their own.
  const between = (x) => b4a.equals(x.key, swarmKey(a)) || b4a.equals(x.key, swarmKey(b))
  await waitFor(() => asked.some(between), { timeout: RELAYED, what: 'a dial that asks for a relay' })
  await sleep(1000)
  assert.ok(asked.every((x) => x.chosen === null))
  assert.equal(seen(a, b), undefined)
  assert.equal(seen(b, a), undefined)
  assert.equal(s.private.relay.relay.stats.sessions.accepted, 0)
  // Nothing of a relay on the public mesh.
  const onPublic = await waitFor(() => a.public.manager.peers.get(s.public.manager.id)?.advert, { timeout: RELAYED, what: 'the stranger on the public mesh' })
  assert.equal(onPublic.relay, undefined)
  assert.equal(s._advert('public').relay, undefined)

  // One of the person's own devices relays, and the two meet through it.
  const r = await device(t, { name: 'Relay', relay: true, engine: new FakeEngine() })
  await join(r, home)
  await waitFor(() => seen(a, b) && seen(b, a), { timeout: RELAYED, what: 'the two devices to meet through their relay' })
  assert.deepEqual(seen(a, b).via, { id: r.id, name: 'Relay' })
  assert.equal(s.private.relay.relay.stats.sessions.accepted, 0)
  assert.ok(asked.some((x) => between(x) && x.chosen && b4a.toString(x.chosen, 'hex') === relayKey(r)))
  assert.ok(asked.every((x) => x.chosen === null || b4a.toString(x.chosen, 'hex') === relayKey(r)))
  const { final } = await collect(a.chat({ model: model.id, body: { messages: [{ role: 'user', content: 'hi' }] } }))
  assert.equal(final.route.executor, b.id)
})

test('a device of the mesh cannot name another device\'s key as its relay, nor a stranger\'s', async (t) => {
  const model = fakeModel()
  const v = await device(t, { name: 'Desk' })
  const b = await device(t, { name: 'Laptop', engine: new FakeEngine({ models: [model] }) })
  const m = await device(t, { name: 'Member', relay: true, engine: new FakeEngine() }, new Set(), Impostor)
  const code = await create(v, 'home')
  await join(b, code)
  await join(m, code)
  const hex = (key) => b4a.toString(key, 'hex')
  const named = (key) => () => v.private.manager.peers.get(m.id)?.advert?.relay?.key === hex(key)
  // Every relay this device was asked to open a socket to, and its answer.
  const asked = []
  const allow = v.private.swarm.dht.allowRelay
  v.private.swarm.dht.allowRelay = (key) => {
    const ok = allow(key)
    asked.push({ key: hex(key), ok })
    return ok
  }
  // A dial to this device from a node that cannot be reached directly and
  // names `key` as the relay in its handshake: this device opens a socket
  // to that relay if it lets it through. A relay socket goes out under this
  // device's swarm key, so at another device's swarm key it reads as this
  // device dialling again, and its connection there is dropped.
  const dialer = new MeshDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair(), ...WALLED })
  t.after(() => dialer.destroy())
  const dial = (key) => new Promise((resolve) => {
    const socket = dialer.connect(swarmKey(v), { ...NO_PATH, relayThrough: key })
    socket.on('error', () => {})
    socket.once('open', () => socket.destroy())
    socket.once('close', resolve)
  })

  // The member names the laptop's swarm key as its relay.
  m.claim = { key: hex(swarmKey(b)) }
  m._broadcast()
  await waitFor(() => seen(v, b) && named(swarmKey(b))(), { timeout: RELAYED, what: 'the member to name the laptop\'s key' })
  const vb = v.private.manager.peers.get(b.id).connection
  for (let i = 0; i < 3; i++) await dial(swarmKey(b))
  await sleep(500)
  // This device was asked each time, and said no...
  assert.ok(asked.some((x) => x.key === hex(swarmKey(b))))
  assert.deepEqual(asked.filter((x) => x.ok), [])
  // ...so its connection to the laptop is the one it had, and works.
  assert.equal(vb.closed, false)
  assert.equal(v.private.manager.peers.get(b.id).connection, vb)
  const { final } = await collect(v.chat({ model: model.id, body: { messages: [{ role: 'user', content: 'hi' }] } }))
  assert.equal(final.route.executor, b.id)

  // A stranger's key: this device never dials it.
  const stranger = new HyperDHT({ bootstrap: net.bootstrap })
  t.after(() => stranger.destroy())
  const came = []
  const server = stranger.createServer((socket) => {
    socket.on('error', () => {})
    came.push(hex(socket.remotePublicKey))
  })
  await server.listen()
  m.claim = { key: hex(server.publicKey) }
  m._broadcast()
  await waitFor(named(server.publicKey), { what: 'the member to name the stranger\'s key' })
  for (let i = 0; i < 3; i++) await dial(server.publicKey)
  await sleep(500)
  assert.ok(asked.some((x) => x.key === hex(server.publicKey)))
  assert.deepEqual(asked.filter((x) => x.ok), [])
  assert.equal(came.includes(hex(swarmKey(v))), false)

  // Its own swarm key, with a proof it can make for that one: still no
  // relay, since none runs under a swarm key. Nor does this device's own.
  m.claim = { key: hex(swarmKey(m)), proof: hex(signRelay(m.private.swarm.keyPair, swarmKey(m))) }
  m._broadcast()
  await waitFor(named(swarmKey(m)), { what: 'the member to name its own swarm key' })
  assert.equal(v._ownRelay(swarmKey(m)), false)
  assert.equal(v._ownRelay(swarmKey(v)), false)
  assert.equal(v._relayOwner(hex(swarmKey(m))), null)
  // Its real relay, named with its own proof, is let through.
  m.claim = null
  m._broadcast()
  await waitFor(named(m.private.relay.publicKey), { what: 'the member to name its own relay' })
  assert.equal(v._ownRelay(m.private.relay.publicKey), true)
  assert.equal(v._relayOwner(relayKey(m)), v.private.manager.peers.get(m.id))
})

test('two devices that cannot reach each other stop dialling, as Hyperswarm does, until a relay of theirs comes', async (t) => {
  const walls = new Set()
  const model = fakeModel()
  // No looking the mesh up again 3 and 15 seconds after joining: those would
  // start the dials over while the test waits for them to end.
  const a = await device(t, { name: 'Phone', lookAgain: [] }, walls, Quick)
  const b = await device(t, { name: 'Laptop', lookAgain: [], engine: new FakeEngine({ models: [model] }) }, walls, Quick)
  const home = await create(a, 'home')
  await join(b, home)
  const both = () => dials(a, b) + dials(b, a)
  const hex = (m) => b4a.toString(swarmKey(m), 'hex')
  const known = (x, y) => x.private.swarm.peers.has(hex(y))

  // No relay at all: Hyperswarm's backoff runs out, and it lets the other
  // device go until it finds it again.
  await waitFor(() => both() > 0, { what: 'a dial' })
  await stopped(both)
  assert.ok(both() <= 10, `${dials(a, b)} + ${dials(b, a)} dials`)
  await waitFor(() => !known(a, b) && !known(b, a), { what: 'the swarms to let each other go' })
  assert.equal(a.private.swarm.relayThrough, null)
  assert.equal(seen(a, b), undefined)

  // A relay of the person's own that does not reach the other device. Of
  // the two, the one with the larger swarm key is the one that dials
  // through a relay: it asks this one for a relay after the direct dial
  // fails, gets none, and its dials end all the same.
  const [hi, lo] = b4a.compare(swarmKey(a), swarmKey(b)) > 0 ? [a, b] : [b, a]
  const r = await device(t, { name: 'Relay', relay: true, engine: new FakeEngine() })
  await join(hi, await create(r, 'work'))
  await waitFor(() => hi.private.swarm.relayThrough !== null, { timeout: RELAYED, what: 'the device to ask for relays' })
  const picks = []
  for (const [m, other] of [[a, b], [b, a]]) {
    const pick = m._relayTo.bind(m)
    m._relayTo = (key) => {
      const chosen = pick(key)
      if (b4a.equals(key, swarmKey(other))) picks.push({ from: m, chosen })
      return chosen
    }
  }
  const out = () => dials(hi, lo)
  const before = out()
  for (const discovery of hi.private.topics.values()) await discovery.refresh()
  await waitFor(() => out() > before, { what: 'the device to dial the other again' })
  await stopped(out)
  assert.ok(out() - before <= 6, `${out() - before} dials`)
  assert.ok(picks.some(({ from }) => from === hi), 'asked for a relay')
  assert.ok(picks.every(({ chosen }) => chosen === null), 'and got none')
  await waitFor(() => !known(hi, lo), { what: 'the swarm to let the other device go' })
  assert.equal(seen(a, b), undefined)

  // The relay joins their mesh: it reaches both, says so, and they meet
  // through it without waiting for the swarm to look the mesh up again.
  // Only the one with the larger key dialled through it.
  await join(r, home)
  await waitFor(() => seen(a, b) && seen(b, a), { timeout: RELAYED, what: 'the two devices to meet through their relay' })
  assert.deepEqual(seen(a, b).via, { id: r.id, name: 'Relay' })
  assert.ok(picks.some(({ from, chosen }) => from === hi && chosen && b4a.toString(chosen, 'hex') === relayKey(r)))
  assert.ok(picks.every(({ from, chosen }) => from === hi || chosen === null))
  const { final } = await collect(a.chat({ model: model.id, body: { messages: [{ role: 'user', content: 'hi' }] } }))
  assert.equal(final.route.executor, b.id)
})

test('a relay that names devices at random, or one device over and over, does not have the others look up and dial again and again', async (t) => {
  const walls = new Set()
  const v = await device(t, { name: 'Desk', lookAgain: [] }, walls, Quick)
  const w = await device(t, { name: 'Laptop', lookAgain: [] }, walls, Quick)
  const m = await device(t, { name: 'Member', relay: true, lookAgain: [], engine: new FakeEngine() }, null, Namer)
  m.names = () => []
  const code = await create(m, 'home')
  await join(v, code)
  await join(w, code)
  // Each looks the mesh up and finds the other, as it would a moment after
  // joining.
  for (const x of [v, w]) for (const session of x.private.topics.values()) await session.refresh()
  const hex = (x) => b4a.toString(swarmKey(x), 'hex')
  const known = (x, y) => x.private.swarm.peers.has(hex(y))
  const both = () => dials(v, w) + dials(w, v)
  // The lookups each makes because of a relay.
  const looks = new Map([[v, 0], [w, 0]])
  for (const x of [v, w]) {
    for (const session of x.private.topics.values()) {
      const refresh = session.refresh.bind(session)
      session.refresh = (...args) => {
        looks.set(x, looks.get(x) + 1)
        return refresh(...args)
      }
    }
  }
  // The two cannot reach each other, and the member's relay names neither:
  // they dial a few times, then let each other go.
  await waitFor(() => both() > 0, { what: 'a dial' })
  await stopped(both)
  await waitFor(() => !known(v, w) && !known(w, v), { what: 'the swarms to let each other go' })
  await waitFor(() => [v, w].every((x) => x.private.manager.peers.get(m.id)?.advert?.relay && x.private.swarm.relayThrough), { what: 'the member\'s relay' })
  // The member's adverts name `names(peer, i)`, the i-th once a second.
  const told = { stop: false }
  t.after(() => { told.stop = true })
  const tell = async (names, n = Infinity) => {
    for (let i = 0; i < n && !told.stop; i++) {
      m.names = (peer) => names(peer, i)
      m._broadcast()
      await sleep(1000)
    }
  }

  // A new key at random in each: no lookup, and no dial.
  const before = both()
  await tell(() => [randomBytes(8).toString('hex')], 6)
  assert.deepEqual([looks.get(v), looks.get(w), both() - before], [0, 0, 0])

  // The other device, then none, again and again. The first time is news:
  // each looks once, dials the other, and stops, while the member goes on.
  const other = (peer) => hex(peer.id === v.id ? w : v).slice(0, 16)
  const telling = tell((peer, i) => i % 2 === 0 ? [other(peer)] : [])
  await waitFor(() => both() > before, { what: 'a dial' })
  await stopped(both, { quiet: 3000, timeout: 15_000 })
  await sleep(3000)
  assert.deepEqual([looks.get(v), looks.get(w)], [1, 1])
  told.stop = true
  await telling
})

test('the device that never dials through a relay brings the two back by dialling the other, and only the other dials through it', async (t) => {
  const walls = new Set()
  const r = await device(t, { name: 'Relay', relay: true, lookAgain: [], engine: new FakeEngine() })
  const a = await device(t, { name: 'Phone', lookAgain: [] }, walls, Quick)
  const b = await device(t, { name: 'Laptop', lookAgain: [], engine: new FakeEngine() }, walls, Quick)
  const code = await create(r, 'home')
  await join(a, code)
  await join(b, code)
  // Each looks the mesh up and finds the other, as it would a moment after
  // joining.
  for (const x of [a, b]) for (const session of x.private.topics.values()) await session.refresh()
  await waitFor(() => seen(a, b)?.via && seen(b, a)?.via, { timeout: RELAYED, what: 'the two devices to meet through the relay' })
  const [hi, lo] = b4a.compare(swarmKey(a), swarmKey(b)) > 0 ? [a, b] : [b, a]
  const hex = (x) => b4a.toString(swarmKey(x), 'hex')
  const known = (x, y) => x.private.swarm.peers.has(hex(y))
  const both = () => dials(a, b) + dials(b, a)
  // No waiting for a turn between lookups: the test above has that.
  for (const x of [a, b]) x._lookGap = 0

  // The relay stops pairing them and cuts their connection, which each side
  // drops now instead of once it times out. The one with the larger key
  // dials again a few times, then both let each other go.
  r._relayPairs = () => false
  r.private.relay.sweep()
  for (const [x, y] of [[a, b], [b, a]]) x.private.manager.peers.get(y.id)?.connection?.socket.destroy()
  await waitFor(() => !seen(a, b) && !seen(b, a), { what: 'the connection to end' })
  await stopped(both, { quiet: 7000, timeout: 60_000 })
  await waitFor(() => !known(hi, lo) && !known(lo, hi), { what: 'the swarms to let each other go' })

  // The relay pairs them again. The one with the smaller key looks the mesh
  // up and dials the other, directly, since it never dials through a relay,
  // and in vain. The other dials back, through the relay once its own
  // direct dial fails.
  delete r._relayPairs
  const throughRelay = []
  for (const x of [a, b]) {
    const dht = x.private.swarm.dht
    const ondial = dht.ondial
    dht.ondial = (key, socket, relayed) => {
      if (relayed) throughRelay.push(x.name)
      return ondial(key, socket, relayed)
    }
  }
  const before = dials(lo, hi)
  for (const session of lo.private.topics.values()) await session.refresh()
  await waitFor(() => dials(lo, hi) > before, { what: 'the device with the smaller key to dial' })
  await waitFor(() => seen(a, b)?.via && seen(b, a)?.via, { timeout: RELAYED, what: 'the two devices to meet through the relay again' })
  assert.ok(throughRelay.length > 0)
  assert.deepEqual([...new Set(throughRelay)], [hi.name])
})

test('once two devices reach each other directly again, their next dial goes direct, not through the relay', async (t) => {
  const walls = new Set()
  const r = await device(t, { name: 'Relay', relay: true, engine: new FakeEngine() })
  const a = await device(t, { name: 'Phone' }, walls)
  const b = await device(t, { name: 'Laptop', engine: new FakeEngine() }, walls)
  const code = await create(r, 'home')
  await join(a, code)
  await join(b, code)
  await waitFor(() => seen(a, b)?.via && seen(b, a)?.via, { timeout: RELAYED, what: 'the two devices to meet through the relay' })
  // The one with the larger key dialled through the relay once its direct
  // dial failed, and would go on doing so.
  const [hi, lo] = b4a.compare(swarmKey(a), swarmKey(b)) > 0 ? [a, b] : [b, a]
  const info = () => hi.private.swarm.peers.get(b4a.toString(swarmKey(lo), 'hex'))
  assert.equal(info().forceRelaying, true)

  // The walls come down, as when one of them moves to another network, and
  // the relayed connection drops: they connect directly.
  walls.clear()
  hi.private.manager.peers.get(lo.id).connection.socket.destroy()
  const direct = () => seen(a, b)?.via === null && seen(b, a)?.via === null
  await waitFor(direct, { timeout: RELAYED, what: 'a direct connection' })
  await waitFor(() => info() && !info().forceRelaying, { what: 'the swarm to dial directly first again' })

  // Dropped again, they connect again, and no dial asks for a relay.
  const throughRelay = []
  for (const m of [a, b]) {
    const dht = m.private.swarm.dht
    const ondial = dht.ondial
    dht.ondial = (key, socket, relayed) => {
      if (relayed) throughRelay.push(m.name)
      return ondial(key, socket, relayed)
    }
  }
  const before = hi.private.manager.peers.get(lo.id).connection
  before.socket.destroy()
  await waitFor(() => direct() && hi.private.manager.peers.get(lo.id).connection !== before, { timeout: RELAYED, what: 'the devices to connect again' })
  assert.deepEqual(throughRelay, [])
})

test('a relay\'s proof holds only for the swarm key it signed', () => {
  const relayPair = createKeyPair()
  const swarm = createKeyPair().publicKey
  const other = createKeyPair().publicKey
  const proof = signRelay(relayPair, swarm)
  assert.equal(verifyRelay(relayPair.publicKey, proof, swarm), true)
  assert.equal(verifyRelay(relayPair.publicKey, proof, other), false)
  assert.equal(verifyRelay(createKeyPair().publicKey, proof, swarm), false)
  assert.equal(verifyRelay(relayPair.publicKey, b4a.alloc(64), swarm), false)
  assert.equal(verifyRelay(relayPair.publicKey, proof.subarray(1), swarm), false)
  assert.equal(verifyRelay(b4a.alloc(32), proof, swarm), false)
  assert.equal(verifyRelay(relayPair.publicKey, proof, swarm.subarray(1)), false)
  assert.equal(verifyRelay(null, proof, swarm), false)
  assert.throws(() => signRelay(relayPair, b4a.alloc(31)), TypeError)
})

test('a split never runs through a relay: the device reached through one is no stage and no head', async (t) => {
  const walls = new Set()
  const model = fakeModel()
  const loose = { constraints: { maxStageLatencyMs: 1000 } }
  const chain = (name) => ({ supportsPartial: true, run: async (id, stage, input) => b4a.concat([input, b4a.from(name)]) })
  const r = await device(t, { name: 'Relay', relay: true, transport: tcpTransport, stages: chain('r'), engine: new FakeEngine({ memory: 1200 * MiB, stageKey: 0x11 }) })
  const a = await device(t, { name: 'Head', transport: tcpTransport, scheduler: loose, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) }, walls)
  const b = await device(t, { name: 'Lender', transport: tcpTransport, stages: chain('b'), engine: new FakeEngine({ memory: 1200 * MiB, stageKey: 0x22 }) }, walls)
  const code = await create(r, 'home')
  await join(a, code)
  await join(b, code)
  await waitFor(() => seen(a, b) && seen(b, a) && seen(a, r) && seen(r, b), { timeout: RELAYED, what: 'the devices to meet' })
  assert.deepEqual(seen(a, b).via, { id: r.id, name: 'Relay' })

  // The planner sees the lender as a device for whole requests only.
  const node = a.graph().nodes.find((n) => n.id === b.id)
  assert.equal(node.relayed, true)
  assert.equal(node.head, false)
  assert.equal(node.roles.stage, false)
  assert.equal(a.graph().nodes.find((n) => n.id === r.id).roles.stage, true)
  // No round trip through a relay goes out for others to plan splits with.
  await waitFor(() => Object.hasOwn(a.private.manager.links(), r.id.slice(0, 16)), { what: 'a link to the relay' })
  assert.equal(Object.hasOwn(a.private.manager.links(), b.id.slice(0, 16)), false)
  assert.equal(Object.hasOwn(b.private.manager.links(), a.id.slice(0, 16)), false)

  // The split uses the relay's own device, reached directly...
  const plan = a.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.mode, 'pipeline')
  assert.deepEqual(plan.stages.filter((s) => !s.head).map((s) => s.id), [r.id])
  const { final } = await collect(a.chat({ model: model.id, body: { messages: [{ role: 'user', content: 'hi' }] } }))
  assert.equal(final.route.mode, 'pipeline')
  assert.deepEqual(final.route.stages.map((s) => s.id).sort(), [a.id, r.id].sort())
  // ...and without it there is no split at all.
  assert.equal(a.plan({ model: model.id }, { exclude: [r.id] }).ok, false)

  // The head will not prepare a stage through the relay...
  const stages = [
    { id: b.id, start: 0, end: 4, layers: 4, bytes: 300 * MiB, head: false },
    { id: a.id, start: 4, end: 8, layers: 4, bytes: 400 * MiB, head: true }
  ]
  await assert.rejects(a.pipelines.open(model.id, stages), { code: 'ERR_NOT_CONNECTED' })
  // ...and the lender turns away a head that asks through it.
  const session = newId()
  const refused = new Promise((resolve) => {
    const onframe = (peer, type, json) => {
      if (type !== TYPES.ERROR || json.session !== session) return
      a.private.manager.off('frame', onframe)
      resolve({ peer: peer.id, code: json.code })
    }
    a.private.manager.on('frame', onframe)
  })
  const info = a.engine.info()
  assert.notEqual(a.router.send(b.id, TYPES.STAGE_PREPARE, { session, model: { id: model.id, bytes: 300 * MiB }, engine: { build: info.build, rpc: info.rpc }, budget: 300 * MiB }), null)
  assert.deepEqual(await refused, { peer: b.id, code: 'ERR_NOT_ALLOWED' })
  assert.equal(b.engine.stages.length, 0)

  // A stage chain runs only over direct connections: through the relay's
  // own device, whose link to the lender is direct, with the answer handed
  // back along the route instead of through the relay; never from the head
  // to the lender.
  const through = await a.router.runChain([r.id, b.id], { id: model.id }, b4a.from('in:'))
  assert.equal(b4a.toString(through.output), 'in:rb')
  await assert.rejects(a.router.runChain([b.id], { id: model.id }, b4a.from('in:')), { code: 'ERR_NOT_CONNECTED' })
  await assert.rejects(a.router.runChain([b.id, r.id], { id: model.id }, b4a.from('in:')), { code: 'ERR_NOT_CONNECTED' })
  // An answer handed back along a route goes on only when it came directly:
  // the same frame from the lender, through the relay, goes nowhere.
  const handed = []
  const relayBack = a.router.relay
  a.router.relay = function (peer, ...rest) {
    handed.push(peer.id)
    return relayBack.call(this, peer, ...rest)
  }
  const back = (from, route) => from.router.send(a.id, TYPES.RESULT, { id: newId(), origin: from.id, route, at: 0 }, b4a.from('out'))
  assert.notEqual(back(b, [a.id, b.id]), null)
  assert.notEqual(back(r, [a.id, r.id]), null)
  await waitFor(() => handed.length > 0, { what: 'the direct one to be handed on' })
  await sleep(300)
  assert.deepEqual(handed, [r.id])
})

test('a dial lets no relay through that is not the person\'s own, even one the other side names', async (t) => {
  const stranger = new HyperDHT({ bootstrap: net.bootstrap })
  const server = new HyperDHT({ bootstrap: net.bootstrap, ...WALLED })
  t.after(() => Promise.all([stranger.destroy(), server.destroy()]))
  // A relay that takes anyone, and notes who came.
  const came = new Set()
  const strangers = new RelayServer(stranger, { keyPair: createKeyPair(), admit: (key) => came.add(key) && true, pairs: () => true })
  t.after(() => strangers.close())
  await strangers.listen()
  // A device that cannot be reached directly and names the stranger's relay
  // in its handshake.
  const listener = server.createServer({ relayThrough: strangers.publicKey, holepunch: () => false, shareLocalAddress: false }, (socket) => {
    socket.on('error', () => {})
    socket.on('data', (data) => socket.write(data))
  })
  await listener.listen()

  const dial = async (allow) => {
    const keyPair = createKeyPair()
    const dht = new MeshDHT({ bootstrap: net.bootstrap, keyPair, ...WALLED }, { allow })
    t.after(() => dht.destroy())
    // The lookups this device starts for the relay.
    const target = HyperDHT.hash(strangers.publicKey)
    const findPeer = dht.findPeer
    let lookups = 0
    dht.findPeer = function (key, opts) {
      if (b4a.equals(key, target)) lookups++
      return findPeer.call(this, key, opts)
    }
    const socket = dht.connect(listener.publicKey, { ...NO_PATH })
    socket.on('error', () => {})
    const key = b4a.toString(keyPair.publicKey, 'hex')
    return await new Promise((resolve) => {
      socket.once('open', () => resolve({ open: true, relayed: !!dht.relayOf(socket), socket, key, lookups }))
      socket.once('close', () => resolve({ open: false, key, lookups }))
    })
  }
  // Not the person's own: closed before anything goes through it, never
  // even looked up, and the relay never heard from this device.
  const refused = await dial(() => false)
  assert.equal(refused.open, false)
  assert.equal(refused.lookups, 0)
  assert.equal(came.has(refused.key), false)
  // The same relay, let through: the dial looks it up and works through
  // it. So it was the refusal that stopped the first.
  const allowed = await dial(() => true)
  assert.equal(allowed.open, true)
  assert.equal(allowed.relayed, true)
  assert.ok(allowed.lookups > 0)
  assert.equal(came.has(allowed.key), true)
  allowed.socket.destroy()
})

test('a relay pairs only devices that share a mesh, and holds them to its limits', async (t) => {
  const host = new HyperDHT({ bootstrap: net.bootstrap })
  const one = new HyperDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair(), ...WALLED })
  const two = new HyperDHT({ bootstrap: net.bootstrap, ...WALLED })
  t.after(() => Promise.all([host, one, two].map((d) => d.destroy())))
  let pairs = false
  let admit = true
  // Idle sockets are let go long after these waits end, so only the limit
  // each part checks can close one.
  const server = new RelayServer(host, { keyPair: createKeyPair(), admit: () => admit, pairs: () => pairs, limits: { bytesPerMinute: 64 * 1024, sweep: 50, idle: 60_000 } })
  t.after(() => server.close())
  await server.listen()
  const echo = two.createServer({ holepunch: () => false, shareLocalAddress: false }, (socket) => {
    socket.on('error', () => {})
    socket.on('data', (data) => socket.write(data))
  })
  await echo.listen()
  const dial = () => {
    const socket = one.connect(echo.publicKey, { ...NO_PATH, relayThrough: server.publicKey })
    socket.on('error', () => {})
    return new Promise((resolve) => {
      socket.once('open', () => resolve(socket))
      socket.once('close', () => resolve(null))
    })
  }

  // Two devices that share no mesh: nothing goes through.
  assert.equal(await dial(), null)
  await waitFor(() => server.sessions.size === 0, { what: 'the refused pairing to close' })

  // Paired, the bytes go through, and past the limit the relay lets go.
  pairs = true
  const socket = await dial()
  assert.ok(socket)
  assert.equal(server.links, 1)
  socket.write(b4a.alloc(1024, 1))
  await new Promise((resolve) => socket.once('data', resolve))
  const closed = new Promise((resolve) => socket.once('close', resolve))
  for (let i = 0; i < 128; i++) socket.write(b4a.alloc(1024, 2))
  await waitFor(() => server.links === 0, { what: 'the relay to let go past the limit' })
  socket.destroy()
  await closed

  // A device that waits on more pairings than hyperdht ever asks for.
  const raw = one.connect(server.publicKey)
  raw.on('error', () => {})
  await new Promise((resolve) => raw.once('open', resolve))
  await waitFor(() => server.sessions.size === 1, { what: 'the relay to take the socket' })
  const client = relay.Client.from(raw, { id: raw.publicKey })
  for (let i = 0; i <= RELAY_LIMITS.pending; i++) client.pair(true, relay.token(), one.createRawStream()).on('error', () => {}).on('data', () => {})
  await waitFor(() => server.sessions.size === 0, { what: 'the relay to close a socket with too many pairings' })

  // One that is no longer the person's own is let go too.
  const again = one.connect(server.publicKey)
  again.on('error', () => {})
  await new Promise((resolve) => again.once('open', resolve))
  await waitFor(() => server.sessions.size === 1, { what: 'the relay to take the socket' })
  admit = false
  await waitFor(() => server.sessions.size === 0, { what: 'the relay to let go of a device that left' })
  // And it is turned away when it comes back: no socket, ever.
  const back = one.connect(server.publicKey)
  back.on('error', () => {})
  const opened = await new Promise((resolve) => {
    back.once('open', () => resolve(true))
    back.once('close', () => resolve(false))
    setTimeout(() => resolve(false), 3000)
  })
  back.destroy()
  assert.equal(opened, false)
  assert.equal(server.sessions.size, 0)
})

test('a relay checks each pairing on its own, one with a token used before too', async (t) => {
  const host = new HyperDHT({ bootstrap: net.bootstrap })
  const nodes = [0, 1, 2, 3].map(() => new HyperDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair() }))
  t.after(() => Promise.all([host, ...nodes].map((d) => d.destroy())))
  const keys = nodes.map((d) => b4a.toString(d.defaultKeyPair.publicKey, 'hex'))
  // The first two share a mesh. The last two share none, with each other
  // or the first two.
  const server = new RelayServer(host, { keyPair: createKeyPair(), admit: () => true, pairs: (a, b) => together(a, b) === together(keys[0], keys[1]) })
  t.after(() => server.close())
  await server.listen()
  const ends = await Promise.all(nodes.map(async (dht) => {
    const socket = dht.connect(server.publicKey)
    socket.on('error', () => {})
    await new Promise((resolve) => socket.once('open', resolve))
    return { dht, client: relay.Client.from(socket, { id: socket.publicKey }) }
  }))
  await waitFor(() => server.sessions.size === 4, { what: 'the relay to take the four sockets' })
  const pair = (end, isInitiator, token) => end.client.pair(isInitiator, token, end.dht.createRawStream()).on('error', () => {}).on('data', () => {})
  const token = relay.token()
  pair(ends[0], true, token)
  pair(ends[1], false, token)
  await waitFor(() => server.pairsNow().length === 1, { what: 'the first pairing' })
  assert.deepEqual(server.pairsNow()[0].slice().sort(), [keys[0], keys[1]].sort())
  // The same token between the two that share no mesh: turned away, with
  // everything that used the token, and never relayed for.
  let linked = false
  const check = setInterval(() => { linked ||= server.pairsNow().some(([a, b]) => together(a, b) === together(keys[2], keys[3])) }, 1)
  t.after(() => clearInterval(check))
  pair(ends[2], true, token)
  pair(ends[3], false, token)
  await waitFor(() => server.sessions.size === 0, { what: 'the relay to close every socket that used the token' })
  clearInterval(check)
  assert.equal(linked, false)
  assert.deepEqual(server.pairsNow(), [])
})

test('a relay holds each device to its share of sockets and connections, so a few devices cannot take them all', async (t) => {
  const host = new HyperDHT({ bootstrap: net.bootstrap })
  const nodes = [0, 1, 2, 3, 4].map(() => new HyperDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair() }))
  t.after(() => Promise.all([host, ...nodes].map((d) => d.destroy())))
  const keys = nodes.map((d) => b4a.toString(d.defaultKeyPair.publicKey, 'hex'))
  const relayWith = async (limits) => {
    const server = new RelayServer(host, { keyPair: createKeyPair(), admit: () => true, pairs: () => true, limits: { sweep: 50, ...limits } })
    t.after(() => server.close())
    await server.listen()
    return server
  }

  // Relay sockets: two from one device at once, and three in all.
  let server = await relayWith({ sessions: 3, perDevice: 2 })
  const first = [await relaySocket(nodes[0], server), await relaySocket(nodes[0], server)]
  assert.ok(first[0] && first[1])
  await waitFor(() => server.sessions.size === 2, { what: 'the relay to take two sockets' })
  assert.equal(await relaySocket(nodes[0], server), null)
  assert.ok(await relaySocket(nodes[1], server))
  await waitFor(() => server.sessions.size === 3, { what: 'the relay to take a third device\'s socket' })
  assert.equal(await relaySocket(nodes[2], server), null)
  assert.equal(server.sessions.size, 3)
  // One closes, and another device gets in.
  first[0].socket.destroy()
  await waitFor(() => server.sessions.size === 2, { what: 'the relay to let the socket go' })
  assert.ok(await relaySocket(nodes[2], server))
  await server.close()

  // Connections: two for one device at once. Two devices of a member that
  // pair with each other again and again cannot take every one.
  server = await relayWith({ links: 3, linksPerDevice: 2 })
  const ones = []
  const twos = []
  for (let i = 0; i < 3; i++) {
    ones.push(await relaySocket(nodes[0], server))
    twos.push(await relaySocket(nodes[1], server))
  }
  await waitFor(() => server.sessions.size === 6, { what: 'the relay to take six sockets' })
  pairUp(ones[0], twos[0])
  pairUp(ones[1], twos[1])
  await waitFor(() => server.pairsNow().length === 2, { what: 'two connections' })
  pairUp(ones[2], twos[2])
  await waitFor(() => server.sessions.size === 4, { what: 'the relay to turn away a third connection of the same two devices' })
  assert.equal(server.pairsNow().length, 2)
  // Two other devices of the person's still get theirs.
  const three = await relaySocket(nodes[2], server)
  const four = await relaySocket(nodes[3], server)
  await waitFor(() => server.sessions.size === 6, { what: 'the relay to take the other two devices\' sockets' })
  pairUp(three, four)
  await waitFor(() => server.pairsNow().some((pair) => together(...pair) === together(keys[2], keys[3])), { what: 'the other two devices\' connection' })
  assert.equal(server.links, 3)
  // Past the connections in all, the next one is turned away.
  const five = await relaySocket(nodes[4], server)
  const six = await relaySocket(nodes[3], server)
  await waitFor(() => server.sessions.size === 8, { what: 'the relay to take two more sockets' })
  pairUp(five, six)
  await waitFor(() => server.sessions.size === 6, { what: 'the relay to turn away a connection past all it relays' })
  assert.equal(server.links, 3)
})

test('a relay lets go of sockets that relay nothing or pair more than hyperdht does, and forgets pairings that ended', async (t) => {
  const host = new HyperDHT({ bootstrap: net.bootstrap })
  const nodes = [0, 1, 2, 3].map(() => new HyperDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair() }))
  t.after(() => Promise.all([host, ...nodes].map((d) => d.destroy())))
  const keys = nodes.map((d) => b4a.toString(d.defaultKeyPair.publicKey, 'hex'))
  let share = true
  const relayWith = async (limits) => {
    const server = new RelayServer(host, { keyPair: createKeyPair(), admit: () => true, pairs: () => share, limits: { sweep: 50, ...limits } })
    t.after(() => server.close())
    await server.listen()
    return server
  }

  // A socket that relays nothing is let go after a while, and so is one
  // that waits on a pairing no other side comes for. One that relays stays.
  let server = await relayWith({ idle: 1500 })
  pairUp(await relaySocket(nodes[2], server), await relaySocket(nodes[3], server))
  await waitFor(() => server.pairsNow().length === 1, { what: 'a connection' })
  assert.ok(await relaySocket(nodes[0], server))
  const waiting = await relaySocket(nodes[1], server)
  waiting.client.pair(true, relay.token(), nodes[1].createRawStream()).on('error', () => {})
  await waitFor(() => server.sessions.size === 4, { what: 'the relay to take the sockets that relay nothing' })
  await waitFor(() => server.sessions.size === 2, { what: 'the relay to let go of the sockets that relay nothing' })
  await sleep(2000)
  assert.deepEqual([...server.sessions].map((entry) => entry.key).sort(), [keys[2], keys[3]].sort())
  assert.equal(server.pairsNow().length, 1)
  await server.close()

  // A pairing that ended is forgotten, its token too. A socket that pairs
  // more often than hyperdht ever does is let go.
  server = await relayWith({ pairings: 2 })
  const a = await relaySocket(nodes[0], server)
  const b = await relaySocket(nodes[1], server)
  await waitFor(() => server.sessions.size === 2, { what: 'the relay to take two sockets' })
  for (let i = 0; i < 2; i++) {
    const token = pairUp(a, b)
    await waitFor(() => server.pairsNow().length === 1, { what: 'the pairing' })
    a.client.unpair(token)
    await waitFor(() => server.pairings.size === 0, { what: 'the relay to forget a pairing that ended' })
    assert.deepEqual(server.pairsNow(), [])
    assert.deepEqual([...server.sessions].map((entry) => entry.tokens.size), [0, 0])
  }
  pairUp(a, b)
  await waitFor(() => server.sessions.size === 0, { what: 'the relay to let go of sockets past their pairings' })
  await server.close()

  // Two devices that no longer share a mesh are let go at the next check.
  server = await relayWith({})
  pairUp(await relaySocket(nodes[0], server), await relaySocket(nodes[1], server))
  await waitFor(() => server.pairsNow().length === 1, { what: 'the pairing' })
  share = false
  await waitFor(() => server.sessions.size === 0, { what: 'the relay to let go of two devices that no longer share a mesh' })
  assert.deepEqual(server.pairsNow(), [])
})

test('a relay with no sockets sets no timer, so it never wakes the device for nothing', async (t) => {
  const host = new HyperDHT({ bootstrap: net.bootstrap })
  const one = new HyperDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair() })
  t.after(() => Promise.all([host, one].map((d) => d.destroy())))
  const server = new RelayServer(host, { keyPair: createKeyPair(), admit: () => true, pairs: () => true, limits: { sweep: 50, idle: 60_000 } })
  t.after(() => server.close())
  await server.listen()
  assert.equal(server.listening, true)
  assert.equal(server.timer, null)
  // A socket comes: the relay looks over it on the sweep, as before.
  const end = await relaySocket(one, server)
  assert.ok(end)
  await waitFor(() => server.sessions.size === 1, { what: 'the relay to take the socket' })
  assert.notEqual(server.timer, null)
  // It goes: the sweep stops with it.
  end.socket.destroy()
  await waitFor(() => server.sessions.size === 0, { what: 'the relay to let the socket go' })
  assert.equal(server.timer, null)
  await server.close()
  assert.equal(server.timer, null)
})

test('a connection to the relay\'s own device is direct, even one made while a relay socket to it is open', async (t) => {
  const host = new HyperDHT({ bootstrap: net.bootstrap })
  const two = new HyperDHT({ bootstrap: net.bootstrap, ...WALLED })
  const one = new MeshDHT({ bootstrap: net.bootstrap, keyPair: createKeyPair(), ...WALLED }, { allow: () => true })
  t.after(() => Promise.all([host, two, one].map((d) => d.destroy())))
  const server = new RelayServer(host, { keyPair: createKeyPair(), admit: () => true, pairs: () => true })
  t.after(() => server.close())
  await server.listen()
  const echo = (socket) => {
    socket.on('error', () => {})
    socket.on('data', (data) => socket.write(data))
  }
  // The relay's device takes connections of its own on the same DHT node,
  // as its swarm does.
  const own = host.createServer(echo)
  await own.listen()
  const far = two.createServer({ holepunch: () => false, shareLocalAddress: false }, echo)
  await far.listen()
  const open = (key, opts) => {
    const socket = one.connect(key, opts)
    socket.on('error', () => {})
    return new Promise((resolve) => {
      socket.once('open', () => resolve(socket))
      socket.once('close', () => resolve(null))
    })
  }
  const rkey = b4a.toString(server.publicKey, 'hex')
  const relayed = await open(far.publicKey, { ...NO_PATH, relayThrough: server.publicKey })
  assert.ok(relayed)
  assert.equal(one.relaySockets.size, 1)
  assert.equal(one.relayOf(relayed)?.key, rkey)
  // While the relay socket is open, a direct connection to the relay's own
  // device: from the same UDX socket, to the same address.
  const direct = await open(host.defaultKeyPair.publicKey, {})
  assert.ok(direct)
  const [r] = one.relaySockets
  assert.equal(direct.rawStream.socket, r.rawStream.socket)
  assert.deepEqual([direct.rawStream.remoteHost, direct.rawStream.remotePort], [r.rawStream.remoteHost, r.rawStream.remotePort])
  assert.equal(one.relayOf(direct), null)
  // So the device reads as reached directly, whatever its advert says.
  const manager = new PeerManager({ scope: 'private', keyPair: createKeyPair(), relayOf: (socket) => one.relayOf(socket) })
  t.after(() => manager.close())
  const conns = [direct, relayed].map((socket) => {
    const conn = new Connection(manager, socket)
    clearTimeout(conn.helloTimer)
    return conn
  })
  assert.equal(conns[0].relay, null)
  assert.equal(conns[1].relay, rkey)
  for (const socket of [direct, relayed]) socket.destroy()
})

test('a connection is relayed until hyperdht moves it onto a direct path, and direct ones come first', (t) => {
  const manager = new PeerManager({ scope: 'private', keyPair: createKeyPair(), relayOf: (socket) => socket.relayed })
  t.after(() => manager.close())
  const via = { key: 'ab'.repeat(32), host: '10.0.0.4', port: 4000 }
  const socket = (relayed) => ({ rawStream: { remoteHost: relayed ? relayed.host : '10.0.0.9', remotePort: relayed ? relayed.port : 5000 }, relayed, on () {}, once () {}, destroy () {} })
  const connection = (relayed, rtt) => {
    const conn = new Connection(manager, socket(relayed))
    clearTimeout(conn.helloTimer)
    conn.opened = true
    conn.rtt = rtt
    return conn
  }
  const conn = connection(via, 5)
  assert.equal(conn.relay, via.key)
  // Moved onto a direct path: direct from then on.
  conn.socket.rawStream.remoteHost = '192.168.1.7'
  assert.equal(conn.relay, null)
  conn.socket.rawStream.remoteHost = via.host
  assert.equal(conn.relay, null)
  // A device's direct connection is used before a relayed one, however
  // much faster the relayed one is.
  const peer = new Peer('cd'.repeat(32), 'private')
  const relayed = connection(via, 5)
  const direct = connection(null, 80)
  peer.connections.add(relayed)
  peer.connections.add(direct)
  assert.equal(peer.connection, direct)
  direct.closed = true
  assert.equal(peer.connection, relayed)
  // A hook that throws counts as no relay.
  const broken = new PeerManager({ scope: 'private', keyPair: createKeyPair(), relayOf: () => { throw new Error('no') } })
  t.after(() => broken.close())
  assert.equal(broken.relayAt(socket(via)), null)
})

test('a relayed connection is never closed for want of an answer, even through a relay on the local network', async (t) => {
  const manager = new PeerManager({ scope: 'private', keyPair: createKeyPair(), relayOf: (socket) => socket.relayed, answerTimeout: 30 })
  t.after(() => manager.close())
  const via = { key: 'ab'.repeat(32), host: '192.168.1.4', port: 4000 }
  const unanswered = []
  manager.on('unanswered', (conn) => unanswered.push(conn))
  const dialled = (relayed) => {
    const socket = { rawStream: { remoteHost: '192.168.1.4', remotePort: 4000, packetsReceived: 0 }, relayed, isInitiator: true, on () {}, once () {}, off () {}, destroy () {} }
    const conn = new Connection(manager, socket, { closeSocket: true })
    clearTimeout(conn.helloTimer)
    conn.watchAnswer()
    return conn
  }
  const relayed = dialled(via)
  const direct = dialled(null)
  assert.equal(relayed.answerTimer, null)
  assert.notEqual(direct.answerTimer, null)
  await waitFor(() => direct.closed, { what: 'the direct one to close' })
  assert.deepEqual(unanswered, [direct])
  assert.equal(relayed.closed, false)
  relayed.destroy()
})

test('a device relays only once it knows it is a desktop or laptop, and stops if it turns out to be a phone', async (t) => {
  const engine = new UnsureEngine()
  const r = await device(t, { name: 'Relay', relay: true, engine })
  await create(r, 'home')
  // It cannot tell what it is yet: it does not relay, and offers no relay.
  // (Booleans: a failed check on the relay itself would print all of it.)
  assert.equal(r.local, null)
  assert.equal(!!r.private.relay, false)
  assert.equal(r._advert('private').relay, undefined)
  assert.deepEqual(r.status().relay, { on: true, serving: false, devices: 0, connections: 0 })
  // A laptop: it relays from the next time it reads what it is.
  engine.platform = 'darwin-arm64'
  await r._refreshCapabilities()
  await waitFor(() => r.private.relay?.listening, { what: 'the relay to start' })
  assert.equal(r._advert('private').relay.key, relayKey(r))
  // A phone after all: it stops, and offers no relay.
  engine.platform = 'ios-arm64'
  await r._refreshCapabilities()
  assert.equal(!!r.private.relay, false)
  assert.equal(r._advert('private').relay, undefined)
  assert.equal(r.status().relay.serving, false)
})

test('a Node mesh relays when relay is left out or true, and only then', { skip: process.platform === 'win32' && 'the fake llama.cpp programs are shell scripts' }, async (t) => {
  const { dir, cleanup } = await tempDir('relay-option')
  t.after(cleanup)
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const relays = async (options) => {
    const node = await createNodeMesh({
      dir: path.join(dir, randomBytes(4).toString('hex')),
      llama: { binDir },
      http: false,
      hf: { fetch: async () => { throw new Error('No network in this test') } },
      network: false,
      lan: false,
      bootstrap: net.bootstrap,
      ...options
    })
    try {
      return node.mesh.status().relay.on
    } finally {
      await node.close()
    }
  }
  assert.equal(await relays({}), true)
  assert.equal(await relays({ relay: undefined }), true)
  assert.equal(await relays({ relay: true }), true)
  for (const relay of [false, null, 0, '', 'true', 1]) assert.equal(await relays({ relay }), false, String(relay))
})

test('adverts carry a relay only from the person\'s own devices, and never from a phone', () => {
  const key = 'ab'.repeat(32)
  const proof = 'cd'.repeat(64)
  const base = { v: 1, platform: 'darwin-arm64', relay: { key, proof, reach: ['0123456789abcdef', '0123456789abcdef', 'nothex', 'fedcba9876543210', 7] } }
  assert.deepEqual(validateAdvert(base, { scope: 'private' }).relay, { key, proof, reach: ['0123456789abcdef', 'fedcba9876543210'] })
  assert.equal(validateAdvert(base, { scope: 'public' }).relay, undefined)
  assert.equal(validateAdvert({ ...base, platform: 'ios-arm64' }, { scope: 'private' }).relay, undefined)
  assert.equal(validateAdvert({ ...base, platform: 'android-arm64' }, { scope: 'private' }).relay, undefined)
  assert.equal(validateAdvert({ ...base, relay: { key: 'xyz', proof } }, { scope: 'private' }).relay, undefined)
  assert.deepEqual(validateAdvert({ ...base, relay: { key, proof } }, { scope: 'private' }).relay, { key, proof, reach: [] })
  // No proof that the relay is the device's own, no relay.
  for (const bad of [undefined, '', 'cd'.repeat(63), 'CD'.repeat(64), 'zz'.repeat(64), 7]) {
    assert.equal(validateAdvert({ ...base, relay: { key, proof: bad } }, { scope: 'private' }).relay, undefined)
  }
  const many = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(16, '0'))
  assert.equal(validateAdvert({ ...base, relay: { key, proof, reach: many } }, { scope: 'private' }).relay.reach.length, 64)
  // Nor from a device that names no platform, or one that is not known.
  for (const platform of [undefined, 'unknown', '', 'Darwin arm64', 7]) {
    assert.equal(validateAdvert({ ...base, platform }, { scope: 'private' }).relay, undefined)
  }
  for (const platform of ['darwin-arm64', 'linux-x64', 'win32-x64', 'iosx-arm64']) assert.equal(canRelay(platform), true, platform)
  for (const platform of ['ios-arm64', 'android-arm64', 'android', 'unknown', '', undefined, null, 7]) assert.equal(canRelay(platform), false, String(platform))
})
