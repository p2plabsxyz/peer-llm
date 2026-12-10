// Stands in for ggml-rpc-server (b12063) in the engine tests: the same flags
// and banner, an answer to HELLO with the version in FAKE_RPC_VERSION (8.0.1
// by default), and one client at a time like the real one: the next waits in
// line, its HELLO unanswered, until the one before it is gone. What it saw
// goes to $LLAMA_CACHE/fake-rpc.jsonl.

import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)

function opt (...names) {
  for (const name of names) {
    const i = argv.indexOf(name)
    if (i !== -1) return argv[i + 1]
  }
  return null
}

function log (line) {
  process.stderr.write(line + '\n')
}

const cacheDir = process.env.LLAMA_CACHE || process.cwd()
const host = opt('-H', '--host') || '127.0.0.1'
const port = Number(opt('-p', '--port') || 50052)
const version = (process.env.FAKE_RPC_VERSION || '8.0.1').split('.').map(Number)
fs.appendFileSync(path.join(cacheDir, 'fake-rpc.jsonl'), JSON.stringify({ pid: process.pid, argv, cache: process.env.LLAMA_CACHE, vulkan: process.env.GGML_VK_VISIBLE_DEVICES ?? null }) + '\n')

process.on('SIGTERM', () => process.exit(0))

// FAKE_RPC_FAIL: a GPU llama.cpp cannot start on, as ggml-rpc-server ends on
// a Raspberry Pi's V3D.
if (process.env.FAKE_RPC_FAIL && opt('-d', '--device') === process.env.FAKE_RPC_FAIL) {
  log('ggml_vulkan: Error: Shared memory size too small for matrix multiplication.')
  log("terminate called after throwing an instance of 'std::runtime_error'")
  log('  what():  Shared memory size too small for matrix multiplication.')
  process.exit(134)
}

log(`Starting RPC server v${version.join('.')}`)
log(`  endpoint       : ${host}:${port}`)
log(`  local cache    : ${argv.includes('-c') ? path.join(cacheDir, 'rpc') : 'n/a'}`)
log('Devices:')
log(`  ${opt('-d', '--device') || 'MTL0'}: Apple M5 (25559 MiB, 25558 MiB free)`)
log('  transport      : TCP (RDMA auto-negotiate enabled)')

const waiting = []
let busy = false

// A paused socket reads nothing, so a client that gave up while waiting is
// only noticed on its turn, as with the real server.
function next () {
  if (busy) return
  const socket = waiting.shift()
  if (!socket) return
  if (socket.destroyed) return next()
  busy = true
  log('Accepted client connection')
  let got = Buffer.alloc(0)
  let greeted = false
  socket.on('data', (data) => {
    if (greeted) return
    got = Buffer.concat([got, data])
    if (got.length < 33) return
    if (got[0] !== 14 || got.readBigUInt64LE(1) !== 24n) return socket.destroy()
    greeted = true
    const reply = Buffer.alloc(8 + 28)
    reply.writeBigUInt64LE(28n, 0)
    reply[8] = version[0]
    reply[9] = version[1]
    reply[10] = version[2]
    socket.write(reply)
  })
  socket.once('close', () => {
    log('Client connection closed')
    busy = false
    next()
  })
  socket.resume()
}

const server = net.createServer({ pauseOnConnect: true }, (socket) => {
  socket.on('error', () => {})
  waiting.push(socket)
  next()
})
server.on('error', () => {
  log('Failed to create server socket')
  process.exit(0)
})
server.listen(port, host)
