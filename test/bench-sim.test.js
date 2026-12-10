// bench/sim: the speed model of the emulated devices and its fit, the plans
// derived from real headers' totals, the links, and one emulated split
// through peer-llm's real mesh, tunnels and engine.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { efficiency, fit, splitFit, speedOf, tokenMs, promptMs, drawMix, phoneMemory, phonePlan, typeOf, TYPES, MIX, ORDINARY, measuredSpeeds, fitPoints, REAL_4B, readOf, GiB } from '../bench/sim/devices.js'
import { deriveDense, deriveMoe, loadModels, entryOf } from '../bench/sim/models.js'
import { linkClass, pairRtt, hopModel, LinkLine, Uplink, CLASSES, TUNNEL_EXTRA } from '../bench/sim/links.js'
import { part, decodeMs, encode, Reader, COMPUTE, experts, tierMs } from '../bench/sim/wire.js'
import { lendOf } from '../bench/sim/device.js'
import { heldBy, placeDevices } from '../bench/sim/meshes.js'
import { rate, intact, gap } from '../bench/sim/scenarios.js'
import { memoryNeed } from '../lib/layers.js'
import { TYPES as FRAMES } from '../lib/protocol.js'
import { slowdown } from './helpers/timing.js'

const posix = process.platform !== 'win32'

const HOME = [
  { type: 'macbook-air-m5', tokensPerSecond: 161.8, prompt: 4450, tokenBytes: 521555200, source: 'home' },
  { type: 'mac-mini-m1', tokensPerSecond: 73.2, prompt: 1173, tokenBytes: 521555200, source: 'home' },
  { type: 'raspberry-pi-5', tokensPerSecond: 12.1, prompt: 91, tokenBytes: 521555200, source: 'home' },
  { type: 'macbook-air-m5', tokensPerSecond: 29.09, prompt: 862, tokenBytes: 3514994848, source: 'real-split' }
]

test('the efficiency is the share of the bandwidth a token streams at', () => {
  // 100 tokens/s of a model that reads 0.5 GB a token is 50 GB/s; with a
  // fixed 5 ms of each 10 ms token, 100 GB/s.
  assert.equal(efficiency(100, 0.5e9, 100), 0.5)
  assert.ok(Math.abs(efficiency(100, 0.5e9, 100, 5) - 1) < 1e-12)
  const model = fit(HOME)
  // The fixed cost a token: the line through the M5's two models.
  const slope = (1000 / 29.09 - 1000 / 161.8) / (3514994848 - 521555200)
  assert.ok(Math.abs(model.t0 - (1000 / 161.8 - slope * 521555200)) < 1e-9)
  assert.equal(model.t0From, 'macbook-air-m5')
  // The M5's efficiency then fits both of its points exactly.
  const m5 = model.devices['macbook-air-m5'].eff
  for (const p of HOME.filter((x) => x.type === 'macbook-air-m5')) {
    assert.ok(Math.abs(1000 / (model.t0 + p.tokenBytes / (m5 * 153e9) * 1000) - p.tokensPerSecond) < 1e-6)
  }
  // A class's efficiency is the mean of its measured devices'.
  assert.ok(Math.abs(model.classes.gpu.eff - (m5 + model.devices['mac-mini-m1'].eff) / 2) < 1e-12)
  assert.deepEqual(model.classes.gpu.devices, ['macbook-air-m5', 'mac-mini-m1'])
  assert.deepEqual(model.classes.cpu.devices, ['raspberry-pi-5'])
  // The error of the class's numbers on each measurement, and with the
  // device left out of its class.
  const e1 = model.errors.find((e) => e.type === 'mac-mini-m1')
  assert.ok(e1.error > 0 && e1.error < 0.1)
  assert.ok(e1.leaveOneOutError > e1.error)
  assert.equal(model.errors.filter((e) => e.type === 'macbook-air-m5').length, 2)
  // The Pi is its class alone: no error, and nothing to leave out.
  const pi = model.errors.find((e) => e.type === 'raspberry-pi-5')
  assert.equal(pi.error, 0)
  assert.equal(pi.leaveOneOut, null)
  // The slowest measured chip's prompt ratio stands for the class.
  assert.ok(Math.abs(model.classes.gpu.promptRatio - 1173 / 73.2) < 1e-9)
  // With one size only there is no fixed cost to fit.
  assert.equal(fit(HOME.slice(0, 3)).t0, 0)
})

test('a measured device keeps its own speed, another is modeled from its bandwidth', () => {
  const model = fit(HOME)
  const bytes = 521555200
  const m5 = speedOf(typeOf('macbook-air-m5'), model, { measured: { tokensPerSecond: 161.8, prompt: 4450 }, tokenBytes: bytes, stageFactor: 2 })
  assert.equal(m5.decodeHow, 'measured')
  assert.ok(Math.abs(1000 / tokenMs(m5, bytes) - 161.8) < 1e-6)
  assert.ok(Math.abs(promptMs(m5, bytes, 950) - 1000 * 950 / 4450) < 1e-6)
  const gpu = speedOf(typeOf('desktop-rtx-4070'), model, { tokenBytes: bytes, stageFactor: 2 })
  assert.equal(gpu.decodeHow, 'modeled')
  assert.ok(Math.abs(gpu.decode - model.classes.gpu.eff * 504) < 1e-9)
  assert.equal(gpu.t0, model.t0)
  // Only a CPU is slower as a part of a split; a part pays its share of
  // the fixed cost.
  assert.equal(gpu.stage, 1)
  const cpu = speedOf(typeOf('laptop-cpu'), model, { tokenBytes: bytes, stageFactor: 2 })
  assert.equal(cpu.stage, 2)
  assert.ok(Math.abs(tokenMs(cpu, 1e9, { stage: true }) - 2 * tokenMs(cpu, 1e9)) < 1e-9)
  assert.ok(Math.abs(tokenMs(gpu, 0, { share: 0.25 }) - model.t0 / 4) < 1e-12)
})

test('the splits give the Wi-Fi hop and how much slower a CPU runs a part', () => {
  // Parts of 6, 8 and 50 ms; a split with the M1 with a 20 ms hop, and one
  // with the Pi as a part 1.5x slower and its ping 2 ms shorter.
  const gpuSplit = 1000 / (6 + 8 + 20)
  const piSplit = 1000 / (6 + 1.5 * 50 + 20 - 1.19 * 2)
  const out = splitFit({ gpuSplit, piSplit, headMs: 6, m1Ms: 8, piMs: 50, rttM1: 10, rttPi: 8 })
  assert.ok(Math.abs(out.hop - 20) < 1e-9)
  assert.ok(Math.abs(out.factor - 1.5) < 1e-9)
  assert.equal(out.promptFactor, undefined)
  // First tokens: the M1 split's past its parts is the link's share of the
  // prompt; the Pi split's past that and the head's is the Pi's part.
  const prompts = splitFit({ gpuSplit, piSplit, headMs: 6, m1Ms: 8, piMs: 50, rttM1: 10, rttPi: 8, gpuFirst: 2000, headPromptMs: 100, m1PromptMs: 300, piFirst: 10000, piPromptMs: 1000 })
  assert.equal(prompts.promptLink, 1600)
  assert.equal(prompts.promptFactor, 8.3)
})

test('a mesh of any size has the mix, as near as whole devices allow', () => {
  const ten = drawMix(10, { a: 1, b: 1 })
  assert.equal(ten.filter((t) => t === 'a').length, 5)
  for (const size of [10, 25, 50, 100]) {
    const list = drawMix(size, MIX)
    assert.equal(list.length, size)
    const total = Object.values(MIX).reduce((a, b) => a + b, 0)
    for (const [id, w] of Object.entries(MIX)) {
      const n = list.filter((t) => t === id).length
      assert.ok(Math.abs(n - size * w / total) < 1, `${id} at ${size}`)
    }
  }
  // Ordinary devices: none holds a 70B model alone.
  const models = loadModels()
  for (const id of Object.keys(ORDINARY)) assert.ok(lendOf(typeOf(id)) < models['deepseek-70b-q2'].need, id)
})

test('every device lends what peer-llm\'s own rules give it', () => {
  // An 8 GB Mac keeps 6 GiB of its RAM; the M5 lends its GPU share less
  // the margin (22.96 GiB, as on the real one); a discrete GPU its free
  // memory; a phone 45% (iOS) or half (Android) of its RAM.
  assert.equal(lendOf(typeOf('mac-mini-m1')), 2 * GiB)
  assert.ok(Math.abs(lendOf(typeOf('macbook-air-m5')) / GiB - 22.96) < 0.01)
  assert.equal(lendOf(typeOf('laptop-rtx-4060')), 7300 * 1024 ** 2)
  assert.ok(Math.abs(lendOf(typeOf('raspberry-pi-5')) - (8317132800 - 6 * GiB)) < 1)
  const iphone = phoneMemory(typeOf('iphone-13-mini'))
  assert.equal(iphone.budget, Math.floor(3853336576 * 0.45))
  assert.equal(phoneMemory(typeOf('android-mid')).budget, Math.floor(8 * GiB * 0.5))
  // The phone's plan: a logits buffer for 128 tokens, tied embeddings once.
  const p = phonePlan({ vocabSize: 1000, inputBytes: 500, tiedBytes: 200 })
  assert.equal(p.vocabSize, 250)
  assert.equal(p.inputBytes, 300)
  // Phones and Pis keep the small model only; hubs keep the large ones.
  assert.deepEqual(heldBy('iphone-16'), ['qwen-0.8b'])
  assert.ok(heldBy('desktop-rtx-4070').includes('llama-70b-q4'))
  assert.ok(!heldBy('desktop-rtx-4070', { planOnly: true }).includes('deepseek-v3.1'))
  assert.ok(heldBy('desktop-rtx-4090', { planOnly: true }).includes('deepseek-v3.1'))
  // Models planned but never run stay out of meshes that run answers.
  assert.ok(!heldBy('desktop-rtx-4090').includes('deepseek-v3.1'))
  for (const t of TYPES) assert.ok(lendOf(t) > 0, t.id)
})

test('derived plans need what the real file needs at 8k, to the byte', () => {
  const plan = deriveDense({ name: 'x', arch: 'llama', quant: 'Q4_K_M', blocks: 80, parameters: 70e9, fileBytes: 42520398432, needBytes: 45862207744, vocab: 128256, embedding: 8192, input: 591003648, output: 861880320, kvPerBlock: 4096 })
  assert.equal(memoryNeed(plan, { contextLength: 8192 }).total, 45862207744)
  assert.equal(plan.layerBytes.length, 80)
  assert.equal(plan.kvBytesPerToken[0], 4096)
  // A token reads its blocks and the output layer.
  assert.equal(plan.activeBytes, plan.layerBytes.reduce((a, b) => a + b, 0) + 861880320)
  const tied = deriveDense({ name: 'y', arch: 'gemma4', quant: 'Q4_0', blocks: 42, parameters: 7.5e9, fileBytes: 4.59e9, needBytes: 6.47e9, headerBytes: 4e6, vocab: 262144, embedding: 2560, input: 377487360, output: 377487360, tied: true })
  assert.equal(memoryNeed(tied, { contextLength: 8192 }).total, 6.47e9)
  assert.equal(tied.tiedBytes, 377487360)
  const moe = deriveMoe({ name: 'z', arch: 'gpt-oss', quant: 'MXFP4', blocks: 36, parameters: 116e9, fileBytes: 63387346208, needBytes: 64792785152, headerBytes: 13404376, vocab: 201088, embedding: 2880, experts: { count: 128, used: 4, bytes: 61073326080, activeBytes: 3594210048 } })
  assert.equal(memoryNeed(moe, { contextLength: 8192 }).total, 64792785152)
  assert.equal(moe.expertLayerBytes.reduce((a, b) => a + b, 0), 61073326080)
  assert.equal(moe.activeLayerBytes.reduce((a, b) => a + b, 0) + moe.outputBytes, 3594210048)
  // A store entry says how many bytes are experts, as the real store does:
  // a device without the file plans with it.
  const k2 = loadModels()['kimi-k2-1bit']
  assert.equal(entryOf(k2).expertBytes, k2.plan.expertLayerBytes.reduce((a, b) => a + b, 0))
  assert.equal(entryOf(loadModels()['llama-70b-q4']).expertBytes, undefined)
  // Every saved plan needs what its file needs.
  for (const m of Object.values(loadModels())) assert.ok(Math.abs(m.need - m.needBytes) < 1e6, m.key)
})

test('a part holds its blocks, KV cache and reserve, and reads its blocks', () => {
  const plan = { blockCount: 4, layerBytes: [10, 10, 10, 10], activeLayerBytes: [10, 10, 10, 10], kvBytesPerToken: [1, 1, 1, 1], inputBytes: 5, outputBytes: 7, otherBytes: 0, vocabSize: 2 }
  const first = part(plan, { start: 0, end: 2, head: true, last: false, ctx: 100 })
  assert.equal(first.memory, 20 + 200 + 384 * 1024 * 1024 + 5)
  assert.equal(first.reads, 20)
  const last = part(plan, { start: 2, end: 4, head: false, last: true, ctx: 100 })
  assert.equal(last.reads, 27)
  assert.equal(last.memory, 20 + 200 + 384 * 1024 * 1024 + 7 + 2 * 512 * 4)
  // A batch of sequences costs a little more than one, as `batch` says.
  const speed = { decode: 1, stage: 2, batch: 0.25, t0: 8 }
  assert.equal(decodeMs(speed, 1e9, { share: 0 }), 1000)
  assert.equal(decodeMs(speed, 1e9, { batch: 3, share: 0 }), 1500)
  assert.equal(decodeMs(speed, 1e9, { stage: true, share: 0 }), 2000)
  assert.equal(decodeMs(speed, 1e9, { share: 0.5 }), 1004)
})

test('experts kept outside fast memory: RAM first, then the file on disk', () => {
  // Four blocks of 100 bytes, 80 of them experts; a token reads 30 of a
  // block, 10 of its experts.
  const plan = { blockCount: 4, layerBytes: [100, 100, 100, 100], activeLayerBytes: [30, 30, 30, 30], expertLayerBytes: [80, 80, 80, 80], kvBytesPerToken: [0, 0, 0, 0], inputBytes: 0, outputBytes: 0, otherBytes: 0, vocabSize: 0 }
  const p = part(plan, { start: 0, end: 4, head: true, last: false, ctx: 1 })
  // Two blocks' experts in CPU memory, 100 bytes of RAM for them.
  const two = experts(plan, p, { cpuBlocks: 2, ram: 100, mmap: true })
  assert.equal(two.ram, 100)
  assert.equal(two.disk, 60)
  assert.equal(two.memory, p.memory - 160)
  assert.ok(Math.abs(two.active.ram - 20 * 100 / 160) < 1e-9)
  assert.ok(Math.abs(two.active.disk - 20 * 60 / 160) < 1e-9)
  assert.ok(Math.abs(two.active.fast - (p.reads - 20)) < 1e-9)
  // Without the file mapped, what RAM cannot hold is short.
  assert.equal(experts(plan, p, { cpuBlocks: 2, ram: 100 }).short, 60)
  // A device without flags (no GPU) keeps out as few blocks' experts as it
  // must, from the first.
  const cpu = experts(plan, p, { mmap: true, fast: p.memory - 100 })
  assert.equal(cpu.blocks, 2)
  assert.equal(experts(plan, p, { mmap: true, fast: Infinity }), null)
  // A dense model has no experts to place.
  assert.equal(experts({ ...plan, expertLayerBytes: [0, 0, 0, 0] }, p, { cpuBlocks: 2 }), null)
  // A token reads them at the tier's speed; a prompt batch at most all of them.
  const speed = { ram: 1, read: 0.5 }
  assert.ok(Math.abs(tierMs(speed, two) - (two.active.ram / 1e9 + two.active.disk / 0.5e9) * 1000) < 1e-12)
  assert.ok(Math.abs(tierMs(speed, two, { kind: 'prompt', tokens: 1e6 }) - (100 / 1e9 + 60 / 0.5e9) * 1000) < 1e-12)
  assert.equal(readOf(typeOf('macbook-air-m5')), 2)
  assert.equal(readOf(typeOf('desktop-rtx-4090')), 1)
  // The trillion-parameter files are kept only for the meshes that run them.
  assert.ok(!heldBy('mac-studio-m4-max').includes('kimi-k2-1bit'))
  assert.ok(heldBy('mac-studio-m4-max', { giant: true }).includes('kimi-k3-4bit'))
})

test('the stand-ins\' messages go through whole, however the bytes come', () => {
  const got = []
  const reader = new Reader((type, json, payload) => got.push({ type, json, bytes: payload.byteLength }))
  const a = encode(COMPUTE, { tokens: 2 }, Buffer.alloc(1000))
  const b = encode(COMPUTE, { tokens: 1 })
  const all = Buffer.concat([a, b])
  for (let i = 0; i < all.length; i += 7) reader.push(all.subarray(i, i + 7))
  assert.deepEqual(got, [{ type: COMPUTE, json: { tokens: 2 }, bytes: 1000 }, { type: COMPUTE, json: { tokens: 1 }, bytes: 0 }])
})

test('links: a class by place, a round trip in its range, the same both ways', () => {
  const at = (home, city, region) => ({ home, city, region })
  assert.equal(linkClass(at('a', 'x', 'r'), at('a', 'x', 'r')), 'wifi')
  assert.equal(linkClass(at('a', 'x', 'r'), at('b', 'x', 'r')), 'city')
  assert.equal(linkClass(at('a', 'x', 'r'), at('b', 'y', 'r')), 'far')
  assert.equal(linkClass(at('a', 'x', 'r'), at('b', 'y', 's')), 'world')
  for (const cls of Object.keys(CLASSES)) {
    const ms = pairRtt('one', 'two', cls)
    assert.equal(ms, pairRtt('two', 'one', cls))
    assert.ok(ms >= CLASSES[cls].rtt[0] && ms <= CLASSES[cls].rtt[1])
  }
  // The hop model at the measured Wi-Fi ping is the measured hop.
  assert.ok(Math.abs(hopModel(10) - 21.5) < 0.5)
  const places = placeDevices(['iphone-13-mini', 'laptop-cpu', 'laptop-cpu', 'raspberry-pi-5'], { layout: 'world', homeSize: 2, first: ['iphone-13-mini'] })
  assert.equal(places[0].type, 'iphone-13-mini')
  assert.equal(new Set(places.map((p) => p.place.region)).size, 2)
  assert.deepEqual(places.map((p) => p.name).sort(), ['cpulaptop-1', 'cpulaptop-2', 'iphone13mini-1', 'pi5-1'])
})

test('a link delays every frame, keeps their order, and holds the tunnels\' longer', async () => {
  const got = []
  const t0 = performance.now()
  const line = new LinkLine((frame) => got.push({ type: frame[0], at: performance.now() - t0 }), { oneWay: 20, extra: 15, uplink: new Uplink(8) })
  line.push(Buffer.from([FRAMES.TUNNEL_DATA, ...new Array(999).fill(0)]))
  line.push(Buffer.from([FRAMES.PING]))
  await new Promise((resolve) => setTimeout(resolve, 80))
  // 1000 bytes at 8 Mbit/s take 1 ms to leave, then 20 ms, then 15 more
  // for a tunnel frame; the ping behind it waits for it.
  assert.deepEqual(got.map((g) => g.type), [FRAMES.TUNNEL_DATA, FRAMES.PING])
  assert.ok(got[0].at >= 35.5 && got[0].at < 60, `tunnel frame at ${got[0].at}`)
  assert.ok(got[1].at >= got[0].at)
  line.kill()
  line.push(Buffer.from([FRAMES.PING]))
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(got.length, 2)
  assert.ok(TUNNEL_EXTRA > 0)
})

test('the fit takes the home results and the 4B run of real llama.cpp', () => {
  const home = { results: [{ mode: 'delegate', ran: ['MacBook Air M5'], tokensPerSecond: 161.8, prompt: 4450 }, { mode: 'delegate', ran: ['Mac mini M1'], tokensPerSecond: 73.2, prompt: 1173 }] }
  const points = fitPoints({ home, tokenBytes: 521555200, real: { alone: { tokensPerSecond: REAL_4B.tokensPerSecond, prompt: REAL_4B.prompt } }, realTokenBytes: REAL_4B.tokenBytes })
  assert.deepEqual(points.map((p) => [p.type, p.source]), [['macbook-air-m5', 'home'], ['mac-mini-m1', 'home'], ['macbook-air-m5', 'real-split']])
  // A part's time a token is its share of the fixed cost and its bytes.
  const plan = loadModels()['qwen-4b-check'].plan
  assert.equal(part(plan, { start: 0, end: 8, head: false, last: false, ctx: 4096 }).share, 0.25)
})

test('answers: speed as tokens arrive, text intact, the longest pause', () => {
  assert.equal(rate([0, 100, 200]), 10)
  assert.equal(rate([5]), null)
  assert.equal(intact(' w1 w2 w3', 3), true)
  assert.equal(intact(' w1 w2 w2 w3', 3), false)
  assert.equal(intact(' w1 w3', 3), false)
  assert.equal(gap([0, 10, 50, 60]), 40)
  assert.deepEqual(measuredSpeeds({ results: [{ mode: 'delegate', ran: ['A'], tokensPerSecond: 5, prompt: 9 }, { mode: 'delegate', error: 'x' }] }), { A: { tokensPerSecond: 5, prompt: 9, firstTokenMs: undefined, promptTokens: undefined } })
})

test('an emulated split runs at the speed the home network measured', { skip: posix ? false : 'the stand-in programs are shell scripts', timeout: 180_000 }, async () => {
  const { Cluster } = await import('../bench/sim/cluster.js')
  const { capacities } = await import('../bench/llama.js')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-sim-test-'))
  const place = { home: 'h', city: 'c', region: 'r' }
  const small = { engine: { contextLength: 4096, parallel: 1 }, mesh: { scheduler: { contextLength: 4096 } }, place, held: ['qwen-0.8b'] }
  const cluster = new Cluster({ root, port: 29690, workers: 1, devices: [{ name: 'M5', type: 'macbook-air-m5', ...small }, { name: 'M1', type: 'mac-mini-m1', ...small }], links: { rtts: { 'M5|M1': 10 } } })
  try {
    await cluster.start()
    await cluster.link({ timeout: 60_000 })
    const q = loadModels()['qwen-0.8b']
    // The stage reads its blocks off its disk, as after a first load.
    await cluster.setSettings({ diskScale: 1, netScale: 0 })
    await cluster.focus('M5', { names: ['M1'], self: true, caps: capacities(q.plan, 2, 4096) })
    const plan = await cluster.plan('M5', { model: q.id, mode: 'pipeline' })
    assert.equal(plan.mode, 'pipeline')
    assert.deepEqual(plan.stages.map((s) => s.layers), [12, 12])
    const body = (n) => ({ messages: [{ role: 'user', content: 'word '.repeat(200) }], max_tokens: n })
    await cluster.chat('M5', { model: q.id, mode: 'pipeline', body: body(4) })
    const r = await cluster.chat('M5', { model: q.id, mode: 'pipeline', body: body(48) })
    assert.equal(r.error, null)
    assert.ok(intact(r.text, 48))
    // 31.8 tokens/s measured over the home Wi-Fi; a slower or busier
    // computer (a CI runner) runs the emulation slower, never faster.
    const tps = rate(r.times)
    assert.ok(tps > 31.8 * 0.75 / slowdown() && tps < 31.8 * 1.1, `${tps} tokens/s`)
  } finally {
    await cluster.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
