import test from 'node:test'
import assert from 'node:assert/strict'
import { modelName, modelNames, nameOfModelFile } from '../index.js'

// A phone's own list, as PeerSky on the phone passes it.
const PHONE = [
  { id: 'b'.repeat(64), name: 'Gemma 3 270M', quant: 'Q4_K_M' },
  { id: 'd'.repeat(64), name: 'Qwen3.5 0.8B', quant: 'Q4_K_M' }
]

// A computer names a model by its file: "qwen3.5-4b:q6_k" showed on the
// desktop above an answer the phone labels "Qwen3.5 4B".
test('a model reads the same on every device: its list name, else its file name without the quant', () => {
  assert.deepEqual(nameOfModelFile('Qwen3.5-0.8B-Q4_K_M.gguf'), { name: 'Qwen3.5 0.8B', quant: 'Q4_K_M' })
  assert.deepEqual(nameOfModelFile('models/Qwen3.5-4B-Q6_K.gguf'), { name: 'Qwen3.5 4B', quant: 'Q6_K' })
  assert.deepEqual(nameOfModelFile('gpt-oss-20b-MXFP4'), { name: 'gpt oss 20b', quant: 'MXFP4' })
  assert.equal(modelName({ id: 'f'.repeat(64), name: 'Qwen3.5-4B-Q6_K' }), 'Qwen3.5 4B')
  assert.equal(modelName({ name: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf' }), 'Llama 3.2 3B Instruct')
  assert.equal(modelName({ name: 'Qwen3-8B' }), 'Qwen3 8B')
  // The same file as one an app lists: that one's name.
  assert.equal(modelName({ id: 'b'.repeat(64), name: 'gemma-3-270m-it-Q4_K_M' }, PHONE), 'Gemma 3 270M')
  assert.equal(modelName({ id: 'b'.repeat(64), name: 'gemma-3-270m-it-Q4_K_M' }), 'gemma 3 270m it')
  // A name that is one already stays as it is: a phone sends its own.
  for (const model of PHONE) assert.equal(modelName({ name: model.name }), model.name)
  // Nothing to name.
  for (const model of [null, undefined, {}, { name: '  ' }, { name: 42 }, { id: 42 }]) assert.equal(modelName(model), '')
  assert.equal(modelName({ name: 'Qwen3.5-4B-Q6_K' }, 'not a list'), 'Qwen3.5 4B')
  // Long, by character.
  assert.equal(Array.from(modelName({ name: '🙂'.repeat(200) })).length, 96)
})

test('in a list, two files of one model are told apart by their quants', () => {
  assert.deepEqual(modelNames([
    { id: 'd'.repeat(64), name: 'Qwen3.5-0.8B-Q4_K_M' },
    { id: 'a'.repeat(64), name: 'Qwen3.5-0.8B-Q8_0' },
    { id: 'c'.repeat(64), name: 'Qwen3.5-0.8B', quant: 'f16' },
    { id: 'e'.repeat(64), name: 'Gemma-3-4B-it-Q4_K_M' },
    { id: '1'.repeat(64), name: 'Mistral' },
    { id: '2'.repeat(64), name: 'Mistral', quant: 'not a quant!' },
    { id: '3'.repeat(64), name: '' }
  ], PHONE), ['Qwen3.5 0.8B Q4_K_M', 'Qwen3.5 0.8B Q8_0', 'Qwen3.5 0.8B F16', 'Gemma 3 4B it', 'Mistral', 'Mistral', ''])
  assert.deepEqual(modelNames([]), [])
  assert.deepEqual(modelNames(null), [])
})
