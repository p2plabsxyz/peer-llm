// The models of the emulated mesh, as the scheduler and the layer manager
// see them: layer plans (lib/gguf.js modelPlan) from real GGUF headers.
//
// Two plans are the headers themselves, read from files on this machine:
// Qwen3.5 0.8B Q4_K_M (the model the home results measured) and DeepSeek R1
// Distill Llama 70B UD-IQ2_XXS. The others come from the totals of their
// real headers in bench/results/capacity.json (file bytes, blocks,
// parameters, and the memory peer-llm's layer manager needs at an 8k
// context), with the rest stated:
//
//   Llama 3.3 70B Q4_K_M and Hermes 4 405B Q4_K_M have Llama 3's shapes
//   (8 KV heads of 128, 4096 bytes of KV cache per block per token, a
//   128,256-word vocabulary; 8192 and 16384 wide), the input layer in Q4_K
//   and the output layer in Q6_K, as llama.cpp's Q4_K_M makes them. The
//   blocks share the rest evenly.
//   Qwen3.8 27B and Gemma 4 E4B: the KV cache is what the need leaves once
//   the weights, the logits buffer and the reserve are out; the input and
//   output layers are a vocabulary (Qwen's 248,320, Gemma's 262,144) times
//   an assumed width (5120, 2560) at 4.5 bits, tied for Gemma.
//
// Each derived plan needs exactly what capacity.json says the real file
// needs at 8k (checked by the tests), and the blocks split evenly. Plans are
// kept in bench/sim/plans.json:
//
//   node bench/sim/models.js <qwen3.5-0.8b.gguf> <deepseek-70b.gguf> [--hf]
//
// rewrites it, reading only the headers of the two files, and with --hf the
// headers of the Kimi models (HF_MODELS) off Hugging Face.

import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readGGUF, modelPlan } from '../../lib/gguf.js'
import { memoryNeed, DEFAULTS as LAYER_DEFAULTS } from '../../lib/layers.js'
import { modelAlias } from '../../lib/capabilities.js'
import { isMain } from '../common.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const PLANS_FILE = path.join(here, 'plans.json')
const CAPACITY = path.join(here, '..', 'results', 'capacity.json')
const CONTEXT = 8192

// Fields of a plan the sim keeps: what the scheduler, the layer manager and
// the fake llama.cpp read. The vocabulary's words are left out.
const KEEP = ['arch', 'name', 'quant', 'parameters', 'contextLength', 'embeddingLength', 'vocabSize', 'blockCount', 'layerBytes', 'activeLayerBytes', 'expertLayerBytes', 'inputBytes', 'outputBytes', 'otherBytes', 'totalBytes', 'activeBytes', 'experts', 'kvBytesPerToken', 'kvWindow', 'nextn', 'nextnBytes', 'recurrent', 'complete', 'splitCount', 'chatTemplate', 'tiedBytes']

function keep (plan) {
  const out = {}
  for (const k of KEEP) if (plan[k] !== undefined) out[k] = plan[k]
  return out
}

// A Q4_K weight is 144 bytes per 256, a Q6_K one 210.
const Q4_K = 144 / 256
const Q6_K = 210 / 256

// The logits buffer the layer manager counts: vocabulary x batch floats.
function logits (vocab) {
  return vocab * LAYER_DEFAULTS.ubatch * 4
}

// A dense plan from its header's totals. kvPerBlock: KV bytes per block per
// token when the shapes say it; else it is what the need leaves. input and
// output: bytes of those layers. tied: the output layer is the input's.
export function deriveDense ({ name, arch, quant, blocks, parameters, fileBytes, needBytes, headerBytes = 0, vocab, embedding, input, output, kvPerBlock = null, tied = false, contextLength = CONTEXT }) {
  const reserve = LAYER_DEFAULTS.reserve
  const fixed = input + output + logits(vocab)
  let kv
  let layers
  if (kvPerBlock !== null) {
    kv = kvPerBlock * blocks * contextLength
    layers = needBytes - kv - fixed - reserve
  } else {
    // The weights are the file less its header; the tied output layer is
    // in the file once, as the input layer.
    layers = fileBytes - headerBytes - input - (tied ? 0 : output)
    kv = needBytes - layers - fixed - reserve
  }
  if (!(layers > 0) || !(kv >= 0)) throw new Error(`${name}: the totals do not add up`)
  const per = Math.floor(layers / blocks)
  const layerBytes = new Array(blocks).fill(per)
  layerBytes[blocks - 1] += layers - per * blocks
  // KV bytes per token, whole, spread over the blocks, the last taking the
  // rounding: at 8k the plan needs what the file needs, to the byte.
  const perToken = kv / contextLength
  const kvBytes = new Array(blocks).fill(Math.floor(perToken / blocks))
  const kvRest = kv - kvBytes.reduce((a, b) => a + b, 0) * contextLength
  const plan = {
    arch,
    name,
    quant,
    parameters,
    contextLength,
    embeddingLength: embedding,
    vocabSize: vocab,
    blockCount: blocks,
    layerBytes,
    activeLayerBytes: layerBytes.slice(),
    expertLayerBytes: new Array(blocks).fill(0),
    inputBytes: input,
    outputBytes: output,
    otherBytes: 0,
    totalBytes: layers + input + (tied ? 0 : output),
    activeBytes: layers + output,
    experts: null,
    kvBytesPerToken: kvBytes,
    kvWindow: new Array(blocks).fill(null),
    nextn: 0,
    nextnBytes: 0,
    recurrent: false,
    complete: true,
    splitCount: 1,
    chatTemplate: true
  }
  // What the even split of the KV cache drops in rounding (under a byte a
  // token per block) goes to the last block, so the total is exact.
  plan.layerBytes[blocks - 1] += Math.round(kvRest)
  plan.activeLayerBytes[blocks - 1] = plan.layerBytes[blocks - 1]
  if (tied) plan.tiedBytes = input
  return plan
}

// A mixture of experts from its header's totals, for plans only: the
// blocks share the bytes evenly, as they do the experts (experts.bytes, the
// part that may leave fast memory) and the bytes a token reads
// (experts.activeBytes, the output layer included). The input and output
// layers are a vocabulary times a width at 4.5 bits (assumed), the KV
// cache what the need leaves.
export function deriveMoe ({ name, arch, quant, blocks, parameters, fileBytes, needBytes, headerBytes = 0, vocab, embedding, experts, contextLength = CONTEXT }) {
  const input = Math.round(vocab * embedding * 4.5 / 8)
  const output = input
  const layers = fileBytes - headerBytes - input - output
  const kv = needBytes - layers - input - output - logits(vocab) - LAYER_DEFAULTS.reserve
  if (!(layers > 0) || !(kv >= 0)) throw new Error(`${name}: the totals do not add up`)
  const even = (total) => {
    const per = Math.floor(total / blocks)
    const out = new Array(blocks).fill(per)
    out[blocks - 1] += total - per * blocks
    return out
  }
  const perToken = Math.floor(kv / contextLength / blocks)
  const kvBytes = new Array(blocks).fill(perToken)
  const layerBytes = even(layers)
  layerBytes[blocks - 1] += kv - perToken * blocks * contextLength
  return {
    arch,
    name,
    quant,
    parameters,
    contextLength,
    embeddingLength: embedding,
    vocabSize: vocab,
    blockCount: blocks,
    layerBytes,
    activeLayerBytes: even(experts.activeBytes - output),
    expertLayerBytes: even(experts.bytes),
    inputBytes: input,
    outputBytes: output,
    otherBytes: 0,
    totalBytes: layers + input + output,
    activeBytes: experts.activeBytes,
    experts: { count: experts.count, used: experts.used },
    kvBytesPerToken: kvBytes,
    kvWindow: new Array(blocks).fill(null),
    nextn: 0,
    nextnBytes: 0,
    recurrent: false,
    complete: true,
    splitCount: 1,
    chatTemplate: true
  }
}

// Vocabulary and width of the mixtures of experts in capacity.json, from
// their published configurations (assumed for the input and output layers).
const MOE_SHAPES = {
  'Qwen3.5 35B-A3B': { vocab: 248320, embedding: 2048 },
  'gpt-oss 120B': { vocab: 201088, embedding: 2880 },
  'Qwen3.5 122B-A10B': { vocab: 248320, embedding: 3072 },
  'Qwen3.5 397B-A17B': { vocab: 248320, embedding: 4096 },
  'DeepSeek V3.1': { vocab: 129280, embedding: 7168 },
  'Kimi K3 (1-bit)': { vocab: 163840, embedding: 7168 },
  'Kimi K3 (4-bit)': { vocab: 163840, embedding: 7168 }
}

export function moePlans (capacity) {
  return Object.entries(MOE_SHAPES).map(([label, shape]) => {
    const r = row(capacity, label)
    return {
      label,
      how: 'derived',
      only: 'plan',
      repo: r.repo,
      plan: deriveMoe({ name: label, arch: r.arch, quant: r.quant, blocks: r.blocks, parameters: r.parameters, fileBytes: r.fileBytes, needBytes: r.needBytes, headerBytes: r.headerBytesFetched, ...shape, experts: r.experts }),
      fileBytes: r.fileBytes,
      needBytes: r.needBytes
    }
  })
}

// Qwen3.5 4B Q6_K for the check against real-split.json only: 32 blocks of
// the file less its header and its tied embeddings (521 MB, as the caps in
// that result show), even; KV cache on one block in four, as Qwen3.5's
// layers alternate (8 KV heads of 128 assumed). Never run in a mesh.
export function checkPlan () {
  const blocks = 32
  const embed = 521477120
  const total = 3525956768 - 10961920
  const per = Math.floor((total - embed) / blocks)
  return {
    arch: 'qwen35',
    name: 'Qwen3.5 4B (check)',
    quant: 'Q6_K',
    parameters: 4.2e9,
    contextLength: CONTEXT,
    embeddingLength: 2560,
    vocabSize: 248320,
    blockCount: blocks,
    layerBytes: new Array(blocks).fill(per),
    activeLayerBytes: new Array(blocks).fill(per),
    expertLayerBytes: new Array(blocks).fill(0),
    inputBytes: embed,
    outputBytes: embed,
    otherBytes: 0,
    totalBytes: per * blocks + embed,
    activeBytes: per * blocks + embed,
    tiedBytes: embed,
    experts: null,
    kvBytesPerToken: Array.from({ length: blocks }, (_, i) => ((i + 1) % 4 === 0 ? 4096 : 0)),
    kvWindow: new Array(blocks).fill(null),
    nextn: 0,
    nextnBytes: 0,
    recurrent: true,
    complete: true,
    splitCount: 1,
    chatTemplate: true
  }
}

// Models whose headers are read off Hugging Face, every file of a split
// model, with HTTP Range requests: a few MB a file, never the weights, and
// nothing in a request but the file's name and the byte range.
export const HF_MODELS = Object.freeze([
  { key: 'kimi-k3-1bit', label: 'Kimi K3 (1-bit)', repo: 'unsloth/Kimi-K3-GGUF', quant: 'UD-Q1_0' },
  { key: 'kimi-k3-4bit', label: 'Kimi K3 (4-bit)', repo: 'unsloth/Kimi-K3-GGUF', quant: 'UD-Q4_K_XL' },
  { key: 'kimi-k2-1bit', label: 'Kimi K2 (1-bit)', repo: 'unsloth/Kimi-K2-Instruct-0905-GGUF', quant: 'UD-TQ1_0' },
  { key: 'kimi-k2-4bit', label: 'Kimi K2 (4-bit)', repo: 'unsloth/Kimi-K2-Instruct-0905-GGUF', quant: 'UD-Q4_K_XL' }
])

async function hfGet (url, opts = {}) {
  let last = null
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (attempt - 1)))
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60_000) })
      if (res.ok || (res.status < 500 && res.status !== 429)) return res
      last = new Error(`${url}: ${res.status}`)
      await res.body?.cancel()
    } catch (err) {
      last = err
    }
  }
  throw last
}

// The plan of a model on Hugging Face, from the headers of all its files.
export async function hfPlan ({ repo, quant }) {
  const res = await hfGet(`https://huggingface.co/api/models/${repo}/tree/main?recursive=true`)
  if (!res.ok) throw new Error(`${repo}: ${res.status}`)
  const list = (await res.json()).filter((f) => f.type === 'file' && f.path.endsWith('.gguf') && f.path.split('/')[0] === quant && !/mmproj/i.test(f.path)).sort((a, b) => a.path.localeCompare(b.path))
  if (!list.length) throw new Error(`${repo}: no ${quant} files`)
  let fetched = 0
  const headers = []
  for (const file of list) {
    const url = `https://huggingface.co/${repo}/resolve/main/${file.path.split('/').map(encodeURIComponent).join('/')}`
    const read = async (start, end) => {
      const r = await hfGet(url, { headers: { Range: `bytes=${start}-${end - 1}` } })
      if (r.status !== 206) {
        await r.body?.cancel()
        throw new Error(`${file.path}: ${r.status}, not a range`)
      }
      const buf = Buffer.from(await r.arrayBuffer())
      fetched += buf.byteLength
      return buf
    }
    headers.push(await readGGUF(read, { fileSize: file.size, initial: 512 * 1024 }))
  }
  const plan = modelPlan(headers)
  return { plan: keep(plan), fileBytes: list.reduce((a, f) => a + f.size, 0), files: list.length, headerBytesFetched: fetched }
}

function row (capacity, label) {
  const r = capacity.find((x) => x.label === label)
  if (!r) throw new Error(`capacity.json has no ${label}`)
  return r
}

// The derived plans, from capacity.json's rows.
export function derivedPlans (capacity) {
  const llama = (label, embedding) => {
    const r = row(capacity, label)
    const vocab = 128256
    return {
      label,
      how: 'derived',
      repo: r.repo,
      plan: deriveDense({ name: label, arch: r.arch, quant: r.quant, blocks: r.blocks, parameters: r.parameters, fileBytes: r.fileBytes, needBytes: r.needBytes, vocab, embedding, input: Math.round(vocab * embedding * Q4_K), output: Math.round(vocab * embedding * Q6_K), kvPerBlock: 8 * 128 * 2 * 2 }),
      fileBytes: r.fileBytes,
      needBytes: r.needBytes
    }
  }
  const other = (label, { vocab, embedding, tied }) => {
    const r = row(capacity, label)
    const input = Math.round(vocab * embedding * 4.5 / 8)
    return {
      label,
      how: 'derived',
      repo: r.repo,
      plan: deriveDense({ name: label, arch: r.arch, quant: r.quant, blocks: r.blocks, parameters: r.parameters, fileBytes: r.fileBytes, needBytes: r.needBytes, headerBytes: r.headerBytesFetched, vocab, embedding, input, output: input, tied }),
      fileBytes: r.fileBytes,
      needBytes: r.needBytes
    }
  }
  return [
    other('Gemma 4 E4B', { vocab: 262144, embedding: 2560, tied: true }),
    other('Qwen3.8 27B', { vocab: 248320, embedding: 5120, tied: false }),
    llama('Llama 3.3 70B', 8192),
    llama('Hermes 4 405B', 16384)
  ]
}

async function readPlan (file) {
  const st = await fs.stat(file)
  const fh = await fs.open(file, 'r')
  try {
    const read = async (start, end) => {
      const buf = Buffer.alloc(end - start)
      const { bytesRead } = await fh.read(buf, 0, end - start, start)
      return buf.subarray(0, bytesRead)
    }
    const plan = modelPlan(await readGGUF(read, { fileSize: st.size }))
    // A tied output layer is the input layer once more on the last device.
    // modelPlan counts it in outputBytes but not in totalBytes.
    const tied = plan.totalBytes + plan.inputBytes / 2 < plan.inputBytes + plan.outputBytes + (plan.otherBytes || 0) + plan.layerBytes.reduce((a, b) => a + b, 0)
    return { size: st.size, plan: keep(tied ? { ...plan, tiedBytes: plan.inputBytes } : plan) }
  } finally {
    await fh.close()
  }
}

export function modelId (label) {
  return createHash('sha256').update('peer-llm sim model ' + label).digest('hex')
}

// What a model store lists for a model (lib/node/models/store.js entries).
export function entryOf (model) {
  const p = model.plan
  const kv = p.kvBytesPerToken.reduce((a, b) => a + b, 0)
  return {
    id: model.id,
    name: model.label,
    alias: modelAlias(model.label, p.quant),
    bytes: model.fileBytes,
    layers: p.blockCount,
    arch: p.arch,
    quant: p.quant,
    ctx: p.contextLength || CONTEXT,
    kv,
    active: p.activeBytes,
    params: p.parameters,
    // A mixture of experts' experts, which a device without the file plans
    // with (Mesh._plan), as the real store keeps it.
    ...(Array.isArray(p.expertLayerBytes) && p.expertLayerBytes.some((b) => b > 0) ? { expertBytes: p.expertLayerBytes.reduce((a, b) => a + b, 0) } : {})
  }
}

let cached = null

// { key: { id, label, how, plan, fileBytes, needBytes, tier } } from
// plans.json. key: a short name.
export function loadModels () {
  if (cached) return cached
  const saved = JSON.parse(readFileSync(PLANS_FILE, 'utf8'))
  const out = {}
  for (const m of saved.models) out[m.key] = { ...m, id: modelId(m.label), need: memoryNeed(m.plan, { contextLength: CONTEXT }).total }
  cached = out
  return out
}

const KEYS = {
  'Kimi K2 (1-bit)': 'kimi-k2-1bit',
  'Kimi K2 (4-bit)': 'kimi-k2-4bit',
  'Qwen3.5 4B (check)': 'qwen-4b-check',
  'Qwen3.5 35B-A3B': 'qwen-35b-a3b',
  'gpt-oss 120B': 'gpt-oss-120b',
  'Qwen3.5 122B-A10B': 'qwen-122b-a10b',
  'Qwen3.5 397B-A17B': 'qwen-397b-a17b',
  'DeepSeek V3.1': 'deepseek-v3.1',
  'Kimi K3 (1-bit)': 'kimi-k3-1bit',
  'Kimi K3 (4-bit)': 'kimi-k3-4bit',
  'Qwen3.5 0.8B': 'qwen-0.8b',
  'Gemma 4 E4B': 'gemma-e4b',
  'Qwen3.8 27B': 'qwen-27b',
  'Llama 3.3 70B': 'llama-70b-q4',
  'DeepSeek R1 Distill Llama 70B': 'deepseek-70b-q2',
  'Hermes 4 405B': 'hermes-405b'
}

if (isMain(import.meta.url)) {
  const [small, deepseek] = process.argv.slice(2)
  if (!small || !deepseek) {
    console.error('node bench/sim/models.js <Qwen3.5-0.8B-Q4_K_M.gguf> <DeepSeek-R1-Distill-Llama-70B-UD-IQ2_XXS.gguf> [--hf]')
    process.exit(1)
  }
  const capacity = JSON.parse(await fs.readFile(CAPACITY, 'utf8'))
  const headers = [
    { label: 'Qwen3.5 0.8B', repo: 'unsloth/Qwen3.5-0.8B-GGUF', ...(await readPlan(small)) },
    { label: 'DeepSeek R1 Distill Llama 70B', repo: 'unsloth/DeepSeek-R1-Distill-Llama-70B-GGUF', ...(await readPlan(deepseek)) }
  ].map((h) => ({ label: h.label, how: 'header', repo: h.repo, plan: h.plan, fileBytes: h.size, needBytes: memoryNeed(h.plan, { contextLength: CONTEXT }).total }))
  const check = { label: 'Qwen3.5 4B (check)', how: 'assumed', only: 'check', repo: 'unsloth/Qwen3.5-4B-GGUF', plan: checkPlan(), fileBytes: 3525956768 }
  check.needBytes = memoryNeed(check.plan, { contextLength: CONTEXT }).total
  // Headers off Hugging Face with --hf; without it, those read before.
  let saved = []
  try { saved = JSON.parse(await fs.readFile(PLANS_FILE, 'utf8')).models.filter((m) => m.how === 'header' && m.quant) } catch {}
  const hf = []
  for (const m of HF_MODELS) {
    if (process.argv.includes('--hf')) {
      const got = await hfPlan(m)
      console.error(`${m.key}: ${got.files} files, ${(got.headerBytesFetched / 1e6).toFixed(1)} MB of headers read`)
      hf.push({ label: m.label, how: 'header', only: 'giant', repo: m.repo, quant: m.quant, plan: got.plan, fileBytes: got.fileBytes, headerBytesFetched: got.headerBytesFetched, needBytes: memoryNeed(got.plan, { contextLength: CONTEXT }).total })
    } else {
      const old = saved.find((x) => x.label === m.label)
      if (old) hf.push(old)
    }
  }
  const derived = moePlans(capacity).filter((m) => !hf.some((h) => h.label === m.label))
  const models = [...headers, ...derivedPlans(capacity), ...derived, ...hf, check].map((m) => ({ key: KEYS[m.label], ...m }))
  await fs.writeFile(PLANS_FILE, JSON.stringify({ context: CONTEXT, models }) + '\n')
  for (const m of models) console.error(`${m.key}: ${m.how}, ${(m.fileBytes / 1e9).toFixed(2)} GB, needs ${(memoryNeed(m.plan, { contextLength: CONTEXT }).total / 1e9).toFixed(2)} GB (file says ${(m.needBytes / 1e9).toFixed(2)})`)
}
