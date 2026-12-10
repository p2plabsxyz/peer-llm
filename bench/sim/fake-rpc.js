// Stands in for ggml-rpc-server (b12063) on an emulated device, as
// test/helpers/engine-fake-rpc.js does in the tests: the same flags and
// banner, an answer to HELLO with RPC version 8.0.1, and one client at a
// time, the next waiting with its HELLO unanswered. Then it holds a part of
// a model: it refuses a part larger than the memory of the device it was
// started on (-d), loads it in the time the device's disk, or the link to
// the head, would take, and answers every step of the model after the time
// its blocks take on this device. The device's numbers are in $SIM_DEVICE.

import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { Reader, encode, sleep, readJson, settings, LOAD, COMMIT, COMPUTE, PING, REPLY, HELLO_LENGTH, decodeMs, promptMs } from './wire.js'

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

const device = readJson(process.env.SIM_DEVICE)
if (!device) {
  log('no SIM_DEVICE')
  process.exit(1)
}
const host = opt('-H', '--host') || '127.0.0.1'
const port = Number(opt('-p', '--port') || 50052)
const backend = opt('-d', '--device') || 'CPU'
// The memory this server can hold: its GPU's, or the RAM llama.cpp may use.
const cap = backend === 'CPU' ? device.ram : device.gpu?.free ?? device.ram
const cacheFile = path.join(device.dir, 'rpc-cache.json')
fs.appendFileSync(path.join(device.dir, 'fake-pids.jsonl'), JSON.stringify({ pid: process.pid, program: 'ggml-rpc-server', port, backend, at: Date.now() }) + '\n')

process.on('SIGTERM', () => process.exit(0))

log('Starting RPC server v8.0.1')
log(`  endpoint       : ${host}:${port}`)
log(`  local cache    : ${path.join(device.dir, 'rpc')}`)
log('Devices:')
log(`  ${backend}: ${device.gpu?.name || 'CPU'} (${Math.round(cap / 1048576)} MiB, ${Math.round(cap / 1048576)} MiB free)`)
log('  transport      : TCP (RDMA auto-negotiate enabled)')

// The blocks of each model this device has had, which llama.cpp's RPC
// cache (-c) keeps on its disk, so a later load reads them from there.
function cached () {
  return readJson(cacheFile, {})
}

const waiting = []
let busy = false

function serve (socket) {
  busy = true
  log('Accepted client connection')
  let greeted = false
  let got = Buffer.alloc(0)
  let held = null
  let queue = Promise.resolve()
  const reader = new Reader((type, json, payload) => {
    // One step after the other, as llama.cpp's RPC server runs them.
    queue = queue.then(() => handle(type, json, payload)).catch((err) => {
      log(`error: ${err.message}`)
      socket.destroy()
    })
  })
  const reply = (json, payload = null) => socket.write(encode(REPLY, json, payload))
  async function handle (type, json, payload) {
    if (type === LOAD) {
      // What it would allocate: a part larger than the device fails, as
      // ggml's buffer allocation does.
      if (!(json.memory <= cap)) return reply({ ok: false, error: `failed to allocate ${backend} buffer of size ${json.memory}` })
      const had = new Set(cached()[json.model] || [])
      let fresh = 0
      let old = 0
      for (const b of json.blocks) {
        if (had.has(b.index)) old += b.bytes
        else fresh += b.bytes
      }
      held = json
      return reply({ ok: true, cachedBytes: old, freshBytes: fresh, diskMs: (old / (device.speed.disk * 1e9)) * 1000 * settings(device).diskScale })
    }
    if (type === COMMIT) {
      const all = cached()
      const had = new Set(all[json.model] || [])
      for (const b of held?.blocks || []) had.add(b.index)
      all[json.model] = [...had].sort((a, b) => a - b)
      fs.writeFileSync(cacheFile + '.tmp', JSON.stringify(all))
      fs.renameSync(cacheFile + '.tmp', cacheFile)
      return reply({ ok: true })
    }
    if (type === COMPUTE) {
      const ms = json.kind === 'prompt'
        ? promptMs(device.speed, json.reads, json.tokens, { stage: true })
        : decodeMs(device.speed, json.reads, { batch: json.tokens, stage: true, share: json.share })
      await sleep(ms)
      return reply({ ms }, payload)
    }
    if (type === PING) return reply({})
  }
  socket.on('data', (data) => {
    if (!greeted) {
      got = Buffer.concat([got, data])
      if (got.length < HELLO_LENGTH) return
      if (got[0] !== 14 || got.readBigUInt64LE(1) !== 24n) return socket.destroy()
      greeted = true
      const hello = Buffer.alloc(8 + 28)
      hello.writeBigUInt64LE(28n, 0)
      hello[8] = 8
      hello[9] = 0
      hello[10] = 1
      socket.write(hello)
      const rest = got.subarray(HELLO_LENGTH)
      got = null
      if (rest.byteLength) reader.push(rest)
      return
    }
    reader.push(data)
  })
  socket.once('close', () => {
    log('Client connection closed')
    busy = false
    next()
  })
  socket.resume()
}

function next () {
  if (busy) return
  const socket = waiting.shift()
  if (!socket) return
  if (socket.destroyed) return next()
  serve(socket)
}

const server = net.createServer({ pauseOnConnect: true }, (socket) => {
  socket.setNoDelay(true)
  socket.on('error', () => {})
  waiting.push(socket)
  next()
})
server.on('error', () => {
  log('Failed to create server socket')
  process.exit(0)
})
server.listen(port, host)
