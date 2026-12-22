import test from 'node:test'
import assert from 'node:assert/strict'
import { schedule, EXPECTED_TOKENS, PREFER } from '../lib/scheduler.js'
import { memoryNeed } from '../lib/layers.js'
import { slowdown } from './helpers/timing.js'

const GiB = 1024 ** 3
const ENGINE = { name: 'llama.cpp', build: 12063, rpc: '8.0.1' }

function fill (n, v) {
  return new Array(n).fill(v)
}

// A 70B-class dense model at 4 bits: 80 blocks of half a GiB, about 44 GiB
// with its cache. No device below holds it alone unless it says so.
const BIG = {
  blockCount: 80,
  layerBytes: fill(80, 0.5 * GiB),
  kvBytesPerToken: fill(80, 4096),
  inputBytes: 0.5 * GiB,
  outputBytes: 0.5 * GiB,
  otherBytes: 0,
  vocabSize: 128256
}

// The same size as a mixture of experts that reads an eighth of each block
// per token.
const BIG_MOE = {
  ...BIG,
  activeLayerBytes: fill(80, 0.5 * GiB / 8),
  activeBytes: 80 * 0.5 * GiB / 8 + 0.5 * GiB,
  experts: { count: 64, used: 8 }
}

const SMALL = {
  blockCount: 24,
  layerBytes: fill(24, 12e6),
  kvBytesPerToken: fill(24, 2048),
  inputBytes: 270e6,
  outputBytes: 270e6,
  otherBytes: 0,
  vocabSize: 248320
}

function node (id, o = {}) {
  return {
    id,
    scope: o.scope ?? 'private',
    capacity: (o.gib ?? 16) * GiB,
    compute: o.compute ?? 100,
    utilization: o.utilization ?? 0,
    rtt: o.rtt ?? 5,
    reliability: o.reliability ?? 1,
    trust: o.trust ?? (o.scope === 'public' ? 0.5 : 1),
    models: o.models ?? [],
    roles: o.roles ?? { delegate: true, stage: true },
    engine: o.engine === undefined ? ENGINE : o.engine,
    gpu: o.gpu ?? false,
    links: o.links ?? {},
    ...(o.head !== undefined ? { head: o.head } : {}),
    ...(o.msPerToken !== undefined ? { msPerToken: o.msPerToken } : {}),
    ...(o.prefer ? { prefer: true } : {})
  }
}

// This device: no link latency, holds the model unless told otherwise.
function self (o = {}) {
  return node('self', { rtt: 0, models: ['m'], ...o })
}

function graph (...nodes) {
  return { self: 'self', nodes }
}

function request (mode = 'auto', extra = {}) {
  return { model: { id: 'm' }, mode, contextLength: 8192, ...extra }
}

function ids (result) {
  return result.stages.map((s) => s.id)
}

function has (result, id, reason) {
  return result.reasons.some((r) => r.id === id && r.reason === reason)
}

// Every pipeline: ranges in device order from block 0 to the last, and the
// head marked.
function checkPipeline (result, plan) {
  let at = 0
  for (const s of result.stages) {
    assert.equal(s.start, at)
    at = s.end
    assert.equal(s.head, s.id === result.head)
  }
  assert.equal(at, plan.blockCount)
  assert.equal(result.stages.filter((s) => s.head).length, 1)
}

test('auto runs on this device when it can hold the model', () => {
  const result = schedule(request(), graph(self({ gib: 64 }), node('b', { gib: 64, models: ['m'] })), BIG)
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'delegate')
  assert.equal(result.executor, 'self')
  assert.deepEqual(ids(result), ['self'])
  assert.equal(result.stages[0].head, true)
  assert.equal(result.need.total, memoryNeed(BIG).total)
  assert.ok(result.estimate.tokensPerSecond > 0)
  assert.equal(result.considered, 2)
})

test('at the same cost a request stays on this device, whatever the keys', () => {
  // A device a cable away answers a ping in under a millisecond, which
  // reads as 0: it then costs what this device costs.
  for (const mode of ['auto', 'delegate']) {
    for (const id of ['a', 'z']) {
      const near = node(id, { gib: 64, models: ['m'], rtt: 0 })
      for (const nodes of [[self({ gib: 64 }), near], [near, self({ gib: 64 })]]) {
        const result = schedule(request(mode), graph(...nodes), BIG)
        assert.equal(result.mode, 'delegate')
        assert.equal(result.executor, 'self', `${mode}, next to ${id}`)
      }
    }
  }
  // Between two other devices the key still decides, in any order.
  const away = self({ gib: 64, roles: { delegate: false, stage: true } })
  const a = node('a', { gib: 64, models: ['m'], rtt: 0 })
  const z = node('z', { gib: 64, models: ['m'], rtt: 0 })
  assert.equal(schedule(request('delegate'), graph(away, a, z), BIG).executor, 'a')
  assert.equal(schedule(request('delegate'), graph(z, a, away), BIG).executor, 'a')
})

test('a device the person prefers wins at about the same cost, never against a much quicker one', () => {
  const alike = (o = {}) => node('b', { gib: 64, models: ['m'], rtt: 1, ...o })
  // Alike, the request stays here; preferred, b gets it.
  assert.equal(schedule(request('delegate'), graph(self({ gib: 64 }), alike()), BIG).executor, 'self')
  const preferred = schedule(request('delegate'), graph(self({ gib: 64 }), alike({ prefer: true })), BIG)
  assert.equal(preferred.executor, 'b')
  // What it says of its speed is its own: the mark only weighs the choice.
  assert.equal(preferred.estimate.msPerToken, schedule(request('delegate'), graph(self({ gib: 64, roles: { delegate: false, stage: false } }), alike()), BIG).estimate.msPerToken)
  // A little slower, still b; much slower, not.
  assert.equal(schedule(request('delegate'), graph(self({ gib: 64 }), alike({ prefer: true, compute: 100 * (1 - PREFER) + 5 })), BIG).executor, 'b')
  assert.equal(schedule(request('delegate'), graph(self({ gib: 64 }), alike({ prefer: true, compute: 100 * (1 - PREFER) - 5 })), BIG).executor, 'self')
  // Never past memory.
  assert.equal(schedule(request('auto'), graph(self({ gib: 64 }), alike({ prefer: true, gib: 8 })), BIG).executor, 'self')
  // A model loaded on a device the person does not prefer wins only on
  // cost; between two loaded or two preferred ones, the loaded one wins.
  const loaded = (o = {}) => ({ ...node('c', { gib: 64, models: ['m'], rtt: 1, ...o }), running: ['m'] })
  assert.equal(schedule(request('delegate'), graph(self({ gib: 8 }), alike(), loaded()), BIG).executor, 'c')
  assert.equal(schedule(request('delegate'), graph(self({ gib: 8 }), alike({ prefer: true }), loaded()), BIG).executor, 'b')
  assert.equal(schedule(request('delegate'), graph(self({ gib: 8 }), alike({ prefer: true }), loaded({ compute: 200 })), BIG).executor, 'c')
  assert.equal(schedule(request('delegate'), graph(self({ gib: 8 }), alike({ prefer: true }), loaded({ prefer: true, compute: 50 })), BIG).executor, 'c')
  // As a stage too: of two alike devices the preferred one holds blocks.
  const stages = (prefer) => ids(schedule(request(), graph(self({ gib: 32 }), node('p1', { gib: 24 }), node('p2', { gib: 24, prefer })), BIG))
  assert.deepEqual(stages(false).sort(), ['p1', 'self'])
  assert.deepEqual(stages(true).sort(), ['p2', 'self'])
})

test('a preferred device a quarter slower per token wins for a small model too, whatever its reliability', () => {
  // A small model's token takes a few milliseconds here, as much as the
  // reliability and trust rewards in the cost: those do not narrow Prefer.
  const slower = (by, o = {}) => node('b', { gib: 16, models: ['m'], rtt: 1, compute: 100 / by, prefer: true, ...o })
  for (const reliability of [1, 0.5, 0]) {
    const plan = schedule(request('delegate'), graph(self(), slower(1.2, { reliability })), SMALL)
    assert.equal(plan.executor, 'b', String(reliability))
    assert.ok(plan.estimate.msPerToken < 10, 'a small model: ' + plan.estimate.msPerToken)
    assert.equal(schedule(request('delegate'), graph(self(), slower(1.3, { reliability })), SMALL).executor, 'self', String(reliability))
  }
  // Against a loaded model too, and the same with a big one.
  const loaded = { ...self(), running: ['m'] }
  assert.equal(schedule(request('delegate'), graph(loaded, slower(1.2, { reliability: 0.5 })), SMALL).executor, 'b')
  assert.equal(schedule(request('delegate'), graph(self({ gib: 64 }), slower(1.2, { gib: 64, reliability: 0.5 })), BIG).executor, 'b')
  assert.equal(schedule(request('delegate'), graph(self({ gib: 64 }), slower(1.3, { gib: 64 })), BIG).executor, 'self')
})

test('auto hands the request to a peer that can run it alone', () => {
  const result = schedule(request(), graph(self({ gib: 8 }), node('b', { gib: 64, models: ['m'], rtt: 12 })), BIG)
  assert.equal(result.mode, 'delegate')
  assert.equal(result.executor, 'b')
  assert.ok(has(result, 'self', 'memory'))
  // The link is paid once per reply, not per token.
  const ms = (BIG.layerBytes.length * 0.5 * GiB + 0.5 * GiB) / 100e9 * 1e3
  assert.ok(Math.abs(result.estimate.msPerToken - (ms + 12 / EXPECTED_TOKENS)) < 1e-9)
})

test('this device\'s measured speed scales the estimates of devices not measured yet', () => {
  const estimate = schedule(request('delegate'), graph(self()), SMALL).estimate.msPerToken
  // This device runs at half its estimate. A peer just like it, not
  // measured yet, would too: this device keeps the request.
  const same = schedule(request('delegate'), graph(self({ msPerToken: 2 * estimate }), node('b', { models: ['m'], rtt: 2 })), SMALL)
  assert.equal(same.executor, 'self')
  // A peer four times as fast still gets it, at its scaled estimate.
  const fast = schedule(request('delegate'), graph(self({ msPerToken: 2 * estimate }), node('c', { models: ['m'], rtt: 2, compute: 400 })), SMALL)
  assert.equal(fast.executor, 'c')
  assert.ok(Math.abs(fast.estimate.msPerToken - (2 * estimate / 4 + 2 / EXPECTED_TOKENS)) < 1e-9, String(fast.estimate.msPerToken))
  // A peer that was measured is taken as measured.
  const measured = schedule(request('delegate'), graph(self({ msPerToken: 2 * estimate }), node('b', { models: ['m'], rtt: 2, msPerToken: estimate })), SMALL)
  assert.equal(measured.executor, 'b')
  // Faster than its estimate here: so are the others, within bounds.
  const quick = schedule(request('delegate'), graph(self({ msPerToken: estimate / 2, gib: 0.1 }), node('b', { models: ['m'], rtt: 2 })), SMALL)
  assert.equal(quick.executor, 'b')
  assert.ok(Math.abs(quick.estimate.msPerToken - (estimate / 2 + 2 / EXPECTED_TOKENS)) < 1e-9)
  const wild = schedule(request('delegate'), graph(self({ msPerToken: 1000 * estimate, gib: 0.1 }), node('b', { models: ['m'], rtt: 2 })), SMALL)
  assert.ok(Math.abs(wild.estimate.msPerToken - (8 * estimate + 2 / EXPECTED_TOKENS)) < 1e-9)
  // A device without the model calibrates nothing.
  const none = schedule(request('delegate'), graph(self({ msPerToken: 2 * estimate, models: [] }), node('b', { models: ['m'], rtt: 2 })), SMALL)
  assert.ok(Math.abs(none.estimate.msPerToken - (estimate + 2 / EXPECTED_TOKENS)) < 1e-9)
})

test('before this device has measured a model, a device measured with it scales the estimates', () => {
  const estimate = schedule(request('delegate'), graph(self()), SMALL).estimate.msPerToken
  // Measured at three times its estimate, as this device would be: just as
  // fast, and preferred, it gets the request, while this device's estimate
  // is scaled the same.
  const measured = (o = {}) => node('b', { models: ['m'], rtt: 2, msPerToken: 3 * estimate, ...o })
  assert.equal(schedule(request('delegate'), graph(self(), measured({ prefer: true })), SMALL).executor, 'b')
  assert.equal(schedule(request('delegate'), graph(self(), measured()), SMALL).executor, 'self')
  const here = schedule(request('delegate'), graph(self(), measured({ roles: { delegate: false, stage: true } })), SMALL)
  assert.ok(Math.abs(here.estimate.msPerToken - 3 * estimate) < 1e-9, String(here.estimate.msPerToken))
  // The lower median of several, and this device's own once it has one.
  const three = graph(self(), measured({ roles: { delegate: false, stage: true } }), node('c', { models: ['m'], roles: { delegate: false, stage: true }, msPerToken: 2 * estimate }), node('d', { models: ['m'], roles: { delegate: false, stage: true }, msPerToken: 8 * estimate }))
  assert.ok(Math.abs(schedule(request('delegate'), three, SMALL).estimate.msPerToken - 3 * estimate) < 1e-9)
  const mine = schedule(request('delegate'), graph(self({ msPerToken: estimate }), measured({ roles: { delegate: false, stage: true } })), SMALL)
  assert.ok(Math.abs(mine.estimate.msPerToken - estimate) < 1e-9)
})

test('auto builds a pipeline when no device can hold the model alone', () => {
  const result = schedule(request(), graph(self({ gib: 32 }), node('c', { gib: 24 }), node('d', { gib: 24 })), BIG)
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'pipeline')
  assert.equal(result.head, 'self')
  checkPipeline(result, BIG)
  assert.ok(result.stages.every((s) => s.bytes <= (s.id === 'self' ? 32 : 24) * GiB))
})

test('delegate mode refuses when no one device can hold the model', () => {
  const result = schedule(request('delegate'), graph(self({ gib: 32 }), node('c', { gib: 24, models: ['m'] })), BIG)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-executor')
  assert.equal(result.need.total, memoryNeed(BIG).total)
  assert.ok(has(result, 'self', 'memory'))
  assert.ok(has(result, 'c', 'memory'))
})

test('pipeline mode spans at least two devices, even for a model one could hold', () => {
  const result = schedule(request('pipeline'), graph(self({ gib: 16 }), node('b', { gib: 16 })), SMALL)
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'pipeline')
  assert.equal(result.stages.length, 2)
  checkPipeline(result, SMALL)
  // With nobody to share it, there is no pipeline.
  const alone = schedule(request('pipeline'), graph(self({ gib: 64 })), SMALL)
  assert.equal(alone.ok, false)
  assert.equal(alone.reason, 'not-enough-memory')
})

test('the pipeline is the smallest graph that holds the model', () => {
  const peers = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']
  const two = schedule(request(), graph(self({ gib: 32 }), ...peers.map((id) => node(id, { gib: 24 }))), BIG)
  assert.equal(two.mode, 'pipeline')
  assert.equal(two.stages.length, 2)
  const three = schedule(request(), graph(self({ gib: 16 }), ...peers.map((id) => node(id, { gib: 16 }))), BIG)
  assert.equal(three.stages.length, 3)
  checkPipeline(three, BIG)
})

test('a device that is not needed is dropped from the pipeline', () => {
  // f ranks first (fast, rank 2.0 against s's 1.5), so the pipeline grows
  // with f and then s, which it needs. s alone is enough with this device,
  // and f's three round trips of 20 ms cost more than its speed saves.
  const result = schedule(request(), graph(
    self({ gib: 32 }),
    node('f', { gib: 2, compute: 400, rtt: 20 }),
    node('s', { gib: 24, compute: 100, rtt: 15 })
  ), BIG)
  assert.equal(result.mode, 'pipeline')
  assert.deepEqual(ids(result).sort(), ['s', 'self'])
  // One link away, f pays its way: it holds blocks and stays.
  const near = schedule(request(), graph(
    self({ gib: 32 }),
    node('f', { gib: 2, compute: 400, rtt: 1 }),
    node('s', { gib: 24, compute: 100, rtt: 2 })
  ), BIG)
  assert.deepEqual(ids(near), ['self', 'f', 's'])
  assert.ok(near.stages[1].layers > 0)
  // A device with room for no block holds nothing between the others, so
  // it goes too.
  const empty = schedule(request(), graph(
    self({ gib: 32 }),
    node('f', { gib: 0.4, compute: 400, rtt: 1 }),
    node('s', { gib: 24, compute: 100, rtt: 2 })
  ), BIG)
  assert.deepEqual(ids(empty), ['self', 's'])
  checkPipeline(empty, BIG)
})

test('devices too far away or not trusted enough are left out, with the reason', () => {
  const g = graph(
    self({ gib: 32 }),
    node('far', { gib: 64, models: ['m'], rtt: 300 }),
    node('slow-link', { gib: 24, rtt: 40 }),
    node('near', { gib: 24, rtt: 3 }),
    node('stranger', { scope: 'public', gib: 64, models: ['m'], trust: 0.5 })
  )
  const result = schedule(request('auto', { constraints: { minTrust: 0.9 } }), g, BIG)
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'pipeline')
  assert.deepEqual(ids(result).sort(), ['near', 'self'])
  assert.ok(has(result, 'far', 'latency'))
  assert.ok(has(result, 'slow-link', 'stage-latency'))
  assert.ok(has(result, 'stranger', 'trust'))
  // Looser bounds let them in.
  const loose = schedule(request('delegate', { constraints: { maxLatencyMs: 500 } }), g, BIG)
  assert.ok(['far', 'stranger'].includes(loose.executor))
})

test('public peers are left out when minTrust is 1, and are never stages', () => {
  const g = graph(
    self({ gib: 8 }),
    node('stranger', { scope: 'public', gib: 128, models: ['m'], trust: 0.95 })
  )
  const strict = schedule(request('auto', { constraints: { minTrust: 1 } }), g, BIG)
  assert.equal(strict.ok, false)
  assert.ok(has(strict, 'stranger', 'trust'))
  // A public peer may run a request alone when allowed...
  const open = schedule(request('auto'), g, BIG)
  assert.equal(open.executor, 'stranger')
  // ...but never holds layers for someone else's pipeline, however large.
  const split = schedule(request('pipeline'), graph(self({ gib: 32 }), node('stranger', { scope: 'public', gib: 128, trust: 0.95 })), BIG)
  assert.equal(split.ok, false)
  const withPrivate = schedule(request('pipeline'), graph(self({ gib: 32 }), node('stranger', { scope: 'public', gib: 128, trust: 0.95 }), node('home', { gib: 24 })), BIG)
  assert.deepEqual(ids(withPrivate).sort(), ['home', 'self'])
})

test('a GPU head goes last, a CPU head first', () => {
  const peers = [node('c', { gib: 24 }), node('d', { gib: 24 })]
  const gpu = schedule(request(), graph(self({ gib: 32, gpu: true }), ...peers), BIG)
  assert.equal(gpu.stages.at(-1).id, 'self')
  assert.equal(gpu.stages.at(-1).head, true)
  checkPipeline(gpu, BIG)
  const cpu = schedule(request(), graph(self({ gib: 32, gpu: false }), ...peers), BIG)
  assert.equal(cpu.stages[0].id, 'self')
  assert.equal(cpu.stages[0].head, true)
  checkPipeline(cpu, BIG)
})

test('a mixture of experts costs less per token than a dense model of the same size', () => {
  const g = graph(self({ gib: 64 }))
  const dense = schedule(request(), g, BIG)
  const moe = schedule(request(), g, BIG_MOE)
  assert.equal(dense.executor, 'self')
  assert.equal(moe.executor, 'self')
  // Memory is the full size either way; speed follows the active bytes.
  assert.deepEqual(moe.need, dense.need)
  assert.ok(Math.abs(moe.estimate.msPerToken - BIG_MOE.activeBytes / 100e9 * 1e3) < 1e-9)
  assert.ok(moe.estimate.msPerToken < dense.estimate.msPerToken / 4)
  assert.ok(moe.estimate.cost < dense.estimate.cost)
  // In a pipeline too, stage by stage, with the same split.
  const peers = [node('c', { gib: 24 }), node('d', { gib: 24 })]
  const densePipe = schedule(request(), graph(self({ gib: 32 }), ...peers), BIG)
  const moePipe = schedule(request(), graph(self({ gib: 32 }), ...peers), BIG_MOE)
  assert.deepEqual(moePipe.stages, densePipe.stages)
  assert.ok(moePipe.estimate.msPerToken < densePipe.estimate.msPerToken)
  // Each stage reads the active bytes of its blocks, the last one the output
  // layer too, and every stage but the head costs three round trips.
  const expected = (plan, result) => result.stages.reduce((ms, st, i) => {
    let bytes = 0
    for (let b = st.start; b < st.end; b++) bytes += (plan.activeLayerBytes || plan.layerBytes)[b]
    if (i === result.stages.length - 1) bytes += plan.outputBytes
    return ms + bytes / 100e9 * 1e3 + (st.head ? 0 : 3 * 5)
  }, 0)
  assert.ok(Math.abs(moePipe.estimate.msPerToken - expected(BIG_MOE, moePipe)) < 1e-9)
  assert.ok(Math.abs(densePipe.estimate.msPerToken - expected(BIG, densePipe)) < 1e-9)
  // A measured speed wins over any estimate.
  const measured = schedule(request(), graph(self({ gib: 64, msPerToken: 40 })), BIG_MOE)
  assert.equal(measured.estimate.msPerToken, 40)
})

// A seeded generator, so the random graphs are the same on every run.
function rng (seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

// Node ids as the mesh makes them: hex of a 32-byte key.
function hexId (random) {
  return Buffer.from(Array.from({ length: 32 }, () => Math.floor(random() * 256))).toString('hex')
}

function randomGraph (size, seed = 1) {
  const random = rng(seed)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const nodes = []
  for (let i = 0; i < size; i++) {
    nodes.push(node(i === 0 ? 'self' : hexId(random), {
      scope: i === 0 || random() < 0.8 ? 'private' : 'public',
      gib: pick([4, 8, 16, 24, 32, 48, 64]) * 0.75,
      compute: pick([40, 100, 150, 300, 400]),
      utilization: pick([0, 0.25, 0.5]),
      rtt: i === 0 ? 0 : pick([1, 3, 8, 20, 60, 400]),
      reliability: pick([0.8, 0.9, 1]),
      trust: pick([0.5, 1]),
      models: i === 0 || random() < 0.3 ? ['m'] : [],
      gpu: random() < 0.5
    }))
  }
  return { self: 'self', nodes }
}

function sortedReasons (result) {
  return result.reasons.map((r) => `${r.reason}:${r.id}`).sort()
}

test('the same inputs give the same graph, whatever order the nodes come in', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const g = randomGraph(40, seed)
    const random = rng(seed * 7)
    for (const mode of ['auto', 'delegate', 'pipeline']) {
      for (const plan of [BIG, BIG_MOE, SMALL]) {
        const a = schedule(request(mode), g, plan)
        assert.deepEqual(schedule(request(mode), g, plan), a)
        const shuffled = { self: g.self, nodes: g.nodes.slice().sort(() => random() - 0.5) }
        const b = schedule(request(mode), shuffled, plan)
        const { reasons: ra, ...restA } = a
        const { reasons: rb, ...restB } = b
        assert.deepEqual(restB, restA)
        assert.deepEqual(sortedReasons(b), sortedReasons(a))
      }
    }
  }
})

test('a graph of 100,000 devices is planned faster than it is built', () => {
  // The limit is the time this computer takes to build the same graph, as in
  // the test with the disk below: a CI runner's slower memory slows the plan
  // and the build alike, while slowdown() ran there at full speed and let a
  // 50 ms limit fail at 76 ms. On an M5 the plan takes a fifth of the build
  // or less (about 20 to 40 ms against 145 to 225 ms); one that grew with
  // the square of the devices would take minutes.
  let build = Infinity
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now()
    randomGraph(100_000, 42)
    build = Math.min(build, performance.now() - t0)
  }
  const g = randomGraph(100_000, 42)
  // Every device near and able to lend memory: the hardest case.
  for (const n of g.nodes.slice(1)) n.rtt = 1 + (n.capacity % 7)
  for (const mode of ['auto', 'pipeline']) {
    schedule(request(mode), g, BIG)
    let best = Infinity
    let result = null
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      result = schedule(request(mode), g, BIG)
      best = Math.min(best, performance.now() - t0)
    }
    assert.equal(result.ok, true)
    assert.ok(best < build, `${mode}: ${best.toFixed(1)} ms to plan, ${build.toFixed(1)} ms to build`)
    // The graph stays small however large the network.
    assert.ok(result.stages.length <= 12)
  }
})

test('one record per device id', () => {
  const result = schedule(request(), graph(self({ gib: 4 }), node('b', { gib: 64, models: ['m'] }), node('b', { gib: 4 })), BIG)
  assert.equal(result.executor, 'b')
  assert.equal(result.considered, 2)
  assert.ok(has(result, 'b', 'duplicate'))
})

test('a request without a model, or for a model without a plan, is refused', () => {
  const noModel = schedule({ mode: 'auto' }, graph(self()), BIG)
  assert.equal(noModel.ok, false)
  assert.equal(noModel.reason, 'no-model')
  const unknown = schedule(request(), graph(self()), null)
  assert.equal(unknown.reason, 'unknown-model')
  assert.equal(schedule(null, null, BIG).reason, 'no-model')
  assert.equal(schedule(request(), {}, BIG).reason, 'not-enough-memory')
})

test('stages run the same llama.cpp as the head', () => {
  const result = schedule(request(), graph(
    self({ gib: 32 }),
    node('old', { gib: 24, engine: { name: 'llama.cpp', build: 1, rpc: '7.0.0' } }),
    node('none', { gib: 24, engine: null }),
    node('same', { gib: 24 })
  ), BIG)
  assert.deepEqual(ids(result).sort(), ['same', 'self'])
  assert.ok(has(result, 'old', 'engine'))
  assert.ok(has(result, 'none', 'engine'))
  // An RPC version nobody can check is no match, even for another.
  const unknown = { name: 'llama.cpp', build: 12063, rpc: null }
  const links = { h: 2, w: 2 }
  const blind = schedule(request('pipeline'), graph(
    self({ gib: 8, models: [] }),
    node('h', { gib: 32, models: ['m'], engine: unknown, links }),
    node('w', { gib: 24, engine: unknown, links })
  ), BIG)
  assert.equal(blind.ok, false)
  assert.ok(has(blind, 'w', 'engine'))
})

test('the stage limit bounds a pipeline, and the largest devices are tried when the fastest are too small', () => {
  const fast = ['f1', 'f2', 'f3', 'f4'].map((id) => node(id, { gib: 4, compute: 400 }))
  const large = ['l1', 'l2'].map((id) => node(id, { gib: 24, compute: 100 }))
  const g = graph(self({ gib: 16 }), ...fast, ...large)
  const result = schedule(request('auto', { constraints: { maxStages: 3 } }), g, BIG)
  assert.equal(result.ok, true)
  assert.deepEqual(ids(result).sort(), ['l1', 'l2', 'self'])
  const two = schedule(request('auto', { constraints: { maxStages: 2 } }), g, BIG)
  assert.equal(two.ok, false)
  assert.equal(two.reason, 'not-enough-memory')
})

test('no setting puts more devices in a pipeline than llama.cpp can drive', () => {
  // 2 GiB devices: a 44 GiB model needs more of them than one process takes.
  const small = Array.from({ length: 40 }, (_, i) => node('s' + String(i).padStart(2, '0'), { gib: 2 }))
  const g = graph(self({ gib: 2 }), ...small)
  for (const maxStages of [Infinity, 1e9, 100]) {
    const t0 = performance.now()
    const result = schedule(request('auto', { constraints: { maxStages } }), g, BIG)
    assert.ok(performance.now() - t0 < 1000 * slowdown())
    assert.equal(result.ok, false, String(maxStages))
    assert.equal(result.reason, 'not-enough-memory')
  }
  // Two blocks to a device: a model that 10 of them hold is planned.
  const fits = { ...BIG, blockCount: 20, layerBytes: fill(20, 0.6 * GiB), kvBytesPerToken: fill(20, 0), inputBytes: 0.1 * GiB, outputBytes: 0.1 * GiB }
  const result = schedule(request('pipeline', { constraints: { maxStages: Infinity } }), g, fits)
  assert.equal(result.ok, true)
  assert.equal(result.stages.length, 10)
  checkPipeline(result, fits)
  // A large network with no bound set by the caller stays fast.
  const big = randomGraph(20_000, 7)
  for (const n of big.nodes.slice(1)) n.rtt = 1 + (n.capacity % 7)
  const t0 = performance.now()
  assert.equal(schedule(request('pipeline', { constraints: { maxStages: Infinity } }), big, BIG).ok, true)
  assert.ok(performance.now() - t0 < 200 * slowdown())
})

test('the head is the requester when it holds the model, else the largest holder', () => {
  // The holders measure their links to each other and to w; this device
  // knows only its own.
  const links = { h1: 3, h2: 3, w: 3 }
  const g = graph(
    self({ gib: 8, models: [] }),
    node('h1', { gib: 24, models: ['m'], links }),
    node('h2', { gib: 32, models: ['m'], links }),
    node('w', { gib: 24, links })
  )
  const result = schedule(request('pipeline'), g, BIG)
  assert.equal(result.ok, true)
  assert.equal(result.head, 'h2')
  assert.equal(result.executor, 'h2')
  checkPipeline(result, BIG)
  // This device holds the model: it heads, though a peer has more memory.
  const own = schedule(request('pipeline'), graph(self({ gib: 32 }), node('h2', { gib: 48, models: ['m'] })), BIG)
  assert.equal(own.head, 'self')
  // A peer this device cannot reach a stage through is no use to a head.
  const unlinked = schedule(request('pipeline'), graph(
    self({ gib: 8, models: [] }),
    node('h2', { gib: 32, models: ['m'] }),
    node('w', { gib: 24 })
  ), BIG)
  assert.equal(unlinked.ok, false)
  assert.ok(has(unlinked, 'w', 'stage-latency'))
  // Nobody holds the model: no head, no pipeline.
  const none = schedule(request('pipeline'), graph(self({ gib: 32, models: [] }), node('w', { gib: 32 })), BIG)
  assert.equal(none.ok, false)
  assert.ok(has(none, null, 'no-head'))
})

test('garbled settings keep the defaults', () => {
  const g = graph(self({ gib: 64 }))
  const base = schedule(request(), g, BIG)
  const garbled = schedule(request('auto', { constraints: { maxLatencyMs: 'x', minTrust: NaN } }), g, BIG, { weights: { alpha: null }, constraints: 5 })
  assert.deepEqual(garbled, base)
  // A device that reports nonsense numbers counts as having nothing.
  const odd = schedule(request(), graph(self({ gib: 4 }), { ...node('b', { models: ['m'] }), capacity: Infinity, compute: -3 }), BIG)
  assert.equal(odd.ok, false)
  // A plan with a block count no file has is costed at once, as no blocks.
  const peers = Array.from({ length: 8 }, (_, i) => node('p' + i, { gib: 64, models: ['m'] }))
  for (const blockCount of [2 ** 53 - 1, 1e9, 4097]) {
    const t0 = performance.now()
    const result = schedule(request('delegate'), graph(self({ gib: 64 }), ...peers), { ...BIG, blockCount })
    assert.ok(performance.now() - t0 < 100 * slowdown(), String(blockCount))
    assert.equal(result.ok, true)
    assert.ok(Math.abs(result.estimate.msPerToken - BIG.outputBytes / 100e9 * 1e3) < 1e-9)
  }
})

// BIG as a mixture of experts whose experts can leave fast memory: 0.45 GiB
// of each 0.5 GiB block, a token reading an eighth of them.
const BIG_EXPERTS = {
  ...BIG,
  expertLayerBytes: fill(80, 0.45 * GiB),
  activeLayerBytes: fill(80, 0.05 * GiB + 0.45 * GiB / 8),
  experts: { count: 64, used: 8 }
}

test('experts in RAM and on disk: the same inputs give the same graph, whatever the order', () => {
  for (let seed = 1; seed <= 10; seed++) {
    const g = randomGraph(40, seed)
    const random = rng(seed * 11)
    // Some devices have RAM beside a GPU, some say how fast their disk is.
    for (const n of g.nodes) {
      if (random() < 0.4) n.ram = Math.floor(random() * 64) * GiB
      if (random() < 0.5) n.read = [0.5, 1, 2, 3][Math.floor(random() * 4)]
    }
    for (const mode of ['auto', 'delegate', 'pipeline']) {
      for (const extra of [{}, { constraints: { allowStorage: true } }, { constraints: { allowStorage: false } }]) {
        const a = schedule(request(mode, extra), g, BIG_EXPERTS)
        assert.deepEqual(schedule(request(mode, extra), g, BIG_EXPERTS), a)
        const shuffled = { self: g.self, nodes: g.nodes.slice().sort(() => random() - 0.5) }
        const b = schedule(request(mode, extra), shuffled, BIG_EXPERTS)
        const { reasons: ra, ...restA } = a
        const { reasons: rb, ...restB } = b
        assert.deepEqual(restB, restA)
        assert.deepEqual(sortedReasons(b), sortedReasons(a))
        if (extra.constraints?.allowStorage === false) assert.notEqual(a.storage, true)
        if (a.ok && a.storage) assert.equal(a.placement.loadMode, 'mmap')
      }
    }
  }
})

test('a dense model keeps blocks in RAM, never on disk; a device that does not say it can keeps nothing outside memory', () => {
  const pc = self({ gib: 16, gpu: true })
  pc.ram = 64 * GiB
  pc.dense = true
  pc.read = 2
  // A dense model of the same size: its first blocks in the RAM, and
  // llama.cpp fits it, so no flags.
  const dense = schedule(request(), graph(pc), BIG)
  assert.equal(dense.ok, true)
  assert.equal(dense.executor, 'self')
  assert.equal(dense.storage, undefined)
  assert.equal(dense.placement, undefined)
  assert.ok(dense.tiers.ram > 0 && dense.tiers.storage === 0)
  // Without the RAM, or on the RAM of unified memory, it does not run.
  assert.equal(schedule(request(), graph({ ...pc, ram: 0 }), BIG).reason, 'not-enough-memory')
  assert.equal(schedule(request(), graph({ ...pc, unified: true }), BIG).reason, 'not-enough-memory')
  // Nor on a device that lends its RAM to experts only.
  assert.equal(schedule(request(), graph({ ...pc, dense: false }), BIG).reason, 'not-enough-memory')
  // A mixture of experts whose plan does not say where its experts are (an
  // advert from an older device, say) runs as a dense model.
  const unknown = schedule(request(), graph(pc), BIG_MOE)
  assert.equal(unknown.placement, undefined)
  assert.ok(unknown.tiers.ram > 0)
  // With them: RAM, which is memory, so no disk.
  const moe = schedule(request(), graph(pc), BIG_EXPERTS)
  assert.equal(moe.ok, true)
  assert.equal(moe.executor, 'self')
  assert.equal(moe.storage, undefined)
  assert.ok(moe.tiers.ram > 0)
  assert.deepEqual(Object.keys(moe.placement).sort(), ['cpuMoe', 'loadMode'])
  // A device that says nothing of RAM or its disk plans as before.
  assert.equal(schedule(request(), graph(self({ gib: 16, gpu: true })), BIG_EXPERTS).ok, false)
  // In memory as it fits now, the graph is the one it always was.
  const roomy = self({ gib: 64 })
  roomy.ram = 64 * GiB
  roomy.read = 2
  const { ram, read, ...plain } = roomy
  assert.deepEqual(schedule(request(), graph(roomy), BIG_EXPERTS), schedule(request(), graph(plain), BIG_EXPERTS))
})

test('a plan in memory wins over a faster one that reads experts from disk, unless the request allows the disk', () => {
  // This device reads its file at 7 GB/s; the other holds the model in
  // memory but is slow and busy, so the disk plan is the cheaper one.
  const mac = self({ gib: 16, gpu: true, compute: 400 })
  mac.read = 7
  const slow = node('slow', { gib: 64, compute: 40, utilization: 0.9, rtt: 50, models: ['m'] })
  const g = graph(mac, slow)
  const disk = schedule(request('auto', { constraints: { allowStorage: true } }), g, BIG_EXPERTS)
  assert.equal(disk.executor, 'self')
  assert.equal(disk.storage, true)
  const memory = schedule(request(), g, BIG_EXPERTS)
  assert.ok(disk.estimate.cost < memory.estimate.cost)
  assert.equal(memory.executor, 'slow')
  assert.equal(memory.storage, undefined)
  assert.equal(memory.placement, undefined)
})

test('GPU memory left after whole blocks of experts caches some of the rest, beside a discrete GPU only', () => {
  // Room for the experts of every block but the first, and 420 MiB more.
  const dense = memoryNeed(BIG_EXPERTS, { contextLength: 8192 }).total - 80 * 0.45 * GiB
  const pc = self({ gpu: true, compute: 300 })
  pc.capacity = dense + 79 * 0.45 * GiB + 420 * 1024 ** 2
  pc.ram = 64 * GiB
  const discrete = schedule(request(), graph(pc), BIG_EXPERTS)
  // 164 MiB once a margin stays free, experts it keeps unpacked.
  assert.deepEqual(discrete.placement, { cpuMoe: 1, moeCacheMiB: 164, loadMode: 'none', repack: false })
  // Unified memory has no GPU memory apart from the rest to cache them in.
  const unified = schedule(request(), graph({ ...pc, unified: true }), BIG_EXPERTS)
  assert.deepEqual(unified.placement, { cpuMoe: 1, loadMode: 'none' })
  assert.ok(unified.estimate.msPerToken > discrete.estimate.msPerToken)
  // With the experts of 71 blocks in RAM, what is left cannot hold what a
  // token reads of them: llama.cpp would copy most of them to the GPU on
  // every token, so no cache.
  const small = { ...pc, capacity: 12.6 * GiB }
  assert.deepEqual(schedule(request(), graph(small), BIG_EXPERTS).placement, { cpuMoe: 71, loadMode: 'none' })
})

test('a graph of 100,000 devices that needs the disk is planned faster than it is built', () => {
  // The limit is the time this computer takes to build the same graph, work
  // as heavy on memory as the plan: a CI runner's slower memory slows both,
  // while a small fixed piece of work (slowdown()) ran there at full speed and
  // let a 100 ms limit fail at 183 ms. On an M5 the plan takes about half the
  // build (about 60 ms against 135 ms); one that grew with the square of the
  // devices would take minutes.
  let build = Infinity
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now()
    randomGraph(100_000, 43)
    build = Math.min(build, performance.now() - t0)
  }
  const g = randomGraph(100_000, 43)
  for (const n of g.nodes.slice(1)) n.rtt = 1 + (n.capacity % 7)
  for (const n of g.nodes) n.read = 1
  // 640 GiB: more than any twelve of them hold in memory. Finding that out
  // walks the graph for every head tried, as any refusal does (about half
  // the time here); the disk pass after it reuses what that walk found.
  const huge = { ...BIG_EXPERTS, blockCount: 160, layerBytes: fill(160, 4 * GiB), expertLayerBytes: fill(160, 3.9 * GiB), activeLayerBytes: fill(160, 0.1 * GiB + 3.9 * GiB / 32), kvBytesPerToken: fill(160, 1152) }
  for (const mode of ['auto', 'pipeline']) {
    schedule(request(mode), g, huge)
    let best = Infinity
    let result = null
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      result = schedule(request(mode), g, huge)
      best = Math.min(best, performance.now() - t0)
    }
    assert.equal(result.ok, true)
    assert.equal(result.storage, true)
    assert.ok(best < 1.5 * build, `${mode}: ${best.toFixed(1)} ms to plan, ${build.toFixed(1)} ms to build`)
    assert.ok(result.stages.length <= 12)
  }
})

// Guessing tokens ahead (lib/guesses.js): what this device's guesser takes
// counts in its memory when it runs a plan.

const MTP = { kind: 'mtp', bytes: 1 * GiB, tokenBytes: 0.5 * GiB }
const NGRAM = { kind: 'ngram', bytes: 16 * 1024 * 1024, tokenBytes: 0 }

function guesser (o = {}, guesses = [MTP, NGRAM]) {
  return { ...self(o), guesses }
}

test('guesses: a plan here counts the guesser in this device\'s memory, and says which', () => {
  const need = memoryNeed(BIG, { contextLength: 8192 }).total
  const roomy = schedule(request('delegate'), graph(guesser({ gib: 64, gpu: true })), BIG)
  assert.equal(roomy.executor, 'self')
  assert.deepEqual(roomy.guess, { kind: 'mtp', bytes: MTP.bytes + NGRAM.bytes, ngram: true })
  assert.equal(roomy.stages[0].bytes, need + MTP.bytes + NGRAM.bytes)
  // Too little room beside the model for the blocks: n-gram lookup alone,
  // never past what the device has.
  const tight = schedule(request('delegate'), graph(guesser({ gib: need / GiB + 0.5, gpu: true })), BIG)
  assert.equal(tight.executor, 'self')
  assert.deepEqual(tight.guess, { kind: 'ngram', bytes: NGRAM.bytes, ngram: true })
  assert.ok(tight.stages[0].bytes <= (need / GiB + 0.5) * GiB)
  // Room for nothing: no guesses.
  const none = schedule(request('delegate'), graph(guesser({ gib: need / GiB + 0.001, gpu: true })), BIG)
  assert.equal(none.guess, undefined)
  assert.equal(none.stages[0].bytes, need)
})

test('guesses: another device decides for itself, so a plan that sends it there says nothing of guesses', () => {
  const far = node('studio', { gib: 64, models: ['m'], gpu: true })
  const plan = schedule(request('delegate'), graph(guesser({ gib: 8, models: [] }), far), BIG)
  assert.equal(plan.executor, 'studio')
  assert.equal(plan.guess, undefined)
  // Guesses another device says it has do not count either.
  const said = schedule(request('delegate'), graph(guesser({ gib: 8, models: [] }), { ...far, guesses: [MTP] }), BIG)
  assert.equal(said.guess, undefined)
})

test('guesses: the head of a split makes room by giving the stages more blocks, never by adding a device', () => {
  const lender = node('desk', { gib: 40, rtt: 3 })
  // A guesser larger than the room the split leaves the head.
  const big = { ...MTP, bytes: 10 * GiB }
  const head = guesser({ gib: 24, gpu: true }, [big, NGRAM])
  const plain = schedule(request('pipeline'), graph({ ...head, guesses: undefined }, lender), BIG)
  const at = plain.stages.findIndex((s) => s.id === 'self')
  assert.ok(24 * GiB - plain.stages[at].bytes < big.bytes, 'the plain split leaves the head too little room')
  const guessing = schedule(request('pipeline'), graph(head, lender), BIG)
  assert.deepEqual(ids(guessing), ids(plain))
  assert.equal(guessing.guess.kind, 'mtp')
  // The head keeps fewer blocks, and its memory holds them and the guesser.
  assert.ok(guessing.stages[at].layers < plain.stages[at].layers)
  assert.ok(guessing.stages[at].bytes <= 24 * GiB, `${guessing.stages[at].bytes / GiB} GiB on a 24 GiB head`)
  for (const s of guessing.stages) assert.ok(s.bytes <= (s.id === 'self' ? 24 : 40) * GiB)
  // When the stages cannot take more, the guesser that fits, or none.
  const full = schedule(request('pipeline'), graph(guesser({ gib: 24, gpu: true }, [{ ...MTP, bytes: 20 * GiB }, NGRAM]), node('desk', { gib: 23, rtt: 3 })), BIG)
  assert.ok(full.ok)
  assert.notEqual(full.guess?.kind, 'mtp')
  for (const s of full.stages) assert.ok(s.bytes <= (s.id === 'self' ? 24 : 23) * GiB)
})

test('guesses: a split of a model with recurrent blocks leaves n-gram lookup out, one device keeps it', () => {
  const plan = { ...BIG, recurrent: true }
  const split = schedule(request('pipeline'), graph(guesser({ gib: 24, gpu: true }), node('desk', { gib: 30, rtt: 3 })), plan)
  assert.equal(split.mode, 'pipeline')
  assert.deepEqual(split.guess, { kind: 'mtp', bytes: MTP.bytes, ngram: false })
  const alone = schedule(request('delegate'), graph(guesser({ gib: 64, gpu: true })), plan)
  assert.equal(alone.guess.ngram, true)
})

test('guesses: a head without a GPU runs the first blocks, so not the prediction blocks at the end', () => {
  const plan = schedule(request('pipeline'), graph(guesser({ gib: 24, gpu: false }), node('desk', { gib: 30, rtt: 3, gpu: true })), BIG)
  assert.equal(plan.stages[0].id, 'self')
  assert.deepEqual(plan.guess, { kind: 'ngram', bytes: NGRAM.bytes, ngram: true })
})

// Two graphics cards of 96 GiB, 4 ms apart, and a mixture of experts of
// about 150 GiB that one of them holds alone only with its experts in RAM:
// DeepSeek V4 Flash on two RTX PRO 6000, as measured (docs/benchmarks.md).
const FLASH = {
  blockCount: 43,
  layerBytes: fill(43, 3.5 * GiB),
  kvBytesPerToken: fill(43, 1024),
  inputBytes: 0.5 * GiB,
  outputBytes: 0.5 * GiB,
  otherBytes: 0,
  vocabSize: 129280,
  expertLayerBytes: fill(43, 3.35 * GiB),
  activeLayerBytes: fill(43, 0.15 * GiB + 3.35 * GiB * 6 / 256),
  experts: { count: 256, used: 6 }
}
const DSPARK = { kind: 'mtp', spec: 'dspark', bytes: 3.2 * GiB, tokenBytes: 2.9 * GiB }

function rented (gib) {
  const head = guesser({ gib, gpu: true, compute: 300 }, [DSPARK, NGRAM])
  head.ram = 440 * GiB
  return head
}

test('two graphics cards: auto splits the model across them, with room for the DSpark guesser, rather than keep experts in RAM', () => {
  const card = node('stage', { gib: 95, gpu: true, compute: 300, rtt: 4 })
  // Alone, the head holds it only with its experts in RAM.
  const alone = schedule(request('delegate'), graph(rented(93), card), FLASH)
  assert.equal(alone.executor, 'self')
  assert.ok(alone.tiers.ram > 0)
  for (const mode of ['auto', 'pipeline']) {
    const split = schedule(request(mode), graph(rented(93), card), FLASH)
    assert.equal(split.ok, true, mode)
    assert.equal(split.mode, 'pipeline', mode)
    // The head goes last: it has a GPU and samples every token.
    assert.deepEqual(ids(split), ['stage', 'self'])
    // Every block in fast memory, and the head's guesser beside its blocks.
    assert.equal(split.tiers, undefined, mode)
    assert.equal(split.placement, undefined, mode)
    assert.equal(split.guess.spec, 'dspark', mode)
    for (const s of split.stages) assert.ok(s.bytes <= (s.id === 'self' ? 93 : 95) * GiB, `${s.id}: ${s.bytes / GiB} GiB`)
    // Faster than the RAM, round trips in.
    assert.ok(split.estimate.msPerToken < alone.estimate.msPerToken, `${split.estimate.msPerToken} against ${alone.estimate.msPerToken} ms`)
  }
  // A head that thinks its card is nearly full (another program held it
  // when it looked) keeps the experts of its blocks in RAM.
  const full = schedule(request('auto'), graph(rented(8), card), FLASH)
  assert.equal(full.ok, true)
  assert.equal(full.mode, 'pipeline')
  assert.ok(full.tiers.ram > 0)
  // A card too far away for a split leaves the head alone, experts in RAM.
  const far = schedule(request('auto'), graph(rented(93), node('stage', { gib: 95, gpu: true, compute: 300, rtt: 40 })), FLASH)
  assert.equal(far.mode, 'delegate')
  assert.ok(far.tiers.ram > 0)
})
