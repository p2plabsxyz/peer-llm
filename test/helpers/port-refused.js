// Loaded with --import before the command: a listen on the TCP port in
// PEER_LLM_TEST_REFUSED_PORT fails with EACCES, as Windows refuses a port in
// a range it keeps for itself (Hyper-V, WSL) and Linux one below 1024.

import net from 'node:net'

const refused = Number(process.env.PEER_LLM_TEST_REFUSED_PORT)
const listen = net.Server.prototype.listen

net.Server.prototype.listen = function (...args) {
  const port = Number(args[0] !== null && typeof args[0] === 'object' ? args[0].port : args[0])
  if (!refused || port !== refused) return listen.apply(this, args)
  const err = Object.assign(new Error(`listen EACCES: permission denied 127.0.0.1:${port}`), { code: 'EACCES', syscall: 'listen', port })
  process.nextTick(() => this.emit('error', err))
  return this
}
