// The name a model goes by where people see it, the same in every app and on
// every device: the name a list of models gives the same file (the file's
// SHA-256 is the model's id everywhere), else the name its file's name
// gives, without the quantization. A computer names a model by its file,
// so "Qwen3.5-4B-Q6_K" there reads "Qwen3.5 4B", as a phone names its own.
// Plain JavaScript with nothing to import, so an app's pages and a phone's
// app can name models with it too.

// A quantization at the end of a file's name, as the people who publish
// GGUF files write it.
const QUANT = /(?:^|[-_.])((?:IQ|Q|TQ)\d(?:_[A-Z0-9]{1,4}){0,3}|F16|BF16|F32|MXFP4(?:_MOE)?)$/i
// A quant as a model's header gives it ("Q4_K_M").
const QUANT_TAG = /^[A-Z0-9_-]{1,16}$/i

/** "Qwen3.5-0.8B-Q4_K_M.gguf" -> { name: 'Qwen3.5 0.8B', quant: 'Q4_K_M' }. */
export function nameOfModelFile (path) {
  const base = String(path).split('/').pop().replace(/\.gguf$/i, '')
  const match = QUANT.exec(base)
  const quant = match ? match[1].toUpperCase() : ''
  const stem = match ? base.slice(0, match.index) : base
  const name = stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  // By character, so an emoji in a name another device gave is never cut in half.
  return { name: Array.from(name || base).slice(0, 96).join(''), quant: quant.slice(0, 16) }
}

/**
 * A model's name as people see it: the name `catalog` gives the same file,
 * else the name of its file as nameOfModelFile gives it. '' with no name.
 * @param {{ id?: unknown, name?: unknown, quant?: unknown }} model
 * @param {Array<{ id: string, name: string, quant?: string }>} [catalog]
 *   An app's own list of models, by id: a phone's recommended ones.
 */
export function modelName (model, catalog = []) {
  return named(model, catalog).name
}

/**
 * modelName for each model of a list, with the quant after a name two of
 * them share: two files of one model read "Qwen3.5 4B Q4_K_M" and
 * "Qwen3.5 4B Q8_0".
 * @param {Array<{ id?: unknown, name?: unknown, quant?: unknown }>} models
 * @param {Array<{ id: string, name: string, quant?: string }>} [catalog]
 */
export function modelNames (models, catalog = []) {
  const all = (Array.isArray(models) ? models : []).map((model) => named(model, catalog))
  return all.map(({ name, quant }) => name && quant && all.filter((other) => other.name === name).length > 1 ? `${name} ${quant}` : name)
}

function named (model, catalog) {
  const own = typeof model?.id === 'string' && Array.isArray(catalog) ? catalog.find((entry) => entry?.id === model.id && typeof entry.name === 'string') : null
  if (own) return { name: own.name, quant: typeof own.quant === 'string' ? own.quant : '' }
  if (typeof model?.name !== 'string' || !model.name.trim()) return { name: '', quant: '' }
  const file = nameOfModelFile(model.name.trim())
  const quant = typeof model.quant === 'string' && QUANT_TAG.test(model.quant) ? model.quant.toUpperCase() : file.quant
  return { name: file.name, quant }
}
