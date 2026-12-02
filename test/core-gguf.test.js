import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { parseGGUF, readGGUF, modelPlan, NeedMoreData, GGUFError } from '../lib/gguf.js'
import { memoryNeed } from '../lib/layers.js'
import { slowdown } from './helpers/timing.js'

// GGUF value types.
const V = { UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12 }
const MAGIC = 0x46554747

class Writer {
  constructor () { this.parts = [] }
  push (b) { this.parts.push(b); return this }
  num (size, fn, v) { const b = Buffer.alloc(size); b[fn](v); return this.push(b) }
  u8 (v) { return this.num(1, 'writeUInt8', v) }
  i8 (v) { return this.num(1, 'writeInt8', v) }
  u16 (v) { return this.num(2, 'writeUInt16LE', v) }
  i16 (v) { return this.num(2, 'writeInt16LE', v) }
  u32 (v) { return this.num(4, 'writeUInt32LE', v) }
  i32 (v) { return this.num(4, 'writeInt32LE', v) }
  f32 (v) { return this.num(4, 'writeFloatLE', v) }
  f64 (v) { return this.num(8, 'writeDoubleLE', v) }
  u64 (v) { return this.num(8, 'writeBigUInt64LE', BigInt(v)) }
  i64 (v) { return this.num(8, 'writeBigInt64LE', BigInt(v)) }
  str (s) { const b = Buffer.from(s); return this.u64(b.byteLength).push(b) }
  buffer () { return Buffer.concat(this.parts) }
}

// A metadata value with its GGUF type spelled out.
function typed (type, value, item = null) {
  return { typed: true, type: V[type.toUpperCase()], value, item: item === null ? null : V[item.toUpperCase()] }
}

function itemType (list) {
  if (list.every((x) => typeof x === 'boolean')) return V.BOOL
  if (list.every((x) => typeof x === 'string')) return V.STRING
  if (list.every((x) => Number.isInteger(x))) return list.some((x) => x < 0) ? V.INT32 : V.UINT32
  return V.FLOAT32
}

function infer (v) {
  if (v && v.typed) return v
  if (typeof v === 'string') return { type: V.STRING, value: v }
  if (typeof v === 'boolean') return { type: V.BOOL, value: v }
  if (Number.isInteger(v)) return { type: v < 0 ? V.INT32 : v > 0xffffffff ? V.UINT64 : V.UINT32, value: v }
  if (typeof v === 'number') return { type: V.FLOAT32, value: v }
  if (Array.isArray(v)) return { type: V.ARRAY, value: v, item: itemType(v) }
  throw new Error('cannot write ' + v)
}

function writeValue (w, type, value, item) {
  switch (type) {
    case V.UINT8: return w.u8(value)
    case V.INT8: return w.i8(value)
    case V.UINT16: return w.u16(value)
    case V.INT16: return w.i16(value)
    case V.UINT32: return w.u32(value)
    case V.INT32: return w.i32(value)
    case V.FLOAT32: return w.f32(value)
    case V.BOOL: return w.u8(value ? 1 : 0)
    case V.STRING: return w.str(value)
    case V.UINT64: return w.u64(value)
    case V.INT64: return w.i64(value)
    case V.FLOAT64: return w.f64(value)
    case V.ARRAY:
      w.u32(item).u64(value.length)
      for (const x of value) writeValue(w, item, x)
      return w
  }
}

// A tensor info: F32 unless a type is given; `bytes` is its data size.
function tensor (name, dims, { type = 0, bytes = null } = {}) {
  return { name, dims, type, bytes: bytes ?? dims.reduce((a, b) => a * b, 1) * 4 }
}

// A GGUF header for tensors of the given sizes. Only the header is written:
// the parser sizes tensors from their offsets and the file size, so no
// tensor data is needed.
function gguf ({ metadata = {}, tensors = [], alignment = 32, version = 3 } = {}) {
  const w = new Writer().u32(MAGIC).u32(version).u64(tensors.length)
  const entries = Object.entries(metadata)
  w.u64(entries.length)
  for (const [key, value] of entries) {
    const v = infer(value)
    w.str(key).u32(v.type)
    writeValue(w, v.type, v.value, v.item)
  }
  let offset = 0
  for (const t of tensors) {
    w.str(t.name).u32(t.dims.length)
    for (const d of t.dims) w.u64(d)
    w.u32(t.type).u64(offset)
    offset += Math.ceil(t.bytes / alignment) * alignment
  }
  const buf = w.buffer()
  const dataOffset = Math.ceil(buf.byteLength / alignment) * alignment
  return { buf, fileSize: dataOffset + offset, dataOffset }
}

function parse (file) {
  return parseGGUF(file.buf, { fileSize: file.fileSize })
}

function sum (list) {
  return list.reduce((a, b) => a + b, 0)
}

// A small dense model: per block an attention and a feed-forward matrix.
function dense ({ arch = 'llama', blocks = 4, embedding = 64, vocab = 100, heads = 4, kvHeads = 2, tied = false, extra = {}, extraTensors = [] } = {}) {
  const metadata = {
    'general.architecture': arch,
    'general.name': 'Test',
    'general.file_type': 0,
    [`${arch}.block_count`]: blocks,
    [`${arch}.context_length`]: 4096,
    [`${arch}.embedding_length`]: embedding,
    [`${arch}.attention.head_count`]: heads,
    [`${arch}.attention.head_count_kv`]: kvHeads,
    ...extra
  }
  const tensors = [tensor('token_embd.weight', [embedding, vocab])]
  for (let i = 0; i < blocks; i++) {
    tensors.push(tensor(`blk.${i}.attn_norm.weight`, [embedding]))
    tensors.push(tensor(`blk.${i}.attn_q.weight`, [embedding, embedding]))
    tensors.push(tensor(`blk.${i}.ffn_up.weight`, [embedding, embedding * 2]))
  }
  tensors.push(tensor('output_norm.weight', [embedding]), ...extraTensors)
  if (!tied) tensors.push(tensor('output.weight', [embedding, vocab]))
  return gguf({ metadata, tensors })
}

const BLOCK = (64 + 64 * 64 + 64 * 128) * 4

test('a dense model: blocks, embeddings, output and totals', () => {
  const file = dense()
  const header = parse(file)
  assert.equal(header.version, 3)
  assert.equal(header.dataOffset, file.dataOffset)
  assert.equal(header.tensors.length, 4 * 3 + 3)
  const plan = modelPlan([header])
  assert.equal(plan.arch, 'llama')
  assert.equal(plan.quant, 'F32')
  assert.equal(plan.blockCount, 4)
  assert.deepEqual(plan.layerBytes, [BLOCK, BLOCK, BLOCK, BLOCK])
  assert.equal(plan.inputBytes, 64 * 100 * 4)
  assert.equal(plan.outputBytes, 64 * 4 + 64 * 100 * 4)
  assert.equal(plan.otherBytes, 0)
  assert.equal(plan.totalBytes, file.fileSize - file.dataOffset)
  assert.equal(plan.totalBytes, sum(plan.layerBytes) + plan.inputBytes + plan.outputBytes + plan.otherBytes)
  assert.equal(plan.parameters, plan.totalBytes / 4)
  // Dense: a token reads every block whole.
  assert.equal(plan.experts, null)
  assert.deepEqual(plan.activeLayerBytes, plan.layerBytes)
  assert.equal(plan.activeBytes, sum(plan.layerBytes) + plan.outputBytes)
  // GQA: 2 KV heads of 16 dims, K and V in f16.
  assert.deepEqual(plan.kvBytesPerToken, new Array(4).fill(2 * (16 + 16) * 2))
  assert.deepEqual(plan.kvWindow, [null, null, null, null])
  assert.equal(plan.complete, true)
  assert.equal(plan.splitCount, 1)
  assert.equal(plan.vocabSize, 0)
})

test('tied embeddings: the last device keeps its own copy as the output layer', () => {
  const plan = modelPlan(parse(dense({ tied: true })))
  assert.equal(plan.inputBytes, 64 * 100 * 4)
  assert.equal(plan.outputBytes, 64 * 4 + 64 * 100 * 4)
  // The copy is memory, not file data.
  assert.equal(plan.totalBytes, sum(plan.layerBytes) + plan.inputBytes + 64 * 4)
  assert.equal(plan.activeBytes, sum(plan.layerBytes) + plan.outputBytes)
})

test('tensors outside the blocks go where llama.cpp puts them', () => {
  const plan = modelPlan(parse(dense({
    extraTensors: [
      tensor('rope_freqs.weight', [32]),
      tensor('per_layer_token_embd.weight', [16, 100]),
      tensor('output_res_score.weight', [64]),
      tensor('blk.9.attn_q.weight', [8])
    ]
  })))
  // Lookups and odd tensors stay with the head; output_* with the output.
  assert.equal(plan.otherBytes, (32 + 16 * 100 + 8) * 4)
  assert.equal(plan.outputBytes, (64 + 64 + 64 * 100) * 4)
})

test('hybrid models cache only their attention blocks', () => {
  // Qwen3.5: full attention every 4th block, linear attention in the rest.
  const interval = modelPlan(parse(dense({ arch: 'qwen35', blocks: 8, extra: { 'qwen35.full_attention_interval': 4, 'qwen35.attention.key_length': 16, 'qwen35.attention.value_length': 16 } })))
  assert.deepEqual(interval.kvBytesPerToken, [0, 0, 0, 128, 0, 0, 0, 128])
  // A per-block list of the recurrent ones wins over the interval.
  const listed = modelPlan(parse(dense({ arch: 'qwen35', blocks: 4, extra: { 'qwen35.full_attention_interval': 4, 'qwen35.attention.recurrent_layers': [true, false, true, false] } })))
  assert.deepEqual(listed.kvBytesPerToken, [0, 128, 0, 128])
  // Kimi and Jamba style: no KV heads in the other blocks.
  const perBlock = modelPlan(parse(dense({ arch: 'jamba', blocks: 4, kvHeads: [0, 2, 0, 0] })))
  assert.deepEqual(perBlock.kvBytesPerToken, [0, 128, 0, 0])
})

test('MLA models cache the compressed latent as K and no V', () => {
  const extra = {
    'deepseek2.attention.key_length': 576,
    'deepseek2.attention.value_length': 512,
    'deepseek2.attention.key_length_mla': 192,
    'deepseek2.attention.value_length_mla': 128
  }
  const mla = modelPlan(parse(dense({ arch: 'deepseek2', blocks: 2, heads: 8, kvHeads: 1, extra })))
  assert.deepEqual(mla.kvBytesPerToken, [576 * 2, 576 * 2])
  // An old conversion without the MLA keys caches K and V per head.
  const { 'deepseek2.attention.key_length_mla': _k, 'deepseek2.attention.value_length_mla': _v, ...old } = extra
  const plain = modelPlan(parse(dense({ arch: 'deepseek2', blocks: 2, heads: 8, kvHeads: 1, extra: old })))
  assert.deepEqual(plain.kvBytesPerToken, [(576 + 512) * 2, (576 + 512) * 2])
})

// Kimi K3 in miniature: 1 dense block then MoE blocks, KDA linear attention
// with MLA every 4th block and in the last, and the header keys it has.
function kimi ({ blocks = 9 } = {}) {
  const kvHeads = Array.from({ length: blocks }, (_, i) => (i % 4 === 3 || i === blocks - 1 ? 1 : 0))
  const metadata = {
    'general.architecture': 'kimi-k3',
    'general.file_type': 66,
    'kimi-k3.block_count': blocks,
    'kimi-k3.context_length': 1048576,
    'kimi-k3.embedding_length': 64,
    'kimi-k3.attention.head_count': 8,
    'kimi-k3.attention.head_count_kv': kvHeads,
    'kimi-k3.expert_count': 32,
    'kimi-k3.expert_used_count': 4,
    'kimi-k3.attention.key_length': 576,
    'kimi-k3.attention.value_length': 74,
    'kimi-k3.attention.key_length_mla': 192,
    'kimi-k3.attention.value_length_mla': 128,
    'kimi-k3.leading_dense_block_count': 1
  }
  const tensors = [tensor('token_embd.weight', [64, 100])]
  for (let i = 0; i < blocks; i++) {
    tensors.push(tensor(`blk.${i}.attn_norm.weight`, [64]))
    tensors.push(tensor(`blk.${i}.attn_q.weight`, [64, 64]))
    if (i === 0) {
      tensors.push(tensor(`blk.${i}.ffn_up.weight`, [64, 256]))
      continue
    }
    tensors.push(tensor(`blk.${i}.ffn_gate_inp.weight`, [64, 32]))
    tensors.push(tensor(`blk.${i}.exp_probs_b.bias`, [32]))
    tensors.push(tensor(`blk.${i}.ffn_gate_exps.weight`, [64, 16, 32], { type: 66, bytes: 8192 }))
    tensors.push(tensor(`blk.${i}.ffn_up_exps.weight`, [64, 16, 32], { type: 66, bytes: 8192 }))
    tensors.push(tensor(`blk.${i}.ffn_down_exps.weight`, [16, 64, 32], { type: 66, bytes: 8192 }))
    tensors.push(tensor(`blk.${i}.ffn_up_shexp.weight`, [64, 32]))
  }
  tensors.push(tensor('output_norm.weight', [64]), tensor('output.weight', [64, 100]))
  return gguf({ metadata, tensors })
}

test('mixture of experts: a token reads the dense part and its share of the experts', () => {
  const plan = modelPlan(parse(kimi()))
  assert.deepEqual(plan.experts, { count: 32, used: 4 })
  const attn = (64 + 64 * 64) * 4
  const dense0 = attn + 64 * 256 * 4
  const shared = (64 * 32 + 32 + 64 * 32) * 4
  const experts = 3 * 8192
  assert.equal(plan.layerBytes[0], dense0)
  assert.equal(plan.layerBytes[1], attn + shared + experts)
  // The leading dense block is read whole.
  assert.equal(plan.activeLayerBytes[0], plan.layerBytes[0])
  for (let i = 1; i < 9; i++) assert.equal(plan.activeLayerBytes[i], attn + shared + experts * 4 / 32)
  assert.equal(plan.activeBytes, sum(plan.activeLayerBytes) + plan.outputBytes)
  assert.ok(plan.activeBytes < sum(plan.layerBytes) + plan.outputBytes)
  // Memory still counts every expert.
  assert.equal(plan.totalBytes, sum(plan.layerBytes) + plan.inputBytes + plan.outputBytes + plan.otherBytes)
  // A file type llama.cpp does not name yet has no quant label, and the
  // tensors are still sized from their offsets.
  assert.equal(plan.quant, null)
  assert.equal(plan.complete, true)
})

test('Kimi K3 style KV: MLA latent in 1 block of 4 and the last, no V', () => {
  const plan = modelPlan(parse(kimi({ blocks: 9 })))
  // 576 latent dims in f16, whatever value_length says.
  assert.deepEqual(plan.kvBytesPerToken, [0, 0, 0, 1152, 0, 0, 0, 1152, 1152])
  assert.equal(memoryNeed(plan, { contextLength: 8192 }).kv, 3 * 1152 * 8192)
})

test('per-block expert counts and old one-tensor-per-expert files', () => {
  const metadata = {
    'general.architecture': 'mixtral',
    'mixtral.block_count': 2,
    'mixtral.embedding_length': 64,
    'mixtral.attention.head_count': 4,
    'mixtral.expert_count': 4,
    'mixtral.expert_used_count': [1, 2]
  }
  const tensors = []
  for (let i = 0; i < 2; i++) {
    tensors.push(tensor(`blk.${i}.attn_q.weight`, [64, 64]))
    for (let e = 0; e < 4; e++) tensors.push(tensor(`blk.${i}.ffn_up.${e}.weight`, [64, 32]))
  }
  const plan = modelPlan(parse(gguf({ metadata, tensors })))
  const attn = 64 * 64 * 4
  const expert = 64 * 32 * 4
  assert.deepEqual(plan.experts, { count: 4, used: 2 })
  assert.deepEqual(plan.activeLayerBytes, [attn + expert, attn + 2 * expert])
  // Merged experts with biases (gpt-oss): the biases are per expert too.
  const oss = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'gpt-oss', 'gpt-oss.block_count': 1, 'gpt-oss.expert_count': 4, 'gpt-oss.expert_used_count': 1 },
    tensors: [
      tensor('blk.0.ffn_down_exps.weight', [64, 64, 4]),
      tensor('blk.0.ffn_down_exps.bias', [64, 4]),
      tensor('blk.0.ffn_gate_up_exps.weight', [64, 128, 4]),
      tensor('blk.0.ffn_gate_inp.weight', [64, 4])
    ]
  })))
  assert.deepEqual(oss.activeLayerBytes, [(64 * 4) * 4 + ((64 * 64 * 4 + 64 * 4 + 64 * 128 * 4) * 4) / 4])
  // A count that cannot be right reads every expert.
  const broken = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'x', 'x.block_count': 1, 'x.expert_count': 4, 'x.expert_used_count': 9 },
    tensors: [tensor('blk.0.ffn_up_exps.weight', [64, 32, 4])]
  })))
  assert.deepEqual(broken.experts, { count: 4, used: 4 })
  assert.deepEqual(broken.activeLayerBytes, broken.layerBytes)
  // No expert count: dense, whatever the names say.
  const unnamed = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'x', 'x.block_count': 1 },
    tensors: [tensor('blk.0.ffn_up_exps.weight', [64, 32, 4])]
  })))
  assert.equal(unnamed.experts, null)
  assert.deepEqual(unnamed.activeLayerBytes, unnamed.layerBytes)
})

test('expertLayerBytes: the experts llama.cpp can keep in CPU memory, per block', () => {
  // Dense: none.
  assert.deepEqual(modelPlan(parse(dense())).expertLayerBytes, [0, 0, 0, 0])
  // Kimi K3 in miniature: the routed experts, not the shared expert, the
  // router or its bias, and nothing in the leading dense block.
  const k = modelPlan(parse(kimi()))
  assert.deepEqual(k.expertLayerBytes, [0, ...new Array(8).fill(3 * 8192)])
  for (let i = 0; i < 9; i++) assert.ok(k.expertLayerBytes[i] < k.layerBytes[i])
  // Merged gate and up, with biases: all of them, as --n-cpu-moe matches
  // blk.N.ffn_(up|down|gate_up|gate)_(ch|)exps.
  const oss = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'gpt-oss', 'gpt-oss.block_count': 1, 'gpt-oss.expert_count': 4, 'gpt-oss.expert_used_count': 1 },
    tensors: [
      tensor('blk.0.ffn_down_exps.weight', [64, 64, 4]),
      tensor('blk.0.ffn_down_exps.bias', [64, 4]),
      tensor('blk.0.ffn_gate_up_exps.weight', [64, 128, 4]),
      tensor('blk.0.ffn_up_chexps.weight', [64, 32, 4]),
      tensor('blk.0.ffn_gate_inp.weight', [64, 4])
    ]
  })))
  assert.deepEqual(oss.expertLayerBytes, [(64 * 64 * 4 + 64 * 4 + 64 * 128 * 4 + 64 * 32 * 4) * 4])
  // One tensor per expert, as old files have them: a token still reads only
  // some, but llama.cpp's flags do not move them, so none can leave.
  const old = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'mixtral', 'mixtral.block_count': 1, 'mixtral.expert_count': 4, 'mixtral.expert_used_count': 1 },
    tensors: [tensor('blk.0.attn_q.weight', [64, 64]), ...[0, 1, 2, 3].map((e) => tensor(`blk.0.ffn_up.${e}.weight`, [64, 32]))]
  })))
  assert.ok(old.activeLayerBytes[0] < old.layerBytes[0])
  assert.deepEqual(old.expertLayerBytes, [0])
  // No expert count: not a mixture of experts llama.cpp runs.
  const unnamed = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'x', 'x.block_count': 1 },
    tensors: [tensor('blk.0.ffn_up_exps.weight', [64, 32, 4])]
  })))
  assert.deepEqual(unnamed.expertLayerBytes, [0])
  // Multi-token prediction blocks are not loaded, experts or not.
  const mtp = modelPlan(parse(gguf({
    metadata: { 'general.architecture': 'glm4moe', 'glm4moe.block_count': 2, 'glm4moe.nextn_predict_layers': 1, 'glm4moe.expert_count': 4, 'glm4moe.expert_used_count': 1 },
    tensors: [tensor('blk.0.ffn_up_exps.weight', [64, 32, 4]), tensor('blk.1.ffn_up_exps.weight', [64, 32, 4])]
  })))
  assert.deepEqual(mtp.expertLayerBytes, [64 * 32 * 4 * 4, 0])
})

test('Gemma style: shared KV blocks cache nothing, sliding-window blocks keep their window', () => {
  const plan = modelPlan(parse(dense({
    arch: 'gemma4',
    blocks: 6,
    heads: 8,
    kvHeads: 1,
    extra: {
      'gemma4.attention.key_length': 512,
      'gemma4.attention.value_length': 512,
      'gemma4.attention.key_length_swa': 256,
      'gemma4.attention.value_length_swa': 256,
      'gemma4.attention.sliding_window': 512,
      'gemma4.attention.sliding_window_pattern': [true, true, false, true, true, false],
      'gemma4.attention.shared_kv_layers': 2
    }
  })))
  assert.deepEqual(plan.kvBytesPerToken, [1024, 1024, 2048, 1024, 0, 0])
  assert.deepEqual(plan.kvWindow, [512, 512, null, 512, null, null])
})

test('multi-token prediction blocks are counted apart: they load only to guess tokens ahead', () => {
  const plan = modelPlan(parse(dense({ arch: 'glm4moe', blocks: 4, extra: { 'glm4moe.nextn_predict_layers': 1 } })))
  assert.deepEqual(plan.layerBytes, [BLOCK, BLOCK, BLOCK, 0])
  assert.deepEqual(plan.activeLayerBytes, [BLOCK, BLOCK, BLOCK, 0])
  assert.deepEqual(plan.kvBytesPerToken, [128, 128, 128, 0])
  // Still part of the file.
  assert.equal(plan.totalBytes, 4 * BLOCK + plan.inputBytes + plan.outputBytes)
  assert.equal(plan.blockCount, 4)
  // What guessing with them takes: the block, and its cache as an
  // attention block.
  assert.equal(plan.nextn, 1)
  assert.equal(plan.nextnBytes, BLOCK)
  assert.equal(plan.nextnKvBytesPerToken, 128)
  const none = modelPlan(parse(dense()))
  assert.equal(none.nextn, 0)
  assert.equal(none.nextnBytes, 0)
  assert.equal(none.nextnKvBytesPerToken, 0)
  // A count that leaves no block of the model is no prediction block.
  assert.equal(modelPlan(parse(dense({ arch: 'glm4moe', blocks: 2, extra: { 'glm4moe.nextn_predict_layers': 2 } }))).nextn, 0)
})

test('the vocabulary: its tokenizer, size and end tokens, and the bytes of its tokens as the file has them', () => {
  const tokens = Array.from({ length: 300 }, (_, i) => `t${i}`)
  const metadata = {
    'tokenizer.ggml.model': 'gpt2',
    'tokenizer.ggml.pre': 'qwen35',
    'tokenizer.ggml.tokens': tokens,
    'tokenizer.ggml.token_type': typed('array', tokens.map((_, i) => (i === 299 ? 3 : 1)), 'int32'),
    'tokenizer.ggml.eos_token_id': 299,
    'tokenizer.ggml.add_bos_token': false
  }
  const file = dense({ extra: metadata })
  const plan = modelPlan(parse(file))
  assert.deepEqual(plan.vocab, { model: 'gpt2', pre: 'qwen35', size: 300, bos: null, eos: 299, eot: null, eom: null, addBos: false, addEos: null })
  assert.equal(plan.recurrent, false)
  // Asked for, the token arrays come back as views of the bytes, never
  // copies; a header read without asking has none.
  const header = parseGGUF(file.buf, { fileSize: file.fileSize, raw: ['tokenizer.ggml.tokens', 'tokenizer.ggml.token_type', 'tokenizer.ggml.merges'] })
  assert.equal(header.raw['tokenizer.ggml.tokens'].buffer, file.buf.buffer)
  assert.equal(header.raw['tokenizer.ggml.tokens'].byteLength, 4 + 8 + tokens.reduce((n, t) => n + 8 + t.length, 0))
  assert.equal(header.raw['tokenizer.ggml.token_type'].byteLength, 4 + 8 + 300 * 4)
  assert.equal(header.raw['tokenizer.ggml.merges'], undefined)
  assert.equal(parse(file).raw, undefined)
  // An id past the vocabulary, or a name of the wrong type, is not said.
  const odd = modelPlan(parse(dense({ extra: { ...metadata, 'tokenizer.ggml.eos_token_id': 900, 'tokenizer.ggml.model': 7 } })))
  assert.equal(odd.vocab.eos, null)
  assert.equal(odd.vocab.model, null)
})

test('blocks that keep a state instead of a cache make a model recurrent', () => {
  assert.equal(modelPlan(parse(dense({ arch: 'qwen35', extra: { 'qwen35.ssm.state_size': 128, 'qwen35.full_attention_interval': 4 } }))).recurrent, true)
  assert.equal(modelPlan(parse(dense({ arch: 'rwkv7', extra: { 'rwkv7.wkv.head_size': 64 } }))).recurrent, true)
  assert.equal(modelPlan(parse(dense({ arch: 'granitehybrid', extra: { 'granitehybrid.attention.recurrent_layers': [true, false, true, false] } }))).recurrent, true)
  assert.equal(modelPlan(parse(dense({ arch: 'llama' }))).recurrent, false)
})

test('the state a request keeps is counted from the header, in the blocks that keep one', () => {
  // Qwen3.5 0.8B's sizes, in 8 blocks of which 6 keep a state: what
  // llama.cpp gives each request, in f32.
  const ssm = { 'qwen35.full_attention_interval': 4, 'qwen35.ssm.inner_size': 2048, 'qwen35.ssm.state_size': 128, 'qwen35.ssm.group_count': 16, 'qwen35.ssm.conv_kernel': 4 }
  const qwen = modelPlan(parse(dense({ arch: 'qwen35', blocks: 8, extra: ssm })))
  assert.equal(qwen.stateBytes, 6 * (3 * (2048 + 2 * 16 * 128) + 128 * 2048) * 4)
  // RWKV keeps one in every block: two token shifts and a WKV state.
  assert.equal(modelPlan(parse(dense({ arch: 'rwkv7', extra: { 'rwkv7.wkv.head_size': 64 } }))).stateBytes, 4 * (2 * 64 + 64 * 64) * 4)
  assert.equal(modelPlan(parse(dense({ arch: 'llama' }))).stateBytes, 0)
  // A header past any real model's counts as more than any device has.
  const huge = modelPlan(parse(dense({ arch: 'qwen35', blocks: 8, extra: { ...ssm, 'qwen35.ssm.inner_size': 2 ** 40, 'qwen35.ssm.state_size': 2 ** 20 } })))
  assert.equal(huge.stateBytes, Number.MAX_SAFE_INTEGER)
})

// A model in three files the way gguf-split writes them: all metadata in the
// first, split keys in every one.
function split ({ count = 3 } = {}) {
  const tensors = [tensor('token_embd.weight', [64, 100])]
  for (let i = 0; i < 4; i++) tensors.push(tensor(`blk.${i}.attn_q.weight`, [64, 64]), tensor(`blk.${i}.ffn_up.weight`, [64, 128]))
  tensors.push(tensor('output_norm.weight', [64]), tensor('output.weight', [64, 100]))
  const per = Math.ceil(tensors.length / count)
  return Array.from({ length: count }, (_, i) => {
    const keys = { 'split.no': typed('uint16', i), 'split.count': typed('uint16', count), 'split.tensors.count': typed('int32', tensors.length) }
    const metadata = i === 0
      ? { 'general.architecture': 'llama', 'general.file_type': 15, 'llama.block_count': 4, 'llama.embedding_length': 64, 'llama.attention.head_count': 4, ...keys }
      : keys
    return gguf({ metadata, tensors: tensors.slice(i * per, (i + 1) * per) })
  })
}

test('a split model is planned from all its files, in any order', () => {
  const files = split()
  const headers = files.map(parse)
  const plan = modelPlan(headers)
  assert.equal(plan.splitCount, 3)
  assert.equal(plan.complete, true)
  assert.equal(plan.quant, 'Q4_K_M')
  assert.deepEqual(plan.layerBytes, new Array(4).fill((64 * 64 + 64 * 128) * 4))
  assert.equal(plan.totalBytes, sum(files.map((f) => f.fileSize - f.dataOffset)))
  assert.deepEqual(modelPlan(headers.slice().reverse()), plan)
  assert.deepEqual(modelPlan([headers[2], headers[0], headers[1]]), plan)
  // A missing file leaves the plan incomplete; a file given twice counts once.
  const partial = modelPlan(headers.slice(0, 2))
  assert.equal(partial.complete, false)
  assert.ok(partial.totalBytes < plan.totalBytes)
  assert.deepEqual(modelPlan([...headers, headers[1]]), plan)
  assert.equal(modelPlan([headers[0], headers[0], headers[1]]).complete, false)
  // Without the first file there is no architecture to plan with.
  assert.throws(() => modelPlan(headers.slice(1)), GGUFError)
  // A file that claims billions of parts is planned at once, as incomplete.
  const claim = parse(gguf({ metadata: { 'general.architecture': 'llama', 'llama.block_count': 1, 'split.count': typed('uint32', 2 ** 32 - 1) } }))
  const t0 = performance.now()
  const odd = modelPlan(claim)
  assert.ok(performance.now() - t0 < 100 * slowdown())
  assert.equal(odd.complete, false)
  assert.equal(odd.splitCount, 2 ** 32 - 1)
})

test('a header too long for the first read grows until it is whole', async () => {
  const tokens = Array.from({ length: 20000 }, (_, i) => `token-${i}`)
  const file = gguf({
    metadata: { 'general.architecture': 'llama', 'llama.block_count': 1, 'tokenizer.ggml.tokens': tokens, 'tokenizer.chat_template': '{{ x }}' },
    tensors: [tensor('blk.0.attn_q.weight', [64, 64])]
  })
  assert.ok(file.buf.byteLength > 256 * 1024)
  // Only a prefix: NeedMoreData says how much is needed.
  assert.throws(() => parseGGUF(file.buf.subarray(0, 1000)), (err) => err instanceof NeedMoreData && err.code === 'ERR_GGUF_NEED_MORE' && err.bytes > 1000)
  const reads = []
  const read = async (start, end) => {
    reads.push([start, end])
    return file.buf.subarray(start, Math.min(end, file.buf.byteLength))
  }
  const header = await readGGUF(read, { fileSize: file.fileSize, initial: 16 * 1024 })
  assert.deepEqual(header, parse(file))
  // Long arrays are walked, not kept.
  assert.deepEqual(header.metadata['tokenizer.ggml.tokens'], { type: V.STRING, length: 20000 })
  assert.equal(modelPlan(header).vocabSize, 20000)
  assert.equal(modelPlan(header).chatTemplate, true)
  // Each read starts where the last ended and at least doubles what is in
  // hand (or stops at the end of the file), so a 300 KB header takes a few
  // reads, not hundreds.
  assert.ok(reads.length >= 3 && reads.length <= 6, `${reads.length} reads`)
  for (let i = 1; i < reads.length; i++) {
    assert.equal(reads[i][0], reads[i - 1][1])
    assert.ok(reads[i][1] >= 2 * reads[i][0] || reads[i][1] === file.fileSize)
  }
})

test('a short source, an empty answer and a size cap end the read with an error', async () => {
  const file = dense()
  const truncated = async (start, end) => file.buf.subarray(start, Math.min(end, 100))
  await assert.rejects(readGGUF(truncated, { initial: 64 }), (err) => err instanceof GGUFError && /ends inside its header/.test(err.message))
  await assert.rejects(readGGUF(truncated, { fileSize: 100, initial: 64 }), (err) => err instanceof GGUFError && /ends inside its header/.test(err.message))
  // A source that answers with something other than bytes, first or later.
  for (const answer of [null, undefined, 'GGUF', new ArrayBuffer(8), [71, 71]]) {
    await assert.rejects(readGGUF(async () => answer), (err) => err instanceof GGUFError && /ends inside its header/.test(err.message))
    let first = true
    const later = async (start, end) => {
      if (!first) return answer
      first = false
      return file.buf.subarray(0, 16)
    }
    await assert.rejects(readGGUF(later, { initial: 16 }), (err) => err instanceof GGUFError && /ends inside its header/.test(err.message))
  }
  const tokens = Array.from({ length: 20000 }, (_, i) => `token-${i}`)
  const big = gguf({ metadata: { 'general.architecture': 'llama', 'tokenizer.ggml.tokens': tokens } })
  const reads = []
  const read = async (start, end) => {
    reads.push(end - start)
    return big.buf.subarray(start, end)
  }
  await assert.rejects(readGGUF(read, { initial: 4096, max: 64 * 1024 }), (err) => err instanceof GGUFError && /too large/.test(err.message))
  assert.ok(sum(reads) <= 64 * 1024, `read ${sum(reads)} bytes`)
})

test('the real test model: byte totals equal the file data size', { skip: !process.env.PEER_LLM_TEST_MODEL && 'set PEER_LLM_TEST_MODEL to the Qwen3.5 0.8B Q4_0 file' }, async () => {
  const fh = await fs.open(process.env.PEER_LLM_TEST_MODEL)
  try {
    const { size } = await fh.stat()
    const read = async (start, end) => {
      const buf = Buffer.alloc(end - start)
      const { bytesRead } = await fh.read(buf, 0, end - start, start)
      return buf.subarray(0, bytesRead)
    }
    const header = await readGGUF(read, { fileSize: size })
    const plan = modelPlan([header])
    assert.equal(plan.arch, 'qwen35')
    assert.equal(plan.quant, 'Q4_0')
    assert.equal(plan.blockCount, 24)
    assert.equal(plan.complete, true)
    assert.equal(plan.totalBytes, size - header.dataOffset)
    assert.equal(sum(header.tensors.map((t) => t.bytes)), size - header.dataOffset)
    // Tied embeddings: the output layer is a copy of token_embd.
    const embed = header.tensors.find((t) => t.name === 'token_embd.weight').bytes
    const norm = header.tensors.find((t) => t.name === 'output_norm.weight').bytes
    assert.equal(plan.inputBytes, embed)
    assert.equal(plan.outputBytes, embed + norm)
    assert.equal(sum(plan.layerBytes) + plan.inputBytes + norm + plan.otherBytes, plan.totalBytes)
    assert.equal(plan.experts, null)
    assert.deepEqual(plan.activeLayerBytes, plan.layerBytes)
    assert.deepEqual(plan.expertLayerBytes, new Array(24).fill(0))
    assert.equal(plan.activeBytes, sum(plan.layerBytes) + plan.outputBytes)
    // Hybrid: full attention in every 4th block, 2 KV heads of 256 dims.
    const attention = plan.kvBytesPerToken.map((b, i) => (b > 0 ? i : -1)).filter((i) => i >= 0)
    assert.deepEqual(attention, [3, 7, 11, 15, 19, 23])
    assert.equal(sum(plan.kvBytesPerToken), 6 * 2 * (256 + 256) * 2)
    assert.ok(plan.kvWindow.every((w) => w === null))
  } finally {
    await fh.close()
  }
})

test('malformed headers are refused', () => {
  const head = (tensors, kvs) => new Writer().u32(MAGIC).u32(3).u64(tensors).u64(kvs)
  const refused = (buf, message, fileSize = buf.byteLength) => {
    assert.throws(() => parseGGUF(buf, { fileSize }), (err) => err instanceof GGUFError && err.code === 'ERR_GGUF' && message.test(err.message))
  }
  refused(new Writer().u32(0x46554746).u32(3).u64(0).u64(0).buffer(), /not a GGUF file/)
  refused(Buffer.from('GGML' + '\0'.repeat(20)), /not a GGUF file/)
  refused(new Writer().u32(MAGIC).u32(1).u64(0).u64(0).buffer(), /version 1/)
  refused(new Writer().u32(MAGIC).u32(4).u64(0).u64(0).buffer(), /version 4/)
  // Counts beyond any real model.
  refused(head(2 ** 20 + 1, 0).buffer(), /too large/)
  refused(head(0, 2 ** 16 + 1).buffer(), /too large/)
  refused(head(2 ** 60, 0).buffer(), /number is too large/)
  // Counts the file cannot hold.
  refused(head(1000, 0).buffer(), /ends inside its header/)
  refused(head(0, 1000).buffer(), /ends inside its header/)
  // A key-value pair of a type GGUF does not have.
  refused(head(0, 1).str('a').u32(99).u32(0).buffer(), /Unknown GGUF value type 99/)
  refused(head(0, 1).str('a').u32(V.ARRAY).u32(99).u64(1).u32(0).buffer(), /Unknown GGUF value type 99/)
  // Arrays of arrays.
  refused(head(0, 1).str('a').u32(V.ARRAY).u32(V.ARRAY).u64(1).u32(V.UINT8).u64(1).u8(1).buffer(), /Nested/)
  // Duplicate keys and tensors.
  refused(head(0, 2).str('a').u32(V.UINT8).u8(1).str('a').u32(V.UINT8).u8(2).buffer(), /appears twice/)
  const t = (w, name) => w.str(name).u32(1).u64(4).u32(0).u64(0)
  refused(t(t(head(2, 0), 'x'), 'x').buffer(), /appears twice/)
  // A tensor off the alignment, or past the end of the file.
  refused(head(1, 0).str('x').u32(1).u64(4).u32(0).u64(3).buffer(), /not aligned/)
  refused(head(1, 1).str('general.alignment').u32(V.UINT32).u32(64).str('x').u32(1).u64(4).u32(0).u64(32).buffer(), /not aligned/)
  const past = gguf({ tensors: [tensor('a', [8]), tensor('b', [8])] })
  assert.equal(parseGGUF(past.buf, { fileSize: past.fileSize }).tensors[1].bytes, 32)
  refused(past.buf, /ends before its tensors/, past.fileSize - 33)
  // Too many dimensions, or more elements than a number can count.
  refused(head(1, 0).str('x').u32(9).push(Buffer.alloc(64)).buffer(), /too many dimensions/)
  refused(head(1, 0).str('x').u32(2).u64(2 ** 40).u64(2 ** 40).u32(0).u64(0).buffer(), /tensor is too large/)
  // Over-long keys and tensor names.
  refused(head(0, 1).u64(65 * 1024).push(Buffer.alloc(64)).buffer(), /string is too long/)
  refused(head(1, 0).u64(1000).push(Buffer.alloc(64)).buffer(), /string is too long/)
  // An alignment llama.cpp would refuse.
  for (const alignment of [0, 3, 48, 2 ** 31]) {
    refused(head(0, 1).str('general.alignment').u32(V.UINT32).u32(alignment).buffer(), /alignment/)
  }
  refused(head(0, 1).str('general.alignment').u32(V.STRING).str('32').buffer(), /alignment/)
  assert.equal(parseGGUF(head(0, 1).str('general.alignment').u32(V.UINT32).u32(64).buffer()).alignment, 64)
  assert.throws(() => parseGGUF('GGUF'), TypeError)
  assert.throws(() => parseGGUF(null), TypeError)
})

test('a header that claims huge sizes fails fast, without allocating them', async () => {
  const head = () => new Writer().u32(MAGIC).u32(3).u64(0).u64(1).str('a').u32(V.ARRAY)
  const before = process.memoryUsage()
  const started = Date.now()
  // A trillion u64s and a trillion strings, in a file of a few dozen bytes.
  for (const item of [V.UINT64, V.STRING, V.UINT8]) {
    const buf = head().u32(item).u64(2 ** 40).buffer()
    assert.throws(() => parseGGUF(buf, { fileSize: buf.byteLength }), (err) => err instanceof GGUFError && /ends inside its header/.test(err.message))
    // Without the size it asks for more, and a reader with a cap stops.
    assert.throws(() => parseGGUF(buf), (err) => err instanceof NeedMoreData && err.bytes > 2 ** 40)
    const reads = []
    await assert.rejects(readGGUF(async (start, end) => { reads.push([start, end]); return buf.subarray(start, end) }), /too large/)
    assert.equal(reads.length, 1)
  }
  // Strings: a key-value pair whose value claims a terabyte.
  const string = new Writer().u32(MAGIC).u32(3).u64(0).u64(1).str('a').u32(V.STRING).u64(2 ** 40).buffer()
  assert.throws(() => parseGGUF(string, { fileSize: string.byteLength }), /too long/)
  const after = process.memoryUsage()
  assert.ok(Date.now() - started < 1000)
  assert.ok(after.arrayBuffers - before.arrayBuffers < 64 * 1024 * 1024)
  assert.ok(after.heapUsed - before.heapUsed < 64 * 1024 * 1024)
})

test('a header of many short arrays keeps only so many items', () => {
  // 200 arrays of 1024 bytes: each is short, together they would take
  // eight times their size in memory.
  const w = new Writer().u32(MAGIC).u32(3).u64(0).u64(200)
  for (let i = 0; i < 200; i++) w.str('k' + i).u32(V.ARRAY).u32(V.UINT8).u64(1024).push(Buffer.alloc(1024, i))
  const buf = w.buffer()
  const { metadata } = parseGGUF(buf, { fileSize: buf.byteLength })
  const kept = Object.values(metadata).filter(Array.isArray)
  assert.equal(kept.length, 64)
  assert.deepEqual(kept[63], new Array(1024).fill(63))
  assert.deepEqual(metadata.k64, { type: V.UINT8, length: 1024 })
  assert.deepEqual(metadata.k199, { type: V.UINT8, length: 1024 })
})

test('every scalar type reads back', () => {
  const file = gguf({
    metadata: {
      u8: typed('uint8', 200),
      i8: typed('int8', -100),
      u16: typed('uint16', 60000),
      i16: typed('int16', -30000),
      u32: typed('uint32', 4000000000),
      i32: typed('int32', -2000000000),
      f32: typed('float32', 1.5),
      b: typed('bool', true),
      s: typed('string', 'h\u00e9llo'),
      u64: typed('uint64', 2 ** 50),
      i64: typed('int64', -(2 ** 50)),
      f64: typed('float64', Math.PI),
      list: typed('array', [1, 2, 3], 'int16')
    }
  })
  const { metadata } = parse(file)
  assert.deepEqual({ ...metadata }, {
    u8: 200, i8: -100, u16: 60000, i16: -30000, u32: 4000000000, i32: -2000000000, f32: 1.5, b: true, s: 'h\u00e9llo', u64: 2 ** 50, i64: -(2 ** 50), f64: Math.PI, list: [1, 2, 3]
  })
  assert.equal(Object.getPrototypeOf(metadata), null)
  // A u64 past what a number holds exactly is refused.
  assert.throws(() => parse(gguf({ metadata: { big: typed('uint64', 2n ** 60n) } })), /number is too large/)
})

test('modelPlan refuses headers it cannot plan', () => {
  assert.throws(() => modelPlan([]), /No GGUF header/)
  assert.throws(() => modelPlan([{}]), /Not a parsed GGUF header/)
  assert.throws(() => modelPlan(null), /Not a parsed GGUF header/)
  const without = (metadata) => modelPlan(parse(gguf({ metadata })))
  assert.throws(() => without({}), /architecture/)
  assert.throws(() => without({ 'general.architecture': 'llama' }), /layer count/)
  assert.throws(() => without({ 'general.architecture': 'llama', 'llama.block_count': 0 }), /layer count/)
  assert.throws(() => without({ 'general.architecture': 'llama', 'llama.block_count': 5000 }), /layer count/)
  assert.throws(() => without({ 'general.architecture': 'llama', 'llama.block_count': 'four' }), /layer count/)
  // An architecture no llama.cpp has: empty, a sentence, or megabytes long.
  for (const arch of ['', 'llama\u0000', 'my model', 'x'.repeat(65), 'a'.repeat(1024 * 1024)]) {
    assert.throws(() => without({ 'general.architecture': arch }), /architecture/, JSON.stringify(arch.slice(0, 16)))
  }
  assert.equal(without({ 'general.architecture': 'nemotron_h', 'nemotron_h.block_count': 1 }).arch, 'nemotron_h')
})

test('metadata of the wrong type gives no value, never a borrowed one', () => {
  const plan = (extra) => modelPlan(parse(gguf({ metadata: { 'general.architecture': 'llama', 'llama.block_count': 1, ...extra } })))
  // A file type given as text is not a key of the type table, whatever it
  // spells.
  for (const fileType of ['constructor', '__proto__', 'toString', '15', 1.5, -1, true]) {
    assert.equal(plan({ 'general.file_type': fileType }).quant, null, String(fileType))
  }
  assert.equal(plan({ 'general.file_type': 15 }).quant, 'Q4_K_M')
  // A context length is a positive whole number, or unknown.
  for (const context of ['4096', 'x'.repeat(100_000), -1, 0, 1.5, [4096], true]) {
    assert.equal(plan({ 'llama.context_length': context }).contextLength, null, JSON.stringify(context).slice(0, 16))
  }
  assert.equal(plan({ 'llama.context_length': 4096 }).contextLength, 4096)
  assert.equal(plan({}).contextLength, null)
  // An embedding length that is no size counts as none, and the KV cache
  // never comes out negative.
  for (const embedding of [-64, '64', NaN]) {
    const p = plan({ 'llama.embedding_length': typed(typeof embedding === 'string' ? 'string' : 'float32', embedding), 'llama.attention.head_count': 4 })
    assert.equal(p.embeddingLength, 0)
    assert.deepEqual(p.kvBytesPerToken, [0])
  }
})

// Against the real Hugging Face Hub: only headers, with Range requests.
const live = process.env.PEER_LLM_LIVE_HF !== '1' && 'set PEER_LLM_LIVE_HF=1 to read real headers from huggingface.co'

test('live: Kimi K3 from its headers alone', { skip: live, timeout: 300_000 }, async () => {
  const repo = 'unsloth/Kimi-K3-GGUF'
  const res = await fetch(`https://huggingface.co/api/models/${repo}/tree/main/UD-Q1_0`)
  assert.equal(res.status, 200)
  const files = (await res.json()).filter((f) => f.type === 'file' && f.path.endsWith('.gguf')).sort((a, b) => a.path.localeCompare(b.path))
  assert.ok(files.length > 1, 'a split model')
  let fetched = 0
  const headers = []
  for (const [i, f] of files.entries()) {
    const url = `https://huggingface.co/${repo}/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}`
    const read = async (start, end) => {
      const r = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } })
      assert.equal(r.status, 206)
      const buf = Buffer.from(await r.arrayBuffer())
      assert.ok(buf.byteLength <= end - start)
      fetched += buf.byteLength
      return buf
    }
    // The first file holds the metadata and vocabulary; the others only name
    // their tensors, so a small first read keeps weights out of the fetch.
    headers.push(await readGGUF(read, { fileSize: f.size, initial: i === 0 ? 1024 * 1024 : 64 * 1024 }))
  }
  const plan = modelPlan(headers)
  assert.equal(plan.arch, 'kimi-k3')
  assert.equal(plan.blockCount, 93)
  assert.equal(plan.complete, true)
  assert.equal(plan.splitCount, files.length)
  assert.equal(plan.totalBytes, sum(headers.map((h, i) => files[i].size - h.dataOffset)))
  assert.deepEqual(plan.experts, { count: 896, used: 16 })
  // About 1/7 of the bytes are read per token: the dense part, the shared
  // experts and 16 of 896 routed experts.
  assert.ok(plan.activeBytes > 0.1 * plan.totalBytes && plan.activeBytes < 0.2 * plan.totalBytes, `${plan.activeBytes} of ${plan.totalBytes}`)
  assert.equal(plan.activeLayerBytes[0], plan.layerBytes[0], 'the leading dense block')
  // Most of the bytes are routed experts, which may leave fast memory; the
  // leading dense block has none.
  assert.equal(plan.expertLayerBytes[0], 0)
  assert.ok(sum(plan.expertLayerBytes) > 0.7 * plan.totalBytes, `${sum(plan.expertLayerBytes)} of ${plan.totalBytes}`)
  // MLA in 24 blocks: 1 in 4 plus the last, 576 latent dims, no V.
  const attention = plan.kvBytesPerToken.map((b, i) => (b > 0 ? i : -1)).filter((i) => i >= 0)
  assert.deepEqual(attention, [...Array.from({ length: 23 }, (_, i) => 4 * i + 3), 92])
  assert.ok(plan.kvBytesPerToken.every((b) => b === 0 || b === 1152))
  assert.equal(sum(plan.kvBytesPerToken), 24 * 1152)
  // A million tokens of context take under 30 GB of cache.
  assert.ok(memoryNeed(plan, { contextLength: 1048576 }).kv < 30e9)
  // Headers only: a few megabytes for a 466 GB model.
  assert.ok(fetched < 16 * 1024 * 1024, `fetched ${fetched} bytes`)
})
