// The kinds of device the emulated mesh is made of, and how fast each one
// runs a model. Pure: no network, no files.
//
// Every speed comes from somewhere. Three devices were measured on a home
// network (bench/results/home/devices.json: a MacBook Air M5, a Mac mini M1
// and a Raspberry Pi 5, on Qwen3.5 0.8B). For every other kind the speed is
// modeled from its memory bandwidth on a public spec sheet:
//
//   bytes per second a token's weights stream at = efficiency x bandwidth
//
// where the efficiency is fitted on the measured devices of the same class:
// Apple GPUs (the M5 and the M1) for every GPU, the Pi for every CPU. A
// token then takes (bytes it reads) / (that speed). Prompt speed and load
// time are modeled the same way, from what the measured devices did.
// Each number says whether it is measured, fitted or modeled.

export const MiB = 1024 ** 2
export const GiB = 1024 ** 3
const GB = 1e9

// What each source says, short enough for a results file.
export const SOURCES = Object.freeze({
  home: 'measured on a home network, bench/results/home/devices.json (2026-11-26)',
  m5: 'Apple, M5 announcement (October 2025): 153 GB/s unified memory bandwidth',
  m1: 'Apple M1: LPDDR4X-4266 on a 128-bit bus, 68.25 GB/s',
  m4pro: 'Apple, MacBook Pro tech specs: M4 Pro, 273 GB/s',
  m4max: 'Apple, Mac Studio tech specs: M4 Max (16-core CPU), 546 GB/s',
  pi5: 'Raspberry Pi 5 product brief: LPDDR4X-4267 on a 32-bit bus, 17.07 GB/s',
  a15: 'iPhone 13 mini: A15 with 4 GB LPDDR4X-4266 on a 64-bit bus, 34.1 GB/s (memory type from teardowns; Apple gives no figure)',
  a18: 'iPhone 16: A18 with 8 GB LPDDR5X-7500 on a 64-bit bus, 60 GB/s (memory type from teardowns; Apple gives no figure)',
  sd7g3: 'Qualcomm, Snapdragon 7 Gen 3 product brief: LPDDR5 at up to 3200 MHz, 51.2 GB/s on a 64-bit bus',
  sd8e: 'Qualcomm, Snapdragon 8 Elite product brief: LPDDR5X at up to 5300 MHz, 84.8 GB/s on a 64-bit bus',
  rtx4060m: 'NVIDIA, GeForce RTX 4060 Laptop GPU specs: 8 GB GDDR6, 128-bit, 256 GB/s',
  rtx4070: 'NVIDIA, GeForce RTX 4070 specs: 12 GB GDDR6X, 192-bit, 504 GB/s',
  rtx4090: 'NVIDIA, GeForce RTX 4090 specs: 24 GB GDDR6X, 384-bit, 1008 GB/s',
  ddr5: 'JEDEC DDR5-5600, two 64-bit channels: 89.6 GB/s',
  metal: "the GPU's share of unified memory as llama.cpp lists it (Metal's recommendedMaxWorkingSetSize): measured 25559 MiB on the 32 GB M5; two thirds of 8 GB and three quarters above 36 GB as macOS has given it",
  phone: "the phone app's own rule (peersky-mobile backend/ai/engine.mjs): 45% of the RAM on iOS, 50% on Android, compute 30, never a part of a split"
})

// The classes a device's speed is modeled by.
export const CLASSES = Object.freeze({
  gpu: 'llama.cpp on a GPU (Metal or CUDA)',
  cpu: "llama.cpp on the CPU's cores"
})

// Every kind of device in the emulated mesh. memory: bytes of RAM. gpu: the
// accelerator llama.cpp lists (name, total and free MiB), null for none.
// bandwidth: GB/s of the memory the model's weights stream from. measured:
// the device's name in the home results, for the three that were measured.
// disk: GB/s a model file loads at (modeled, see LOAD). phone: 'ios' or
// 'android' for a phone, which runs only whole models and holds no part of
// a split.
export const TYPES = Object.freeze([
  { id: 'iphone-13-mini', label: 'iPhone 13 mini (4 GB)', group: 'phone', phone: 'ios', platform: 'ios', arch: 'arm64', memory: 3853336576, memorySource: 'measured (an iPhone 13 mini)', gpu: null, class: 'gpu', bandwidth: 34.1, source: 'a15', disk: 1 },
  { id: 'iphone-16', label: 'iPhone 16 (8 GB)', group: 'phone', phone: 'ios', platform: 'ios', arch: 'arm64', memory: 8 * GiB, gpu: null, class: 'gpu', bandwidth: 60, source: 'a18', disk: 1 },
  { id: 'android-mid', label: 'Android, Snapdragon 7 Gen 3 (8 GB)', group: 'phone', phone: 'android', platform: 'android', arch: 'arm64', memory: 8 * GiB, gpu: null, class: 'cpu', bandwidth: 51.2, source: 'sd7g3', disk: 1 },
  { id: 'android-high', label: 'Android, Snapdragon 8 Elite (12 GB)', group: 'phone', phone: 'android', platform: 'android', arch: 'arm64', memory: 12 * GiB, gpu: null, class: 'cpu', bandwidth: 84.8, source: 'sd8e', disk: 1 },
  { id: 'macbook-air-m5', label: 'MacBook Air M5 (32 GB)', group: 'apple', platform: 'darwin', arch: 'arm64', memory: 32 * GiB, gpu: { id: 'MTL0', name: 'Apple M5', memory: 25559 }, class: 'gpu', bandwidth: 153, source: 'm5', measured: 'MacBook Air M5', disk: 0.76 },
  { id: 'mac-mini-m1', label: 'Mac mini M1 (8 GB)', group: 'apple', platform: 'darwin', arch: 'arm64', memory: 8 * GiB, gpu: { id: 'MTL0', name: 'Apple M1', memory: 5461 }, class: 'gpu', bandwidth: 68.25, source: 'm1', measured: 'Mac mini M1', disk: 0.76 },
  { id: 'macbook-pro-m4-pro', label: 'MacBook Pro M4 Pro (48 GB)', group: 'apple', platform: 'darwin', arch: 'arm64', memory: 48 * GiB, gpu: { id: 'MTL0', name: 'Apple M4 Pro', memory: 36864 }, class: 'gpu', bandwidth: 273, source: 'm4pro', disk: 0.76 },
  { id: 'mac-studio-m4-max', label: 'Mac Studio M4 Max (128 GB)', group: 'apple', platform: 'darwin', arch: 'arm64', memory: 128 * GiB, gpu: { id: 'MTL0', name: 'Apple M4 Max', memory: 98304 }, class: 'gpu', bandwidth: 546, source: 'm4max', disk: 0.76 },
  { id: 'laptop-rtx-4060', label: 'Windows laptop, RTX 4060 8 GB (16 GB RAM)', group: 'pc', platform: 'win32', arch: 'x64', memory: 16 * GiB, gpu: { id: 'CUDA0', name: 'NVIDIA GeForce RTX 4060 Laptop GPU', memory: 8188, free: 7300 }, class: 'gpu', bandwidth: 256, source: 'rtx4060m', disk: 0.76 },
  { id: 'desktop-rtx-4070', label: 'Windows desktop, RTX 4070 12 GB (32 GB RAM)', group: 'pc', platform: 'win32', arch: 'x64', memory: 32 * GiB, gpu: { id: 'CUDA0', name: 'NVIDIA GeForce RTX 4070', memory: 12282, free: 11300 }, class: 'gpu', bandwidth: 504, source: 'rtx4070', disk: 0.76 },
  { id: 'desktop-rtx-4090', label: 'Linux desktop, RTX 4090 24 GB (64 GB RAM)', group: 'pc', platform: 'linux', arch: 'x64', memory: 64 * GiB, gpu: { id: 'CUDA0', name: 'NVIDIA GeForce RTX 4090', memory: 24564, free: 23700 }, class: 'gpu', bandwidth: 1008, source: 'rtx4090', disk: 0.76 },
  { id: 'laptop-cpu', label: 'Linux laptop, CPU only (16 GB)', group: 'pc', platform: 'linux', arch: 'x64', memory: 16 * GiB, gpu: null, class: 'cpu', bandwidth: 89.6, source: 'ddr5', disk: 0.76 },
  { id: 'raspberry-pi-5', label: 'Raspberry Pi 5 (8 GB)', group: 'pi', platform: 'linux', arch: 'arm64', memory: 8317132800, memorySource: 'measured (a Raspberry Pi 5)', gpu: null, class: 'cpu', bandwidth: 17.07, source: 'pi5', measured: 'Raspberry Pi 5', disk: 0.09 }
])

export function typeOf (id) {
  const type = TYPES.find((t) => t.id === id)
  if (!type) throw new Error(`No device type ${id}`)
  return type
}

// RAM free on an idle device, for what llama.cpp may use on a machine
// without a GPU: what an idle desktop system leaves (modeled).
export function freeRam (type) {
  if (type.group === 'pi') return type.memory - 0.75 * GiB
  return type.memory - 2.5 * GiB
}

// GB/s a model file gives up experts at when they stay pages of it on the
// disk: the SDK's own first guess for the platform before a run measures it
// (lib/node/system.js readSpeed: 2 on Apple silicon, 1 elsewhere), and a
// Pi's microSD card (modeled).
export function readOf (type) {
  if (type.group === 'pi') return 0.09
  return type.platform === 'darwin' || type.platform === 'ios' ? 2 : 1
}

// Load and network numbers that no measurement here gives, stated once.
export const LOAD = Object.freeze({
  // GB/s a model file loads at from an SSD: the 19.4 GB DeepSeek 70B file
  // loaded in 25.4 s on the M5 (bench/results/home/deepseek-70b-alone.json),
  // used for every SSD. A Pi 5 boots from a microSD card, about 90 MB/s.
  ssd: 0.76,
  sd: 0.09
})

// The speeds the home results measured: tokens a second (as they arrived at
// the device that asked) and prompt tokens a second, per device, on the
// model whose header says a token reads `tokenBytes`.
export function measuredSpeeds (home) {
  const out = {}
  for (const r of home?.results || []) {
    if (r.mode !== 'delegate' || r.error || !(r.tokensPerSecond > 0) || r.ran?.length !== 1) continue
    out[r.ran[0]] = { tokensPerSecond: r.tokensPerSecond, prompt: r.prompt, firstTokenMs: r.firstTokenMs, promptTokens: r.promptTokens }
  }
  return out
}

// The points the fit takes: each measured device's speed on a model, as
// { type, tokensPerSecond, tokenBytes, prompt, source }. home: the home
// results; real: bench/results/real-split.json, the M5 on a 4B model, with
// what a token of it reads.
export function fitPoints ({ home, tokenBytes, real = null, realTokenBytes = null }) {
  const speeds = measuredSpeeds(home)
  const points = []
  for (const type of TYPES) {
    const m = type.measured && speeds[type.measured]
    if (m) points.push({ type: type.id, tokensPerSecond: m.tokensPerSecond, prompt: m.prompt, tokenBytes, source: 'home' })
  }
  if (real?.alone?.tokensPerSecond > 0 && realTokenBytes > 0) {
    points.push({ type: 'macbook-air-m5', tokensPerSecond: real.alone.tokensPerSecond, prompt: real.alone.prompt, tokenBytes: realTokenBytes, source: 'real-split' })
  }
  return points
}

// The M5 on Qwen3.5 4B Q6_K, measured with real llama.cpp on this machine
// (bench/results/real-split.json, 2026-11-27: 128 tokens after a prompt of
// 949, three runs, the device alone). A token reads the file less its
// header (the 0.8B file's, the same tokenizer): its embeddings are tied, as
// the caps in that result show (input and output layers 521 MB each).
export const REAL_4B = Object.freeze({ tokensPerSecond: 29.09, prompt: 862, tokenBytes: 3525956768 - 10961920, file: 'real-split.json' })

// Real llama.cpp split over meshes on this one machine, the frames between
// them delayed (bench/results/real-distances.json and real-split.json,
// 2026-11-27, 128 tokens after a prompt of about 950, medians of 3): tokens
// a second at each round trip, over 2 devices (12 + 12 blocks of Qwen3.5
// 0.8B) and 3 (8 + 8 + 8), and Qwen3.5 4B over 3 (11 + 10 + 11). None of
// these went into the fit: the emulation runs them again as a check.
export const REAL_SPLITS = Object.freeze({
  files: ['real-distances.json', 'real-split.json'],
  // first: the first token's ms, over 2 and over 3.
  small: [
    { rtt: 0, two: 127.84, three: 110.67, first: [535, 739] },
    { rtt: 10, two: 44.54, three: 26.19, first: [536, 1049] },
    { rtt: 15, two: 34.11, three: 20.37, first: [768, 881] },
    { rtt: 20, two: 28.39, three: 16.45, first: [841, 920] },
    { rtt: 80, two: 10.18, three: 5.46, first: [1533, 2442] },
    { rtt: 150, two: 5.88, three: 3.05, first: [943, 1496] }
  ],
  fourB: [{ rtt: 0, three: 27.92, first: 2098 }, { rtt: 10, three: 14.62, first: 2250 }, { rtt: 20, three: 10.83, first: 2289 }],
  fourBCaps: { head: 3053281444, stage: 1501767844 }
})

// The measured splits: { devices: [head first], layers, tokensPerSecond }.
export function measuredSplits (home) {
  return (home?.results || []).filter((r) => r.mode === 'pipeline' && !r.error && r.tokensPerSecond > 0).map((r) => ({ ran: r.ran, layers: r.layers, tokensPerSecond: r.tokensPerSecond, prompt: r.prompt }))
}

// Efficiency of one device: the share of its memory bandwidth a token's
// weights streamed at, once a fixed cost a token of `t0` ms is out.
export function efficiency (tokensPerSecond, tokenBytes, bandwidth, t0 = 0) {
  const ms = 1000 / tokensPerSecond - t0
  return (tokenBytes / (bandwidth * GB)) * 1000 / ms
}

// The model of a token's time on a device:
//
//   ms = t0 + bytes read / (efficiency x bandwidth)
//
// t0, a fixed cost a token (sampling, launching the GPU's work), comes from
// a device measured on two models of different sizes (the M5: Qwen3.5 0.8B
// on the home network, Qwen3.5 4B in bench/results/real-split.json), which
// gives both numbers exactly; every device is given that t0. Each measured
// device's efficiency is then what its own measurements give, and a
// device that was not measured gets the mean of the measured devices of its
// class. errors says how far the class's numbers are from each measurement,
// and how far they are with the device left out of its class (leave one
// out, for a class of more than one device).
//
// points: [{ type, tokensPerSecond, tokenBytes, prompt?, source }]
export function fit (points, types = TYPES) {
  const byType = new Map()
  for (const p of points) {
    const type = types.find((t) => t.id === p.type)
    if (!type) continue
    if (!byType.has(type.id)) byType.set(type.id, [])
    byType.get(type.id).push({ ...p, bandwidth: type.bandwidth, class: type.class, label: type.label })
  }
  // t0 from a device with two sizes: the line through its two points.
  let t0 = 0
  let t0From = null
  for (const [id, list] of byType) {
    const sizes = [...new Set(list.map((p) => p.tokenBytes))]
    if (sizes.length < 2) continue
    const [a, b] = list.slice().sort((x, y) => x.tokenBytes - y.tokenBytes)
    const slope = (1000 / b.tokensPerSecond - 1000 / a.tokensPerSecond) / (b.tokenBytes - a.tokenBytes)
    t0 = Math.max(0, 1000 / a.tokensPerSecond - slope * a.tokenBytes)
    t0From = id
    break
  }
  const devices = {}
  for (const [id, list] of byType) {
    const effs = list.map((p) => efficiency(p.tokensPerSecond, p.tokenBytes, p.bandwidth, t0))
    devices[id] = { eff: effs.reduce((a, b) => a + b, 0) / effs.length, class: list[0].class, points: list.length }
  }
  const classes = {}
  for (const c of Object.keys(CLASSES)) {
    const own = Object.entries(devices).filter(([, d]) => d.class === c)
    if (!own.length) continue
    const eff = own.reduce((a, [, d]) => a + d.eff, 0) / own.length
    // Prompt tokens a second per token a second of answer, on the small
    // model, for the devices of this class not measured: the slowest
    // measured chip's, since the M5's GPU has matrix units for it no other
    // device here has.
    const small = [...byType.values()].flat().filter((p) => p.class === c && p.prompt > 0).sort((a, b) => a.tokenBytes - b.tokenBytes || a.bandwidth - b.bandwidth)
    const slowest = small.length ? small.reduce((a, b) => (b.bandwidth < a.bandwidth ? b : a)) : null
    classes[c] = { eff, devices: own.map(([id]) => id), promptRatio: slowest ? slowest.prompt / slowest.tokensPerSecond : null }
  }
  const predict = (eff, p) => 1000 / (t0 + (p.tokenBytes / (eff * p.bandwidth * GB)) * 1000)
  const errors = []
  for (const [id, list] of byType) {
    const c = classes[list[0].class]
    const others = Object.entries(devices).filter(([other, d]) => other !== id && d.class === list[0].class)
    const loo = others.length ? others.reduce((a, [, d]) => a + d.eff, 0) / others.length : null
    for (const p of list) {
      const model = predict(c.eff, p)
      const out = predict(loo ?? c.eff, p)
      errors.push({
        type: id,
        label: p.label,
        source: p.source,
        tokenBytes: p.tokenBytes,
        measured: p.tokensPerSecond,
        model: round(model, 2),
        error: round((model - p.tokensPerSecond) / p.tokensPerSecond, 4),
        leaveOneOut: loo === null ? null : round(out, 2),
        leaveOneOutError: loo === null ? null : round((out - p.tokensPerSecond) / p.tokensPerSecond, 4)
      })
    }
  }
  return { t0, t0From, devices, classes, errors }
}

function round (v, digits) {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

// The two measured splits, each the M5 as the head (last, with the output
// layer) and one stage holding the first half of the blocks, give two
// numbers: the hop of a Wi-Fi split, from the split with the M1 (its time
// a token less what each device's part takes, by the speed model), and how
// much slower a CPU runs a part of a split than its share alone, from the
// split with the Pi once that hop is out: llama.cpp's RPC server uses half
// the CPU's threads by default. The Pi's ping was shorter than the M1's, so
// its hop is that much shorter. Times in ms: headMs, m1Ms, piMs are each
// part's time a token.
//
// The first tokens give the same for a prompt: what the M1 split's first
// token took past its two parts' prompt times is the prompt's activations
// on the Wi-Fi (gpuFirst, headPromptMs, m1PromptMs), and the Pi split's
// first token less that and the M5's part is the Pi's part as a stage
// (piFirst, piPromptMs: its part alone).
export function splitFit ({ gpuSplit, piSplit, headMs, m1Ms, piMs, rttM1, rttPi, roundTrips = 1.19, gpuFirst = null, piFirst = null, headPromptMs = 0, m1PromptMs = 0, piPromptMs = 0 }) {
  const hop = 1000 / gpuSplit - headMs - m1Ms
  const piHop = hop - roundTrips * (rttM1 - rttPi)
  const piStage = 1000 / piSplit - headMs - piHop
  const out = { hop, piHop, factor: piStage / piMs, headMs, m1Ms, piMs }
  if (gpuFirst > 0 && piFirst > 0 && piPromptMs > 0) {
    out.promptLink = gpuFirst - headPromptMs - m1PromptMs
    out.promptFactor = (piFirst - headPromptMs - out.promptLink) / piPromptMs
  }
  return out
}

// What one emulated device of `type` is: the speed numbers its fake
// llama.cpp programs pace tokens by, each with where it comes from.
// model: fit(); prompt: { tokensPerSecond, prompt } it was measured at on
// the small model, for its prompt speed.
export function speedOf (type, model, { measured = null, tokenBytes, stageFactor = 1, promptFactor = 1 } = {}) {
  const own = model.devices[type.id]
  const c = model.classes[type.class]
  if (!c) throw new Error(`No measured device in class ${type.class}`)
  const eff = own ? own.eff : c.eff
  const decode = eff * type.bandwidth
  // Prompt: what this device did on the small model, else its class's
  // ratio to the speed of an answer.
  const promptRatio = measured?.prompt > 0 ? measured.prompt / measured.tokensPerSecond : c.promptRatio
  const answer = 1000 / (model.t0 + (tokenBytes / (decode * GB)) * 1000)
  return {
    // GB/s a token's weights stream at, and ms a token costs besides.
    decode,
    t0: model.t0,
    decodeHow: own ? 'measured' : 'modeled',
    // GB/s of weights a prompt goes through, per prompt token.
    prompt: (answer * promptRatio * tokenBytes) / GB,
    promptHow: measured?.prompt > 0 ? 'measured' : 'modeled',
    // A part of a split on the CPU is slower (splitFit).
    stage: type.class === 'cpu' ? stageFactor : 1,
    stageHow: type.class === 'cpu' ? 'fitted on the Pi split' : 'assumed 1',
    // And slower again on a prompt (fitted on the Pi split's first token).
    stagePrompt: type.class === 'cpu' ? promptFactor : 1,
    disk: type.disk,
    diskHow: type.group === 'pi' ? 'modeled' : 'measured on the M5, used for every SSD'
  }
}

// Milliseconds a token takes on a device that streams `bytes` of weights
// for `share` of the model's blocks, as a part of a split when `stage`.
export function tokenMs (speed, bytes, { stage = false, share = 1 } = {}) {
  return ((speed.t0 || 0) * share + (bytes / (speed.decode * GB)) * 1000) * (stage ? speed.stage : 1)
}

// Milliseconds `tokens` prompt tokens take over `bytes` of weights.
export function promptMs (speed, bytes, tokens, { stage = false } = {}) {
  return (tokens * bytes / (speed.prompt * GB)) * 1000 * (stage ? speed.stagePrompt ?? speed.stage : 1)
}

// The capabilities a phone gives the mesh, by the phone app's own rule.
// reserve: the SDK's per-device reserve, which the phone counts smaller.
export function phoneMemory (type, { sdkReserve = 384 * MiB, phoneReserve = 256 * MiB } = {}) {
  const share = type.phone === 'ios' ? 0.45 : 0.5
  const budget = Math.floor(type.memory * share)
  return { total: type.memory, budget, usable: budget + Math.max(0, sdkReserve - phoneReserve) }
}

// A model's plan as the phone app gives it to the mesh (its phonePlan): a
// logits buffer for a batch of 128, not 512, and tied embeddings once.
export function phonePlan (plan) {
  if (!plan) return plan
  const out = { ...plan }
  if (Number.isFinite(plan.vocabSize) && plan.vocabSize > 0) out.vocabSize = Math.ceil(plan.vocabSize * 128 / 512)
  const tied = Number.isFinite(plan.tiedBytes) && plan.tiedBytes > 0 ? plan.tiedBytes : 0
  if (tied > 0) out.inputBytes = Math.max(0, (plan.inputBytes || 0) - tied)
  return out
}

// A mesh of `size` devices drawn from `mix` ({ typeId: share }), by largest
// remainder, so every size has the same mix as near as whole devices allow,
// and every device type with a share shows once the size allows. In a
// stable order: the types in mix order, then the devices of each type.
export function drawMix (size, mix) {
  const entries = Object.entries(mix).filter(([, w]) => w > 0)
  const total = entries.reduce((a, [, w]) => a + w, 0)
  const exact = entries.map(([id, w]) => ({ id, want: size * w / total }))
  const counts = exact.map((e) => ({ id: e.id, n: Math.floor(e.want), rest: e.want - Math.floor(e.want) }))
  let left = size - counts.reduce((a, c) => a + c.n, 0)
  const order = counts.map((c, i) => ({ c, i })).sort((a, b) => b.c.rest - a.c.rest || a.i - b.i)
  for (const { c } of order) {
    if (left <= 0) break
    c.n++
    left--
  }
  const out = []
  for (const c of counts) for (let k = 0; k < c.n; k++) out.push(c.id)
  return out
}

// The mix of an ordinary group of people's devices, as shares: phones are
// the most common, then laptops; a big desktop GPU or a Mac Studio is rare.
export const MIX = Object.freeze({
  'iphone-13-mini': 6,
  'iphone-16': 10,
  'android-mid': 12,
  'android-high': 6,
  'macbook-air-m5': 10,
  'mac-mini-m1': 8,
  'macbook-pro-m4-pro': 5,
  'mac-studio-m4-max': 2,
  'laptop-rtx-4060': 12,
  'desktop-rtx-4070': 8,
  'desktop-rtx-4090': 3,
  'laptop-cpu': 10,
  'raspberry-pi-5': 8
})

// Ordinary devices only, none of which holds a 70B model alone: phones,
// 8 GB Macs, Pis, laptops and desktops with 8 to 12 GB GPUs, CPU laptops.
export const ORDINARY = Object.freeze({
  'iphone-13-mini': 6,
  'iphone-16': 10,
  'android-mid': 12,
  'android-high': 6,
  'mac-mini-m1': 14,
  'laptop-rtx-4060': 16,
  'desktop-rtx-4070': 10,
  'laptop-cpu': 10,
  'raspberry-pi-5': 12
})
