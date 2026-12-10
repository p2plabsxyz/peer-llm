// What the emulated llama-server and ggml-rpc-server share: the messages a
// head sends its stages after llama.cpp's own HELLO, the device's numbers,
// a precise sleep, and what a part of a model holds and reads.
//
// A message is [u32 length][u8 type][u32 json length][json][payload]. The
// payload of COMPUTE is the activations, the size llama.cpp sends: a float
// per embedding value per token, both ways, so the bytes on the tunnels are
// the real ones.

import fs from 'node:fs'
import { performance } from 'node:perf_hooks'

export const LOAD = 1
export const COMMIT = 2
export const COMPUTE = 3
export const PING = 4
export const REPLY = 5

// llama.cpp's HELLO: command 14, an 8-byte size of 24, then 24 bytes.
export const HELLO_LENGTH = 33

export function encode (type, json = {}, payload = null) {
  const body = Buffer.from(JSON.stringify(json))
  const extra = payload ? payload.byteLength : 0
  const out = Buffer.allocUnsafe(9 + body.byteLength + extra)
  out.writeUInt32LE(5 + body.byteLength + extra, 0)
  out[4] = type
  out.writeUInt32LE(body.byteLength, 5)
  body.copy(out, 9)
  if (payload) payload.copy(out, 9 + body.byteLength)
  return out
}

// Reads messages off a socket's data, in order, after `skip` bytes.
export class Reader {
  constructor (onmessage) {
    this.onmessage = onmessage
    this.buf = Buffer.alloc(0)
  }

  push (data) {
    this.buf = this.buf.byteLength ? Buffer.concat([this.buf, data]) : data
    for (;;) {
      if (this.buf.byteLength < 4) return
      const length = this.buf.readUInt32LE(0)
      if (length > 512 * 1024 * 1024) throw new Error('message too large')
      if (this.buf.byteLength < 4 + length) return
      const type = this.buf[4]
      const jsonLength = this.buf.readUInt32LE(5)
      const json = JSON.parse(this.buf.subarray(9, 9 + jsonLength).toString())
      const payload = this.buf.subarray(9 + jsonLength, 4 + length)
      this.buf = this.buf.subarray(4 + length)
      this.onmessage(type, json, payload)
    }
  }
}

// A sleep good to a fraction of a millisecond: a timer to a millisecond
// before, then setImmediate for the rest.
export function sleep (ms) {
  const until = performance.now() + ms
  return new Promise((resolve) => {
    const spin = () => {
      const left = until - performance.now()
      if (left <= 0.05) return resolve()
      if (left > 1.2) setTimeout(spin, left - 1)
      else setImmediate(spin)
    }
    spin()
  })
}

export function readJson (file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

// The run settings every fake reads as it starts: diskScale and netScale
// scale the modeled time a part of a model takes to load from a disk and
// over the network (0: at once; the time it would have taken is still
// recorded).
export function settings (device) {
  return { diskScale: 1, netScale: 1, ...readJson(device.settings, {}) }
}

const RESERVE = 384 * 1024 * 1024
const UBATCH = 512

function sumOf (list, from, to) {
  let s = 0
  for (let i = from; i < to; i++) s += list?.[i] > 0 ? list[i] : 0
  return s
}

// What a device running blocks [start, end) of a plan holds (bytes, as
// peer-llm's layer manager counts them) and reads per token. head: it keeps
// the input layer; last: the output layer and the logits buffer.
export function part (plan, { start, end, head, last, ctx }) {
  let memory = sumOf(plan.layerBytes, start, end) + sumOf(plan.kvBytesPerToken, start, end) * ctx + RESERVE
  let reads = sumOf(plan.activeLayerBytes || plan.layerBytes, start, end)
  if (head) memory += (plan.inputBytes || 0) + (plan.otherBytes || 0)
  if (last) {
    memory += (plan.outputBytes || 0) + (plan.vocabSize || 0) * UBATCH * 4
    reads += plan.outputBytes || 0
  }
  return { start, end, memory, reads, share: plan.blockCount > 0 ? (end - start) / plan.blockCount : 1, weights: sumOf(plan.layerBytes, start, end) + (last ? plan.outputBytes || 0 : 0) }
}

// ms a device takes for a token over `reads` bytes of `share` of the
// model's blocks (its part of the fixed cost a token, t0), for `batch`
// sequences at once: memory-bound, so a batch costs a little more than one.
export function decodeMs (speed, reads, { batch = 1, stage = false, share = 1 } = {}) {
  const one = ((speed.t0 || 0) * share + (reads / (speed.decode * 1e9)) * 1000) * (stage ? speed.stage : 1)
  return one * (1 + (speed.batch ?? 0) * (batch - 1))
}

export function promptMs (speed, reads, tokens, { stage = false } = {}) {
  return (tokens * reads / (speed.prompt * 1e9)) * 1000 * (stage ? speed.stagePrompt ?? speed.stage : 1)
}

// Where the experts of a device's part go, as peer-llm's layer manager
// places them (lib/layers.js placeRange) and llama.cpp then keeps them:
// the experts of the first `cpuBlocks` blocks of the part leave fast
// memory, into the RAM lent for experts (`ram` bytes) and, with the model
// file mapped (`mmap`), the rest stay pages of the file on disk; a cache of
// `cache` bytes in fast memory holds that share of them. With cpuBlocks
// null and `mmap`, a device whose fast memory (`fast`) cannot hold the part
// keeps as few blocks' experts out as it must, from the first. Returns the
// bytes in each tier and what a token reads from each, or null for a dense
// model or a part that keeps every expert in fast memory.
export function experts (plan, p, { cpuBlocks = null, mmap = false, cache = 0, fast = Infinity, ram = 0 } = {}) {
  const ex = plan.expertLayerBytes
  if (!Array.isArray(ex) || !ex.some((b) => b > 0)) return null
  const active = plan.activeLayerBytes || plan.layerBytes
  let n = cpuBlocks
  if (n === null) {
    if (!(mmap && p.memory > fast)) return null
    n = 0
    let out = 0
    while (n < p.end - p.start && p.memory - out > fast) out += ex[p.start + n++] || 0
  }
  n = Math.min(n, p.end - p.start)
  if (n <= 0) return null
  let cpu = 0
  let cpuActive = 0
  for (let i = p.start; i < p.start + n; i++) {
    const layer = plan.layerBytes[i] || 0
    const e = Math.min(layer, ex[i] || 0)
    cpu += e
    cpuActive += e > 0 ? Math.min(e, Math.max(0, (active[i] || 0) - (layer - e))) : 0
  }
  const inRam = Math.min(cpu, ram)
  const onDisk = mmap ? cpu - inRam : 0
  const hit = cpu > 0 ? Math.min(1, cache / cpu) : 0
  const ramActive = cpu > 0 ? cpuActive * (inRam / cpu) * (1 - hit) : 0
  const diskActive = cpu > 0 ? cpuActive * (onDisk / cpu) * (1 - hit) : 0
  return {
    blocks: n,
    memory: p.memory - cpu + cache,
    ram: inRam,
    disk: onDisk,
    short: Math.max(0, cpu - inRam - onDisk),
    active: { fast: p.reads - ramActive - diskActive, ram: ramActive, disk: diskActive }
  }
}

// ms a step takes on the experts kept outside fast memory: what a token
// reads of them at the CPU's speed from RAM and at the disk's, for each
// sequence of the batch; a prompt batch reads at most all of them.
export function tierMs (speed, tiers, { kind = 'decode', tokens = 1 } = {}) {
  if (!tiers) return 0
  const ram = Math.min(tiers.active.ram * tokens, kind === 'prompt' ? tiers.ram : Infinity)
  const disk = Math.min(tiers.active.disk * tokens, kind === 'prompt' ? tiers.disk : Infinity)
  return (ram / (speed.ram * 1e9) + disk / (speed.read * 1e9)) * 1000
}
