// Local TCP ends of pipeline tunnels.
//
// A pipeline head gives llama-server one local port per stage, and a stage
// connects to its own RPC server. Both only ever touch 127.0.0.1: llama.cpp's
// RPC protocol trusts whoever speaks it, so nothing here may listen on a
// network interface. Nagle is off on every socket because the RPC traffic is
// many small messages, each waiting for an answer.

import net from 'node:net'

const HOST = '127.0.0.1'

function noop () {}

export const tcpTransport = {
  // onSocket(socket) runs for every connection. Resolves to { port, close() }.
  listen (onSocket) {
    return new Promise((resolve, reject) => {
      const sockets = new Set()
      const server = net.createServer((socket) => {
        socket.setNoDelay(true)
        // The owner adds its own handlers; this one only keeps a reset from
        // crashing the process.
        socket.on('error', noop)
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        try {
          onSocket(socket)
        } catch {
          socket.destroy()
        }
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
  },

  // Resolves to a connected socket once the other end accepts.
  connect (port) {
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
}
