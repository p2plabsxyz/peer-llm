// What the emulated mesh measures. Each scenario builds its meshes on
// peer-llm's own code (cluster.js), asks them, and returns one result.
//
//   devices    the device table, the speed model and its fit, and the home
//              results run again on emulated devices
//   capacity   what a mesh can run: the largest model no single device
//              holds, and a 70B (4-bit and 2-bit) over ordinary devices,
//              meshes of 10 to 100
//   distance   the same 70B request on one Wi-Fi, across a city, across a
//              continent and across the world, delegated and split
//   load       many requests at once, of mixed sizes (model 'auto'), as
//              devices are added
//   failures   devices that lose their power mid-answer while 70B answers
//              run: how many answers finish, the gap, the text
//   cost       frames and bytes a request takes as the mesh grows

import path from 'node:path'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { Cluster, calibration, machine, roomy, within } from './cluster.js'
import { TYPES, SOURCES, MIX, ORDINARY, REAL_4B, REAL_SPLITS, drawMix, typeOf, tokenMs } from './devices.js'
import { CLASSES, SOURCES as LINK_SOURCES, HOP, TUNNEL_EXTRA, hopModel } from './links.js'
import { loadModels } from './models.js'
import { mesh, placeDevices, countTypes } from './meshes.js'
import { capabilitiesOf, lendOf } from './device.js'
import { part } from './wire.js'
import { PROMPTS } from '../routing.js'
import { capacities } from '../llama.js'
import { median, sleep } from '../common.js'

const GiB = 1024 ** 3
const QUESTION = 'Explain how a heat pump moves heat from a cold place to a warm one, and why it can deliver more heat than the electricity it uses. Keep it to a few paragraphs.'

function body (tokens, content = QUESTION) {
  return { messages: [{ role: 'user', content }], max_tokens: tokens }
}

// Tokens a second as they arrived at the device that asked: the tokens
// after the first over the time from the first to the last.
export function rate (times) {
  return times.length > 1 ? (times.length - 1) / ((times.at(-1) - times[0]) / 1000) : null
}

// Whether an answer is " w1 w2 ... wN" with nothing lost or said twice.
export function intact (text, n) {
  const words = text.trim().split(/\s+/)
  if (words.length !== n) return false
  return words.every((w, i) => w === `w${i + 1}`)
}

// The longest pause between two tokens, ms.
export function gap (times) {
  let most = 0
  for (let i = 1; i < times.length; i++) most = Math.max(most, times[i] - times[i - 1])
  return most
}

function round (v, d = 1) {
  if (!Number.isFinite(v)) return null
  const f = 10 ** d
  return Math.round(v * f) / f
}

function summary (values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!v.length) return null
  const at = (q) => v[Math.min(v.length - 1, Math.floor(q * v.length))]
  return { n: v.length, median: round(median(v), 2), p10: round(at(0.1), 2), p90: round(at(0.9), 2), min: round(v[0], 2), max: round(v.at(-1), 2) }
}

// The devices of the route an answer took, by name, with their layers: the
// split the device that ran it says it ran (route.served), else the plan.
function routeOf (r, names) {
  const top = r?.final?.route || r?.route
  if (!top) return null
  const executor = names.get(top.executor) || top.executorName || null
  const served = top.served
  if (Array.isArray(served?.devices) && served.devices.length) {
    return { mode: served.mode, executor, devices: served.devices.map((d) => ({ name: d.name, layers: d.layers ?? null })) }
  }
  const list = Array.isArray(top.devices) ? top.devices : []
  const mode = served?.mode || top.mode
  if (mode !== 'pipeline' || list.length < 2) return { mode: 'delegate', executor, devices: [{ name: executor, layers: null }] }
  return { mode, executor, devices: list.map((d) => ({ name: names.get(d.id) || d.name, layers: d.layers ?? null })) }
}

// A cluster for one mesh, closed whatever happens. The machine's load and
// free memory are noted before and after, and the workers' event loop.
async function withCluster (opts, fn) {
  const { log } = opts
  // The machine is in use for other work: a new mesh starts only once it has room.
  await roomy({ log })
  const cluster = new Cluster(opts)
  const before = machine()
  const t0 = Date.now()
  try {
    await cluster.start()
    const linked = await cluster.link({ timeout: opts.linkTimeout || 600_000 })
    log(`  ${opts.devices.length} devices up and linked in ${Math.round((Date.now() - t0) / 1000)} s`)
    await cluster.health({ reset: true })
    const out = await fn(cluster)
    const health = await cluster.health()
    return { ...out, setup: { devices: opts.devices.length, workers: cluster.count, linkMs: linked.ms, seen: linked.seen, startMs: Date.now() - t0, machine: { before, after: machine() }, health } }
  } finally {
    await cluster.close()
  }
}

function plainPlan (plan, names) {
  return {
    ok: plan.ok,
    reason: plan.ok ? null : [plan.reason, plan.cause].filter(Boolean).join(': '),
    mode: plan.mode,
    executor: names.get(plan.executor) || null,
    devices: (plan.stages || []).map((s) => ({ name: names.get(s.id), layers: s.layers, gib: round(s.bytes / GiB, 2) })),
    estimate: plan.estimate ? round(plan.estimate.tokensPerSecond, 3) : null,
    considered: plan.considered,
    // A mixture of experts on the head: GiB of its part in fast memory, in
    // RAM and left on disk, and whether a token reads from disk.
    ...(plan.tiers ? { tiersGiB: { fast: round(plan.tiers.fast / GiB, 1), ram: round(plan.tiers.ram / GiB, 1), disk: round(plan.tiers.storage / GiB, 1) } } : {}),
    ...(plan.storage ? { fromDisk: true } : {})
  }
}

// One answer, warmed up first (the first one builds the pipeline and loads
// the model), then `runs` timed ones.
async function measure (cluster, asker, request, { runs = 2, tokens = 48 } = {}) {
  const names = cluster.names
  const plan = plainPlan(await cluster.plan(asker, request), names)
  if (!plan.ok) return { plan, runs: [] }
  // The first answer builds the pipeline and loads the model. One that
  // takes past the asker's two minutes without a word ends there (busy, or
  // timed out), and the device that runs it goes on loading: it is asked
  // again, 20 s apart, for up to 20 minutes.
  const tries = []
  let warm = null
  const until = Date.now() + 20 * 60_000
  for (;;) {
    const t = Date.now()
    warm = await cluster.chat(asker, { ...request, body: body(8) })
    tries.push({ atMs: t - (until - 20 * 60_000), firstTokenMs: round(warm.times[0], 0), ms: round(warm.ms, 0), error: warm.error?.code || null })
    if (!warm.error || !['ERR_BUSY', 'ERR_TIMEOUT'].includes(warm.error.code) || Date.now() > until) break
    await sleep(20_000)
  }
  // The asker counts the first answer's wait for the load in the speed it
  // saw of that device, and may plan the next answer on another head whose
  // split needs stages the first pipeline still holds. The timed answers
  // are held to the devices of the first (as bench/devices.js focuses its
  // setups), so they run on the pipeline just built; what happens without
  // that is in the notes.
  await cluster.forget(asker)
  const first = routeOf(warm, names)
  let held = !warm.error && first?.devices?.length > 1
  if (held) {
    await cluster.focus(asker, { names: [...new Set([first.executor, ...first.devices.map((d) => d.name)])].filter((n) => n && n !== asker), self: true })
    // The asker plans from adverts, which may not fit the model into just
    // those devices as the head does: then it plans as it would.
    if (!(await cluster.plan(asker, request)).ok) {
      await cluster.focus(asker, null)
      held = false
    }
  }
  const out = []
  for (let i = 0; i < runs; i++) {
    const r = await cluster.chat(asker, { ...request, body: body(tokens) })
    out.push({ tokensPerSecond: round(rate(r.times), 2), firstTokenMs: round(r.times[0], 0), intact: intact(r.text, tokens), error: r.error, route: routeOf(r, names), recovered: r.recovered.length })
  }
  if (held) await cluster.focus(asker, null)
  const ok = out.filter((r) => !r.error)
  return {
    plan,
    warmup: { firstTokenMs: round(warm.times[0], 0), error: warm.error, route: routeOf(warm, names), tries },
    tokensPerSecond: ok.length ? round(median(ok.map((r) => r.tokensPerSecond)), 2) : null,
    firstTokenMs: ok.length ? round(median(ok.map((r) => r.firstTokenMs)), 0) : null,
    route: ok[0]?.route || null,
    runs: out
  }
}

// What a token takes by the model with no emulation at all: each device's
// part at its speed, plus the hop model for each link to a stage.
function modeled (route, model, devices, cal, cluster) {
  if (!route?.devices?.length) return null
  const plan = model.plan
  const byName = new Map(devices.map((d) => [d.name, d]))
  const head = route.executor
  if (route.mode !== 'pipeline' || route.devices.length < 2) {
    const d = byName.get(head)
    if (!d) return null
    return round(1000 / tokenMs(cal.speeds[d.type], plan.activeBytes), 2)
  }
  let ms = 0
  let at = 0
  route.devices.forEach((s, i) => {
    const d = byName.get(s.name)
    const last = i === route.devices.length - 1
    const p = part(plan, { start: at, end: at + s.layers, head: s.name === head, last, ctx: 8192 })
    at += s.layers
    const stage = s.name !== head
    ms += tokenMs(cal.speeds[d.type], p.reads, { stage, share: p.share })
    if (stage) ms += hopModel(cluster.rttOf(head, s.name), { bytes: (plan.embeddingLength || 4096) * 4, mbps: cluster.links.mbps || CLASSES.wifi.mbps })
  })
  return round(1000 / ms, 2)
}

// -- devices ---------------------------------------------------------------

export async function devices ({ log, port, root, runs = 3, tokens = 64 }) {
  const cal = calibration({ batch: 0 })
  const models = loadModels()
  const table = TYPES.map((t) => {
    const caps = capabilitiesOf(t)
    const speed = cal.speeds[t.id]
    const alone = (key) => {
      const m = models[key]
      return lendOf(t) >= m.need ? round(1000 / tokenMs(speed, m.plan.activeBytes), 2) : null
    }
    return {
      type: t.id,
      label: t.label,
      memoryGiB: round(t.memory / GiB, 2),
      gpu: t.gpu ? `${t.gpu.name}, ${t.gpu.memory} MiB` : null,
      bandwidth: t.bandwidth,
      source: SOURCES[t.source],
      lendGiB: round(lendOf(t) / GiB, 2),
      lendRule: t.phone ? SOURCES.phone : t.platform === 'darwin' ? `${SOURCES.metal}; peer-llm keeps 6 GiB of a Mac's RAM` : t.gpu ? 'the GPU\'s free memory (discrete GPU: all of it is lent)' : 'free RAM less a margin, and peer-llm keeps 6 GiB of RAM on a machine without a GPU',
      computeScore: caps.compute,
      splits: !t.phone,
      decodeGBps: round(speed.decode, 2),
      t0Ms: round(speed.t0, 3),
      decodeHow: speed.decodeHow,
      promptGBps: round(speed.prompt, 1),
      promptHow: speed.promptHow,
      stageFactor: round(speed.stage, 2),
      stageHow: speed.stageHow,
      diskGBps: speed.disk,
      tokensPerSecondAlone: { 'qwen-0.8b': alone('qwen-0.8b'), 'deepseek-70b-q2': alone('deepseek-70b-q2'), 'llama-70b-q4': alone('llama-70b-q4') }
    }
  })

  // The home results again, on emulated devices of the same three kinds and
  // an iPhone, at the settings they were measured with: a 4096-token
  // context, one slot, a prompt of about 950 tokens.
  const home = [
    { name: 'MacBook Air M5', type: 'macbook-air-m5' },
    { name: 'Mac mini M1', type: 'mac-mini-m1' },
    { name: 'Raspberry Pi 5', type: 'raspberry-pi-5' },
    { name: 'iPhone', type: 'iphone-13-mini' }
  ].map((d) => ({ ...d, place: { home: 'h0', city: 'c0', region: 'r0' }, held: ['qwen-0.8b'], engine: { contextLength: 4096, parallel: 1 }, mesh: { scheduler: { contextLength: 4096 } } }))
  const rtts = cal.home.rtts
  const homeRun = await withCluster({ root: path.join(root, 'home'), port, workers: 2, devices: home, links: { rtts: { 'MacBook Air M5|Mac mini M1': rtts['Mac mini M1'], 'MacBook Air M5|Raspberry Pi 5': rtts['Raspberry Pi 5'], 'MacBook Air M5|iPhone': 8.5 } }, log }, async (cluster) => {
    const q = models['qwen-0.8b']
    const prompt = 'word '.repeat(752)
    const caps = capacities(q.plan, 2, 4096)
    const setups = [
      { label: 'This device alone', focus: { names: [], self: true }, mode: 'delegate', measured: 'local' },
      { label: 'Delegated to Mac mini M1', focus: { names: ['Mac mini M1'], self: false }, mode: 'delegate', measured: 'delegate-e86bb4f1' },
      { label: 'Delegated to Raspberry Pi 5', focus: { names: ['Raspberry Pi 5'], self: false }, mode: 'delegate', measured: 'delegate-d2291261' },
      { label: 'Delegated to iPhone', focus: { names: ['iPhone'], self: false }, mode: 'delegate', measured: 'delegate-8e88b99e' },
      { label: 'Split, Mac mini M1 + MacBook Air M5', focus: { names: ['Mac mini M1'], self: true, caps }, mode: 'pipeline', measured: 'split-2-e86b' },
      { label: 'Split, Raspberry Pi 5 + MacBook Air M5', focus: { names: ['Raspberry Pi 5'], self: true, caps }, mode: 'pipeline', measured: 'split-2-d229' }
    ]
    const measuredRows = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../results/home/devices.json', import.meta.url), 'utf8')).results
    const rows = []
    for (const s of setups) {
      await cluster.release()
      await cluster.focus('MacBook Air M5', s.focus)
      const plan = await cluster.plan('MacBook Air M5', { model: q.id, mode: s.mode })
      const real = measuredRows.find((r) => r.id === s.measured)
      const row = { label: s.label, measured: real ? { tokensPerSecond: real.tokensPerSecond ?? null, firstTokenMs: real.firstTokenMs ?? null, error: real.error || null } : null }
      if (!plan.ok) {
        rows.push({ ...row, emulated: { error: `${plan.reason}${plan.reasons?.length ? ': ' + [...new Set(plan.reasons)].join(', ') : ''}` } })
        continue
      }
      await cluster.chat('MacBook Air M5', { model: q.id, mode: s.mode, body: body(8, prompt) })
      const out = []
      for (let i = 0; i < runs; i++) {
        const r = await cluster.chat('MacBook Air M5', { model: q.id, mode: s.mode, body: body(tokens, prompt) })
        out.push({ tps: rate(r.times), first: r.times[0], error: r.error, layers: routeOf(r, cluster.names)?.devices.map((d) => d.layers) })
      }
      const tps = median(out.map((o) => o.tps))
      rows.push({ ...row, emulated: { tokensPerSecond: round(tps, 2), firstTokenMs: round(median(out.map((o) => o.first)), 0), layers: out[0].layers, error: out.find((o) => o.error)?.error?.message || null }, error: row.measured?.tokensPerSecond ? round((tps - row.measured.tokensPerSecond) / row.measured.tokensPerSecond, 4) : null })
    }
    await cluster.focus('MacBook Air M5', null)
    return { rows }
  })
  const real = await realChecks({ log, port, root, runs })
  return {
    note: 'Speeds of every device type: measured where a device of that kind was measured, else modeled from its memory bandwidth at the efficiency of the measured devices of its class. The home run again on emulated devices checks the emulation against the measurements it was fitted on (a consistency check). The one-machine splits of real llama.cpp (real-distances.json, real-split.json) went into no fit: running them again on emulated devices checks the hop model on data it has not seen.',
    real,
    calibration: {
      model: 'Qwen3.5-0.8B-Q4_K_M',
      tokenBytes: cal.tokenBytes,
      real4B: { ...REAL_4B, how: 'the M5 alone on Qwen3.5 4B Q6_K, real llama.cpp on this machine' },
      t0Ms: round(cal.fit.t0, 3),
      t0From: cal.fit.t0From,
      devices: cal.fit.devices,
      classes: cal.fit.classes,
      fit: cal.fit.errors,
      split: { hopMs: round(cal.split.hop, 2), piHopMs: round(cal.split.piHop, 2), cpuStageFactor: round(cal.split.factor, 3), cpuStagePromptFactor: round(cal.split.promptFactor, 2), promptLinkMs: round(cal.split.promptLink, 0), how: 'fitted on the two measured splits (bench/results/home/devices.json): the hop and the prompt\'s time on the link on the M1 split, the CPU factors on the Pi split' },
      hop: { ...HOP, tunnelExtraMs: TUNNEL_EXTRA, how: 'fixed cost and round trips fitted on real llama.cpp on one machine (throughput.json, latency.json); the tunnel extra fitted so the emulated Wi-Fi split hop matches the measured one' },
      links: { classes: CLASSES, sources: LINK_SOURCES },
      load: 'models load from disk at 0.76 GB/s (the 19.4 GB DeepSeek 70B file loaded in 25.4 s on the M5), a Pi from microSD at 0.09 GB/s (modeled)'
    },
    table,
    home: homeRun.rows,
    setup: homeRun.setup
  }
}

// Real llama.cpp's splits on one machine (REAL_SPLITS), again on emulated
// devices: three of the M5's kind on one machine's loopback (no Wi-Fi extra,
// no rate limit), every frame between them delayed by half the round trip,
// as those runs did, with their shares of the blocks.
async function realChecks ({ log, port, root, runs = 2 }) {
  const models = loadModels()
  const small = models['qwen-0.8b']
  const four = models['qwen-4b-check']
  const loose = { contextLength: 4096, constraints: { maxStageLatencyMs: 1000, maxLatencyMs: 1000 } }
  const one = (name) => ({ name, type: 'macbook-air-m5', place: { home: 'h0', city: 'c0', region: 'r0' }, held: name === 'A' ? ['qwen-0.8b', 'qwen-4b-check'] : [], engine: { contextLength: 4096 }, mesh: { scheduler: loose } })
  const rows = []
  const rtts = [...new Set([...REAL_SPLITS.small.map((p) => p.rtt), ...REAL_SPLITS.fourB.map((p) => p.rtt)])]
  const prompt = 'word '.repeat(752)
  for (const rtt of rtts) {
    log(`devices: real splits again at ${rtt} ms`)
    const row = await withCluster({ root: path.join(root, `real-${rtt}`), port, workers: 1, devices: ['A', 'B', 'C'].map(one), links: { extra: 0, mbps: 100_000, rtts: { 'A|B': rtt, 'A|C': rtt, 'B|C': rtt } }, log }, async (cluster) => {
      const out = { rtt }
      const timed = async (model, focus, key) => {
        await cluster.release()
        await cluster.focus('A', focus)
        const plan = await cluster.plan('A', { model: model.id, mode: 'pipeline' })
        if (!plan.ok) return { error: plan.reason }
        await cluster.chat('A', { model: model.id, mode: 'pipeline', body: body(8, prompt) })
        const tps = []
        const firsts = []
        for (let i = 0; i < runs; i++) {
          const r = await cluster.chat('A', { model: model.id, mode: 'pipeline', body: body(128, prompt) })
          tps.push(rate(r.times))
          firsts.push(r.times[0])
        }
        return { tokensPerSecond: round(median(tps), 2), firstTokenMs: round(median(firsts), 0), layers: plan.stages.map((st) => st.layers) }
      }
      const p = REAL_SPLITS.small.find((x) => x.rtt === rtt)
      if (p) {
        out.two = { measured: p.two, measuredFirstMs: p.first[0], ...(await timed(small, { names: ['B'], self: true, caps: capacities(small.plan, 2, 4096) })) }
        out.three = { measured: p.three, measuredFirstMs: p.first[1], ...(await timed(small, { names: ['B', 'C'], self: true, caps: capacities(small.plan, 3, 4096) })) }
      }
      const q = REAL_SPLITS.fourB.find((x) => x.rtt === rtt)
      if (q) out.fourB = { measured: q.three, measuredFirstMs: q.first, ...(await timed(four, { names: ['B', 'C'], self: true, caps: REAL_SPLITS.fourBCaps })) }
      await cluster.focus('A', null)
      for (const k of ['two', 'three', 'fourB']) {
        if (out[k]?.tokensPerSecond) out[k].error = round((out[k].tokensPerSecond - out[k].measured) / out[k].measured, 4)
        if (out[k]?.firstTokenMs) out[k].firstError = round((out[k].firstTokenMs - out[k].measuredFirstMs) / out[k].measuredFirstMs, 4)
      }
      return out
    })
    rows.push(row)
    log(`  ${rtt} ms: ${['two', 'three', 'fourB'].filter((k) => row[k]).map((k) => `${k} ${row[k].tokensPerSecond} (real ${row[k].measured})`).join(', ')}`)
  }
  return { files: REAL_SPLITS.files, rows }
}

// -- capacity --------------------------------------------------------------

const BIG = ['llama-70b-q4', 'deepseek-70b-q2', 'hermes-405b']

// Which model each mesh can run: every model's plan from the device that
// asks, whether any single device holds it, and the 70B answers run.
export async function capacity ({ log, port, root, sizes = [10, 25, 50, 100], workers, tokens = 32, layouts = { 10: 'home' }, fast = 200 }) {
  const models = loadModels()
  const rows = []
  const meshes = [
    ...sizes.map((size) => ({ id: `ordinary-${size}`, mix: 'ordinary', size, layout: layouts[size] || 'city' })),
    // The first again with a faster Wi-Fi: how much of a split's time a
    // token's activations on the link take.
    ...(fast ? [{ id: `ordinary-${sizes[0]}-${fast}mbps`, mix: 'ordinary', size: sizes[0], layout: layouts[sizes[0]] || 'city', mbps: fast }] : []),
    { id: `mixed-${Math.max(...sizes)}`, mix: 'mixed', size: Math.max(...sizes), layout: 'city' }
  ]
  for (const m of meshes) {
    const devices = mesh(m.size, m.mix === 'ordinary' ? ORDINARY : MIX, { layout: m.layout, homeSize: 5, seed: m.size, planOnly: true })
    log(`capacity: ${m.id}, ${m.layout}`)
    const result = await withCluster({ root: path.join(root, m.id), port, workers: workers(m.size), devices, links: m.mbps ? { mbps: m.mbps } : {}, log }, async (cluster) => {
      const asker = devices[0].name
      const status = await cluster.status()
      const sees = await cluster.sees(asker)
      const lends = status.map((s) => s.lending)
      const plans = {}
      for (const model of Object.values(models)) {
        const plan = plainPlan(await cluster.plan(asker, { model: model.id }), cluster.names)
        plans[model.key] = { ...plan, needGiB: round(model.need / GiB, 2), oneDevice: Math.max(...lends) >= model.need, only: model.only || null }
      }
      const runs = {}
      for (const key of BIG) {
        if (!plans[key].ok) continue
        log(`  ${key}: ${plans[key].mode} over ${plans[key].devices.length} devices, estimate ${plans[key].estimate} tokens/s`)
        await cluster.release()
        runs[key] = await measure(cluster, asker, { model: models[key].id }, { runs: 2, tokens })
        runs[key].modeled = modeled(runs[key].route, models[key], devices, calibration(), cluster)
        log(`    ran at ${runs[key].tokensPerSecond} tokens/s (modeled ${runs[key].modeled}), first token ${runs[key].firstTokenMs} ms`)
      }
      // The largest model this mesh runs that no single device here holds.
      const largest = Object.values(models).filter((model) => plans[model.key].ok && !plans[model.key].oneDevice).sort((a, b) => b.need - a.need)[0]
      return { asker, seen: sees.length, lendGiB: round(lends.reduce((a, b) => a + b, 0) / GiB, 1), mostGiB: round(Math.max(...lends) / GiB, 2), plans, runs, largest: largest ? { key: largest.key, label: largest.label, needGiB: round(largest.need / GiB, 1), plan: plans[largest.key] } : null }
    })
    rows.push({ ...m, types: countTypes(devices), ...result })
  }
  return { note: 'Plans are what peer-llm\'s scheduler picks on the device that asks (an iPhone 13 mini), with every other device\'s advert; runs are answers through the emulated devices. Models marked plan only are mixtures of experts, planned but not run.', tokens, meshes: rows }
}

// -- distance --------------------------------------------------------------

const DISTANCE_SET = ['iphone-13-mini', 'iphone-16', 'android-mid', 'mac-mini-m1', 'mac-mini-m1', 'laptop-rtx-4060', 'laptop-rtx-4060', 'laptop-rtx-4060', 'desktop-rtx-4070', 'desktop-rtx-4070', 'desktop-rtx-4070', 'laptop-cpu', 'laptop-cpu', 'raspberry-pi-5', 'raspberry-pi-5', 'android-high']

export async function distance ({ log, port, root, tokens = 32, layouts = ['home', 'city', 'far', 'world'], keys = ['deepseek-70b-q2', 'llama-70b-q4'] }) {
  const models = loadModels()
  const rows = []
  for (const big of [false, true]) {
    for (const layout of layouts) {
      const types = big ? [...DISTANCE_SET, 'mac-studio-m4-max'] : DISTANCE_SET
      const devices = placeDevices(types, { layout, homeSize: 4, seed: 7, first: ['iphone-13-mini'] })
      const id = `${layout}${big ? '-studio' : ''}`
      log(`distance: ${id}`)
      const result = await withCluster({ root: path.join(root, id), port, workers: 3, devices, log }, async (cluster) => {
        const asker = devices[0].name
        const out = {}
        for (const key of keys) {
          const model = models[key]
          const modes = {}
          for (const mode of ['auto', 'delegate', 'pipeline']) {
            await cluster.release()
            const r = await measure(cluster, asker, { model: model.id, mode }, { runs: 1, tokens })
            r.modeled = modeled(r.route, model, devices, calibration(), cluster)
            modes[mode] = r
            log(`  ${key} ${mode}: ${r.plan.ok ? `${r.plan.mode} over ${r.plan.devices.length}, ran ${r.tokensPerSecond} tokens/s` : `no plan (${r.plan.reason})`}`)
          }
          out[key] = modes
        }
        return { asker, rtts: cluster.rtts(), models: out }
      })
      rows.push({ id, layout, studio: big, places: devices.map((d) => ({ name: d.name, ...d.place })), ...result })
    }
  }
  return { note: 'The same devices (and once more with a Mac Studio that holds the models), asked from the iPhone 13 mini: on one Wi-Fi (home), in homes of four across a city, across a continent (far) and across the world. auto is what the scheduler picks; delegate and pipeline force one or the other.', tokens, links: CLASSES, rows }
}

// -- load ------------------------------------------------------------------

// Prompts by the level their label says, from bench/routing.js.
function promptsByLevel () {
  const out = { 1: [], 2: [], 3: [], 4: [] }
  for (const [, label, request] of PROMPTS) out[label].push(request.messages)
  return out
}

// A seeded generator.
function rng (seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

export const LOAD_MIX = Object.freeze({ 1: 0.4, 2: 0.3, 3: 0.2, 4: 0.1 })
// As many requests of each level, a quarter of them for a 70B-class model.
export const HEAVY_MIX = Object.freeze({ 1: 0.25, 2: 0.25, 3: 0.25, 4: 0.25 })

export async function load ({ log, port, root, sizes = [10, 25, 50, 100], workers, seconds = 120, tokens = 48, mix = LOAD_MIX, heavy = [Math.max(...sizes)] }) {
  const prompts = promptsByLevel()
  const rows = []
  const runs = [...sizes.map((size) => ({ size, mix, id: 'mixed' })), ...heavy.map((size) => ({ size, mix: HEAVY_MIX, id: 'heavy' }))]
  for (const { size, mix, id } of runs) {
    const devices = mesh(size, MIX, { layout: 'city', homeSize: 5, seed: 100 + size })
    // A third of the devices ask, phones first, each a request after the
    // other for the whole window.
    const askers = [...devices.filter((d) => typeOf(d.type).phone), ...devices.filter((d) => !typeOf(d.type).phone)].slice(0, Math.max(2, Math.ceil(size / 3))).map((d) => d.name)
    log(`load: ${size} devices, ${askers.length} asking, ${id} requests`)
    const result = await withCluster({ root: path.join(root, `load-${id}-${size}`), port, workers: workers(size), devices, log }, async (cluster) => {
      const random = rng(size)
      const pick = () => {
        let x = random()
        for (const level of [1, 2, 3, 4]) {
          x -= mix[level]
          if (x <= 0 || level === 4) {
            const list = prompts[level]
            return { level, messages: list[Math.floor(random() * list.length)] }
          }
        }
      }
      const done = []
      const end = performance.now() + seconds * 1000
      const t0 = performance.now()
      await Promise.all(askers.map(async (asker) => {
        while (performance.now() < end) {
          const p = pick()
          const started = performance.now() - t0
          const r = await cluster.chat(asker, { model: 'auto', body: { messages: p.messages, max_tokens: tokens } })
          // Turned away busy: the asker tries again after a pause, as an
          // app would, instead of at once.
          if (r.error?.code === 'ERR_BUSY') await sleep(2000)
          done.push({ asker, level: p.level, started, ended: performance.now() - t0, tokens: r.times.length, tps: rate(r.times), first: r.times[0] ?? null, model: r.final?.route?.choice?.model?.name || r.route?.choice?.model?.name || null, rated: r.final?.route?.choice?.level ?? null, mode: routeOf(r, cluster.names)?.mode || null, devices: routeOf(r, cluster.names)?.devices.length || 0, error: r.error, intact: intact(r.text, tokens), times: r.times.map((t) => t + started) })
        }
      }))
      const window = seconds * 1000
      // Tokens that arrived within the window, over the window.
      const inWindow = done.reduce((a, r) => a + r.times.filter((t) => t <= window).length, 0)
      const ok = done.filter((r) => !r.error)
      const byModel = {}
      for (const r of ok) {
        const k = r.model || 'unknown'
        byModel[k] ||= { answers: 0, tps: [] }
        byModel[k].answers++
        byModel[k].tps.push(r.tps)
      }
      for (const v of Object.values(byModel)) v.tps = summary(v.tps)
      return {
        askers: askers.length,
        seconds,
        answers: done.length,
        failed: done.length - ok.length,
        errors: [...new Set(done.filter((r) => r.error).map((r) => r.error.code || r.error.message))],
        errorCounts: done.filter((r) => r.error).reduce((a, r) => ({ ...a, [r.error.code || 'other']: (a[r.error.code || 'other'] || 0) + 1 }), {}),
        intact: ok.filter((r) => r.intact).length,
        totalTokensPerSecond: round(inWindow / seconds, 1),
        perRequest: summary(ok.map((r) => r.tps)),
        firstTokenMs: summary(ok.map((r) => r.first)),
        byModel,
        byLevel: Object.fromEntries([1, 2, 3, 4].map((l) => [l, ok.filter((r) => r.level === l).length])),
        splits: ok.filter((r) => r.mode === 'pipeline').length
      }
    })
    rows.push({ size, requests: id, mix, types: countTypes(devices), ...result })
    log(`  ${size}: ${result.totalTokensPerSecond} tokens/s in all, ${result.answers} answers (${result.failed} failed), per request median ${result.perRequest?.median}`)
  }
  return { note: 'A closed loop: a third of the devices (phones first) each ask one request after the other for the whole window, model auto, prompts drawn from bench/routing.js by label (a few are long documents, which a model of an 8k context refuses: ERR_CONTEXT); an answer turned away busy is asked again 2 s later. Mixed requests 40% level 1, 30% level 2, 20% level 3, 10% level 4 (a 70B-class model); heavy requests a quarter of each. Total is the tokens that arrived in the window over the window.', tokens, rows }
}

// -- failures --------------------------------------------------------------

export async function failures ({ log, port, root, size = 50, workers, shares = [0.01, 0.05, 0.10, 0.25], picks = ['random', 'busy'], seeds = [1], tokens = 160, big = 4, small = 8, key = 'deepseek-70b-q2', seed = 3 }) {
  const models = loadModels()
  const prompts = promptsByLevel()
  const rows = []
  const runs = picks.flatMap((pick) => shares.flatMap((share) => seeds.map((run) => ({ pick, share, run }))))
  for (const { pick, share, run } of runs) {
    const devices = mesh(size, ORDINARY, { layout: 'city', homeSize: 5, seed })
    const phones = devices.filter((d) => typeOf(d.type).phone).map((d) => d.name)
    const askers = phones.slice(0, big + small)
    const victims = devices.map((d) => d.name).filter((n) => !askers.includes(n))
    const kills = Math.max(1, Math.round(share * size))
    log(`failures: ${size} devices, ${kills} lose power (${share * 100}%, ${pick})`)
    const result = await withCluster({ root: path.join(root, `failures-${pick}-${share}-${run}`), port, workers: workers(size), devices, log }, async (cluster) => {
      // Every part a device takes loads from its disk at once in the first
      // round (as on a mesh used before); a part a device has not had comes
      // over the network, which the recoveries report.
      await cluster.setSettings({ diskScale: 1, netScale: 0 })
      // Warm: each asker's first answer builds its pipeline.
      await Promise.all(askers.slice(0, big).map((a) => cluster.chat(a, { model: models[key].id, body: body(4) })))
      const random = rng(seed * 1000 + Math.round(share * 100) + run * 100_003)
      // The power goes once every answer that is streaming is 16 tokens in
      // (one turned away as busy never streams), or after 40 s.
      const started = new Set()
      const going = new Set()
      const ended = new Set()
      let fire = null
      const ready = new Promise((resolve) => { fire = resolve })
      const check = () => {
        const live = [...started].filter((id) => !ended.has(id))
        if (live.length && live.every((id) => going.has(id))) fire()
      }
      const onEvent = (msg) => {
        if (msg.event === 'first') started.add(msg.id)
        if (msg.event === 'progress' && msg.tokens >= 16) going.add(msg.id)
        check()
      }
      const t0 = performance.now()
      const answers = askers.map((a, i) => {
        const isBig = i < big
        const request = isBig ? { model: models[key].id, body: body(tokens) } : { model: 'auto', body: { messages: prompts[1 + (i % 2)][i % prompts[1 + (i % 2)].length], max_tokens: tokens } }
        return cluster.chat(a, request, isBig ? onEvent : null).then((r) => {
          ended.add(r.id)
          check()
          return { ...r, big: isBig }
        })
      })
      await sleep(3000)
      check()
      await within(ready, 40_000)
      // random: any device but those that ask; busy: the devices running
      // a part of an answer now first, then any.
      const order = victims.map((n) => ({ n, k: random() })).sort((a, b) => a.k - b.k).map((x) => x.n)
      let chosen = order.slice(0, kills)
      if (pick === 'busy') {
        const using = await Promise.all(order.map((n) => cluster.inUse(n)))
        chosen = [...order.filter((n, i) => using[i]), ...order.filter((n, i) => !using[i])].slice(0, kills)
      }
      const inUse = await Promise.all(chosen.map((n) => cluster.inUse(n)))
      const killedAt = performance.now() - t0
      const killedWall = Date.now()
      await cluster.kill(chosen)
      const results = await Promise.all(answers)
      const out = results.map((r) => {
        // Times are from each answer's own start, on this machine's clock.
        const next = r.times.find((t) => r.started + t >= killedWall)
        // The gap, in parts: until the device that asked gave up on the
        // lost one (a reroute), the new llama-server's load of its parts,
        // and the rest (planning, stages starting, the prompt read again).
        const reroute = (r.reroutes || []).find((x) => x.at >= killedWall)
        return {
          big: r.big,
          finished: !r.error && intact(r.text, tokens),
          tokens: r.times.length,
          error: r.error?.code || null,
          recovered: r.recovered.map((x) => ({ code: x.code, afterTokens: x.afterTokens })),
          gapMs: round(gap(r.times), 0),
          // From the moment the power went to this answer's next token.
          nextTokenMs: next === undefined ? null : round(r.started + next - killedWall, 0),
          noticedMs: reroute ? reroute.at - killedWall : null,
          reroutes: (r.reroutes || []).filter((x) => x.at >= killedWall).map((x) => ({ ms: x.at - killedWall, code: x.code })),
          intact: r.error ? null : intact(r.text, tokens),
          route: routeOf(r, cluster.names),
          ms: round(r.ms, 0)
        }
      })
      const bigs = out.filter((o) => o.big)
      // Turned away as busy before a word: the mesh had no room for it, not
      // a device that failed.
      const refused = bigs.filter((o) => o.error === 'ERR_BUSY' && o.tokens === 0)
      const hit = bigs.filter((o) => !refused.includes(o) && (o.recovered.length > 0 || o.error || (o.nextTokenMs ?? 0) > 2000))
      return {
        killed: chosen,
        killedInUse: inUse.filter(Boolean).length,
        inUse,
        killedAtMs: round(killedAt, 0),
        answers: out,
        big: { answers: bigs.length, refused: refused.length, started: bigs.length - refused.length, finished: bigs.filter((o) => o.finished).length, hit: hit.length, recovered: bigs.filter((o) => o.recovered.length && o.finished).length, gapMs: summary(hit.map((o) => o.gapMs)), unhitGapMs: summary(bigs.filter((o) => !hit.includes(o)).map((o) => o.gapMs)), errors: [...new Set(bigs.filter((o) => o.error).map((o) => o.error))] },
        small: { answers: out.length - bigs.length, finished: out.filter((o) => !o.big && o.finished).length },
        reloads: (await cluster.reloads()).filter((l) => l.at >= killedWall)
      }
    })
    rows.push({ pick, share, run, kills, size, ...result })
    log(`  ${kills} killed (${result.killedInUse} in use): ${result.big.finished}/${result.big.answers} 70B answers finished, ${result.big.hit} hit, gap median ${result.big.gapMs?.median} ms`)
  }
  // Every run of a row together: answers, the ones finished, the gaps.
  const groups = []
  for (const pick of picks) {
    for (const share of shares) {
      const own = rows.filter((r) => r.pick === pick && r.share === share)
      if (!own.length) continue
      const bigs = own.flatMap((r) => r.answers.filter((a) => a.big && !(a.error === 'ERR_BUSY' && a.tokens === 0)))
      const hit = bigs.filter((a) => a.recovered.length > 0 || a.error || (a.nextTokenMs ?? 0) > 2000)
      groups.push({
        pick,
        share,
        runs: own.length,
        kills: own[0].kills,
        killedInUse: own.reduce((a, r) => a + r.killedInUse, 0),
        started: bigs.length,
        refused: own.reduce((a, r) => a + (r.big.refused || 0), 0),
        finished: bigs.filter((a) => a.finished).length,
        hit: hit.length,
        hitFinished: hit.filter((a) => a.finished).length,
        gapMs: summary(hit.filter((a) => a.finished).map((a) => a.gapMs)),
        // From the loss: until the asker planned again, and to the next word.
        noticedMs: summary(hit.map((a) => a.noticedMs)),
        nextTokenMs: summary(hit.filter((a) => a.finished).map((a) => a.nextTokenMs)),
        // What the llama-servers started after the loss took to load.
        loadMs: summary(own.flatMap((r) => r.reloads.map((l) => l.loadMs))),
        small: { answers: own.reduce((a, r) => a + r.small.answers, 0), finished: own.reduce((a, r) => a + r.small.finished, 0) },
        errors: [...new Set(bigs.filter((a) => a.error).map((a) => a.error))]
      })
    }
  }
  return { note: 'Devices lose their power mid-answer: nothing more leaves them and their llama.cpp programs die, as when a device is unplugged; their connections stay open and silent, so the others notice only by the silence. The devices that ask (phones) are never among them. A finished answer has every word once, in order. Each row is several runs, each with other devices lost.', key, tokens, seeds: seeds.length, groups, rows }
}

// -- cost ------------------------------------------------------------------

export async function cost ({ log, port, root, sizes = [10, 25, 50, 100], workers, tokens = 64, splitTokens = 32 }) {
  const models = loadModels()
  const rows = []
  for (const size of sizes) {
    // Ordinary devices, so the 70B needs a split however large the mesh.
    const devices = mesh(size, ORDINARY, { layout: 'city', homeSize: 5, seed: 200 + size })
    log(`cost: ${size} devices`)
    const result = await withCluster({ root: path.join(root, `cost-${size}`), port, workers: workers(size), devices, log }, async (cluster) => {
      const asker = devices[0].name
      const out = {}
      for (const [name, request, n] of [['delegate', { model: models['qwen-0.8b'].id, mode: 'delegate' }, tokens], ['split', { model: models['deepseek-70b-q2'].id, mode: 'pipeline' }, splitTokens]]) {
        await cluster.release()
        const plan = plainPlan(await cluster.plan(asker, request), cluster.names)
        if (!plan.ok) {
          out[name] = { plan }
          continue
        }
        await cluster.chat(asker, { ...request, body: body(4) })
        await sleep(1000)
        await cluster.frames(true)
        const r = await cluster.chat(asker, { ...request, body: body(n) })
        await sleep(1000)
        const f = await cluster.frames(false)
        const route = routeOf(r, cluster.names)
        out[name] = { plan, tokens: r.times.length, devices: route?.devices.length || 1, frames: f.frames, bytes: f.bytes, byType: f.byType, framesPerToken: round(f.frames / Math.max(1, r.times.length), 2), error: r.error }
      }
      return { asker, seen: (await cluster.sees(asker)).length, ...out }
    })
    rows.push({ size, ...result })
    log(`  ${size}: delegate ${result.delegate?.frames} frames, split ${result.split?.frames} frames`)
  }
  return { note: 'Every frame any device sends during one answer, at the protomux message, pings, pongs and adverts left out (as bench/messages.js counts them): one 0.8B answer delegated to a device, and one 70B (2-bit) answer split, from the iPhone 13 mini, on meshes of ordinary devices. Tunnel frames carry a split\'s activations.', rows }
}

// -- home ------------------------------------------------------------------

// The home mesh of the measured devices, emulated on models of the three measured devices: the
// iPhone asks for DeepSeek R1 Distill Llama 70B (2-bit), whose file only
// the MacBook Air M5 has; the Mac mini M1 and the Pi lend what they were set
// to (5 GB and 6 GB: peer-llm gives each no more than llama.cpp can use
// there), on the measured Wi-Fi. The MacBook lends `lends` GiB, keeping
// room for its apps: alone, the real one reached critical memory pressure
// with this model on 27 November.
export async function home ({ log, port, root, runs = 2, tokens = 32, lends = [13, 18], askers = ['iPhone'] }) {
  const models = loadModels()
  const key = 'deepseek-70b-q2'
  const cal = calibration()
  const rtts = cal.home.rtts
  const rows = []
  for (const lend of lends) {
    const place = { home: 'h0', city: 'c0', region: 'r0' }
    const devices = [
      { name: 'MacBook Air M5', type: 'macbook-air-m5', place, held: ['qwen-0.8b', key], mesh: lend ? { share: { memoryLimit: Math.round(lend * GiB) } } : {} },
      { name: 'Mac mini M1', type: 'mac-mini-m1', place, held: ['qwen-0.8b'], mesh: { share: { memoryLimit: 5 * GiB } } },
      { name: 'Raspberry Pi 5', type: 'raspberry-pi-5', place, held: ['qwen-0.8b'], mesh: { share: { memoryLimit: 6 * GiB } } },
      { name: 'iPhone', type: 'iphone-13-mini', place, held: ['qwen-0.8b'] }
    ]
    log(`home: the MacBook lends ${lend ? lend + ' GiB' : 'all it can'}`)
    const row = await withCluster({ root: path.join(root, `home-${lend || 'all'}`), port, workers: 2, devices, links: { rtts: { 'MacBook Air M5|Mac mini M1': rtts['Mac mini M1'], 'MacBook Air M5|Raspberry Pi 5': rtts['Raspberry Pi 5'], 'MacBook Air M5|iPhone': 8.5 } }, log }, async (cluster) => {
      const status = await cluster.status()
      const lending = Object.fromEntries(status.map((st) => [st.name, round(st.lending / GiB, 2)]))
      // The MacBook's own request may use all it has; one from another
      // device gets what the MacBook lends.
      const out = []
      for (const asker of askers) {
        await cluster.release()
        const r = await measure(cluster, asker, { model: models[key].id }, { runs, tokens })
        r.modeled = modeled(r.route, models[key], devices, cal, cluster)
        out.push({ lend, asker, lending, ...r })
        log(`  ${asker} asks: ${r.plan.ok ? `${r.plan.mode} over ${r.plan.devices.length}: ${r.tokensPerSecond} tokens/s` : r.plan.reason}`)
      }
      return { out }
    })
    for (const r of row.out) rows.push({ ...r, setup: row.setup })
  }
  return { note: 'The home mesh of the measured devices, emulated on models of the three measured devices (their measured speeds on Qwen3.5 0.8B and the M5\'s on 4B, the fitted split numbers) and the measured round trips; the iPhone asks, and the 70B 2-bit file is on the MacBook only. The Mac mini and the Pi lend what they were set to (--memory 5 and 6); peer-llm caps each at what llama.cpp can use there (an 8 GB Mac\'s GPU share less its margin, the Pi\'s free RAM less its margin). The MacBook lends 13 GiB, the memory it had free when quiet with PeerSky open on 27 November (13.78 GiB), so the split takes nothing its apps hold; or 18 GiB.', key, rows }
}

// -- giant -----------------------------------------------------------------

// The extra devices of a mesh with a few large ones.
const LARGE = {
  big: ['mac-studio-m4-max', 'mac-studio-m4-max', 'macbook-pro-m4-pro', 'macbook-pro-m4-pro', 'desktop-rtx-4090', 'desktop-rtx-4090'],
  studios: ['mac-studio-m4-max', 'mac-studio-m4-max', 'mac-studio-m4-max', 'mac-studio-m4-max', 'mac-studio-m4-max', 'mac-studio-m4-max']
}
const GIANT = ['kimi-k2-1bit', 'kimi-k2-4bit', 'kimi-k3-1bit', 'kimi-k3-4bit']

// Models of 1 trillion parameters and more (Kimi K2 and K3, real headers):
// on ordinary meshes of 100 and 200, and on 50 ordinary devices with a few
// large ones, on one city, and for one mix also on one Wi-Fi and across the
// world. Every plan is the real scheduler's, experts placed in GPU memory,
// RAM and disk by the SDK's rules; each is run where it plans, and the 70B
// models too on the large meshes.
export async function giant ({ log, port, root, workers, tokens = 16, meshes = null, keys = GIANT }) {
  const models = loadModels()
  const list = meshes || [
    // The SDK's own timeouts, once: a first answer whose model loads and
    // reads its prompt off a disk for longer than the asker's two minutes.
    { id: 'ordinary-50-default-timeouts', size: 50, layout: 'city', extra: [], keys: ['kimi-k2-1bit'], defaults: true },
    { id: 'ordinary-100', size: 100, layout: 'city', extra: [] },
    { id: 'ordinary-200', size: 200, layout: 'city', extra: [] },
    { id: 'ordinary-50+big-home', size: 50, layout: 'home', extra: LARGE.big },
    { id: 'ordinary-50+big-city', size: 50, layout: 'city', extra: LARGE.big },
    { id: 'ordinary-50+big-world', size: 50, layout: 'world', extra: LARGE.big },
    { id: 'ordinary-50+studios-city', size: 50, layout: 'city', extra: LARGE.studios }
  ]
  const rows = []
  for (const m of list) {
    const types = [...drawMix(m.size, ORDINARY), ...m.extra]
    if (!types.includes('iphone-13-mini')) types[0] = 'iphone-13-mini'
    // A model this large may take minutes to load and read a prompt off a
    // disk: every device waits up to ten minutes for a first token (the
    // router's idleTimeout, an SDK option, two minutes by default), except
    // in the mesh that keeps the defaults.
    const devices = placeDevices(types, { layout: m.layout, homeSize: 5, seed: m.size + m.extra.length, first: ['iphone-13-mini'], giant: true }).map((d) => (m.defaults ? d : { ...d, mesh: { limits: { idleTimeout: 600_000 } } }))
    log(`giant: ${m.id}`)
    const result = await withCluster({ root: path.join(root, m.id), port, workers: workers(devices.length), devices, log, linkTimeout: 900_000 }, async (cluster) => {
      const asker = devices[0].name
      const status = await cluster.status()
      const lends = status.map((st) => st.lending)
      const out = { asker, seen: (await cluster.sees(asker)).length, lendGiB: round(lends.reduce((a, b) => a + b, 0) / GiB, 1), runs: {} }
      for (const key of m.keys || [...keys, 'deepseek-70b-q2', 'llama-70b-q4']) {
        await cluster.release()
        // Kimi K3 at 4 bits reads tens of GB a token, much of it off a disk:
        // its answers get the longest time a request may have (30 min, the
        // SDK's maxTimeout) and 8 tokens.
        const slow = key === 'kimi-k3-4bit'
        const r = await measure(cluster, asker, { model: models[key].id, ...(slow ? { timeout: 1_800_000 } : {}) }, { runs: 1, tokens: slow ? Math.min(8, tokens) : tokens })
        r.needGiB = round(models[key].need / GiB, 1)
        out.runs[key] = r
        log(`  ${key}: ${r.plan.ok ? `${r.plan.mode} over ${r.plan.devices.length}${r.plan.fromDisk ? ', experts from disk' : ''}, ran ${r.tokensPerSecond} tokens/s, first token ${r.firstTokenMs} ms, first answer ${JSON.stringify(r.warmup?.tries)}${r.runs?.[0]?.error ? `, error ${r.runs[0].error.code}: ${r.runs[0].error.message}` : ''}` : `no plan (${r.plan.reason})`}`)
      }
      return out
    })
    rows.push({ ...m, idleTimeoutMs: m.defaults ? 120_000 : 600_000, devices: devices.length, types: countTypes(devices), ...result })
  }
  return { note: 'Kimi K2 (1.03 trillion parameters) and Kimi K3 (2.78 trillion), mixtures of experts, planned from their real GGUF headers (all files, read with range requests). The iPhone 13 mini asks; the large models\' files are on the computers that keep large files (bench/sim/meshes.js heldBy). Plans read experts from disk only when no plan in memory exists, as the SDK does; a token then reads that part from the head\'s SSD at the SDK\'s own first guess of its speed. Runs are emulated through the devices, 16 tokens after a short prompt, after a first answer that builds the pipeline (asked again 20 s apart while the model still loads). Every device waits up to 10 minutes for a first token (the router\'s idleTimeout, an SDK option); one mesh keeps the default 2 minutes.', tokens, rows, models: Object.fromEntries([...keys, 'deepseek-70b-q2', 'llama-70b-q4'].map((k) => [k, { label: models[k].label, repo: models[k].repo, quant: models[k].quant || models[k].plan.quant, fileGB: round(models[k].fileBytes / 1e9, 1), needGiB: round(models[k].need / GiB, 1), parameters: models[k].plan.parameters, activeGB: round(models[k].plan.activeBytes / 1e9, 1), experts: models[k].plan.experts, how: models[k].how }])) }
}

export const SCENARIOS = { devices, home, capacity, distance, giant, load, failures, cost }
export { drawMix, os }
