// How many devices a model needs (paper Sections 10.1 and 13.2), from the
// real GGUF headers of models on Hugging Face. Only headers are fetched, with
// HTTP Range requests: a few megabytes per model, never the weights.
//
//   node bench/capacity.js         prints the rows as JSON; run.js writes them
//                                  to bench/results/capacity.json
//
// Each row: { label, repo, quant, arch, blocks, parameters, files, fileBytes,
// headerBytesFetched, needBytes, devices: { <GB>: count or null }, experts,
// ssd }, where count is the fewest devices of that size, each lending three
// quarters of it, that hold the model at an 8k context in memory, and null
// means none can.
//
// A mixture of experts reads only some of its experts per token, so the
// device that runs it (alone, or as a pipeline head) may keep the experts
// that do not fit in its memory as pages of the model file on its disk. For
// those models `experts` is { count, used, bytes, activeBytes }: experts per
// block and per token, the bytes of expert weights that may leave memory,
// and what a token reads of the whole model. `ssd` is that tier, each device
// with a 2 TB SSD that holds the file:
//
//   { bytes, read, fits, devices: { <GB>: count or null },
//     one: { <GB>: { ok, fromDisk, tokensPerSecond, diskGiB, readPerTokenGB } },
//     memory: { <GB>: { devices, tokensPerSecond } } }
//
// devices: the fewest devices when the head may page experts from its SSD.
// one: one device alone, as the scheduler plans it with the disk allowed:
// whether it can, whether it reads from the disk, its estimated speed, the
// GiB of the model left on the disk and the GB a token reads from it.
// memory: the scheduler's estimate for the plan in memory over that many
// devices, null past the 14 devices one pipeline can have. Dense rows have
// experts and ssd null: a token reads every dense block whole, so the
// scheduler never leaves one on a disk.

import { readGGUF, modelPlan } from '../lib/gguf.js'
import { memoryNeed, assignLayers, placeExperts, hasExperts } from '../lib/layers.js'
import { schedule, DEFAULT_CONSTRAINTS } from '../lib/scheduler.js'
import { isMain, sleep } from './common.js'

const GiB = 1024 ** 3
// What each device lends of its memory.
const LEND = 0.75

export const MODELS = [
  { label: 'Qwen3.5 0.8B', repo: 'ggml-org/Qwen3.5-0.8B-GGUF', quant: 'Q4_0' },
  { label: 'Gemma 4 E4B', repo: 'ggml-org/gemma-4-E4B-it-GGUF', quant: 'Q4_0' },
  { label: 'Qwen3.8 27B', repo: 'ggml-org/Qwen3.8-27B-GGUF', quant: 'Q4_K_M' },
  { label: 'Llama 3.3 70B', repo: 'unsloth/Llama-3.3-70B-Instruct-GGUF', quant: 'Q4_K_M' },
  { label: 'Hermes 4 405B', repo: 'bartowski/NousResearch_Hermes-4-405B-GGUF', quant: 'Q4_K_M' },
  { label: 'Kimi K3 (1-bit)', repo: 'unsloth/Kimi-K3-GGUF', quant: 'UD-Q1_0' },
  { label: 'Kimi K3 (4-bit)', repo: 'unsloth/Kimi-K3-GGUF', quant: 'UD-Q4_K_XL' },
  // More mixtures of experts, from 20 GiB to 380 GiB, for the SSD tier.
  { label: 'Qwen3.5 35B-A3B', repo: 'unsloth/Qwen3.5-35B-A3B-GGUF', quant: 'Q4_K_M' },
  { label: 'gpt-oss 120B', repo: 'ggml-org/gpt-oss-120b-GGUF', quant: 'MXFP4' },
  { label: 'Qwen3.5 122B-A10B', repo: 'unsloth/Qwen3.5-122B-A10B-GGUF', quant: 'Q4_K_M' },
  { label: 'Qwen3.5 397B-A17B', repo: 'unsloth/Qwen3.5-397B-A17B-GGUF', quant: 'Q4_K_M' },
  { label: 'DeepSeek V3.1', repo: 'unsloth/DeepSeek-V3.1-GGUF', quant: 'Q4_K_M' }
]

// For the speed estimates. A device of each size has unified memory, the
// memory bandwidth class lib/capabilities.js gives the Apple chip sold with
// that much (M4, M4 Pro, M4 Max, M4 Max, M3 Ultra), and a 2 TB SSD read at
// 2 GB/s, what the engine assumes of a disk it has not measured yet
// (lib/node/system.js readSpeed). The devices of a pipeline are 2 ms apart.
const BANDWIDTH = { 16: 120, 32: 273, 64: 546, 128: 546, 512: 819 }
export const SSD = Object.freeze({ bytes: 2e12, read: 2 })
const LINK_MS = 2
// The most devices one pipeline can have (lib/scheduler.js).
const MAX_PIPELINE = 14
const ENGINE = Object.freeze({ build: 12063, rpc: '8.0.1' })

// A few tries per request, so one dropped connection does not end a run.
async function get (url, opts = {}) {
  let last = null
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(1000 * 2 ** (attempt - 1))
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60_000) })
      // A refusal is an answer; a server error or a rate limit may pass.
      if (res.ok || (res.status < 500 && res.status !== 429)) return res
      last = new Error(`${url}: ${res.status}`)
      await res.body?.cancel()
    } catch (err) {
      last = err
    }
  }
  throw last
}

// A quantization in a file or folder name. Q4_K_M is not UD-Q4_K_M, which
// some repositories have beside it.
const QUANT = (q) => new RegExp(`(^|[-_./])${/^UD-/i.test(q) ? '' : '(?<!UD-)'}${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([-_.]|$)`, 'i')

async function files (repo, quant) {
  const res = await get(`https://huggingface.co/api/models/${repo}/tree/main?recursive=true`)
  if (!res.ok) throw new Error(`${repo}: ${res.status}`)
  const list = (await res.json()).filter((f) => f.type === 'file' && f.path.endsWith('.gguf'))
  const re = QUANT(quant)
  const picked = list.filter((f) => re.test(f.path) && !/mmproj|mtp-/i.test(f.path))
  picked.sort((a, b) => a.path.localeCompare(b.path))
  if (!picked.length) throw new Error(`${repo}: no ${quant} files`)
  return picked.map((f) => ({ path: f.path, size: f.size }))
}

async function header (repo, file) {
  const url = `https://huggingface.co/${repo}/resolve/main/${file.path.split('/').map(encodeURIComponent).join('/')}`
  let fetched = 0
  const read = async (start, end) => {
    const res = await get(url, { headers: { Range: `bytes=${start}-${end - 1}` } })
    if (res.status !== 206 && res.status !== 200) throw new Error(`${file.path}: ${res.status}`)
    // A server that ignores Range would send the whole file.
    if (res.status === 200 && !(Number(res.headers.get('content-length')) <= end - start)) {
      await res.body?.cancel()
      throw new Error(`${file.path}: the server sent the whole file, not the header`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    fetched += buf.byteLength
    return buf
  }
  const h = await readGGUF(read, { fileSize: file.size, initial: 512 * 1024 })
  return { h, fetched }
}

// Smallest number of identical devices of `capacity` bytes that hold the
// model, by the same byte-aware assignment the scheduler uses. With `disk`
// the head, last, may page experts from its copy of the file.
export function devicesNeeded (plan, capacity, { contextLength = 8192, max = 256, disk = false } = {}) {
  for (let k = 1; k <= max; k++) {
    const stages = Array.from({ length: k }, (_, i) => ({ id: 'd' + i, capacity, ...(disk && i === k - 1 ? { storage: true } : {}) }))
    if (assignLayers(plan, stages, { contextLength, head: k - 1 }).ok) return k
  }
  return null
}

// A device of `gb` as the scheduler sees it; `read` 0 when the model file
// is not on its disk.
function device (id, gb, { self = false, model = false, read = SSD.read } = {}) {
  return {
    id,
    scope: 'private',
    capacity: gb * GiB * LEND,
    compute: BANDWIDTH[gb] || BANDWIDTH[16],
    utilization: 0,
    rtt: self ? 0 : LINK_MS,
    reliability: 1,
    trust: 1,
    models: model ? ['m'] : [],
    roles: { delegate: true, stage: true },
    engine: ENGINE,
    gpu: true,
    unified: true,
    ram: 0,
    read,
    links: {}
  }
}

const round = (v, digits) => (Number.isFinite(v) ? +v.toFixed(digits) : null)

// One device alone, the disk allowed: what the scheduler plans for it.
function oneDevice (plan, gb, { contextLength, fits }) {
  const graph = { self: 'd0', nodes: [device('d0', gb, { self: true, model: true, read: fits ? SSD.read : 0 })] }
  const result = schedule({ model: { id: 'm' }, mode: 'delegate', contextLength, constraints: { allowStorage: true } }, graph, plan)
  if (!result.ok) return { ok: false, fromDisk: false, tokensPerSecond: null, diskGiB: null, readPerTokenGB: null }
  const fromDisk = result.storage === true
  // What a token reads from the disk, placed as the scheduler places it.
  const placed = fromDisk ? placeExperts(plan, { contextLength, fast: graph.nodes[0].capacity, ram: 0, storage: true, gpu: true, cache: false }) : null
  return {
    ok: true,
    fromDisk,
    tokensPerSecond: round(result.estimate.tokensPerSecond, 3),
    diskGiB: fromDisk ? round(result.tiers.storage / GiB, 1) : 0,
    readPerTokenGB: fromDisk ? round(placed.active.storage / 1e9, 2) : 0
  }
}

// The scheduler's estimate for `k` devices of `gb` holding the model in
// memory, or null when it plans none.
function inMemory (plan, k, gb, contextLength) {
  if (!(k > 0 && k <= MAX_PIPELINE)) return null
  const nodes = Array.from({ length: k }, (_, i) => device('d' + String(i).padStart(2, '0'), gb, { self: i === 0, model: i === 0 }))
  for (const a of nodes) for (const b of nodes) if (a !== b) a.links[b.id] = LINK_MS
  const constraints = { allowStorage: false, maxStages: Math.max(DEFAULT_CONSTRAINTS.maxStages, k) }
  const result = schedule({ model: { id: 'm' }, mode: k > 1 ? 'pipeline' : 'delegate', contextLength, constraints }, { self: nodes[0].id, nodes }, plan)
  return result.ok && result.stages.length === k ? round(result.estimate.tokensPerSecond, 2) : null
}

function ssdTier (plan, row, sizes, contextLength) {
  const fits = row.fileBytes <= SSD.bytes
  const out = { bytes: SSD.bytes, read: SSD.read, fits, devices: {}, one: {}, memory: {} }
  for (const gb of sizes) {
    const capacity = gb * GiB * LEND
    out.devices[gb] = fits ? devicesNeeded(plan, capacity, { contextLength, disk: true }) : null
    out.one[gb] = oneDevice(plan, gb, { contextLength, fits })
    const k = row.devices[gb]
    out.memory[gb] = { devices: k, tokensPerSecond: inMemory(plan, k, gb, contextLength) }
  }
  return out
}

function sum (list) {
  return list.reduce((a, b) => a + b, 0)
}

export async function run ({ models = MODELS, sizes = [16, 32, 64, 128, 512], contextLength = 8192, log = () => {} } = {}) {
  const rows = []
  for (const m of models) {
    const list = await files(m.repo, m.quant)
    const headers = []
    let fetched = 0
    for (const f of list) {
      const { h, fetched: n } = await header(m.repo, f)
      headers.push(h)
      fetched += n
    }
    const plan = modelPlan(headers)
    const need = memoryNeed(plan, { contextLength })
    const fileBytes = list.reduce((a, f) => a + f.size, 0)
    const row = {
      label: m.label,
      repo: m.repo,
      quant: m.quant,
      arch: plan.arch,
      blocks: plan.blockCount,
      parameters: plan.parameters,
      files: list.length,
      fileBytes,
      headerBytesFetched: fetched,
      needBytes: need.total,
      devices: Object.fromEntries(sizes.map((gb) => [gb, devicesNeeded(plan, gb * GiB * LEND, { contextLength })])),
      experts: null,
      ssd: null
    }
    let line = `${m.label}: ${(fileBytes / GiB).toFixed(1)} GiB in ${list.length} files, needs ${(need.total / GiB).toFixed(1)} GiB, header ${(fetched / 1e6).toFixed(1)} MB`
    if (hasExperts(plan, { contextLength })) {
      row.experts = { count: plan.experts?.count ?? null, used: plan.experts?.used ?? null, bytes: sum(plan.expertLayerBytes), activeBytes: plan.activeBytes }
      row.ssd = ssdTier(plan, row, sizes, contextLength)
      const one = Object.entries(row.ssd.one).find(([, o]) => o.ok)
      line += one ? `; one ${one[0]} GB device ${one[1].fromDisk ? 'from its SSD' : 'in memory'} at ${one[1].tokensPerSecond} tokens/s` : '; no one device runs it, even from an SSD'
    }
    log(line)
    rows.push(row)
  }
  return rows
}

// One line: the range of models, what the largest one takes, and what the
// SSD tier changes for the mixtures of experts.
export function summarize (rows) {
  const need = rows.map((r) => r.needBytes / GiB)
  const largest = rows.reduce((a, b) => (b.needBytes > a.needBytes ? b : a))
  const sizes = Object.keys(largest.devices)
  const counts = sizes.map((gb) => largest.devices[gb] ?? 'none').join('/')
  const headers = rows.map((r) => r.headerBytesFetched / 1e6)
  let line = `${rows.length} models needing ${Math.min(...need).toFixed(1)} to ${Math.max(...need).toFixed(1)} GiB; ${largest.label} takes ${counts} devices of ${sizes.join('/')} GB; headers ${Math.min(...headers).toFixed(1)} to ${Math.max(...headers).toFixed(1)} MB each`
  const moe = rows.filter((r) => r.ssd)
  if (moe.length) {
    // The smallest device that runs every one of them alone from its SSD.
    const gb = sizes.find((s) => moe.every((r) => r.ssd.one[s]?.ok))
    const tps = (r) => r.ssd.one[gb].tokensPerSecond
    const slowest = gb ? moe.reduce((a, b) => (tps(b) < tps(a) ? b : a)) : null
    const which = moe.length === 1 ? moe[0].label : `each of the ${moe.length} mixtures of experts, the slowest ${slowest?.label},`
    line += gb
      ? `; with a 2 TB SSD one ${gb} GB device runs ${which} at ${tps(slowest)} tokens/s, where memory alone takes ${slowest.devices[gb] ?? 'no number of'} such devices`
      : `; with a 2 TB SSD no one device size runs ${moe.length === 1 ? moe[0].label : `all ${moe.length} mixtures of experts`}`
  }
  return line
}

if (isMain(import.meta.url)) {
  const rows = await run({ log: (line) => console.error(line) })
  console.log(JSON.stringify(rows, null, 2))
  console.error(`capacity: ${summarize(rows)}`)
}
