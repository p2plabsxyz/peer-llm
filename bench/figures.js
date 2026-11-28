// Turns bench/results/*.json into the evaluation figures in paper/figures.
// Each figure is drawn only when its results exist.
//
//   node bench/figures.js [--results <dir>] [--out <dir>]

import fs from 'node:fs/promises'
import path from 'node:path'
import { lineChart, barChart, RAMP } from './plot.js'
import { RESULTS, FIGURES, args, isMain } from './common.js'

const GiB = 1024 ** 3

export async function draw ({ results = RESULTS, out = FIGURES, log = () => {} } = {}) {
  const written = []

  async function load (name) {
    try {
      return JSON.parse(await fs.readFile(path.join(results, name), 'utf8'))
    } catch {
      return null
    }
  }

  // A figure whose results hold nothing to draw is left out, not the rest.
  async function write (name, make) {
    let svg
    try {
      svg = make()
    } catch (err) {
      log(`skipped ${name}: ${err.message}`)
      return
    }
    await fs.mkdir(out, { recursive: true })
    const file = path.join(out, name)
    await fs.writeFile(file, svg)
    written.push(file)
    const shown = path.relative(process.cwd(), file)
    log(`wrote ${shown && !shown.startsWith('..') ? shown : file}`)
  }

  const capacity = await load('capacity.json')
  if (capacity?.length) {
    const sizes = Object.keys(capacity[0].devices)
    // In memory only, as the scheduler places a dense model. The rows are
    // not in order of size, and a line goes from point to point in order.
    const series = sizes.map((gb) => ({
      name: `${gb} GB devices`,
      points: capacity.filter((r) => r.devices[gb]).map((r) => [r.needBytes / GiB, r.devices[gb]]).sort((p, q) => p[0] - q[0])
    })).filter((s) => s.points.length)
    await write('bench-capacity.svg', () => lineChart({
      series,
      xLabel: 'Memory the model needs (GiB, 8k context)',
      yLabel: 'Devices needed',
      logX: true,
      logY: true,
      yMin: 1,
      legendAt: 'top-left'
    }))
  }

  const scheduler = await load('scheduler.json')
  if (scheduler?.length) {
    const by = (mode) => scheduler.filter((r) => r.mode === mode)
    // Both charts span the same peer counts, so they line up.
    const sizes = scheduler.map((r) => r.size)
    const span = { xMin: Math.min(...sizes), xMax: Math.max(...sizes) }
    await write('bench-scheduler-time.svg', () => lineChart({
      series: [
        { name: 'One device (delegate)', points: by('delegate').map((r) => [r.size, Math.max(r.ms, 0.001)]) },
        { name: 'Split (pipeline)', points: by('pipeline').map((r) => [r.size, Math.max(r.ms, 0.001)]) }
      ],
      xLabel: 'Peers in the network',
      yLabel: 'Time to plan a request (ms)',
      logX: true,
      logY: true,
      ...span,
      legendAt: 'top-left'
    }))
    // A plan that could not be built has no graph to count.
    const built = (mode) => by(mode).filter((r) => r.ok).map((r) => [r.size, r.graph])
    await write('bench-scheduler-graph.svg', () => lineChart({
      series: [
        { name: 'One device (delegate)', points: built('delegate') },
        { name: 'Split (pipeline)', points: built('pipeline') }
      ].filter((s) => s.points.length),
      xLabel: 'Peers in the network',
      yLabel: 'Devices in the Execution Graph',
      logX: true,
      ...span,
      yMin: 0,
      yInteger: true,
      legendAt: 'top-right'
    }))
  }

  const messages = await load('messages.json')
  if (messages) {
    await write('bench-messages.svg', () => lineChart({
      series: [
        { name: 'peer-llm (selective)', points: messages.map((r) => [r.peers, r.selective]) },
        { name: 'Broadcast to all peers', points: messages.map((r) => [r.peers, r.broadcast]) }
      ],
      xLabel: 'Peers in the mesh',
      yLabel: `Frames per request (${messages[0]?.tokens ?? 64} tokens)`,
      xMin: 0,
      yMin: 0,
      legendAt: 'top-left'
    }))
  }

  const throughput = await load('throughput.json')
  if (throughput) {
    await write('bench-throughput.svg', () => barChart({
      groups: throughput.groups,
      names: throughput.names,
      yLabel: 'Tokens per second (generation)'
    }))
    if (throughput.prompt) {
      await write('bench-prompt.svg', () => barChart({
        groups: throughput.prompt.groups,
        names: throughput.prompt.names,
        yLabel: 'Tokens per second (prompt)'
      }))
    }
  }

  const latency = await load('latency.json')
  if (latency) {
    await write('bench-latency.svg', () => lineChart({
      series: latency.series,
      xLabel: 'Round trip added between the two devices (ms)',
      yLabel: 'Tokens per second (generation)',
      yMin: 0,
      legendAt: 'top-right'
    }))
  }

  // Real llama.cpp with every frame between the devices delayed, pings
  // included: tokens per second where the request was asked, against the
  // round trip between the devices.
  const distances = await load('real-distances.json')
  if (distances?.points?.length) {
    const at = (key) => distances.points.filter((p) => p[key]?.tokensPerSecond > 0).map((p) => [p.rtt, p[key].tokensPerSecond])
    await write('bench-distances.svg', () => lineChart({
      series: [
        { name: 'Delegated to another device', points: at('delegate') },
        { name: 'Split over 2 devices', points: at('mesh2') },
        { name: 'Split over 3 devices', points: at('mesh3') }
      ].filter((x) => x.points.length),
      xLabel: 'Round trip between the devices (ms)',
      yLabel: 'Tokens per second (generation)',
      logY: true,
      xMin: 0,
      legendAt: 'top-right'
    }))
  }

  // An answer broken part way: how long until it has gone past the break,
  // carried on by another device, or asked again from the start.
  const recovery = (await load('failure.json'))?.recovery?.summary
  if (recovery) {
    const seconds = (ms) => (Number.isFinite(ms) ? ms / 1000 : null)
    const kinds = [
      ['executorDies', 'Executor dies,\nmodel loaded'],
      ['executorDiesCold', 'Executor dies,\nmodel not loaded'],
      ['stageCrash', 'Stage RPC\nserver crashes'],
      ['deviceLeaves', 'Stage device\nleaves']
    ].filter(([key]) => recovery[key])
    await write('bench-recovery.svg', () => barChart({
      groups: kinds.map(([key, label]) => ({ label, values: [seconds(recovery[key].without.next.pastMs), seconds(recovery[key].withRecovery.pastMs)] })),
      names: ['Error, then asked again', 'Carried on (recovery)'],
      yLabel: 'Seconds until the answer is past the break'
    }))
  }

  const routing = await load('routing.json')
  if (routing?.agreement) {
    // A level no prompt got draws no bar.
    await write('bench-routing.svg', () => barChart({
      groups: routing.agreement.confusion.map((row, i) => ({ label: `Labelled ${i + 1}`, values: row.map((n) => n || null) })),
      names: [1, 2, 3, 4].map((l) => `Rated ${l}`),
      yLabel: 'Prompts',
      fills: RAMP
    }))
    const r = routing.routing
    const group = (label, l) => ({ label, values: [l.auto, l.labelled, l.largest] })
    const groups = [...r.byLevel.map((l) => group(`Labelled ${l.level}\n(${l.prompts} prompts)`, l)), group(`All\n(${routing.prompts} prompts)`, r)]
    const names = ['auto, as rated', 'auto, given the labels', 'Always the largest model']
    await write('bench-routing-speed.svg', () => barChart({
      groups: groups.map((g) => ({ label: g.label, values: g.values.map((v) => v.msPerToken) })),
      names,
      yLabel: 'Estimated ms per token'
    }))
    await write('bench-routing-memory.svg', () => barChart({
      groups: groups.map((g) => ({ label: g.label, values: g.values.map((v) => v.memoryGiB) })),
      names,
      yLabel: 'Memory the model takes (GiB)'
    }))
  }

  // The emulated meshes (bench/sim): tokens a second in all as devices are
  // added, the 70B over ordinary devices, and answers that finish when
  // devices fail.
  const simLoad = await load('sim-load.json')
  const mixed = simLoad?.rows?.filter((r) => (r.requests || 'mixed') === 'mixed') || []
  if (mixed.length) {
    await write('bench-sim-load.svg', () => lineChart({
      series: [
        { name: 'All answers together', points: mixed.map((r) => [r.size, r.totalTokensPerSecond]) },
        { name: 'One answer (median)', points: mixed.filter((r) => r.perRequest).map((r) => [r.size, r.perRequest.median]) }
      ],
      xLabel: 'Devices in the mesh (emulated)',
      yLabel: 'Tokens per second',
      xMin: 0,
      yMin: 0,
      legendAt: 'top-left'
    }))
  }
  const simCapacity = await load('sim-capacity.json')
  const ordinary = simCapacity?.meshes?.filter((m) => m.mix === 'ordinary' && !m.mbps) || []
  if (ordinary.length) {
    const tps = (m, key) => m.runs?.[key]?.tokensPerSecond ?? null
    await write('bench-sim-70b.svg', () => barChart({
      groups: ordinary.map((m) => ({ label: `${m.size} devices`, values: [tps(m, 'deepseek-70b-q2'), tps(m, 'llama-70b-q4')] })),
      names: ['70B, 2-bit', '70B, 4-bit'],
      yLabel: 'Tokens per second, split (emulated)'
    }))
  }
  // A trillion parameters and more: tokens a second of each Kimi model on
  // each mesh that runs it (emulated).
  const simGiant = await load('sim-giant.json')
  if (simGiant?.rows?.length) {
    const keys = ['kimi-k2-1bit', 'kimi-k2-4bit', 'kimi-k3-1bit', 'kimi-k3-4bit'].filter((k) => simGiant.rows.some((r) => r.runs?.[k]?.tokensPerSecond))
    const label = (id) => id.replace('ordinary-', '').replace('+big-', ' + 6 large, ').replace('+studios-', ' + 6 Studios, ')
    await write('bench-sim-giant.svg', () => barChart({
      groups: simGiant.rows.filter((r) => keys.some((k) => r.runs?.[k]?.tokensPerSecond)).map((r) => ({ label: label(r.id).replace(', ', ',\n'), values: keys.map((k) => r.runs?.[k]?.tokensPerSecond ?? null) })),
      names: keys.map((k) => simGiant.models?.[k]?.label || k),
      yLabel: 'Tokens per second (emulated)'
    }))
  }
  const simFailures = await load('sim-failures.json')
  if (simFailures?.groups?.length) {
    await write('bench-sim-failures.svg', () => barChart({
      groups: simFailures.groups.map((g) => ({ label: `${Math.round(g.share * 100)}% lost, ${g.pick}\n(${g.runs} runs)`, values: [g.started ? (100 * g.finished) / g.started : null, g.small.answers ? (100 * g.small.finished) / g.small.answers : null] })),
      names: ['70B answers', 'Other answers'],
      yLabel: 'Answers finished, every word once (%)',
      yMax: 115
    }))
  }

  return written
}

if (isMain(import.meta.url)) {
  const opts = args()
  await draw({
    results: typeof opts.results === 'string' ? path.resolve(opts.results) : RESULTS,
    out: typeof opts.out === 'string' ? path.resolve(opts.out) : FIGURES,
    log: (line) => console.log(line)
  })
}
