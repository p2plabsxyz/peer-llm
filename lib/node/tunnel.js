// Local TCP ends of pipeline tunnels. llama.cpp's RPC trusts whoever speaks
// it, so these only use 127.0.0.1, and on Linux a port takes connections only
// from this process or one it started (loopback-owner.js). Nagle is off: the
// traffic is many small messages, each waiting for an answer.

import net from 'node:net'
import { loopbackOwnerCheck } from './loopback-owner.js'

const HOST = '127.0.0.1'
// llama-server opens one connection per port, and the head one more to probe
// it, so more checks at once than this is a flood: those are closed unchecked.
const CHECKS_AT_ONCE = 4

function noop () {}

// check: null takes every connection. onRefused({ reason, uid, port }) hears of each one closed.
export function makeTcpTransport ({ check = loopbackOwnerCheck(), onRefused = noop } = {}) {
  return {
    checks: typeof check === 'function',
    // Resolves to { port, close() }.
    listen (onSocket) {
      return listen(onSocket, check, onRefused)
    },
    connect
  }
}

function listen (onSocket, check, onRefused) {
  return new Promise((resolve, reject) => {
    const sockets = new Set()
    const take = (socket) => {
      if (socket.destroyed) return
      try {
        onSocket(socket)
      } catch {
        socket.destroy()
      }
    }
    let checking = 0
    const refuse = (socket, port, result) => {
      // Closed by its own end or by close() while it was checked: nothing to report.
      if (socket.destroyed || result?.closed === true) return socket.destroy()
      socket.destroy()
      try {
        onRefused({ reason: result?.reason || 'it could not be checked', uid: result?.uid ?? null, port })
      } catch {}
    }
    const server = net.createServer((socket) => {
      socket.setNoDelay(true)
      // The owner adds its own handlers; this one only keeps a reset from
      // crashing the process.
      socket.on('error', noop)
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      if (typeof check !== 'function') return take(socket)
      const port = socket.localPort
      if (checking >= CHECKS_AT_ONCE) return refuse(socket, port, { reason: 'too many connections at once' })
      checking++
      // Nothing reads the socket until it is taken, so a refused one passes no bytes.
      Promise.resolve().then(() => check(socket)).then(
        (result) => (result?.ok === true ? take(socket) : refuse(socket, port, result)),
        () => refuse(socket, port, null)
      ).finally(() => { checking-- })
    })
    server.once('error', reject)
    server.listen({ port: 0, host: HOST, exclusive: true }, () => {
      server.off('error', reject)
      server.on('error', noop)
      let closing = null
      const close = () => {
        if (!closing) {
          closing = new Promise((resolve) => server.close(() => resolve()))
          for (const socket of sockets) socket.destroy()
        }
        return closing
      }
      resolve({ port: server.address().port, close })
    })
  })
}

// Resolves to a connected socket once the other end accepts.
function connect (port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(new RangeError(`Bad port: ${port}`))
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: HOST, port, noDelay: true })
    const onerror = (err) => reject(err)
    socket.once('error', onerror)
    socket.once('connect', () => {
      socket.off('error', onerror)
      socket.on('error', noop)
      socket.setNoDelay(true)
      resolve(socket)
    })
  })
}

// An onRefused that logs the first refusal, then at most one line per `every`
// ms with how many it left out, so a flood cannot fill the log.
export function logRefusals (log, { every = 10_000, now = () => performance.now() } = {}) {
  let quietUntil = 0
  let left = 0
  return ({ reason, port }) => {
    if (now() < quietUntil) {
      left++
      return
    }
    log(`pipeline: closed a connection to local port ${port}: ${reason}${left ? ` (and ${left} more before it)` : ''}`)
    left = 0
    quietUntil = now() + every
  }
}

export const tcpTransport = makeTcpTransport()
