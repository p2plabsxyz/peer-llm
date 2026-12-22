// Capability advertisements: what a device says it can do right now.
//
// Adverts come from other devices, so every field is checked and bounded and
// anything unknown is dropped. A device that sends a bad advert keeps its
// previous one.

import { cleanString, isFiniteNumber, isKey, cleanLendWhy } from './protocol.js'
import { cleanImageModels } from './image.js'

export const ADVERT_PERIOD = 30_000
// An advert older than this no longer counts for scheduling.
export const ADVERT_TTL = 3 * ADVERT_PERIOD

const MAX_BYTES = 2 ** 50
// GB/s a disk may claim: past any real one, but a number the scheduler can
// still divide by.
const MAX_READ = 1000
const MAX_DEVICES = 8
const MAX_MODELS = 64
const MAX_LINKS = 64
const MAX_BUILD = 2 ** 31 - 1
const PLATFORM = /^[a-z0-9_-]{1,32}$/
const API = /^[a-z0-9_-]{1,16}$/
const ARCH = /^[a-z0-9_.-]{1,32}$/
const QUANT = /^[A-Z0-9_-]{1,16}$/
const RPC_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const LINK_KEY = /^[0-9a-f]{16}$/
// A signature, as hex.
const PROOF = /^[0-9a-f]{128}$/
const PHONE = /^(ios|android)(-|$)/

// Whether a device may relay for other devices, by the platform it names
// ("darwin-arm64"): a desktop or laptop does. A phone or tablet, the iOS
// and Android app ("ios-arm64"), never does, and nor does a device that
// does not know its platform (yet).
export function canRelay (platform) {
  return typeof platform === 'string' && PLATFORM.test(platform) && platform !== 'unknown' && !PHONE.test(platform)
}

function bytes (v) {
  return isFiniteNumber(v, 0, MAX_BYTES) ? Math.floor(v) : 0
}

function int (v, min, max, fallback = 0) {
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback
}

function ratio (v) {
  return isFiniteNumber(v, 0, 1) ? v : 0
}

function plainObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

// Returns a clean advert, or null if it cannot be used at all.
export function validateAdvert (raw, { scope = 'private' } = {}) {
  if (!plainObject(raw) || raw.v !== 1) return null

  const memory = plainObject(raw.memory) ? raw.memory : {}
  const out = {
    v: 1,
    // Names are for people who share a private mesh. Public peers stay
    // nameless whatever they send.
    name: scope === 'private' ? cleanString(raw.name, 64) : '',
    platform: typeof raw.platform === 'string' && PLATFORM.test(raw.platform) ? raw.platform : 'unknown',
    app: cleanString(raw.app, 64),
    memory: {
      total: bytes(memory.total),
      free: bytes(memory.free),
      budget: bytes(memory.budget),
      unified: memory.unified === true,
      // System RAM lent for a mixture of experts' experts beyond the budget,
      // on a device with a discrete GPU. dense: it runs a dense model's first
      // blocks there too, which versions before 1.1.1 do not.
      ram: bytes(memory.ram),
      ...(memory.dense === true ? { dense: true } : {})
    },
    devices: [],
    compute: { score: 0, tps: {} },
    // free: bytes free on the disk the models are on; read: GB/s a model file
    // reads at, for experts paged from it. 0 when the device does not say.
    storage: { budget: 0, free: 0, read: 0, models: [] },
    load: { utilization: 0, active: 0, queued: 0 },
    roles: { delegate: false, stage: false },
    engine: null,
    policy: { maxTokens: 0, maxContext: 0, concurrency: 0 },
    links: {},
    ts: isFiniteNumber(raw.ts, 0) ? raw.ts : 0
  }
  if (out.memory.budget > out.memory.total && out.memory.total > 0) out.memory.budget = out.memory.total
  if (out.memory.ram > out.memory.total && out.memory.total > 0) out.memory.ram = out.memory.total

  if (Array.isArray(raw.devices)) {
    for (const d of raw.devices.slice(0, MAX_DEVICES)) {
      if (!plainObject(d)) continue
      const kind = ['gpu', 'cpu', 'npu'].includes(d.kind) ? d.kind : null
      if (!kind) continue
      out.devices.push({
        kind,
        api: typeof d.api === 'string' && API.test(d.api) ? d.api : kind,
        name: cleanString(d.name, 64),
        memory: bytes(d.memory),
        free: bytes(d.free)
      })
    }
  }

  if (plainObject(raw.compute)) {
    out.compute.score = isFiniteNumber(raw.compute.score, 0, 100_000) ? raw.compute.score : 0
    if (plainObject(raw.compute.tps)) {
      let n = 0
      for (const [id, tps] of Object.entries(raw.compute.tps)) {
        if (n >= MAX_MODELS) break
        if (isKey(id) && isFiniteNumber(tps, 0, 100_000)) { out.compute.tps[id] = tps; n++ }
      }
    }
  }

  if (plainObject(raw.storage)) {
    out.storage.budget = bytes(raw.storage.budget)
    out.storage.free = bytes(raw.storage.free)
    out.storage.read = isFiniteNumber(raw.storage.read, 0, MAX_READ) ? raw.storage.read : 0
    if (Array.isArray(raw.storage.models)) {
      const seen = new Set()
      for (const m of raw.storage.models.slice(0, MAX_MODELS)) {
        if (!plainObject(m) || !isKey(m.id) || seen.has(m.id)) continue
        seen.add(m.id)
        const model = {
          id: m.id,
          name: cleanString(m.name, 128),
          bytes: bytes(m.bytes),
          layers: int(m.layers, 0, 4096),
          arch: typeof m.arch === 'string' && ARCH.test(m.arch) ? m.arch : '',
          quant: typeof m.quant === 'string' && QUANT.test(m.quant) ? m.quant : null,
          ctx: int(m.ctx, 0, 16_777_216),
          // KV cache bytes per token of context, all layers together, so a
          // device without the file can tell whether the model fits.
          kv: int(m.kv, 0, 64 * 1024 * 1024)
        }
        // Bytes a token reads (a mixture of experts reads a few of them),
        // which is what speed follows. Never more than the model.
        const active = Number.isInteger(m.active) ? bytes(m.active) : 0
        if (active > 0) model.active = model.bytes > 0 ? Math.min(active, model.bytes) : active
        // Its size in parameters, a mixture of experts counted whole.
        const params = Number.isInteger(m.params) ? bytes(m.params) : 0
        if (params > 0) model.params = params
        // Bytes of its experts, which the device that runs it may keep in
        // RAM or on disk. Never more than the model.
        const experts = Number.isInteger(m.expertBytes) ? bytes(m.expertBytes) : 0
        if (experts > 0) model.expertBytes = model.bytes > 0 ? Math.min(experts, model.bytes) : experts
        // It reads images, with a vision projector that loads with it. The
        // projector's bytes count where it runs; 8 GiB at most.
        if (m.vision === true) {
          model.vision = true
          const projector = Number.isInteger(m.visionBytes) ? bytes(m.visionBytes) : 0
          if (projector > 0) model.visionBytes = Math.min(projector, 8 * 1024 ** 3)
        }
        // Loaded and running here now, whole: a request for it needs no more
        // memory, and no second copy is loaded for it.
        if (m.running === true) model.running = true
        out.storage.models.push(model)
      }
    }
  }

  if (plainObject(raw.load)) {
    out.load.utilization = ratio(raw.load.utilization)
    out.load.active = int(raw.load.active, 0, 10_000)
    out.load.queued = int(raw.load.queued, 0, 10_000)
  }

  if (plainObject(raw.roles)) {
    out.roles.delegate = raw.roles.delegate === true
    // Stages run llama.cpp's RPC server, which only private peers may use.
    out.roles.stage = scope === 'private' && raw.roles.stage === true
  }

  if (plainObject(raw.engine) && raw.engine.name === 'llama.cpp' && Number.isInteger(raw.engine.build) && raw.engine.build > 0 && raw.engine.build <= MAX_BUILD) {
    out.engine = {
      name: 'llama.cpp',
      build: raw.engine.build,
      rpc: typeof raw.engine.rpc === 'string' && RPC_VERSION.test(raw.engine.rpc) ? raw.engine.rpc : null
    }
  }

  if (plainObject(raw.policy)) {
    out.policy.maxTokens = int(raw.policy.maxTokens, 0, 1_000_000)
    out.policy.maxContext = int(raw.policy.maxContext, 0, 16_777_216)
    out.policy.concurrency = int(raw.policy.concurrency, 0, 1024)
  }

  // Picture models it makes pictures with, for the person's own devices
  // only, apart from the text models so no text plan ever counts them. And
  // why it lends nothing now, when it does not.
  if (scope === 'private') {
    const images = cleanImageModels(raw.images)
    if (images.length) out.images = images
    const why = plainObject(raw.share) ? cleanLendWhy(raw.share.why) : null
    if (why && !out.roles.delegate && !out.roles.stage) out.share = { why }
    // It answers this device's mesh memory questions (lib/mesh-memory.js).
    if (raw.meshMemory === true) out.meshMemory = true
  }

  // Round trips to other peers only matter between pipeline stages, which
  // are private, and a public peer's list would say who it talks to.
  if (scope === 'private' && plainObject(raw.links)) {
    let n = 0
    for (const [key, ms] of Object.entries(raw.links)) {
      if (n >= MAX_LINKS) break
      if (LINK_KEY.test(key) && isFiniteNumber(ms, 0, 60_000)) { out.links[key] = ms; n++ }
    }
  }

  // It relays for the person's own devices that cannot reach each other
  // directly (lib/relay.js): its relay's key, the relay's proof that it is
  // this device's (checked against the connection it came over, see
  // Mesh._relayOf), and the devices of a mesh it shares with this one that
  // it reaches directly, by the first 16 hex characters of their swarm keys.
  // Private only, and never from a phone or a device of no known platform.
  if (scope === 'private' && plainObject(raw.relay) && isKey(raw.relay.key) && typeof raw.relay.proof === 'string' && PROOF.test(raw.relay.proof) && canRelay(out.platform)) {
    const reach = []
    if (Array.isArray(raw.relay.reach)) {
      for (const key of raw.relay.reach.slice(0, MAX_LINKS)) {
        if (typeof key === 'string' && LINK_KEY.test(key) && !reach.includes(key)) reach.push(key)
      }
    }
    out.relay = { key: raw.relay.key, proof: raw.relay.proof, reach }
  }

  return out
}

// What people type for a model, the way Ollama names them: family and tag,
// "qwen3.5-0.8b:q4_0". `name` is a model name or a file name. The model store
// names its files by the same rule, so a model a device only knows from a
// peer's advert gets the alias its owner gives it.
const QUANT_SUFFIX = /(?:^|[-_. ])((?:UD-)?(?:I?Q[1-8](?:_[0-9A-Z]{1,3})+|TQ[12]_0|B?F16|F32|FP(?:16|32)|MXFP4(?:_MOE)?))$/i

function aliasPart (s, max) {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, max)
}

export function modelAlias (name, quant = null) {
  let family = cleanString(name, 256).trim().replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '')
  family = family.slice(family.lastIndexOf('/') + 1)
  // Already an alias.
  if (/^[a-z0-9._-]{1,64}:[a-z0-9._-]{1,32}$/i.test(family)) return family.toLowerCase()
  let tag = typeof quant === 'string' ? quant : ''
  const m = QUANT_SUFFIX.exec(family)
  if (m) {
    if (!tag) tag = m[1]
    family = family.slice(0, m.index)
  }
  return `${aliasPart(family, 64) || 'model'}:${aliasPart(tag, 32) || 'latest'}`
}

// Memory bandwidth class in GB/s, the number token generation speed follows.
// Only a starting point: measured tokens per second replace it per model.
// Whole words, so a later chip ("M10") does not pass for an M1.
const APPLE = [
  [/\bM1 Ultra\b/i, 800], [/\bM1 Max\b/i, 400], [/\bM1 Pro\b/i, 200], [/\bM1\b/i, 68],
  [/\bM2 Ultra\b/i, 800], [/\bM2 Max\b/i, 400], [/\bM2 Pro\b/i, 200], [/\bM2\b/i, 100],
  [/\bM3 Ultra\b/i, 819], [/\bM3 Max\b/i, 400], [/\bM3 Pro\b/i, 150], [/\bM3\b/i, 100],
  [/\bM4 Max\b/i, 546], [/\bM4 Pro\b/i, 273], [/\bM4\b/i, 120],
  [/\bM5 Max\b/i, 614], [/\bM5 Pro\b/i, 307], [/\bM5\b/i, 153]
]

export function estimateCompute (devices = []) {
  let best = 0
  for (const d of devices) {
    let score = 0
    if (d.api === 'metal') {
      const hit = APPLE.find(([re]) => re.test(d.name || ''))
      score = hit ? hit[1] : 100
    } else if (d.kind === 'gpu') {
      score = 300
    } else if (d.kind === 'npu') {
      score = 60
    } else {
      score = 40
    }
    best = Math.max(best, score)
  }
  return best || 40
}

// Full ids by the 16 hex characters adverts name them by, built once per list
// of ids: a graph makes one record per peer from the same list.
const indexes = new WeakMap()

function byPrefix (knownIds) {
  let cached = indexes.get(knownIds)
  if (!cached || cached.length !== knownIds.length) {
    const index = new Map()
    for (const k of knownIds) {
      if (typeof k !== 'string') continue
      const prefix = k.slice(0, 16)
      if (!index.has(prefix)) index.set(prefix, k)
    }
    cached = { length: knownIds.length, index }
    indexes.set(knownIds, cached)
  }
  return cached.index
}

// The scheduler's view of a peer: its advert plus what this device measured.
export function nodeRecord ({ id, scope, advert, rtt, reliability, trust, self = false }, knownIds = []) {
  const links = {}
  const index = byPrefix(Array.isArray(knownIds) ? knownIds : [])
  for (const [prefix, ms] of Object.entries(advert.links || {})) {
    const full = index.get(prefix)
    if (full) links[full] = ms
  }
  return {
    id,
    self,
    scope,
    name: advert.name,
    capacity: advert.memory.budget,
    // Tiers a mixture of experts can use on it besides that fast memory, and
    // whether a dense model may use the RAM too.
    ram: advert.memory.ram || 0,
    dense: advert.memory.dense === true,
    read: advert.storage.read || 0,
    unified: advert.memory.unified,
    compute: advert.compute.score || estimateCompute(advert.devices),
    utilization: advert.load.utilization,
    rtt: self ? 0 : rtt,
    reliability: self ? 1 : reliability,
    trust,
    models: advert.storage.models.map((m) => m.id),
    // Models it runs now, whole: they need no memory it has not used yet.
    // Only the person's own devices say so; from a stranger it would only
    // be a way to draw requests past the memory check.
    running: scope === 'private' ? advert.storage.models.filter((m) => m.running).map((m) => m.id) : [],
    roles: advert.roles,
    engine: advert.engine,
    gpu: advert.devices.some((d) => d.kind === 'gpu'),
    links,
    tps: advert.compute.tps
  }
}
