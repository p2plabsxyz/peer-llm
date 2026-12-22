// Mixture-of-experts models across memory tiers: GPU memory, then RAM next
// to a discrete GPU, then pages of the model file on disk, from GGUF headers
// shaped like real models to llama.cpp's flags. Also capacity numbers: how
// many devices a model needs with and without the disk.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { parseGGUF, modelPlan } from '../lib/gguf.js'
import { memoryNeed, assignLayers, placeExperts } from '../lib/layers.js'
import { schedule } from '../lib/scheduler.js'
import { validateAdvert, nodeRecord } from '../lib/capabilities.js'
import { describeSystem } from '../lib/node/system.js'
import { serverArgs } from '../lib/node/llama/engine.js'
import { Mesh } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { testnet, createMesh, link, waitFor } from './helpers/net.js'

const GiB = 1024 ** 3
const ENGINE = { name: 'llama.cpp', build: 12063, rpc: '8.0.1' }

// A GGUF header alone, with tensors sized from their offsets as in a real
// file: dims and ggml types give the sizes, nothing else is written.
const F32 = 0
const Q4_K = 12
const Q6_K = 14
const BLOCKS = { [F32]: [1, 4], [Q4_K]: [256, 144], [Q6_K]: [256, 210] }

function tensor (name, dims, type = Q4_K) {
  const [per, size] = BLOCKS[type]
  return { name, dims, type, bytes: Math.ceil(dims.reduce((a, b) => a * b, 1) / per) * size }
}

function header (metadata, tensors) {
  const parts = []
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); parts.push(b) }
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); parts.push(b) }
  const str = (s) => { const b = Buffer.from(s); u64(b.length); parts.push(b) }
  u32(0x46554747)
  u32(3)
  u64(tensors.length)
  u64(Object.keys(metadata).length)
  for (const [key, value] of Object.entries(metadata)) {
    str(key)
    if (typeof value === 'string') { u32(8); str(value) } else { u32(4); u32(value) }
  }
  let offset = 0
  for (const t of tensors) {
    str(t.name)
    u32(t.dims.length)
    for (const d of t.dims) u64(d)
    u32(t.type)
    u64(offset)
    offset += Math.ceil(t.bytes / 32) * 32
  }
  const buf = Buffer.concat(parts)
  return parseGGUF(buf, { fileSize: Math.ceil(buf.length / 32) * 32 + offset })
}

// Shaped like Qwen3 30B-A3B at about 4.5 bits: 48 blocks, 128 experts of
// which 8 run per token.
function a3b () {
  const a = 'qwen3moe'
  const metadata = {
    'general.architecture': a,
    'general.name': 'A3B',
    'general.file_type': 15,
    [`${a}.block_count`]: 48,
    [`${a}.context_length`]: 40960,
    [`${a}.embedding_length`]: 2048,
    [`${a}.attention.head_count`]: 32,
    [`${a}.attention.head_count_kv`]: 4,
    [`${a}.attention.key_length`]: 128,
    [`${a}.attention.value_length`]: 128,
    [`${a}.expert_count`]: 128,
    [`${a}.expert_used_count`]: 8,
    [`${a}.vocab_size`]: 151936
  }
  const tensors = [tensor('token_embd.weight', [2048, 151936])]
  for (let i = 0; i < 48; i++) {
    tensors.push(
      tensor(`blk.${i}.attn_norm.weight`, [2048], F32),
      tensor(`blk.${i}.attn_q.weight`, [2048, 4096]),
      tensor(`blk.${i}.attn_k.weight`, [2048, 512]),
      tensor(`blk.${i}.attn_v.weight`, [2048, 512]),
      tensor(`blk.${i}.attn_output.weight`, [4096, 2048]),
      tensor(`blk.${i}.ffn_norm.weight`, [2048], F32),
      tensor(`blk.${i}.ffn_gate_inp.weight`, [2048, 128], F32),
      tensor(`blk.${i}.ffn_gate_exps.weight`, [2048, 768, 128]),
      tensor(`blk.${i}.ffn_up_exps.weight`, [2048, 768, 128]),
      tensor(`blk.${i}.ffn_down_exps.weight`, [768, 2048, 128], Q6_K)
    )
  }
  tensors.push(tensor('output_norm.weight', [2048], F32), tensor('output.weight', [2048, 151936], Q6_K))
  return { tensors, plan: modelPlan(header(metadata, tensors)) }
}

// Shaped like DeepSeek V3 at about 4.5 bits, some 380 GB: 61 blocks, the
// first 3 dense, then 256 routed experts of which 8 run, and a shared one.
function v3 () {
  const a = 'deepseek2'
  const metadata = {
    'general.architecture': a,
    'general.name': 'V3',
    'general.file_type': 15,
    [`${a}.block_count`]: 61,
    [`${a}.context_length`]: 163840,
    [`${a}.embedding_length`]: 7168,
    [`${a}.attention.head_count`]: 128,
    [`${a}.attention.head_count_kv`]: 1,
    [`${a}.attention.key_length`]: 576,
    [`${a}.attention.value_length`]: 512,
    [`${a}.attention.key_length_mla`]: 192,
    [`${a}.attention.value_length_mla`]: 128,
    [`${a}.expert_count`]: 256,
    [`${a}.expert_used_count`]: 8,
    [`${a}.leading_dense_block_count`]: 3,
    [`${a}.vocab_size`]: 129280
  }
  const tensors = [tensor('token_embd.weight', [7168, 129280])]
  for (let i = 0; i < 61; i++) {
    tensors.push(
      tensor(`blk.${i}.attn_norm.weight`, [7168], F32),
      tensor(`blk.${i}.attn_q_a.weight`, [7168, 1536]),
      tensor(`blk.${i}.attn_q_b.weight`, [1536, 24576]),
      tensor(`blk.${i}.attn_kv_a_mqa.weight`, [7168, 576]),
      tensor(`blk.${i}.attn_kv_b.weight`, [512, 32768]),
      tensor(`blk.${i}.attn_output.weight`, [16384, 7168]),
      tensor(`blk.${i}.ffn_norm.weight`, [7168], F32)
    )
    if (i < 3) {
      tensors.push(tensor(`blk.${i}.ffn_gate.weight`, [7168, 18432]), tensor(`blk.${i}.ffn_up.weight`, [7168, 18432]), tensor(`blk.${i}.ffn_down.weight`, [18432, 7168]))
      continue
    }
    tensors.push(
      tensor(`blk.${i}.ffn_gate_inp.weight`, [7168, 256], F32),
      tensor(`blk.${i}.exp_probs_b.bias`, [256], F32),
      tensor(`blk.${i}.ffn_gate_exps.weight`, [7168, 2048, 256]),
      tensor(`blk.${i}.ffn_up_exps.weight`, [7168, 2048, 256]),
      tensor(`blk.${i}.ffn_down_exps.weight`, [2048, 7168, 256]),
      tensor(`blk.${i}.ffn_gate_shexp.weight`, [7168, 2048]),
      tensor(`blk.${i}.ffn_up_shexp.weight`, [7168, 2048]),
      tensor(`blk.${i}.ffn_down_shexp.weight`, [2048, 7168])
    )
  }
  tensors.push(tensor('output_norm.weight', [7168], F32), tensor('output.weight', [7168, 129280], Q6_K))
  return { tensors, plan: modelPlan(header(metadata, tensors)) }
}

const A3B = a3b()
const V3 = v3()

function sum (list) {
  return list.reduce((a, b) => a + b, 0)
}

// Capabilities as lib/node/system.js describes these machines.
// A Windows PC: an 8 GB GeForce and 64 GB of RAM.
const PC = describeSystem({
  gpus: [{ id: 'CUDA0', kind: 'gpu', api: 'cuda', name: 'NVIDIA GeForce RTX 4060', memory: 8 * GiB, free: 7.5 * GiB }],
  platform: 'win32',
  arch: 'x64',
  total: 64 * GiB,
  free: 58 * GiB,
  cpu: 'AMD Ryzen 7 7700',
  load: 0,
  storage: { free: 900 * GiB }
})
// A 64 GB Mac: Metal works with about three quarters of it.
const MAC = describeSystem({
  gpus: [{ id: 'MTL0', kind: 'gpu', api: 'metal', name: 'Apple M4 Max', memory: 48 * GiB, free: 48 * GiB }],
  platform: 'darwin',
  arch: 'arm64',
  total: 64 * GiB,
  free: 50 * GiB,
  cpu: 'Apple M4 Max',
  load: 0
})

// The scheduler's view of a device, as a mesh makes it from an advert.
function device (id, caps, { models = [], rtt = 2, links = {}, dense = true } = {}) {
  const advert = validateAdvert({
    v: 1,
    platform: caps.platform,
    memory: { ...caps.memory, budget: caps.memory.usable, dense },
    devices: caps.devices,
    compute: { score: caps.compute },
    storage: { ...caps.storage, models: [] },
    roles: { delegate: true, stage: true },
    engine: ENGINE
  })
  return { ...nodeRecord({ id, scope: 'private', advert, rtt, reliability: 1, trust: 1, self: id === 'self' }), models, links }
}

function request (extra = {}) {
  return { model: { id: 'm' }, mode: 'auto', contextLength: 8192, ...extra }
}

test('the headers: what a token reads, and the experts that can leave fast memory', () => {
  const a = A3B.plan
  // 30.5B parameters, as Qwen3 30B-A3B.
  assert.equal(Math.round(a.parameters / 1e8) / 10, 30.5)
  assert.deepEqual(a.experts, { count: 128, used: 8 })
  const experts = A3B.tensors.filter((t) => /_exps\./.test(t.name)).reduce((n, t) => n + t.bytes, 0)
  assert.equal(sum(a.expertLayerBytes), experts)
  assert.ok(experts > 0.9 * a.totalBytes)
  // A token reads about a tenth: the attention, the router and 8 of 128.
  assert.ok(a.activeBytes > 0.08 * a.totalBytes && a.activeBytes < 0.12 * a.totalBytes, String(a.activeBytes / a.totalBytes))
  const v = V3.plan
  assert.equal(Math.round(v.parameters / 1e9), 671)
  assert.deepEqual(v.expertLayerBytes.slice(0, 4).map((b) => b > 0), [false, false, false, true])
  // The shared experts and the router are read for every token, and stay.
  assert.ok(v.layerBytes[3] - v.expertLayerBytes[3] > 0)
  assert.ok(v.totalBytes > 370e9 && v.totalBytes < 390e9)
})

test('an 8 GB GPU with 64 GB of RAM runs a 30B-A3B model, its experts in RAM', (t) => {
  assert.equal(PC.memory.unified, false)
  assert.equal(PC.memory.usable, 7.5 * GiB)
  assert.ok(PC.memory.ram > 50 * GiB)
  const pc = device('self', PC, { models: ['m'], rtt: 0 })
  // In GPU memory alone it does not fit.
  assert.ok(memoryNeed(A3B.plan).total > pc.capacity)
  const result = schedule(request(), { self: 'self', nodes: [pc] }, A3B.plan)
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'delegate')
  assert.equal(result.executor, 'self')
  // RAM is memory: no disk.
  assert.equal(result.storage, undefined)
  assert.ok(result.tiers.ram > 10 * GiB)
  assert.ok(result.tiers.fast <= pc.capacity)
  assert.equal(result.tiers.storage, 0)
  const { cpuMoe, loadMode } = result.placement
  assert.ok(Number.isInteger(cpuMoe) && cpuMoe > 24 && cpuMoe < 48, String(cpuMoe))
  assert.equal(loadMode, 'none')
  // A token reads most of its bytes from the GPU and the rest from RAM: as
  // fast as people see such a PC go, tens of tokens a second.
  assert.ok(result.estimate.tokensPerSecond > 20 && result.estimate.tokensPerSecond < 120, String(result.estimate.tokensPerSecond))
  t.diagnostic(`PC: experts of ${cpuMoe} of 48 blocks in RAM, ${(result.tiers.fast / GiB).toFixed(1)} GiB on the GPU, ${(result.tiers.ram / GiB).toFixed(1)} GiB in RAM, about ${result.estimate.tokensPerSecond.toFixed(0)} tokens/s`)
  // What llama-server is told: every layer on the GPU but those experts.
  const args = serverArgs({ model: 'a3b.gguf', port: 1, keyFile: 'k', alias: 'a3b', blockCount: 48, moe: true, idleSleepSeconds: 0, placement: result.placement })
  const flags = args.slice(args.indexOf('--jinja') + 1)
  assert.deepEqual(flags.slice(0, 6), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', String(cpuMoe)])
  assert.ok(flags.includes('--load-mode') && !flags.includes('--no-repack'))
  // An older advert that says nothing of RAM: not in memory, so the disk.
  const old = { ...pc, ram: 0 }
  const disk = schedule(request(), { self: 'self', nodes: [old] }, A3B.plan)
  assert.equal(disk.storage, true)
  assert.ok(disk.estimate.tokensPerSecond < result.estimate.tokensPerSecond)
})

// Shaped like Qwen3 14B at about 4.5 bits: dense, 40 blocks, some 9 GB.
function dense14b () {
  const a = 'qwen3'
  const metadata = {
    'general.architecture': a,
    'general.name': 'Dense 14B',
    'general.file_type': 15,
    [`${a}.block_count`]: 40,
    [`${a}.context_length`]: 40960,
    [`${a}.embedding_length`]: 5120,
    [`${a}.attention.head_count`]: 40,
    [`${a}.attention.head_count_kv`]: 8,
    [`${a}.attention.key_length`]: 128,
    [`${a}.attention.value_length`]: 128,
    [`${a}.vocab_size`]: 151936
  }
  const tensors = [tensor('token_embd.weight', [5120, 151936])]
  for (let i = 0; i < 40; i++) {
    tensors.push(
      tensor(`blk.${i}.attn_norm.weight`, [5120], F32),
      tensor(`blk.${i}.attn_q.weight`, [5120, 5120]),
      tensor(`blk.${i}.attn_k.weight`, [5120, 1024]),
      tensor(`blk.${i}.attn_v.weight`, [5120, 1024]),
      tensor(`blk.${i}.attn_output.weight`, [5120, 5120]),
      tensor(`blk.${i}.ffn_norm.weight`, [5120], F32),
      tensor(`blk.${i}.ffn_gate.weight`, [5120, 17408]),
      tensor(`blk.${i}.ffn_up.weight`, [5120, 17408]),
      tensor(`blk.${i}.ffn_down.weight`, [17408, 5120], Q6_K)
    )
  }
  tensors.push(tensor('output_norm.weight', [5120], F32), tensor('output.weight', [5120, 151936], Q6_K))
  return modelPlan(header(metadata, tensors))
}

function linuxBox (name, free = 26 * GiB) {
  return describeSystem({
    gpus: [{ id: 'Vulkan0', kind: 'gpu', api: 'vulkan', name, memory: 8 * GiB, free: 7.6 * GiB }],
    platform: 'linux',
    arch: 'x64',
    total: 32 * GiB,
    free,
    cpu: 'AMD Ryzen 5 7600',
    load: 0
  })
}

test('a dense model larger than a discrete GPU keeps its first blocks in RAM, and llama.cpp fits it', (t) => {
  const plan = dense14b()
  assert.ok(plan.totalBytes > 8.5e9 && plan.totalBytes < 10e9, String(plan.totalBytes))
  for (const [name, caps] of [['Windows, CUDA', PC], ['Linux, Vulkan', linuxBox('AMD Radeon RX 7600')]]) {
    const pc = device('self', caps, { models: ['m'], rtt: 0 })
    assert.ok(memoryNeed(plan).total > pc.capacity, name)
    const result = schedule(request(), { self: 'self', nodes: [pc] }, plan)
    assert.equal(result.ok, true, name)
    assert.equal(result.mode, 'delegate')
    assert.equal(result.executor, 'self')
    assert.ok(result.tiers.fast <= pc.capacity && result.tiers.ram > 0 && result.tiers.storage === 0, name)
    assert.equal(result.tiers.fast + result.tiers.ram, memoryNeed(plan).total)
    // No flags: llama-server starts with --fit on, which keeps as many
    // blocks on the GPU as its memory holds.
    assert.equal(result.placement, undefined)
    assert.equal(result.storage, undefined)
    assert.ok(result.estimate.tokensPerSecond > 3 && result.estimate.tokensPerSecond < 60, String(result.estimate.tokensPerSecond))
    t.diagnostic(`${name}: ${(result.tiers.fast / GiB).toFixed(1)} GiB on the GPU, ${(result.tiers.ram / GiB).toFixed(1)} GiB in RAM, about ${result.estimate.tokensPerSecond.toFixed(0)} tokens/s`)
  }
  const args = serverArgs({ model: 'dense.gguf', port: 1, keyFile: 'k', alias: 'dense', blockCount: 40, idleSleepSeconds: 0 })
  assert.deepEqual(args.slice(args.indexOf('--jinja') + 1), ['--fit', 'on'])
  // A GPU built into the processor holds its layers in that RAM already,
  // and RAM too short for the rest is not enough memory, as before.
  for (const caps of [linuxBox('Intel(R) UHD Graphics 770'), linuxBox('AMD Radeon RX 7600', 3 * GiB)]) {
    const result = schedule(request(), { self: 'self', nodes: [device('self', caps, { models: ['m'], rtt: 0 })] }, plan)
    assert.equal(result.reason, 'not-enough-memory')
  }
  // A laptop without the model hands it to the PC; when the laptop lends
  // the PC the memory for the blocks, a split on the two GPUs is faster.
  const laptop = { ...device('self', MAC, { rtt: 0 }), capacity: 4 * GiB, ram: 0 }
  const remote = schedule(request(), { self: 'self', nodes: [{ ...laptop, roles: { delegate: true, stage: false } }, device('pc', PC, { models: ['m'] })] }, plan)
  assert.deepEqual({ mode: remote.mode, executor: remote.executor }, { mode: 'delegate', executor: 'pc' })
  assert.ok(remote.tiers.ram > 0)
  const split = schedule(request(), { self: 'self', nodes: [laptop, device('pc', PC, { models: ['m'] })] }, plan)
  assert.deepEqual({ mode: split.mode, executor: split.executor, tiers: split.tiers }, { mode: 'pipeline', executor: 'pc', tiers: undefined })
  assert.ok(split.estimate.msPerToken * 2 < remote.estimate.msPerToken)
  // One that is faster but not twice as fast is not worth sending its blocks
  // over the network for: the PC answers from its RAM, unless told to split.
  const slower = { ...laptop, compute: 60 }
  const kept = schedule(request(), { self: 'self', nodes: [slower, device('pc', PC, { models: ['m'] })] }, plan)
  assert.deepEqual({ mode: kept.mode, executor: kept.executor }, { mode: 'delegate', executor: 'pc' })
  const asked = schedule(request({ mode: 'pipeline' }), { self: 'self', nodes: [slower, device('pc', PC, { models: ['m'] })] }, plan)
  assert.equal(asked.mode, 'pipeline')
  assert.ok(asked.estimate.msPerToken < kept.estimate.msPerToken && asked.estimate.msPerToken * 2 > kept.estimate.msPerToken)
})

test('an older PC is not asked for a dense model larger than its GPU', () => {
  const plan = dense14b()
  const self = { ...device('self', MAC, { rtt: 0 }), capacity: 0, ram: 0, roles: { delegate: false, stage: false } }
  const old = device('pc', PC, { models: ['m'], dense: false })
  assert.equal(schedule(request(), { self: 'self', nodes: [self, old] }, plan).reason, 'not-enough-memory')
  // Another device that holds the model whole gets the request...
  const mac = device('mac', MAC, { models: ['m'] })
  const whole = schedule(request(), { self: 'self', nodes: [self, old, mac] }, plan)
  assert.deepEqual({ mode: whole.mode, executor: whole.executor, tiers: whole.tiers }, { mode: 'delegate', executor: 'mac', tiers: undefined })
  // ...and the older PC still keeps the experts of a mixture of experts in RAM.
  const moe = schedule(request(), { self: 'self', nodes: [self, old] }, A3B.plan)
  assert.equal(moe.executor, 'pc')
  assert.ok(moe.tiers.ram > 0 && moe.placement.cpuMoe > 0)
})

test('a 64 GB Mac runs a 380 GB mixture of experts from its disk, only when nothing else can', (t) => {
  assert.equal(MAC.memory.unified, true)
  // The free RAM past its 48 GiB GPU share, less the margin: 2 GiB more for
  // experts, small against this model.
  assert.equal(MAC.memory.ram, 2 * GiB)
  const mac = (id, models = []) => device(id, MAC, { models, rtt: id === 'self' ? 0 : 2 })
  const alone = { self: 'self', nodes: [mac('self', ['m'])] }

  // Alone: the dense parts and the cache in memory, the experts that do not
  // fit read from the file as tokens need them.
  const slow = schedule(request(), alone, V3.plan)
  assert.equal(slow.ok, true)
  assert.equal(slow.mode, 'delegate')
  assert.equal(slow.storage, true)
  assert.equal(slow.placement.loadMode, 'mmap')
  assert.equal(slow.placement.repack, false)
  assert.ok(slow.placement.cpuMoe === 'all' || slow.placement.cpuMoe > 40)
  assert.ok(slow.tiers.storage > 250 * GiB)
  // Seconds a token, but it runs.
  assert.ok(slow.estimate.msPerToken > 1000, String(slow.estimate.msPerToken))
  // Not when the request says no.
  const no = schedule(request({ constraints: { allowStorage: false } }), alone, V3.plan)
  assert.equal(no.ok, false)
  assert.equal(no.reason, 'not-enough-memory')

  // Nine Macs hold it in memory: that pipeline, never the disk.
  const nine = { self: 'self', nodes: [mac('self', ['m']), ...Array.from({ length: 8 }, (_, i) => mac('mac' + i))] }
  const memory = schedule(request(), nine, V3.plan)
  assert.equal(memory.ok, true)
  assert.equal(memory.mode, 'pipeline')
  assert.equal(memory.storage, undefined)
  assert.equal(memory.placement, undefined)
  assert.ok(memory.estimate.msPerToken < slow.estimate.msPerToken / 10)
  // Allowed outright, the disk competes, and loses to memory here.
  const allowed = schedule(request({ constraints: { allowStorage: true } }), nine, V3.plan)
  assert.deepEqual(allowed, memory)

  // Four Macs do not hold it: they take what they can in memory, and the
  // head reads only the rest from its disk, faster than alone.
  const four = { self: 'self', nodes: [mac('self', ['m']), ...Array.from({ length: 3 }, (_, i) => mac('mac' + i))] }
  const some = schedule(request(), four, V3.plan)
  assert.equal(some.ok, true)
  assert.equal(some.mode, 'pipeline')
  assert.equal(some.storage, true)
  assert.equal(some.stages.length, 4)
  assert.equal(some.stages.at(-1).id, 'self')
  assert.ok(some.tiers.storage < slow.tiers.storage)
  assert.ok(some.estimate.msPerToken < slow.estimate.msPerToken)
  t.diagnostic(`ms per token: one Mac from disk ${slow.estimate.msPerToken.toFixed(0)}, four Macs and the disk ${some.estimate.msPerToken.toFixed(0)}, nine Macs in memory ${memory.estimate.msPerToken.toFixed(0)}`)
  // The stages hold every block they have in their own memory.
  for (const s of some.stages.slice(0, 3)) assert.ok(s.bytes <= MAC.memory.usable, s.id)
  // And the head names its own blocks for llama.cpp.
  const head = some.stages.at(-1)
  const layout = { key: 'k', rpc: ['127.0.0.1:2001', '127.0.0.1:2002', '127.0.0.1:2003'], split: some.stages.map((s) => s.layers), head: 3, placement: some.placement }
  const args = serverArgs({ model: 'v3.gguf', port: 1, keyFile: 'k', alias: 'v3', layout, gpu: 'MTL0', blockCount: 61, moe: true })
  const ot = args[args.indexOf('-ot') + 1]
  const re = new RegExp(ot.split('=')[0])
  const moved = V3.tensors.filter((t) => re.test(t.name)).map((t) => Number(t.name.split('.')[1]))
  const count = some.placement.cpuMoe === 'all' ? head.layers : some.placement.cpuMoe
  assert.deepEqual([...new Set(moved)], Array.from({ length: count }, (_, i) => head.start + i).filter((b) => b >= 3))
  assert.ok(V3.tensors.filter((t) => re.test(t.name)).every((t) => /_exps\./.test(t.name)))
  assert.ok(args.includes('--no-repack'))
})

// Fewest identical devices, each lending three quarters of its memory, that
// hold the model at an 8k context: the last device heads the pipeline, and
// with `disk` it may read experts from its copy of the file.
function devicesNeeded (plan, gb, { disk = false, max = 256 } = {}) {
  const capacity = gb * GiB * 0.75
  for (let k = 1; k <= max; k++) {
    const stages = Array.from({ length: k }, (_, i) => ({ id: 'd' + i, capacity, ...(disk && i === k - 1 ? { storage: true } : {}) }))
    if (assignLayers(plan, stages, { head: k - 1 }).ok) return k
  }
  return null
}

test('capacity: devices a mixture of experts needs with and without the disk', (t) => {
  const sizes = [16, 32, 64, 128, 512]
  const rows = {}
  for (const [name, { plan }] of [['30B-A3B', A3B], ['DeepSeek V3 size', V3]]) {
    rows[name] = Object.fromEntries(sizes.map((gb) => [gb, [devicesNeeded(plan, gb), devicesNeeded(plan, gb, { disk: true })]]))
  }
  t.diagnostic(`devices needed [memory, with disk] by device GB: ${JSON.stringify(rows)}`)
  assert.deepEqual(rows['30B-A3B'], { 16: [2, 1], 32: [1, 1], 64: [1, 1], 128: [1, 1], 512: [1, 1] })
  assert.deepEqual(rows['DeepSeek V3 size'], { 16: [58, 1], 32: [20, 1], 64: [9, 1], 128: [4, 1], 512: [1, 1] })
  // With the disk one device is enough when its memory holds the dense part.
  const dense = memoryNeed(V3.plan).total - sum(V3.plan.expertLayerBytes)
  assert.ok(dense < 16 * GiB * 0.75)
  assert.equal(devicesNeeded(V3.plan, dense / GiB / 0.75 - 0.01, { disk: true }), 2)
  // Dense models are where they were: the disk holds none of their blocks.
  const { expertLayerBytes, ...plain } = V3.plan
  for (const gb of sizes) assert.equal(devicesNeeded(plain, gb, { disk: true }), devicesNeeded(plain, gb))
  // How fast the disk plan is on one 64 GB Mac at 2 GB/s, against nine in
  // memory: seconds against a fraction of one.
  const placed = placeExperts(V3.plan, { fast: MAC.memory.usable, storage: true })
  t.diagnostic(`one 64 GB Mac: ${(placed.bytes.storage / GiB).toFixed(0)} GiB of experts on disk, ${(placed.active.storage / 1e9).toFixed(1)} GB read from it per token`)
  assert.ok(placed.active.storage > 5e9 && placed.active.storage < 12e9)
})

// An engine that only describes a machine and its models, for planning.
class Describes {
  constructor (caps, models = []) {
    this.caps = caps
    this.list = models
  }

  info () { return { name: 'llama.cpp', build: ENGINE.build, rpc: ENGINE.rpc } }
  async capabilities () { return this.caps }
  models () { return this.list.map(({ plan, ...m }) => ({ ...m })) }
  modelPlan (id) { return this.list.find((m) => m.id === id)?.plan || null }
  // eslint-disable-next-line require-yield
  async * run () { throw new Error('planning only') }
}

function entry (name, plan) {
  return {
    id: createHash('sha256').update(name).digest('hex'),
    name,
    bytes: plan.totalBytes,
    layers: plan.blockCount,
    arch: plan.arch,
    quant: plan.quant,
    ctx: plan.contextLength,
    kv: sum(plan.kvBytesPerToken),
    active: plan.activeBytes,
    params: plan.parameters,
    expertBytes: sum(plan.expertLayerBytes),
    plan
  }
}

test('a mesh plans its own model with the experts in RAM, and says so in its advert', async (t) => {
  const model = entry('a3b-pc', A3B.plan)
  const mesh = new Mesh({ storage: new MemoryStorage(), engine: new Describes(PC, [model]), network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  const plan = mesh.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.executor, mesh.id)
  assert.equal(plan.placement.loadMode, 'none')
  assert.ok(plan.placement.cpuMoe > 0)
  assert.ok(plan.tiers.ram > 0)
  assert.equal(plan.storage, undefined)
  // The self node counts all of its RAM.
  assert.equal(mesh.graph().nodes[0].ram, PC.memory.ram)
  // What peers hear: RAM beside the GPU, the disk, the model's size in
  // parameters and its experts.
  const advert = validateAdvert(mesh._advert('private'))
  assert.equal(advert.memory.ram, PC.memory.ram)
  assert.equal(advert.storage.read, PC.storage.read)
  assert.equal(advert.storage.free, 900 * GiB)
  // Strangers hear nothing of the disk: this device never reads a model
  // from it for them.
  const open = validateAdvert(mesh._advert('public'), { scope: 'public' })
  assert.deepEqual({ ram: open.memory.ram, free: open.storage.free, read: open.storage.read }, { ram: PC.memory.ram, free: 0, read: 0 })
  assert.deepEqual({ params: advert.storage.models[0].params, expertBytes: advert.storage.models[0].expertBytes }, { params: model.params, expertBytes: model.expertBytes })
  // A limit the person set covers the RAM too.
  await mesh.configure({ share: { memoryLimit: 20 * GiB } })
  const limited = mesh._advert('private')
  assert.equal(limited.memory.budget, PC.memory.usable)
  assert.equal(limited.memory.ram, 20 * GiB - PC.memory.usable)
  // Not lending: nothing to offer, and this device still uses it all.
  await mesh.configure({ share: { enabled: false } })
  assert.equal(mesh._advert('private').memory.ram, 0)
  assert.equal(mesh.graph().nodes[0].ram, PC.memory.ram)
})

test('a mesh runs a dense model larger than its GPU, for itself and within the memory it lends', async (t) => {
  const model = entry('dense-pc', dense14b())
  const mesh = new Mesh({ storage: new MemoryStorage(), engine: new Describes(PC, [model]), network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  const plan = mesh.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.executor, mesh.id)
  assert.equal(plan.placement, undefined)
  assert.ok(plan.tiers.ram > 0)
  // The route counts the RAM it takes too.
  assert.ok(plan.route.devices[0].bytes >= Math.round(plan.tiers.fast + plan.tiers.ram))
  assert.equal(await serve(mesh, model, 'private'), 'ran')
  assert.equal(validateAdvert(mesh._advert('private')).memory.dense, true)
  // Lending its GPU memory alone: this device runs it, another device may not.
  await mesh.configure({ share: { memoryLimit: PC.memory.usable } })
  assert.equal(validateAdvert(mesh._advert('private')).memory.dense, undefined)
  assert.equal(mesh.plan({ model: model.id }).ok, true)
  assert.equal(await serve(mesh, model, 'private'), 'ERR_NO_ROUTE')
})

// Another device's request, as the router hands it over: 'ran' when the
// plan let it start (Describes cannot run it), else the error's code.
async function serve (mesh, model, scope) {
  const run = mesh._serve({ kind: 'chat', model: { id: model.id }, body: { messages: [{ role: 'user', content: 'hi' }] } }, { signal: null, peer: { id: 'b'.repeat(64), scope } })
  try {
    await run.next()
    return 'ran'
  } catch (err) {
    return err.message === 'planning only' ? 'ran' : err.code
  }
}

test('reading from disk: the route says so, for the person\'s own devices only', async (t) => {
  const model = entry('v3-mac', V3.plan)
  const mesh = new Mesh({ storage: new MemoryStorage(), engine: new Describes(MAC, [model]), network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  const plan = mesh.plan({ model: model.id })
  assert.equal(plan.ok, true)
  assert.equal(plan.storage, true)
  assert.equal(plan.route.storage, true)
  // Another of the person's devices may have it read from disk here; a
  // stranger may not.
  assert.equal(await serve(mesh, model, 'private'), 'ran')
  assert.equal(await serve(mesh, model, 'public'), 'ERR_NO_ROUTE')
  // In memory, the route says nothing of the disk.
  const pc = new Mesh({ storage: new MemoryStorage(), engine: new Describes(PC, [entry('a3b-pc-route', A3B.plan)]), network: false })
  t.after(() => pc.close())
  await pc.ready()
  assert.equal(pc.plan({ model: entry('a3b-pc-route', A3B.plan).id }).route.storage, undefined)
})

test('another device\'s request stays within the memory the person lends', async (t) => {
  const model = entry('a3b-limit', A3B.plan)
  const mesh = new Mesh({ storage: new MemoryStorage(), engine: new Describes(PC, [model]), network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  assert.equal(await serve(mesh, model, 'private'), 'ran')
  // Lending 1 GiB holds none of it, though this device runs it for itself.
  await mesh.configure({ share: { memoryLimit: 1 * GiB } })
  assert.equal(mesh.plan({ model: model.id }).ok, true)
  assert.equal(await serve(mesh, model, 'private'), 'ERR_NO_ROUTE')
  assert.equal(await serve(mesh, model, 'public'), 'ERR_NO_ROUTE')
})

test('llama-server started for another device is told the memory lent; for this device, nothing', async (t) => {
  class Records extends Describes {
    constructor (...args) {
      super(...args)
      this.runs = []
    }

    // eslint-disable-next-line require-yield
    async * run (id, request, opts) {
      this.runs.push(opts)
      throw new Error('planning only')
    }
  }
  const model = entry('a3b-budget', A3B.plan)
  const engine = new Records(PC, [model])
  const mesh = new Mesh({ storage: new MemoryStorage(), engine, network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  // No limit: nothing to tell.
  assert.equal(await serve(mesh, model, 'private'), 'ran')
  assert.equal(engine.runs.at(-1).budget, undefined)
  await mesh.configure({ share: { memoryLimit: 20 * GiB } })
  assert.equal(await serve(mesh, model, 'private'), 'ran')
  assert.deepEqual(engine.runs.at(-1).budget, { memory: PC.memory.usable, ram: 20 * GiB - PC.memory.usable })
  // This device's own request uses all it has.
  await mesh.chat({ model: model.id, messages: [{ role: 'user', content: 'hi' }] }).next().catch(() => {})
  assert.equal(engine.runs.at(-1).budget, undefined)
})

let net
before(async () => { net = await testnet(26180) })
after(() => net.destroy())

test('a laptop hands a 30B-A3B to the PC that keeps its experts in RAM', async (t) => {
  const model = entry('a3b-shared', A3B.plan)
  const laptop = describeSystem({ platform: 'linux', arch: 'x64', total: 8 * GiB, free: 4 * GiB, cpu: 'i5', load: 0 })
  const pc = await createMesh(t, net.bootstrap, { name: 'PC', engine: new Describes(PC, [model]) })
  const small = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new Describes(laptop) })
  await link([pc, small])
  await waitFor(() => small.models().some((m) => m.id === model.id), { what: 'the model in the advert' })
  // Only the advert says where its experts are.
  const layerPlan = small._plan(small.resolveModel(model.id))
  assert.ok(Math.abs(sum(layerPlan.expertLayerBytes) - model.expertBytes) < 1)
  const plan = small.plan({ model: model.id })
  assert.equal(plan.ok, true, JSON.stringify(plan.reasons))
  assert.equal(plan.executor, pc.id)
  assert.equal(plan.mode, 'delegate')
  assert.ok(plan.tiers.ram > 0)
  assert.equal(plan.storage, undefined)
})

test('before reading from its disk, a device tries in memory one that failed a moment ago', async (t) => {
  const model = entry('a3b-cooling', A3B.plan)
  // A 16 GB Mac: the model does not fit in its memory.
  const small = describeSystem({ gpus: [{ id: 'MTL0', kind: 'gpu', api: 'metal', name: 'Apple M4', memory: 12 * GiB, free: 12 * GiB }], platform: 'darwin', arch: 'arm64', total: 16 * GiB, free: 12 * GiB, cpu: 'Apple M4', load: 0 })
  const pc = await createMesh(t, net.bootstrap, { name: 'PC', engine: new Describes(PC, [model]) })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', engine: new Describes(small, [model]) })
  await link([pc, mac])
  await waitFor(() => mac.plan({ model: model.id }).executor === pc.id, { what: 'the Mac to plan on the PC' })
  // Alone it reads experts from its disk; the PC keeps them in RAM.
  assert.equal(mac.plan({ model: model.id }, { local: true }).storage, true)
  assert.equal(mac.plan({ model: model.id }).storage, undefined)
  // The PC failed a moment ago: it is still the plan, since the other is
  // the disk.
  mac._cool(pc.id, new Error('It failed'))
  const plan = mac.plan({ model: model.id })
  assert.equal(plan.executor, pc.id)
  assert.equal(plan.storage, undefined)
  assert.equal(plan.reasons.some((r) => r.reason === 'cooldown'), false)
})
