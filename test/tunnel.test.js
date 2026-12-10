import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { tcpTransport } from '../lib/node/tunnel.js'

function once (emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve))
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
  const listener = await tcpTransport.listen((socket) => {
    calls++
    if (calls === 1) throw new Error('the owner failed')
    // The other end resets this one.
    socket.on('data', () => {})
  })
  t.after(() => listener.close())

  // The socket whose owner threw is closed.
  const first = await tcpTransport.connect(listener.port)
  await once(first, 'close')

  // A reset from the far side lands on the listener's error handler.
  const second = await tcpTransport.connect(listener.port)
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
