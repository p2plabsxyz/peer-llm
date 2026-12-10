// The peer manager over direct encrypted connections in memory: hellos,
// membership, adverts, round trips, and connections that go wrong.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { PeerManager, MEMBERS } from '../lib/peer-manager.js'
import { createKeyPair, createSecret, deriveMesh, randomBytes } from '../lib/secret.js'
import { TYPES, PROTOCOL, encodeFrame } from '../lib/protocol.js'
import { pair, waitFor, sleep, holdEachTest } from './helpers/net.js'

const require = createRequire(import.meta.url)

// Leaving a mesh waits on a timer that holds nothing: see holdEachTest.
holdEachTest()
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const Protomux = require('protomux')
const c = require('compact-encoding')
const b4a = require('b4a')

function meshOf (secret = createSecret()) {
  const { id, tokenKey } = deriveMesh(secret)
  return { id, tokenKey }
}

function advert (name) {
  return { v: 1, name, memory: { total: 8e9, free: 4e9, budget: 2e9 }, roles: { delegate: true, stage: true }, ts: Date.now() }
}

function manager (t, { scope = 'private', meshes = [], name = 'node', ...opts } = {}) {
  const m = new PeerManager({ scope, keyPair: createKeyPair(), meshes: () => meshes, app: 'test-app', advert: () => advert(name), ...opts })
  t.after(() => m.close())
  return m
}

test('devices in one mesh connect, exchange adverts and measure the round trip', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared], name: 'A' })
  const b = manager(t, { meshes: [shared, meshOf()], name: 'B' })
  const link = pair(a, b)
  t.after(() => link.destroy())

  await waitFor(() => a.peers.get(b.id)?.advert && b.peers.get(a.id)?.advert && a.peers.get(b.id).rtt !== null, { what: 'adverts and a round trip' })
  const peer = a.peers.get(b.id)
  assert.equal(peer.scope, 'private')
  assert.equal(peer.advert.name, 'B')
  assert.equal(peer.app, 'test-app')
  // Only the mesh both are in, never the other one b is in.
  assert.deepEqual([...peer.meshes], [shared.id])
  assert.ok(peer.rtt >= 0)
  assert.equal(peer.lan, false)
  assert.equal(b.peers.get(a.id).advert.name, 'A')
  assert.deepEqual(Object.keys(a.links()), [b.id.slice(0, 16)])
})

test('a device with a token for another mesh, or none, is turned away on both sides', async (t) => {
  const a = manager(t, { meshes: [meshOf()] })
  const other = manager(t, { meshes: [meshOf()] })
  const none = manager(t, { meshes: [] })
  const one = pair(a, other)
  const two = pair(a, none)

  await waitFor(() => one.left.destroyed && one.right.destroyed && two.left.destroyed && two.right.destroyed, { what: 'the sockets to close' })
  await waitFor(() => a.connections.size === 0 && other.connections.size === 0 && none.connections.size === 0)
  assert.equal(a.peers.size, 0)
  assert.equal(other.peers.size, 0)
  assert.equal(none.peers.size, 0)
})

test('a hello copied from another connection does not pass', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  // Eve is in the mesh too, so a tells her who it is.
  const eve = manager(t, { meshes: [shared] })

  // Eve keeps the HELLO a sends her...
  let captured = null
  eve.verify = (hello) => { captured = hello; return null }
  pair(a, eve)
  await waitFor(() => captured, { what: 'the hello' })
  assert.equal(captured.node, a.id)

  // ...and shows it to b as her own: it is bound to the other connection.
  delete eve.verify
  eve.identity = () => captured
  const link = pair(eve, b)
  await waitFor(() => link.right.destroyed, { what: 'b to close it' })
  assert.equal(b.peers.size, 0)
})

test('a device that proves no mesh in common never learns who this one is', async (t) => {
  const a = manager(t, { meshes: [meshOf()] })
  const left = new NoiseSecretStream(true)
  const right = new NoiseSecretStream(false)
  left.rawStream.pipe(right.rawStream).pipe(left.rawStream)
  left.on('error', () => {})
  right.on('error', () => {})
  a.attach(left)
  // An outsider with the topic and no code: it opens the channel with
  // tokens that look real, and keeps whatever comes.
  await right.opened
  const seen = []
  const channel = Protomux.from(right).createChannel({
    protocol: PROTOCOL,
    handshake: c.raw,
    messages: [{ encoding: c.raw, onmessage: (frame) => seen.push(frame) }],
    onopen: (raw) => seen.push(raw)
  })
  channel.open(b4a.from(JSON.stringify({ v: 2, tokens: Array.from({ length: 4 }, () => b4a.toString(randomBytes(32), 'hex')) })))
  await waitFor(() => right.destroyed, { what: 'a to close it' })
  // Its open message holds tokens only, and no frame came after it.
  assert.equal(seen.length, 1)
  const hello = JSON.parse(b4a.toString(seen[0]))
  assert.deepEqual(Object.keys(hello).sort(), ['tokens', 'v'])
  for (const frame of seen) assert.ok(!b4a.toString(frame).includes(a.id))
  assert.equal(a.peers.size, 0)
})

test('the open message says nothing of who sends it; the HELLO after it does, once', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  const opens = []
  const hellos = []
  const check = b.check.bind(b)
  const verify = b.verify.bind(b)
  b.check = (hello, socket) => { opens.push(hello); return check(hello, socket) }
  b.verify = (hello, socket, checked) => { hellos.push(hello); return verify(hello, socket, checked) }
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => b.peers.get(a.id)?.advert, { what: 'a to connect' })
  assert.deepEqual(Object.keys(opens[0]).sort(), ['tokens', 'v'])
  assert.equal(opens[0].v, 2)
  assert.equal(opens[0].tokens.length, 4)
  assert.equal(hellos.length, 1)
  assert.deepEqual(Object.keys(hellos[0]).sort(), ['app', 'at', 'node', 'sig'])
  assert.equal(hellos[0].node, a.id)
  // A second HELLO on the open connection is just an unknown frame.
  link.connA.send(TYPES.HELLO, a.identity(link.left))
  await sleep(50)
  assert.equal(hellos.length, 1)
  assert.equal(b.peers.get(a.id).connections.size, 1)
})

test('a HELLO that is too large, or not the first frame, closes the connection', async (t) => {
  const own = PeerManager.prototype.identity
  const shared = meshOf()
  const big = manager(t, { meshes: [shared] })
  big.identity = (socket) => ({ ...own.call(big, socket), pad: 'x'.repeat(9000) })
  const late = manager(t, { meshes: [shared] })
  for (const m of [big, late]) {
    const b = manager(t, { meshes: [shared] })
    const link = pair(m, b)
    if (m === late) {
      const send = link.connA.send.bind(link.connA)
      link.connA.send = (type, json, raw) => {
        if (type === TYPES.HELLO) send(TYPES.PING, { seq: 1 })
        return send(type, json, raw)
      }
    }
    await waitFor(() => link.right.destroyed, { what: 'b to close it' })
    assert.equal(b.peers.size, 0)
  }
})

test('on the public mesh no tokens are needed, and names and stage roles stay off', async (t) => {
  const a = manager(t, { scope: 'public', name: 'Alice' })
  const b = manager(t, { scope: 'public', name: 'Bob' })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id)?.advert && b.peers.get(a.id)?.advert)
  const advertA = b.peers.get(a.id).advert
  assert.equal(advertA.name, '')
  assert.equal(advertA.roles.stage, false)
  assert.equal(advertA.roles.delegate, true)
})

test('a connection that closes during the hello leaves nothing behind', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  const events = []
  for (const event of ['peer-add', 'peer-remove', 'connection-close']) a.on(event, () => events.push(event))

  // Before the encrypted handshake is done...
  const early = pair(a, b)
  early.left.destroy()
  // ...and after it, with the hellos on their way.
  const late = pair(a, b)
  await late.left.opened
  late.left.destroy()

  await waitFor(() => a.connections.size === 0 && b.connections.size === 0, { what: 'every connection to go' })
  assert.equal(a.peers.size, 0)
  assert.equal(b.peers.size, 0)
  for (const conn of [early.connA, early.connB, late.connA, late.connB]) {
    assert.equal(conn.closed, true)
    assert.equal(conn.helloTimer, null)
  }
  // Nothing was added, so nothing is removed or reported closed.
  assert.ok(!events.includes('peer-remove') || events.includes('peer-add'))
})

test('meshes joined after connecting are proven on the open connection, the newest proof winning', async (t) => {
  const one = meshOf()
  const two = meshOf()
  const meshesA = [one]
  const meshesB = [one]
  const a = manager(t, { meshes: meshesA })
  const b = manager(t, { meshes: meshesB })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id) && b.peers.get(a.id))
  const seen = (m, other) => [...(m.peers.get(other.id)?.meshes || [])].sort()
  assert.deepEqual(seen(a, b), [one.id])

  // a joins the second mesh; b is not in it, so nothing changes.
  meshesA.push(two)
  a.announceMeshes()
  await sleep(30)
  assert.deepEqual(seen(b, a), [one.id])
  // b joins it too and says so: each sees the other in both.
  meshesB.push(two)
  b.announceMeshes()
  await waitFor(() => seen(a, b).length === 2 && seen(b, a).length === 2, { what: 'both meshes on both sides' })
  assert.deepEqual(seen(a, b), [one.id, two.id].sort())

  // A proof older than the one counted changes nothing...
  const conn = b.peers.get(a.id).connection
  conn.send(MEMBERS, { tokens: [], at: 1 })
  await sleep(30)
  assert.deepEqual(seen(a, b), [one.id, two.id].sort())
  // ...a newer one with nothing in common ends the connection.
  const removed = new Promise((resolve) => a.once('peer-remove', (peer, err) => resolve(err)))
  conn.send(MEMBERS, { tokens: [], at: b.meshesAt + 1 })
  assert.equal((await removed).message, 'No mesh in common')
})

test('leaving a mesh drops the peers only it was shared with, and tells the rest', async (t) => {
  const one = meshOf()
  const two = meshOf()
  const meshesA = [one, two]
  const a = manager(t, { meshes: meshesA })
  const b = manager(t, { meshes: [one, two] })
  const c = manager(t, { meshes: [two] })
  const ab = pair(a, b)
  const ac = pair(a, c)
  t.after(() => { ab.destroy(); ac.destroy() })
  await waitFor(() => a.peers.size === 2 && b.peers.get(a.id) && c.peers.get(a.id))

  meshesA.splice(1, 1)
  const gone = new Promise((resolve) => c.once('peer-remove', (peer, err) => resolve(err)))
  await a.announceMeshes()
  // c heard that a left, not only that it went away: it does not keep it
  // as an offline device of the mesh.
  assert.equal((await gone)?.code, 'ERR_NO_MESH_IN_COMMON')
  assert.deepEqual([...a.peers.keys()], [b.id])
  await waitFor(() => b.peers.get(a.id).meshes.size === 1, { what: 'b to hear it' })
  assert.deepEqual([...b.peers.get(a.id).meshes], [one.id])
})

test('membership frames on the public mesh are ignored', async (t) => {
  const a = manager(t, { scope: 'public' })
  const b = manager(t, { scope: 'public' })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id) && b.peers.get(a.id))
  b.peers.get(a.id).connection.send(MEMBERS, { tokens: [], at: Date.now() * 2, ask: true })
  a.announceMeshes()
  await sleep(30)
  assert.equal(a.peers.size, 1)
  assert.equal(b.peers.size, 1)
})

test('a socket that never says hello is closed after the hello timeout', async (t) => {
  const a = manager(t, { meshes: [meshOf()], helloTimeout: 150 })
  const left = new NoiseSecretStream(true)
  const right = new NoiseSecretStream(false)
  left.rawStream.pipe(right.rawStream).pipe(left.rawStream)
  left.on('error', () => {})
  right.on('error', () => {})
  t.after(() => right.destroy())
  // The other end speaks Noise but not peer-llm.
  a.attach(left)
  const started = Date.now()
  await waitFor(() => left.destroyed, { timeout: 3000, what: 'the socket to close' })
  assert.ok(Date.now() - started >= 100)
  assert.equal(a.connections.size, 0)
})

test('connections that prove nothing cannot keep a device of the mesh out', async (t) => {
  const shared = meshOf()
  // Room for 4 connections, and a long time to say hello.
  const a = manager(t, { meshes: [shared], maxPeers: 2, helloTimeout: 30_000 })
  const refused = []
  a.on('refused', (why) => refused.push(why))
  // Whoever can dial this device opens every one of them and says nothing
  // more, again and again: no code is needed for that.
  const silent = []
  const dial = () => {
    const left = new NoiseSecretStream(true)
    const right = new NoiseSecretStream(false)
    left.rawStream.pipe(right.rawStream).pipe(left.rawStream)
    left.on('error', () => {})
    right.on('error', () => {})
    t.after(() => { left.destroy(); right.destroy() })
    const conn = a.attach(left)
    silent.push({ left, conn })
    return conn
  }
  for (let i = 0; i < 4; i++) assert.ok(dial())
  assert.equal(a.connections.size, 4)
  // A device with the code still gets in: the one waiting longest without
  // a word makes room for it.
  const b = manager(t, { meshes: [shared], name: 'B' })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id)?.advert, { what: 'the device of the mesh to connect' })
  assert.equal(silent[0].conn.closed, true)
  assert.equal(a.connections.size, 4)
  // And more of the silent ones only push each other out, never the device
  // that proved it is in the mesh.
  for (let i = 0; i < 20; i++) assert.ok(dial())
  assert.equal(a.connections.size, 4)
  assert.equal(a.peers.get(b.id)?.connections.size, 1)
  assert.equal(link.connA.closed, false)
  assert.deepEqual(refused, [])
  // Full of connections that proved who they are, a new one is turned away
  // as before: none of them is dropped for it.
  const full = manager(t, { meshes: [shared], maxPeers: 1 })
  full.on('refused', (why) => refused.push(why))
  const c = manager(t, { meshes: [shared], name: 'C' })
  const internet = pair(full, c)
  const lan = pair(full, c, { lan: true })
  t.after(() => { internet.destroy(); lan.destroy() })
  await waitFor(() => full.peers.get(c.id)?.connections.size === 2, { what: 'both connections of one device' })
  const late = pair(full, manager(t, { meshes: [shared], name: 'D' }))
  t.after(() => late.destroy())
  assert.equal(late.connA, null)
  assert.deepEqual(refused, ['too-many-connections'])
  assert.equal(full.peers.get(c.id).connections.size, 2)
})

test('a dialled connection on the local network that hears nothing back closes long before the hello timeout', async (t) => {
  const a = manager(t, { meshes: [meshOf()], answerTimeout: 100 })
  // Sockets as hyperdht hands them over, with UDX under them saying where
  // the other end is and how much came from there. That end speaks Noise
  // but never answers.
  const socket = (isInitiator, remoteHost, packetsReceived = 0) => {
    const left = new NoiseSecretStream(isInitiator)
    const right = new NoiseSecretStream(!isInitiator)
    left.rawStream.pipe(right.rawStream).pipe(left.rawStream)
    left.on('error', () => {})
    right.on('error', () => {})
    t.after(() => {
      left.destroy()
      right.destroy()
    })
    Object.assign(left.rawStream, { remoteHost, packetsReceived })
    return left
  }
  const unanswered = []
  a.on('unanswered', (conn) => unanswered.push(conn))
  const started = Date.now()
  const dead = a.attach(socket(true, '10.0.0.7'))
  // Acks came back; the hello may still be on its way.
  const answered = a.attach(socket(true, '192.168.1.20', 3))
  // Off the local network a second of silence says nothing.
  const remote = a.attach(socket(true, '203.0.113.9'))
  // Dialled by the other side, which only does so once it hears from here.
  const incoming = a.attach(socket(false, '10.0.0.8'))
  // On a swarm the app shares, the socket is not this manager's to close.
  const shared = a.attach(socket(true, '10.0.0.9'), { closeSocket: false })

  await waitFor(() => dead.closed, { timeout: 3000, what: 'the unanswered connection to close' })
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual(unanswered, [dead])
  assert.equal(dead.socket.destroying, true)
  await sleep(200)
  for (const conn of [answered, remote, incoming, shared]) assert.equal(conn.closed, false)
  assert.deepEqual(unanswered, [dead])
})

test('two connections to one device share a peer: LAN first, and either can close alone', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  const internet = pair(a, b)
  t.after(() => internet.destroy())
  await waitFor(() => a.peers.get(b.id)?.connections.size === 1)
  const lan = pair(a, b, { lan: true })
  await waitFor(() => a.peers.get(b.id)?.connections.size === 2 && b.peers.get(a.id)?.connections.size === 2, { what: 'the second connection' })

  const peer = a.peers.get(b.id)
  assert.equal(a.peers.size, 1)
  assert.equal(peer.connection, lan.connA)
  assert.equal(peer.lan, true)

  const closed = []
  let removed = 0
  a.on('connection-close', (p, conn) => closed.push(conn))
  a.on('peer-remove', () => removed++)
  lan.destroy()
  await waitFor(() => closed.length === 1)
  assert.equal(closed[0], lan.connA)
  assert.equal(removed, 0)
  assert.equal(a.peers.get(b.id), peer)
  assert.equal(peer.connection, internet.connA)

  internet.destroy()
  await waitFor(() => removed === 1)
  assert.equal(closed.length, 2)
  assert.equal(a.peers.size, 0)
})

test('one device gets at most maxConnectionsPerPeer connections', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared], maxConnectionsPerPeer: 2 })
  const b = manager(t, { meshes: [shared] })
  const links = [pair(a, b), pair(a, b), pair(a, b)]
  t.after(() => links.forEach((l) => l.destroy()))
  await waitFor(() => links.filter((l) => l.left.destroyed || l.right.destroyed).length === 1, { what: 'one connection to be turned away' })
  await waitFor(() => a.connections.size === 2 && b.connections.size === 2)
  assert.equal(a.peers.get(b.id).connections.size, 2)
  assert.equal(b.peers.get(a.id).connections.size, 2)
})

test('a listener that throws does not take the connection down', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  const warnings = []
  a.on('warning', (err) => warnings.push(err))
  a.on('peer-add', () => { throw new TypeError('a bug in a peer-add listener') })
  a.on('frame', () => { throw new TypeError('a bug in a frame listener') })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id)?.advert && b.peers.get(a.id))

  b.send(a.id, TYPES.REQUEST, { id: 'x' })
  await waitFor(() => warnings.length === 2)
  assert.deepEqual(warnings.map((e) => e.message), ['a bug in a peer-add listener', 'a bug in a frame listener'])
  // Still talking: a round trip after the throws.
  const before = a.peers.get(b.id).connection.seq
  a.tick()
  await waitFor(() => a.peers.get(b.id)?.connection.pings.size === 0 && a.peers.get(b.id).connection.seq > before)
  assert.equal(link.left.destroyed, false)
})

test('broken frames count against a connection, which closes after maxErrors', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared], maxErrors: 3 })
  const b = manager(t, { meshes: [shared] })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.has(b.id) && b.peers.get(a.id)?.connection)

  const errors = []
  a.on('protocol-error', (peer, err) => errors.push(err.message))
  const conn = b.peers.get(a.id).connection
  conn.message.send(Buffer.from([TYPES.CHUNK]))
  conn.message.send(Buffer.from([TYPES.CHUNK, 3, 0x7b, 0x7d]))
  conn.message.send(Buffer.from([TYPES.CHUNK, 2, 0x5b, 0x5d]))
  await waitFor(() => errors.length === 3)
  assert.equal(a.peers.has(b.id), true)
  conn.message.send(Buffer.from([TYPES.CHUNK]))
  await waitFor(() => a.peers.size === 0, { what: 'the connection to close' })
  assert.equal(errors.length, 4)
})

test('frames over the rate limit are refused, tunnel frames between private peers are not', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared], frameRate: 1, frameBurst: 5, maxErrors: 1000 })
  const b = manager(t, { meshes: [shared] })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.has(b.id) && b.peers.get(a.id)?.connection)
  // The hello's advert and ping used part of the burst.
  const frames = []
  const refused = []
  a.on('frame', (peer, type) => frames.push(type))
  a.on('protocol-error', (peer, err) => refused.push(err.message))
  const conn = b.peers.get(a.id).connection
  for (let i = 0; i < 20; i++) conn.send(TYPES.TUNNEL_DATA, { tunnel: 'x' }, Buffer.from('bytes'))
  for (let i = 0; i < 20; i++) conn.send(TYPES.REQUEST, { id: 'x' })
  await waitFor(() => frames.length + refused.length === 40)
  assert.equal(frames.filter((type) => type === TYPES.TUNNEL_DATA).length, 20)
  assert.ok(frames.filter((type) => type === TYPES.REQUEST).length <= 5)
  assert.ok(refused.length >= 15)
})

test('a device that goes quiet is dropped', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared], pingInterval: 40, timeout: 200 })
  const b = manager(t, { meshes: [shared] })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id)?.rtt !== null && b.peers.get(a.id))
  // b stops sending anything at all.
  clearInterval(b.timer)
  b.peers.get(a.id).connection.send = () => false
  const removed = new Promise((resolve) => a.once('peer-remove', (peer, err) => resolve(err)))
  const err = await removed
  assert.equal(err.message, 'Peer went quiet')
})

test('close() ends every connection and its timers, and can be called twice', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  pair(a, b)
  pair(a, b, { lan: true })
  await waitFor(() => a.peers.get(b.id)?.connections.size === 2)
  const gone = new Promise((resolve) => b.once('peer-remove', resolve))
  a.close()
  a.close()
  await gone
  assert.equal(a.connections.size, 0)
  assert.equal(a.peers.size, 0)
  assert.equal(a.attach(new NoiseSecretStream(true)), null)
})

test('an advert flood is kept to one a second, the newest one wins', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared], name: 'B' })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => a.peers.get(b.id)?.advert)
  const conn = b.peers.get(a.id).connection
  for (let i = 0; i < 10; i++) conn.send(TYPES.ADVERT, advert('B' + i))
  await sleep(100)
  assert.equal(a.peers.get(b.id).advert.name, 'B')
  await waitFor(() => a.peers.get(b.id).advert.name === 'B9', { timeout: 3000, what: 'the newest advert' })
  // A bad advert keeps the last good one.
  conn.send(TYPES.ADVERT, { v: 2 })
  await sleep(1100)
  assert.equal(a.peers.get(b.id).advert.name, 'B9')
  assert.ok(encodeFrame(TYPES.ADVERT, advert('x')).byteLength < 1024)
})

test('an advert that does not fit a frame, or cannot be made, is a warning and not an error thrown from a timer', async (t) => {
  const shared = meshOf()
  let mine = advert('A')
  const a = manager(t, { meshes: [shared], advert: () => typeof mine === 'function' ? mine() : mine })
  const b = manager(t, { meshes: [shared], name: 'B' })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => b.peers.get(a.id)?.advert)
  const warnings = []
  a.on('warning', (err) => warnings.push(err))
  mine = { ...advert('A'), extra: 'x'.repeat(300 * 1024) }
  a.broadcastAdvert()
  mine = () => { throw new Error('no advert now') }
  a.broadcastAdvert()
  assert.deepEqual(warnings.map((err) => err.code || err.message), ['ERR_FRAME_TOO_LARGE', 'no advert now'])
  // The next one that fits goes out as ever.
  mine = advert('A2')
  await sleep(1100)
  a.broadcastAdvert()
  await waitFor(() => b.peers.get(a.id).advert.name === 'A2', { what: 'the next advert' })
})

test('plans use the smallest round trip of the last minute; the average is for display', async (t) => {
  const shared = meshOf()
  const a = manager(t, { meshes: [shared] })
  const b = manager(t, { meshes: [shared] })
  const link = pair(a, b)
  t.after(() => link.destroy())
  await waitFor(() => typeof a.peers.get(b.id)?.rtt === 'number', { what: 'a round trip' })
  // No pings of a's own from here on: the test answers them.
  clearInterval(a.timer)
  const peer = a.peers.get(b.id)
  const conn = peer.connection
  conn.samples = []
  conn.rtt = null
  // Pongs to pings sent this many ms ago: the later ones waited behind a
  // transfer on the connection. The clock stands still meanwhile, so a
  // millisecond that ticks between a ping and its pong adds nothing.
  let seq = 1000
  const pong = (ms) => {
    conn.pings.set(++seq, Date.now() - ms)
    conn.onpong({ seq })
  }
  const realNow = Date.now
  const now = realNow()
  Date.now = () => now
  try {
    for (const ms of [3, 800, 1200, 900]) pong(ms)
    assert.ok(peer.rtt > 300, `average ${peer.rtt}`)
    assert.equal(peer.minRtt, 3)
    assert.deepEqual(a.links(), { [b.id.slice(0, 16)]: 3 })

    // The last twelve count.
    for (let i = 0; i < 12; i++) pong(500)
    assert.equal(conn.samples.length, 12)
    assert.equal(peer.minRtt, 500)
    // So does the last minute.
    pong(40)
    for (const s of conn.samples.slice(0, -1)) s.at -= 61_000
    assert.equal(peer.minRtt, 40)
    // With nothing that recent, the average stands in.
    conn.samples.at(-1).at -= 61_000
    assert.equal(peer.minRtt, conn.rtt)
    // A pong for a ping it never sent changes nothing.
    conn.onpong({ seq: 1 })
    assert.equal(conn.samples.length, 12)
  } finally {
    Date.now = realNow
  }
})
