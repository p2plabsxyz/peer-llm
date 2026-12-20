// Names of models and their files: which files on Hugging Face form one
// model, which quantization a file holds, and the short "family:tag" alias a
// model gets in the store, the way Ollama names models.

export class ModelError extends Error {
  constructor (message, code = 'ERR_MODEL', extra = {}) {
    super(message)
    this.name = code === 'ERR_ABORTED' || code === 'ERR_CANCELLED' ? 'AbortError' : 'ModelError'
    this.code = code
    Object.assign(this, extra)
  }
}

const REPO = /^[A-Za-z0-9][\w.-]{0,95}\/[\w.-]{1,96}$/
const SEGMENT = /^[\w.-]{1,128}$/

export function isRepo (repo) {
  // Hugging Face itself refuses ".." in names; refusing it here keeps a repo
  // id from walking up a URL path.
  return typeof repo === 'string' && REPO.test(repo) && !repo.includes('..') && !repo.endsWith('/.')
}

// Branches, tags, commits and refs/pr/N.
export function isRevision (revision) {
  if (typeof revision !== 'string' || revision.length > 256) return false
  const parts = revision.split('/')
  return parts.every((p) => SEGMENT.test(p) && p !== '.' && p !== '..')
}

// A file path inside a repo, as the tree listing gives it. Only GGUF files,
// only relative paths without dot segments, so the local copy always lands
// inside the model's own folder. No control character (C0 or C1, which some
// terminals read as escapes) and no bidi control, which can make a name
// read as another.
export function checkFilePath (file) {
  const bad = () => new ModelError(`Not a usable GGUF file path: ${JSON.stringify(String(file).slice(0, 200))}`, 'ERR_BAD_PATH')
  if (typeof file !== 'string' || file.length === 0 || file.length > 1024) throw bad()
  // eslint-disable-next-line no-control-regex
  if (file.includes('\\') || file.startsWith('/') || /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069<>:"|?*]/.test(file)) throw bad()
  const parts = file.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw bad()
  if (!/\.gguf$/i.test(file)) throw bad()
  return file
}

// Repo paths never hold a backslash (checkFilePath refuses one), but an
// imported file's path on Windows does, and only its last part may become
// a name that other devices see.
export function fileName (file) {
  return file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1)
}

const SPLIT = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i

// "Model-Q4_K_M-00002-of-00003.gguf" is the second of three shards.
export function splitInfo (file) {
  const m = SPLIT.exec(file)
  if (!m) return null
  const index = Number(m[2])
  const count = Number(m[3])
  if (index < 1 || count < 1 || index > count) return null
  return { prefix: m[1], index, count }
}

// The file name without folder, shard suffix and extension.
export function baseName (file) {
  const split = splitInfo(file)
  const stem = split ? split.prefix : file.replace(/\.gguf$/i, '')
  return fileName(stem)
}

// Quantization names as llama.cpp and the people who publish GGUF files
// write them: Q4_K_M, Q8_0, IQ4_XS, BF16, MXFP4, UD-Q4_K_XL and so on.
const QUANT = /(?:^|[-_.])((?:UD-)?(?:I?Q[1-8](?:_[0-9A-Z]{1,3})+|TQ[12]_0|B?F16|F32|FP(?:16|32)|MXFP4(?:_MOE)?))(?=$|[-_.])/gi

function lastQuant (name) {
  let last = null
  for (const m of name.matchAll(QUANT)) last = m
  if (!last) return null
  // The match may start with its separator.
  const start = last.index + last[0].length - last[1].length
  return { quant: last[1].toUpperCase(), start }
}

// The last quantization name in a file name, upper case, and where it starts
// in baseName(file). A file whose name does not say takes it from its folder
// ("BF16/model-00001-of-00002.gguf"); start is then the name's length.
export function quantOf (file) {
  const name = baseName(file)
  const found = lastQuant(name)
  if (found) return found
  const folders = file.split('/').slice(0, -1)
  for (let i = folders.length - 1; i >= 0; i--) {
    const q = lastQuant(folders[i])
    if (q) return { quant: q.quant, start: name.length }
  }
  return null
}

// Labels compare without case, and "-" and "_" are the same.
export function sameQuant (a, b) {
  const norm = (s) => String(s || '').toUpperCase().replace(/-/g, '_')
  return !!a && !!b && norm(a) === norm(b)
}

// Vision projectors and multi-token prediction heads ship next to models
// but are not models themselves; imatrix files are calibration data.
export function kindOf (file) {
  const name = fileName(file)
  if (/(?:^|[-_.])mmproj(?:[-_.]|$)/i.test(name)) return 'mmproj'
  if (/(?:^|[-_.])mtp(?:[-_.]|$)/i.test(name)) return 'mtp'
  if (/^dspark[-_.]/i.test(name)) return 'dspark'
  if (/imatrix/i.test(name)) return 'imatrix'
  return 'model'
}

function clean (s, max) {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, max)
}

const GENERIC = new Set(['', 'model', 'ggml-model', 'gguf'])

// "Qwen3.5-0.8B-Q4_0.gguf" -> "qwen3.5-0.8b:q4_0". A file named only after
// its quantization takes its family from the repo name instead.
export function aliasFor (file, { repo = null, quant = null } = {}) {
  const name = baseName(file)
  const found = quantOf(file)
  let family = found ? name.slice(0, found.start) : name
  const tag = found ? found.quant : (quant || 'latest')
  family = clean(family, 64)
  if (GENERIC.has(family) && repo) family = clean(repo.slice(repo.indexOf('/') + 1).replace(/[-_.]gguf$/i, ''), 64)
  return `${family || 'model'}:${clean(tag, 32) || 'latest'}`
}
