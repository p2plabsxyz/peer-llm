// Frames per request as the network grows (paper Fig. 7): peer-llm sends a
// request only to the device the scheduler picked, while a broadcast scheme
// sends the same request to every peer.
//
// N meshes in one process share one private mesh on a local DHT testnet.
// One holds the model, on an engine that streams K tokens; another asks. The
// other devices hold no model. Every frame any node sends during the request
// is counted at the protomux message (bench/net.js), whatever code sent it.
// Pings, pongs and adverts are periodic upkeep and are not counted.
//
//   selective  mesh.chat({ mode: 'delegate' }): REQUEST to the executor, its
//              CHUNKs and RESULT back.
//   broadcast  the same REQUEST to every peer through the same router. The
//              device with the model streams its answer and the others
//              refuse it.
//
//   node bench/messages.js [--quick] [--sizes 2,4,8,16,32] [--tokens 64]
//                          [--repeat 3] [--port 29100] [--out <dir>]
//
// Writes bench/results/messages.json (a quick run writes to a temporary
// folder unless --out names one):
//   [{ peers, selective, broadcast, tokens, selectiveBytes, broadcastBytes,
//      selectiveByType, broadcastByType }]
// where peers is N, the devices in the mesh, and the counts are medians.

import { createHash } from 'node:crypto'
import { MeshError } from '../lib/router.js'
import { LLAMA_BUILD, LLAMA_RPC } from '../lib/node/llama/binaries.js'
import { testnet, createMesh, link, isLinked, FrameCounter } from './net.js'
import { waitFor, sleep, median, writeResult, outputs, args, list, isMain } from './common.js'

const GiB = 1024 ** 3
const MiB = 1024 ** 2

// A small model as the scheduler sees it: 16 blocks of 32 MiB.
function benchModel () {
  const layers = 16
  const plan = {
    arch: 'llama',
    name: 'Bench-1B',
    quant: 'Q4_0',
    parameters: 0,
    contextLength: 8192,
    embeddingLength: 2048,
    vocabSize: 32000,
    blockCount: layers,
    layerBytes: new Array(layers).fill(32 * MiB),
    inputBytes: 64 * MiB,
    outputBytes: 64 * MiB,
    otherBytes: 0,
    totalBytes: layers * 32 * MiB + 128 * MiB,
    kvBytesPerToken: new Array(layers).fill(2048),
    complete: true,
    splitCount: 1,
    chatTemplate: true
  }
  const id = createHash('sha256').update('peer-llm bench model').digest('hex')
  const entry = { id, name: plan.name, alias: 'bench:1b', bytes: plan.totalBytes, layers, arch: plan.arch, quant: plan.quant, ctx: 8192, kv: 2048 * layers }
  return { id, entry, plan }
}

// Streams K tokens as fast as it can: the benchmark is about frames, not
// compute.
class StreamEngine {
  constructor (model, tokens) {
    this.model = model
    this.tokens = tokens
  }

  info () {
    return { name: 'llama.cpp', build: LLAMA_BUILD, rpc: LLAMA_RPC }
  }

  async capabilities () {
    return {
      platform: 'bench',
      memory: { total: 16 * GiB, free: 12 * GiB, usable: 12 * GiB, unified: true },
      devices: [{ kind: 'gpu', api: 'metal', name: 'Bench GPU', memory: 16 * GiB, free: 12 * GiB }],
      compute: 200,
      load: { utilization: 0, active: 0, queued: 0 }
    }
  }

  models () {
    return [{ ...this.model.entry }]
  }

  modelPlan (id) {
    return id === this.model.id ? this.model.plan : null
  }

  async * run (modelId, request, { signal } = {}) {
    if (modelId !== this.model.id) throw new MeshError('This device does not have that model', 'ERR_NO_MODEL')
    for (let i = 0; i < this.tokens; i++) {
      if (signal?.aborted) throw new MeshError('Stopped', 'ERR_ABORTED')
      // A tick per token, as a real engine has, so frames go out one by one.
      if (i % 8 === 0) await new Promise((resolve) => setImmediate(resolve))
      yield { delta: { content: ` ${i + 1}` } }
    }
    return { done: true, finish_reason: 'length', usage: { prompt_tokens: 8, completion_tokens: this.tokens } }
  }

  release () {}
  async close () {}
}

const BODY = { messages: [{ role: 'user', content: 'Count from 1 to 400.' }] }

async function drain (gen) {
  let tokens = 0
  for (;;) {
    const { value, done } = await gen.next()
    if (done) return { tokens, final: value }
    if (value?.delta?.content) tokens++
  }
}

// Frames for one request, once the network is quiet again.
async function measure (counter, meshes, fn, { quiet = 300 } = {}) {
  counter.watch(meshes)
  await sleep(quiet)
  counter.start()
  const out = await fn()
  await sleep(quiet)
  return { ...counter.stop(), out }
}

async function network (size, { bootstrap, tokens, repeat, log }) {
  const model = benchModel()
  const meshes = []
  try {
    for (let i = 0; i < size; i++) {
      const engine = i === 1 ? new StreamEngine(model, tokens) : null
      meshes.push(await createMesh(bootstrap, { name: `bench-${i}`, engine, limits: { privateMaxTokens: 4096 } }))
    }
    const [requester, executor] = meshes
    // Only the requester has to reach everyone, and everyone the requester.
    const pairs = meshes.slice(1).flatMap((m) => [[requester, m], [m, requester]])
    const t0 = Date.now()
    await link(meshes, { pairs, timeout: 30_000 + size * 2000 })
    await waitFor(() => requester.models().some((m) => m.id === model.id), { what: 'the model to show up' })
    log(`  ${size} meshes linked in ${Date.now() - t0} ms`)

    const counter = new FrameCounter()
    const selective = []
    const broadcast = []
    for (let r = 0; r < repeat; r++) {
      selective.push(await measure(counter, meshes, async () => {
        const run = await drain(requester.chat({ model: model.id, body: { ...BODY, max_tokens: tokens }, mode: 'delegate' }))
        if (run.final?.route?.executor !== executor.id) throw new Error('The request did not run on the device with the model')
        if (run.tokens !== tokens) throw new Error(`Got ${run.tokens} of ${tokens} tokens`)
        return run
      }))

      broadcast.push(await measure(counter, meshes, async () => {
        const peers = requester.peers().map((p) => p.id)
        if (peers.length !== size - 1) throw new Error(`The requester sees ${peers.length} of ${size - 1} peers`)
        const body = { ...BODY, max_tokens: tokens }
        const runs = await Promise.allSettled(peers.map((id) => drain(requester.router.remote(id, { kind: 'chat', model: { id: model.id }, body, timeout: 60_000 }))))
        const answered = runs.filter((r) => r.status === 'fulfilled')
        const refused = runs.filter((r) => r.status === 'rejected')
        if (answered.length !== 1 || answered[0].value.tokens !== tokens) throw new Error('Broadcast: expected one full answer')
        // Devices without the model refuse (no model, or no engine at all).
        const odd = refused.find((r) => !/^ERR_(NO_MODEL|NOT_SERVING|NO_ENGINE)$/.test(r.reason?.code))
        if (odd) throw new Error(`Broadcast: unexpected refusal: ${odd.reason?.message}`)
        return runs
      }))
    }
    const pick = (runs, key) => median(runs.map((r) => r[key]))
    const typical = (runs) => runs.find((r) => r.frames === pick(runs, 'frames'))?.byType || {}
    const row = {
      peers: size,
      selective: pick(selective, 'frames'),
      broadcast: pick(broadcast, 'frames'),
      tokens,
      selectiveBytes: pick(selective, 'bytes'),
      broadcastBytes: pick(broadcast, 'bytes'),
      selectiveByType: typical(selective),
      broadcastByType: typical(broadcast),
      runs: repeat,
      stable: new Set(selective.map((r) => r.frames)).size === 1 && new Set(broadcast.map((r) => r.frames)).size === 1
    }
    // Every device but the requester still sees it: nothing dropped mid-run.
    if (!meshes.slice(1).every((m) => isLinked(m, requester))) throw new Error('A device lost the requester during the run')
    return row
  } finally {
    await Promise.allSettled(meshes.map((m) => m.close()))
  }
}

export async function run ({ sizes = [2, 4, 8, 16, 32], tokens = 64, repeat = 3, port = 29100, log = () => {} } = {}) {
  const net = await testnet(port)
  const rows = []
  try {
    for (const size of sizes) {
      const row = await network(size, { bootstrap: net.bootstrap, tokens, repeat, log })
      log(`  ${size} peers: selective ${row.selective} frames, broadcast ${row.broadcast} frames${row.stable ? '' : ' (runs differed)'}`)
      rows.push(row)
    }
  } finally {
    await net.destroy()
  }
  return rows
}

// One line: frames per request at the smallest and the largest mesh.
export function summarize (rows) {
  const first = rows[0]
  const last = rows[rows.length - 1]
  const kB = (bytes) => (bytes / 1000).toFixed(1) + ' kB'
  const selective = [...new Set(rows.map((r) => r.selective))].join(' to ')
  return `${first.peers} to ${last.peers} peers, ${last.tokens} tokens: selective ${selective} frames per request, broadcast ${first.broadcast} to ${last.broadcast}; ${kB(last.selectiveBytes)} against ${kB(last.broadcastBytes)} at ${last.peers}`
}

if (isMain(import.meta.url)) {
  const opts = args()
  const quick = !!opts.quick
  const rows = await run({
    sizes: list(opts.sizes, quick ? [2, 4, 8] : [2, 4, 8, 16, 32]),
    tokens: Number(opts.tokens) || 64,
    repeat: Number(opts.repeat) || (quick ? 1 : 3),
    port: Number(opts.port) || 29100,
    log: (line) => console.error(line)
  })
  const file = await writeResult('messages.json', rows, outputs({ quick, out: opts.out }).results)
  console.error(`wrote ${file}`)
  console.error(`messages: ${summarize(rows)}`)
}
