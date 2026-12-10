// The engine against the real llama.cpp. Skipped unless PEER_LLM_LLAMA_DIR (an
// unpacked b12063 release) and PEER_LLM_TEST_MODEL (a small chat GGUF; the
// notes use Qwen3.5 0.8B Q4_0, 24 blocks) are set. One head engine and two
// stage engines share this file; every process they start listens on
// 127.0.0.1 and is stopped when the file ends.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { LlamaEngine, probeRpc } from '../../lib/node/llama/engine.js'
import { ModelStore } from '../../lib/node/models/store.js'
import { LLAMA_RPC } from '../../lib/node/llama/binaries.js'
import { tempDir, collect, until, alive, sleep } from '../helpers/engine-fixture.js'

const binDir = process.env.PEER_LLM_LLAMA_DIR
const modelFile = process.env.PEER_LLM_TEST_MODEL
const skip = !(binDir && modelFile) && 'set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MODEL to run against llama.cpp'

const MiB = 1024 * 1024

// Short, plain answers: the test model thinks out loud unless told not to.
function chat (content, extra = {}) {
  return {
    kind: 'chat',
    body: { messages: [{ role: 'user', content }], max_tokens: 24, temperature: 0, chat_template_kwargs: { enable_thinking: false }, ...extra }
  }
}

const text = (deltas) => deltas.map((d) => d.content || '').join('')

// Heads close before stages: a head whose stage goes first aborts, and
// macOS keeps a crash report for each abort.
const engines = []
const closers = []
after(async () => {
  for (const engine of engines) await engine.close().catch(() => {})
  for (const close of closers.reverse()) await close().catch(() => {})
})

let shared = null
function world () {
  if (!shared) shared = setup()
  return shared
}

async function setup () {
  const { dir, cleanup } = await tempDir('e2e-llama')
  closers.push(cleanup)
  const store = new ModelStore({ dir: path.join(dir, 'models') })
  closers.push(() => store.close())
  const entry = await store.importFile(modelFile)
  const engine = (name, opts = {}) => {
    const e = new LlamaEngine({ binDir, cacheDir: path.join(dir, name), contextLength: 4096, parallel: 2, ...opts })
    engines.push(e)
    return e
  }
  // -lv 4 prints where each buffer went, and never a prompt.
  const head = engine('head', { store, verbosity: 4 })
  const stage1 = engine('stage1')
  const stage2 = engine('stage2')
  await Promise.all([head.ready(), stage1.ready(), stage2.ready()])
  const plan = store.plan(entry.id)
  const blocks = plan.blockCount
  // Thirds of the blocks, the head's share last.
  const third = Math.floor(blocks / 3)
  const split = [third, third, blocks - 2 * third]
  const gpu = (await head.capabilities()).devices.some((d) => d.kind === 'gpu')
  return { model: entry.id, plan, blocks, split, gpu, head, stage1, stage2, stages: {}, dir, store, make: engine }
}

// What llama-server's /slots says, with the instance's own key.
function slots (engine, model, key = 'local') {
  const inst = engine.instances.get(model + ':' + key)
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: inst.port, path: '/slots', agent: false, headers: { Authorization: 'Bearer ' + inst.apiKey } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { body += d })
      res.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
  })
}

// Where llama-server put each device's share, from its -lv 4 load lines:
// { devices: ['RPC0 127.0.0.1:p', ..., 'MTL0'], buffers: { '127.0.0.1:p': MiB }, offloaded }
function placement (lines) {
  const devices = []
  const buffers = {}
  let offloaded = null
  for (const line of lines) {
    let m = /using device (\S+) \(([^)]*)\)/.exec(line)
    if (m) devices.push(m[1].startsWith('RPC') ? `${m[1]} ${m[2]}` : m[1])
    m = /load_tensors:\s+RPC\d+\[([\d.:]+)\] model buffer size =\s+([\d.]+) MiB/.exec(line)
    if (m) buffers[m[1]] = (buffers[m[1]] || 0) + Number(m[2])
    m = /offloaded (\d+)\/(\d+) layers to GPU/.exec(line)
    if (m) offloaded = [Number(m[1]), Number(m[2])]
  }
  return { devices, buffers, offloaded }
}

// The MiB each stage of a layout should hold, from the model's own header:
// its blocks, and the output layer when it is the last device.
function expected (plan, layout) {
  const out = {}
  let start = 0
  layout.split.forEach((n, i) => {
    let bytes = plan.layerBytes.slice(start, start + n).reduce((a, b) => a + b, 0)
    if (i === layout.split.length - 1) bytes += plan.outputBytes
    if (i !== layout.head) out[layout.rpc[i < layout.head ? i : i - 1]] = bytes / MiB
    start += n
  })
  return out
}

function assertBuffers (placed, want) {
  for (const [endpoint, mib] of Object.entries(want)) {
    assert.ok(Math.abs((placed.buffers[endpoint] ?? 0) - mib) < 0.5, `${endpoint} holds ${placed.buffers[endpoint]} MiB, not ${mib.toFixed(2)}`)
  }
}

async function stage (w, name) {
  if (!w.stages[name]) w.stages[name] = await w[name].startStage({ budget: 512 * MiB })
  return w.stages[name]
}

test('llama.cpp: a local chat streams text', { skip }, async (t) => {
  const w = await world()
  const { head, model } = w
  const [listed] = head.models()
  assert.equal(listed.id, model)
  assert.deepEqual(Object.keys(listed).filter((k) => !['id', 'name', 'alias', 'bytes', 'layers', 'arch', 'quant', 'ctx', 'kv', 'active', 'params', 'expertBytes'].includes(k)), [])
  assert.equal(listed.layers, w.blocks)

  const started = Date.now()
  const { deltas, final } = await collect(head.run(model, chat('What colour is the sky on a clear day? One word.')))
  assert.ok(text(deltas).trim().length > 0, 'some text')
  assert.ok(!deltas.some((d) => d.reasoning_content), 'no thinking when it is off')
  assert.equal(final.done, true)
  assert.ok(['stop', 'length'].includes(final.finish_reason), final.finish_reason)
  assert.ok(final.usage.completion_tokens > 0)
  assert.equal(final.timings.predicted_n, final.usage.completion_tokens)
  t.diagnostic(`first answer (load included) ${Date.now() - started} ms: ${JSON.stringify(text(deltas).trim())}, ${final.timings.predicted_per_second.toFixed(0)} tok/s`)

  const again = Date.now()
  const completion = await collect(head.run(model, { kind: 'completion', body: { prompt: 'The capital of France is', max_tokens: 8, temperature: 0 } }))
  assert.ok(text(completion.deltas).length > 0)
  assert.equal(completion.final.done, true)
  t.diagnostic(`completion on the loaded model ${Date.now() - again} ms: ${JSON.stringify(text(completion.deltas))}`)

  // The context limit comes back as llama.cpp words it.
  await assert.rejects(collect(head.run(model, chat('word '.repeat(5000)))), (err) => {
    assert.equal(err.code, 'ERR_CONTEXT')
    assert.match(err.message, /exceeds the available context size/)
    return true
  })
})

test('llama.cpp: stopping a run mid-stream stops generating', { skip }, async (t) => {
  const { head, model } = await world()
  const controller = new AbortController()
  const run = head.run(model, chat('Count from 1 to 1000, one number per line.', { max_tokens: 3000, ignore_eos: true }), { signal: controller.signal })
  let tokens = 0
  while (tokens < 5) {
    const { value, done } = await run.next()
    assert.equal(done, false)
    if (value.delta.content) tokens++
  }
  assert.ok((await slots(head, model)).some((s) => s.is_processing), 'a slot is busy while it streams')
  const stopped = Date.now()
  controller.abort()
  await assert.rejects(run.next(), { code: 'ERR_ABORTED' })
  await until(async () => (await slots(head, model)).every((s) => !s.is_processing), { timeout: 5000, every: 20 })
  t.diagnostic(`every slot idle ${Date.now() - stopped} ms after the abort`)

  // An early return does the same, and the model answers again after.
  const early = head.run(model, chat('Count from 1 to 1000, one number per line.', { max_tokens: 3000, ignore_eos: true }))
  await early.next()
  await early.next()
  await early.return()
  await until(async () => (await slots(head, model)).every((s) => !s.is_processing), { timeout: 5000, every: 20 })
  const { final } = await collect(head.run(model, chat('Say OK.')))
  assert.equal(final.done, true)
})

test('llama.cpp: a grammar it cannot get through is stopped, and a run that waited on it answers', { skip }, async (t) => {
  const w = await world()
  const lines = []
  const engine = w.make('watch', { store: w.store, watchdog: { cancelled: 3000 }, log: (line) => lines.push(line) })
  const { final } = await collect(engine.run(w.model, chat('Say hi.')))
  assert.equal(final.done, true)
  const first = engine.running()[0].pid
  // What body.js refuses, sent to the engine as it is: llama-server
  // samples with it forever.
  const schema = { type: 'string', pattern: '^(a?){1500}a{1500}$' }
  const stop = new AbortController()
  const frozen = collect(engine.run(w.model, chat('Answer.', { max_tokens: 16, response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } }), { signal: stop.signal })).catch((err) => err)
  await sleep(5000)
  const waited = collect(engine.run(w.model, chat('What colour is the sky on a clear day? One word.')))
  await sleep(1000)
  const stopped = Date.now()
  stop.abort()
  assert.equal((await frozen).code, 'ERR_ABORTED')
  const { deltas } = await waited
  assert.ok(text(deltas).trim().length > 0, 'an answer')
  t.diagnostic(`the run that waited answered ${Date.now() - stopped} ms after the stuck one was stopped: ${JSON.stringify(text(deltas).trim())}`)
  assert.notEqual(engine.running()[0].pid, first)
  await until(() => !alive(first), { timeout: 5000 })
  assert.ok(lines.some((line) => /no sign of work/.test(line)))
})

test('llama.cpp: a broken model file is named in the error, its folder is not', { skip }, async () => {
  const w = await world()
  // The first 2 MB of the model: llama.cpp gives up on it at once.
  const folder = path.join(w.dir, 'private folder')
  await fs.mkdir(folder)
  const broken = path.join(folder, 'broken copy.gguf')
  const file = await fs.open(modelFile)
  const start = Buffer.alloc(2_000_000)
  await file.read(start, 0, start.length, 0)
  await file.close()
  await fs.writeFile(broken, start)
  const engine = w.make('broken', { store: { list: () => w.store.list(), plan: (id) => w.store.plan(id), path: () => broken } })
  await assert.rejects(collect(engine.run(w.model, chat('Say OK.'))), (err) => {
    assert.equal(err.code, 'ERR_ENGINE_START')
    assert.match(err.message, /'broken copy\.gguf'/)
    // Errors can reach other devices.
    assert.ok(!err.message.includes(w.dir), err.message)
    return true
  })
  assert.ok(engine.logs(w.model).some((line) => line.includes(folder)), 'the full lines stay on this device')
})

test('llama.cpp: the API key keeps other programs out', { skip }, async () => {
  const { head, model } = await world()
  await collect(head.run(model, chat('Say OK.')))
  const inst = head.instances.get(model + ':local')
  const status = (headers = {}) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 1, chat_template_kwargs: { enable_thinking: false } })
    const req = http.request({
      host: '127.0.0.1',
      port: inst.port,
      path: '/v1/chat/completions',
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
    }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end(body)
  })
  assert.equal(await status(), 401)
  assert.equal(await status({ Authorization: 'Bearer ' + 'f'.repeat(64) }), 401)
  assert.equal(await status({ Authorization: 'Bearer ' + inst.apiKey }), 200)
  // The key sits in a file only this user reads, never on the command line.
  assert.equal((await fs.stat(inst.keyFile)).mode & 0o777, 0o600)
  const args = await new Promise((resolve) => execFile('ps', ['-o', 'args=', '-p', String(inst.child.pid)], (err, out) => resolve(err ? '' : String(out))))
  assert.ok(args.includes('--api-key-file'), args)
  assert.ok(!args.includes(inst.apiKey))
})

test('llama.cpp: a stage answers HELLO with RPC 8.0.x', { skip }, async () => {
  const w = await world()
  const a = await stage(w, 'stage1')
  const version = await probeRpc(a.port)
  assert.match(`${version.major}.${version.minor}.${version.patch}`, /^8\.0\.\d+$/)
  assert.equal(`${version.major}.${version.minor}`, LLAMA_RPC.split('.').slice(0, 2).join('.'))
  assert.deepEqual(await w.stage1.probeRpc(`127.0.0.1:${a.port}`), version)
  // One stage server per engine.
  await assert.rejects(w.stage1.startStage(), { code: 'ERR_BUSY' })
})

// Both stages, in a layout of thirds: a GPU head last, or a CPU head first.
async function pipeline (w, { gpuLast, key }) {
  const a = await stage(w, 'stage1')
  const b = await stage(w, 'stage2')
  const rpc = [`127.0.0.1:${a.port}`, `127.0.0.1:${b.port}`]
  const [x, y, z] = w.split
  return gpuLast ? { key, rpc, split: [x, y, z], head: 2 } : { key, rpc, split: [z, x, y], head: 0 }
}

test('llama.cpp: a GPU head last puts its layers on both stages', { skip }, async (t) => {
  const w = await world()
  if (!w.gpu) return t.skip('this machine has no GPU for llama.cpp')
  const { head, model } = w
  const layout = await pipeline(w, { gpuLast: true, key: 'e2e-gpu-last' })

  const started = Date.now()
  const { deltas, final } = await collect(head.run(model, chat('What colour is grass? One word.'), { layout }))
  assert.ok(text(deltas).trim().length > 0)
  assert.equal(final.done, true)
  assert.ok(final.usage.completion_tokens > 0)
  t.diagnostic(`pipeline load and answer ${Date.now() - started} ms: ${JSON.stringify(text(deltas).trim())}, ${final.timings.predicted_per_second.toFixed(0)} tok/s`)

  const placed = placement(head.logs(model, layout.key))
  // --device RPC0,RPC1,<GPU>: the stages in --rpc order, this GPU last.
  assert.deepEqual(placed.devices.slice(0, 2), [`RPC0 ${layout.rpc[0]}`, `RPC1 ${layout.rpc[1]}`])
  assert.equal(placed.devices.length, 3)
  assert.ok(!placed.devices[2].startsWith('RPC'), 'the GPU is last')
  assert.deepEqual(placed.offloaded, [w.blocks + 1, w.blocks + 1], 'every block and the output layer offloaded')
  // Exactly the blocks of the split on each stage; the output layer stays on
  // this GPU.
  assertBuffers(placed, expected(w.plan, layout))
  t.diagnostic(`model buffers: ${JSON.stringify(placed.buffers)} MiB`)
  // The stages serve one head at a time.
  await head.release(model, layout.key)
})

test('llama.cpp: a CPU head first keeps the first blocks', { skip }, async (t) => {
  const w = await world()
  const { head, model } = w
  const layout = await pipeline(w, { gpuLast: false, key: 'e2e-cpu-first' })

  const started = Date.now()
  const { deltas, final } = await collect(head.run(model, chat('What colour is snow? One word.'), { layout }))
  assert.ok(text(deltas).trim().length > 0)
  assert.equal(final.done, true)
  assert.ok(final.usage.completion_tokens > 0)
  t.diagnostic(`pipeline load and answer ${Date.now() - started} ms: ${JSON.stringify(text(deltas).trim())}, ${final.timings.predicted_per_second.toFixed(0)} tok/s`)

  const placed = placement(head.logs(model, layout.key))
  assert.deepEqual(placed.devices, [`RPC0 ${layout.rpc[0]}`, `RPC1 ${layout.rpc[1]}`])
  // The stages' blocks and the output layer are offloaded; the first blocks
  // stay on this CPU.
  assert.deepEqual(placed.offloaded, [layout.split[1] + layout.split[2] + 1, w.blocks + 1])
  assertBuffers(placed, expected(w.plan, layout))
  t.diagnostic(`model buffers: ${JSON.stringify(placed.buffers)} MiB`)
  await head.release(model, layout.key)
})

test('llama.cpp: a stage that dies fails the next run cleanly, and new stages work', { skip }, async (t) => {
  const w = await world()
  const { head, model, stage1 } = w
  const layout = await pipeline(w, { gpuLast: w.gpu, key: 'e2e-kill' })
  // The head is loaded and idle.
  await collect(head.run(model, chat('Say yes.'), { layout }))
  const before = head.running().find((r) => r.key === layout.key)

  const [pid] = [...stage1.children.keys()]
  process.kill(pid, 'SIGKILL')
  await until(() => stage1.stage === null)
  delete w.stages.stage1

  const failed = Date.now()
  await assert.rejects(collect(head.run(model, chat('Say yes.'), { layout })), (err) => {
    assert.equal(err.code, 'ERR_ENGINE_CRASHED')
    assert.match(err.message, /RPC|send failed|recv failed/)
    return true
  })
  t.diagnostic(`the run failed ${Date.now() - failed} ms after it started`)
  assert.equal(alive(before.pid), false, 'llama-server is gone')
  assert.ok(!head.running().some((r) => r.key === layout.key))

  // Asked again with the dead stage: refused before llama-server starts.
  await assert.rejects(collect(head.run(model, chat('Say yes.'), { layout })), { code: 'ERR_STAGE_UNREACHABLE' })

  // A new stage in its place, and the surviving one serves the new head.
  const fresh = await pipeline(w, { gpuLast: w.gpu, key: 'e2e-kill' })
  assert.notDeepEqual(fresh.rpc, layout.rpc)
  const started = Date.now()
  const { deltas, final } = await collect(head.run(model, chat('What colour is coal? One word.'), { layout: fresh }))
  assert.ok(text(deltas).trim().length > 0)
  assert.equal(final.done, true)
  t.diagnostic(`rebuilt pipeline answered in ${Date.now() - started} ms: ${JSON.stringify(text(deltas).trim())}`)
  assertBuffers(placement(head.logs(model, fresh.key)), expected(w.plan, fresh))
})

test('llama.cpp: close stops every process the engines started', { skip }, async () => {
  const w = await world()
  const pids = [w.head, w.stage1, w.stage2].flatMap((e) => [...e.children.keys()])
  assert.ok(pids.length >= 3, 'llama-server instances and stage servers are running')
  // The head first, so it lets go of its stages cleanly.
  await w.head.close()
  await Promise.all([w.stage1.close(), w.stage2.close()])
  for (const pid of pids) assert.equal(alive(pid), false, `pid ${pid}`)
})
