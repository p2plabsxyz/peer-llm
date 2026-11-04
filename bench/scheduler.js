// How the scheduler scales with the size of the network (paper Section 6.4):
// time to build an Execution Graph, and the size of that graph, as the number
// of peers grows. The graph stays small however large the network gets.
//
//   node bench/scheduler.js        prints the rows as JSON lines; run.js
//                                  writes them to bench/results/scheduler.json
//
// Each row: { size, mode, ms (median), ok, graph (devices), tokensPerSecond }.
// The networks are made up and seeded, so every run plans the same ones.

import { schedule } from '../lib/scheduler.js'
import { isMain } from './common.js'

const GiB = 1024 ** 3

// A seeded generator so every run builds the same networks.
function rng (seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

// A 70B-class dense model at 4-bit: 80 blocks of about 0.5 GiB.
export const PLAN_70B = {
  blockCount: 80,
  layerBytes: new Array(80).fill(0.5 * GiB),
  kvBytesPerToken: new Array(80).fill(8 * 128 * 2 * 2),
  inputBytes: 0.55 * GiB,
  outputBytes: 0.55 * GiB,
  otherBytes: 0,
  vocabSize: 128256
}

export function network (size, { seed = 1, holders = 0.02 } = {}) {
  const random = rng(seed)
  const engine = { build: 12063, rpc: '8.0.1' }
  const nodes = []
  for (let i = 0; i < size; i++) {
    const memory = [8, 16, 24, 32, 48, 64][Math.floor(random() * 6)]
    nodes.push({
      id: 'n' + String(i).padStart(6, '0'),
      scope: random() < 0.7 ? 'private' : 'public',
      capacity: memory * GiB * 0.75,
      compute: [40, 100, 150, 300, 400][Math.floor(random() * 5)],
      utilization: random() * 0.9,
      rtt: i === 0 ? 0 : 1 + random() * 120,
      reliability: 0.8 + random() * 0.2,
      trust: 1,
      models: i === 0 || random() < holders ? ['m'] : [],
      roles: { delegate: true, stage: true },
      engine,
      gpu: random() < 0.6,
      links: {}
    })
  }
  return { self: nodes[0].id, nodes }
}

export function measure (size, mode, { repeat = 5, plan = PLAN_70B } = {}) {
  const graph = network(size)
  const request = { model: { id: 'm' }, mode, contextLength: 8192 }
  // Warm the JIT on the same input, then time.
  schedule(request, graph, plan)
  const times = []
  let result = null
  for (let r = 0; r < repeat; r++) {
    const t0 = performance.now()
    result = schedule(request, graph, plan)
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  return {
    size,
    mode,
    ms: times[Math.floor(times.length / 2)],
    ok: result.ok,
    graph: result.ok ? result.stages.length : 0,
    tokensPerSecond: result.ok ? result.estimate.tokensPerSecond : 0
  }
}

export function run ({ sizes = [10, 30, 100, 300, 1000, 3000, 10000, 30000, 100000] } = {}) {
  const rows = []
  for (const size of sizes) {
    for (const mode of ['delegate', 'pipeline']) rows.push(measure(size, mode, { repeat: size >= 30000 ? 3 : 7 }))
  }
  return rows
}

// One line: the time at the largest network, and how big the graphs got.
export function summarize (rows) {
  const size = Math.max(...rows.map((r) => r.size))
  const at = (mode) => rows.find((r) => r.size === size && r.mode === mode)
  const time = (r) => (r ? `${r.ms.toFixed(2)} ms` : '?')
  const graphs = (mode) => {
    const sizes = rows.filter((r) => r.mode === mode && r.ok).map((r) => r.graph)
    if (!sizes.length) return 'none built'
    const lo = Math.min(...sizes)
    const hi = Math.max(...sizes)
    return lo === hi ? String(lo) : `${lo} to ${hi}`
  }
  return `${size} peers planned in ${time(at('delegate'))} for one device and ${time(at('pipeline'))} for a split; graphs of ${graphs('delegate')} and ${graphs('pipeline')} devices wherever one was built`
}

if (isMain(import.meta.url)) {
  const rows = run()
  for (const row of rows) console.log(JSON.stringify(row))
  console.error(`scheduler: ${summarize(rows)}`)
}
