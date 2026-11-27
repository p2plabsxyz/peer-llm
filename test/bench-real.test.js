// bench/real.js and the link delay of bench/net.js: a delay on every frame
// shows in the round trips the mesh measures and in what the scheduler
// plans, a count is whole or not, and the tables the runs write. The mesh
// part runs on a local DHT with fake engines.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, GiB, MiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, tcpTransport } from './helpers/net.js'
import { delayLinks, settleRtts } from '../bench/net.js'
import { whole, describePlan, shippedPlan, markdown, SECTIONS } from '../bench/real.js'
import { BENCHMARKS, OPTIONAL } from '../bench/run.js'
import { median } from '../bench/common.js'

test('a count is whole only with every number once, in order', () => {
  const count = (n) => Array.from({ length: n }, (_, i) => i + 1).join(', ')
  assert.equal(whole(count(100), 100), true)
  assert.equal(whole(count(99), 100), false, 'one short')
  assert.equal(whole(count(100).replace('41, ', ''), 100), false, 'a number lost at the move')
  assert.equal(whole(count(100).replace('41, ', '40, 41, '), 100), false, 'a number said twice')
  assert.equal(whole(count(100).replace('41, 42', '42, 41'), 100), false, 'out of order')
  assert.equal(whole('', 100), false)
})

test('the real runs are asked for by name and never run by default', () => {
  assert.ok(OPTIONAL.includes('real'))
  assert.ok(!BENCHMARKS.includes('real'))
  assert.deepEqual(SECTIONS, ['distances', 'split', 'large', 'recovery'])
})

test('a plan says its devices, or why there is none', () => {
  const names = { a1: 'A', b1: 'B' }
  const bench = { device: (id) => (names[id] ? { name: names[id] } : null) }
  assert.deepEqual(describePlan(bench, { ok: true, mode: 'pipeline', stages: [{ id: 'b1', layers: 5 }, { id: 'a1', layers: 3 }], estimate: { tokensPerSecond: 41.26 } }), { ok: true, mode: 'pipeline', devices: ['B', 'A'], layers: [5, 3], estimate: 41.3 })
  assert.deepEqual(describePlan(bench, { ok: true, mode: 'delegate', stages: [{ id: 'a1' }], estimate: {} }), { ok: true, mode: 'delegate', devices: ['A'], layers: null, estimate: null })
  assert.deepEqual(describePlan(bench, { ok: false, reason: 'not-enough-memory', cause: 'stage-latency', reasons: [{ id: 'b1', reason: 'stage-latency' }, { id: 'b1', reason: 'stage-latency' }, { id: null, reason: 'no-head' }] }), { ok: false, reason: 'not-enough-memory', cause: 'stage-latency', why: ['B: stage-latency', 'all: no-head'] })
})

const META = { date: '2026-11-27T18:00:00.000Z', machine: { platform: 'darwin-arm64', gpu: ['Apple M5'], llama: { build: 12063 } }, model: { name: 'Fake-1B', bytes: 532_000_000, blocks: 24 }, contextLength: 4096, maxTokens: 128, runs: 3, load: { start: [2, 2, 2], end: [3, 3, 3] }, pressure: 1 }
const split = (devices) => ({ ok: true, mode: 'pipeline', devices })
const none = (cause) => ({ ok: false, reason: 'not-enough-memory', cause, why: [] })

// Every row of a table has as many cells as its header.
function tablesEven (md) {
  for (const table of md.split('\n\n').filter((b) => b.startsWith('|'))) {
    const rows = table.trim().split('\n').filter((r) => !r.startsWith('|-')).map((r) => r.split(' | ').length)
    assert.ok(rows.every((n) => n === rows[0]), table)
  }
}

test('writes a table for each section, with what the shipped bounds plan', () => {
  const point = (rtt, tps, plans) => ({ rtt, seen: { A: { B: rtt + 0.5 } }, delegate: { tokensPerSecond: 160, firstTokenMs: 220 + rtt }, mesh2: { tokensPerSecond: tps, firstTokenMs: 500 }, tcp2: { tokensPerSecond: tps + 5 }, mesh3: { tokensPerSecond: tps / 2, firstTokenMs: 700 }, tcp3: null, hopMs: { mesh2: 2, mesh3: 3 }, defaults: plans })
  const distances = {
    ...META,
    local: { tokensPerSecond: 165, promptTokens: 949 },
    points: [
      point(0, 128, { oneHolds: { ok: true, mode: 'delegate', devices: ['A'] }, twoHold: split(['B', 'A']), noneHolds: split(['B', 'C', 'A']) }),
      point(80, 10.5, { oneHolds: { ok: true, mode: 'delegate', devices: ['A'] }, twoHold: none('stage-latency'), noneHolds: none('stage-latency') })
    ],
    mixed: { near: 10, far: 80, defaults: { oneHolds: { ok: true, mode: 'delegate', devices: ['A'] }, twoHold: split(['B', 'A']), noneHolds: none('stage-latency') } }
  }
  const md = markdown('distances', distances)
  assert.match(md, /^Fake-1B \(0\.53 GB, 24 blocks\), llama\.cpp b12063, 4096-token context, guessing ahead off/)
  assert.match(md, /\| 0 \| 0\.5 \| 160 \| 128 \/ 133 \| 64 \/ n\/a \| 2 \/ 3 \| delegate to A \| split over B\+A \| split over B\+C\+A \|/)
  assert.match(md, /\| 80 \| 80\.5 \| 160 \| 10\.5 \/ 15\.5 \| 5\.25 \/ n\/a \| 2 \/ 3 \| delegate to A \| none \(stage-latency\) \| none \(stage-latency\) \|/)
  assert.match(md, /Mixed: A and B 10 ms apart, C 80 ms from both\. Shipped bounds plan: delegate to A when C asks/)
  assert.match(md, /A alone, no mesh: 165 tokens\/s/)
  tablesEven(md)

  const capped = {
    ...META,
    caps: { how: 'every device lends 6 GB (5.59 GiB)' },
    alone: null,
    aloneSkipped: 'memory pressure reached level 2 during the split',
    plans: { AAlone: none('memory'), BAlone: { ok: false, reason: 'no-executor', cause: null, why: ['A: memory'] }, auto: { ok: true, mode: 'pipeline', devices: ['B', 'C', 'D', 'A'], layers: [19, 18, 18, 10] } },
    points: [{ rtt: 0, devices: ['B', 'C', 'D', 'A'], split: [19, 18, 18, 10], tokensPerSecond: 6.1, prompt: 120, firstTokenMs: 9000, hopMs: null }]
  }
  const large = markdown('large', capped)
  assert.match(large, /Caps: every device lends 6 GB \(5\.59 GiB\)\./)
  assert.match(large, /\| A alone, with room for it \| A \(24\) \| not run: memory pressure reached level 2 during the split \|/)
  assert.match(large, /\| Split, round trip 0 ms \| B \(19\) \+ C \(18\) \+ D \(18\) \+ A \(10\) \| 6\.1 \| 120 \| 9000 \| n\/a \|/)
  assert.match(large, /B: none \(no-executor\) \(A: memory\)/)
  assert.match(large, /Model auto: split over B\+C\+D\+A \(19\+18\+18\+10 blocks\)\./)
  tablesEven(large)

  const on = (gap) => ({ runs: 10, carriedOn: 10, complete: 10, gapMs: gap, gapRange: [gap - 5, gap + 9], tokensPerSecond: 150 })
  const off = { runs: 5, errorAfterMs: 11, again: { pastMs: 960 } }
  const recovery = {
    ...META,
    rtt: 10,
    count: 100,
    breakAt: 40,
    baseline: { delegate: { tokensPerSecond: 164, totalMs: 2400 }, split: { tokensPerSecond: 38, totalMs: 10200 } },
    summary: { executorServer: { on: on(85), off }, stageDevice: { on: on(4030), off } }
  }
  const rec = markdown('recovery', recovery)
  assert.match(rec, /\| delegated: llama-server \| loaded \| 10 of 10 \| 10 of 10 \| 85 \[80, 94\] \| 150 \| 11 \| 960 \|/)
  assert.match(rec, /\| split: whole stage device \| a new stage loads \| 10 of 10 \| 10 of 10 \| 4030 \[4025, 4039\] \|/)
  assert.doesNotMatch(rec, /whole device \| not loaded/, 'a way that did not run has no row')
  tablesEven(rec)
})

let net
before(async () => { net = await testnet(29640) })
after(() => net.destroy())

test('a delay on every frame shows in the round trips the mesh measures and in what it plans', async (t) => {
  const model = fakeModel({ layers: 8 })
  const peerOptions = { pingInterval: 100 }
  const scheduler = { contextLength: 4096 }
  // A has the model and too little memory for it alone; B lends.
  const a = await createMesh(t, net.bootstrap, { name: 'A', transport: tcpTransport, scheduler, peerOptions, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', transport: tcpTransport, scheduler, peerOptions, engine: new FakeEngine({ memory: 4 * GiB, stageKey: 0x61 }) })
  t.after(() => Promise.all([a, b].map((m) => m.engine.close())))
  await link([a, b])
  const names = new Map([[a.id, 'A'], [b.id, 'B']])
  const bench = { model, device: (id) => (names.has(id) ? { name: names.get(id) } : null) }

  const near = await settleRtts([a, b])
  assert.ok(near.A.B < 20 && near.B.A < 20, JSON.stringify(near))
  const planned = shippedPlan(bench, a)
  assert.equal(planned.mode, 'pipeline')
  assert.deepEqual(planned.devices.slice().sort(), ['A', 'B'])

  // 20 ms each way: a round trip of 40, past the 25 ms a stage may be.
  const delay = delayLinks([a, b], 20)
  t.after(() => delay.undo())
  const far = await settleRtts([a, b])
  assert.ok(far.A.B >= 40 && far.B.A >= 40, JSON.stringify(far))
  const refused = shippedPlan(bench, a)
  assert.equal(refused.ok, false)
  assert.equal(refused.cause, 'stage-latency')
  // Lifted bounds plan it still, as the runs of bench/real.js do.
  assert.equal(a.plan({ model: model.id, mode: 'pipeline', constraints: { maxStageLatencyMs: 60_000 } }).ok, true)

  // Taking in connections again delays none of them twice.
  delay.add([a, b])
  const again = await settleRtts([a, b])
  assert.ok(again.A.B >= 40 && again.A.B < 75, JSON.stringify(again))
  assert.ok(median(delay.delays) >= 19, `frames waited ${median(delay.delays)} ms`)

  delay.undo()
  const back = await settleRtts([a, b])
  assert.ok(back.A.B < 20, JSON.stringify(back))
  assert.equal(shippedPlan(bench, a).ok, true)
})

test('links of different lengths: the scheduler leaves the far device out of a split', async (t) => {
  const model = fakeModel({ layers: 8 })
  const peerOptions = { pingInterval: 100 }
  const scheduler = { contextLength: 4096 }
  const a = await createMesh(t, net.bootstrap, { name: 'A', transport: tcpTransport, scheduler, peerOptions, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', transport: tcpTransport, scheduler, peerOptions, engine: new FakeEngine({ memory: 4 * GiB, stageKey: 0x62 }) })
  const c = await createMesh(t, net.bootstrap, { name: 'C', transport: tcpTransport, scheduler, peerOptions, engine: new FakeEngine({ memory: 4 * GiB, stageKey: 0x63 }) })
  t.after(() => Promise.all([a, b, c].map((m) => m.engine.close())))
  await link([a, b, c])
  const names = new Map([[a.id, 'A'], [b.id, 'B'], [c.id, 'C']])
  const bench = { model, device: (id) => (names.has(id) ? { name: names.get(id) } : null) }
  // B is the near one whichever way the ids sort.
  for (const [nearDevice, farDevice] of [[b, c], [c, b]]) {
    const delay = delayLinks([a, b, c], (from, to) => (from === farDevice.id || to === farDevice.id ? 20 : 1))
    try {
      const seen = await settleRtts([a, b, c])
      const far = names.get(farDevice.id)
      assert.ok(seen.A[far] >= 40, JSON.stringify(seen))
      assert.deepEqual(shippedPlan(bench, a).devices.slice().sort(), ['A', names.get(nearDevice.id)].sort())
    } finally {
      delay.undo()
    }
  }
})
