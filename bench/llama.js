// Throughput, latency and failure with real llama.cpp (paper Section 9).
//
// Three meshes run in this process on a local DHT testnet, each with its own
// LlamaEngine and cache folder. Device A holds the model; B and C lend
// memory. They all share this machine's GPU, so a split shows what splitting
// costs, not the gain from pooling memory. The scheduler's latency limits are
// lifted (see LOOSE): on one event loop the measured round trips say more
// about the benchmark than about the link.
//
//   PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> PEER_LLM_TEST_MODEL=<model.gguf> \
//     node bench/llama.js [--quick] [--only throughput,latency,failure,speculative]
//                         [--runs 3] [--tokens 256] [--rtts 0,1,2,5,10,20,50]
//                         [--guess-rtts 0,5,10,20] [--guesses default,draft]
//                         [--failures 3] [--port 29200] [--out <dir>]
//
// speculative runs on PEER_LLM_TEST_MTP_MODEL, a model with prediction
// blocks, with PEER_LLM_TEST_DRAFT_MODEL beside it, instead of
// PEER_LLM_TEST_MODEL; --guesses picks its settings (off always runs).
//
// Results go to bench/results; a quick run writes to a temporary folder
// unless --out names one. Ctrl-C stops every llama.cpp process it started.
// With Qwen3.5 0.8B on an Apple M5 the full run takes about seven and a
// half minutes, four and a half of them for failure and recovery; a quick
// run's failure section takes about a minute and a half.
//
// (a) throughput.json: generation and prompt tokens/s on one device, split
//     over 2 and 3 devices through llama.cpp's own TCP (engine.run with the
//     stages' RPC ports), and split over 2 and 3 devices through peer-llm
//     tunnels (mesh.chat in pipeline mode). The same layer split for both.
//     { names, groups: [{ label, values }], prompt: { names, groups },
//       overhead: [{ devices, generation, prompt, firstTokenMs }], configs }
//     where overhead is what the tunnels cost over llama.cpp TCP.
// (b) latency.json: tokens/s at the requester as a one-way delay of RTT/2 is
//     added to every frame two devices send each other: the tunnel frames
//     of a 2-device pipeline, and the REQUEST, CHUNK and RESULT frames of a
//     delegated request. The delay leaves pings alone, so the scheduler
//     still plans the pipeline it would refuse on a link that slow.
//     { series: [{ name, points: [[rtt, tokens/s]] }], measured }. A point's
//     rtt is the round trip frames really got, twice the median delay (it
//     lands within a few tenths of a millisecond of the one asked for);
//     measured[] keeps the one asked for as well.
// (c) failure.json: a 2-device pipeline broken mid-generation, --failures
//     times in each of two ways: the stage's rpc-server killed, and the
//     stage's device leaving the mesh (it comes back as a new device before
//     the next run). A third device lends too, so the next request has
//     somewhere to go. These requests have recovery off (recover: false).
//     Each run has the time until the requester sees the error, the error,
//     and `next`: the request asked right after it, as the mesh plans it on
//     its own, with its first token, the devices it ran on and whether it
//     left the broken device out (`avoided`). When it used that device
//     again, `withoutDevice` is the same request with the device left out of
//     the plan by this script. `summary` has the medians, and
//     summary.*.next.avoidedByMesh counts the runs where the mesh left the
//     device out by itself.
//
//     failure.json's `recovery` breaks answers with recovery on, and the
//     same with it off to compare. Each answer counts to 60 on one line, and
//     breaks once it has said "20,", --failures times in each of four ways:
//     the executor of a delegated request dies (its llama-server killed and
//     its mesh closed, so its connections drop at once), with the model
//     loaded on the other device that has it (executorDies) or not
//     (executorDiesCold); and the stage of a 2-device pipeline fails, its
//     rpc-server killed (stageCrash) or its device leaving (deviceLeaves).
//     For the delegated requests B gets the model too, and C, which has
//     none, asks. Times are from the break: heardMs (the asker's reroute
//     event), movedMs (the recovered event), nextTokenMs (the next token of
//     the same answer, from the device that took it on) and pastMs (when the
//     answer had said 21). A run with recovery off has errorAfterMs and
//     `next`, the count asked again right away, with its first token and
//     its pastMs from the break too. `complete` says the joined answer has
//     every number from 1 to 60 once, in order. `baseline` has the time of
//     an uninterrupted count, and `summary` the medians and counts.
//
// (d) speculative.json: guessing tokens ahead with guesses off, with the
//     default (the model's own prediction blocks, n-gram lookup first) and
//     with a smaller model as a draft, on one device and split over two
//     with a round trip added, as in (b); see speculative() below.
//
// Every other request asks the model to continue counting, which does not
// end before max_tokens. All have thinking off, temperature 0 and a new
// prefix each time so no prompt cache is reused. Numbers are medians of
// --runs runs after a warmup.

import fs from 'node:fs/promises'
import { rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { LlamaEngine } from '../lib/node/llama/engine.js'
import { ModelStore } from '../lib/node/models/store.js'
import { tcpTransport } from '../lib/node/tunnel.js'
import { assignLayers, DEFAULTS as LAYERS } from '../lib/layers.js'
import { TYPES } from '../lib/protocol.js'
import { testnet, createMesh, link, isLinked, delayFrames, delayProxy } from './net.js'
import { waitFor, sleep, median, writeResult, outputs, args, list, isMain } from './common.js'

export const CONTEXT = 4096
const RTTS = [0, 1, 2, 5, 10, 20, 50]
// The three devices share one event loop, so a ping waits behind whatever
// the others do: while a stage loads its layers through the tunnel, round
// trips of hundreds of milliseconds are measured on loopback. The latency
// limits would then drop the very stage under test, so they are lifted here.
export const LOOSE = Object.freeze({ maxLatencyMs: 60_000, maxStageLatencyMs: 60_000 })
const SECTIONS = ['throughput', 'latency', 'failure', 'speculative']
// Round trips the speculative section adds between a split's head and its
// stage, in ms.
const GUESS_RTTS = [0, 5, 10, 20]
const TUNNEL_FRAMES = [TYPES.TUNNEL_OPEN, TYPES.TUNNEL_DATA, TYPES.TUNNEL_ACK, TYPES.TUNNEL_END, TYPES.STAGE_PREPARE, TYPES.STAGE_READY, TYPES.STAGE_RELEASE]
const DELEGATE_FRAMES = [TYPES.REQUEST, TYPES.CHUNK, TYPES.RESULT, TYPES.ERROR, TYPES.CANCEL]

// A prompt of about 900 tokens whose answer runs past any max_tokens.
export function body (maxTokens) {
  const numbers = Array.from({ length: 200 }, (_, i) => i + 1).join(', ')
  return {
    messages: [{
      role: 'user',
      content: `Request ${randomBytes(4).toString('hex')}. Here are the numbers from 1 to 200: ${numbers}. Continue the list from 201 to 400 in the same format. Write only the numbers.`
    }],
    max_tokens: maxTokens,
    temperature: 0,
    seed: 1,
    chat_template_kwargs: { enable_thinking: false }
  }
}

// The recovery runs ask for a count to 60 on one line: short enough to run
// many times, and the joined answer shows at once whether a number was lost
// or said twice. The answer is broken once it has said "20,". The prompt
// has no prefix of its own: one threw Qwen3.5 0.8B off its count in 8 of 20
// tries, and without one it counted right in 20 of 20. Nor does a prefix
// matter here: the device that takes an answer on, or answers it again,
// has run a different prompt since (see load), or none.
const COUNT = 60
const BREAK_AFTER = 20
const COUNT_TOKENS = 400
const BROKEN = new RegExp(`\\b${BREAK_AFTER},`)
const PAST = new RegExp(`\\b${BREAK_AFTER + 1}\\b`)

function countBody () {
  return {
    messages: [{ role: 'user', content: `Count from 1 to ${COUNT}. Write the numbers separated by commas, on one line, and nothing else.` }],
    max_tokens: COUNT_TOKENS,
    temperature: 0,
    seed: 1,
    chat_template_kwargs: { enable_thinking: false }
  }
}

// A short answer of another prompt, which also replaces what llama-server
// keeps of the last prompt.
export const OK_BODY = Object.freeze({ messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 4, temperature: 0, chat_template_kwargs: { enable_thinking: false } })

// Whether a count has every number from 1 to COUNT once, in order.
function complete (text) {
  const numbers = (text.match(/\d+/g) || []).map(Number)
  return numbers.length === COUNT && numbers.every((n, i) => n === i + 1)
}

// One run read to the end, timed at the requester.
export async function timed (gen, { onToken = null } = {}) {
  const t0 = performance.now()
  let first = null
  let last = null
  let deltas = 0
  let route = null
  let final = null
  // Whether the run is still going: onToken threw, not the run.
  let open = true
  try {
    for (;;) {
      let step
      try {
        step = await gen.next()
      } catch (err) {
        open = false
        throw err
      }
      if (step.done) { open = false; final = step.value; break }
      const value = step.value
      if (value?.route) route = value.route
      if (value?.delta?.content) {
        last = performance.now()
        if (first === null) first = last
        deltas++
        if (onToken) await onToken(deltas, route)
      }
    }
  } finally {
    // Stopped instead of left running unread.
    if (open) await gen.return?.().catch(() => {})
  }
  const timings = final?.timings || {}
  return {
    firstTokenMs: first === null ? null : round(first - t0, 1),
    totalMs: round(performance.now() - t0, 1),
    deltas,
    completionTokens: final?.usage?.completion_tokens ?? null,
    promptTokens: final?.usage?.prompt_tokens ?? timings.prompt_n ?? null,
    finish: final?.finish_reason ?? null,
    // What llama-server measured, and what the requester saw.
    generation: round(timings.predicted_per_second, 2),
    prompt: round(timings.prompt_per_second, 1),
    client: deltas > 1 ? round((deltas - 1) / ((last - first) / 1000), 2) : null,
    route: route || final?.route || null
  }
}

export function summary (runs) {
  const pick = (key) => median(runs.map((r) => r[key]))
  return {
    generation: pick('generation'),
    prompt: pick('prompt'),
    client: pick('client'),
    firstTokenMs: pick('firstTokenMs'),
    promptTokens: pick('promptTokens'),
    completionTokens: pick('completionTokens'),
    runs: runs.map(({ route, ...r }) => r)
  }
}

const round = (v, digits = 1) => (typeof v === 'number' && Number.isFinite(v) ? +v.toFixed(digits) : null)

function errorOf (err) {
  return { code: err?.code || null, message: String(err?.message ?? err).slice(0, 300) }
}

// An engine that reports less usable memory than the machine has, so the
// scheduler has to split the model the way a smaller device would.
function limited (engine) {
  const box = { usable: Infinity }
  const proxy = new Proxy(engine, {
    get (target, prop) {
      if (prop === 'capabilities') {
        return async (...a) => {
          const caps = await target.capabilities(...a)
          const usable = Math.min(caps.memory.usable, box.usable)
          return { ...caps, memory: { ...caps.memory, usable, free: Math.min(caps.memory.free, usable) } }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return { proxy, box }
}

// Equal room on every device, just enough for `count` of them: the head,
// last because it has a GPU, keeps the embeddings, the output layer and the
// logits as well.
export function capacities (plan, count, contextLength = CONTEXT) {
  const logits = (plan.vocabSize || 0) * LAYERS.ubatch * 4
  const headFixed = LAYERS.reserve + plan.inputBytes + plan.otherBytes + plan.outputBytes + logits
  const stageFixed = LAYERS.reserve
  const assign = (room, n) => {
    const stages = Array.from({ length: n }, (_, i) => ({ id: 'd' + i, capacity: (i === n - 1 ? headFixed : stageFixed) + room }))
    return assignLayers(plan, stages, { contextLength, head: n - 1 })
  }
  let lo = 0
  let hi = plan.layerBytes.reduce((a, b) => a + b, 0) + plan.kvBytesPerToken.reduce((a, b) => a + b, 0) * contextLength
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2
    if (assign(mid, count).ok) hi = mid
    else lo = mid
  }
  const room = Math.ceil(hi * 1.02)
  const assignment = assign(room, count)
  if (!assignment.ok) throw new Error(`No equal split over ${count} devices`)
  if (count > 2 && assign(room, count - 1).ok) throw new Error(`${count - 1} devices would hold the model too`)
  return { head: headFixed + room, stage: stageFixed + room, split: assignment.stages.map((s) => s.layers) }
}

// The devices of a benchmark, A first, which holds the model. bench/real.js
// uses it too.
export class Bench {
  // extra: more model files for device A, a draft model say. names: the
  // devices. constraints: the scheduler's, LOOSE unless given; null for the
  // ones it ships with. peerOptions: for every mesh, a ping a second say.
  // speculative: the engines' guessing ahead, as LlamaEngine takes it.
  constructor ({ llama, model, extra = [], port, runs, tokens, log, names = ['A', 'B', 'C'], constraints = LOOSE, peerOptions = null, speculative = true }) {
    this.llama = llama
    this.modelFile = model
    this.extraFiles = extra
    this.port = port
    this.runs = runs
    this.tokens = tokens
    this.log = log
    this.names = names
    this.constraints = constraints
    this.peerOptions = peerOptions
    this.speculative = speculative
    this.devices = []
    this.net = null
    this.dir = null
  }

  async open () {
    this.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-bench-'))
    // A run stopped with Ctrl-C still removes the caches, which hold the
    // stages' copies of the weights.
    const dir = this.dir
    this.onexit = () => rmSync(dir, { recursive: true, force: true })
    process.once('exit', this.onexit)
    this.net = await testnet(this.port)
    for (const name of this.names) {
      const root = path.join(this.dir, name)
      const store = new ModelStore({ dir: path.join(root, 'models') })
      await store.ready()
      const engine = new LlamaEngine({ binDir: this.llama, cacheDir: path.join(root, 'cache'), store, contextLength: CONTEXT, parallel: 1, idleSleepSeconds: 0, speculative: this.speculative })
      // In the list before ready(), so close() stops whatever it started.
      const device = { name, root, store, engine, box: null, proxy: null, mesh: null }
      this.devices.push(device)
      await engine.ready()
      Object.assign(device, limited(engine))
    }
    const [a] = this.devices
    this.log(`  hashing ${path.basename(this.modelFile)}`)
    this.model = await a.store.importFile(this.modelFile)
    this.plan = a.store.plan(this.model.id)
    this.extra = []
    for (const file of this.extraFiles) {
      this.log(`  hashing ${path.basename(file)}`)
      this.extra.push(await a.store.importFile(file))
    }
    for (const d of this.devices) d.mesh = await this.createMesh(d)
    this.code = (await link(this.devices.map((d) => d.mesh), { name: 'bench' })).code
    await waitFor(() => this.devices.every((d) => d.mesh.models().some((m) => m.id === this.model.id)), { what: 'every device to see the model' })
    this.info = { platform: `${process.platform}-${process.arch}`, gpu: (a.mesh.local?.devices || []).filter((x) => x.kind === 'gpu').map((x) => x.name), llama: a.engine.info() }
  }

  createMesh (device) {
    const scheduler = { contextLength: CONTEXT, ...(this.constraints ? { constraints: this.constraints } : {}) }
    return createMesh(this.net.bootstrap, { name: device.name, engine: device.proxy, transport: tcpTransport, scheduler, ...(this.peerOptions ? { peerOptions: this.peerOptions } : {}) })
  }

  // A device that left comes back as a new one: a new mesh on the same
  // engine, with a node id of its own, so nothing the others remember of
  // the old one counts. Back once it and every other device see each other.
  async rejoin (device) {
    await device.mesh.close()
    device.mesh = await this.createMesh(device)
    await device.mesh.join(this.code)
    await device.mesh.private.swarm.flush()
    const others = this.devices.filter((d) => d !== device)
    await waitFor(() => others.every((d) => isLinked(d.mesh, device.mesh) && isLinked(device.mesh, d.mesh)), { timeout: 30_000, what: `${device.name} to connect again` })
  }

  get a () { return this.devices[0] }
  get b () { return this.devices[1] }
  get c () { return this.devices[2] }

  device (id) {
    return this.devices.find((d) => d.mesh?.id === id) || null
  }

  // Capacities for a split over `count` devices; C lends only when needed.
  async setSplit (count) {
    const { a, b, c } = this
    if (count <= 1) {
      a.box.usable = Infinity
      await this.lend(b, { stage: true, memoryLimit: 0 })
      await this.lend(c, { stage: true, memoryLimit: 0 })
      await this.refresh(a)
      return null
    }
    const caps = capacities(this.plan, count)
    a.box.usable = caps.head
    await this.refresh(a)
    await this.lend(b, { stage: true, memoryLimit: caps.stage })
    await this.lend(c, { stage: count >= 3, memoryLimit: caps.stage })
    return caps
  }

  // Waits until `mesh` plans `mode` over `count` devices. Right after new
  // lending settings, or after a slow ping on this busy machine, it may
  // still plan something else for a moment.
  async planned (mesh, mode, count) {
    let plan = null
    try {
      await waitFor(() => {
        plan = mesh.plan({ model: this.model.id, mode })
        return plan.ok && plan.mode === mode && plan.stages.length === count
      }, { timeout: 30_000, interval: 100, what: `a ${mode} plan over ${count} device(s)` })
    } catch (err) {
      const name = (id) => this.device(id)?.name || id.slice(0, 8)
      const got = plan?.ok ? `${plan.mode} over ${plan.stages.map((s) => name(s.id)).join('+')}` : plan?.reason
      const why = (plan?.reasons || []).map((r) => `${name(r.id)}: ${r.reason}`).join(', ')
      throw new Error(`${err.message}; planned ${got}${why ? ` (${why})` : ''}`)
    }
  }

  async refresh (device) {
    // The capability poll runs every 10 s; a benchmark does not wait.
    if (typeof device.mesh._refreshCapabilities === 'function') await device.mesh._refreshCapabilities()
    else await sleep(11_000)
  }

  // Lending settings, and wait until A plans with them.
  async lend (device, { stage, memoryLimit }) {
    await device.mesh.configure({ share: { enabled: true, stage, memoryLimit } })
    const want = memoryLimit > 0 ? memoryLimit : null
    await waitFor(() => {
      const peer = this.a.mesh.peers().find((p) => p.id === device.mesh.id)
      if (!peer?.memory || !peer.roles) return false
      return peer.roles.stage === stage && (want === null || peer.memory.budget === want)
    }, { timeout: 15_000, what: `${device.name}'s new advert` })
  }

  // Stop pipelines and stage servers, so the next setup starts clean. A
  // device that failed sits out of plans for a while: that ends too, so one
  // failure run does not decide where the next one goes.
  async reset () {
    const { a } = this
    if (typeof a.mesh._dropSessions === 'function') await a.mesh._dropSessions()
    for (const d of this.devices) {
      const running = d.engine.running?.() || []
      for (const inst of running) await d.engine.release(inst.model, inst.key)
    }
    await waitFor(() => this.devices.every((d) => !d.engine.stage), { timeout: 15_000, what: 'stage servers to stop' })
    for (const d of this.devices) d.mesh?.cooldowns?.clear?.()
  }

  // A run on A's engine directly, with an optional pipeline layout.
  engineRun (layout = null, tokens = this.tokens) {
    return this.a.engine.run(this.model.id, { kind: 'chat', body: body(tokens) }, { layout })
  }

  // recover: false ends the request at a failure instead of carrying the
  // answer on elsewhere.
  meshRun (mesh, mode, tokens = this.tokens, { signal, recover } = {}) {
    return mesh.chat({ model: this.model.id, body: body(tokens), mode, ...(recover === false ? { recover } : {}) }, { signal })
  }

  async repeat (make, { warmup = true } = {}) {
    if (warmup) await timed(make())
    const runs = []
    for (let i = 0; i < this.runs; i++) runs.push(await timed(make()))
    return runs
  }

  async close () {
    for (const d of this.devices) await d.mesh?.close().catch(() => {})
    for (const d of this.devices) await d.engine.close().catch(() => {})
    for (const d of this.devices) await d.store.close().catch(() => {})
    await this.net?.destroy().catch(() => {})
    if (this.dir) await fs.rm(this.dir, { recursive: true, force: true }).catch(() => {})
    if (this.onexit) process.off('exit', this.onexit)
  }
}

async function throughput (bench) {
  const { a, log } = bench
  const configs = []
  const add = (id, devices, transport, runs, extra = {}) => {
    const s = summary(runs)
    configs.push({ id, devices, transport, ...extra, ...s })
    log(`  ${id}: ${round(s.generation)} tokens/s generating, ${round(s.prompt, 0)} tokens/s on the prompt, first token ${round(s.firstTokenMs, 0)} ms`)
  }

  log('  one device')
  await bench.setSplit(1)
  add('local', 1, 'none', await bench.repeat(() => bench.engineRun()))
  await bench.reset()

  for (const count of [2, 3]) {
    const caps = await bench.setSplit(count)
    // Through peer-llm: the scheduler plans it, the stages are reached
    // through tunnels over the mesh connections.
    log(`  ${count} devices through peer-llm tunnels`)
    await bench.planned(a.mesh, 'pipeline', count)
    const mesh = await bench.repeat(() => bench.meshRun(a.mesh, 'pipeline'))
    const route = mesh[0].route
    if (route?.mode !== 'pipeline' || route.stages?.length !== count) throw new Error(`Planned ${route?.mode} over ${route?.stages?.length} devices, not a pipeline over ${count}`)
    const split = route.stages.map((s) => s.layers)
    add(`mesh-${count}`, count, 'peer-llm', mesh, { split, route: route.stages.map((s) => ({ name: s.name, layers: s.layers })) })
    await bench.reset()

    // The same split, in the same device order, straight over llama.cpp's
    // own TCP: no mesh in between.
    log(`  ${count} devices through llama.cpp TCP`)
    const head = route.stages.findIndex((s) => s.id === a.mesh.id)
    const order = route.stages.filter((s) => s.id !== a.mesh.id).map((s) => bench.device(s.id))
    const stages = []
    const layout = { key: `tcp-${count}`, rpc: [], split, head }
    try {
      for (const d of order) stages.push(await d.engine.startStage({ budget: caps.stage }))
      layout.rpc = stages.map((s) => `127.0.0.1:${s.port}`)
      add(`tcp-${count}`, count, 'llama.cpp', await bench.repeat(() => bench.engineRun(layout)), { split })
    } finally {
      await a.engine.release(bench.model.id, layout.key)
      for (const s of stages) await s.stop()
    }
    await bench.reset()
  }

  const by = (id) => configs.find((x) => x.id === id) || {}
  const value = (id, key) => round(by(id)[key])
  const chart = (key) => ({
    names: ['One device', 'Split over llama.cpp TCP', 'Split over peer-llm tunnels'],
    groups: [
      { label: '1 device', values: [value('local', key), null, null] },
      { label: '2 devices', values: [null, value('tcp-2', key), value('mesh-2', key)] },
      { label: '3 devices', values: [null, value('tcp-3', key), value('mesh-3', key)] }
    ]
  })
  // What the tunnels cost over llama.cpp's own TCP for the same split.
  const overhead = [2, 3].filter((n) => by(`tcp-${n}`).generation && by(`mesh-${n}`).generation).map((n) => {
    const tcp = by(`tcp-${n}`)
    const mesh = by(`mesh-${n}`)
    const percent = (was, now) => round((1 - now / was) * 100)
    return {
      devices: n,
      generation: {
        tcp: round(tcp.generation, 2),
        mesh: round(mesh.generation, 2),
        tokensPerSecond: round(tcp.generation - mesh.generation, 2),
        msPerToken: round(1000 / mesh.generation - 1000 / tcp.generation, 2),
        percent: percent(tcp.generation, mesh.generation)
      },
      prompt: tcp.prompt && mesh.prompt
        ? { tcp: round(tcp.prompt), mesh: round(mesh.prompt), tokensPerSecond: round(tcp.prompt - mesh.prompt), percent: percent(tcp.prompt, mesh.prompt) }
        : null,
      firstTokenMs: { tcp: round(tcp.firstTokenMs, 0), mesh: round(mesh.firstTokenMs, 0), added: round(mesh.firstTokenMs - tcp.firstTokenMs, 0) }
    }
  })
  return { ...chart('generation'), prompt: chart('prompt'), overhead, configs }
}

async function latency (bench, rtts, tokens) {
  const { a, b, log } = bench
  const series = { pipeline: [], delegate: [] }
  const measured = []

  const sweep = async (mode, requester, types, check) => {
    for (const rtt of rtts) {
      const delay = delayFrames([a.mesh, b.mesh], rtt / 2, types)
      try {
        const runs = await bench.repeat(() => bench.meshRun(requester.mesh, mode, tokens), { warmup: false })
        if (!runs.every(check)) throw new Error(`The ${mode} runs did not take the route this test is about`)
        const s = summary(runs)
        const effective = 2 * (median(delay.delays) ?? 0)
        series[mode].push([round(effective, 1), round(s.client, 2)])
        measured.push({ mode, rtt, effectiveRtt: round(effective, 2), ...s })
        log(`  ${mode}, RTT ${rtt} ms (${round(effective, 2)} ms as sent): ${round(s.client)} tokens/s, first token ${round(s.firstTokenMs, 0)} ms`)
      } finally {
        delay.undo()
      }
    }
  }

  // Pipeline over A and B, built once and kept: only the delay changes.
  await bench.setSplit(2)
  await bench.planned(a.mesh, 'pipeline', 2)
  await timed(bench.meshRun(a.mesh, 'pipeline', tokens))
  await sweep('pipeline', a, TUNNEL_FRAMES, (r) => r.route?.mode === 'pipeline' && r.route.stages?.length === 2)
  await bench.reset()

  // Delegate: B has no model and asks A, which runs it alone.
  await bench.setSplit(1)
  await bench.planned(b.mesh, 'delegate', 1)
  await timed(bench.meshRun(b.mesh, 'delegate', tokens))
  await sweep('delegate', b, DELEGATE_FRAMES, (r) => r.route?.mode === 'delegate' && r.route.executor === a.mesh.id)
  await bench.reset()

  return {
    series: [
      { name: 'Delegate (tokens stream back)', mode: 'delegate', points: series.delegate },
      { name: 'Pipeline over 2 devices', mode: 'pipeline', points: series.pipeline }
    ],
    measured
  }
}

// The stage of a route that is not the head, as one of the bench devices.
function stageOf (bench, route) {
  const stage = route?.stages?.find((s) => s.id !== bench.a.mesh.id)
  return stage ? bench.device(stage.id) : null
}

// Ways to break the device an answer runs on, given the answer's route.
// Each says which device it broke, and returns its mesh's close when it
// closed one: not awaited, since what the requester sees is what is timed.
const BREAKS = {
  // The executor of a delegated request dies: llama-server is killed and
  // the mesh closed, so its connections drop at once.
  'executor-dies': (bench, route) => {
    const victim = bench.device(route?.executor)
    if (!victim) throw new Error('No executor to kill')
    for (const { pid } of victim.engine.running()) {
      try {
        if (pid) process.kill(pid, 'SIGKILL')
      } catch {}
    }
    return { victim, closing: victim.mesh.close() }
  },
  // A pipeline stage's rpc-server crashes; its device stays.
  'stage-crash': (bench, route) => {
    const victim = stageOf(bench, route)
    if (!victim) throw new Error('No stage to break')
    const child = victim.engine.stage?.child
    if (!child) throw new Error(`${victim.name} runs no rpc-server`)
    child.kill('SIGKILL')
    return { victim, closing: null }
  },
  // A pipeline stage's device leaves the mesh.
  'device-leaves': (bench, route) => {
    const victim = stageOf(bench, route)
    if (!victim) throw new Error('No stage to break')
    return { victim, closing: victim.mesh.close() }
  }
}

// A pipeline request right away, as the mesh plans it, timed from when it
// is asked and from the failure at `brokeAt`.
async function nextRun (bench, victim, tokens, brokeAt) {
  const t0 = performance.now()
  try {
    const run = await timed(bench.meshRun(bench.a.mesh, 'pipeline', tokens))
    const route = run.route?.stages?.map((s) => s.name) || []
    return {
      ok: true,
      firstTokenMs: round(run.firstTokenMs, 0),
      sinceFailureMs: round(t0 - brokeAt + run.firstTokenMs, 0),
      route,
      avoided: !route.includes(victim.name)
    }
  } catch (err) {
    return { ok: false, afterMs: round(performance.now() - t0, 0), error: errorOf(err) }
  }
}

// The next request planned without `device`, done by hand: A's pipeline is
// dropped and the device is left out of every plan for this one request.
// Run only when the mesh's own next request used the device again.
async function withoutDevice (bench, device, tokens, brokeAt) {
  const mesh = bench.a.mesh
  if (typeof mesh._dropSession === 'function') await mesh._dropSession(bench.model.id)
  const own = Object.prototype.hasOwnProperty.call(mesh, 'plan')
  const plan = mesh.plan
  mesh.plan = (request, opts = {}) => plan.call(mesh, request, { ...opts, exclude: [...(opts.exclude || []), device.mesh.id] })
  try {
    return await nextRun(bench, device, tokens, brokeAt)
  } finally {
    if (own) mesh.plan = plan
    else delete mesh.plan
  }
}

// Start a pipeline request with recovery off, break its stage once `after`
// tokens are in, and time how the requester learns of it. Then the next
// request, as the mesh plans it on its own. The device broken goes in
// `state.victim`, also when this throws.
async function breakOnce (bench, how, state, { after = 24, nextTokens = 32 } = {}) {
  const { a } = bench
  const out = { how, tokensBefore: after, victim: null, errorAfterMs: null, error: null }
  let brokeAt = null
  await bench.planned(a.mesh, 'pipeline', 2)
  try {
    await timed(bench.meshRun(a.mesh, 'pipeline', 1024, { recover: false }), {
      onToken: async (n, route) => {
        if (n !== after) return
        // The route came with the first event; the stage is in it.
        const at = performance.now()
        state.victim = BREAKS[how](bench, route).victim
        brokeAt = at
      }
    })
  } catch (err) {
    // Before the break it is this script that failed, not the mesh.
    if (brokeAt === null) throw err
    out.errorAfterMs = round(performance.now() - brokeAt, 1)
    out.error = errorOf(err)
  }
  if (brokeAt === null) throw new Error(`The request ended before ${after} tokens`)
  const { victim } = state
  out.victim = victim.name
  out.next = await nextRun(bench, victim, nextTokens, brokeAt)
  if (!(out.next.ok && out.next.avoided)) out.withoutDevice = await withoutDevice(bench, victim, nextTokens, brokeAt)
  return out
}

function describe (r) {
  if (r.notMeasured) return `not measured: ${r.notMeasured}`
  const next = r.next.ok
    ? `the next request had its first token ${r.next.firstTokenMs} ms after it was asked, on ${r.next.route.join('+')}${r.next.avoided ? '' : `, ${r.victim} again`}`
    : `the next request failed (${r.next.error.code})`
  const by = r.withoutDevice
    ? `; without ${r.victim}, planned by hand: ${r.withoutDevice.ok ? `${r.withoutDevice.firstTokenMs} ms on ${r.withoutDevice.route.join('+')}` : `failed (${r.withoutDevice.error.code})`}`
    : ''
  return `error after ${r.errorAfterMs} ms (${r.error?.code ?? 'none'}); ${next}${by}`
}

function count (values) {
  const out = {}
  for (const v of values) out[v] = (out[v] || 0) + 1
  return out
}

// Medians over the runs, and how often the mesh left the broken device out
// of the next request by itself.
function failureSummary (runs) {
  const done = runs.filter((r) => !r.notMeasured)
  const next = done.map((r) => r.next).filter((n) => n.ok)
  const byHand = done.map((r) => r.withoutDevice).filter((n) => n?.ok)
  return {
    runs: runs.length,
    notMeasured: runs.length - done.length,
    errorAfterMs: round(median(done.map((r) => r.errorAfterMs)), 1),
    errors: count(done.map((r) => r.error?.code ?? 'none')),
    next: {
      ok: next.length,
      firstTokenMs: round(median(next.map((n) => n.firstTokenMs)), 0),
      sinceFailureMs: round(median(next.map((n) => n.sinceFailureMs)), 0),
      routes: count(next.map((n) => n.route.join('+'))),
      avoidedByMesh: next.filter((n) => n.avoided).length
    },
    withoutDevice: byHand.length ? { runs: byHand.length, firstTokenMs: round(median(byHand.map((n) => n.firstTokenMs)), 0) } : null
  }
}

// Both ways of breaking a two-device pipeline, `repeats` times each, with a
// third device lending as well so the next request has somewhere to go. A
// device that left comes back before the next run.
async function failure (bench, repeats) {
  const { log } = bench
  const stage = capacities(bench.plan, 2).stage
  await bench.setSplit(2)
  await bench.lend(bench.c, { stage: true, memoryLimit: stage })
  const runs = { 'stage-crash': [], 'device-leaves': [] }
  for (const how of Object.keys(runs)) {
    for (let i = 0; i < repeats; i++) {
      const state = { victim: null }
      let r
      try {
        r = await breakOnce(bench, how, state)
      } catch (err) {
        r = { how, victim: state.victim?.name || null, notMeasured: String(err.message).slice(0, 300) }
      }
      runs[how].push(r)
      log(`  ${how === 'stage-crash' ? `rpc-server of ${r.victim || '?'} killed` : `${r.victim || '?'} left the mesh`}: ${describe(r)}`)
      await bench.reset()
      if (how === 'device-leaves' && state.victim) {
        await bench.rejoin(state.victim)
        await bench.lend(state.victim, { stage: true, memoryLimit: stage })
      }
    }
  }
  return {
    stageCrash: runs['stage-crash'],
    deviceLeaves: runs['device-leaves'],
    summary: { stageCrash: failureSummary(runs['stage-crash']), deviceLeaves: failureSummary(runs['device-leaves']) },
    note: 'Recovery off (recover: false). errorAfterMs: from the failure to the error at the requester. next: the request asked right after the error, as the mesh planned it on its own; firstTokenMs from when it was asked, sinceFailureMs from the failure; avoided says whether it left the broken device out. withoutDevice: when the mesh used the broken device again, the same request with that device left out of the plan by this script.',
    recovery: await recovery(bench, repeats)
  }
}

// A count asked by `asker`, read to the end, and broken `how` once it has
// said "20,". Times are from the break. With recovery on, heardMs is the
// asker's reroute event, movedMs the recovered event, nextTokenMs the next
// token from the device that took the answer on, and pastMs when the answer
// had said 21; tokens that were on their way from the broken device before
// the move count in inFlight. With it off, errorAfterMs is the error.
async function countAndBreak (bench, asker, { mode, recover, how }) {
  const mesh = asker.mesh
  const out = {
    how,
    recover,
    victim: null,
    afterMs: null,
    heardMs: null,
    movedMs: null,
    nextTokenMs: null,
    pastMs: null,
    inFlight: 0,
    errorAfterMs: null,
    error: null,
    moves: [],
    complete: false,
    finish: null,
    completionTokens: null,
    totalMs: null,
    route: null,
    text: ''
  }
  let route = null
  let brokeAt = null
  let broke = null
  const t0 = performance.now()
  const since = () => round(performance.now() - brokeAt, 1)
  const onreroute = () => { if (brokeAt !== null && out.heardMs === null) out.heardMs = since() }
  mesh.on('reroute', onreroute)
  const gen = mesh.chat({ model: bench.model.id, body: countBody(), mode, recover })
  let open = true
  try {
    for (;;) {
      let step
      try {
        step = await gen.next()
      } catch (err) {
        open = false
        // Before the break it is this script that failed, not the mesh.
        if (brokeAt === null) throw err
        out.errorAfterMs = since()
        out.error = errorOf(err)
        break
      }
      if (step.done) {
        open = false
        route = step.value?.route || route
        out.finish = step.value?.finish_reason ?? null
        out.completionTokens = step.value?.usage?.completion_tokens ?? null
        break
      }
      const value = step.value
      if (value?.route) route = value.route
      if (value?.recovered) {
        out.moves.push({ ...value.recovered })
        if (out.movedMs === null) out.movedMs = since()
      }
      const content = value?.delta?.content
      if (!content) continue
      out.text += content
      if (brokeAt === null) {
        if (!BROKEN.test(out.text)) continue
        const at = performance.now()
        broke = BREAKS[how](bench, route)
        brokeAt = at
        out.afterMs = round(brokeAt - t0, 0)
        out.victim = broke.victim.name
        continue
      }
      if (out.movedMs === null) out.inFlight++
      else if (out.nextTokenMs === null) out.nextTokenMs = since()
      if (out.pastMs === null && PAST.test(out.text)) out.pastMs = since()
    }
  } finally {
    mesh.off('reroute', onreroute)
    if (open) await gen.return?.().catch(() => {})
    await broke?.closing?.catch(() => {})
  }
  if (brokeAt === null) throw new Error(`The answer ended before it said ${BREAK_AFTER}: ${JSON.stringify(out.text.slice(0, 80))}`)
  out.totalMs = round(performance.now() - t0, 0)
  out.complete = complete(out.text)
  if (route) out.route = { mode: route.mode, executor: route.executorName, stages: (route.stages || []).map((s) => s.name), recovered: (route.recovered || []).length }
  return { result: out, victim: broke.victim, brokeAt }
}

// The count asked again right after an error, as the mesh plans it. Times
// from the break: its first token, and when it had said 21 again.
async function askAgain (bench, asker, { mode, brokeAt, victim }) {
  const since = () => round(performance.now() - brokeAt, 0)
  let text = ''
  let first = null
  let past = null
  let route = null
  try {
    const gen = asker.mesh.chat({ model: bench.model.id, body: countBody(), mode })
    for (;;) {
      const { value, done } = await gen.next()
      if (done) break
      if (value?.route) route = value.route
      const content = value?.delta?.content
      if (!content) continue
      text += content
      if (first === null) first = since()
      if (past === null && PAST.test(text)) past = since()
    }
    const names = (route?.stages || []).map((s) => s.name)
    return { ok: true, sinceFailureMs: first, pastMs: past, route: names, avoided: !names.includes(victim.name), complete: complete(text) }
  } catch (err) {
    return { ok: false, afterMs: since(), error: errorOf(err) }
  }
}

// A count read to the end, uninterrupted: its time and whether it is whole.
async function countOnce (asker, model, mode) {
  const t0 = performance.now()
  let text = ''
  const gen = asker.mesh.chat({ model, body: countBody(), mode })
  for (;;) {
    const { value, done } = await gen.next()
    if (done) break
    text += value?.delta?.content || ''
  }
  return { totalMs: round(performance.now() - t0, 0), complete: complete(text) }
}

// Uninterrupted counts, each after `before`, so none finds the one before
// it in llama-server's cache. The first one builds the pipeline or loads
// the model and is not counted.
async function baselineOf (bench, asker, mode, before) {
  await countOnce(asker, bench.model.id, mode)
  const runs = []
  for (let i = 0; i < bench.runs; i++) {
    await before()
    runs.push(await countOnce(asker, bench.model.id, mode))
  }
  return { runs: runs.length, totalMs: round(median(runs.map((r) => r.totalMs)), 0), complete: runs.filter((r) => r.complete).length }
}

async function drain (gen) {
  for (;;) if ((await gen.next()).done) break
}

// A model loaded on a device: a short answer straight from its engine.
function load (bench, device) {
  return drain(device.engine.run(bench.model.id, { kind: 'chat', body: OK_BODY }))
}

function describeRecovery (r) {
  if (r.notMeasured) return `not measured: ${r.notMeasured}`
  const whole = r.complete ? 'every number once, in order' : `not whole: ${JSON.stringify(r.text.slice(-60))}`
  if (r.recover) {
    if (!r.moves.length) return `not carried on (${r.error?.code ?? 'no error'}), ${whole}`
    const m = r.moves[0]
    return `carried on from ${m.fromName} (${m.code}) on ${r.route?.stages.join('+') || m.toName}; heard ${r.heardMs} ms after, next token ${r.nextTokenMs} ms after, past 20 at ${r.pastMs} ms; ${whole}`
  }
  const n = r.next
  const next = n?.ok ? `asked again, first token ${n.sinceFailureMs} ms after the break, past 20 at ${n.pastMs} ms on ${n.route.join('+')}` : `asked again and failed (${n?.error?.code})`
  return `error after ${r.errorAfterMs} ms (${r.error?.code ?? 'none'}); ${next}`
}

function recoverySummary (runs) {
  const done = runs.filter((r) => !r.notMeasured)
  const on = done.filter((r) => r.recover)
  const off = done.filter((r) => !r.recover)
  const med = (list, key, digits = 0) => round(median(list.map((r) => r?.[key])), digits)
  const next = off.map((r) => r.next).filter((n) => n?.ok)
  const nextTokens = on.map((r) => r.nextTokenMs).filter(Number.isFinite)
  return {
    runs: runs.length,
    notMeasured: runs.length - done.length,
    withRecovery: {
      runs: on.length,
      carriedOn: on.filter((r) => r.moves.length > 0 && !r.error).length,
      complete: on.filter((r) => r.complete).length,
      heardMs: med(on, 'heardMs', 1),
      movedMs: med(on, 'movedMs'),
      nextTokenMs: med(on, 'nextTokenMs'),
      nextTokenRange: nextTokens.length ? [Math.min(...nextTokens), Math.max(...nextTokens)] : null,
      pastMs: med(on, 'pastMs'),
      totalMs: med(on, 'totalMs'),
      codes: count(on.flatMap((r) => r.moves.map((m) => m.code))),
      inFlight: on.reduce((n, r) => n + r.inFlight, 0)
    },
    without: {
      runs: off.length,
      errorAfterMs: med(off, 'errorAfterMs', 1),
      errors: count(off.map((r) => r.error?.code ?? 'none')),
      next: { ok: next.length, sinceFailureMs: med(next, 'sinceFailureMs'), pastMs: med(next, 'pastMs'), complete: next.filter((n) => n.complete).length, avoided: next.filter((n) => n.avoided).length }
    }
  }
}

// Answers broken part way, `repeats` times in each of four ways, each with
// recovery on and then off. Pipelines first, on the split of the failure
// runs; then delegated requests, for which B gets the model too and C,
// which has none, asks. A device that left or died comes back as a new one
// before the next run, and every run starts with no pipeline up, no device
// sitting out of plans, and the models loaded or not as the way says.
async function recovery (bench, repeats) {
  const { a, b, c, log } = bench
  const runs = { stageCrash: [], deviceLeaves: [], executorDies: [], executorDiesCold: [] }
  const baseline = {}
  const once = async (key, how, asker, mode, recover, before) => {
    let r = null
    let victim = null
    try {
      await before()
      const broken = await countAndBreak(bench, asker, { mode, recover, how })
      r = broken.result
      victim = broken.victim
      if (!recover) r.next = await askAgain(bench, asker, { mode, brokeAt: broken.brokeAt, victim })
    } catch (err) {
      r = { how, recover, notMeasured: String(err?.message ?? err).slice(0, 300) }
    }
    runs[key].push(r)
    log(`  ${key}, recovery ${recover ? 'on' : 'off'}${r.victim ? `, ${r.victim} broken` : ''}: ${describeRecovery(r)}`)
    return victim
  }

  const stage = capacities(bench.plan, 2).stage
  await bench.setSplit(2)
  await bench.lend(c, { stage: true, memoryLimit: stage })
  await bench.reset()
  await bench.planned(a.mesh, 'pipeline', 2)
  baseline.pipeline = await baselineOf(bench, a, 'pipeline', () => drain(a.mesh.chat({ model: bench.model.id, body: OK_BODY, mode: 'pipeline' })))
  for (const [key, how] of [['stageCrash', 'stage-crash'], ['deviceLeaves', 'device-leaves']]) {
    for (let i = 0; i < repeats; i++) {
      for (const recover of [true, false]) {
        const victim = await once(key, how, a, 'pipeline', recover, async () => {
          await bench.reset()
          await bench.planned(a.mesh, 'pipeline', 2)
        })
        await bench.reset()
        if (how === 'device-leaves' && victim) {
          await bench.rejoin(victim)
          await bench.lend(victim, { stage: true, memoryLimit: stage })
        }
      }
    }
  }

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
      await load(bench, a)
      await load(bench, b)
    }
    await both()
    baseline.delegate = await baselineOf(bench, c, 'delegate', both)
    for (const [key, loaded] of [['executorDies', true], ['executorDiesCold', false]]) {
      for (let i = 0; i < repeats; i++) {
        for (const recover of [true, false]) {
          const victim = await once(key, 'executor-dies', c, 'delegate', recover, async () => {
            await bench.reset()
            if (loaded) await both()
          })
          if (victim) {
            await bench.rejoin(victim)
            await ready()
          }
        }
      }
    }
  } finally {
    await b.store.remove(entry.id).catch(() => {})
    b.mesh.advertise()
  }

  return {
    ...runs,
    baseline,
    summary: Object.fromEntries(Object.entries(runs).map(([key, list]) => [key, recoverySummary(list)])),
    count: COUNT,
    breakAfter: BREAK_AFTER,
    maxTokens: COUNT_TOKENS,
    note: `Each answer counts to ${COUNT} and is broken once it has said "${BREAK_AFTER},". Times from the break. With recovery on: heardMs, the asker's reroute event; movedMs, the recovered event; nextTokenMs, the next token of the same answer from the device that took it on; pastMs, when the answer had said ${BREAK_AFTER + 1}; inFlight, tokens that were already on their way from the broken device. With it off: errorAfterMs, and next, the count asked again right away, with sinceFailureMs (its first token) and pastMs, both from the break. complete: every number once, in order. baseline: uninterrupted counts, the pipeline already built and the model loaded. executorDies has the model loaded on the other device that has it, executorDiesCold has it loaded nowhere before the run.`
  }
}

// Guessing tokens ahead (lib/guesses.js), with guesses off, with the
// default (for Qwen3.5 the model's own prediction blocks, with n-gram lookup
// first on one device) and with a smaller model of the same family as a
// draft, which the default never uses for a model with recurrent blocks.
const GUESSES = Object.freeze([
  { id: 'off', speculative: false },
  { id: 'default', speculative: true },
  { id: 'draft', speculative: ['draft'] }
])
// Prose, an explanation, code, a list and a rewrite: guesses kept often and
// seldom.
const GUESS_PROMPTS = Object.freeze([
  'Write a short paragraph about the sea.',
  'Explain in a few sentences why the sky is blue.',
  'Write a JavaScript function that returns the n-th Fibonacci number, with a short comment.',
  'List the first twenty prime numbers, separated by commas.',
  'Here is a function:\n\nfunction add (a, b) {\n  const sum = a + b\n  console.log("adding", a, b)\n  return sum\n}\n\nRewrite it with the name plus instead of add, and change nothing else.'
])

function guessBody (content, maxTokens) {
  return { messages: [{ role: 'user', content }], max_tokens: maxTokens, temperature: 0, seed: 1, chat_template_kwargs: { enable_thinking: false } }
}

// One answer read to the end: its text, tokens per second at the requester
// and in llama-server, and its guesses.
async function guessed (gen) {
  let text = ''
  let first = null
  let last = null
  let deltas = 0
  let route = null
  let final = null
  for (;;) {
    const { value, done } = await gen.next()
    if (done) { final = value; break }
    if (value?.route) route = value.route
    if (value?.delta?.content) {
      text += value.delta.content
      last = performance.now()
      if (first === null) first = last
      deltas++
    }
  }
  return {
    text,
    deltas,
    seconds: first !== null && last > first ? (last - first) / 1000 : null,
    client: deltas > 1 && last > first ? (deltas - 1) / ((last - first) / 1000) : null,
    server: final?.timings?.predicted_per_second ?? null,
    drafted: final?.guesses?.drafted ?? 0,
    accepted: final?.guesses?.accepted ?? 0,
    kind: final?.guesses?.kind ?? null,
    route: route ? { mode: route.mode, guesses: route.guesses ?? null, stages: (route.stages || []).map((st) => st.layers) } : null
  }
}

// The prompts `runs` times each, after one of them as a warmup. Tokens per
// second over all of them (tokens after each answer's first, over the time
// they took), medians of the rounds, the guesses kept over all, and the
// texts of the last round. A setting that ran its first round at under a
// third of `base` (guesses off at the same point) stops there: one round
// says it, and more would take most of the benchmark's time.
async function guessRounds (bench, ask, runs, base = null) {
  await guessed(ask(GUESS_PROMPTS[0]))
  const rounds = []
  let texts = []
  for (let i = 0; i < runs; i++) {
    if (i > 0 && base > 0 && rounds[0].client < base / 3) break
    const answers = []
    for (const prompt of GUESS_PROMPTS) answers.push(await guessed(ask(prompt)))
    texts = answers.map((a) => a.text)
    const tokens = answers.reduce((n, a) => n + Math.max(0, a.deltas - 1), 0)
    const seconds = answers.reduce((n, a) => n + (a.seconds || 0), 0)
    rounds.push({
      client: seconds > 0 ? tokens / seconds : null,
      server: median(answers.map((a) => a.server)),
      drafted: answers.reduce((n, a) => n + a.drafted, 0),
      accepted: answers.reduce((n, a) => n + a.accepted, 0),
      kinds: [...new Set(answers.map((a) => a.kind).filter(Boolean))],
      routes: answers.map((a) => a.route),
      perPrompt: answers.map((a) => ({ client: round(a.client, 1), drafted: a.drafted, accepted: a.accepted }))
    })
  }
  const drafted = rounds.reduce((n, r) => n + r.drafted, 0)
  const accepted = rounds.reduce((n, r) => n + r.accepted, 0)
  return {
    tokensPerSecond: round(median(rounds.map((r) => r.client)), 2),
    serverTokensPerSecond: round(median(rounds.map((r) => r.server)), 2),
    drafted,
    accepted,
    kept: drafted > 0 ? round(accepted / drafted, 3) : null,
    kinds: [...new Set(rounds.flatMap((r) => r.kinds))],
    rounds,
    texts
  }
}

// (d) speculative.json: tokens per second with guesses off, with the
// default and with a draft model, on device A alone, and split over A and B
// through peer-llm tunnels with a round trip of each of `rtts` added between
// them (the tunnel frames delayed, as in latency), and the share of guesses
// kept. Every answer is checked word for word against the one without
// guesses on the same devices. Both devices get room for the largest
// guesser beyond an even split, so the split is the same with guesses and
// without.
async function speculative (bench, rtts, only = null) {
  const { a, b, log } = bench
  const model = bench.model.id
  const draft = bench.extra[0] || null
  // Guesses off always runs: the others are measured, and checked, against it.
  const configs = GUESSES.filter((c) => (c.id !== 'draft' || draft) && (!only || c.id === 'off' || only.includes(c.id)))
  // What the largest guesser takes, n-gram lookup's included, and a little
  // more, so whole blocks never leave a guesser just short of room.
  const room = Math.ceil(1.1 * Math.max(0, ...configs.map((c) => {
    a.engine.configure({ speculative: c.speculative })
    const all = a.engine.guesses(model)
    return Math.max(0, ...all.filter((g) => g.kind !== 'ngram').map((g) => g.bytes)) + (all.find((g) => g.kind === 'ngram')?.bytes || 0)
  })))
  const same = (base, texts) => base.map((t, i) => t === texts[i])
  // The machine is shared: how busy it was, as load averages over 1, 5 and
  // 15 minutes, when the section started and ended.
  const load = () => os.loadavg().map((v) => round(v, 2))
  const out = { configs: configs.map((c) => ({ id: c.id, speculative: c.speculative })), prompts: GUESS_PROMPTS, draft: draft ? { name: draft.name, bytes: draft.bytes } : null, load: { start: load() }, alone: {}, split: [], tcp: [] }

  log('  one device')
  await bench.setSplit(1)
  for (const c of configs) {
    a.engine.configure({ speculative: c.speculative })
    await bench.reset()
    const r = await guessRounds(bench, (prompt) => a.mesh.chat({ model, body: guessBody(prompt, bench.tokens), mode: 'delegate' }), bench.runs, out.alone.off?.tokensPerSecond)
    out.alone[c.id] = r
    log(`  alone, ${c.id}: ${r.tokensPerSecond} tokens/s${r.kept !== null ? `, ${Math.round(r.kept * 100)}% of ${r.drafted} guesses kept` : ''}`)
  }
  for (const c of configs) out.alone[c.id].same = same(out.alone.off.texts, out.alone[c.id].texts)

  log('  split over two devices')
  const caps = await bench.setSplit(2)
  a.box.usable = caps.head + room
  await bench.refresh(a)
  await bench.lend(b, { stage: true, memoryLimit: caps.stage + room })
  for (const c of configs) {
    a.engine.configure({ speculative: c.speculative })
    await bench.reset()
    await bench.planned(a.mesh, 'pipeline', 2)
    // The pipeline is built once for each setting; only the delay changes.
    await guessed(a.mesh.chat({ model, body: guessBody('Say OK.', 4), mode: 'pipeline' }))
    for (const rtt of rtts) {
      const delay = delayFrames([a.mesh, b.mesh], rtt / 2, TUNNEL_FRAMES)
      try {
        const base = out.split.find((x) => x.rtt === rtt)?.off?.tokensPerSecond
        const r = await guessRounds(bench, (prompt) => a.mesh.chat({ model, body: guessBody(prompt, bench.tokens), mode: 'pipeline' }), bench.runs, base)
        const effective = 2 * (median(delay.delays) ?? 0)
        let point = out.split.find((x) => x.rtt === rtt)
        if (!point) out.split.push((point = { rtt, effectiveRtt: {} }))
        point.effectiveRtt[c.id] = round(effective, 2)
        point[c.id] = r
        log(`  split, ${c.id}, RTT ${rtt} ms (${round(effective, 2)} as sent): ${r.tokensPerSecond} tokens/s${r.kept !== null ? `, ${Math.round(r.kept * 100)}% of ${r.drafted} guesses kept` : ''}`)
      } finally {
        delay.undo()
      }
    }
  }
  // The same split straight over llama.cpp's own TCP, through a proxy that
  // delays it: no tunnels, so a pass costs its work and its round trips and
  // nothing of the mesh's.
  log('  split over llama.cpp TCP')
  const layers = out.split[0]?.off?.rounds?.[0]?.routes?.[0]?.stages
  if (!Array.isArray(layers) || layers.length !== 2) throw new Error('No split to run over TCP')
  await bench.reset()
  const stage = await b.engine.startStage({ budget: caps.stage + room })
  const proxy = await delayProxy(stage.port)
  try {
    for (const c of configs) {
      a.engine.configure({ speculative: c.speculative })
      const layout = { key: `tcp-guess-${c.id}`, rpc: [`127.0.0.1:${proxy.port}`], split: layers, head: 1 }
      const ask = (prompt, tokens = bench.tokens) => a.engine.run(model, { kind: 'chat', body: guessBody(prompt, tokens) }, { layout })
      proxy.delay = 0
      await guessed(ask('Say OK.', 4))
      for (const rtt of rtts) {
        proxy.delay = rtt / 2
        const r = await guessRounds(bench, ask, bench.runs, out.tcp.find((x) => x.rtt === rtt)?.off?.tokensPerSecond)
        let point = out.tcp.find((x) => x.rtt === rtt)
        if (!point) out.tcp.push((point = { rtt }))
        point[c.id] = r
        log(`  tcp, ${c.id}, RTT ${rtt} ms: ${r.tokensPerSecond} tokens/s${r.kept !== null ? `, ${Math.round(r.kept * 100)}% of ${r.drafted} guesses kept` : ''}`)
      }
      await a.engine.release(model, layout.key)
    }
  } finally {
    await proxy.close()
    await stage.stop()
  }
  for (const point of [...out.split, ...out.tcp]) for (const c of configs) if (point[c.id]) point[c.id].same = same(point.off.texts, point[c.id].texts)
  a.engine.configure({ speculative: true })
  await bench.reset()
  out.load.end = load()
  return out
}

// Runs the sections in `only`. A section that fails is logged and left out;
// the others still run. Resolves to { throughput?, latency?, failure?,
// speculative? } with `errors` listing what failed. The speculative section
// runs on `target`, a model with prediction blocks, with `draft` beside it.
export async function run ({ llama, model, target = null, draft = null, only = SECTIONS, runs = 3, tokens = 256, latencyTokens = 128, guessTokens = 128, rtts = RTTS, guessRtts = GUESS_RTTS, guesses = null, failures = 3, port = 29200, log = () => {} } = {}) {
  const bench = new Bench({ llama, model, port, runs, tokens, log })
  const started = new Date().toISOString()
  const meta = (maxTokens, on = bench, file = model) => ({
    date: started,
    machine: on.info,
    model: { name: on.model?.name, file: path.basename(file), bytes: on.model?.bytes, blocks: on.plan?.blockCount },
    contextLength: CONTEXT,
    maxTokens,
    runs,
    note: 'The three devices are meshes in one Node process on one machine, and their llama.cpp processes share its GPU.'
  })
  const results = {}
  const errors = {}
  const section = async (name, fn) => {
    if (!only.includes(name)) return
    log(name)
    const t0 = Date.now()
    try {
      results[name] = await fn()
      log(`  ${name}: ${((Date.now() - t0) / 1000).toFixed(0)} s`)
    } catch (err) {
      // A plan that failed says why each device was left out.
      const why = (err?.plan?.reasons || []).map((r) => `${bench.device(r.id)?.name || r.id.slice(0, 8)}: ${r.reason}`).join(', ')
      errors[name] = String(err?.message ?? err) + (why ? ` (${why})` : '')
      log(`  ${name} failed: ${errors[name]}`)
      await bench.reset().catch(() => {})
    }
  }
  if (only.some((name) => name !== 'speculative')) {
    try {
      await bench.open()
      log(`  ${bench.model.name}, ${bench.plan.blockCount} blocks, on ${bench.info.gpu.join(', ') || 'CPU'}`)
      await section('throughput', async () => ({ ...await throughput(bench), ...meta(tokens) }))
      await section('latency', async () => ({ ...await latency(bench, rtts, latencyTokens), ...meta(latencyTokens) }))
      await section('failure', async () => ({ ...await failure(bench, failures), ...meta(1024) }))
    } finally {
      await bench.close()
    }
  }
  if (only.includes('speculative')) {
    if (!target) {
      log('speculative skipped: set PEER_LLM_TEST_MTP_MODEL to a model with prediction blocks (and PEER_LLM_TEST_DRAFT_MODEL to a draft) to run it')
    } else {
      const guessing = new Bench({ llama, model: target, extra: draft ? [draft] : [], port, runs, tokens: guessTokens, log })
      try {
        log('speculative')
        await guessing.open()
        log(`  ${guessing.model.name}, ${guessing.plan.blockCount} blocks${guessing.extra[0] ? `, draft ${guessing.extra[0].name}` : ''}, on ${guessing.info.gpu.join(', ') || 'CPU'}`)
        const t0 = Date.now()
        results.speculative = { ...await speculative(guessing, guessRtts, guesses), ...meta(guessTokens, guessing, target) }
        log(`  speculative: ${((Date.now() - t0) / 1000).toFixed(0)} s`)
      } catch (err) {
        errors.speculative = String(err?.message ?? err)
        log(`  speculative failed: ${errors.speculative}`)
      } finally {
        await guessing.close()
      }
    }
  }
  return Object.defineProperty(results, 'errors', { value: errors })
}

// One line for each section in `results`: { throughput, latency, failure }.
export function summarize (results) {
  const lines = {}
  const t = results.throughput
  if (t) {
    const tps = (id) => round(t.configs.find((c) => c.id === id)?.generation, 0) ?? '?'
    const cost = (n) => t.overhead.find((o) => o.devices === n)?.generation.msPerToken ?? '?'
    lines.throughput = `one device ${tps('local')} tokens/s; 2 devices ${tps('tcp-2')} over llama.cpp TCP and ${tps('mesh-2')} over peer-llm tunnels (${cost(2)} ms more per token); 3 devices ${tps('tcp-3')} and ${tps('mesh-3')} (${cost(3)} ms more)`
  }
  const l = results.latency
  if (l) {
    const ends = (s) => {
      const [first, last] = [s.points[0], s.points.at(-1)]
      return first ? `${s.mode || s.name} ${round(first[1], 0)} tokens/s at ${first[0]} ms to ${round(last[1], 0)} at ${last[0]} ms` : `${s.mode || s.name}: no points`
    }
    lines.latency = l.series.map(ends).join('; ')
  }
  const f = results.failure
  if (f) {
    const one = (name, s) => {
      if (s.next.ok === 0) return `${name}: error after ${s.errorAfterMs} ms (${Object.keys(s.errors).join(', ')}), no next request ran`
      return `${name}: error after ${s.errorAfterMs} ms (${Object.keys(s.errors).join(', ')}), next first token in ${s.next.firstTokenMs} ms on ${Object.keys(s.next.routes).join(' or ')}, the mesh left the device out in ${s.next.avoidedByMesh} of ${s.runs}`
    }
    lines.failure = `${one('stage crash', f.summary.stageCrash)}; ${one('device leaves', f.summary.deviceLeaves)}`
  }
  const r = f?.recovery
  if (r) {
    const one = (name, s) => {
      const on = s.withRecovery
      const off = s.without
      if (!on.runs) return `${name}: not measured`
      const again = off.next.ok ? `${off.next.pastMs} ms asked again` : 'no run asked again'
      return `${name}: carried on in ${on.carriedOn} of ${on.runs}, ${on.complete} whole, next token ${on.nextTokenMs} ms after the break and past ${r.breakAfter} at ${on.pastMs} ms, against ${again}`
    }
    const names = { executorDies: 'executor dies', executorDiesCold: 'executor dies, model not loaded', stageCrash: 'stage crash', deviceLeaves: 'device leaves' }
    lines.recovery = Object.entries(names).filter(([key]) => r.summary[key]).map(([key, name]) => one(name, r.summary[key])).join('; ')
  }
  const g = results.speculative
  if (g) {
    const ids = g.configs.map((c) => c.id)
    const kept = (r) => (r?.kept !== null && r?.kept !== undefined ? ` (${Math.round(r.kept * 100)}% kept)` : '')
    const alone = ids.map((id) => `${id} ${g.alone[id]?.tokensPerSecond ?? '?'}${kept(g.alone[id])}`).join(', ')
    const points = (list) => list.map((point) => `${point.rtt} ms: ${ids.map((id) => `${id} ${point[id]?.tokensPerSecond ?? '?'}`).join(', ')}`).join('; ')
    const differ = [g.alone, ...g.split, ...(g.tcp || [])].flatMap((x) => ids.flatMap((id) => x[id]?.same || [])).filter((v) => v === false).length
    lines.speculative = `tokens/s alone: ${alone}; split through the tunnels, by round trip added: ${points(g.split)}; over llama.cpp TCP: ${points(g.tcp || [])}; ${differ ? `${differ} answers differ` : 'every answer the same word for word'}`
  }
  return lines
}

if (isMain(import.meta.url)) {
  const opts = args()
  const llama = process.env.PEER_LLM_LLAMA_DIR
  const model = process.env.PEER_LLM_TEST_MODEL
  const only = typeof opts.only === 'string' ? opts.only.split(',').filter((s) => SECTIONS.includes(s)) : SECTIONS
  if (!llama || (!model && only.some((s) => s !== 'speculative'))) {
    console.error('bench/llama.js needs PEER_LLM_LLAMA_DIR (a llama.cpp b12063 folder) and PEER_LLM_TEST_MODEL (a GGUF file); speculative needs PEER_LLM_TEST_MTP_MODEL instead')
    process.exit(1)
  }
  // The engines kill their llama.cpp processes when this one exits.
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  const quick = !!opts.quick
  const results = await run({
    llama,
    model,
    target: process.env.PEER_LLM_TEST_MTP_MODEL || null,
    draft: process.env.PEER_LLM_TEST_DRAFT_MODEL || null,
    only,
    runs: Number(opts.runs) || (quick ? 1 : 3),
    tokens: Number(opts.tokens) || (quick ? 64 : 256),
    latencyTokens: Number(opts.tokens) || (quick ? 48 : 128),
    rtts: list(opts.rtts, quick ? [0, 5, 20] : RTTS),
    guessTokens: Number(opts.tokens) || (quick ? 48 : 128),
    guessRtts: list(opts['guess-rtts'], quick ? [0, 20] : GUESS_RTTS),
    guesses: typeof opts.guesses === 'string' ? opts.guesses.split(',') : null,
    failures: Number(opts.failures) || (quick ? 1 : 3),
    port: Number(opts.port) || 29200,
    log: (line) => console.error(line)
  })
  const dir = outputs({ quick, out: opts.out }).results
  for (const [name, data] of Object.entries(results)) console.error(`wrote ${await writeResult(name + '.json', data, dir)}`)
  for (const [name, line] of Object.entries(summarize(results))) console.error(`${name}: ${line}`)
  for (const [name, error] of Object.entries(results.errors)) console.error(`${name}: failed: ${error}`)
  if (Object.keys(results.errors).length) process.exitCode = 1
}
