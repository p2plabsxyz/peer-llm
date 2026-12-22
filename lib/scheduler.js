// The scheduler: builds the Execution Graph for one request.
//
// It does not try to use every device. It looks for the smallest set of
// devices that can run the request, scoring each candidate graph with
//
//   cost = sum C_compute(i) + lambda * sum C_comm(i, j) - alpha * r - beta * t
//
// in milliseconds per generated token, subject to memory, compute, latency and
// trust constraints. r and t are the mean reliability and trust of the
// participants, so a device never lowers the cost just by joining: the graph
// grows only when it has to. Pure and synchronous: the same inputs give the
// same graph, and ties are broken by node id, so the order the nodes come in
// does not change which graph is picked. One tie is not: a device that costs
// what this one costs (a round trip under a millisecond reads as 0) does not
// take the request, which stays here.
//
// A mixture of experts may also keep experts in the RAM of the device that
// runs it (next to a discrete GPU), and on that device's disk as pages of the
// model file. A dense model that one such device runs alone may keep its
// first blocks in that RAM. RAM counts as memory. A plan that reads experts
// from disk is slow, so it is picked only when no plan in memory exists,
// unless the request allows it outright (constraints.allowStorage).
//
// A plan this device runs, alone or as the head, may guess tokens ahead
// (lib/guesses.js) with what it says it can (node.guesses). What a guesser
// takes, a draft model's weights and KV cache say, counts in its memory, so
// a plan never fills it past what it has: the stages take more of the blocks
// to make room, or it plans without the guesser. Never a device more for it.

import { assignLayers, memoryNeed, placeExperts, hasExperts, DEFAULTS as LAYER_DEFAULTS } from './layers.js'
import { chooseGuess } from './guesses.js'

export const MODES = Object.freeze(['auto', 'delegate', 'pipeline'])

export const DEFAULT_WEIGHTS = Object.freeze({
  // Weight of communication cost against compute cost.
  lambda: 1,
  // Reward, in ms per token, for a fully reliable graph.
  alpha: 0.5,
  // Reward, in ms per token, for a fully trusted graph.
  beta: 0.5
})

export const DEFAULT_CONSTRAINTS = Object.freeze({
  // L_max: the slowest link a request may use, requester to executor.
  maxLatencyMs: 250,
  // The slowest link between a pipeline head and a stage. Every token crosses
  // it several times, so it is much tighter than maxLatencyMs.
  maxStageLatencyMs: 25,
  // T_min: the least trusted participant allowed.
  minTrust: 0,
  // C_required, in the same units as a node's compute score (GB/s).
  minCompute: 0,
  // Devices in one pipeline, the head included. llama.cpp drives at most 16
  // backends per process, and the head's own CPU and GPU are two of them.
  maxStages: 12
})

// Round trips between the head and each stage per generated token with
// llama.cpp's RPC backend: inputs in, compute, outputs back.
export const ROUND_TRIPS_PER_TOKEN = 3
// Tokens a reply is expected to have; a delegate's link latency is paid once
// per reply, not per token, because tokens stream.
export const EXPECTED_TOKENS = 256
// Heads tried for one pipeline, the requester first. Each is a full search,
// and in a large graph many devices hold the same model.
const MAX_HEADS = 4
// The most devices any setting can put in one pipeline: llama.cpp's 16
// backends less the head's GPU, BLAS and CPU, plus the head itself.
const MAX_STAGES = 14
// The fastest memory a device may claim, as capability adverts bound it.
const MAX_COMPUTE = 100_000
// GB/s of system RAM as llama.cpp's CPU code reads experts, when a device
// does not say: the CPU class of capabilities.estimateCompute.
const RAM_COMPUTE = 40
// How many times faster than one device partly in RAM a split of a dense model
// must be: its stages get their blocks over the network before it answers.
const SPLIT_GAIN = 2
// The fastest disk a device may claim, in GB/s.
const MAX_READ = 1000
// How far this device's measured speed may move the estimates, either way.
const MAX_SCALE = 8
// A device the person prefers (node.prefer) counts its time per token this
// much less: it runs a request when it takes at most a quarter longer per
// token than the device that would run it otherwise (bestDelegate), never
// when it takes much longer, and never past memory or any bound. A model
// loaded on a device the person does not prefer does not win over it by
// that alone. It ranks this much higher as a pipeline stage too.
export const PREFER = 0.2

function byId (a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function clamp01 (v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0
}

// Capacity and compute as the scheduler counts them: a missing, negative or
// infinite number counts as nothing.
function capacity (node) {
  return Number.isFinite(node.capacity) && node.capacity > 0 ? node.capacity : 0
}

function compute (node) {
  return Number.isFinite(node.compute) && node.compute > 0 ? Math.min(node.compute, MAX_COMPUTE) : 0
}

// Only numbers override defaults; a missing or garbled setting keeps the
// default instead of turning into a filter that drops every device.
function numbers (obj) {
  const out = {}
  if (!obj || typeof obj !== 'object') return out
  for (const [k, v] of Object.entries(obj)) if (typeof v === 'number' && !Number.isNaN(v)) out[k] = v
  return out
}

// The first k items in the order `compare` gives, in that order. One pass
// that keeps a short sorted list: a pipeline needs a few devices, and
// sorting a graph of a hundred thousand for them costs more than the rest of
// the search.
function top (items, k, compare) {
  const out = []
  if (!(k > 0)) return out
  for (const item of items) {
    if (out.length >= k) {
      if (compare(item, out[k - 1]) >= 0) continue
      out.pop()
    }
    let i = out.length
    out.push(item)
    while (i > 0 && compare(item, out[i - 1]) < 0) {
      out[i] = out[i - 1]
      i--
    }
    out[i] = item
  }
  return out
}

// Milliseconds per token for `bytes` of weights streamed through a device with
// `compute` GB/s, slowed by how busy it already is. `scale` is the
// calibration of these estimates (see calibration).
function computeMs (bytes, node, scale = 1) {
  const gbps = Math.max(1, compute(node))
  const busy = clamp01(node.utilization)
  return (bytes / (gbps * 1e9)) * 1e3 * scale / Math.max(0.05, 1 - busy)
}

// Estimates from bandwidth run fast: no device reaches all of its memory
// bandwidth. This device's measured speed for the model says by how much,
// and every estimate is scaled by that, so a device not measured yet does
// not win on a speed it would not reach, and a short question does not
// leave this device for nothing. Before this device has measured it, the
// devices with a measured speed for it say so (the lower median), so this
// device's own estimate does not win over them on such a speed either. 1
// when none has.
function calibration (nodes, self, plan, modelId) {
  const bytes = tokenBytes(plan)
  const ratio = (n) => {
    if (!hasModel(n, modelId) || !(Number.isFinite(n.msPerToken) && n.msPerToken > 0)) return null
    const estimate = (bytes / (Math.max(1, compute(n)) * 1e9)) * 1e3
    return estimate > 0 ? n.msPerToken / estimate : null
  }
  const me = nodes.find((n) => n.id === self)
  const mine = me ? ratio(me) : null
  const others = mine === null ? nodes.filter((n) => n !== me).map(ratio).filter((r) => r !== null).sort((a, b) => a - b) : []
  const r = mine ?? others[(others.length - 1) >> 1]
  return r > 0 ? Math.min(MAX_SCALE, Math.max(1 / MAX_SCALE, r)) : 1
}

// RAM a device lends for experts kept in CPU memory, beyond its fast memory.
// Unified memory and CPU-only devices have none: their RAM is the fast pool.
function ramOf (node) {
  return Number.isFinite(node.ram) && node.ram > 0 ? node.ram : 0
}

// GB/s the model file reads at. Only a device that says so pages experts
// from its disk: an older one would not know how.
function readOf (node) {
  return Number.isFinite(node.read) && node.read > 0 ? Math.min(node.read, MAX_READ) : 0
}

// Milliseconds per token for the bytes a token reads from each memory tier;
// `scale` calibrates the fast tier's part, the one estimated from bandwidth.
function tierMs (active, node, scale = 1) {
  const ram = Number.isFinite(node.ramCompute) && node.ramCompute > 0 ? Math.min(node.ramCompute, MAX_COMPUTE) : RAM_COMPUTE
  const read = readOf(node) || 0.1
  const ms = active.fast * scale / (Math.max(1, compute(node)) * 1e6) + active.ram / (ram * 1e6) + active.storage / (read * 1e6)
  return ms / Math.max(0.05, 1 - clamp01(node.utilization))
}

// The memory tiers a device offers a mixture of experts in this pass.
function tiersOf (node, ctx) {
  return { ram: ramOf(node), storage: ctx.storage && readOf(node) > 0, gpu: !!node.gpu }
}

// The tier a device offers a dense model it runs alone: the RAM beside a
// discrete GPU, where llama.cpp runs the blocks the GPU cannot hold. Only a
// device that says so: an older one refuses the model.
function denseTiers (node) {
  return node.dense && node.gpu && !node.unified && ramOf(node) > 0 ? { ram: ramOf(node), storage: false, gpu: true } : null
}

// Bytes each generated token reads from each block. A mixture of experts
// runs a few of its experts per token, so it is as fast as its active size,
// while its memory need stays its full size.
function streamed (plan) {
  const active = plan.activeLayerBytes
  return Array.isArray(active) && active.length === plan.blockCount ? active : plan.layerBytes || []
}

function streamedBytes (plan, from, to) {
  const per = streamed(plan)
  let bytes = 0
  for (let i = from; i < to; i++) bytes += Number.isFinite(per[i]) && per[i] > 0 ? per[i] : 0
  return bytes
}

function outputBytes (plan) {
  return Number.isFinite(plan.outputBytes) && plan.outputBytes > 0 ? plan.outputBytes : 0
}

// What one device running the whole model reads per token: every block's
// active bytes and the output layer. The input embedding is a lookup of one
// row, so it does not count. A block count no GGUF file has is no blocks,
// as the layer manager counts it, not a loop of a billion.
function tokenBytes (plan) {
  if (Number.isFinite(plan.activeBytes) && plan.activeBytes > 0) return plan.activeBytes
  const n = Number.isInteger(plan.blockCount) && plan.blockCount > 0 && plan.blockCount <= 4096 ? plan.blockCount : 0
  return streamedBytes(plan, 0, n) + outputBytes(plan)
}

function linkMs (a, b, self) {
  if (a.id === b.id) return 0
  if (a.id === self) return b.rtt ?? Infinity
  if (b.id === self) return a.rtt ?? Infinity
  // The slower of what the two measured, or Infinity when neither did.
  const ab = a.links?.[b.id]
  const ba = b.links?.[a.id]
  if (!Number.isFinite(ab)) return Number.isFinite(ba) ? ba : Infinity
  return Number.isFinite(ba) ? Math.max(ab, ba) : ab
}

function hasModel (node, modelId) {
  return !!(node.models && (node.models instanceof Set ? node.models.has(modelId) : node.models.includes?.(modelId)))
}

// Whether the model is loaded and running on the node now, whole.
function isRunning (node, modelId) {
  return !!(node.running && (node.running instanceof Set ? node.running.has(modelId) : node.running.includes?.(modelId)))
}

// llama.cpp aborts when a stage's RPC version differs from the head's, so a
// stage that does not say which it runs is not used.
function compatible (a, b) {
  return !!(a.engine && b.engine && a.engine.build === b.engine.build &&
    typeof a.engine.rpc === 'string' && a.engine.rpc === b.engine.rpc)
}

// Whether a node can run a pipeline as its head: hold the model file, run
// llama-server and open tunnels. A node says so with `head`; without it, a
// node that lends stages is taken to be able to.
function canHead (node) {
  return typeof node.head === 'boolean' ? node.head : !!node.roles?.stage
}

// The composite rank used to grow a pipeline: compute, idleness, nearness,
// reliability and trust, each on a 0..1 scale.
function rank (node, latency, maxCompute, maxLatency, weights) {
  const c = maxCompute > 0 ? compute(node) / maxCompute : 0
  const near = maxLatency > 0 && Number.isFinite(latency) ? 1 - latency / maxLatency : 0
  return c - clamp01(node.utilization) + near + weights.alpha * clamp01(node.reliability) + weights.beta * clamp01(node.trust) + preferred(node, 1)
}

// What a preferred device takes off `ms`.
function preferred (node, ms) {
  return node.prefer === true ? PREFER * ms : 0
}

// placed: where its experts go when they do not all fit in fast memory.
function delegateCost (node, plan, weights, expectedTokens, placed = null, scale = 1) {
  const ms = Number.isFinite(node.msPerToken) && node.msPerToken > 0
    ? node.msPerToken / Math.max(0.05, 1 - clamp01(node.utilization))
    : placed ? tierMs(placed.active, node, scale) : computeMs(tokenBytes(plan), node, scale)
  const comm = (Number.isFinite(node.rtt) && node.rtt > 0 ? node.rtt : 0) / expectedTokens
  return {
    msPerToken: ms + comm,
    cost: ms - preferred(node, ms) + weights.lambda * comm - weights.alpha * clamp01(node.reliability) - weights.beta * clamp01(node.trust)
  }
}

// order: the participants in device order, as { node, latency } with the
// head's latency 0.
function pipelineCost (order, assignment, plan, weights, scale = 1) {
  let time = 0
  let bonus = 0
  let comm = 0
  let reliability = 0
  let trust = 0
  const tiers = assignment.tiers
  for (let s = 0; s < order.length; s++) {
    const stage = assignment.stages[s]
    let ms
    if (tiers && tiers.stage === s) {
      // The head with experts in RAM or on disk; its output layer is in.
      ms = tierMs(tiers.active, order[s].node, scale)
    } else {
      let bytes = streamedBytes(plan, stage.start, stage.end)
      if (s === order.length - 1) bytes += outputBytes(plan)
      ms = computeMs(bytes, order[s].node, scale)
    }
    time += ms
    bonus += preferred(order[s].node, ms)
    comm += ROUND_TRIPS_PER_TOKEN * order[s].latency
    reliability += clamp01(order[s].node.reliability)
    trust += clamp01(order[s].node.trust)
  }
  const n = order.length
  return {
    msPerToken: time + comm,
    cost: time - bonus + weights.lambda * comm - weights.alpha * reliability / n - weights.beta * trust / n,
    time,
    comm
  }
}

// What this device guesses ahead with when it runs a plan (chooseGuess):
// node is the device that runs it, room the memory the plan leaves it, and
// tokenMs and commMs a token's work and round trips. null for any other
// device, which decides for itself when it runs a request. mtp false: it
// does not run the model's last blocks, where its prediction blocks are.
function guessFor (node, ctx, { room, tokenMs, commMs = 0, mtp = true, pipeline = false }) {
  if (!node || node.id !== ctx.self || !Array.isArray(node.guesses) || node.guesses.length === 0) return null
  const candidates = mtp ? node.guesses : node.guesses.filter((c) => c?.kind !== 'mtp')
  return chooseGuess(candidates, {
    room,
    tokenMs,
    commMs,
    pipeline,
    msPerByte: computeMs(1, node, ctx.scale),
    recurrent: ctx.plan?.recurrent === true,
    auto: node.guessAuto !== false
  })
}

// Whether a plan may read experts from disk: true lets such plans compete
// with plans in memory, false never, anything else only when no plan in
// memory exists. The request's say comes first.
function storagePolicy (...sources) {
  for (const c of sources) if (c && typeof c === 'object' && typeof c.allowStorage === 'boolean') return c.allowStorage
  return null
}

// request: { model: { id }, mode, contextLength, constraints, expectedTokens }
// graph:   { self: id, nodes: [node] } where a node is
//   { id, scope: 'private'|'public', capacity (bytes of fast memory),
//     compute (GB/s), utilization, rtt (ms from self), reliability, trust,
//     models, roles: { delegate, stage }, head?, engine: { build, rpc },
//     gpu, links: { id: ms }, msPerToken? (measured for this model),
//     ram? (bytes of RAM for experts), ramCompute? (GB/s),
//     dense? (true: a dense model's first blocks may use that RAM),
//     read? (GB/s its disk reads the model file at),
//     prefer? (true: the person prefers it, PREFER) }
// plan:    the model's layer plan (gguf.modelPlan) or null when unknown.
export function schedule (request, graph, plan, opts = {}) {
  request = request || {}
  const weights = { ...DEFAULT_WEIGHTS, ...numbers(opts.weights) }
  const constraints = { ...DEFAULT_CONSTRAINTS, ...numbers(opts.constraints), ...numbers(request.constraints) }
  const allowStorage = storagePolicy(request.constraints, opts.constraints)
  const mode = MODES.includes(request.mode) ? request.mode : 'auto'
  const modelId = request.model?.id
  const self = graph?.self
  const expectedTokens = request.expectedTokens > 0 ? request.expectedTokens : EXPECTED_TOKENS

  const reasons = []
  // Ids by reason: a large graph notes most of its devices, and a key made
  // per note would cost more than the search.
  const noted = new Map()
  const note = (id, reason) => {
    let ids = noted.get(reason)
    if (!ids) noted.set(reason, (ids = new Set()))
    if (ids.has(id)) return
    ids.add(id)
    reasons.push({ id, reason })
  }

  // 1-2. Active peers and their current capabilities, one record per id.
  const nodes = []
  const ids = new Set()
  for (const n of Array.isArray(graph?.nodes) ? graph.nodes : []) {
    if (!n || typeof n.id !== 'string') continue
    if (ids.has(n.id)) { note(n.id, 'duplicate'); continue }
    ids.add(n.id)
    nodes.push(n)
  }
  if (!modelId) return refuse('no-model', reasons, nodes.length)
  if (!plan) return refuse('unknown-model', reasons, nodes.length)

  const need = memoryNeed(plan, { contextLength: request.contextLength })

  // 3. Filter on trust, latency and roles.
  const usable = []
  for (const n of nodes) {
    if (clamp01(n.trust) < constraints.minTrust) { note(n.id, 'trust'); continue }
    if (n.id !== self && !(Number.isFinite(n.rtt) && n.rtt <= constraints.maxLatencyMs)) { note(n.id, 'latency'); continue }
    usable.push(n)
  }

  // Experts in RAM count as memory: the first pass may use them.
  const tiers = hasExperts(plan, { contextLength: request.contextLength })
  const scale = calibration(usable, self, plan, modelId)
  const ctx = { self, modelId, plan, need, request, weights, constraints, expectedTokens, note, tiers, storage: false, memo: new Map(), scale }
  const minWorkers = mode === 'pipeline' ? 1 : 0
  const pass = (c) => {
    const delegate = mode !== 'pipeline' ? bestDelegate(usable, c) : null
    if (delegate && !c.storage) {
      // One device that holds the whole model in fast memory needs no
      // other. One that keeps experts in RAM is weighed against splits:
      // devices that hold their blocks in fast memory together, and stages
      // that take some of its blocks, so it reads fewer experts from RAM.
      // A graphics card reads its blocks several times faster than a CPU
      // reads RAM.
      if (!delegate.tiers || mode === 'delegate') return delegate
      const fast = bestPipeline(usable, { ...c, tiers: false, minWorkers })
      const helped = bestPipeline(usable, { ...c, minWorkers: 1 })
      const split = cheaper(fast, helped)
      if (!c.tiers && split && split.estimate.msPerToken * SPLIT_GAIN > delegate.estimate.msPerToken) return delegate
      return cheaper(delegate, split)
    }
    // The disk pass weighs both: the head alone reads more from disk than
    // a pipeline whose stages hold blocks in memory.
    const pipeline = mode !== 'delegate' ? bestPipeline(usable, { ...c, minWorkers }) : null
    return cheaper(delegate, pipeline)
  }
  let result = pass(ctx)
  if (tiers && allowStorage !== false && (!result || allowStorage === true)) {
    result = cheaper(result, pass({ ...ctx, storage: true }))
  }
  if (result) return finish(result, need, reasons, nodes.length)
  return refuse(mode === 'delegate' ? 'no-executor' : 'not-enough-memory', reasons, nodes.length, need)
}

function cheaper (a, b) {
  if (!a || !b) return a || b
  return b.estimate.cost < a.estimate.cost ? b : a
}

function refuse (reason, reasons, considered, need = null) {
  return { ok: false, reason, reasons, considered, need }
}

function finish (result, need, reasons, considered) {
  return { ok: true, ...result, need, reasons, considered }
}

// What a graph that keeps blocks or experts outside fast memory adds: the
// bytes in each tier on the device that runs it, the llama.cpp flags for it
// (none for a dense model, which llama.cpp fits itself), and storage: true
// when it reads experts from disk.
function tiered (placed) {
  if (!(placed?.bytes?.ram > 0 || placed?.bytes?.storage > 0)) return {}
  const out = { tiers: { ...placed.bytes } }
  if (placed.placement) out.placement = { ...placed.placement }
  if (placed.bytes.storage > 0) out.storage = true
  return out
}

function bestDelegate (nodes, ctx) {
  const { modelId, plan, need, weights, constraints, expectedTokens, note } = ctx
  // The best of the devices the person does not prefer, and of those they do.
  const bests = [null, null]
  for (const n of nodes) {
    if (!n.roles?.delegate) continue
    if (!hasModel(n, modelId)) continue
    // Loaded there already: its memory is taken by this very model, and a
    // request goes to it rather than to a second copy somewhere else.
    const live = isRunning(n, modelId)
    let placed = null
    if (!live && capacity(n) < need.total) {
      // The experts may fit in its RAM, or stay on its disk; a dense
      // model's first blocks may fit in its RAM.
      const t = ctx.tiers ? tiersOf(n, ctx) : denseTiers(n)
      if (t && (t.ram > 0 || t.storage)) {
        placed = placeExperts(plan, { contextLength: ctx.request.contextLength, fast: capacity(n), ...t, cache: t.gpu && !n.unified })
      }
      if (!placed?.ok) { note(n.id, 'memory'); continue }
    }
    if (compute(n) < constraints.minCompute) { note(n.id, 'compute'); continue }
    const c = delegateCost(n, plan, weights, expectedTokens, placed, ctx.scale)
    const k = n.prefer === true ? 1 : 0
    const best = bests[k]
    // A loaded model wins.
    const sooner = best && live !== best.live ? live : null
    // At the same cost this device runs it: the prompt has no reason to
    // leave. Between two others the id decides.
    const first = best && c.cost === best.cost && (n.id === ctx.self || (best.node.id !== ctx.self && n.id < best.node.id))
    if (!best || sooner === true || (sooner === null && (c.cost < best.cost || first))) bests[k] = { node: n, placed, live, ...c }
  }
  // The preferred one wins when it takes at most a quarter longer per token
  // (1 / (1 - PREFER)), round trips in, whether or not the other has the
  // model loaded. Reliability and trust do not count here: their rewards in
  // the cost (DEFAULT_WEIGHTS) match the few milliseconds a small model's
  // token takes, and would narrow that.
  const [other, liked] = bests
  const best = liked && (!other || liked.msPerToken * (1 - PREFER) <= other.msPerToken) ? liked : other
  if (!best) return null
  const held = best.placed ? best.placed.bytes.fast : need.total
  // A model loaded already guesses as it started; this is for one that
  // starts again.
  const guess = guessFor(best.node, ctx, { room: capacity(best.node) - held, tokenMs: best.placed ? tierMs(best.placed.active, best.node, ctx.scale) : computeMs(tokenBytes(plan), best.node, ctx.scale) })
  return {
    mode: 'delegate',
    executor: best.node.id,
    head: best.node.id,
    stages: [{ id: best.node.id, start: 0, end: null, layers: null, bytes: held + (guess && !best.live ? guess.bytes : 0), head: true }],
    estimate: { msPerToken: best.msPerToken, tokensPerSecond: 1000 / best.msPerToken, cost: best.cost },
    ...(best.live ? { running: true } : {}),
    ...(guess ? { guess } : {}),
    ...tiered(best.placed)
  }
}

// What a pipeline search finds that does not change from one pass to the
// next, kept so the disk pass does not walk a large graph again.
function remember (ctx, key, make) {
  if (!ctx.memo.has(key)) ctx.memo.set(key, make())
  return ctx.memo.get(key)
}

function bestPipeline (nodes, ctx) {
  const { self, modelId, note } = ctx
  const { priv, heads } = remember(ctx, 'heads', () => {
    // A pipeline runs llama.cpp's RPC server on every stage, which trusts
    // the head completely, so only private peers take part.
    const priv = nodes.filter((n) => n.scope === 'private' || n.id === self)
    const able = priv.filter((n) => hasModel(n, modelId) && n.engine && canHead(n) && (n.id === self || n.roles?.delegate))
    // Locality: the requester heads when it holds the model. Then the
    // devices with the most memory, since the head keeps the embeddings.
    return { priv, heads: top(able, MAX_HEADS, (a, b) => (a.id === self ? -1 : b.id === self ? 1 : capacity(b) - capacity(a) || byId(a, b))) }
  })
  if (heads.length === 0) { note(null, 'no-head'); return null }

  let best = null
  for (const head of heads) {
    const candidate = growPipeline(head, priv, ctx)
    if (candidate && (!best || candidate.estimate.cost < best.estimate.cost)) best = candidate
    if (head.id === self && candidate) break
  }
  return best
}

function growPipeline (head, nodes, ctx) {
  const { self, plan, request, weights, constraints, note, minWorkers } = ctx
  const maxWorkers = Math.max(0, Math.min(MAX_STAGES, Math.floor(constraints.maxStages)) - 1)
  const byRank = (a, b) => b.rank - a.rank || byId(a.node, b.node)

  const { ranked, largest } = remember(ctx, 'workers:' + head.id, () => {
    const workers = []
    let maxCompute = compute(head)
    let maxLatency = 1
    for (const n of nodes) {
      if (n.id === head.id || !n.roles?.stage) continue
      if (!compatible(head, n)) { note(n.id, 'engine'); continue }
      const latency = linkMs(head, n, self)
      if (!(latency <= constraints.maxStageLatencyMs)) { note(n.id, 'stage-latency'); continue }
      // A device that cannot keep its reserve free holds no block.
      if (!(capacity(n) > LAYER_DEFAULTS.reserve)) { note(n.id, 'memory'); continue }
      workers.push({ node: n, latency, rank: 0 })
      if (compute(n) > maxCompute) maxCompute = compute(n)
      if (latency > maxLatency) maxLatency = latency
    }
    for (const w of workers) w.rank = rank(w.node, w.latency, maxCompute, maxLatency, weights)
    // Only the best maxWorkers can ever be picked. The best ranked devices
    // may be fast but small; when they cannot hold the model within the
    // stage limit, the largest ones are tried instead.
    return {
      ranked: top(workers, maxWorkers, byRank),
      largest: workers.length > maxWorkers ? top(workers, maxWorkers, (a, b) => capacity(b.node) - capacity(a.node) || byRank(a, b)) : null
    }
  })

  // Device order. llama.cpp puts the output layer on the last device, and the
  // head samples every token from it, so a head with a GPU goes last and the
  // logits never cross the network. A head without one keeps the first
  // blocks on its CPU and the stages take the rest.
  const lead = { node: head, latency: 0 }
  const order = (chosen) => (head.gpu ? [...chosen, lead] : [lead, ...chosen])
  // Only the head may keep experts outside fast memory: it has the file and
  // runs llama-server, and a stage holds what it holds in its own memory.
  const extra = ctx.tiers ? tiersOf(head, ctx) : null
  // keep: bytes the head keeps free for a guesser.
  const fits = (chosen, keep = 0) => {
    const list = order(chosen)
    const room = (p) => Math.max(0, capacity(p.node) - (p === lead ? keep : 0))
    const stages = list.map((p) => (p === lead && extra ? { id: p.node.id, capacity: room(p), ...extra } : { id: p.node.id, capacity: room(p) }))
    const assignment = assignLayers(plan, stages, { contextLength: request.contextLength, head: list.indexOf(lead) })
    if (!assignment.ok) return null
    let sum = 0
    for (const p of list) sum += compute(p.node)
    return sum >= constraints.minCompute ? assignment : null
  }

  // 6. Grow greedily by rank until the constraints hold. A pipeline asked for
  // by name spans at least two devices. With the head's disk the head alone
  // always holds the model, and every block a stage takes is a block less to
  // read from disk, so that pass starts with every device and step 7 drops
  // the ones that do not help.
  const grow = (candidates) => {
    if (ctx.storage) {
      const chosen = candidates.slice(0, maxWorkers)
      const assignment = chosen.length >= minWorkers ? fits(chosen) : null
      return assignment ? { chosen, assignment } : null
    }
    const chosen = []
    let assignment = minWorkers === 0 ? fits(chosen) : null
    for (const w of candidates) {
      if (assignment && chosen.length >= minWorkers) break
      if (chosen.length >= maxWorkers) break
      chosen.push(w)
      assignment = fits(chosen)
    }
    return assignment && chosen.length >= minWorkers ? { chosen, assignment } : null
  }
  let picked = grow(ranked)
  if (!picked && largest) picked = grow(largest)
  if (!picked) return null
  let { chosen, assignment } = picked

  // 7. Remove participants that are not needed, weakest first, while the
  // constraints hold and the cost does not go up. A stage left without a
  // block, other than the last device that keeps the output layer, only adds
  // round trips, so it goes whenever the rest still fit.
  let cost = pipelineCost(order(chosen), assignment, plan, weights, ctx.scale)
  const byWeakest = chosen.slice().sort((a, b) => a.rank - b.rank || byId(a.node, b.node))
  for (const w of byWeakest) {
    if (chosen.length <= minWorkers) break
    const without = chosen.filter((c) => c !== w)
    const smaller = fits(without)
    if (!smaller) continue
    const smallerCost = pipelineCost(order(without), smaller, plan, weights, ctx.scale)
    const list = order(chosen)
    const at = list.indexOf(w)
    const idle = assignment.stages[at].layers === 0 && at !== list.length - 1
    if (idle || smallerCost.cost <= cost.cost) {
      chosen = without
      assignment = smaller
      cost = smallerCost
    }
  }

  // 8. Verify the graph against the latency and trust bounds.
  const participants = [head, ...chosen.map((w) => w.node)]
  const latency = Math.max(0, ...chosen.map((w) => w.latency))
  const trust = Math.min(...participants.map((n) => clamp01(n.trust)))
  if (latency > constraints.maxStageLatencyMs || trust < constraints.minTrust) return null

  // 9. Guessing ahead on this device as the head: the guesser it would pick
  // with room to spare, in the room the plan leaves it, else in room the
  // stages make by taking more of its blocks, else a guesser that needs less.
  let guess = null
  if (head.id === self && Array.isArray(head.guesses) && head.guesses.length) {
    const at = order(chosen).indexOf(lead)
    const left = () => capacity(head) - assignment.stages[at].bytes
    // A head with a GPU goes last and runs the last blocks; one without runs
    // the first.
    const last = () => at === order(chosen).length - 1 && assignment.stages[at].layers >= (plan.nextn || 0)
    const pick = (room) => guessFor(head, ctx, { room, tokenMs: cost.time, commMs: cost.comm, mtp: last(), pipeline: chosen.length > 0 })
    guess = pick(Infinity)
    if (guess && guess.bytes > left()) {
      const roomier = fits(chosen, guess.bytes)
      if (roomier) {
        assignment = roomier
        cost = pipelineCost(order(chosen), roomier, plan, weights, ctx.scale)
      }
      if (!roomier || (guess.kind === 'mtp' && !last())) guess = pick(left())
    }
  }

  // A pipeline of one is a delegate the caller can run locally; report it as
  // a pipeline only when it spans devices.
  return {
    mode: chosen.length === 0 ? 'delegate' : 'pipeline',
    executor: head.id,
    head: head.id,
    // In device order: what llama.cpp's --device and --tensor-split follow.
    stages: assignment.stages.map((s) => ({ id: s.id, start: s.start, end: s.end, layers: s.layers, bytes: s.bytes + (guess && s.id === head.id ? guess.bytes : 0), head: s.id === head.id })),
    estimate: { msPerToken: cost.msPerToken, tokensPerSecond: 1000 / cost.msPerToken, cost: cost.cost, latency, trust },
    ...(guess ? { guess } : {}),
    ...tiered(assignment.tiers)
  }
}
