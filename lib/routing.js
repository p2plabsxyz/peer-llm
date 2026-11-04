// Model 'auto': which model a request runs on. lib/complexity.js says how
// hard the request looks (level 1..4); this picks, among the models the
// mesh can run now, the smallest one that is up to it. Easy requests go to
// small models, which answer sooner and leave the devices free, and the
// large models are kept for the work that needs them.
//
// Models are put in four tiers by their parameter count. A mixture of
// experts counts by all its parameters, which is what it knows; the bytes
// a token reads, which is how fast it runs, are the plan's business.

export const AUTO = 'auto'

// Tiers by parameters: under 2.5B, under 10B, under 40B, then larger.
export const TIERS = Object.freeze([2.5e9, 10e9, 40e9])

// Bits a weight takes on average in a GGUF file of each type, embeddings
// and output included, as llama.cpp's quantize tool reports them for an 8B
// model. Enough to tell a 3B model from a 30B one by its size.
const BITS = {
  F32: 32,
  FP32: 32,
  F16: 16,
  FP16: 16,
  BF16: 16,
  F8_E4M3: 8,
  FP8: 8,
  Q8_0: 8.5,
  Q6_K: 6.56,
  Q5_1: 6.04,
  Q5_K_M: 5.7,
  Q5_K: 5.7,
  Q5_K_S: 5.57,
  Q5_0: 5.57,
  Q4_1: 5.11,
  Q4_K_M: 4.89,
  Q4_K: 4.89,
  Q4_K_S: 4.67,
  Q4_0: 4.64,
  NVFP4: 4.5,
  IQ4_NL: 4.5,
  Q3_K_L: 4.31,
  IQ4_XS: 4.25,
  MXFP4_MOE: 4.25,
  Q3_K_M: 4,
  Q3_K: 4,
  IQ3_M: 3.66,
  Q3_K_S: 3.65,
  IQ3_S: 3.44,
  IQ3_XS: 3.3,
  Q2_K: 3.17,
  Q2_K_S: 3.17,
  IQ3_XXS: 3.06,
  IQ2_M: 2.7,
  IQ2_S: 2.5,
  IQ2_XS: 2.31,
  Q2_0: 2.25,
  IQ2_XXS: 2.06,
  TQ2_0: 2.06,
  IQ1_M: 1.75,
  TQ1_0: 1.69,
  IQ1_S: 1.56,
  Q1_0: 1.125
}
// The most common file type, for a model whose type is unknown.
const DEFAULT_BITS = BITS.Q4_K_M
// A count past this is no model anyone runs.
const MAX_PARAMS = 1e14

export function isAuto (model) {
  return typeof model === 'string' && model.trim().toLowerCase() === AUTO
}

// Bits per weight of a quantization name, as the model store and adverts
// give it ('Q4_K_M'), or as a file name has it ('UD-Q4_K_XL').
export function bitsPerWeight (quant) {
  if (typeof quant !== 'string' || !quant) return DEFAULT_BITS
  const q = quant.trim().toUpperCase().replace(/^UD-/, '')
  if (Object.hasOwn(BITS, q)) return BITS[q]
  // A variant of a known type: Q4_K_XL is a Q4_K, IQ2_KS an IQ2.
  for (const [name, bits] of Object.entries(BITS)) if (q.startsWith(name.replace(/_[A-Z]+$/, '') + '_')) return bits
  const m = /^I?Q(\d)/.exec(q)
  return m ? Number(m[1]) + 0.6 : DEFAULT_BITS
}

// Parameters: the count the model's owner gives (params in adverts and the
// engine's list, parameters in store entries), else worked out from the
// file size and its quantization.
export function modelParams (model) {
  if (!model || typeof model !== 'object') return 0
  for (const v of [model.params, model.parameters]) {
    if (Number.isFinite(v) && v > 0) return Math.min(v, MAX_PARAMS)
  }
  const bytes = Number.isFinite(model.bytes) && model.bytes > 0 ? model.bytes : 0
  return Math.min(bytes * 8 / bitsPerWeight(model.quant), MAX_PARAMS)
}

// 1..4. A model of unknown size counts as the smallest.
export function modelTier (model) {
  const params = modelParams(model)
  return 1 + TIERS.filter((at) => params >= at).length
}

// The context a model is served with: the mesh's, never more than the
// model was trained on.
function served (model, contextLength) {
  const own = Number.isFinite(model.ctx) && model.ctx > 0 ? model.ctx : Infinity
  return Math.min(own, contextLength > 0 ? contextLength : Infinity)
}

// The models that can take a request. Images need a model that says it
// reads them. A model that says it cannot call tools, or whose context is
// shorter than the request needs, is left out while others remain: the
// token count is an estimate, and llama.cpp says so plainly when a prompt
// is too long.
function candidates (models, needs, contextLength) {
  let pool = needs.vision ? models.filter((m) => m.vision === true) : models
  if (needs.tools) pool = prefer(pool, (m) => m.tools !== false)
  if (needs.tokens > 0) {
    const fits = pool.filter((m) => served(m, contextLength) >= needs.tokens)
    if (fits.length > 0) pool = fits
    else {
      const most = Math.max(...pool.map((m) => served(m, contextLength)))
      pool = pool.filter((m) => served(m, contextLength) === most)
    }
  }
  return pool
}

function prefer (list, keep) {
  const kept = list.filter(keep)
  return kept.length > 0 ? kept : list
}

// One device before a pipeline, then the fastest, then this device, then
// the larger model, then by id, so the same graph always gives the same
// choice.
function better (a, b) {
  if (a.single !== b.single) return a.single
  if (a.ms !== b.ms) return a.ms < b.ms
  if (a.local !== b.local) return a.local
  if (a.params !== b.params) return a.params > b.params
  return a.model.id < b.model.id
}

// models:     what Mesh.models() lists
// assessment: what assessRequest returns
// planFor:    model -> the mesh's plan for running the request on it
// Returns { ok: true, model, plan, tier, planned } or { ok: false, reason,
// cause, plan, planned } where `plan` is the refusal of the model that came
// nearest, for the message a person reads.
//
// The smallest tier at or above the level with a model whose plan works
// wins. When no model that large can run, the largest that can does. A plan
// that reads experts from disk is slow: it is picked only when no model at
// all can run in memory.
export function chooseModel (models, assessment, planFor, { self = null, contextLength = 0 } = {}) {
  const list = (Array.isArray(models) ? models : []).filter((m) => m && typeof m === 'object' && typeof m.id === 'string')
  const needs = assessment?.needs || {}
  const level = Number.isInteger(assessment?.level) ? Math.min(4, Math.max(1, assessment.level)) : 1
  if (list.length === 0) return { ok: false, reason: 'no-model', cause: null, plan: null, planned: 0 }
  const pool = candidates(list, needs, contextLength)
  if (pool.length === 0) return { ok: false, reason: 'no-model', cause: 'vision', plan: null, planned: 0 }

  const tiers = [[], [], [], []]
  for (const m of pool) tiers[modelTier(m) - 1].push(m)
  const order = []
  for (let t = level; t <= 4; t++) order.push(t)
  for (let t = level - 1; t >= 1; t--) order.push(t)

  const refused = []
  const fromDisk = [[], [], [], []]
  let planned = 0
  for (const tier of order) {
    let best = null
    for (const model of tiers[tier - 1]) {
      let plan = null
      try {
        plan = planFor(model)
      } catch {}
      planned++
      if (!plan || plan.ok !== true) {
        refused.push({ model, plan })
        continue
      }
      const ms = plan.estimate?.msPerToken
      const c = {
        model,
        plan,
        tier,
        single: plan.mode !== 'pipeline',
        ms: Number.isFinite(ms) && ms >= 0 ? ms : Infinity,
        local: self !== null && plan.executor === self,
        params: modelParams(model)
      }
      if (plan.storage === true) fromDisk[tier - 1].push(c)
      else if (!best || better(c, best)) best = c
    }
    if (best) return { ok: true, model: best.model, plan: best.plan, tier: best.tier, planned }
  }
  for (const tier of order) {
    let best = null
    for (const c of fromDisk[tier - 1]) if (!best || better(c, best)) best = c
    if (best) return { ok: true, model: best.model, plan: best.plan, tier: best.tier, planned }
  }

  // Nothing can run it. The smallest model's refusal says what is missing:
  // if even that cannot run, nothing larger could.
  const need = (r) => r.plan?.need?.total ?? r.model.bytes ?? Infinity
  refused.sort((a, b) => need(a) - need(b) || (a.model.id < b.model.id ? -1 : 1))
  const nearest = refused.find((r) => r.plan && typeof r.plan === 'object') || null
  return { ok: false, reason: nearest?.plan.reason || 'no-route', cause: nearest?.plan.cause || null, plan: nearest?.plan || null, planned }
}
