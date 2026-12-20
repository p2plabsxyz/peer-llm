// Stands in for llama-server (b12063) in the engine tests: the same flags,
// /health that says 503 while "loading", the same SSE chunks, and failures
// picked by the prompt text. The -m file is JSON that sets how this process
// behaves. What it saw goes to JSON lines in $LLAMA_CACHE.
//
// With --rpc it says HELLO to every stage before it listens and keeps the
// connections, and like the real one it aborts (exit 134) on the next
// request after a stage went away.

import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)

const DEVICES = process.env.FAKE_DEVICES ?? 'Available devices:\n  MTL0: Apple M5 (25559 MiB, 25558 MiB free)\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n'
// An empty GGML_VK_VISIBLE_DEVICES leaves llama.cpp no Vulkan device.
const vulkanHidden = process.env.GGML_VK_VISIBLE_DEVICES === ''
const listed = DEVICES.split('\n').filter((line) => !(vulkanHidden && /^\s*Vulkan\d+:/.test(line)))

if (argv.includes('--list-devices')) {
  // FAKE_DEVICES_SLOW: a working Vulkan machine whose listing runs out of
  // time after llama.cpp named its GPU.
  if (process.env.FAKE_DEVICES_SLOW) {
    process.stderr.write('ggml_vulkan: Found 1 Vulkan devices:\n')
    await new Promise((resolve) => setTimeout(resolve, 30_000))
  }
  // FAKE_DEVICES_CRASH: a Vulkan driver that takes listing down with it.
  if (process.env.FAKE_DEVICES_CRASH && !vulkanHidden) {
    process.stderr.write('ggml_vulkan: Error: vk::Instance::enumeratePhysicalDevices: ErrorInitializationFailed\n')
    process.stderr.write("terminate called after throwing an instance of 'vk::InitializationFailedError'\n")
    process.exit(134)
  }
  process.stdout.write(listed.join('\n'))
  process.exit(0)
}

function opt (...names) {
  for (const name of names) {
    const i = argv.indexOf(name)
    if (i !== -1) return argv[i + 1]
  }
  return null
}

const cache = process.env.LLAMA_CACHE || process.cwd()
function record (file, data) {
  fs.appendFileSync(path.join(cache, file), JSON.stringify({ pid: process.pid, ...data }) + '\n')
}
function log (line) {
  process.stderr.write(line + '\n')
}

const scenario = JSON.parse(fs.readFileSync(opt('-m', '--model'), 'utf8'))
const port = Number(opt('--port'))
record('fake-server.jsonl', {
  argv,
  cache: process.env.LLAMA_CACHE,
  hashes: process.env.GGML_RPC_HASHES ?? null,
  llamaVars: Object.keys(process.env).filter((k) => /^LLAMA_/i.test(k)),
  vulkan: process.env.GGML_VK_VISIBLE_DEVICES ?? null,
  keyMode: fs.statSync(opt('--api-key-file')).mode & 0o777
})

// The placement flags as b12063 takes them: a value it cannot read ends the
// process before anything loads, and a cache of experts needs a mixture of
// experts (the scenario says whether it is one).
function refuse (name, why) {
  log(`error while handling argument "${name}": ${why}`)
  log('usage:')
  process.exit(1)
}
const count = (name) => {
  const v = opt(name)
  if (v !== null && !/^\d+$/.test(v)) refuse(name, 'invalid value')
  return v === null ? null : Number(v)
}
const loadMode = opt('--load-mode', '-lm')
if (loadMode !== null && !['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio'].includes(loadMode)) refuse('--load-mode', 'invalid value')
count('--n-cpu-moe')
const cacheMiB = count('--moe-cache-mib')
for (let i = argv.indexOf('-ot'); i !== -1; i = argv.indexOf('-ot', i + 1)) {
  const [pattern, buft] = String(argv[i + 1]).split('=')
  if (!['CPU', 'MTL0'].includes(buft)) refuse('-ot', 'unknown buffer type')
  try { RegExp(pattern) } catch { refuse('-ot', 'invalid regex') }
}
if (cacheMiB > 0 && !scenario.moe) {
  log('E llama_init_from_model: failed to initialize the context: MoE cache requires a MoE model')
  process.exit(1)
}
// A cache that cannot hold one more expert than a token uses (the scenario's
// moeCacheMin, in MiB) ends it too, and repacked experts turn the cache off.
if (cacheMiB > 0 && cacheMiB < (scenario.moeCacheMin || 0)) {
  log('E llama_init_from_model: failed to initialize the context: MoE cache is too small to hold the experts of one token')
  process.exit(1)
}
if (cacheMiB > 0 && !argv.includes('--no-repack')) log('W impl: no layer has all of its experts in host memory, MoE cache is disabled')
log('0.00.000.578 I srv  llama_server: initializing ...')

process.on('SIGTERM', () => {
  if (scenario.ignoreTerm) return log('ignoring SIGTERM')
  log('srv    operator(): operator(): cleaning up before exit...')
  process.exit(0)
})

// A GPU with less free than the engine measured: every layer on it at once
// does not fit, while llama.cpp fitting the model itself does.
if (scenario.oomWhenPlaced && argv.includes('--fit') && argv[argv.indexOf('--fit') + 1] === 'off') {
  log('E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000.00 MiB on device 0: cudaMalloc failed: out of memory')
  log('E alloc_tensor_range: failed to allocate CUDA0 buffer of size 9437184000')
  log('E llama_model_load: error loading model: unable to allocate CUDA0 buffer')
  process.exit(1)
}
// Memory for no more than scenario.maxSlots requests at once.
if (scenario.maxSlots && Number(opt('-np')) > scenario.maxSlots) {
  log('E ggml_metal_buffer_type_alloc_buffer: error: failed to allocate buffer, size = 9000.00 MiB')
  log('E llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache')
  process.exit(1)
}
// The accelerators this start uses: --device's, else every one listed, as
// llama.cpp takes them by default. scenario.gpuFail names one it cannot
// start on (a V3D, say) and scenario.gpuOom one whose memory runs out.
const named = opt('--device', '-dev')
const using = named !== null
  ? (named === 'none' ? [] : named.split(','))
  : listed.map((line) => /^\s*([A-Za-z][\w-]*):/.exec(line)?.[1]).filter((id) => id && id !== 'BLAS' && id !== 'Available')
if (scenario.gpuFail && using.includes(scenario.gpuFail)) {
  log('ggml_vulkan: Error: Shared memory size too small for matrix multiplication.')
  log('E llama_model_load: error loading model: Shared memory size too small for matrix multiplication.')
  log(`E srv    load_model: failed to load model, '${opt('-m', '--model')}'`)
  process.exit(1)
}
if (scenario.gpuOom && using.includes(scenario.gpuOom)) {
  log('E ggml_vulkan: Device memory allocation of size 9437184000 failed.')
  log('E ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory')
  log(`E llama_model_load: error loading model: unable to allocate ${scenario.gpuOom} buffer`)
  process.exit(1)
}
if (scenario.failStart) {
  // b12063 names the model file in full, quoted and not.
  const model = opt('-m', '--model')
  log(`E llama_model_load: error loading model: ${scenario.failStart}`)
  log(`E llama_model_load: error loading model: llama_model_loader: failed to load model from ${model}`)
  log(`E cmn  common_init_: failed to load model '${model}'`)
  log(`E srv    load_model: failed to load model, '${model}'`)
  process.exit(1)
}
if (scenario.bindFailOnce && !fs.existsSync(scenario.bindFailOnce)) {
  fs.writeFileSync(scenario.bindFailOnce, 'taken')
  log(`E srv  init: couldn't bind HTTP server socket, hostname: 127.0.0.1, port: ${port}`)
  process.exit(1)
}

// HELLO to each stage, in --rpc order. A stage that is serving another head
// never answers, and this waits for it, as the real one does.
function hello (endpoint) {
  return new Promise((resolve) => {
    const [host, p] = endpoint.split(':')
    const socket = net.connect({ host, port: Number(p) })
    const stage = { endpoint, socket, lost: false }
    let got = Buffer.alloc(0)
    const abort = (message) => {
      log(message)
      process.exit(134)
    }
    socket.on('connect', () => {
      const req = Buffer.alloc(33)
      req[0] = 14
      req.writeBigUInt64LE(24n, 1)
      socket.write(req)
    })
    socket.on('data', (data) => {
      if (got === null) return
      got = Buffer.concat([got, data])
      if (got.length < 36) return
      if (got[8] !== 8 || got[9] !== 0) abort(`RPC server version mismatch: ${got[8]}.${got[9]}.${got[10]}`)
      got = null
      resolve(stage)
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      stage.lost = true
      if (got !== null) abort(`ggml-rpc.cpp:653: Failed to connect to ${endpoint}`)
    })
  })
}

const stages = []
for (const endpoint of (opt('--rpc') || '').split(',').filter(Boolean)) stages.push(await hello(endpoint))

// Guessing ahead, as b12063 takes it: a guesser the scenario refuses ends
// the start (a draft model that does not load, say), and /slots says
// whether the slots guess, which they do not when the scenario drops the
// guesser without a word, as a build that cannot use it would.
const guessers = (opt('--spec-type') || '').split(',').filter(Boolean)
if (guessers.length && scenario.refuseGuess) {
  log(`E srv    load_model: failed to load draft model, '${opt('-md') || 'draft.gguf'}'`)
  process.exit(1)
}
const guessing = guessers.length > 0 && !scenario.quietGuess

const key = fs.readFileSync(opt('--api-key-file'), 'utf8').split('\n')[0].trim()
const alias = opt('--alias', '-a') || 'model'
const started = Date.now()
const loadMs = scenario.loadMs ?? 50
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// How many of `pieces` the text `said` ends with all of, from the first.
function after (pieces, said) {
  let text = ''
  let at = 0
  for (let i = 0; i < pieces.length; i++) {
    text += pieces[i]
    if (said.endsWith(text)) at = i + 1
  }
  return at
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

const USAGE = { completion_tokens: 3, prompt_tokens: 11, total_tokens: 14, prompt_tokens_details: { cached_tokens: 0 } }
// A scenario may say how fast it was, for tests of what the engine learns.
const TIMINGS = { cache_n: 0, prompt_n: 11, prompt_ms: 4.2, prompt_per_token_ms: 0.38, prompt_per_second: 2619, predicted_n: 3, predicted_ms: 21, predicted_per_token_ms: 7, predicted_per_second: 142.8, ...(guessing ? { draft_n: 6, draft_n_accepted: 4 } : {}), ...scenario.timings }

// The loop that runs the model: "freeze" in a prompt stops it for good, as a
// grammar llama.cpp cannot get through does, and "pause" holds it for one
// slow step (the scenario's pauseMs). /slots waits for it, like the real one.
let frozen = false
let pausedUntil = 0
async function loop () {
  for (;;) {
    if (frozen) await new Promise(() => {})
    const wait = pausedUntil - Date.now()
    if (wait <= 0) return
    await sleep(wait)
  }
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    if (Date.now() - started < loadMs) return send(res, 503, { error: { message: 'Loading model', type: 'unavailable_error', code: 503 } })
    return send(res, 200, { status: 'ok' })
  }
  if (req.headers.authorization !== 'Bearer ' + key) {
    return send(res, 401, { error: { message: 'Invalid API Key', type: 'authentication_error', code: 401 } })
  }
  if (req.method === 'GET' && req.url === '/slots') {
    record('fake-slots.jsonl', { at: Date.now() })
    await loop()
    return send(res, 200, [0, 1].map((id) => ({ id, n_ctx: 4096, ...(scenario.oldSlots ? {} : { speculative: guessing }), is_processing: false })))
  }
  // The prompt of a chat, as the model's template writes it. The scenario
  // has one (`prompt`) when its template opens a thinking block; without
  // it this is a llama-server that has no such route.
  if (req.method === 'POST' && req.url === '/apply-template' && typeof scenario.prompt === 'string') {
    record('fake-templates.jsonl', { body: JSON.parse(await readBody(req)) })
    return send(res, 200, { prompt: scenario.prompt })
  }
  const chat = req.url === '/v1/chat/completions'
  if (req.method !== 'POST' || (!chat && req.url !== '/v1/completions')) {
    return send(res, 404, { error: { message: 'File Not Found', type: 'not_found_error', code: 404 } })
  }
  // Lets a stage's hang-up that already arrived be seen first.
  await new Promise((resolve) => setImmediate(resolve))
  if (stages.some((s) => s.lost)) {
    log('E send failed (bytes_sent=0, size_to_send=1048881)')
    log('ggml-rpc.cpp:688: Remote RPC server crashed or returned malformed response')
    process.exit(134)
  }
  const body = JSON.parse(await readBody(req))
  record('fake-requests.jsonl', { url: req.url, body })
  // A chat that ends with the assistant's message goes on from it, as
  // llama.cpp's assistant prefill does: what it does is read from the
  // question before it.
  const prefill = chat && body.messages?.at(-1)?.role === 'assistant' ? body.messages.at(-1) : null
  const asked = prefill ? body.messages.findLast((m) => m.role === 'user') : body.messages?.at(-1)
  const text = chat ? String(asked?.content ?? '') : String(body.prompt ?? '')
  if (text.includes('pause')) pausedUntil = Date.now() + (scenario.pauseMs ?? 800)
  await loop()

  if (text.includes('too-long')) {
    return send(res, 400, { error: { code: 400, message: 'request (9010 tokens) exceeds the available context size (8192 tokens), try increasing it', type: 'exceed_context_size_error', n_prompt_tokens: 9010, n_ctx: 8192 } })
  }
  if (text.includes('server-error')) {
    return send(res, 500, { error: { code: 500, message: 'No user query found in messages.', type: 'server_error' } })
  }

  let gone = false
  res.on('close', () => {
    if (!res.writableFinished) {
      gone = true
      record('fake-events.jsonl', { event: 'cancel' })
      log('srv  stop: cancel task')
    }
  })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const created = Math.floor(Date.now() / 1000)
  const base = { created, id: 'chatcmpl-fake', model: alias, system_fingerprint: 'b12063-fake', object: chat ? 'chat.completion.chunk' : 'text_completion' }
  const sse = (data) => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`
  const choice = (delta, finish = null) => chat
    ? { finish_reason: finish, index: 0, delta }
    : { text: delta.content ?? '', index: 0, logprobs: null, finish_reason: finish }
  const deltaChunk = (delta, finish = null, extra = {}) => sse({ choices: [choice(delta, finish)], ...base, ...extra })

  let parts = ['Hel', 'lo', '!']
  let thoughts = []
  let finish = 'stop'
  const out = []
  if (chat) out.push(deltaChunk({ role: 'assistant', content: null }))
  if (text.includes('think')) {
    thoughts = ['Let me ', 'think.']
    parts = ['Done']
  }
  if (text.includes('count')) parts = ['1,', ' 2,', ' 3,', ' 4,', ' 5,', ' 6.']
  // Thinking that comes as answer text: with no opening tag, as from a
  // template that opened the block in the prompt (the closing tag in two
  // pieces), or between its tags.
  if (text.includes('unopened')) parts = ['Let me ', 'look.', '\n</th', 'ink>\n\n', 'Done', '.']
  if (text.includes('tagged')) parts = ['<thi', 'nk>Let me look.', '</think>', '\n\nDone']
  // A long thought with no opening tag: more than one delta may carry.
  if (text.includes('pondered')) parts = ['Hm. '.repeat(10000), '\n</think>\n\n', 'Done']
  // Past what the assistant's message has: its text, or its reasoning
  // while it has no text yet.
  if (prefill) {
    const said = String(prefill.content || '')
    if (said) {
      thoughts = []
      parts = parts.slice(after(parts, said))
    } else {
      thoughts = thoughts.slice(after(thoughts, String(prefill.reasoning_content || '')))
    }
  }
  for (const thought of thoughts) out.push(deltaChunk({ reasoning_content: thought }))
  if (text.includes('tools')) {
    out.push(deltaChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }))
    parts = []
    finish = 'tool_calls'
  }
  if (text.includes('length')) finish = 'length'
  for (const part of parts) out.push(deltaChunk({ content: part }))
  const tail = chat
    ? [deltaChunk({}, finish, { timings: TIMINGS }), sse({ choices: [], ...base, usage: USAGE, timings: TIMINGS }), sse('[DONE]')]
    : [deltaChunk({}, finish, { usage: USAGE, timings: TIMINGS }), sse('[DONE]')]

  // The scenario's process dies part way, as one the system stops for
  // memory does: the role and this many pieces (reasoning or text), then
  // gone.
  if (Number.isInteger(scenario.crashAfter)) {
    for (const event of out.slice(0, (chat ? 1 : 0) + scenario.crashAfter)) {
      res.write(event)
      await sleep(10)
    }
    log('ggml_metal: out of memory')
    setTimeout(() => process.exit(134), 20)
    return
  }
  // A stage that goes away part way takes llama-server down with it.
  if (text.includes('staged')) {
    for (const event of [...out, ...tail]) {
      if (gone) return
      if (stages.some((stage) => stage.lost)) {
        log('ggml-rpc.cpp:688: Remote RPC server crashed or returned malformed response')
        process.exit(134)
      }
      res.write(event)
      await sleep(scenario.pieceMs ?? 10)
    }
    res.end()
    return
  }
  if (text.includes('mid-error')) {
    res.write(out[0])
    res.write(out[1])
    res.end(sse({ error: { code: 500, message: 'boom mid-stream', type: 'server_error' } }))
    return
  }
  if (text.includes('event-error')) {
    res.write(out[0])
    res.end('error: {"code":500,"message":"boom as an error line","type":"server_error"}\n\n')
    return
  }
  if (text.includes('crash')) {
    res.write(out[0])
    res.write(out[1], () => setTimeout(() => process.exit(134), 20))
    return
  }
  if (text.includes('eof')) {
    res.write(out[0])
    res.end(out[1])
    return
  }
  if (text.includes('hang')) {
    res.write(out[0])
    return
  }
  if (text.includes('freeze')) {
    res.write(out[0])
    frozen = true
    return
  }
  if (text.includes('slow')) {
    for (let i = 0; i < 100; i++) {
      if (gone) return
      res.write(deltaChunk({ content: `t${i} ` }))
      await sleep(100)
    }
    if (!gone) res.end(tail.join(''))
    return
  }
  if (text.includes('paced')) {
    // An event every 10 ms, as tokens come.
    for (const event of [...out, ...tail]) {
      if (gone) return
      res.write(event)
      await sleep(10)
    }
    res.end()
    return
  }
  if (text.includes('messy')) {
    // CRLF endings, keep-alive comments and writes cut mid-line.
    const all = (': ping\r\n\r\n:\r\n\r\n' + out.join('') + tail.join('')).replace(/\n/g, '\r\n').replace(/\r\r\n/g, '\r\n')
    for (let i = 0; i < all.length; i += 7) {
      if (gone) return
      res.write(all.slice(i, i + 7))
      await sleep(1)
    }
    res.end()
    return
  }
  res.end(out.join('') + tail.join(''))
})

server.listen(port, '127.0.0.1', () => {
  setTimeout(() => log(`0.00.323.175 I srv  server_on_li: listening on http://127.0.0.1:${port}`), loadMs)
})
