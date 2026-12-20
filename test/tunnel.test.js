import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import { statSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tcpTransport, makeTcpTransport, logRefusals, TCP_CHECKS } from '../lib/node/tunnel.js'
import { DEFAULTS as PIPELINE_DEFAULTS } from '../lib/pipeline.js'

function once (emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve))
}

async function until (fn) {
  while (!fn()) await new Promise((resolve) => setTimeout(resolve, 10))
}

function read (socket, bytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let got = 0
    const ondata = (data) => {
      chunks.push(data)
      got += data.byteLength
      if (got < bytes) return
      socket.off('data', ondata)
      resolve(Buffer.concat(chunks))
    }
    socket.on('data', ondata)
    socket.once('error', reject)
  })
}

// A free port: listened on and closed again.
function closedPort () {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

test('listen and connect carry bytes both ways on loopback', async (t) => {
  const accepted = []
  const listener = await tcpTransport.listen((socket) => {
    accepted.push(socket)
    socket.on('data', (data) => socket.write(Buffer.from(data.toString().toUpperCase())))
  })
  t.after(() => listener.close())
  assert.ok(Number.isInteger(listener.port) && listener.port > 0)

  const socket = await tcpTransport.connect(listener.port)
  t.after(() => socket.destroy())
  assert.equal(socket.remoteAddress, '127.0.0.1')
  socket.write('hello')
  assert.equal((await read(socket, 5)).toString(), 'HELLO')
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].localAddress, '127.0.0.1')
})

test('nothing listens on a network interface', async (t) => {
  const listener = await tcpTransport.listen(() => {})
  t.after(() => listener.close())
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)
  if (!lan) return t.skip('no network interface on this machine')
  const socket = net.connect({ host: lan.address, port: listener.port })
  const err = await once(socket, 'error')
  assert.equal(err.code, 'ECONNREFUSED')
})

test('a large stream arrives whole and in order', async (t) => {
  const size = 24 * 1024 * 1024
  const hash = createHash('sha256')
  let received = 0
  let done
  const finished = new Promise((resolve) => { done = resolve })
  const listener = await tcpTransport.listen((socket) => {
    socket.on('data', (data) => {
      hash.update(data)
      received += data.byteLength
      if (received === size) done()
    })
  })
  t.after(() => listener.close())
  const socket = await tcpTransport.connect(listener.port)
  t.after(() => socket.destroy())
  const sent = createHash('sha256')
  for (let i = 0; i < size; i += 1024 * 1024) {
    const chunk = randomBytes(1024 * 1024)
    sent.update(chunk)
    if (!socket.write(chunk)) await once(socket, 'drain')
  }
  await finished
  assert.equal(hash.digest('hex'), sent.digest('hex'))
})

test('close drops open connections and stops listening', async (t) => {
  const listener = await tcpTransport.listen(() => {})
  const a = await tcpTransport.connect(listener.port)
  const b = await tcpTransport.connect(listener.port)
  const closed = Promise.all([once(a, 'close'), once(b, 'close')])
  const closing = listener.close()
  assert.equal(listener.close(), closing, 'closing twice is one close')
  await closing
  await closed
  await assert.rejects(tcpTransport.connect(listener.port), { code: 'ECONNREFUSED' })
})

test('connect refuses bad ports and reports a refused connection', async () => {
  for (const bad of [0, -1, 65536, 1.5, '80', null, undefined, NaN]) {
    await assert.rejects(tcpTransport.connect(bad), RangeError, String(bad))
  }
  await assert.rejects(tcpTransport.connect(await closedPort()), { code: 'ECONNREFUSED' })
})

test('resets and a failing onSocket do not take the process down', async (t) => {
  let calls = 0
  let taken
  const secondTaken = new Promise((resolve) => { taken = resolve })
  const listener = await tcpTransport.listen((socket) => {
    calls++
    if (calls === 1) throw new Error('the owner failed')
    // The other end resets this one.
    socket.on('data', () => {})
    taken()
  })
  t.after(() => listener.close())

  // The socket whose owner threw is closed.
  const first = await tcpTransport.connect(listener.port)
  await once(first, 'close')

  // A reset from the far side lands on the listener's error handler.
  const second = await tcpTransport.connect(listener.port)
  // On Linux it is checked first.
  await secondTaken
  second.write('x')
  second.resetAndDestroy()
  await once(second, 'close')

  // And a reset from the listener side lands on the connector's.
  const resetter = await tcpTransport.listen((socket) => {
    socket.once('data', () => socket.resetAndDestroy())
  })
  t.after(() => resetter.close())
  const third = await tcpTransport.connect(resetter.port)
  third.write('y')
  await once(third, 'close')
  assert.equal(calls, 2)
})

test('a connection the check refuses is closed before the owner sees it, and nothing it sent goes through', async (t) => {
  const refused = []
  let seen = 0
  const transport = makeTcpTransport({ check: async () => ({ ok: false, reason: 'it comes from another account', uid: 1001 }), onRefused: (r) => refused.push(r) })
  assert.equal(transport.checks, true)
  const listener = await transport.listen(() => { seen++ })
  t.after(() => listener.close())
  const socket = await transport.connect(listener.port)
  socket.write('hello')
  await once(socket, 'close')
  assert.equal(seen, 0)
  assert.deepEqual(refused, [{ reason: 'it comes from another account', uid: 1001, port: listener.port }])
})

test('a connection the check takes, however slowly, keeps every byte it sent meanwhile', async (t) => {
  const asked = []
  const transport = makeTcpTransport({
    check: async (socket) => {
      asked.push({ local: socket.localPort, remote: socket.remotePort })
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { ok: true }
    }
  })
  const listener = await transport.listen((socket) => {
    socket.on('data', (data) => socket.write(createHash('sha256').update(data).digest()))
  })
  t.after(() => listener.close())
  const socket = await transport.connect(listener.port)
  t.after(() => socket.destroy())
  const sent = randomBytes(64)
  socket.write(sent)
  const digest = await read(socket, 32)
  assert.deepEqual(digest, createHash('sha256').update(sent).digest())
  assert.equal(asked.length, 1)
  assert.equal(asked[0].local, listener.port)
  assert.equal(asked[0].remote, socket.localPort)
})

test('a check that fails, or answers with no yes, closes the connection', async (t) => {
  for (const check of [async () => { throw new Error('broken') }, () => { throw new Error('broken at once') }, async () => null, async () => ({ ok: 'yes' })]) {
    const refused = []
    let seen = 0
    const transport = makeTcpTransport({ check, onRefused: (r) => refused.push(r) })
    const listener = await transport.listen(() => { seen++ })
    t.after(() => listener.close())
    const socket = await transport.connect(listener.port)
    await once(socket, 'close')
    assert.equal(seen, 0)
    assert.equal(refused.length, 1)
    assert.equal(refused[0].reason, 'it could not be checked')
  }
})

test('a listener closed while a connection is checked never hands it on, nor reports it', async (t) => {
  for (const ok of [true, false]) {
    let release
    const waiting = new Promise((resolve) => { release = resolve })
    let seen = 0
    const refused = []
    const transport = makeTcpTransport({ check: () => waiting.then(() => ({ ok, reason: 'it is not in the connection table' })), onRefused: (r) => refused.push(r) })
    const listener = await transport.listen(() => { seen++ })
    const socket = await transport.connect(listener.port)
    await new Promise((resolve) => setTimeout(resolve, 50))
    await listener.close()
    release()
    await once(socket, 'close')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(seen, 0)
    assert.deepEqual(refused, [])
  }
})

test('a listener checks a few connections at once, a burst waits its turn, and a flood is closed unchecked', async (t) => {
  const { atOnce, waiting: most } = TCP_CHECKS
  // As many as the mesh lets llama-server hold to a stage, and the head's probe, all at once.
  assert.ok(atOnce + most >= PIPELINE_DEFAULTS.maxTunnels + 1)
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  let checks = 0
  const refused = []
  const transport = makeTcpTransport({ check: () => { checks++; return waiting.then(() => ({ ok: true })) }, onRefused: (r) => refused.push(r) })
  const taken = []
  const listener = await transport.listen((socket) => taken.push(socket))
  t.after(() => listener.close())
  const sockets = []
  for (let i = 0; i < atOnce + most + 3; i++) sockets.push(await transport.connect(listener.port))
  t.after(() => sockets.forEach((s) => s.destroy()))
  await until(() => checks >= atOnce && refused.length >= 3)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(checks, atOnce)
  assert.deepEqual(refused.map((r) => r.reason), Array(3).fill('too many connections at once'))
  assert.ok(refused.every((r) => r.port === listener.port))

  release()
  while (taken.length < atOnce + most) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(checks, atOnce + most)
  assert.ok(taken.every((s) => !s.destroyed))

  // Once those are done, the next one is checked again.
  const next = await transport.connect(listener.port)
  t.after(() => next.destroy())
  while (taken.length < atOnce + most + 1) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(checks, atOnce + most + 1)
})

test('a listener closed while connections wait to be checked never checks them, nor reports them', async (t) => {
  let release
  const waiting = new Promise((resolve) => { release = resolve })
  let checks = 0
  const refused = []
  const transport = makeTcpTransport({ check: () => { checks++; return waiting.then(() => ({ ok: true })) }, onRefused: (r) => refused.push(r) })
  let taken = 0
  const listener = await transport.listen(() => { taken++ })
  const sockets = []
  for (let i = 0; i < TCP_CHECKS.atOnce + 3; i++) sockets.push(await transport.connect(listener.port))
  t.after(() => sockets.forEach((s) => s.destroy()))
  await until(() => checks >= TCP_CHECKS.atOnce)
  await listener.close()
  release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(checks, TCP_CHECKS.atOnce)
  assert.equal(taken, 0)
  assert.deepEqual(refused, [])
})

test('a connection that closes while it is checked is not reported as refused', async (t) => {
  for (const sends of [false, true]) {
    let release
    const waiting = new Promise((resolve) => { release = resolve })
    const refused = []
    // What the kernel table says of one that closed: closed, or gone.
    const transport = makeTcpTransport({ check: () => waiting.then(() => (sends ? { ok: false, reason: 'it closed while it was checked', closed: true } : { ok: false, reason: 'it is not in the connection table' })), onRefused: (r) => refused.push(r) })
    const listener = await transport.listen(() => {})
    t.after(() => listener.close())
    const socket = await transport.connect(listener.port)
    if (sends) socket.end('hello')
    else socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(refused, [], sends ? 'it sent bytes, then closed' : 'it closed')
  }
})

test('refusals are logged at most once in a while, with how many were left out', () => {
  const lines = []
  let clock = 1000
  const onRefused = logRefusals((line) => lines.push(line), { every: 10_000, now: () => clock })
  onRefused({ reason: 'it comes from another account', port: 25000 })
  for (let i = 0; i < 50; i++) onRefused({ reason: 'too many connections at once', port: 25000 })
  clock += 9_999
  onRefused({ reason: 'too many connections at once', port: 25000 })
  clock += 1
  onRefused({ reason: 'it comes from another account', port: 25001 })
  assert.deepEqual(lines, [
    'pipeline: closed a connection to local port 25000: it comes from another account',
    'pipeline: closed a connection to local port 25001: it comes from another account (and 51 more before it)'
  ])
})

test('an onRefused that throws harms nothing, and no check takes every connection', async (t) => {
  const loud = makeTcpTransport({ check: async () => ({ ok: false, reason: 'no' }), onRefused: () => { throw new Error('the log failed') } })
  const a = await loud.listen(() => {})
  t.after(() => a.close())
  await once(await loud.connect(a.port), 'close')

  const open = makeTcpTransport({ check: null })
  assert.equal(open.checks, false)
  const b = await open.listen((socket) => socket.on('data', (d) => socket.write(d)))
  t.after(() => b.close())
  const socket = await open.connect(b.port)
  t.after(() => socket.destroy())
  socket.write('hi')
  assert.equal((await read(socket, 2)).toString(), 'hi')
})

test('the default transport checks exactly where the kernel tables can be read', () => {
  const readable = process.platform === 'linux' && fsExists(`/proc/${process.pid}/net/tcp`)
  assert.equal(tcpTransport.checks, readable)
})

function fsExists (file) {
  try {
    statSync(file)
    return true
  } catch {
    return false
  }
}
