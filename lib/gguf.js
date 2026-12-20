// A GGUF header reader and the numbers the layer manager needs from it.
//
// Only the header is read: metadata and tensor infos. It works on a prefix of
// the file, so a model on Hugging Face can be planned from a few megabytes
// fetched with a Range request before anyone downloads it.

import b4a from 'b4a'

const MAGIC = 0x46554747 // "GGUF", little-endian
const DEFAULT_ALIGNMENT = 32

// Arrays longer than this are walked but not kept (a vocabulary is 150k
// strings), so a header never costs more memory than it needs. Nor are
// arrays past a total that real headers stay far below: a byte in the file
// would take eight in memory.
const KEEP_ARRAY = 1024
const KEEP_TOTAL = 64 * 1024
const MAX_STRING = 64 * 1024 * 1024
const MAX_KEY = 64 * 1024
// ggml keeps tensor names under 64 bytes.
const MAX_NAME = 256
const MAX_TENSORS = 1 << 20
const MAX_KV = 1 << 16
const MAX_DIMS = 8
const MAX_ALIGNMENT = 2 ** 30
// The least a key-value pair and a tensor info take in the file.
const MIN_KV_BYTES = 8 + 4 + 1
const MIN_TENSOR_BYTES = 8 + 4 + 4 + 8
const ARCH = /^[\w.-]{1,64}$/

const T = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12
}

const SCALAR_SIZE = {
  [T.UINT8]: 1,
  [T.INT8]: 1,
  [T.UINT16]: 2,
  [T.INT16]: 2,
  [T.UINT32]: 4,
  [T.INT32]: 4,
  [T.FLOAT32]: 4,
  [T.BOOL]: 1,
  [T.UINT64]: 8,
  [T.INT64]: 8,
  [T.FLOAT64]: 8
}

// ggml tensor types: [elements per block, bytes per block]. Only used when a
// tensor's size cannot be read from the offsets (the last tensor of a prefix
// whose file size is unknown).
const GGML_TYPES = {
  0: [1, 4], // F32
  1: [1, 2], // F16
  2: [32, 18], // Q4_0
  3: [32, 20], // Q4_1
  6: [32, 22], // Q5_0
  7: [32, 24], // Q5_1
  8: [32, 34], // Q8_0
  9: [32, 36], // Q8_1
  10: [256, 84], // Q2_K
  11: [256, 110], // Q3_K
  12: [256, 144], // Q4_K
  13: [256, 176], // Q5_K
  14: [256, 210], // Q6_K
  15: [256, 292], // Q8_K
  16: [256, 66], // IQ2_XXS
  17: [256, 74], // IQ2_XS
  18: [256, 98], // IQ3_XXS
  19: [256, 50], // IQ1_S
  20: [32, 18], // IQ4_NL
  21: [256, 110], // IQ3_S
  22: [256, 82], // IQ2_S
  23: [256, 136], // IQ4_XS
  24: [1, 1], // I8
  25: [1, 2], // I16
  26: [1, 4], // I32
  27: [1, 8], // I64
  28: [1, 8], // F64
  29: [256, 56], // IQ1_M
  30: [1, 2], // BF16
  34: [256, 54], // TQ1_0
  35: [256, 66], // TQ2_0
  39: [32, 17], // MXFP4
  40: [64, 36], // NVFP4
  41: [128, 18], // Q1_0
  42: [64, 18], // Q2_0
  43: [1, 1] // F8_E4M3
}

const FILE_TYPES = {
  0: 'F32',
  1: 'F16',
  2: 'Q4_0',
  3: 'Q4_1',
  7: 'Q8_0',
  8: 'Q5_0',
  9: 'Q5_1',
  10: 'Q2_K',
  11: 'Q3_K_S',
  12: 'Q3_K_M',
  13: 'Q3_K_L',
  14: 'Q4_K_S',
  15: 'Q4_K_M',
  16: 'Q5_K_S',
  17: 'Q5_K_M',
  18: 'Q6_K',
  19: 'IQ2_XXS',
  20: 'IQ2_XS',
  21: 'Q2_K_S',
  22: 'IQ3_XS',
  23: 'IQ3_XXS',
  24: 'IQ1_S',
  25: 'IQ4_NL',
  26: 'IQ3_S',
  27: 'IQ3_M',
  28: 'IQ2_S',
  29: 'IQ2_M',
  30: 'IQ4_XS',
  31: 'IQ1_M',
  32: 'BF16',
  36: 'TQ1_0',
  37: 'TQ2_0',
  38: 'MXFP4_MOE',
  39: 'NVFP4',
  40: 'Q1_0',
  41: 'Q2_0',
  42: 'F8_E4M3'
}

export class NeedMoreData extends Error {
  constructor (bytes) {
    super(`The GGUF header needs at least ${bytes} bytes`)
    this.name = 'NeedMoreData'
    this.code = 'ERR_GGUF_NEED_MORE'
    this.bytes = bytes
  }
}

export class GGUFError extends Error {
  constructor (message) {
    super(message)
    this.name = 'GGUFError'
    this.code = 'ERR_GGUF'
  }
}

class Reader {
  constructor (buf, fileSize) {
    this.buf = buf
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    this.offset = 0
    this.fileSize = fileSize
    this.kept = 0
  }

  need (n) {
    const end = this.offset + n
    if (end <= this.buf.byteLength) return
    // A header that runs past the end of its file is broken, not short, so
    // no caller goes on fetching for it.
    if (this.fileSize !== null && end > this.fileSize) throw new GGUFError('The GGUF file ends inside its header')
    throw new NeedMoreData(end)
  }

  u8 () { this.need(1); return this.view.getUint8(this.offset++) }
  u32 () { this.need(4); const v = this.view.getUint32(this.offset, true); this.offset += 4; return v }
  i32 () { this.need(4); const v = this.view.getInt32(this.offset, true); this.offset += 4; return v }
  f32 () { this.need(4); const v = this.view.getFloat32(this.offset, true); this.offset += 4; return v }
  f64 () { this.need(8); const v = this.view.getFloat64(this.offset, true); this.offset += 8; return v }

  u64 () {
    this.need(8)
    const v = this.view.getBigUint64(this.offset, true)
    this.offset += 8
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new GGUFError('A GGUF number is too large')
    return Number(v)
  }

  i64 () {
    this.need(8)
    const v = this.view.getBigInt64(this.offset, true)
    this.offset += 8
    return Number(v)
  }

  string (max = MAX_STRING) {
    const length = this.u64()
    if (length > max) throw new GGUFError('A GGUF string is too long')
    this.need(length)
    const s = b4a.toString(this.buf.subarray(this.offset, this.offset + length))
    this.offset += length
    return s
  }

  skip (n) {
    this.need(n)
    this.offset += n
  }

  scalar (type) {
    switch (type) {
      case T.UINT8: return this.u8()
      case T.INT8: { const v = this.u8(); return v > 127 ? v - 256 : v }
      case T.UINT16: { this.need(2); const v = this.view.getUint16(this.offset, true); this.offset += 2; return v }
      case T.INT16: { this.need(2); const v = this.view.getInt16(this.offset, true); this.offset += 2; return v }
      case T.UINT32: return this.u32()
      case T.INT32: return this.i32()
      case T.FLOAT32: return this.f32()
      case T.BOOL: return this.u8() !== 0
      case T.STRING: return this.string()
      case T.UINT64: return this.u64()
      case T.INT64: return this.i64()
      case T.FLOAT64: return this.f64()
      default: throw new GGUFError(`Unknown GGUF value type ${type}`)
    }
  }

  value (type) {
    if (type !== T.ARRAY) return this.scalar(type)
    const itemType = this.u32()
    const length = this.u64()
    if (itemType === T.ARRAY) throw new GGUFError('Nested GGUF arrays are not supported')
    const size = itemType === T.STRING ? 8 : SCALAR_SIZE[itemType]
    if (!size) throw new GGUFError(`Unknown GGUF value type ${itemType}`)
    // Every item takes at least `size` bytes, so a count the file cannot
    // hold stops here, before anything is walked or kept.
    this.need(size * length)
    if (length <= KEEP_ARRAY && this.kept + length <= KEEP_TOTAL) {
      this.kept += length
      const items = []
      for (let i = 0; i < length; i++) items.push(this.scalar(itemType))
      return items
    }
    if (itemType === T.STRING) {
      for (let i = 0; i < length; i++) {
        const n = this.u64()
        if (n > MAX_STRING) throw new GGUFError('A GGUF string is too long')
        this.skip(n)
      }
    } else {
      this.skip(size * length)
    }
    return { type: itemType, length }
  }
}

function alignmentOf (metadata) {
  const v = metadata['general.alignment']
  if (v === undefined) return DEFAULT_ALIGNMENT
  // llama.cpp refuses any other alignment, and offsets depend on it.
  if (!Number.isInteger(v) || v < 1 || v > MAX_ALIGNMENT || (v & (v - 1)) !== 0) throw new GGUFError('The GGUF alignment is not a power of two')
  return v
}

// Parse a GGUF header from the start of a file. Throws NeedMoreData with the
// byte count to fetch when `buf` is too short. `fileSize`, when known, gives
// the last tensor its size and turns a header that claims more than the file
// holds into an error. `raw` names keys whose bytes the caller wants as they
// are in the file, a vocabulary to compare, say: they come back in
// header.raw[key], views of `buf`, never copies.
export function parseGGUF (buf, { fileSize = null, raw = null } = {}) {
  if (!b4a.isBuffer(buf)) throw new TypeError('A GGUF header is parsed from bytes')
  const r = new Reader(buf, Number.isSafeInteger(fileSize) && fileSize >= 0 ? fileSize : null)
  if (r.u32() !== MAGIC) throw new GGUFError('This is not a GGUF file')
  const version = r.u32()
  if (version < 2 || version > 3) throw new GGUFError(`GGUF version ${version} is not supported`)
  const tensorCount = r.u64()
  const kvCount = r.u64()
  if (tensorCount > MAX_TENSORS || kvCount > MAX_KV) throw new GGUFError('The GGUF header is too large')
  r.need(kvCount * MIN_KV_BYTES + tensorCount * MIN_TENSOR_BYTES)

  const keep = raw ? new Set(raw) : null
  const bytes = Object.create(null)
  const metadata = Object.create(null)
  for (let i = 0; i < kvCount; i++) {
    const key = r.string(MAX_KEY)
    if (key in metadata) throw new GGUFError('A GGUF key appears twice')
    const type = r.u32()
    const start = r.offset
    metadata[key] = r.value(type)
    if (keep?.has(key)) bytes[key] = buf.subarray(start, r.offset)
  }

  const tensors = []
  const names = new Set()
  for (let i = 0; i < tensorCount; i++) {
    const name = r.string(MAX_NAME)
    if (names.has(name)) throw new GGUFError('A GGUF tensor appears twice')
    names.add(name)
    const nDims = r.u32()
    if (nDims > MAX_DIMS) throw new GGUFError('A GGUF tensor has too many dimensions')
    let elements = 1
    const dims = []
    for (let d = 0; d < nDims; d++) {
      const dim = r.u64()
      dims.push(dim)
      elements *= dim
    }
    if (elements > Number.MAX_SAFE_INTEGER) throw new GGUFError('A GGUF tensor is too large')
    const type = r.u32()
    const offset = r.u64()
    tensors.push({ name, dims, type, offset, elements, bytes: null })
  }

  const alignment = alignmentOf(metadata)
  const dataOffset = Math.ceil(r.offset / alignment) * alignment
  const dataSize = r.fileSize === null ? null : r.fileSize - dataOffset
  for (const t of tensors) {
    // The format puts every tensor on the alignment, and llama.cpp refuses
    // a file that does not, so sizes taken from the offsets can be trusted.
    if (t.offset % alignment !== 0) throw new GGUFError('A GGUF tensor is not aligned')
    if (dataSize !== null && t.offset > dataSize) throw new GGUFError('The GGUF file ends before its tensors')
  }
  sizeTensors(tensors, dataSize)

  const header = { version, metadata, tensors, alignment, headerBytes: r.offset, dataOffset }
  if (keep) header.raw = bytes
  return header
}

// The bytes of a tensor's data, without the padding after it: what
// llama.cpp reads, sends and hashes for it. null for a type it does not know.
export function tensorBytes (tensor) {
  return typeBytes(tensor?.type, tensor?.elements)
}

function typeBytes (type, elements) {
  const entry = GGML_TYPES[type]
  if (!entry) return null
  const [block, size] = entry
  return Math.ceil(elements / block) * size
}

function sizeTensors (tensors, dataSize) {
  const order = tensors.slice().sort((a, b) => a.offset - b.offset)
  for (let i = 0; i < order.length; i++) {
    const t = order[i]
    const next = i + 1 < order.length ? order[i + 1].offset : dataSize
    // Offsets include alignment padding, which is the right thing to count:
    // it is memory the tensor takes once loaded.
    t.bytes = next === null ? typeBytes(t.type, t.elements) : next - t.offset
    if (t.bytes === null || t.bytes < 0) t.bytes = typeBytes(t.type, t.elements)
  }
}

// Read a header from any source that can return byte ranges. `read(start,
// end)` resolves to the bytes in [start, end). Used with files and with HTTP
// Range requests alike.
export async function readGGUF (read, { fileSize = null, initial = 2 * 1024 * 1024, max = 256 * 1024 * 1024, raw = null } = {}) {
  // A source may return less than asked for (a short file, a server that
  // caps ranges), so the bytes in hand are what counts, not what was asked.
  let buf = await read(0, Math.min(initial, fileSize ?? initial))
  if (!b4a.isBuffer(buf)) throw new GGUFError('The GGUF file ends inside its header')
  for (;;) {
    try {
      return parseGGUF(buf, { fileSize, raw })
    } catch (err) {
      if (!(err instanceof NeedMoreData)) throw err
      const size = buf.byteLength
      if (fileSize !== null && (size >= fileSize || err.bytes > fileSize)) throw new GGUFError('The GGUF file ends inside its header')
      // Do not fetch a few hundred megabytes for a header that says it is
      // larger than any real one.
      if (err.bytes > max) throw new GGUFError('The GGUF header is too large')
      const want = Math.min(Math.max(err.bytes + 64 * 1024, size * 2), max, fileSize ?? Infinity)
      if (want <= size) throw new GGUFError('The GGUF header is too large')
      const more = await read(size, want)
      if (!b4a.isBuffer(more) || more.byteLength === 0) throw new GGUFError('The GGUF file ends inside its header')
      buf = b4a.concat([buf, more])
    }
  }
}

function meta (metadata, arch, key, fallback = null) {
  const v = metadata[`${arch}.${key}`]
  return v === undefined ? fallback : v
}

function perLayer (value, n, fallback) {
  if (Array.isArray(value)) return Array.from({ length: n }, (_, i) => (Number.isFinite(value[i]) ? value[i] : fallback))
  const v = Number.isFinite(value) ? value : fallback
  return new Array(n).fill(v)
}

// A per-block flag: an array of booleans or numbers, one per block.
function flags (value, n) {
  if (!Array.isArray(value)) return null
  return Array.from({ length: n }, (_, i) => value[i] === true || (typeof value[i] === 'number' && value[i] !== 0))
}

function positive (v) {
  return Number.isFinite(v) && v > 0 ? v : 0
}

// Weights a token reads only in part: of a block's experts, each token runs
// `used`. Merged expert tensors are named *_exps (*_chexps for chunked ones,
// with their biases); old files keep one tensor per expert, ffn_up.3.weight.
// Shared experts (*_shexp) and the router run for every token.
const EXPERT = /^blk\.\d+\.(?:[a-z0-9_]+_(?:ch)?exps|ffn_(?:gate|up|down)\.\d+)\./
// The expert tensors llama.cpp's --cpu-moe and --n-cpu-moe keep in CPU
// memory, by the pattern it matches them with. Only these can sit in slower
// memory than the rest of their block.
const MOVABLE = /^blk\.\d+\.ffn_(?:up|down|gate_up|gate)_(?:ch)?exps\./

function expertCounts (metadata, arch, blockCount) {
  const count = meta(metadata, arch, 'expert_count', 0)
  if (!Number.isInteger(count) || count < 1) return null
  const valid = (u) => Number.isInteger(u) && u > 0 && u <= count
  const per = perLayer(meta(metadata, arch, 'expert_used_count'), blockCount, null)
  const known = per.filter(valid)
  // A block without a usable count runs as many as the busiest one, or all.
  const most = known.length ? Math.max(...known) : count
  return { count, used: most, perLayer: per.map((u) => (valid(u) ? u : most)) }
}

// Bytes of f16 K and V a block caches per token of context, and how many
// tokens a sliding-window block keeps (null: the whole context). This is what
// llama.cpp allocates:
// - hybrid models cache only their attention blocks: head_count_kv is 0 for
//   the others, or recurrent_layers or full_attention_interval says which;
// - MLA models (DeepSeek, Kimi) cache the compressed latent as K and no V;
// - Gemma 3n and 4 reuse earlier blocks' cache in the last shared_kv_layers;
// - multi-token prediction blocks load only to guess tokens ahead, so they
//   are counted apart, in `nextn`, as attention blocks: each is one;
// - sliding-window blocks have their own head size and keep only the window.
function kvPlan (metadata, arch, blockCount, embedding, skipFrom) {
  const heads = perLayer(meta(metadata, arch, 'attention.head_count'), blockCount, 0)
  const kvHeads = perLayer(meta(metadata, arch, 'attention.head_count_kv'), blockCount, null)
  const keyLength = positive(meta(metadata, arch, 'attention.key_length'))
  const valueLength = positive(meta(metadata, arch, 'attention.value_length'))
  const keySwa = positive(meta(metadata, arch, 'attention.key_length_swa'))
  const valueSwa = positive(meta(metadata, arch, 'attention.value_length_swa'))
  const mla = positive(meta(metadata, arch, 'attention.key_length_mla')) > 0 && positive(meta(metadata, arch, 'attention.value_length_mla')) > 0
  const recurrent = flags(meta(metadata, arch, 'attention.recurrent_layers'), blockCount)
  const interval = meta(metadata, arch, 'full_attention_interval')
  const shared = meta(metadata, arch, 'attention.shared_kv_layers', 0)
  const ownFrom = Number.isInteger(shared) && shared > 0 && shared < blockCount ? blockCount - shared : blockCount
  const swa = flags(meta(metadata, arch, 'attention.sliding_window_pattern'), blockCount)
  const window = meta(metadata, arch, 'attention.sliding_window')

  const perToken = new Array(blockCount)
  const windows = new Array(blockCount).fill(null)
  let nextn = 0
  for (let i = 0; i < blockCount; i++) {
    const h = heads[i] || 0
    const hkv = kvHeads[i] === null ? h : kvHeads[i]
    const sliding = !!swa?.[i]
    const k = (sliding && keySwa) || keyLength || (h > 0 ? embedding / h : 0)
    const v = mla ? 0 : (sliding && valueSwa) || valueLength || k
    let bytes = Math.max(0, hkv) * (k + v) * 2
    if (i >= skipFrom) nextn += bytes
    const attention = recurrent ? !recurrent[i] : !(Number.isInteger(interval) && interval > 1 && (i + 1) % interval !== 0)
    if (!attention || i >= ownFrom || i >= skipFrom) bytes = 0
    perToken[i] = bytes
    if (bytes > 0 && sliding && Number.isInteger(window) && window > 0) windows[i] = window
  }
  return { perToken, windows, nextn }
}

// Bytes of state one request keeps, as llama.cpp gives each request it runs
// at once: f32 token shift and WKV states in every block of RWKV, conv and
// SSM states in the blocks of Mamba and Qwen3.5's linear attention that
// cache nothing per token.
function stateBytes (metadata, arch, embedding, perToken) {
  const wkv = positive(meta(metadata, arch, 'wkv.head_size'))
  let floats
  let blocks
  if (wkv > 0) {
    floats = (positive(meta(metadata, arch, 'token_shift_count')) || 2) * embedding + embedding * wkv
    blocks = perToken.length
  } else {
    const inner = positive(meta(metadata, arch, 'ssm.inner_size'))
    const size = positive(meta(metadata, arch, 'ssm.state_size'))
    const conv = positive(meta(metadata, arch, 'ssm.conv_kernel'))
    floats = Math.max(0, conv - 1) * (inner + 2 * positive(meta(metadata, arch, 'ssm.group_count')) * size) + size * inner
    blocks = perToken.filter((b) => b === 0).length
  }
  const bytes = blocks * floats * 4
  // A header past any real model's counts as more than any device has.
  return Number.isSafeInteger(bytes) ? bytes : Number.MAX_SAFE_INTEGER
}

// A token id the header gives, or null.
function tokenId (v, size) {
  return Number.isInteger(v) && v >= 0 && (!(size > 0) || v < size) ? v : null
}

// What a draft model must share with the model it guesses for: the kind of
// tokenizer, the vocabulary's size, and the tokens that start and end a text.
// A caller that has the file adds `hash`, of every token's text and type
// (see the model store).
function vocabOf (metadata, size) {
  const text = (v) => (typeof v === 'string' && v.length <= 64 ? v : null)
  const flag = (v) => (typeof v === 'boolean' ? v : null)
  return {
    model: text(metadata['tokenizer.ggml.model']),
    pre: text(metadata['tokenizer.ggml.pre']),
    size: Number.isSafeInteger(size) && size > 0 ? size : 0,
    bos: tokenId(metadata['tokenizer.ggml.bos_token_id'], size),
    eos: tokenId(metadata['tokenizer.ggml.eos_token_id'], size),
    eot: tokenId(metadata['tokenizer.ggml.eot_token_id'], size),
    eom: tokenId(metadata['tokenizer.ggml.eom_token_id'], size),
    addBos: flag(metadata['tokenizer.ggml.add_bos_token']),
    addEos: flag(metadata['tokenizer.ggml.add_eos_token'])
  }
}

// What the layer manager needs: bytes per transformer block, bytes that do not
// belong to a block, and the KV cache a block needs per token of context.
// For mixture-of-experts models also the bytes a token reads per block, which
// is what generation speed follows, and the bytes of each block's experts,
// which may sit in RAM or on disk while the rest is in GPU memory. `headers`
// is one parsed header per file; split models have several.
export function modelPlan (headers) {
  if (!Array.isArray(headers)) headers = [headers]
  if (headers.length === 0) throw new GGUFError('No GGUF header')
  if (!headers.every((h) => h && h.metadata && Array.isArray(h.tensors))) throw new GGUFError('Not a parsed GGUF header')
  // Only the first file of a split model carries the metadata, so put the
  // files in split order whatever order they came in.
  headers = headers.slice().sort((a, b) => splitNo(a) - splitNo(b))
  const metadata = headers[0].metadata
  const arch = metadata['general.architecture']
  // llama.cpp names architectures in a few letters ("qwen35", "kimi-k3").
  // Anything else is no model it runs, and the name goes into adverts,
  // where a header's 64 MB string would not fit.
  if (typeof arch !== 'string' || !ARCH.test(arch)) throw new GGUFError('The GGUF file does not name its architecture')

  const blockCount = meta(metadata, arch, 'block_count')
  if (!Number.isInteger(blockCount) || blockCount < 1 || blockCount > 4096) throw new GGUFError('The GGUF file has no layer count')
  // Multi-token prediction blocks come last. llama.cpp loads them only to
  // guess tokens ahead with them (speculative decoding), so they are counted
  // apart: nextnBytes, and their KV cache in nextnKvBytesPerToken.
  const nextn = meta(metadata, arch, 'nextn_predict_layers', 0)
  const skipFrom = Number.isInteger(nextn) && nextn > 0 && nextn < blockCount ? blockCount - nextn : blockCount
  const experts = expertCounts(metadata, arch, blockCount)

  const layerBytes = new Array(blockCount).fill(0)
  const expertBytes = new Array(blockCount).fill(0)
  const movableBytes = new Array(blockCount).fill(0)
  let inputBytes = 0
  let outputBytes = 0
  let otherBytes = 0
  let nextnBytes = 0
  let totalBytes = 0
  let parameters = 0
  let hasOutput = false
  let embedBytes = 0
  let unsized = 0
  const seen = new Set()

  for (const header of headers) {
    // The same shard given twice counts once.
    const no = splitNo(header)
    if (seen.has(no)) continue
    seen.add(no)
    for (const t of header.tensors) {
      parameters += t.elements
      if (t.bytes === null) { unsized++; continue }
      totalBytes += t.bytes
      const m = /^blk\.(\d+)\./.exec(t.name)
      if (m) {
        const layer = Number(m[1])
        if (layer >= blockCount) otherBytes += t.bytes
        else if (layer < skipFrom) {
          layerBytes[layer] += t.bytes
          if (EXPERT.test(t.name)) expertBytes[layer] += t.bytes
          if (MOVABLE.test(t.name)) movableBytes[layer] += t.bytes
        } else {
          nextnBytes += t.bytes
        }
      } else if (t.name.startsWith('token_embd')) {
        inputBytes += t.bytes
        if (t.name === 'token_embd.weight') embedBytes = t.bytes
      } else if (/^output(?:[._]|$)/.test(t.name)) {
        // output.weight, output_norm and the like: the last device's.
        outputBytes += t.bytes
        if (t.name === 'output.weight') hasOutput = true
      } else {
        otherBytes += t.bytes
      }
    }
  }
  // Tied embeddings: llama.cpp gives the last device its own copy of the
  // embedding matrix to use as the output layer.
  if (!hasOutput) outputBytes += embedBytes

  // A token reads the dense part of each block and `used` of `count` experts.
  const activeLayerBytes = layerBytes.map((bytes, i) => {
    if (!experts || expertBytes[i] === 0) return bytes
    return bytes - expertBytes[i] + Math.round(expertBytes[i] * experts.perLayer[i] / experts.count)
  })
  const activeBytes = activeLayerBytes.reduce((a, b) => a + b, 0) + outputBytes
  // What may go to slower memory per block. A file without an expert count
  // is no mixture of experts llama.cpp runs, whatever its tensors are named.
  const expertLayerBytes = experts ? movableBytes : new Array(blockCount).fill(0)

  const embedding = positive(meta(metadata, arch, 'embedding_length'))
  const kv = kvPlan(metadata, arch, blockCount, embedding, skipFrom)
  // Blocks that keep a state instead of a cache (Mamba, RWKV, Qwen3.5's
  // linear attention): llama.cpp steps back from a wrong guess by a copy of
  // that state, and checks a batch of tokens at close to a long prompt's
  // cost.
  const recurrent = positive(meta(metadata, arch, 'ssm.state_size')) > 0 || positive(meta(metadata, arch, 'wkv.head_size')) > 0 || Array.isArray(meta(metadata, arch, 'attention.recurrent_layers'))
  const state = recurrent ? stateBytes(metadata, arch, embedding, kv.perToken.slice(0, skipFrom)) : 0
  // Numbers only: a header can give any key any type, and these end up in
  // the model list and in adverts.
  const context = meta(metadata, arch, 'context_length')

  const fileType = metadata['general.file_type']
  const tokens = metadata['tokenizer.ggml.tokens']
  const vocabSize = Array.isArray(tokens) ? tokens.length : (tokens && Number.isInteger(tokens.length) ? tokens.length : meta(metadata, arch, 'vocab_size', 0))
  const splitCount = Number.isInteger(metadata['split.count']) && metadata['split.count'] > 0 ? metadata['split.count'] : 1
  // Counted against the files in hand, so a count of billions is not a loop
  // of billions.
  let allFiles = splitCount <= seen.size
  for (let i = 0; allFiles && i < splitCount; i++) if (!seen.has(i)) allFiles = false
  return {
    arch,
    name: typeof metadata['general.name'] === 'string' ? metadata['general.name'] : '',
    // A file type given as text ("constructor") is not a key of the table.
    quant: (Number.isInteger(fileType) && FILE_TYPES[fileType]) || null,
    parameters,
    contextLength: Number.isSafeInteger(context) && context > 0 ? context : null,
    embeddingLength: embedding,
    vocabSize,
    blockCount,
    layerBytes,
    activeLayerBytes,
    expertLayerBytes,
    inputBytes,
    outputBytes,
    otherBytes,
    totalBytes,
    activeBytes,
    experts: experts ? { count: experts.count, used: experts.used } : null,
    kvBytesPerToken: kv.perToken,
    kvWindow: kv.windows,
    // Multi-token prediction blocks, the last `nextn` of blockCount.
    nextn: skipFrom < blockCount ? blockCount - skipFrom : 0,
    nextnBytes,
    nextnKvBytesPerToken: kv.nextn,
    recurrent,
    // The state each request it runs at once keeps, in bytes.
    stateBytes: state,
    vocab: vocabOf(metadata, vocabSize),
    // Every tensor has a size, and every file of a split model was read.
    complete: unsized === 0 && allFiles,
    splitCount,
    chatTemplate: typeof metadata['tokenizer.chat_template'] === 'string'
  }
}

function splitNo (header) {
  const n = header?.metadata?.['split.no']
  return Number.isInteger(n) ? n : 0
}
