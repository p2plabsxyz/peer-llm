// Devices at different distances, a model no single device holds, and an
// answer whose device is killed part way, with real llama.cpp.
//
// As in bench/llama.js, the devices are meshes in this one process on a
// local DHT testnet, each with its own LlamaEngine and cache folder, and
// they all share this machine's GPU: a split here shows what splitting and
// distance cost, never a speedup from pooling memory. A distance is a delay
// on every frame two devices send each other, pings and adverts included,
// so the mesh measures the round trip and the scheduler plans with it; and
// for llama.cpp's own TCP, a proxy in front of each stage that holds every
// chunk half the round trip each way. Guessing ahead is off everywhere.
//
//   PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> PEER_LLM_TEST_MODEL=<small gguf> \
//   PEER_LLM_SPLIT_MODEL=<gguf> PEER_LLM_LARGE_MODEL=<gguf> \
//     node bench/real.js [--only distances,split,large,recovery] [--runs 3]
//       [--tokens 128] [--rtts 0,10,15,20,80,150] [--split-rtts 0,10]
//       [--trials 10] [--off-trials 5] [--recovery-rtt 10] [--count 100]
//       [--break-at 40] [--large-devices 4] [--large-memory 6]
//       [--port 29600] [--out <dir>]
//
// distances (real-distances.json, PEER_LLM_TEST_MODEL): at each round trip,
//   the model delegated to another device (C, which has none, asks A),
//   split over two and over three devices through peer-llm tunnels and
//   over llama.cpp's own TCP, and what the scheduler plans with its shipped
//   latency bounds when the model fits on one other device and when it
//   fits on no single device. The measured runs lift the bounds (LOOSE in
//   bench/llama.js), so the far ones run at all; `defaults` says what the
//   shipped bounds plan instead. One mixed point has A and B near and C
//   far. `local` is A alone with no mesh: the time a token takes without
//   any network.
// split (real-split.json, PEER_LLM_SPLIT_MODEL): each of three devices
//   capped so that the model fits on none of them and on all three
//   together, with the shipped bounds: what it plans, and tokens/s at each
//   of --split-rtts, against the model alone on A with room for it.
// large (real-large.json, PEER_LLM_LARGE_MODEL): --large-devices devices
//   that each lend --large-memory GB, as 8 GB devices lending three
//   quarters, so it fits on none of them alone; the same measurements. It
//   starts only while memory pressure is normal and no other large
//   llama-server runs on this machine.
// recovery (real-recovery.json, PEER_LLM_TEST_MODEL): at --recovery-rtt, an
//   answer counting from 1 to --count, broken once it has said
//   "<--break-at>,", --trials times each with recovery on and --off-trials
//   times with it off, in six ways: the executor of a delegated answer has
//   its llama-server killed, or the whole device killed (llama-server
//   killed and its mesh closed), with the model already loaded on the
//   other device that has it or loaded nowhere; and a stage of a split has
//   its rpc-server killed, or its whole device killed.
//
// A watchdog reads memory pressure every second; at critical (macOS level
// 4) it kills every llama.cpp process the run started and the run ends.
// Each section writes a .json and a short .md. Numbers are medians of --runs
// runs after a warmup; every request has thinking off and temperature 0.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { DEFAULT_CONSTRAINTS } from '../lib/scheduler.js'
import { Bench, CONTEXT, OK_BODY, summary, capacities } from './llama.js'
import { delayLinks, settleRtts, delayProxy } from './net.js'
import { median, writeResult, outputs, args, list, isMain, waitFor } from './common.js'

export const SECTIONS = ['distances', 'split', 'large', 'recovery']
export const RTTS = [0, 10, 15, 20, 80, 150]
const SPLIT_RTTS = [0, 10]
// The bounds the scheduler ships with.
const SHIPPED = Object.freeze({ maxLatencyMs: DEFAULT_CONSTRAINTS.maxLatencyMs, maxStageLatencyMs: DEFAULT_CONSTRAINTS.maxStageLatencyMs })
// A ping a second, so a new round trip shows within seconds.
const PEERS = Object.freeze({ pingInterval: 1000 })
// The mixed point: A and B on one network, C far from both.
const MIXED = Object.freeze({ near: 10, far: 80 })
const GB = 1e9
const GiB = 2 ** 30

const round = (v, digits = 1) => (typeof v === 'number' && Number.isFinite(v) ? +v.toFixed(digits) : null)

// Memory pressure.

function sysctl (name) {
  return new Promise((resolve) => {
    execFile('/usr/sbin/sysctl', ['-n', name], { timeout: 2000 }, (err, out) => resolve(err ? null : String(out).trim()))
  })
}

// macOS's level: 1 normal, 2 warning, 4 critical; null elsewhere.
export async function pressureLevel () {
  if (process.platform !== 'darwin') return null
  const n = Number(await sysctl('kern.memorystatus_vm_pressure_level'))
  return Number.isInteger(n) ? n : null
}

// llama-server and rpc-server processes on this machine that this run did
// not start, with their resident memory: { pid, rss, name }.
export function otherLlamas (own = new Set()) {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-axo', 'pid=,rss=,comm='], { timeout: 5000, maxBuffer: 4 << 20 }, (err, out) => {
      if (err) return resolve([])
      const found = []
      for (const line of String(out).split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
        if (!m) continue
        const name = path.basename(m[3].trim())
        if (!/^(llama-server|ggml-rpc-server|rpc-server)$/.test(name) || own.has(+m[1])) continue
        found.push({ pid: +m[1], rss: +m[2] * 1024, name })
      }
      resolve(found)
    })
  })
}

// Every llama.cpp process the benches' engines started.
function pidsOf (benches) {
  const pids = new Set()
  for (const bench of benches) {
    for (const d of bench?.devices || []) for (const pid of d.engine?.children?.keys?.() || []) pids.add(pid)
  }
  return pids
}

// Reads memory pressure every second. At `stopAt` it kills every llama.cpp
// process of `benches` at once and sets `tripped`; the run ends there.
export class Watchdog {
  constructor ({ benches = [], log = () => {}, every = 1000, stopAt = 4 } = {}) {
    this.benches = benches
    this.log = log
    this.every = every
    this.stopAt = stopAt
    this.timer = null
    this.max = null
    this.tripped = null
    this.reading = false
  }

  start () {
    if (this.timer || process.platform !== 'darwin') return this
    this.timer = setInterval(() => this.check(), this.every)
    this.timer.unref?.()
    return this
  }

  async check () {
    if (this.reading || this.tripped) return
    this.reading = true
    try {
      const level = await pressureLevel()
      if (level === null) return
      if (this.max === null || level > this.max) this.max = level
      if (level >= this.stopAt) {
        this.tripped = { level, at: new Date().toISOString() }
        let killed = 0
        for (const pid of pidsOf(this.benches)) {
          try { process.kill(pid, 'SIGKILL'); killed++ } catch {}
        }
        this.log(`  memory pressure ${level}: killed ${killed} llama.cpp process(es), stopping`)
      }
    } finally {
      this.reading = false
    }
  }

  // The highest level since the last reset, and reset it.
  take () {
    const max = this.max
    this.max = null
    return max
  }

  stop () {
    clearInterval(this.timer)
    this.timer = null
  }
}

// Plans and runs.

// A plan, short: the mode and the devices, or why there is none.
export function describePlan (bench, plan) {
  const name = (id) => bench.device(id)?.name || String(id).slice(0, 8)
  if (!plan?.ok) {
    const why = [...new Set((plan?.reasons || []).map((r) => `${r.id ? name(r.id) : 'all'}: ${r.reason}`))]
    return { ok: false, reason: plan?.reason || null, cause: plan?.cause || null, why }
  }
  return {
    ok: true,
    mode: plan.mode,
    devices: plan.stages.map((s) => name(s.id)),
    layers: plan.mode === 'pipeline' ? plan.stages.map((s) => s.layers) : null,
    estimate: round(plan.estimate?.tokensPerSecond, 1)
  }
}

function planLine (p) {
  if (!p) return 'n/a'
  if (!p.ok) return `none (${p.cause || p.reason})`
  return p.mode === 'pipeline' ? `split over ${p.devices.join('+')}` : `delegate to ${p.devices[0]}`
}

// What the shipped bounds plan for `mesh`, as a new request: a pipeline
// already up is left out, as the request would find none.
export function shippedPlan (bench, mesh, mode = 'auto') {
  const own = Object.prototype.hasOwnProperty.call(mesh, '_livePlan')
  const live = mesh._livePlan
  mesh._livePlan = () => null
  try {
    return describePlan(bench, mesh.plan({ model: bench.model.id, mode, constraints: SHIPPED }))
  } finally {
    if (own) mesh._livePlan = live
    else delete mesh._livePlan
  }
}

function short (s) {
  return {
    tokensPerSecond: round(s.client, 2),
    generation: round(s.generation, 2),
    prompt: round(s.prompt, 0),
    firstTokenMs: round(s.firstTokenMs, 0),
    promptTokens: s.promptTokens,
    completionTokens: s.completionTokens,
    runs: s.runs
  }
}

function routeCheck (runs, ok, what) {
  if (!runs.every((r) => ok(r.route))) throw new Error(`The runs did not take the route of ${what}`)
}

// The same split as `route` straight over llama.cpp's own TCP, a proxy in
// front of each stage holding each chunk rtt / 2 each way.
async function overTcp (bench, route, budget, rtt, tokens) {
  const { a } = bench
  const head = route.stages.findIndex((s) => s.id === a.mesh.id)
  const order = route.stages.filter((s) => s.id !== a.mesh.id).map((s) => bench.device(s.id))
  const split = route.stages.map((s) => s.layers)
  const stages = []
  const proxies = []
  const layout = { key: `tcp-${route.stages.length}-${rtt}`, rpc: [], split, head }
  try {
    for (const d of order) {
      const stage = await d.engine.startStage({ budget })
      stages.push(stage)
      proxies.push(await delayProxy(stage.port, rtt / 2))
    }
    layout.rpc = proxies.map((p) => `127.0.0.1:${p.port}`)
    return { ...short(summary(await bench.repeat(() => bench.engineRun(layout, tokens)))), split }
  } finally {
    await a.engine.release(bench.model.id, layout.key).catch(() => {})
    for (const p of proxies) await p.close()
    for (const s of stages) await s.stop()
  }
}

const meshesOf = (bench) => bench.devices.map((d) => d.mesh)

// Per token, what each device past the first adds to a split over k of
// them: (ms per token of the split - ms per token alone) / (k - 1).
function hop (split, alone, k) {
  if (!(split > 0) || !(alone > 0) || k < 2) return null
  return round((1000 / split - 1000 / alone) / (k - 1), 1)
}

async function distances (bench, { rtts, tokens, log }) {
  const { a, c } = bench
  const out = { points: [], mixed: null }
  log('  A alone, no mesh')
  await bench.setSplit(1)
  out.local = short(summary(await bench.repeat(() => bench.engineRun(null, tokens))))
  await bench.reset()
  log(`  alone: ${out.local.tokensPerSecond} tokens/s`)

  for (const rtt of rtts) {
    const link = delayLinks(meshesOf(bench), rtt / 2)
    const point = { rtt, seen: null, defaults: {} }
    try {
      point.seen = await settleRtts(meshesOf(bench))
      // Delegated: C, which has no model, asks A, which has it and room.
      await bench.setSplit(1)
      point.defaults.oneHolds = shippedPlan(bench, c.mesh)
      await bench.planned(c.mesh, 'delegate', 1)
      const delegated = await bench.repeat(() => bench.meshRun(c.mesh, 'delegate', tokens))
      routeCheck(delegated, (r) => r?.mode === 'delegate' && r.executor === a.mesh.id, 'a request delegated to A')
      point.delegate = short(summary(delegated))
      await bench.reset()
      log(`  RTT ${rtt} ms (A to B ${point.seen.A?.B} ms as measured): delegated ${point.delegate.tokensPerSecond} tokens/s, first token ${point.delegate.firstTokenMs} ms; shipped bounds plan ${planLine(point.defaults.oneHolds)}`)
      for (const count of [2, 3]) {
        const caps = await bench.setSplit(count)
        if (count === 3) point.defaults.noneHolds = shippedPlan(bench, a.mesh)
        if (count === 2) point.defaults.twoHold = shippedPlan(bench, a.mesh)
        await bench.planned(a.mesh, 'pipeline', count)
        const runs = await bench.repeat(() => bench.meshRun(a.mesh, 'pipeline', tokens))
        routeCheck(runs, (r) => r?.mode === 'pipeline' && r.stages?.length === count, `a split over ${count}`)
        const route = runs[0].route
        point[`mesh${count}`] = { ...short(summary(runs)), devices: route.stages.map((s) => s.name), split: route.stages.map((s) => s.layers) }
        await bench.reset()
        point[`tcp${count}`] = await overTcp(bench, route, caps.stage, rtt, tokens)
        await bench.reset()
        const m = point[`mesh${count}`]
        const t = point[`tcp${count}`]
        log(`  RTT ${rtt} ms, split over ${count} (${m.split.join('+')}): ${m.tokensPerSecond} tokens/s through the tunnels, ${t.tokensPerSecond} over llama.cpp TCP; first token ${m.firstTokenMs} and ${t.firstTokenMs} ms`)
      }
      log(`  RTT ${rtt} ms: shipped bounds plan ${planLine(point.defaults.twoHold)} when two devices hold it, ${planLine(point.defaults.noneHolds)} when only three do`)
    } finally {
      link.undo()
    }
    const alone = out.local.tokensPerSecond
    point.hopMs = {
      mesh2: hop(point.mesh2?.tokensPerSecond, alone, 2),
      mesh3: hop(point.mesh3?.tokensPerSecond, alone, 3),
      tcp2: hop(point.tcp2?.tokensPerSecond, alone, 2),
      tcp3: hop(point.tcp3?.tokensPerSecond, alone, 3)
    }
    out.points.push(point)
  }

  // A and B near each other, C far from both: plans only.
  const far = new Set([c.mesh.id])
  const link = delayLinks(meshesOf(bench), (from, to) => (far.has(from) || far.has(to) ? MIXED.far : MIXED.near) / 2)
  try {
    const seen = await settleRtts(meshesOf(bench))
    const defaults = {}
    await bench.setSplit(1)
    defaults.oneHolds = shippedPlan(bench, c.mesh)
    await bench.setSplit(2)
    defaults.twoHold = shippedPlan(bench, a.mesh)
    await bench.setSplit(3)
    defaults.noneHolds = shippedPlan(bench, a.mesh)
    await bench.reset()
    out.mixed = { near: MIXED.near, far: MIXED.far, far_device: 'C', seen, defaults }
    log(`  A and B ${MIXED.near} ms apart, C ${MIXED.far} ms from both: ${planLine(defaults.oneHolds)} for C; ${planLine(defaults.twoHold)} when two hold it; ${planLine(defaults.noneHolds)} when only three do`)
  } finally {
    link.undo()
  }
  return out
}

// The model on A alone with room for it, and capped devices that only
// together hold it: what the shipped scheduler plans and how fast it runs.
// caps(bench) sets the caps and says what they are. alone: 'first', or
// 'last' to run A alone only after the split and only if memory pressure
// stayed normal through it, for a model that takes most of the machine.
// `out` holds what is measured so far, kept when a run stops part way.
async function capped (bench, { rtts, tokens, log, caps, watchdog, alone = 'first' }, out = {}) {
  const { a } = bench
  Object.assign(out, { alone: null, aloneSkipped: null, caps: null, plans: {}, points: [] })
  const runAlone = async () => {
    log('  A alone, with room for it')
    a.box.usable = Infinity
    await bench.refresh(a)
    out.alone = short(summary(await bench.repeat(() => bench.engineRun(null, tokens))))
    await bench.reset()
    log(`  alone: ${out.alone.tokensPerSecond} tokens/s, prompt ${out.alone.prompt} tokens/s, first token ${out.alone.firstTokenMs} ms`)
    for (const p of out.points) p.hopMs = hop(p.tokensPerSecond, out.alone.tokensPerSecond, p.devices.length)
    if (watchdog?.tripped) throw new Error('memory pressure reached critical')
  }
  if (alone === 'first') await runAlone()

  out.caps = await caps(bench)
  // No device alone, and a split over all of them, as the shipped bounds
  // plan it: each device asked to run it alone, then model 'auto'.
  for (const d of bench.devices) out.plans[`${d.name}Alone`] = describePlan(bench, d.mesh.plan({ model: bench.model.id, mode: 'delegate', constraints: SHIPPED }))
  out.plans.auto = shippedPlan(bench, a.mesh)
  log(`  capped: ${bench.devices.map((d) => `${d.name} ${planLine(out.plans[d.name + 'Alone'])}`).join(', ')}; model auto: ${planLine(out.plans.auto)}`)
  if (!out.plans.auto.ok || out.plans.auto.mode !== 'pipeline') throw new Error(`The shipped scheduler planned ${planLine(out.plans.auto)}, not a split`)

  for (const rtt of rtts) {
    const link = delayLinks(meshesOf(bench), rtt / 2)
    try {
      const seen = await settleRtts(meshesOf(bench))
      const plan = shippedPlan(bench, a.mesh)
      await bench.planned(a.mesh, 'pipeline', out.plans.auto.devices.length)
      const runs = await bench.repeat(() => bench.meshRun(a.mesh, 'auto', tokens))
      routeCheck(runs, (r) => r?.mode === 'pipeline' && r.stages?.length === out.plans.auto.devices.length, 'the split planned')
      const route = runs[0].route
      const point = { rtt, seen, plan, ...short(summary(runs)), devices: route.stages.map((s) => s.name), split: route.stages.map((s) => s.layers) }
      point.hopMs = hop(point.tokensPerSecond, out.alone?.tokensPerSecond, point.devices.length)
      out.points.push(point)
      log(`  RTT ${rtt} ms: split over ${point.devices.join('+')} (${point.split.join('+')} blocks), ${point.tokensPerSecond} tokens/s, prompt ${point.prompt} tokens/s, first token ${point.firstTokenMs} ms`)
    } finally {
      link.undo()
      await bench.reset()
    }
    if (watchdog?.tripped) throw new Error('memory pressure reached critical')
  }
  if (alone === 'last') {
    const level = await pressureLevel()
    const others = (await otherLlamas(pidsOf([bench]))).filter((p) => p.rss > GiB)
    if (watchdog?.max > 1 || (level !== null && level !== 1)) out.aloneSkipped = `memory pressure reached level ${Math.max(watchdog?.max ?? 0, level ?? 0)} during the split`
    else if (others.length) out.aloneSkipped = 'another llama.cpp process held over 1 GiB'
    else await runAlone()
    if (out.aloneSkipped) log(`  A alone not run: ${out.aloneSkipped}`)
  }
  return out
}

// Caps from bench/llama.js: each device just large enough for a third of
// the model, so two of them cannot hold it.
async function evenCaps (bench) {
  const c = await bench.setSplit(3)
  return { how: 'just enough for three: capacities() in bench/llama.js', head: c.head, stage: c.stage, headGiB: round(c.head / GiB, 2), stageGiB: round(c.stage / GiB, 2) }
}

// Every device lends `bytes`: A's own usable memory is capped to it too.
function lendingCaps (bytes) {
  return async (bench) => {
    const [a, ...rest] = bench.devices
    a.box.usable = bytes
    await bench.refresh(a)
    for (const d of rest) await bench.lend(d, { stage: true, memoryLimit: bytes })
    return { how: `every device lends ${round(bytes / GB, 2)} GB (${round(bytes / GiB, 2)} GiB)`, head: bytes, stage: bytes, headGiB: round(bytes / GiB, 2), stageGiB: round(bytes / GiB, 2) }
  }
}

// Recovery.

function countBody (count) {
  return {
    messages: [{ role: 'user', content: `Count from 1 to ${count}. Write the numbers separated by commas, on one line, and nothing else.` }],
    max_tokens: count * 5 + 40,
    temperature: 0,
    seed: 1,
    chat_template_kwargs: { enable_thinking: false }
  }
}

export function whole (text, count) {
  const numbers = (String(text).match(/\d+/g) || []).map(Number)
  return numbers.length === count && numbers.every((n, i) => n === i + 1)
}

// Ways to kill the device an answer runs on, given its route. Each returns
// the device it killed, and its mesh's close when it closed one (not
// awaited: what the asker sees is what is timed).
function killServer (device) {
  for (const { pid } of device.engine.running()) {
    try { if (pid) process.kill(pid, 'SIGKILL') } catch {}
  }
}

function stageDevice (bench, route) {
  const stage = route?.stages?.find((s) => s.id !== bench.a.mesh.id)
  const device = stage ? bench.device(stage.id) : null
  if (!device) throw new Error('No stage to kill')
  return device
}

export const KILLS = Object.freeze({
  'executor-server': (bench, route) => {
    const victim = bench.device(route?.executor)
    if (!victim) throw new Error('No executor to kill')
    killServer(victim)
    return { victim, closing: null }
  },
  'executor-device': (bench, route) => {
    const victim = bench.device(route?.executor)
    if (!victim) throw new Error('No executor to kill')
    killServer(victim)
    return { victim, closing: victim.mesh.close() }
  },
  'stage-server': (bench, route) => {
    const victim = stageDevice(bench, route)
    const child = victim.engine.stage?.child
    if (!child) throw new Error(`${victim.name} runs no rpc-server`)
    child.kill('SIGKILL')
    return { victim, closing: null }
  },
  'stage-device': (bench, route) => {
    const victim = stageDevice(bench, route)
    victim.engine.stage?.child?.kill('SIGKILL')
    return { victim, closing: victim.mesh.close() }
  }
})

// One count, read to the end, killed `how` once it has said "<breakAt>,".
// Every time is from the start of the request in ms; the summary ones are
// from the kill. gapMs: the last token before the kill to the first token
// from the device that took the answer on. stallMs: the longest wait
// between two tokens of the whole answer.
async function countAndKill (bench, asker, { mode, recover, how, count, breakAt }) {
  const mesh = asker.mesh
  const broke = new RegExp(`\\b${breakAt},`)
  const past = new RegExp(`\\b${breakAt + 1}\\b`)
  const out = { how, recover, victim: null, killAt: null, lastBeforeAt: null, heardMs: null, movedMs: null, nextTokenMs: null, gapMs: null, stallMs: null, pastMs: null, inFlight: 0, tokens: 0, tokensPerSecond: null, complete: false, finish: null, errorAfterMs: null, error: null, moves: [], route: null, totalMs: null, text: '' }
  let route = null
  let killed = null
  let killAt = null
  let first = null
  let prev = null
  let last = null
  let moved = false
  const t0 = performance.now()
  const since = () => round(performance.now() - killAt, 1)
  const onreroute = () => { if (killAt !== null && out.heardMs === null) out.heardMs = since() }
  mesh.on('reroute', onreroute)
  const gen = mesh.chat({ model: bench.model.id, body: countBody(count), mode, recover })
  let open = true
  try {
    for (;;) {
      let step
      try {
        step = await gen.next()
      } catch (err) {
        open = false
        if (killAt === null) throw err
        out.errorAfterMs = since()
        out.error = { code: err?.code || null, message: String(err?.message ?? err).slice(0, 200) }
        break
      }
      if (step.done) {
        open = false
        route = step.value?.route || route
        out.finish = step.value?.finish_reason ?? null
        break
      }
      const value = step.value
      if (value?.route) route = value.route
      if (value?.recovered) {
        out.moves.push({ ...value.recovered })
        moved = true
        if (out.movedMs === null) out.movedMs = since()
      }
      const content = value?.delta?.content
      if (!content) continue
      const now = performance.now()
      out.text += content
      out.tokens++
      if (first === null) first = now
      if (prev !== null) out.stallMs = Math.max(out.stallMs ?? 0, now - prev)
      prev = last = now
      if (killAt === null) {
        if (!broke.test(out.text)) continue
        out.lastBeforeAt = round(now - t0, 1)
        killAt = performance.now()
        killed = KILLS[how](bench, route)
        out.killAt = round(killAt - t0, 1)
        out.victim = killed.victim.name
        continue
      }
      if (!moved) out.inFlight++
      else if (out.nextTokenMs === null) {
        out.nextTokenMs = since()
        out.gapMs = round(now - t0 - out.lastBeforeAt, 1)
      }
      if (out.pastMs === null && past.test(out.text)) out.pastMs = since()
    }
  } finally {
    mesh.off('reroute', onreroute)
    if (open) await gen.return?.().catch(() => {})
    await killed?.closing?.catch(() => {})
  }
  if (killAt === null) throw new Error(`The answer ended before it said ${breakAt}: ${JSON.stringify(out.text.slice(0, 80))}`)
  out.totalMs = round(performance.now() - t0, 0)
  out.stallMs = round(out.stallMs, 1)
  out.tokensPerSecond = out.tokens > 1 && last > first ? round((out.tokens - 1) / ((last - first) / 1000), 1) : null
  out.complete = whole(out.text, count)
  if (route) out.route = { mode: route.mode, executor: route.executorName, stages: (route.stages || []).map((s) => s.name), recovered: (route.recovered || []).length }
  return { result: out, victim: killed.victim, killAt }
}

// The count asked again right after an error, as the mesh plans it, from
// the kill: its first token and when it had said breakAt + 1.
async function askAgain (bench, asker, { mode, killAt, count, breakAt }) {
  const since = () => round(performance.now() - killAt, 0)
  const past = new RegExp(`\\b${breakAt + 1}\\b`)
  let text = ''
  let first = null
  let pastMs = null
  let route = null
  try {
    const gen = asker.mesh.chat({ model: bench.model.id, body: countBody(count), mode })
    for (;;) {
      const { value, done } = await gen.next()
      if (done) break
      if (value?.route) route = value.route
      const content = value?.delta?.content
      if (!content) continue
      text += content
      if (first === null) first = since()
      if (pastMs === null && past.test(text)) pastMs = since()
    }
    return { ok: true, firstTokenMs: first, pastMs, devices: (route?.stages || []).map((s) => s.name), complete: whole(text, count) }
  } catch (err) {
    return { ok: false, afterMs: since(), error: { code: err?.code || null, message: String(err?.message ?? err).slice(0, 200) } }
  }
}

// An uninterrupted count: its time, tokens/s and whether it is whole.
async function countOnce (bench, asker, mode, count) {
  const t0 = performance.now()
  let text = ''
  let first = null
  let last = null
  let tokens = 0
  const gen = asker.mesh.chat({ model: bench.model.id, body: countBody(count), mode })
  for (;;) {
    const { value, done } = await gen.next()
    if (done) break
    const content = value?.delta?.content
    if (!content) continue
    const now = performance.now()
    if (first === null) first = now
    last = now
    tokens++
    text += content
  }
  return { totalMs: round(performance.now() - t0, 0), tokens, tokensPerSecond: tokens > 1 ? round((tokens - 1) / ((last - first) / 1000), 1) : null, complete: whole(text, count) }
}

async function drain (gen) {
  for (;;) if ((await gen.next()).done) break
}

function loadOn (bench, device) {
  return drain(device.engine.run(bench.model.id, { kind: 'chat', body: OK_BODY }))
}

function stats (runs) {
  const done = runs.filter((r) => !r.notMeasured)
  const on = done.filter((r) => r.recover)
  const off = done.filter((r) => !r.recover)
  const med = (rows, key, digits = 0) => round(median(rows.map((r) => r?.[key])), digits)
  const range = (rows, key) => {
    const v = rows.map((r) => r?.[key]).filter(Number.isFinite)
    return v.length ? [Math.min(...v), Math.max(...v)] : null
  }
  const again = off.map((r) => r.again).filter((n) => n?.ok)
  return {
    runs: runs.length,
    notMeasured: runs.length - done.length,
    on: {
      runs: on.length,
      carriedOn: on.filter((r) => r.moves.length > 0 && !r.error).length,
      complete: on.filter((r) => r.complete).length,
      gapMs: med(on, 'gapMs'),
      gapRange: range(on, 'gapMs'),
      stallMs: med(on, 'stallMs'),
      heardMs: med(on, 'heardMs', 1),
      nextTokenMs: med(on, 'nextTokenMs'),
      pastMs: med(on, 'pastMs'),
      tokensPerSecond: med(on, 'tokensPerSecond', 1),
      totalMs: med(on, 'totalMs'),
      inFlight: on.reduce((n, r) => n + r.inFlight, 0),
      codes: Object.fromEntries([...new Set(on.flatMap((r) => r.moves.map((m) => m.code)))].map((c) => [c, on.filter((r) => r.moves.some((m) => m.code === c)).length]))
    },
    off: {
      runs: off.length,
      errorAfterMs: med(off, 'errorAfterMs', 1),
      errors: Object.fromEntries([...new Set(off.map((r) => r.error?.code ?? 'none'))].map((c) => [c, off.filter((r) => (r.error?.code ?? 'none') === c).length])),
      again: { ok: again.length, firstTokenMs: med(again, 'firstTokenMs'), pastMs: med(again, 'pastMs'), complete: again.filter((n) => n.complete).length }
    }
  }
}

async function recovery (bench, { rtt, trials, offTrials, count, breakAt, log }) {
  const { a, b, c } = bench
  const runs = {}
  const baseline = {}
  const link = delayLinks(meshesOf(bench), rtt / 2)
  const settle = async () => {
    link.add(meshesOf(bench))
    return settleRtts(meshesOf(bench))
  }
  const describe = (r) => {
    if (r.notMeasured) return `not measured: ${r.notMeasured}`
    const text = r.complete ? 'whole' : `NOT whole: ${JSON.stringify(r.text.slice(-80))}`
    if (r.recover) {
      if (!r.moves.length) return `not carried on (${r.error?.code ?? 'no error'}), ${text}`
      return `carried on from ${r.moves[0].fromName} to ${r.moves[0].toName} (${r.moves[0].code}); gap ${r.gapMs} ms, ${r.tokensPerSecond} tokens/s over the answer, ${text}`
    }
    const n = r.again
    return `error after ${r.errorAfterMs} ms (${r.error?.code ?? 'none'}); ${n?.ok ? `asked again: first token ${n.firstTokenMs} ms after the kill, past ${breakAt} at ${n.pastMs} ms` : `asked again and failed (${n?.error?.code})`}`
  }
  // `before` sets the run up; a device killed whole comes back as a new
  // one, with `after`.
  const once = async (key, how, asker, mode, recover, before, after) => {
    let r
    let victim = null
    try {
      await before()
      const k = await countAndKill(bench, asker, { mode, recover, how, count, breakAt })
      r = k.result
      victim = k.victim
      if (!recover) r.again = await askAgain(bench, asker, { mode, killAt: k.killAt, count, breakAt })
    } catch (err) {
      r = { how, recover, notMeasured: String(err?.message ?? err).slice(0, 300) }
    }
    ;(runs[key] ||= []).push(r)
    log(`  ${key}, recovery ${recover ? 'on' : 'off'}${r.victim ? `, ${r.victim} killed` : ''}: ${describe(r)}`)
    await after(victim)
  }
  const order = (n, m) => [...Array.from({ length: n }, () => true), ...Array.from({ length: m }, () => false)]

  try {
    const seen = await settle()
    // Splits: A heads a split over two of A, B and C, each of B and C with
    // room for its part.
    const caps = capacities(bench.plan, 2)
    await bench.setSplit(2)
    await bench.lend(c, { stage: true, memoryLimit: caps.stage })
    await bench.reset()
    await bench.planned(a.mesh, 'pipeline', 2)
    await countOnce(bench, a, 'pipeline', count)
    const base = []
    for (let i = 0; i < 3; i++) base.push(await countOnce(bench, a, 'pipeline', count))
    baseline.split = { runs: base.length, totalMs: round(median(base.map((r) => r.totalMs)), 0), tokensPerSecond: round(median(base.map((r) => r.tokensPerSecond)), 1), complete: base.filter((r) => r.complete).length }
    log(`  split, unbroken: ${baseline.split.tokensPerSecond} tokens/s, ${baseline.split.totalMs} ms, ${baseline.split.complete} of ${base.length} whole`)
    for (const [key, how] of [['stageServer', 'stage-server'], ['stageDevice', 'stage-device']]) {
      for (const recover of order(trials, offTrials)) {
        await once(key, how, a, 'pipeline', recover, async () => {
          await bench.reset()
          await bench.planned(a.mesh, 'pipeline', 2)
        }, async (victim) => {
          await bench.reset()
          if (how === 'stage-device' && victim) {
            await bench.rejoin(victim)
            await bench.lend(victim, { stage: true, memoryLimit: caps.stage })
            await settle()
          }
        })
      }
    }

    // Delegated: B gets the model too, and C, which has none, asks.
    await bench.setSplit(1)
    const entry = await b.store.importFile(bench.modelFile)
    const holders = () => new Set((c.mesh.models().find((m) => m.id === bench.model.id)?.peers || []).map((p) => p.id))
    const ready = async () => {
      b.mesh.advertise()
      await waitFor(() => holders().has(a.mesh.id) && holders().has(b.mesh.id), { timeout: 30_000, what: 'C to see the model on A and B' })
      await bench.planned(c.mesh, 'delegate', 1)
    }
    try {
      await ready()
      await bench.reset()
      const both = async () => {
        await loadOn(bench, a)
        await loadOn(bench, b)
      }
      await both()
      await countOnce(bench, c, 'delegate', count)
      const base = []
      for (let i = 0; i < 3; i++) {
        await both()
        base.push(await countOnce(bench, c, 'delegate', count))
      }
      baseline.delegate = { runs: base.length, totalMs: round(median(base.map((r) => r.totalMs)), 0), tokensPerSecond: round(median(base.map((r) => r.tokensPerSecond)), 1), complete: base.filter((r) => r.complete).length }
      log(`  delegated, unbroken: ${baseline.delegate.tokensPerSecond} tokens/s, ${baseline.delegate.totalMs} ms, ${baseline.delegate.complete} of ${base.length} whole`)
      const ways = [
        ['executorServer', 'executor-server', true],
        ['executorServerCold', 'executor-server', false],
        ['executorDevice', 'executor-device', true],
        ['executorDeviceCold', 'executor-device', false]
      ]
      for (const [key, how, loaded] of ways) {
        for (const recover of order(trials, offTrials)) {
          await once(key, how, c, 'delegate', recover, async () => {
            await bench.reset()
            if (loaded) await both()
          }, async (victim) => {
            if (how === 'executor-device' && victim) {
              await bench.rejoin(victim)
              await settle()
              await ready()
            }
          })
        }
      }
    } finally {
      await b.store.remove(entry.id).catch(() => {})
      b.mesh.advertise()
    }
    return {
      rtt,
      seen,
      count,
      breakAt,
      maxTokens: countBody(count).max_tokens,
      baseline,
      summary: Object.fromEntries(Object.entries(runs).map(([key, rows]) => [key, stats(rows)])),
      trials: runs,
      note: `Each answer counts from 1 to ${count} and is killed once it has said "${breakAt},", with every frame between devices delayed ${rtt / 2} ms each way. Times from the kill but gapMs (the last token before the kill to the first token from the device that took the answer on) and stallMs (the longest wait between two tokens of the answer). tokensPerSecond: tokens after the first over the time from the first to the last, the kill included. complete: every number once, in order. With recovery off, again is the count asked again right after the error. executorServer: the executor's llama-server killed, its device stays; executorDevice: its llama-server killed and its mesh closed; Cold: the model loaded nowhere else before the kill. stageServer: the stage's rpc-server killed; stageDevice: its rpc-server killed and its mesh closed; a split always builds a new pipeline, so its new stage loads its blocks.`
    }
  } finally {
    link.undo()
  }
}

// Markdown, one short file per section.

const cell = (v) => (v === null || v === undefined ? 'n/a' : String(v))

// The median first token of a setup and the range of its runs.
function firstToken (s) {
  if (!s) return 'n/a'
  const all = (s.runs || []).map((r) => r.firstTokenMs).filter(Number.isFinite)
  return all.length > 1 ? `${cell(s.firstTokenMs)} [${Math.round(Math.min(...all))} to ${Math.round(Math.max(...all))}]` : cell(s.firstTokenMs)
}

function header (data) {
  const m = data.model
  return `${m.name} (${round(m.bytes / GB, 2)} GB, ${m.blocks} blocks), llama.cpp b${data.machine?.llama?.build ?? '?'}, ${data.contextLength}-token context, guessing ahead off, on ${data.machine?.platform} (${(data.machine?.gpu || []).join(', ') || 'CPU'}), ${data.date.slice(0, 10)} (UTC). Every device is a mesh in one process on this one machine, sharing its GPU: a split shows what splitting and distance cost, not a gain from pooling memory. Load averages ${(data.load?.start || []).join(', ')} at the start, ${(data.load?.end || []).join(', ')} at the end; highest memory pressure level ${cell(data.pressure)}.`
}

export function markdown (name, data) {
  const lines = [header(data), '']
  if (name === 'distances') {
    lines.push(`${data.maxTokens} tokens after a prompt of about ${data.local?.promptTokens ?? 900}, medians of ${data.runs} runs after a warmup. A round trip is a delay of half of it on every frame each way between the three devices, pings included, and on llama.cpp's own TCP a proxy in front of each stage. The runs lift the scheduler's latency bounds so the far ones run at all; "Shipped bounds plan" is what it plans with the bounds it ships with (${SHIPPED.maxLatencyMs} ms to a device that runs it alone, ${SHIPPED.maxStageLatencyMs} ms to a stage). A alone, no mesh: ${data.local?.tokensPerSecond} tokens/s.`)
    lines.push('')
    lines.push('| Round trip (ms) | Measured A to B (ms) | Delegated (tokens/s) | Split over 2: tunnels / TCP | Split over 3: tunnels / TCP | Per hop, tunnels: 2 / 3 (ms) | Shipped bounds plan: one other device holds it | two hold it | only three do |')
    lines.push('|---|---|---|---|---|---|---|---|---|')
    for (const p of data.points) {
      lines.push(`| ${p.rtt} | ${cell(p.seen?.A?.B)} | ${cell(p.delegate?.tokensPerSecond)} | ${cell(p.mesh2?.tokensPerSecond)} / ${cell(p.tcp2?.tokensPerSecond)} | ${cell(p.mesh3?.tokensPerSecond)} / ${cell(p.tcp3?.tokensPerSecond)} | ${cell(p.hopMs?.mesh2)} / ${cell(p.hopMs?.mesh3)} | ${planLine(p.defaults?.oneHolds)} | ${planLine(p.defaults?.twoHold)} | ${planLine(p.defaults?.noneHolds)} |`)
    }
    lines.push('')
    lines.push('| Round trip (ms) | First token (ms), median [range]: delegated | split over 2 | split over 3 |')
    lines.push('|---|---|---|---|')
    for (const p of data.points) lines.push(`| ${p.rtt} | ${firstToken(p.delegate)} | ${firstToken(p.mesh2)} | ${firstToken(p.mesh3)} |`)
    const x = data.mixed
    if (x) {
      lines.push('')
      lines.push(`Mixed: A and B ${x.near} ms apart, C ${x.far} ms from both. Shipped bounds plan: ${planLine(x.defaults.oneHolds)} when C asks and A holds it; ${planLine(x.defaults.twoHold)} when two devices hold it; ${planLine(x.defaults.noneHolds)} when only all three do.`)
    }
    lines.push('')
    lines.push('Tokens/s is counted where the request was asked, as tokens arrive. Per hop: (ms per token of the split - ms per token of A alone) / (devices - 1).')
  } else if (name === 'split' || name === 'large') {
    const c = data.caps
    const sizes = c && c.headGiB !== c.stageGiB ? `, ${c.headGiB} GiB for A and ${c.stageGiB} GiB for each of the others` : ''
    lines.push(`${data.maxTokens} tokens after a prompt of about ${data.alone?.promptTokens ?? data.points?.[0]?.promptTokens ?? 900}, medians of ${data.runs} runs after a warmup, the scheduler's shipped bounds. Caps: ${c?.how}${sizes}.`)
    lines.push('')
    lines.push('| Setup | Devices (blocks) | Tokens/s | Prompt tokens/s | First token (ms) | Per hop (ms) |')
    lines.push('|---|---|---|---|---|---|')
    const a = data.alone
    if (a) lines.push(`| A alone, with room for it | A (${data.model.blocks}) | ${cell(a.tokensPerSecond)} | ${cell(a.prompt)} | ${cell(a.firstTokenMs)} | n/a |`)
    else if (data.aloneSkipped) lines.push(`| A alone, with room for it | A (${data.model.blocks}) | not run: ${data.aloneSkipped} | n/a | n/a | n/a |`)
    for (const p of data.points || []) lines.push(`| Split, round trip ${p.rtt} ms | ${p.devices.map((d, i) => `${d} (${p.split[i]})`).join(' + ')} | ${cell(p.tokensPerSecond)} | ${cell(p.prompt)} | ${cell(p.firstTokenMs)} | ${cell(p.hopMs)} |`)
    lines.push('')
    const alone = Object.entries(data.plans || {}).filter(([k]) => k.endsWith('Alone')).map(([k, p]) => `${k.slice(0, -5)}: ${planLine(p)}${p.ok ? '' : ` (${(p.why || []).join(', ')})`}`)
    lines.push(`Capped, each device asked to run it alone: ${alone.join('; ')}. Model auto: ${planLine(data.plans?.auto)}${data.plans?.auto?.layers ? ` (${data.plans.auto.layers.join('+')} blocks)` : ''}.`)
    if (data.stopped) lines.push('', `Stopped: ${data.stopped}`)
  } else if (name === 'recovery') {
    lines.push(`Counting from 1 to ${data.count}, killed once the answer had said "${data.breakAt},", round trip ${data.rtt} ms between every two devices. Unbroken at the same round trip: delegated ${data.baseline?.delegate?.tokensPerSecond} tokens/s (${data.baseline?.delegate?.totalMs} ms), split over two ${data.baseline?.split?.tokensPerSecond} tokens/s (${data.baseline?.split?.totalMs} ms).`)
    lines.push('')
    lines.push('| Killed | Model elsewhere | Carried on | Whole | Gap (ms), median [range] | Tokens/s with the kill | Off: error after (ms) | Off: asked again, past the kill point (ms) |')
    lines.push('|---|---|---|---|---|---|---|---|')
    const rows = [
      ['executorServer', 'delegated: llama-server', 'loaded'],
      ['executorServerCold', 'delegated: llama-server', 'not loaded'],
      ['executorDevice', 'delegated: whole device', 'loaded'],
      ['executorDeviceCold', 'delegated: whole device', 'not loaded'],
      ['stageServer', 'split: stage rpc-server', 'a new stage loads'],
      ['stageDevice', 'split: whole stage device', 'a new stage loads']
    ]
    for (const [key, what, where] of rows) {
      const s = data.summary?.[key]
      if (!s) continue
      lines.push(`| ${what} | ${where} | ${s.on.carriedOn} of ${s.on.runs} | ${s.on.complete} of ${s.on.runs} | ${cell(s.on.gapMs)} [${(s.on.gapRange || []).join(', ')}] | ${cell(s.on.tokensPerSecond)} | ${cell(s.off.errorAfterMs)} | ${cell(s.off.again.pastMs)} |`)
    }
    lines.push('')
    lines.push('Gap: from the last token before the kill to the first token from the device that took the answer on. Tokens/s: over the whole answer, the kill included. Whole: every number once and in order, none lost and none said twice. With recovery off the answer ends with an error and is asked again from the start.')
  }
  return lines.join('\n') + '\n'
}

// Runs the sections in `only`; each that ran is in the result, and `errors`
// lists the ones that failed. llama: the llama.cpp folder; model: the small
// test model; split, large: the models of those sections.
export async function run ({ llama, model = null, splitModel = null, largeModel = null, only = SECTIONS, runs = 3, tokens = 128, rtts = RTTS, splitRtts = SPLIT_RTTS, trials = 10, offTrials = 5, recoveryRtt = 10, count = 100, breakAt = 40, largeDevices = 4, largeMemory = 6, port = 29600, log = () => {}, onResult = async () => {} } = {}) {
  const results = {}
  const errors = {}
  const benches = []
  const watchdog = new Watchdog({ benches, log }).start()
  const started = new Date().toISOString()
  const load = () => os.loadavg().map((v) => round(v, 2))
  const section = async (name, file, opts, fn) => {
    if (!only.includes(name)) return
    if (!file) {
      log(`${name} skipped: no model for it`)
      return
    }
    if (watchdog.tripped) {
      errors[name] = 'not run: memory pressure reached critical earlier'
      return
    }
    log(name)
    const t0 = Date.now()
    const bench = new Bench({ llama, model: file, port, runs, tokens, log, speculative: false, peerOptions: PEERS, ...opts })
    benches.push(bench)
    const meta = { load: { start: load() } }
    watchdog.take()
    let data = null
    // What a section measured before it stopped, if it stops.
    const partial = {}
    try {
      await bench.open()
      log(`  ${bench.model.name}, ${bench.plan.blockCount} blocks, on ${bench.info.gpu.join(', ') || 'CPU'}`)
      data = await fn(bench, partial)
    } catch (err) {
      const why = (err?.plan?.reasons || []).map((r) => `${bench.device(r.id)?.name || r.id?.slice(0, 8)}: ${r.reason}`).join(', ')
      errors[name] = String(err?.message ?? err).slice(0, 400) + (why ? ` (${why})` : '') + (watchdog.tripped ? ` (memory pressure ${watchdog.tripped.level})` : '')
      log(`  ${name} failed: ${errors[name]}`)
      if (partial.alone || partial.points?.length || partial.caps) data = { ...partial, stopped: errors[name] }
    } finally {
      await bench.close().catch(() => {})
      benches.splice(benches.indexOf(bench), 1)
    }
    meta.load.end = load()
    meta.pressure = watchdog.take()
    if (data) {
      results[name] = {
        ...data,
        date: started,
        machine: bench.info,
        model: { name: bench.model?.name, file: path.basename(file), bytes: bench.model?.bytes, blocks: bench.plan?.blockCount },
        contextLength: CONTEXT,
        maxTokens: tokens,
        runs,
        ...meta,
        seconds: Math.round((Date.now() - t0) / 1000),
        note: 'The devices are meshes in one Node process on one machine, and their llama.cpp processes share its GPU. Guessing ahead off.'
      }
      await onResult(name, results[name])
      log(`  ${name}: ${results[name].seconds} s`)
    }
  }
  try {
    await section('distances', model, {}, (bench) => distances(bench, { rtts, tokens, log }))
    await section('split', splitModel, { constraints: null }, (bench, partial) => capped(bench, { rtts: splitRtts, tokens, log, caps: evenCaps, watchdog }, partial))
    if (only.includes('large') && largeModel) {
      // Only on a machine with room: normal pressure, no other large model.
      const level = await pressureLevel()
      const others = (await otherLlamas()).filter((p) => p.rss > GiB)
      if (level !== null && level !== 1) errors.large = `not started: memory pressure level ${level}`
      else if (others.length) errors.large = `not started: another llama.cpp process holds ${others.map((p) => round(p.rss / GiB, 1) + ' GiB').join(', ')}`
      if (errors.large) log(`large ${errors.large}`)
      else {
        const names = Array.from({ length: Math.max(2, Math.min(8, largeDevices)) }, (_, i) => String.fromCharCode(65 + i))
        await section('large', largeModel, { constraints: null, names }, (bench, partial) => capped(bench, { rtts: splitRtts, tokens, log, caps: lendingCaps(Math.floor(largeMemory * GB)), watchdog, alone: 'last' }, partial))
      }
    }
    await section('recovery', model, { constraints: null }, (bench) => recovery(bench, { rtt: recoveryRtt, trials, offTrials, count, breakAt, log }))
  } finally {
    watchdog.stop()
  }
  if (watchdog.tripped) errors.watchdog = `memory pressure reached level ${watchdog.tripped.level} at ${watchdog.tripped.at}`
  return Object.defineProperty(results, 'errors', { value: errors })
}

// One line per section.
export function summarize (results) {
  const lines = {}
  const d = results.distances
  if (d) {
    lines['real-distances'] = d.points.map((p) => `${p.rtt} ms: delegated ${p.delegate?.tokensPerSecond}, split 2 ${p.mesh2?.tokensPerSecond}, split 3 ${p.mesh3?.tokensPerSecond} tokens/s, shipped bounds ${planLine(p.defaults?.noneHolds)}`).join('; ')
  }
  for (const key of ['split', 'large']) {
    const s = results[key]
    if (s) lines[`real-${key}`] = `alone ${s.alone?.tokensPerSecond} tokens/s; ${s.points.map((p) => `${p.rtt} ms: ${p.tokensPerSecond} tokens/s over ${p.devices.join('+')}`).join('; ')}`
  }
  const r = results.recovery
  if (r) lines['real-recovery'] = Object.entries(r.summary).map(([key, s]) => `${key}: ${s.on.carriedOn}/${s.on.runs} carried on, ${s.on.complete} whole, gap ${s.on.gapMs} ms`).join('; ')
  return lines
}

// Writes a section's .json and .md to `dir`.
export async function save (name, data, dir) {
  const file = await writeResult(`real-${name}.json`, data, dir)
  await fs.writeFile(path.join(dir, `real-${name}.md`), markdown(name, data))
  return file
}

if (isMain(import.meta.url)) {
  const opts = args()
  const llama = process.env.PEER_LLM_LLAMA_DIR
  const only = typeof opts.only === 'string' ? opts.only.split(',').filter((s) => SECTIONS.includes(s)) : SECTIONS
  if (!llama) {
    console.error('bench/real.js needs PEER_LLM_LLAMA_DIR (a llama.cpp b12063 folder), and PEER_LLM_TEST_MODEL, PEER_LLM_SPLIT_MODEL or PEER_LLM_LARGE_MODEL for its sections')
    process.exit(1)
  }
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  const dir = outputs({ quick: !!opts.quick, out: opts.out }).results
  const log = (line) => console.error(line)
  const results = await run({
    llama,
    model: process.env.PEER_LLM_TEST_MODEL || null,
    splitModel: process.env.PEER_LLM_SPLIT_MODEL || null,
    largeModel: process.env.PEER_LLM_LARGE_MODEL || null,
    only,
    runs: Number(opts.runs) || 3,
    tokens: Number(opts.tokens) || 128,
    rtts: list(opts.rtts, RTTS),
    splitRtts: list(opts['split-rtts'], SPLIT_RTTS),
    trials: Number(opts.trials) || 10,
    offTrials: opts['off-trials'] !== undefined ? Math.max(0, Number(opts['off-trials']) || 0) : 5,
    recoveryRtt: opts['recovery-rtt'] !== undefined ? Number(opts['recovery-rtt']) : 10,
    count: Number(opts.count) || 100,
    breakAt: Number(opts['break-at']) || 40,
    largeDevices: Number(opts['large-devices']) || 4,
    largeMemory: Number(opts['large-memory']) || 6,
    port: Number(opts.port) || 29600,
    log,
    onResult: async (name, data) => log(`  wrote ${await save(name, data, dir)}`)
  })
  for (const [name, line] of Object.entries(summarize(results))) console.error(`${name}: ${line}`)
  for (const [name, error] of Object.entries(results.errors)) console.error(`${name}: failed: ${error}`)
  if (Object.keys(results.errors).length) process.exitCode = 1
}
