import test from 'node:test'
import assert from 'node:assert/strict'
import { assignLayers, memoryNeed, tensorSplit, placeExperts, hasExperts, minExpertCache, projectorNeed, DEFAULTS } from '../lib/layers.js'
import { slowdown } from './helpers/timing.js'

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const GB = 1e9

function plan ({ blocks = 10, layer = 100 * MiB, kv = 4096, input = 50 * MiB, output = 60 * MiB, other = 0, vocab = 1000, window = null } = {}) {
  return {
    blockCount: blocks,
    layerBytes: new Array(blocks).fill(layer),
    kvBytesPerToken: new Array(blocks).fill(kv),
    kvWindow: window,
    inputBytes: input,
    outputBytes: output,
    otherBytes: other,
    vocabSize: vocab
  }
}

function stages (...gib) {
  return gib.map((g, i) => ({ id: 'd' + i, capacity: g * GiB }))
}

// What every assignment must be: contiguous ranges from the first block to
// the last, each stage within its capacity.
function check (p, result) {
  let at = 0
  for (const s of result.stages) {
    assert.equal(s.start, at)
    assert.equal(s.layers, s.end - s.start)
    at = s.end
    if (result.ok) assert.ok(s.bytes <= s.capacity, `${s.id}: ${s.bytes} > ${s.capacity}`)
  }
  if (result.ok) assert.equal(at, p.blockCount)
  assert.equal(result.coverage, at / p.blockCount)
}

test('memoryNeed adds weights, KV cache, logits and the reserve', () => {
  const p = plan()
  const need = memoryNeed(p, { contextLength: 8192 })
  const layers = 10 * 100 * MiB
  const kv = 10 * 4096 * 8192
  const logits = 1000 * DEFAULTS.ubatch * 4
  assert.equal(need.weights, layers + 50 * MiB + 60 * MiB)
  assert.equal(need.kv, kv)
  assert.equal(need.fixed, 50 * MiB + 60 * MiB + logits)
  assert.equal(need.layers, layers + kv)
  assert.equal(need.reserve, DEFAULTS.reserve)
  assert.equal(need.total, layers + kv + need.fixed + DEFAULTS.reserve)
  // A longer context costs exactly its KV.
  assert.equal(memoryNeed(p, { contextLength: 16384 }).total - need.total, kv)
  // The defaults: 8192 tokens.
  assert.deepEqual(memoryNeed(p), need)
  assert.equal(memoryNeed(p, { reserve: 0 }).total, need.total - DEFAULTS.reserve)
})

test('a sliding-window block keeps the window for each request, not the context', () => {
  const window = [512, null, 512, null, 512, null, 512, null, 512, null]
  const p = plan({ window })
  const need = memoryNeed(p, { contextLength: 32768 })
  // 5 blocks at the window (4 requests of 512 plus a 512 batch, rounded to
  // 256), 5 blocks at the whole context.
  assert.equal(need.kv, 5 * 4096 * 2560 + 5 * 4096 * 32768)
  assert.equal(memoryNeed(p, { contextLength: 32768, sequences: 1 }).kv, 5 * 4096 * 1024 + 5 * 4096 * 32768)
  // A context shorter than the window is all there is to keep.
  assert.equal(memoryNeed(p, { contextLength: 1024 }).kv, 10 * 4096 * 1024)
  const full = memoryNeed(plan(), { contextLength: 32768 })
  assert.ok(need.total < full.total)
  // The same counts in the split.
  const tight = need.total
  assert.equal(assignLayers(p, [{ id: 'a', capacity: tight }], { contextLength: 32768 }).ok, true)
  assert.equal(assignLayers(plan(), [{ id: 'a', capacity: tight }], { contextLength: 32768 }).ok, false)
})

test('the stages hold everything, each within its capacity', () => {
  const p = plan({ blocks: 40, layer: 500 * MiB })
  const result = assignLayers(p, stages(8, 8, 8))
  assert.equal(result.ok, true)
  assert.equal(result.missing, 0)
  assert.equal(result.reason, null)
  check(p, result)
  // The head keeps the input embeddings and the last stage the output layer.
  const kv = 4096 * 8192
  const [a, b, c] = result.stages
  assert.equal(a.bytes, DEFAULTS.reserve + 50 * MiB + a.layers * (500 * MiB + kv))
  assert.equal(b.bytes, DEFAULTS.reserve + b.layers * (500 * MiB + kv))
  assert.equal(c.bytes, DEFAULTS.reserve + 60 * MiB + 1000 * 512 * 4 + c.layers * (500 * MiB + kv))
  assert.deepEqual(tensorSplit(result), result.stages.map((s) => s.layers))
})

test('the split follows the room each stage has, in bytes', () => {
  const p = plan({ blocks: 30, layer: 100 * MiB, kv: 0, input: 0, output: 0, vocab: 0 })
  // 2:1 room after the reserve.
  const reserve = DEFAULTS.reserve
  const two = assignLayers(p, [{ id: 'a', capacity: reserve + 2000 * MiB }, { id: 'b', capacity: reserve + 1000 * MiB }])
  assert.deepEqual(tensorSplit(two), [20, 10])
  const even = assignLayers(p, [{ id: 'a', capacity: 4 * GiB }, { id: 'b', capacity: 4 * GiB }, { id: 'c', capacity: 4 * GiB }])
  assert.deepEqual(tensorSplit(even), [10, 10, 10])
  // A stage with less room than a block gets none.
  const small = assignLayers(p, [{ id: 'a', capacity: 4 * GiB }, { id: 'b', capacity: reserve + 50 * MiB }, { id: 'c', capacity: 4 * GiB }])
  assert.equal(small.ok, true)
  assert.equal(small.stages[1].layers, 0)
  check(p, small)
  // Blocks of different sizes: the bytes are split, not the count.
  const uneven = { ...p, blockCount: 4, layerBytes: [300 * MiB, 100 * MiB, 100 * MiB, 100 * MiB], kvBytesPerToken: [0, 0, 0, 0] }
  const result = assignLayers(uneven, [{ id: 'a', capacity: reserve + 310 * MiB }, { id: 'b', capacity: reserve + 310 * MiB }])
  assert.deepEqual(tensorSplit(result), [1, 3])
})

test('the head index says which stage keeps the embeddings', () => {
  const p = plan({ blocks: 10, input: 2 * GiB, output: 10 * MiB, other: 30 * MiB })
  // A GPU head goes last: input, other and output on one device.
  const last = assignLayers(p, stages(8, 8), { head: 1 })
  assert.equal(last.ok, true)
  assert.ok(last.stages[1].bytes >= DEFAULTS.reserve + 2 * GiB + 30 * MiB + 10 * MiB)
  assert.ok(last.stages[0].layers > last.stages[1].layers)
  // A CPU head goes first.
  const first = assignLayers(p, stages(8, 8), { head: 0 })
  assert.ok(first.stages[0].layers < first.stages[1].layers)
  check(p, first)
  // An index that is not a stage is the first.
  assert.deepEqual(assignLayers(p, stages(8, 8), { head: 7 }), first)
  assert.deepEqual(assignLayers(p, stages(8, 8), { head: -1 }), first)
})

test('too little memory is refused with how much is missing', () => {
  const p = plan({ blocks: 40, layer: 500 * MiB })
  const result = assignLayers(p, stages(4, 4))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-enough-memory')
  assert.ok(result.coverage > 0 && result.coverage < 1)
  check(p, result)
  // What is missing is the rest of the blocks.
  const covered = result.stages.at(-1).end
  assert.equal(result.missing, (40 - covered) * (500 * MiB + 4096 * 8192))
  // A stage whose fixed part cannot fit stops the plan whatever the split.
  const fixed = assignLayers(plan({ blocks: 2, layer: MiB, output: 8 * GiB }), stages(64, 1))
  assert.equal(fixed.ok, false)
  assert.equal(fixed.reason, 'fixed-does-not-fit')
  assert.ok(fixed.missing >= 7 * GiB)
  // No stages at all.
  const none = assignLayers(p, [])
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-stages')
  assert.equal(none.missing, memoryNeed(p).total)
})

test('when a device leaves, the plan is made again without it', () => {
  const p = plan({ blocks: 40, layer: 500 * MiB })
  const all = stages(8, 8, 8, 8)
  const before = assignLayers(p, all)
  assert.equal(before.ok, true)
  // One goes: the other three still hold it, with more blocks each.
  const without = all.filter((s) => s.id !== 'd1')
  const after = assignLayers(p, without)
  assert.equal(after.ok, true)
  check(p, after)
  assert.deepEqual(after.stages.map((s) => s.id), ['d0', 'd2', 'd3'])
  assert.ok(after.stages.every((s) => s.layers >= before.stages.find((b) => b.id === s.id).layers))
  // Two go: the remaining two cannot, and the plan says so.
  const short = assignLayers(p, all.filter((s) => s.id === 'd0' || s.id === 'd3'))
  assert.equal(short.ok, false)
  assert.ok(short.coverage < 1)
})

test('a 405B model at 16 bits does not fit on 16 GB devices', () => {
  // Llama 3.1 405B: 126 blocks of 3.19B parameters, 128256 x 16384 embeddings
  // and output, 8 KV heads of 128 dims.
  const block = (2 * 16384 * 16384 + 2 * 16384 * 1024 + 3 * 16384 * 53248 + 2 * 16384) * 2
  const embed = 128256 * 16384 * 2
  const p = {
    blockCount: 126,
    layerBytes: new Array(126).fill(block),
    kvBytesPerToken: new Array(126).fill(8 * (128 + 128) * 2),
    inputBytes: embed,
    outputBytes: embed + 16384 * 2,
    otherBytes: 0,
    vocabSize: 128256
  }
  assert.ok(block > 6.3 * GB && block < 6.4 * GB)
  assert.ok(memoryNeed(p).weights > 810 * GB)
  const four = assignLayers(p, stages(16, 16, 16, 16))
  assert.equal(four.ok, false)
  assert.equal(four.reason, 'not-enough-memory')
  assert.ok(four.coverage < 0.2, `coverage ${four.coverage}`)
  // The device with the embeddings holds one block, where a split by layer
  // count would give each of the four a quarter of them.
  assert.equal(four.stages[0].layers, 1)
  assert.ok(four.stages.every((s) => s.layers <= 2 && s.bytes <= s.capacity))
  assert.ok(Math.ceil(126 / 4) > 30)
  assert.ok(four.missing > 700 * GB)
  const one = assignLayers(p, stages(16))
  assert.equal(one.ok, false)
  assert.ok(one.coverage < 0.2)
})

test('garbage numbers count as nothing instead of breaking the plan', () => {
  const p = plan({ blocks: 4, layer: 100 * MiB })
  p.layerBytes[2] = NaN
  p.kvBytesPerToken = undefined
  p.inputBytes = -5
  p.vocabSize = 'many'
  const result = assignLayers(p, [{ id: 'a', capacity: NaN }, null, { id: 'c', capacity: 4 * GiB }, { id: 'd', capacity: Infinity }])
  assert.equal(result.stages.length, 4)
  assert.equal(result.stages[0].capacity, 0)
  assert.equal(result.stages[1].capacity, 0)
  assert.equal(result.stages[3].capacity, 0)
  assert.ok(Number.isFinite(result.missing))
  const need = memoryNeed(p, { contextLength: -1, ubatch: NaN, reserve: -1 })
  assert.equal(need.weights, 3 * 100 * MiB + 60 * MiB)
  assert.equal(need.kv, 0)
  assert.equal(need.reserve, DEFAULTS.reserve)
  assert.ok(Number.isFinite(need.total))
  // A block count no GGUF file has is no blocks, not a loop without end or
  // an array too large to make.
  for (const blockCount of [1e9, 4097, Infinity, -1, 2.5, '10', undefined]) {
    const odd = { ...plan(), blockCount }
    const t0 = performance.now()
    assert.equal(memoryNeed(odd).layers, 0, String(blockCount))
    const result = assignLayers(odd, stages(1))
    assert.ok(performance.now() - t0 < 100 * slowdown())
    assert.deepEqual(result.stages.map((s) => s.layers), [0])
  }
  // No per-block lists at all.
  assert.equal(memoryNeed({ blockCount: 3 }).weights, 0)
  assert.equal(assignLayers({ blockCount: 3 }, stages(1)).ok, true)
})

// A mixture of experts: `experts` of each block are routed experts, of
// which a token reads `share`.
function moe ({ blocks = 10, dense = 20 * MiB, experts = 200 * MiB, share = 1 / 16, kv = 4096, input = 50 * MiB, output = 60 * MiB, vocab = 1000 } = {}) {
  return {
    ...plan({ blocks, layer: dense + experts, kv, input, output, vocab }),
    expertLayerBytes: new Array(blocks).fill(experts),
    activeLayerBytes: new Array(blocks).fill(dense + experts * share),
    experts: { count: 16, used: 1 }
  }
}

test('placeExperts: a dense model, or one that fits, stays in fast memory with no flags', () => {
  const d = plan()
  const need = memoryNeed(d).total
  assert.equal(hasExperts(d), false)
  for (const fast of [need, need - 1]) {
    const placed = placeExperts(d, { fast, storage: true })
    assert.equal(placed.ok, fast >= need)
    assert.equal(placed.placement, null)
    assert.deepEqual({ ram: placed.bytes.ram, storage: placed.bytes.storage }, { ram: 0, storage: 0 })
  }
  // Nothing in the expert list: dense too.
  assert.equal(hasExperts({ ...d, expertLayerBytes: new Array(10).fill(0) }), false)
  const m = moe()
  assert.equal(hasExperts(m), true)
  const all = placeExperts(m, { fast: memoryNeed(m).total })
  assert.equal(all.ok, true)
  assert.equal(all.cpuBlocks, 0)
  assert.equal(all.placement, null)
  assert.equal(all.bytes.fast, memoryNeed(m).total)
  // A token reads every dense part, its share of the experts and the output.
  assert.equal(all.active.fast, 10 * (20 * MiB + 200 * MiB / 16) + 60 * MiB)
})

test('placeExperts: experts that do not fit go to RAM, then to the model file on disk', () => {
  const m = moe()
  const need = memoryNeed(m).total
  const dense = need - 10 * 200 * MiB
  // Room for the dense parts and 6 blocks of experts: the first 4 leave.
  const fast = dense + 6 * 200 * MiB + 10 * MiB
  const ram = placeExperts(m, { fast, ram: 8 * GiB })
  assert.equal(ram.ok, true)
  assert.equal(ram.cpuBlocks, 4)
  assert.deepEqual(ram.bytes, { fast: dense + 6 * 200 * MiB, ram: 4 * 200 * MiB, storage: 0 })
  assert.deepEqual(ram.placement, { cpuMoe: 4, loadMode: 'none' })
  assert.equal(ram.active.ram, 4 * 200 * MiB / 16)
  assert.equal(ram.active.fast + ram.active.ram, all(m))
  // Not enough RAM: refused, unless the device has the file.
  assert.equal(placeExperts(m, { fast, ram: 500 * MiB }).ok, false)
  assert.equal(placeExperts(m, { fast, ram: 500 * MiB }).missing, 300 * MiB)
  const disk = placeExperts(m, { fast, ram: 500 * MiB, storage: true })
  assert.deepEqual(disk.bytes, { fast: dense + 6 * 200 * MiB, ram: 500 * MiB, storage: 300 * MiB })
  assert.deepEqual(disk.placement, { cpuMoe: 4, loadMode: 'mmap', repack: false })
  assert.ok(Math.abs(disk.active.storage - 300 * MiB / 16) < 1)
  // Unified memory: no RAM beside it, so the disk takes them all.
  const mac = placeExperts(m, { fast, storage: true })
  assert.deepEqual(mac.bytes, { fast: dense + 6 * 200 * MiB, ram: 0, storage: 800 * MiB })
  // Every block's experts out: 'all'.
  assert.equal(placeExperts(m, { fast: dense, storage: true }).placement.cpuMoe, 'all')
  // The dense parts must fit in fast memory whatever else there is.
  const short = placeExperts(m, { fast: dense - 1, ram: 64 * GiB, storage: true })
  assert.equal(short.ok, false)
  assert.equal(short.missing, 1)
  // Without a GPU the blocks are in RAM anyway: only how the file is read.
  assert.deepEqual(placeExperts(m, { fast, storage: true, gpu: false }).placement, { loadMode: 'mmap', repack: false })
})

test('placeExperts: a dense model run alone beside a discrete GPU keeps its first blocks in RAM, never on disk', () => {
  const d = plan()
  const need = memoryNeed(d).total
  const block = memoryNeed(plan({ blocks: 1 })).layers
  // Room for all but 3 blocks and a little: the first 3 run on the CPU, and
  // llama.cpp is told nothing, as it fits a dense model itself.
  const fast = need - 3 * block + MiB
  const placed = placeExperts(d, { fast, ram: 8 * GiB, storage: true })
  assert.equal(placed.ok, true)
  assert.equal(placed.cpuBlocks, 3)
  assert.deepEqual(placed.bytes, { fast: need - 3 * block, ram: 3 * block, storage: 0 })
  assert.deepEqual(placed.active, { fast: 7 * 100 * MiB + 60 * MiB, ram: 3 * 100 * MiB, storage: 0 })
  assert.equal(placed.placement, null)
  // GPU memory and RAM together too small: refused, by what is missing.
  const short = placeExperts(d, { fast, ram: 2 * block })
  assert.equal(short.ok, false)
  assert.equal(short.missing, block)
  assert.equal(short.bytes.ram, 0)
  // The embeddings, the output layer and the reserve stay in fast memory.
  const tiny = placeExperts(d, { fast: need - 10 * block - 1, ram: 64 * GiB })
  assert.equal(tiny.ok, false)
  assert.equal(tiny.missing, 1)
  assert.equal(placeExperts(d, { fast: need - 10 * block, ram: 64 * GiB }).cpuBlocks, 10)
  // Without a GPU the blocks are in that memory already, and a stage of a
  // split runs its blocks where the head put them.
  for (const opts of [{ gpu: false }, { start: 2 }, { end: 8 }, { last: false }, { head: false }]) {
    const p = placeExperts(d, { fast, ram: 8 * GiB, ...opts })
    assert.equal(p.ok, false, JSON.stringify(opts))
    assert.equal(p.bytes.ram, 0, JSON.stringify(opts))
  }
})

function all (m) {
  return m.activeLayerBytes.reduce((a, b) => a + b, 0) + m.outputBytes
}

test('placeExperts: fast memory left after whole blocks caches experts on a discrete GPU', () => {
  const m = moe({ experts: 1024 * MiB })
  const dense = memoryNeed(m).total - 10 * 1024 * MiB
  // Room for 6 blocks and half of another: the half is a cache, less a margin.
  const fast = dense + 6.5 * 1024 * MiB
  const placed = placeExperts(m, { fast, ram: 8 * GiB, cache: true })
  assert.equal(placed.cpuBlocks, 4)
  assert.equal(placed.cache, 256 * MiB)
  // llama.cpp keeps no cache of experts it has repacked.
  assert.deepEqual(placed.placement, { cpuMoe: 4, moeCacheMiB: 256, loadMode: 'none', repack: false })
  assert.equal(placed.bytes.fast, dense + 6 * 1024 * MiB + 256 * MiB)
  // A token finds a share of those experts there.
  const plain = placeExperts(m, { fast, ram: 8 * GiB })
  assert.ok(placed.active.ram < plain.active.ram)
  assert.ok(Math.abs(placed.active.fast + placed.active.ram - all(m)) < 1)
  // Too little left over is no cache.
  assert.equal(placeExperts(m, { fast: dense + 6 * 1024 * MiB + 300 * MiB, ram: 8 * GiB, cache: true }).cache, 0)
})

test('placeExperts: never a cache llama-server would exit on', () => {
  // 16 experts of 64 MiB a block. llama-server needs room for one more
  // expert than a token uses ("MoE cache is too small to hold the experts
  // of one token" on b12063), and gets twice that or none.
  const one = moe({ experts: 1024 * MiB })
  assert.equal(minExpertCache(one), 2 * 64 * MiB)
  const three = { ...one, experts: { count: 16, used: 3 } }
  assert.equal(minExpertCache(three), 4 * 64 * MiB)
  const dense = memoryNeed(one).total - 10 * 1024 * MiB
  // 256 MiB left over: enough when a token uses one expert, not three.
  const fast = dense + 6.5 * 1024 * MiB
  assert.equal(placeExperts(one, { fast, ram: 8 * GiB, cache: true }).cache, 256 * MiB)
  const short = placeExperts(three, { fast, ram: 8 * GiB, cache: true })
  assert.equal(short.cache, 0)
  assert.deepEqual(short.placement, { cpuMoe: 4, loadMode: 'none' })
  // 768 MiB left over is enough for three.
  assert.equal(placeExperts(three, { fast: dense + 7 * 1024 * MiB - 256 * MiB, ram: 8 * GiB, cache: true }).cache, 512 * MiB)
  // Nor a cache smaller than what a token reads of the experts it caches:
  // here half of each block's, 2 GiB of the four in RAM.
  const busy = moe({ experts: 1024 * MiB, share: 1 / 2 })
  assert.equal(placeExperts(busy, { fast, ram: 8 * GiB, cache: true }).cache, 0)
  // A plan that does not say how many experts a token uses gets none.
  const { experts, ...unknown } = one
  assert.equal(minExpertCache(unknown), 0)
  assert.equal(placeExperts(unknown, { fast, ram: 8 * GiB, cache: true }).cache, 0)
  assert.equal(minExpertCache(plan()), 0)
})

test('placeExperts: a range of blocks, with or without the embeddings and the output layer', () => {
  const m = moe()
  // A pipeline head that ends it runs the last blocks and keeps both.
  const tail = placeExperts(m, { start: 6, end: 10, fast: 2 * GiB })
  assert.equal(tail.ok, true)
  assert.equal(tail.placement, null)
  const fixed = DEFAULTS.reserve + 50 * MiB + 60 * MiB + 1000 * DEFAULTS.ubatch * 4
  assert.equal(tail.bytes.fast, fixed + 4 * (220 * MiB + 4096 * 8192))
  // Without the output layer: less to hold and nothing of it to read.
  const first = placeExperts(m, { start: 0, end: 4, last: false, fast: 2 * GiB })
  assert.equal(first.bytes.fast, DEFAULTS.reserve + 50 * MiB + 4 * (220 * MiB + 4096 * 8192))
  assert.equal(first.active.fast, 4 * (20 * MiB + 200 * MiB / 16))
  // The experts that leave are the first of the range.
  const tight = placeExperts(m, { start: 6, end: 10, fast: fixed + 4 * (20 * MiB + 4096 * 8192) + 2 * 200 * MiB, storage: true })
  assert.equal(tight.cpuBlocks, 2)
  assert.equal(tight.placement.cpuMoe, 2)
})

test('a head with RAM or the model file holds what the stages cannot', () => {
  const m = moe({ blocks: 20 })
  const need = memoryNeed(m).total
  // Two stages of a third each and a head of a third: not in memory.
  const third = Math.floor(need / 3)
  const list = [{ id: 's0', capacity: third }, { id: 's1', capacity: third }, { id: 'h', capacity: third }]
  assert.equal(assignLayers(m, list, { head: 2 }).ok, false)
  // The head's RAM takes the experts its GPU memory cannot.
  const ram = assignLayers(m, [list[0], list[1], { ...list[2], ram: 8 * GiB }], { head: 2 })
  assert.equal(ram.ok, true)
  check(m, ram)
  // The stages are packed full, and the head has the rest.
  for (const s of ram.stages.slice(0, 2)) assert.ok(s.capacity - s.bytes < 220 * MiB + 4096 * 8192 + DEFAULTS.reserve, s.id)
  assert.equal(ram.tiers.stage, 2)
  assert.ok(ram.tiers.bytes.ram > 0)
  assert.equal(ram.tiers.bytes.storage, 0)
  assert.equal(ram.tiers.placement.cpuMoe, ram.tiers.cpuBlocks)
  assert.equal(ram.stages[2].bytes, ram.tiers.bytes.fast)
  // With the file instead: the disk.
  const disk = assignLayers(m, [list[0], list[1], { ...list[2], storage: true }], { head: 2 })
  assert.equal(disk.ok, true)
  assert.ok(disk.tiers.bytes.storage > 0)
  assert.deepEqual(disk.stages.map((s) => s.layers), ram.stages.map((s) => s.layers))
  // A CPU head goes first and the stages pack in from the end.
  const cpu = assignLayers(m, [{ ...list[2], storage: true, gpu: false }, list[0], list[1]], { head: 0 })
  assert.equal(cpu.ok, true)
  check(m, cpu)
  assert.equal(cpu.tiers.stage, 0)
  assert.equal(cpu.tiers.placement.cpuMoe, undefined)
  // The last stage keeps the output layer, whatever the head's disk holds:
  // one with room for its reserve but not for that is no plan.
  const tiny = { id: 's1', capacity: DEFAULTS.reserve + 30 * MiB }
  assert.equal(assignLayers(m, [{ ...list[2], storage: true, gpu: false }, list[0], tiny], { head: 0 }).ok, false)
  // Stages never keep experts anywhere but their own memory.
  assert.equal(assignLayers(m, [{ ...list[0], ram: 64 * GiB, storage: true }, list[1], list[2]], { head: 2 }).ok, false)
  // Dense models never leave fast memory, whatever the head has.
  const d = plan({ blocks: 20, layer: 220 * MiB })
  const dthird = Math.floor(memoryNeed(d).total / 3)
  const dlist = [{ id: 's0', capacity: dthird }, { id: 's1', capacity: dthird }, { id: 'h', capacity: dthird, ram: 64 * GiB, storage: true }]
  const dense = assignLayers(d, dlist, { head: 2 })
  assert.equal(dense.ok, false)
  assert.equal(dense.tiers, undefined)
  // In memory, the split is the one it always was.
  const roomy = [{ id: 's0', capacity: need }, { id: 'h', capacity: need, ram: 64 * GiB, storage: true }]
  assert.deepEqual(assignLayers(m, roomy, { head: 1 }), assignLayers(m, roomy.map(({ id, capacity }) => ({ id, capacity })), { head: 1 }))
})

test('projectorNeed: a vision projector and the buffers it encodes images with', () => {
  // Qwen3.5 0.8B's 195 MiB projector: llama.cpp reserved 186 MiB of buffers.
  assert.equal(projectorNeed(195 * MiB), 195 * MiB + 256 * MiB)
  assert.ok(projectorNeed(195 * MiB) - 195 * MiB >= 186 * MiB)
  // A larger one: half of it again.
  assert.equal(projectorNeed(860 * MiB), 860 * MiB + 430 * MiB)
  for (const bytes of [0, -1, NaN, undefined, null, 'x']) assert.equal(projectorNeed(bytes), 0)
})
