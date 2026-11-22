// A real mixture of experts on the real llama.cpp, with its experts kept in
// CPU memory and on disk. Skipped unless PEER_LLM_LLAMA_DIR (an unpacked
// b12063 release) and PEER_LLM_TEST_MOE_MODEL (a small mixture-of-experts
// GGUF; the notes use Granite 3.1 1B-A400M Q4_K_M, 24 blocks of 32 experts)
// are set. Every process it starts listens on 127.0.0.1 and is stopped when
// the file ends.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { LlamaEngine } from '../../lib/node/llama/engine.js'
import { ModelStore } from '../../lib/node/models/store.js'
import { placeExperts, minExpertCache } from '../../lib/layers.js'
import { tempDir, collect } from '../helpers/engine-fixture.js'

const binDir = process.env.PEER_LLM_LLAMA_DIR
const modelFile = process.env.PEER_LLM_TEST_MOE_MODEL
const skip = !(binDir && modelFile) && 'set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MOE_MODEL to run a mixture of experts on llama.cpp'

const MiB = 1024 * 1024

function chat (content) {
  return { kind: 'chat', body: { messages: [{ role: 'user', content }], max_tokens: 24, temperature: 0 } }
}

const text = (deltas) => deltas.map((d) => d.content || '').join('')

// MiB in each kind of buffer llama.cpp loaded the model into, from its log:
// "load_tensors:   CPU_Mapped model buffer size =   697.50 MiB".
function buffers (lines) {
  const out = {}
  for (const line of lines) {
    const m = /load_tensors:\s+(\S+) model buffer size =\s+([\d.]+) MiB/.exec(line)
    if (m) out[m[1]] = (out[m[1]] || 0) + Number(m[2])
  }
  return out
}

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
  const { dir, cleanup } = await tempDir('e2e-moe')
  closers.push(cleanup)
  const store = new ModelStore({ dir: path.join(dir, 'models') })
  closers.push(() => store.close())
  const entry = await store.importFile(modelFile)
  const plan = store.plan(entry.id)
  const make = (name, opts = {}, Engine = LlamaEngine) => {
    // -lv 4 prints where each buffer went, and never a prompt.
    const e = new Engine({ binDir, cacheDir: path.join(dir, name), store, contextLength: 4096, parallel: 1, verbosity: 4, ...opts })
    engines.push(e)
    return e
  }
  const engine = make('local')
  await engine.ready()
  const caps = await engine.capabilities()
  return { dir, store, entry, plan, engine, caps, make }
}

const expertMiB = (plan, from = 0, to = plan.blockCount) => plan.expertLayerBytes.slice(from, to).reduce((a, b) => a + b, 0) / MiB

test('the header: experts per block, and what the store and the engine say of them', { skip }, async () => {
  const { entry, plan, engine } = await world()
  assert.ok(plan.experts, 'a mixture of experts')
  assert.ok(plan.experts.used < plan.experts.count)
  assert.ok(plan.expertLayerBytes.some((b) => b > 0))
  assert.ok(plan.expertLayerBytes.every((b, i) => b < plan.layerBytes[i] || plan.layerBytes[i] === 0))
  assert.ok(plan.activeBytes < plan.totalBytes / 2)
  assert.equal(entry.expertBytes, plan.expertLayerBytes.reduce((a, b) => a + b, 0))
  const [model] = engine.models()
  assert.equal(model.expertBytes, entry.expertBytes)
  assert.equal(model.params, plan.parameters)
})

test('with room for it all, nothing moves and llama.cpp fits it as before', { skip }, async () => {
  const { entry, plan, engine, caps } = await world()
  const placed = placeExperts(plan, { contextLength: 4096, fast: caps.memory.usable, ram: caps.memory.ram, storage: true })
  assert.equal(placed.ok, true)
  assert.equal(placed.placement, null)
  const { deltas, final } = await collect(engine.run(entry.id, chat('Count from 1 to 5.')))
  assert.ok(text(deltas).length > 0)
  assert.ok(final.usage.completion_tokens > 0)
  const seen = buffers(engine.logs(entry.id))
  assert.ok(!seen.CPU_REPACK, JSON.stringify(seen))
})

test('the answers stay right wherever the experts are', { skip }, async () => {
  const { entry, engine } = await world()
  const ask = { kind: 'chat', body: { messages: [{ role: 'user', content: 'What is the capital of France? Answer in one word.' }], max_tokens: 16, temperature: 0, chat_template_kwargs: { enable_thinking: false } } }
  for (const placement of [null, { cpuMoe: 'all', loadMode: 'mmap', repack: false }, { cpuMoe: 'all', loadMode: 'none' }]) {
    const { deltas } = await collect(engine.run(entry.id, ask, { placement }))
    assert.match(text(deltas), /paris/i, JSON.stringify(placement))
  }
})

test('every block\'s experts as pages of the file: --cpu-moe, mapped, not repacked', { skip }, async () => {
  const { entry, plan, engine } = await world()
  const placement = { cpuMoe: 'all', loadMode: 'mmap', repack: false }
  const { deltas } = await collect(engine.run(entry.id, chat('Count from 1 to 5.'), { placement }))
  assert.ok(text(deltas).length > 0)
  const seen = buffers(engine.logs(entry.id))
  // The experts and the input embeddings in CPU memory, mapped from the file.
  assert.ok(seen.CPU_Mapped >= 0.95 * expertMiB(plan), JSON.stringify(seen))
  assert.ok(!seen.CPU_REPACK, JSON.stringify(seen))
})

test('a device with less memory gets the placement the scheduler would make', { skip }, async () => {
  const { entry, plan, make } = await world()
  // As if this machine had only the dense parts and a few blocks of experts
  // free (fewer than the model has): the engine works the flags out itself.
  const dense = placeExperts(plan, { contextLength: 4096, fast: 0, storage: true }).missing
  const usable = dense + Math.min(4, plan.blockCount - 1) * Math.max(...plan.expertLayerBytes) + MiB
  const placed = placeExperts(plan, { contextLength: 4096, fast: usable, storage: true })
  assert.equal(placed.ok, true)
  assert.ok(placed.cpuBlocks > 0 && placed.cpuBlocks < plan.blockCount)
  class Small extends LlamaEngine {
    async capabilities (opts) {
      const caps = await super.capabilities(opts)
      return { ...caps, memory: { ...caps.memory, usable, ram: 0 } }
    }
  }
  const lines = []
  const small = make('small', { log: (line) => lines.push(line) }, Small)
  const { deltas } = await collect(small.run(entry.id, chat('Count from 1 to 5.')))
  assert.ok(text(deltas).length > 0)
  const first = placed.cpuBlocks === 1 ? 'the first block' : `the first ${placed.cpuBlocks} blocks`
  assert.ok(lines.some((l) => l.includes(`experts of ${first} in CPU memory`)), lines.join('\n'))
  const seen = buffers(small.logs(entry.id))
  assert.ok(seen.CPU_Mapped >= 0.95 * expertMiB(plan, 0, placed.cpuBlocks), JSON.stringify(seen))
})

test('the first blocks\' experts in RAM with a GPU cache of some', { skip }, async (t) => {
  const { entry, plan, engine, caps } = await world()
  // The scheduler gives a cache only beside a discrete GPU.
  if (caps.memory.unified || !caps.devices.some((d) => d.kind === 'gpu')) return t.skip('needs a discrete GPU')
  // At least what llama-server needs to start with one for this model.
  const moeCacheMiB = Math.max(64, Math.ceil(minExpertCache(plan) / MiB) + 2)
  const { deltas } = await collect(engine.run(entry.id, chat('Count from 1 to 5.'), { placement: { cpuMoe: 2, moeCacheMiB, loadMode: 'none' } }))
  assert.ok(text(deltas).length > 0)
  // The cache is on: its experts are not repacked.
  const lines = engine.logs(entry.id)
  assert.ok(lines.some((l) => /MoE cache size =/.test(l)) && !lines.some((l) => /MoE cache is disabled/.test(l)), lines.filter((l) => /MoE cache/.test(l)).join('\n'))
})

test('a pipeline head keeps its own blocks\' experts in CPU memory, the stage keeps its blocks', { skip }, async (t) => {
  const { entry, plan, caps, make } = await world()
  if (!caps.devices.some((d) => d.kind === 'gpu')) return t.skip('a pipeline head that goes last needs a GPU')
  const lender = make('stage', { store: null })
  await lender.ready()
  const stage = await lender.startStage()
  closers.push(() => stage.stop())
  const head = make('head')
  const half = Math.floor(plan.blockCount / 2)
  const layout = { key: 'moe-pipeline', rpc: [`127.0.0.1:${stage.port}`], split: [half, plan.blockCount - half], head: 1, placement: { cpuMoe: 'all', loadMode: 'mmap', repack: false } }
  const { deltas } = await collect(head.run(entry.id, chat('Count from 1 to 5.'), { layout }))
  assert.ok(text(deltas).length > 0)
  const seen = buffers(head.logs(entry.id, 'moe-pipeline'))
  // Its own blocks' experts are mapped from the file, beside the input
  // embeddings it keeps there anyway; the stage's are not.
  const own = expertMiB(plan, half)
  assert.ok(seen.CPU_Mapped >= 0.95 * own, JSON.stringify(seen))
  assert.ok(seen.CPU_Mapped < own + (plan.inputBytes + plan.otherBytes) / MiB + 64, JSON.stringify(seen))
  await head.release(entry.id, 'moe-pipeline')
})
