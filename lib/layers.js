// The layer manager: which device holds which transformer blocks.
//
// Capacity is counted in bytes, not layers. A 16 GB device that also keeps
// the embeddings holds one block of a 126-block 405B model at 16 bits, where
// a split by layer count would hand it a quarter of the blocks if it were one
// of four devices. Unified memory (Apple silicon) is one pool, so a device
// reports one number. When the devices together cannot hold the model, the
// plan says so and pipeline execution is refused rather than forced onto
// them.
//
// A mixture of experts reads only a few of its experts per token, so the
// device that runs it (alone, or as a pipeline head) can keep the experts in
// slower memory than the rest: GPU memory while it lasts, then RAM, then
// pages of the model file on disk. See placeExperts.

const MiB = 1024 * 1024
// Fast memory left over is a cache of the experts kept in CPU memory only
// past this size, and a little of it stays free: a discrete GPU's free memory
// is counted to the byte. It is also never less than twice what llama.cpp
// needs to start with one (minExpertCache), which covers rounding and a
// second GPU it would split the cache with, nor less than a token reads of
// the experts it caches: llama.cpp copies every expert the cache misses to
// the GPU, and a cache that cannot hold one token's experts misses most of
// them on every token (88% in a test on b12063).
const MIN_CACHE = 64 * MiB
const CACHE_MARGIN = 256 * MiB

export const DEFAULTS = Object.freeze({
  contextLength: 8192,
  // Compute buffers, scratch and the runtime itself, per device.
  reserve: 384 * MiB,
  // Prompt batch llama.cpp evaluates at once; the last device keeps a logits
  // buffer of vocabulary x batch floats.
  ubatch: 512,
  // Requests a llama-server runs at once (the engine runs at least 2, and
  // counts more when it runs more). A sliding-window block keeps the window
  // for each of them.
  sequences: 4
})

// The reserve a placement keeps on a device with `fast` bytes of fast
// memory. llama.cpp's compute buffers grow with the model, so with the
// memory it fills: RESERVE_SHARE of it, from DEFAULTS.reserve to
// RESERVE_MAX. A 154 GB model's buffers took 2.2 GB of a 96 GB card that
// kept 384 MiB for them, and that start ran out of memory after a minute of
// loading.
const RESERVE_SHARE = 0.03
const RESERVE_MAX = 4096 * MiB
export function reserveFor (fast) {
  return Math.min(RESERVE_MAX, Math.max(DEFAULTS.reserve, (Number.isFinite(fast) ? fast : 0) * RESERVE_SHARE))
}

function bytes (v) {
  return Number.isFinite(v) && v > 0 ? v : 0
}

// GGUF files have at most 4096 blocks; a plan that says otherwise has none,
// rather than a loop that never ends.
function blockCount (plan) {
  const n = plan?.blockCount
  return Number.isInteger(n) && n > 0 && n <= 4096 ? n : 0
}

function settings (opts) {
  return {
    contextLength: bytes(opts.contextLength) || DEFAULTS.contextLength,
    reserve: Number.isFinite(opts.reserve) && opts.reserve >= 0 ? opts.reserve : DEFAULTS.reserve,
    ubatch: bytes(opts.ubatch) || DEFAULTS.ubatch,
    sequences: bytes(opts.sequences) || DEFAULTS.sequences
  }
}

// Tokens of KV cache block i keeps: the whole context, or for a
// sliding-window block the window for every request plus one batch, which
// llama.cpp rounds up to 256 cells.
function kvTokens (plan, i, s) {
  const window = plan.kvWindow?.[i]
  if (!(Number.isInteger(window) && window > 0)) return s.contextLength
  return Math.ceil(Math.min(s.contextLength, window * s.sequences + s.ubatch) / 256) * 256
}

function layerCost (plan, i, s) {
  return bytes(plan.layerBytes?.[i]) + bytes(plan.kvBytesPerToken?.[i]) * kvTokens(plan, i, s)
}

function logitsBytes (plan, s) {
  return bytes(plan.vocabSize) * s.ubatch * 4
}

// Bytes a model needs in total for a context length, the number the
// scheduler compares with the memory the devices offer.
export function memoryNeed (plan, opts = {}) {
  const s = settings(opts)
  let layers = 0
  let kv = 0
  for (let i = 0, n = blockCount(plan); i < n; i++) {
    layers += bytes(plan.layerBytes?.[i])
    kv += bytes(plan.kvBytesPerToken?.[i]) * kvTokens(plan, i, s)
  }
  const other = bytes(plan.inputBytes) + bytes(plan.outputBytes) + bytes(plan.otherBytes)
  const fixed = other + logitsBytes(plan, s)
  return { weights: layers + other, kv, fixed, layers: layers + kv, total: layers + kv + fixed + s.reserve, reserve: s.reserve }
}

// Memory a vision projector takes beside its model, on the device that
// runs the model: its weights, and the buffers llama.cpp encodes an image
// with, which grow with the projector: 186 MiB for a 195 MiB one (Qwen3.5
// 0.8B's), counted here as 256 MiB or half the projector, the larger.
export const VISION_BUFFER = 256 * MiB

export function projectorNeed (bytes) {
  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes + Math.max(VISION_BUFFER, bytes / 2)) : 0
}

// The most tokens llama.cpp gives one picture (--image-max-tokens) on a
// model that reads pictures at any size, as Qwen's do. A Mac screenshot at
// its full 3,024 by 1,964 took Qwen3.5 4,054 tokens, half of an 8,192
// context, so a long chat left it no room. At this many it is drawn about
// 1,800 pixels wide, and its small print still reads.
export const PICTURE_TOKENS = 2048

// Split the blocks into contiguous ranges, one per stage, in stage order.
//
// stages: [{ id, capacity }] in device order. The stage at `head` (default 0)
// keeps the input embeddings, which llama.cpp holds on the head's CPU. The
// last stage keeps the output layer. Every stage keeps `reserve` free. Each
// stage gets a share of the blocks in proportion to the room it has left, as
// near as whole blocks allow, and a stage with too little room gets none.
//
// Returns { ok, coverage, stages: [{ id, start, end, layers, bytes, capacity }],
// missing } where `end` is exclusive and `missing` is how many bytes short the
// devices are when ok is false. When ok is false the stages show the most the
// devices could hold, from the first block on.
export function assignLayers (plan, stages, opts = {}) {
  const s = settings(opts)
  const n = blockCount(plan)
  if (!Array.isArray(stages) || stages.length === 0) {
    return { ok: false, coverage: 0, stages: [], missing: memoryNeed(plan, opts).total, reason: 'no-stages' }
  }
  const count = stages.length
  const head = Number.isInteger(opts.head) && opts.head >= 0 && opts.head < count ? opts.head : 0

  const capacity = stages.map((stage) => bytes(stage?.capacity))
  const fixed = stages.map((_, i) => {
    let b = s.reserve
    if (i === head) b += bytes(plan.inputBytes) + bytes(plan.otherBytes)
    if (i === count - 1) b += bytes(plan.outputBytes) + logitsBytes(plan, s)
    return b
  })
  const room = capacity.map((c, i) => Math.max(0, c - fixed[i]))
  // Fixed parts that do not fit are a hard stop whatever the split.
  const fixedShort = capacity.reduce((short, c, i) => short + Math.max(0, fixed[i] - c), 0)

  // prefix[i] is the cost of blocks 0..i-1, KV cache included.
  const prefix = new Array(n + 1)
  prefix[0] = 0
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + layerCost(plan, i, s)
  const span = (from, to) => prefix[to] - prefix[from]

  // reach[k]: the first block that stages k.. can hold together, each
  // packing in as many blocks as fit, filled from the last stage backwards.
  // The model fits exactly when reach[0] is 0, and a stage can end anywhere
  // at or past reach[k + 1] without leaving the later stages too much.
  const reach = new Array(count + 1)
  reach[count] = n
  for (let k = count - 1; k >= 0; k--) {
    let i = reach[k + 1]
    while (i > 0 && span(i - 1, reach[k + 1]) <= room[k]) i--
    reach[k] = i
  }
  const fits = reach[0] === 0

  const totalRoom = room.reduce((a, b) => a + b, 0)
  const out = stages.map((stage, k) => ({ id: stage?.id, start: 0, end: 0, layers: 0, bytes: fixed[k], capacity: capacity[k] }))
  let start = 0
  let roomBefore = 0
  for (let k = 0; k < count; k++) {
    roomBefore += room[k]
    let end = start
    while (end < n && span(start, end + 1) <= room[k]) end++
    if (fits) {
      // Proportional share, counted from the first block so rounding does
      // not drift from stage to stage: the end closest to the target among
      // those that leave the rest to stages that can hold it.
      const target = totalRoom > 0 ? prefix[n] * (roomBefore / totalRoom) : 0
      const last = end
      end = k === count - 1 ? n : Math.max(start, reach[k + 1])
      for (let e = end + 1; e <= last; e++) {
        if (Math.abs(prefix[e] - target) < Math.abs(prefix[end] - target)) end = e
      }
    }
    out[k].start = start
    out[k].end = end
    out[k].layers = end - start
    out[k].bytes += span(start, end)
    start = end
  }

  const ok = fits && fixedShort === 0
  const result = {
    ok,
    coverage: n > 0 ? start / n : 1,
    stages: out,
    missing: ok ? 0 : fixedShort + span(start, n),
    reason: ok ? null : (fixedShort > 0 ? 'fixed-does-not-fit' : 'not-enough-memory')
  }
  if (ok) return result
  // In memory the stages cannot hold it, but a head with RAM or the model
  // file may keep experts there.
  return assignTiered(plan, stages, { head, s, capacity, fixed, room, span, n }) || result
}

// The other stages hold all the blocks they can, packed away from the head,
// in their own memory as always. The head runs the blocks left over, with
// their experts in its RAM or on its disk where its fast memory runs out.
// Packing leaves the head as little as possible, and that is right: a token
// reads every block in turn whichever device holds it, so the split does not
// change the time, but every expert left out of fast memory slows it.
function assignTiered (plan, stages, { head, s, capacity, fixed, room, span, n }) {
  const lead = stages[head]
  const ram = bytes(lead?.ram)
  const storage = lead?.storage === true
  if (!ram && !storage) return null
  const table = tierTable(plan, s)
  if (!table) return null
  const count = stages.length
  const ranges = new Array(count)
  let from = 0
  for (let k = 0; k < head; k++) {
    let end = from
    while (end < n && span(from, end + 1) <= room[k]) end++
    ranges[k] = [from, end]
    from = end
  }
  let to = n
  for (let k = count - 1; k > head; k--) {
    let start = to
    while (start > from && span(start - 1, to) <= room[k]) start--
    ranges[k] = [start, to]
    to = start
  }
  ranges[head] = [from, to]
  // A stage whose own fixed part does not fit is a hard stop, as above.
  for (let k = 0; k < count; k++) if (k !== head && fixed[k] > capacity[k]) return null
  const placed = placeRange(table, from, to, {
    fast: capacity[head],
    fixed: fixed[head],
    output: head === count - 1 ? bytes(plan.outputBytes) : 0,
    ram,
    storage,
    gpu: lead?.gpu !== false,
    cache: false
  })
  if (!placed.ok) return null
  return {
    ok: true,
    coverage: 1,
    stages: stages.map((stage, k) => {
      const [start, end] = ranges[k]
      return { id: stage?.id, start, end, layers: end - start, bytes: k === head ? placed.bytes.fast : fixed[k] + span(start, end), capacity: capacity[k] }
    }),
    missing: 0,
    reason: null,
    tiers: { stage: head, ...placed }
  }
}

function activeLayer (plan, i) {
  const active = plan.activeLayerBytes
  return Array.isArray(active) && active.length === plan.blockCount ? bytes(active[i]) : bytes(plan.layerBytes?.[i])
}

// Per-block running sums for placing experts, made once per plan and
// settings: the scheduler places the same model on many devices. A plan is
// not changed once it is made.
const tables = new WeakMap()

function tierTable (plan, s) {
  if (!plan || typeof plan !== 'object') return null
  const key = `${s.contextLength}:${s.ubatch}:${s.sequences}`
  let kept = tables.get(plan)
  if (kept?.has(key)) return kept.get(key)
  const n = blockCount(plan)
  let table = null
  if (n > 0 && Array.isArray(plan.expertLayerBytes)) {
    // dense: what must be in fast memory (the block less its experts, and
    // its KV cache). activeExperts: what a token reads of the experts, which
    // is what it reads of the block less the dense part it reads whole.
    const dense = new Array(n + 1).fill(0)
    const experts = new Array(n + 1).fill(0)
    const active = new Array(n + 1).fill(0)
    const activeExperts = new Array(n + 1).fill(0)
    for (let i = 0; i < n; i++) {
      const layer = bytes(plan.layerBytes?.[i])
      const e = Math.min(layer, bytes(plan.expertLayerBytes[i]))
      const a = activeLayer(plan, i)
      dense[i + 1] = dense[i] + layerCost(plan, i, s) - e
      experts[i + 1] = experts[i] + e
      active[i + 1] = active[i] + a
      activeExperts[i + 1] = activeExperts[i] + (e > 0 ? Math.min(e, Math.max(0, a - (layer - e))) : 0)
    }
    // A plan that does not say how many experts a token uses gets no cache.
    const least = minExpertCache(plan)
    if (experts[n] > 0) table = { dense, experts, active, activeExperts, minCache: least > 0 ? 2 * least : Infinity }
  }
  if (!kept) tables.set(plan, (kept = new Map()))
  kept.set(key, table)
  return table
}

// Whether a plan has experts that can sit outside fast memory.
export function hasExperts (plan, opts = {}) {
  return !!tierTable(plan, settings(opts))
}

// The smallest GPU cache of experts llama-server starts with, in bytes: it
// holds whole experts and must fit one more than a token uses in a block
// (b12063 exits on less: "MoE cache is too small to hold the experts of one
// token"). 0 when the plan does not say how many experts there are.
export function minExpertCache (plan) {
  const count = plan?.experts?.count
  const used = plan?.experts?.used
  const n = blockCount(plan)
  if (!(Number.isInteger(count) && count > 0 && Number.isInteger(used) && used > 0) || !Array.isArray(plan.expertLayerBytes)) return 0
  let largest = 0
  for (let i = 0; i < n; i++) largest = Math.max(largest, Math.min(bytes(plan.layerBytes?.[i]), bytes(plan.expertLayerBytes[i])))
  return Math.ceil(largest / count) * (Math.min(used, count) + 1)
}

// Where one device keeps blocks [start, end) of a model across its memory
// tiers. Their dense parts and KV cache, and the reserve, embeddings and
// output layer it holds (head, last), must fit in `fast` memory: GPU memory,
// the one pool of unified memory, or RAM on a device without a GPU. Their
// experts take the fast memory left, then `ram` (system RAM next to a
// discrete GPU), then, when `storage` is allowed (a device that has the model
// file), stay pages of the file that the system reads from disk as tokens
// need them. llama.cpp keeps the experts of the first N blocks in CPU memory,
// so those are the ones that leave. `gpu`: the device keeps the dense part on
// a GPU; `cache`: fast memory left over may cache the experts kept in CPU
// memory (a discrete GPU, running on its own).
//
// A dense model run alone beside a discrete GPU puts its first blocks in
// `ram` instead, run by the CPU, as llama.cpp's --fit does.
//
// Returns { ok, missing, cpuBlocks, bytes: { fast, ram, storage } held in
// each tier, active: { fast, ram, storage } read per generated token from
// each, cache (bytes), placement } where placement is what llama-server is
// told ({ cpuMoe, moeCacheMiB, loadMode, repack }), or null when it all
// stays in fast memory or llama.cpp fits a dense model itself.
export function placeExperts (plan, opts = {}) {
  const s = settings(opts)
  const n = blockCount(plan)
  const start = Number.isInteger(opts.start) && opts.start >= 0 && opts.start <= n ? opts.start : 0
  const end = Number.isInteger(opts.end) && opts.end >= start && opts.end <= n ? opts.end : n
  const last = opts.last !== false
  let fixed = s.reserve
  if (opts.head !== false) fixed += bytes(plan?.inputBytes) + bytes(plan?.otherBytes)
  if (last) fixed += bytes(plan?.outputBytes) + logitsBytes(plan || {}, s)
  const options = {
    fast: bytes(opts.fast),
    fixed,
    output: last ? bytes(plan?.outputBytes) : 0,
    ram: bytes(opts.ram),
    storage: opts.storage === true,
    gpu: opts.gpu !== false,
    cache: opts.cache === true
  }
  const table = tierTable(plan, s)
  if (table) return placeRange(table, start, end, options)
  const alone = start === 0 && end === n && last && opts.head !== false
  return placeDense(plan, s, start, end, { ...options, ram: alone && options.gpu ? options.ram : 0 })
}

// Every block dense: in fast memory, or with the first ones in `ram`.
function placeDense (plan, s, start, end, { fast, fixed, output, ram }) {
  let need = fixed
  let active = output
  for (let i = start; i < end; i++) {
    need += layerCost(plan, i, s)
    active += activeLayer(plan, i)
  }
  let cpuBlocks = 0
  let cpu = 0
  let cpuActive = 0
  const stop = ram > 0 ? end : start
  for (let i = start; i < stop && need - cpu > fast; i++) {
    cpu += layerCost(plan, i, s)
    cpuActive += activeLayer(plan, i)
    cpuBlocks++
  }
  const missing = Math.max(0, need - cpu - fast) + Math.max(0, cpu - ram)
  if (missing > 0) return { ok: false, missing, cpuBlocks: 0, bytes: { fast: need, ram: 0, storage: 0 }, active: { fast: active, ram: 0, storage: 0 }, cache: 0, placement: null }
  return { ok: true, missing: 0, cpuBlocks, bytes: { fast: need - cpu, ram: cpu, storage: 0 }, active: { fast: active - cpuActive, ram: cpuActive, storage: 0 }, cache: 0, placement: null }
}

function placeRange (t, start, end, { fast, fixed, output, ram, storage, gpu, cache }) {
  const dense = fixed + t.dense[end] - t.dense[start]
  const experts = t.experts[end] - t.experts[start]
  const refused = (missing) => ({ ok: false, missing, cpuBlocks: 0, bytes: { fast: 0, ram: 0, storage: 0 }, active: { fast: 0, ram: 0, storage: 0 }, cache: 0, placement: null })
  if (dense > fast) return refused(dense - fast + (storage ? 0 : Math.max(0, experts - ram)))
  const room = fast - dense
  // The fewest blocks, from the first, whose experts leave fast memory.
  let lo = 0
  let hi = end - start
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (t.experts[end] - t.experts[start + mid] <= room) hi = mid
    else lo = mid + 1
  }
  const cpuBlocks = lo
  const cpu = t.experts[start + cpuBlocks] - t.experts[start]
  const inRam = Math.min(cpu, ram)
  const onDisk = cpu - inRam
  if (onDisk > 0 && !storage) return refused(onDisk)
  // What a token reads of the experts that left, shared out by bytes.
  const cpuActive = t.activeExperts[start + cpuBlocks] - t.activeExperts[start]
  let ramActive = cpu > 0 ? cpuActive * inRam / cpu : 0
  let diskActive = cpuActive - ramActive
  let fastActive = t.active[end] - t.active[start] - cpuActive + output
  // What fast memory has left after whole blocks of experts caches some of
  // the rest: a token finds there about the share of them it holds.
  let cacheBytes = 0
  if (cache && gpu && cpu > 0) {
    const left = room - (experts - cpu)
    const c = Math.min(cpu, Math.floor(Math.max(0, left - CACHE_MARGIN) / MiB) * MiB)
    if (c >= Math.max(MIN_CACHE, t.minCache, cpuActive)) cacheBytes = c
  }
  if (cacheBytes > 0) {
    const hit = cacheBytes / cpu
    fastActive += (ramActive + diskActive) * hit
    ramActive *= 1 - hit
    diskActive *= 1 - hit
  }
  let placement = null
  if (cpu > 0) {
    placement = {}
    if (gpu) placement.cpuMoe = cpuBlocks >= end - start ? 'all' : cpuBlocks
    if (cacheBytes > 0) placement.moeCacheMiB = Math.floor(cacheBytes / MiB)
    if (onDisk > 0) {
      // Pages of the file: repacking would copy the experts into memory.
      placement.loadMode = 'mmap'
      placement.repack = false
    } else {
      // Experts read into RAM once, as llama.cpp advises for weights kept in
      // CPU memory, rather than pages the system may drop.
      placement.loadMode = 'none'
      // llama.cpp turns its cache off when it has repacked the experts.
      if (cacheBytes > 0) placement.repack = false
    }
  }
  return {
    ok: true,
    missing: 0,
    cpuBlocks,
    bytes: { fast: dense + experts - cpu + cacheBytes, ram: inRam, storage: onDisk },
    active: { fast: fastActive, ram: ramActive, storage: diskActive },
    cache: cacheBytes,
    placement
  }
}

// llama.cpp's --tensor-split takes proportions per device; given whole block
// counts it places exactly that many contiguous blocks on each device in
// device order.
export function tensorSplit (assignment) {
  return assignment.stages.map((s) => s.layers)
}
