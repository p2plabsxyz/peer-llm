// The LAN: meshes find each other with hyperdht-mdns on 127.0.0.1, with mDNS
// in memory, alone or next to the internet DHT.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MemoryAdapter } from './helpers/memory-adapter.js'
import { FakeEngine, fakeModel } from './helpers/fake-engine.js'
import { testnet, createMesh, isLinked, waitFor, collect, text, openFiles } from './helpers/net.js'

const MESSAGES = [{ role: 'user', content: 'hi' }]

let net
before(async () => { net = await testnet(27565) })
after(() => net.destroy())

// LAN DHT nodes on fixed loopback ports, with fast timers.
function lan (bus, port) {
  return { host: '127.0.0.1', port, allowLoopback: true, adapter: new MemoryAdapter(bus), limits: { sweepInterval: 50 } }
}

async function linkLAN (a, b) {
  const created = await a.create('home')
  await a.private.lan.flush()
  await b.join(created.code)
  await b.private.lan.flush()
  await waitFor(() => isLinked(a, b) && isLinked(b, a), { what: 'a and b to meet on the LAN', timeout: 20_000 })
  return created
}

test('two devices on one LAN find each other with no internet DHT, and chat over it', async (t) => {
  const bus = new Set()
  const model = fakeModel()
  // No bootstrap nodes: the internet swarm finds nobody.
  const a = await createMesh(t, [], { name: 'A', lan: lan(bus, 27560), engine: new FakeEngine({ models: [model] }) })
  const b = await createMesh(t, [], { name: 'B', lan: lan(bus, 27561) })
  await linkLAN(a, b)

  const peer = b.peers().find((p) => p.id === a.id)
  assert.equal(peer.lan, true)
  assert.equal(peer.connections, 1)
  assert.equal(peer.name, 'A')
  assert.equal(b.status().connected.lan, true)
  assert.equal(b.private.swarm.connections.size, 0)

  const { events, final } = await collect(b.chat({ messages: MESSAGES }))
  assert.equal(text(events), 'Hello, world')
  assert.equal(final.route.executor, a.id)
  assert.equal(final.route.public, false)

  // The LAN goes with the network, port and all, and comes back with it.
  const files = openFiles()
  await b.setNetwork(false)
  assert.equal(b.private, null)
  await waitFor(() => a.peers().length === 0, { what: 'a to see b go' })
  await b.setNetwork(true)
  await b.private.lan.flush()
  await waitFor(() => isLinked(a, b) && isLinked(b, a), { what: 'a and b to meet again', timeout: 20_000 })
  assert.equal(b.private.lan.port, 27561)
  await b.setNetwork(false)
  if (files !== null) assert.ok(openFiles() <= files, 'no socket left open')
})

test('a device reached on the LAN and over the internet is one peer, and the LAN goes first', async (t) => {
  const bus = new Set()
  const model = fakeModel()
  const a = await createMesh(t, net.bootstrap, { name: 'A', lan: lan(bus, 27562), engine: new FakeEngine({ models: [model] }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', lan: lan(bus, 27563) })
  const created = await a.create('home')
  await Promise.all([a.private.swarm.flush(), a.private.lan.flush()])
  await b.join(created.code)
  await Promise.all([b.private.swarm.flush(), b.private.lan.flush()])
  const both = (x, y) => x.private.manager.peers.get(y.id)?.connections.size === 2
  await waitFor(() => both(a, b) && both(b, a) && isLinked(a, b) && isLinked(b, a), { what: 'two connections each way', timeout: 20_000 })

  assert.equal(a.peers().length, 1)
  const peer = b.private.manager.peers.get(a.id)
  assert.equal(peer.lan, true)
  assert.equal(peer.connection.lan, true)
  const { final } = await collect(b.chat({ messages: MESSAGES }))
  assert.equal(final.finish_reason, 'stop')

  // Leaving drops both connections at once.
  await b.leave(created.id)
  await waitFor(() => a.peers().length === 0, { what: 'a to see b go' })
  assert.equal(b.private, null)
})

// Another program holds the LAN port (PeerSky, or another peer-llm, on the
// same computer): the LAN cannot open. Once the mesh closes, nothing of that
// LAN may be left running, or a command that ends after its answer never
// ends. dht-rpc leaves its network watcher running when its socket could
// not bind.
test('a LAN whose port is in use leaves nothing running once the mesh closes', { timeout: 30_000 }, async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/lan-in-use.js', import.meta.url)), '27570'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d })
  child.stderr.setEncoding('utf8').on('data', (d) => { err += d })
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)))
  try {
    await waitFor(() => out.includes('"closed"') || child.exitCode !== null, { what: 'the mesh to close', timeout: 20_000 }).catch((e) => {
      e.message += `\nstdout: ${out}\nstderr: ${err}`
      throw e
    })
    const lines = out.trim().split('\n').map((l) => JSON.parse(l))
    if (lines.some((l) => l.event === 'opened')) t.diagnostic('this system let the LAN bind a port another socket holds')
    else assert.match(lines.find((l) => l.event === 'refused')?.message || '', /LAN DHT port 27570 is already in use/, out + err)
    assert.equal(lines.at(-1)?.event, 'closed', out + err)
    const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('running'), 3000))])
    assert.equal(code, 0, `the process should end on its own once the mesh closed\n${err}`)
  } finally {
    child.kill('SIGKILL')
  }
})
