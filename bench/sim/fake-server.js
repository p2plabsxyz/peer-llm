// Stands in for llama-server (b12063) on an emulated device, as
// test/helpers/engine-fake-server.js does in the tests: the flags peer-llm's
// engine passes, /health that says 503 while it loads, /slots, the same SSE
// chunks and timings, --list-devices, HELLO to every stage before it
// listens, and an abort (exit 134) once a stage goes away. What it adds is
// time: the model file (-m) is JSON with the model's layer plan, and
// $SIM_DEVICE the device's numbers, so
//   - loading takes the time this device's disk takes for its part, and
//     each stage's its own (or the link's, for blocks a stage has not had);
//   - a part that does not fit this device's memory ends the start, as
//     llama.cpp's buffer allocation does;
//   - every step of the model goes through the devices in --device order:
//     this device sleeps the time its blocks take, and each stage is sent
//     the step's activations over its RPC connection (a pipeline tunnel of
//     the mesh), sleeps its own time and sends them back. Per hop and token
//     it also waits llama.cpp's fixed RPC cost and, on 19 tokens in 100, a
//     second round trip (links.js HOP);
//   - the answer is " w1 w2 w3 ...", as many as max_tokens, and an answer
//     that ends with the assistant's text goes on after it, as llama.cpp's
//     assistant prefill does, so the device that asked can tell whether a
//     word was lost or said twice.

import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { Reader, encode, sleep, readJson, settings, part, decodeMs, promptMs, experts, tierMs, LOAD, COMMIT, COMPUTE, PING, HELLO_LENGTH } from './wire.js'
import { phonePlan } from './devices.js'

const argv = process.argv.slice(2)
const device = readJson(process.env.SIM_DEVICE)
function log (line) {
  process.stderr.write(line + '\n')
  // Errors also go to the device's folder, for the run's notes.
  if (/^E |abort|crashed/.test(line) && device?.dir) {
    try { fs.appendFileSync(path.join(device.dir, 'fake-errors.log'), `${new Date().toISOString()} ${line}\n`) } catch {}
  }
}
if (!device) {
  log('no SIM_DEVICE')
  process.exit(1)
}
if (argv.includes('--list-devices')) {
  process.stdout.write(device.listing)
  process.exit(0)
}
function opt (...names) {
  for (const name of names) {
    const i = argv.indexOf(name)
    if (i !== -1) return argv[i + 1]
  }
  return null
}

const HOP_FIXED = device.hop?.fixed ?? 1.45
const EXTRA_TRIPS = (device.hop?.roundTrips ?? 1.19) - 1
const UBATCH = 512
const model = readJson(opt('-m', '--model'))
// A phone runs llama.cpp with batches of 128 and tied embeddings once, as
// the phone app plans it (bench/sim/devices.js phonePlan).
const plan = device.phone ? phonePlan(model.plan) : model.plan
const port = Number(opt('--port'))
const ctx = Number(opt('-c')) || 8192
const parallel = Number(opt('-np')) || 1
const key = fs.readFileSync(opt('--api-key-file'), 'utf8').split('\n')[0].trim()
const alias = opt('--alias', '-a') || 'model'
const width = (plan.embeddingLength || 4096) * 4
const run = settings(device)
const started = Date.now()
let ready = false
fs.appendFileSync(path.join(device.dir, 'fake-pids.jsonl'), JSON.stringify({ pid: process.pid, program: 'llama-server', at: started }) + '\n')

process.on('SIGTERM', () => {
  log('srv    operator(): operator(): cleaning up before exit...')
  process.exit(0)
})

// The devices of the run, in --device order, with the blocks each holds.
// With --rpc this device is first (a CPU head, -ngl counting the output
// layer among the last stage's) or last (a GPU head, -ts counting it among
// its own); alone it holds everything.
function layout () {
  const n = plan.blockCount
  const rpc = (opt('--rpc') || '').split(',').filter(Boolean)
  if (!rpc.length) return [{ self: true, start: 0, end: n }]
  const devices = (opt('--device', '-dev') || '').split(',')
  const shares = (opt('-ts') || '').split(',').map(Number)
  const order = []
  let at = 0
  if (devices.length === rpc.length + 1) {
    for (let i = 0; i < rpc.length; i++) {
      order.push({ endpoint: rpc[Number(devices[i].slice(3))], start: at, end: at + shares[i] })
      at += shares[i]
    }
    order.push({ self: true, start: at, end: n })
  } else {
    const remote = shares.reduce((a, b) => a + b, 0) - 1
    order.push({ self: true, start: 0, end: n - remote })
    at = n - remote
    for (let i = 0; i < rpc.length; i++) {
      const blocks = shares[i] - (i === rpc.length - 1 ? 1 : 0)
      order.push({ endpoint: rpc[Number(devices[i].slice(3))], start: at, end: at + blocks })
      at += blocks
    }
  }
  return order
}

const order = layout()
for (let i = 0; i < order.length; i++) {
  Object.assign(order[i], part(plan, { start: order[i].start, end: order[i].end, head: !!order[i].self, last: i === order.length - 1, ctx }))
}
const me = order.find((d) => d.self)

// HELLO to each stage, in --rpc order: a stage that serves another head
// never answers, and this waits, as the real one does.
function hello (stage) {
  return new Promise((resolve) => {
    const [host, p] = stage.endpoint.split(':')
    const socket = net.connect({ host, port: Number(p) })
    socket.setNoDelay(true)
    stage.socket = socket
    stage.lost = false
    stage.pending = []
    let got = Buffer.alloc(0)
    const reader = new Reader((type, json, payload) => stage.pending.shift()?.({ json, payload }))
    socket.on('connect', () => {
      const req = Buffer.alloc(HELLO_LENGTH)
      req[0] = 14
      req.writeBigUInt64LE(24n, 1)
      socket.write(req)
    })
    socket.on('data', (data) => {
      if (got === null) return reader.push(data)
      got = Buffer.concat([got, data])
      if (got.length < 36) return
      if (got[8] !== 8 || got[9] !== 0) {
        log(`RPC server version mismatch: ${got[8]}.${got[9]}.${got[10]}`)
        process.exit(134)
      }
      const rest = got.subarray(36)
      got = null
      if (rest.byteLength) reader.push(rest)
      resolve()
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      stage.lost = true
      if (got !== null) {
        log(`ggml-rpc.cpp:653: Failed to connect to ${stage.endpoint}`)
        process.exit(134)
      }
      // A step waiting on it would wait for good: llama.cpp aborts.
      if (stage.pending.length || busy()) crash()
    })
  })
}

function crash () {
  log('ggml-rpc.cpp:688: Remote RPC server crashed or returned malformed response')
  process.exit(134)
}

function ask (stage, type, json, payload = null) {
  if (stage.lost) crash()
  return new Promise((resolve) => {
    stage.pending.push(resolve)
    stage.socket.write(encode(type, json, payload))
  })
}

const stages = order.filter((d) => !d.self)
for (const stage of stages) await hello(stage)

// The memory this device's part can use: its GPU's free memory, all of it
// llama.cpp may use of unified memory, or its RAM.
const own = device.gpu?.free ?? device.ram

// A mixture of experts placed across memory tiers, as the engine's flags
// say: --cpu-moe, --n-cpu-moe N or -ot naming blocks keep those blocks'
// experts in CPU memory, --load-mode mmap leaves what RAM does not hold as
// pages of the file, --moe-cache-mib caches some in GPU memory. A device
// without a GPU has no flag for it: what its RAM cannot hold stays on disk.
function cpuBlocks () {
  if (argv.includes('--cpu-moe')) return me.end - me.start
  const n = opt('--n-cpu-moe')
  if (n !== null) return Number(n)
  for (let i = argv.indexOf('-ot'); i !== -1; i = argv.indexOf('-ot', i + 1)) {
    const m = /^\^blk\\\.\(([\d|]+)\)/.exec(String(argv[i + 1]))
    if (m) return m[1].split('|').length
  }
  return null
}
const mmap = opt('--load-mode', '-lm') === 'mmap'
const tiers = experts(plan, me, { cpuBlocks: cpuBlocks(), mmap, cache: (Number(opt('--moe-cache-mib')) || 0) * 1048576, fast: own, ram: device.gpu && !device.phone ? device.ramExperts : 0 })
if (tiers) {
  if (tiers.short > 0) {
    log(`E llama_model_load: error loading model: unable to allocate CPU buffer (${Math.round(tiers.short / 1048576)} MiB of experts short)`)
    process.exit(1)
  }
  me.memory = tiers.memory
  me.weights -= tiers.ram + tiers.disk
  me.ramWeights = tiers.ram
}
// A GPU too small for a model alone keeps the rest in RAM, as --fit on does
// with a discrete GPU, and that part runs at the CPU's speed. A part of a
// split is placed exactly (--fit off): it fits or it fails.
let spill = 0
if (me.memory > own) {
  const fit = opt('--fit') === 'on' && device.gpu && !device.unified && stages.length === 0
  if (!fit || me.memory - own > device.ram) {
    log(`E ggml_backend_${device.gpu ? 'cuda' : 'cpu'}_buffer_type_alloc_buffer: allocating ${Math.round(me.memory / 1048576)} MiB: out of memory`)
    log(`E llama_model_load: error loading model: unable to allocate ${device.gpu?.id || 'CPU'} buffer`)
    process.exit(1)
  }
  spill = (me.memory - own) / me.memory
}

// Loading: this device reads its part off its disk while each stage reads
// the blocks it had before off its own, and the head sends the rest over
// the link, one stage after the other, at that link's rate.
async function load () {
  const links = readJson(path.join(device.dir, 'links.json'), {})
  let network = 0
  let disks = 0
  let freshBytes = 0
  for (const [i, stage] of stages.entries()) {
    const blocks = []
    for (let b = stage.start; b < stage.end; b++) blocks.push({ index: b, bytes: plan.layerBytes[b] })
    if (stage === order.at(-1)) blocks.push({ index: 'output', bytes: plan.outputBytes || 0 })
    const { json } = await ask(stage, LOAD, { model: model.id, memory: stage.memory, blocks })
    if (!json.ok) {
      log(`E ${json.error}`)
      log(`E llama_model_load: error loading model: unable to allocate RPC${i} buffer`)
      process.exit(1)
    }
    const port = stage.endpoint.split(':')[1]
    const mbps = links[port]?.mbps || 38
    network += (json.freshBytes / (mbps * 1e6 / 8)) * 1000
    freshBytes += json.freshBytes
    disks = Math.max(disks, json.diskMs)
  }
  // Experts in RAM load off the disk too; ones left on disk are not read.
  const mine = ((me.weights + (me.ramWeights || 0)) / (device.speed.disk * 1e9)) * 1000 * run.diskScale
  const ms = Math.max(mine, disks, network * run.netScale)
  fs.appendFileSync(path.join(device.dir, 'fake-server.jsonl'), JSON.stringify({ pid: process.pid, port, model: model.id, stages: stages.length, loadMs: ms, networkMs: network, freshBytes, diskMs: Math.max(mine, disks), at: Date.now() }) + '\n')
  await sleep(ms)
  for (const stage of stages) await ask(stage, COMMIT, { model: model.id })
}

// The slots: requests being read (prompt) or answered (decode). One step at
// a time: a batch of one request's prompt, or a token of every answer.
const slots = []
let looping = false
let tokenCount = 0
function busy () {
  return slots.length > 0
}

// One step through every device, in order.
async function step (kind, tokens) {
  for (const d of order) {
    if (d.self) {
      // Experts outside fast memory are read at their tier's speed.
      const reads = tiers ? tiers.active.fast : d.reads
      const ms = kind === 'prompt' ? promptMs(device.speed, reads, tokens) : decodeMs(device.speed, reads, { batch: tokens, share: d.share })
      // What does not fit the GPU runs at the CPU's speed.
      await sleep((spill > 0 ? ms * (1 - spill) + ms * spill * (device.speed.decode / device.cpu.decode) : ms) + tierMs(device.speed, tiers, { kind, tokens }))
      continue
    }
    await sleep(HOP_FIXED)
    await ask(d, COMPUTE, { kind, tokens, reads: d.reads, share: d.share }, Buffer.alloc(width * tokens))
    if (kind === 'decode' && Math.floor((tokenCount + 1) * EXTRA_TRIPS) > Math.floor(tokenCount * EXTRA_TRIPS)) await ask(d, PING, {})
  }
  if (kind === 'decode') tokenCount++
}

async function loop () {
  if (looping) return
  looping = true
  try {
    while (slots.length) {
      const reading = slots.find((s) => s.prompt > 0)
      if (reading) {
        const n = Math.min(UBATCH, reading.prompt)
        const t0 = performance.now()
        await step('prompt', n)
        reading.prompt -= n
        reading.promptMs += performance.now() - t0
        // The last batch of a prompt gives the first token.
        if (reading.prompt === 0) reading.emit()
        continue
      }
      const answering = slots.filter((s) => !s.done)
      if (!answering.length) break
      const t0 = performance.now()
      await step('decode', answering.length)
      const ms = performance.now() - t0
      for (const s of answering) {
        s.decodeMs += ms
        s.emit()
      }
    }
  } finally {
    looping = false
  }
}

function send (res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function readBody (req) {
  return new Promise((resolve) => {
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (d) => { text += d })
    req.on('end', () => resolve(text))
  })
}

// Prompt tokens, about four characters a token, and a few for the template.
function promptTokens (body, chat) {
  if (!chat) return Math.ceil(String(body.prompt || '').length / 4) + 1
  let chars = 0
  for (const m of body.messages || []) {
    const c = m.content
    chars += typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((a, p) => a + (typeof p?.text === 'string' ? p.text.length : 0), 0) : 0
    chars += 16
  }
  return Math.ceil(chars / 4) + 8
}

// The words said so far, from an assistant's text: " w1 w2 ... wN" -> N.
function saidSoFar (text) {
  const m = /w(\d+)\s*$/.exec(String(text || ''))
  return m ? Number(m[1]) : 0
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    if (!ready) return send(res, 503, { error: { message: 'Loading model', type: 'unavailable_error', code: 503 } })
    return send(res, 200, { status: 'ok' })
  }
  if (req.headers.authorization !== 'Bearer ' + key) return send(res, 401, { error: { message: 'Invalid API Key', type: 'authentication_error', code: 401 } })
  if (req.method === 'GET' && req.url === '/slots') {
    return send(res, 200, Array.from({ length: parallel }, (_, id) => ({ id, n_ctx: ctx, speculative: false, is_processing: id < slots.length })))
  }
  const chat = req.url === '/v1/chat/completions'
  if (req.method !== 'POST' || (!chat && req.url !== '/v1/completions')) return send(res, 404, { error: { message: 'File Not Found', type: 'not_found_error', code: 404 } })
  if (stages.some((s) => s.lost)) crash()
  const body = JSON.parse(await readBody(req))
  const last = chat ? body.messages?.at(-1) : null
  const said = chat && last?.role === 'assistant' ? saidSoFar(last.content) : chat ? 0 : saidSoFar(body.prompt)
  const max = Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : 256
  const prompt = promptTokens(body, chat)
  if (prompt > ctx) return send(res, 400, { error: { code: 400, message: `request (${prompt} tokens) exceeds the available context size (${ctx} tokens), try increasing it`, type: 'exceed_context_size_error', n_prompt_tokens: prompt, n_ctx: ctx } })

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const base = { created: Math.floor(Date.now() / 1000), id: 'chatcmpl-sim', model: alias, system_fingerprint: 'b12063-sim', object: chat ? 'chat.completion.chunk' : 'text_completion' }
  const sse = (data) => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
  const chunk = (delta, finish = null, extra = {}) => sse({ choices: [chat ? { finish_reason: finish, index: 0, delta } : { text: delta.content ?? '', index: 0, logprobs: null, finish_reason: finish }], ...base, ...extra })
  if (chat) res.write(chunk({ role: 'assistant', content: null }))
  const slot = { prompt, promptMs: 0, decodeMs: 0, made: 0, done: false, emit: null }
  const finish = () => {
    slot.done = true
    slots.splice(slots.indexOf(slot), 1)
  }
  slot.emit = () => {
    if (slot.done) return
    slot.made++
    const word = said + slot.made
    const end = slot.made >= max
    res.write(chunk({ content: ` w${word}` }))
    if (!end) return
    finish()
    const timings = { prompt_n: prompt, prompt_ms: slot.promptMs, prompt_per_second: prompt / (slot.promptMs / 1000), predicted_n: slot.made, predicted_ms: slot.decodeMs, predicted_per_second: slot.made > 1 ? (slot.made - 1) / (slot.decodeMs / 1000) : 0, cache_n: 0 }
    const usage = { prompt_tokens: prompt, completion_tokens: slot.made, total_tokens: prompt + slot.made }
    res.end(chat ? chunk({}, 'length', { timings }) + sse({ choices: [], ...base, usage, timings }) + sse('[DONE]') : chunk({}, 'length', { usage, timings }) + sse('[DONE]'))
  }
  res.on('close', () => {
    if (!res.writableFinished && !slot.done) {
      log('srv  stop: cancel task')
      finish()
    }
  })
  slots.push(slot)
  loop().catch((err) => {
    log(`E ${err.message}`)
    process.exit(134)
  })
})

server.listen(port, '127.0.0.1', async () => {
  log('0.00.000.578 I srv  llama_server: initializing ...')
  await load()
  ready = true
  log(`I srv  server_on_li: listening on http://127.0.0.1:${port} (${Date.now() - started} ms)`)
})
