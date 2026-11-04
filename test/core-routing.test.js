// Model 'auto': tiers from parameter counts, and the choice among models on
// fake devices, planned by the real scheduler: the smallest tier that is up
// to the request, one device before a pipeline, then the fastest, with
// ties settled the same way every time.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { schedule } from '../lib/scheduler.js'
import { chooseModel, modelTier, modelParams, bitsPerWeight, isAuto, TIERS } from '../lib/routing.js'

const GB = 1e9
const GiB = 1024 ** 3
const ENGINE = { name: 'llama.cpp', build: 12063, rpc: '8.0.1' }

const id = (name) => createHash('sha256').update(name).digest('hex')

// A model entry as Mesh.models() lists it, sized like a Q4_K_M file of that
// many parameters. `active`: the bytes a token reads, for a mixture of experts.
function model (name, params, o = {}) {
  const bytes = o.bytes ?? Math.round(params * 4.89 / 8)
  const out = { id: id(name), name, quant: 'Q4_K_M', bytes, layers: 32, ctx: o.ctx ?? 32768, kv: 32 * 1024, ...o }
  if (o.params !== null) out.params = o.params ?? params
  else delete out.params
  return out
}

// The layer plan the mesh makes from an entry it knows only by its advert.
function layerPlan (m) {
  const plan = {
    blockCount: m.layers,
    layerBytes: new Array(m.layers).fill(m.bytes / m.layers),
    kvBytesPerToken: new Array(m.layers).fill(m.kv / m.layers),
    inputBytes: 0,
    outputBytes: 0,
    otherBytes: 0,
    vocabSize: 0
  }
  if (m.active) {
    plan.activeLayerBytes = new Array(m.layers).fill(m.active / m.layers)
    plan.activeBytes = m.active
  }
  return plan
}

function node (name, o = {}) {
  return {
    id: name,
    scope: 'private',
    capacity: (o.gib ?? 16) * GiB,
    compute: o.compute ?? 100,
    utilization: 0,
    rtt: o.rtt ?? 5,
    reliability: 1,
    trust: 1,
    models: (o.models || []).map((m) => m.id),
    roles: { delegate: o.delegate ?? true, stage: o.stage ?? true },
    engine: ENGINE,
    gpu: o.gpu ?? true,
    links: o.links ?? {},
    ...(o.head !== undefined ? { head: o.head } : {})
  }
}

// The mesh's plan for one model on these devices.
function planner (nodes, { contextLength = 8192, constraints = {} } = {}) {
  return (m) => {
    const plan = schedule({ model: { id: m.id }, mode: 'auto', contextLength, constraints: { minTrust: 1, ...constraints } }, { self: 'self', nodes }, layerPlan(m))
    plan.model = { id: m.id, name: m.name }
    return plan
  }
}

// What assessRequest says, at a level, needing nothing in particular.
function asking (level, needs = {}) {
  return { level, score: 0, reasons: [], needs: { vision: false, tools: false, json: false, tokens: 600, ...needs } }
}

const TINY = model('Tiny-1B', 1e9)
const SMALL = model('Small-4B', 4e9)
const SMALL8 = model('Small-8B', 8e9)
const MID = model('Mid-14B', 14e9)
const MID32 = model('Mid-32B', 32e9)
const BIG = model('Big-70B', 70e9)

// A phone that holds two small models, a laptop and a desktop. The 70B
// model fits on no device alone: the desktop and the laptop hold it
// together.
function home ({ laptop = {}, desktop = {} } = {}) {
  return [
    node('self', { gib: 6, compute: 50, rtt: 0, models: [TINY, SMALL] }),
    node('laptop', { gib: 20, compute: 120, rtt: 5, models: [SMALL8, MID], links: { desktop: 2 }, ...laptop }),
    node('desktop', { gib: 32, compute: 300, rtt: 3, models: [MID32, BIG], links: { laptop: 2 }, ...desktop })
  ]
}
const ALL = [TINY, SMALL, SMALL8, MID, MID32, BIG]

test('isAuto: the word auto, in any case, and nothing else', () => {
  for (const v of ['auto', 'AUTO', 'Auto', ' auto ']) assert.equal(isAuto(v), true, v)
  for (const v of ['auto:latest', 'automatic', 'autos', '', null, undefined, { id: 'auto' }, ['auto'], 1]) assert.equal(isAuto(v), false, String(v))
})

test('bits per weight by quantization name', () => {
  assert.equal(bitsPerWeight('Q4_K_M'), 4.89)
  assert.equal(bitsPerWeight('q4_k_m'), 4.89)
  assert.equal(bitsPerWeight('Q8_0'), 8.5)
  assert.equal(bitsPerWeight('F16'), 16)
  assert.equal(bitsPerWeight('BF16'), 16)
  assert.equal(bitsPerWeight('MXFP4_MOE'), 4.25)
  assert.equal(bitsPerWeight('IQ2_XXS'), 2.06)
  // Unsloth's dynamic files and other variants count as their base type.
  assert.equal(bitsPerWeight('UD-Q4_K_XL'), 4.89)
  assert.equal(bitsPerWeight('Q6_K_XL'), 6.56)
  assert.equal(bitsPerWeight('UD-IQ1_S'), 1.56)
  // An unknown Q type by its digit, anything else as the most common type.
  assert.equal(bitsPerWeight('Q7_X'), 7.6)
  for (const v of ['', null, undefined, 'GGML', 42]) assert.equal(bitsPerWeight(v), 4.89)
})

test('parameters: the count the owner gives, else estimated from the file', () => {
  assert.equal(modelParams({ params: 7_241_732_096, bytes: 1 }), 7_241_732_096)
  // The model store calls it parameters.
  assert.equal(modelParams({ parameters: 752_393_024, bytes: 1 }), 752_393_024)
  assert.equal(modelParams({ params: 0, parameters: 5e9, bytes: 1 }), 5e9)
  // From bytes and bits per weight.
  assert.equal(Math.round(modelParams({ bytes: 4.89e9, quant: 'Q4_K_M' })), 8e9)
  assert.equal(Math.round(modelParams({ bytes: 16e9, quant: 'F16' })), 8e9)
  for (const v of [null, undefined, 'x', {}, { bytes: -5 }, { bytes: NaN }, { params: -1 }]) assert.equal(modelParams(v), 0)
  assert.equal(modelParams({ params: 1e30 }), 1e14)
})

test('tiers: under 2.5B, under 10B, under 40B, then larger', () => {
  assert.deepEqual(TIERS, [2.5e9, 10e9, 40e9])
  const tier = (params) => modelTier({ params })
  assert.deepEqual([0, 0.5e9, 2.49e9, 2.5e9, 9.99e9, 10e9, 39.9e9, 40e9, 1e12].map(tier), [1, 1, 1, 2, 2, 3, 3, 4, 4])
  // Real files by their size alone, as a model only an advert describes is known.
  const file = (bytes, quant) => modelTier({ bytes, quant })
  assert.equal(file(563_036_064, 'Q4_0'), 1) // Qwen3.5 0.8B
  assert.equal(file(2.02 * GB, 'Q4_K_M'), 2) // Llama 3.2 3B
  assert.equal(file(4.92 * GB, 'Q4_K_M'), 2) // Llama 3.1 8B
  assert.equal(file(9.0 * GB, 'Q4_K_M'), 3) // Qwen3 14B
  assert.equal(file(19.8 * GB, 'Q4_K_M'), 3) // Qwen3 32B
  assert.equal(file(42.5 * GB, 'Q4_K_M'), 4) // Llama 3.3 70B
  assert.equal(file(12.1 * GB, 'MXFP4_MOE'), 3) // gpt-oss 20B
  assert.equal(file(63.4 * GB, 'MXFP4_MOE'), 4) // gpt-oss 120B
  // A mixture of experts counts by all its parameters, not the few a token
  // reads: Qwen3 30B-A3B is a 30B model.
  assert.equal(modelTier({ bytes: 18.6 * GB, quant: 'Q4_K_M', active: 1.9 * GB }), 3)
  assert.equal(modelTier({ params: 30.5e9, active: 1.9 * GB }), 3)
  // Unknown size: the smallest.
  assert.equal(modelTier({}), 1)
  assert.equal(modelTier(null), 1)
})

test('the smallest tier at or above the level whose plan works', () => {
  const plan = planner(home())
  const pick = (level) => chooseModel(ALL, asking(level), plan, { self: 'self' })
  const one = pick(1)
  assert.equal(one.ok, true)
  assert.equal(one.model.id, TINY.id)
  assert.equal(one.tier, 1)
  assert.equal(one.plan.executor, 'self')
  // Tier 2: the 4B model here or the 8B one on the faster laptop. The
  // laptop is faster per token, round trip and all.
  const two = pick(2)
  assert.equal(two.model.id, SMALL8.id)
  assert.equal(two.plan.executor, 'laptop')
  assert.ok(plan(SMALL).estimate.msPerToken > two.plan.estimate.msPerToken)
  // Tier 3: the 32B model on the desktop beats the 14B one on the laptop.
  const three = pick(3)
  assert.equal(three.tier, 3)
  assert.equal(three.model.id, MID32.id)
  assert.equal(three.plan.executor, 'desktop')
  // Tier 4: the 70B model, split over the desktop and the laptop.
  const four = pick(4)
  assert.equal(four.model.id, BIG.id)
  assert.equal(four.plan.mode, 'pipeline')
  assert.deepEqual(four.plan.stages.map((s) => s.id).sort(), ['desktop', 'laptop'])
})

test('no larger model can run: the next tier up, or the largest that can', () => {
  // The laptop is away: the 14B and 8B models with it, and the desktop
  // cannot hold the 70B model alone.
  const nodes = home().filter((n) => n.id !== 'laptop')
  const plan = planner(nodes)
  const four = chooseModel(ALL, asking(4), plan, { self: 'self' })
  assert.equal(four.ok, true)
  assert.equal(four.model.id, MID32.id)
  assert.equal(four.tier, 3)
  // Level 2 with only tier 1 and 3 models left that can run: up to tier 3,
  // not down to tier 1.
  const two = chooseModel(ALL, asking(2), planner(nodes.map((n) => n.id === 'self' ? { ...n, models: [TINY.id] } : n)), { self: 'self' })
  assert.equal(two.model.id, MID32.id)
  // Only the phone: its 4B model for a level 4 request.
  const alone = chooseModel(ALL, asking(4), planner(nodes.filter((n) => n.id === 'self')), { self: 'self' })
  assert.equal(alone.model.id, SMALL.id)
  assert.equal(alone.tier, 2)
})

test('one device before a pipeline, even a faster pipeline', () => {
  // Two 48B-class models: one fits the desktop alone but the desktop is
  // slow; the other only runs split over two fast devices.
  const alone = model('Alone-48B', 48e9)
  const split = model('Split-50B', 50e9)
  const nodes = [
    node('self', { gib: 4, rtt: 0 }),
    node('slow', { gib: 40, compute: 20, models: [alone], links: {} }),
    node('fast', { gib: 20, compute: 800, models: [split], links: { other: 1 } }),
    node('other', { gib: 20, compute: 800, links: { fast: 1 } })
  ]
  const plan = planner(nodes)
  assert.equal(plan(split).mode, 'pipeline')
  assert.ok(plan(split).estimate.msPerToken < plan(alone).estimate.msPerToken)
  const got = chooseModel([split, alone], asking(4), plan, { self: 'self' })
  assert.equal(got.model.id, alone.id)
  assert.equal(got.plan.mode, 'delegate')
  // Two pipelines: the faster.
  const split2 = model('Split-60B', 60e9)
  nodes[3].models = [split2.id]
  const plan2 = planner(nodes)
  assert.equal(plan2(split2).mode, 'pipeline')
  assert.ok(plan2(split).estimate.msPerToken < plan2(split2).estimate.msPerToken)
  const both = chooseModel([split2, split], asking(4), plan2, { self: 'self' })
  assert.equal(both.model.id, split.id)
})

test('a mixture of experts is as large as all its experts and as fast as the ones it reads', () => {
  // 30B parameters, a tenth read per token: tier 3, and faster than a
  // dense 14B model on the same device.
  const moe = model('Moe-30B-A3B', 30e9, { active: 1.9e9 })
  const dense = model('Dense-14B', 14e9)
  const nodes = [node('self', { gib: 32, compute: 100, rtt: 0, models: [moe, dense] })]
  assert.equal(modelTier(moe), 3)
  const got = chooseModel([dense, moe], asking(3), planner(nodes), { self: 'self' })
  assert.equal(got.model.id, moe.id)
  // A level 2 request takes neither while a tier 2 model can run.
  const small = model('Small-4B-B', 4e9)
  nodes[0].models.push(small.id)
  assert.equal(chooseModel([dense, moe, small], asking(2), planner(nodes), { self: 'self' }).model.id, small.id)
})

test('ties: this device, then the larger model, then by id', () => {
  // The same file size on this device and on a device with no round trip:
  // the same speed, so this device.
  const here = model('Here-4B', 4e9)
  const there = model('There-4B', 4e9)
  const nodes = [
    node('self', { gib: 16, compute: 100, rtt: 0, models: [here] }),
    node('peer', { gib: 16, compute: 100, rtt: 0, models: [there] })
  ]
  const plan = planner(nodes)
  assert.equal(plan(here).estimate.msPerToken, plan(there).estimate.msPerToken)
  assert.equal(chooseModel([there, here], asking(2), plan, { self: 'self' }).model.id, here.id)
  // Both here, the same size on disk: the one with more parameters.
  const a = model('A-4B', 4e9, { bytes: 2.4e9, params: 4.0e9 })
  const b = model('B-4B', 4.2e9, { bytes: 2.4e9, params: 4.2e9 })
  const same = [node('self', { gib: 16, rtt: 0, models: [a, b] })]
  assert.equal(chooseModel([a, b], asking(2), planner(same), { self: 'self' }).model.id, b.id)
  // Nothing apart: the lower id.
  const c = model('C-4B', 4e9, { bytes: 2.4e9, params: 4e9 })
  const d = model('D-4B', 4e9, { bytes: 2.4e9, params: 4e9 })
  const twins = [node('self', { gib: 16, rtt: 0, models: [c, d] })]
  const lower = c.id < d.id ? c : d
  assert.equal(chooseModel([c, d], asking(2), planner(twins), { self: 'self' }).model.id, lower.id)
  assert.equal(chooseModel([d, c], asking(2), planner(twins), { self: 'self' }).model.id, lower.id)
})

test('the same devices and models always give the same choice, in any order', () => {
  const shuffle = (list, seed) => list.map((v, i) => [(i * 7919 + seed * 104729) % 1009, v]).sort((x, y) => x[0] - y[0]).map(([, v]) => v)
  for (const level of [1, 2, 3, 4]) {
    const first = chooseModel(ALL, asking(level), planner(home()), { self: 'self' })
    for (let seed = 1; seed <= 6; seed++) {
      const again = chooseModel(shuffle(ALL, seed), asking(level), planner(shuffle(home(), seed)), { self: 'self' })
      assert.equal(again.model.id, first.model.id, `level ${level} seed ${seed}`)
      assert.equal(again.plan.executor, first.plan.executor)
    }
  }
})

test('needs: images need a model that reads them', () => {
  const eyes = model('Eyes-2B', 2e9, { vision: true })
  const nodes = [node('self', { gib: 32, rtt: 0, models: [eyes, SMALL, MID] })]
  const pictures = asking(3, { vision: true })
  // Only the model that reads images, even below the level.
  const got = chooseModel([eyes, SMALL, MID], pictures, planner(nodes), { self: 'self' })
  assert.equal(got.model.id, eyes.id)
  // None does: no model, because of the images.
  const none = chooseModel([SMALL, MID], pictures, planner(nodes), { self: 'self' })
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-model')
  assert.equal(none.cause, 'vision')
  assert.equal(none.planned, 0)
})

test('needs: tools skip a model known not to call them, while another can', () => {
  const mute = model('Mute-4B', 4e9, { tools: false })
  const caller = model('Caller-8B', 8e9)
  const nodes = [node('self', { gib: 32, rtt: 0, models: [mute, caller] })]
  const plan = planner(nodes)
  assert.ok(plan(mute).estimate.msPerToken < plan(caller).estimate.msPerToken)
  assert.equal(chooseModel([mute, caller], asking(2, { tools: true }), plan, { self: 'self' }).model.id, caller.id)
  // Without tools the faster one.
  assert.equal(chooseModel([mute, caller], asking(2), plan, { self: 'self' }).model.id, mute.id)
  // The only model: it gets the request, and llama.cpp does what it can.
  assert.equal(chooseModel([mute], asking(2, { tools: true }), plan, { self: 'self' }).model.id, mute.id)
})

test('needs: the context must fit, while a model it fits exists', () => {
  const short = model('Short-4B', 4e9, { ctx: 8192 })
  const long = model('Long-8B', 8e9, { ctx: 131072 })
  const nodes = [node('self', { gib: 64, rtt: 0, models: [short, long] })]
  const plan = planner(nodes, { contextLength: 32768 })
  const opts = { self: 'self', contextLength: 32768 }
  assert.equal(chooseModel([short, long], asking(2, { tokens: 20000 }), plan, opts).model.id, long.id)
  assert.equal(chooseModel([short, long], asking(2, { tokens: 4000 }), plan, opts).model.id, short.id)
  // The mesh serves 8192 tokens: neither fits 20000, so both stay, and the
  // engine says how long the prompt was if it is too long.
  assert.equal(chooseModel([short, long], asking(2, { tokens: 20000 }), plan, { self: 'self', contextLength: 8192 }).model.id, short.id)
  // Fits none: the ones with the most context.
  const huge = asking(2, { tokens: 500000 })
  assert.equal(chooseModel([short, long], huge, plan, opts).model.id, long.id)
})

test('nothing can run it: the refusal of the smallest model says what is missing', () => {
  const nodes = [node('self', { gib: 1, rtt: 0, models: [SMALL, MID] })]
  const got = chooseModel([MID, SMALL], asking(2), planner(nodes), { self: 'self' })
  assert.equal(got.ok, false)
  assert.equal(got.reason, 'not-enough-memory')
  assert.equal(got.plan.model.id, SMALL.id)
  assert.equal(got.planned, 2)
  // No models at all.
  assert.deepEqual(chooseModel([], asking(1), planner(nodes)), { ok: false, reason: 'no-model', cause: null, plan: null, planned: 0 })
  assert.equal(chooseModel(null, asking(1), planner(nodes)).reason, 'no-model')
  assert.equal(chooseModel([null, 5, { name: 'no id' }], asking(1), planner(nodes)).reason, 'no-model')
})

test('a plan that throws counts as a refusal, and planning stops at the first tier that runs', () => {
  const nodes = home()
  const plan = planner(nodes)
  const seen = []
  const watched = (m) => {
    seen.push(m.name)
    if (m.id === TINY.id) throw new Error('broken model')
    return plan(m)
  }
  const got = chooseModel(ALL, asking(1), watched, { self: 'self' })
  // Tier 1 failed, so tier 2 ran; nothing past it was planned.
  assert.equal(got.model.id, SMALL8.id)
  assert.deepEqual(seen.sort(), ['Small-4B', 'Small-8B', 'Tiny-1B'])
  assert.equal(got.planned, 3)
  // A level out of range is brought into it, and no level counts as 1.
  assert.equal(chooseModel(ALL, { level: 9, needs: {} }, plan, { self: 'self' }).tier, 4)
  assert.equal(chooseModel(ALL, null, plan, { self: 'self' }).model.id, TINY.id)
})

test('a plan that reads experts from disk comes after every plan in memory, of any model', () => {
  const plan = planner(home())
  const fromDisk = (ids) => (m) => {
    const p = plan(m)
    if (p.ok && ids.includes(m.id)) p.storage = true
    return p
  }
  // A proof asks for tier 4. Its only model would read from disk, so a
  // tier 3 model that runs in memory takes it.
  const proof = chooseModel(ALL, asking(4), fromDisk([BIG.id]), { self: 'self' })
  assert.equal(proof.ok, true)
  assert.equal(proof.tier, 3)
  assert.notEqual(proof.plan.storage, true)
  // Even a greeting's tier: a larger model in memory before a small one
  // from disk.
  const hello = chooseModel(ALL, asking(1), fromDisk([TINY.id, SMALL.id]), { self: 'self' })
  assert.equal(hello.tier, 2)
  assert.notEqual(hello.plan.storage, true)
  // Every plan from disk: the same order as in memory.
  const everything = fromDisk(ALL.map((m) => m.id))
  const slow = chooseModel(ALL, asking(4), everything, { self: 'self' })
  assert.equal(slow.model.id, BIG.id)
  assert.equal(slow.plan.storage, true)
  assert.equal(chooseModel(ALL, asking(1), everything, { self: 'self' }).tier, 1)
})
