import test from 'node:test'
import assert from 'node:assert/strict'
import { isRepo, isRevision, checkFilePath, fileName, splitInfo, quantOf, sameQuant, kindOf, baseName, aliasFor } from '../lib/node/models/names.js'

test('repo ids', () => {
  for (const ok of ['ggml-org/Qwen3.5-0.8B-GGUF', 'unsloth/Qwen3-235B-A22B-GGUF', 'a/b', 'bartowski/Qwen_Qwen3.5-0.8B-GGUF']) assert.ok(isRepo(ok), ok)
  for (const bad of ['', 'noslash', 'a/b/c', '../etc', 'a/..', 'a/.', '-a/b', 'a/b c', 'a/b?x', 'a/b#', 'a\\b', null, 42, 'x'.repeat(97) + '/b']) {
    assert.equal(isRepo(bad), false, String(bad))
  }
})

test('revisions', () => {
  for (const ok of ['main', 'v1.0', 'refs/pr/12', '807dfd9a6fadbf703207aac3bfb0b2b3040d077c']) assert.ok(isRevision(ok), ok)
  for (const bad of ['', '..', 'a/../b', 'a//b', '/main', 'main/', 'a b', 'a?b', null]) assert.equal(isRevision(bad), false, String(bad))
})

test('file paths: only relative .gguf paths inside the repo', () => {
  assert.equal(checkFilePath('Qwen3.5-0.8B-Q4_0.gguf'), 'Qwen3.5-0.8B-Q4_0.gguf')
  assert.equal(checkFilePath('Q4_K_M/Model-Q4_K_M-00001-of-00003.gguf'), 'Q4_K_M/Model-Q4_K_M-00001-of-00003.gguf')
  for (const bad of ['../model.gguf', 'a/../../model.gguf', '/etc/model.gguf', 'a\\model.gguf', 'model.bin', 'README.md', './model.gguf', 'a//model.gguf', 'C:/model.gguf', 'mod\u0000el.gguf', 'mod\u009bel.gguf', 'mod\u0085el.gguf', 'Other-\u202egnp.exe.gguf', 'a\u2066b.gguf', 'a\u200fb.gguf', 'a\u2028b.gguf', '', null]) {
    assert.throws(() => checkFilePath(bad), { code: 'ERR_BAD_PATH' }, String(bad))
  }
})

test('split files', () => {
  assert.deepEqual(splitInfo('Q4_K_M/Qwen3-235B-A22B-Q4_K_M-00002-of-00003.gguf'), { prefix: 'Q4_K_M/Qwen3-235B-A22B-Q4_K_M', index: 2, count: 3 })
  assert.equal(splitInfo('Qwen3.5-0.8B-Q4_0.gguf'), null)
  assert.equal(splitInfo('m-00004-of-00003.gguf'), null)
  assert.equal(splitInfo('m-00000-of-00003.gguf'), null)
  assert.equal(baseName('Q4_K_M/Qwen3-235B-A22B-Q4_K_M-00001-of-00003.gguf'), 'Qwen3-235B-A22B-Q4_K_M')
  assert.equal(baseName('Qwen3.5-0.8B-Q4_0.gguf'), 'Qwen3.5-0.8B-Q4_0')
})

test('quantization from file names', () => {
  const cases = {
    'Qwen3.5-0.8B-Q4_0.gguf': 'Q4_0',
    'Qwen3.5-0.8B-Q8_0.gguf': 'Q8_0',
    'Qwen3.5-0.8B-BF16.gguf': 'BF16',
    'Qwen3-1.7B-f16.gguf': 'F16',
    'Meta-Llama-3.1-8B-Instruct.Q4_K_M.gguf': 'Q4_K_M',
    'qwen2.5-0.5b-instruct-q4_k_m.gguf': 'Q4_K_M',
    'Qwen3.5-0.8B-IQ4_XS.gguf': 'IQ4_XS',
    'Qwen3.5-0.8B-IQ4_NL.gguf': 'IQ4_NL',
    'DeepSeek-R1-UD-IQ1_S-00001-of-00003.gguf': 'UD-IQ1_S',
    'Qwen3.5-0.8B-UD-Q4_K_XL.gguf': 'UD-Q4_K_XL',
    'gpt-oss-20b-mxfp4.gguf': 'MXFP4',
    'gpt-oss-120b-MXFP4-00001-of-00002.gguf': 'MXFP4',
    'Model-Q4_0_4_4.gguf': 'Q4_0_4_4',
    'Model.i1-Q4_K_S.gguf': 'Q4_K_S',
    'BitNet-TQ1_0.gguf': 'TQ1_0',
    'gemma-4-E2B-it-Q4_0.gguf': 'Q4_0',
    'Q4_K_M/Qwen3-235B-A22B-Q4_K_M-00002-of-00003.gguf': 'Q4_K_M',
    // unsloth's large models, one folder per quantization.
    'UD-Q4_K_XL/Kimi-K3-UD-Q4_K_XL-00001-of-00032.gguf': 'UD-Q4_K_XL',
    'UD-Q1_0/Kimi-K3-UD-Q1_0-00011-of-00011.gguf': 'UD-Q1_0',
    'UD-TQ1_0/Kimi-K3-UD-TQ1_0-00001-of-00012.gguf': 'UD-TQ1_0',
    'UD-IQ2_XXS/Kimi-K3-UD-IQ2_XXS-00003-of-00016.gguf': 'UD-IQ2_XXS',
    'UD-Q8_K_XL/Kimi-K3-UD-Q8_K_XL-00034-of-00034.gguf': 'UD-Q8_K_XL',
    'mmproj-F32.gguf': 'F32',
    // Only the folder says.
    'BF16/model-00001-of-00002.gguf': 'BF16',
    'IQ4_XS/sub/model.gguf': 'IQ4_XS'
  }
  for (const [name, quant] of Object.entries(cases)) assert.equal(quantOf(name)?.quant, quant, name)
  for (const name of ['model.gguf', 'Qwen3-4B.gguf', 'Phi-3-mini-Q8.gguf', 'weights/model.gguf']) assert.equal(quantOf(name), null, name)
  // The file's own name wins over its folder's.
  assert.equal(quantOf('Q8_0/Model-Q4_0.gguf').quant, 'Q4_0')
  assert.ok(sameQuant('ud-q4_k_xl', 'UD_Q4_K_XL'))
  assert.ok(!sameQuant('Q4_K_M', 'Q4_K_S'))
  assert.ok(!sameQuant(null, null))
})

test('kinds of GGUF files', () => {
  assert.equal(kindOf('mmproj-gemma-4-E2B-it-Q8_0.gguf'), 'mmproj')
  assert.equal(kindOf('Qwen2.5-VL-7B-Instruct-mmproj-f16.gguf'), 'mmproj')
  assert.equal(kindOf('mtp-gemma-4-E2B-it-Q4_0.gguf'), 'mtp')
  assert.equal(kindOf('dspark-DeepSeek-V4-Flash-0731-Q8_0.gguf'), 'dspark')
  assert.equal(kindOf('dspark/dspark-DeepSeek-V4-Flash-0731-BF16.gguf'), 'dspark')
  assert.equal(kindOf('DeepSeek-V4-Flash-0731-UD-Q4_K_XL-00001-of-00005.gguf'), 'model')
  assert.equal(kindOf('imatrix_unsloth.gguf'), 'imatrix')
  assert.equal(kindOf('gemma-4-E2B-it-Q4_0.gguf'), 'model')
  // "mtp" inside a word is not a head.
  assert.equal(kindOf('Smtpserver-Q4_0.gguf'), 'model')
})

test('aliases', () => {
  assert.equal(aliasFor('Qwen3.5-0.8B-Q4_0.gguf'), 'qwen3.5-0.8b:q4_0')
  assert.equal(aliasFor('Meta-Llama-3.1-8B-Instruct.Q4_K_M.gguf'), 'meta-llama-3.1-8b-instruct:q4_k_m')
  assert.equal(aliasFor('Q4_K_M/Qwen3-235B-A22B-UD-Q4_K_XL-00001-of-00003.gguf'), 'qwen3-235b-a22b:ud-q4_k_xl')
  assert.equal(aliasFor('/Users/x/Downloads/My Model (v2).gguf', { quant: 'Q8_0' }), 'my-model-v2:q8_0')
  assert.equal(aliasFor('model.gguf'), 'model:latest')
  // A file named after its quantization alone takes the repo's name.
  assert.equal(aliasFor('Q4_K_M.gguf', { repo: 'someone/Tiny-Llama-GGUF' }), 'tiny-llama:q4_k_m')
  assert.equal(aliasFor('ggml-model-q4_0.gguf', { repo: 'someone/Tiny-Llama-GGUF' }), 'tiny-llama:q4_0')
  assert.equal(aliasFor('UD-Q4_K_XL/Kimi-K3-UD-Q4_K_XL-00001-of-00032.gguf'), 'kimi-k3:ud-q4_k_xl')
  assert.equal(aliasFor('BF16/Plain-00001-of-00002.gguf'), 'plain:bf16')
  assert.equal(aliasFor('BF16/model-00001-of-00002.gguf', { repo: 'someone/Tiny-Llama-GGUF' }), 'tiny-llama:bf16')
})

// Its name and alias go to the other devices in the mesh, so the folders
// of an imported file, the person's user name among them, must not.
test('an imported file on Windows is named after the file alone', () => {
  const file = 'C:\\Users\\someone\\Downloads\\My-Model-Q8_0.gguf'
  assert.equal(fileName(file), 'My-Model-Q8_0.gguf')
  assert.equal(baseName(file), 'My-Model-Q8_0')
  assert.equal(quantOf(file).quant, 'Q8_0')
  assert.equal(aliasFor(file), 'my-model:q8_0')
  const shard = 'D:\\models\\Big-Q4_K_M-00001-of-00002.gguf'
  assert.deepEqual(splitInfo(shard), { prefix: 'D:\\models\\Big-Q4_K_M', index: 1, count: 2 })
  assert.equal(baseName(shard), 'Big-Q4_K_M')
  assert.equal(aliasFor(shard), 'big:q4_k_m')
})
