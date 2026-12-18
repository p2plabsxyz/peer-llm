// Guessing tokens ahead in the engine, against the fake llama.cpp: the
// flags each guesser gets, which guessers a model has on this device, and
// what a start does when llama-server will not guess.

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { LlamaEngine, serverArgs, guessArgs } from '../lib/node/llama/engine.js'
import { NGRAM_BYTES } from '../lib/guesses.js'
import { tempDir, fakeLlama, scenario, modelId, fakeStore, readRecords, collect } from './helpers/engine-fixture.js'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const fakeSkip = process.platform !== 'win32' ? false : 'the fake llama.cpp programs are shell scripts'

const chat = (content) => ({ kind: 'chat', body: { messages: [{ role: 'user', content }] } })

const VOCAB = Object.freeze({ model: 'gpt2', pre: 'qwen35', size: 1000, bos: null, eos: 999, eot: null, eom: null, addBos: false, addEos: null, hash: 'a'.repeat(64) })

// A layer plan as the model store gives it, with what guessing reads.
function plan ({ arch = 'llama', blocks = 24, bytes = 2 * GiB, nextn = 0, vocab = VOCAB, recurrent = false } = {}) {
  const layer = Math.floor((bytes - 20 * MiB) / blocks)
  return {
    arch,
    blockCount: blocks + nextn,
    layerBytes: [...new Array(blocks).fill(layer), ...new Array(nextn).fill(0)],
    kvBytesPerToken: [...new Array(blocks).fill(1024), ...new Array(nextn).fill(0)],
    inputBytes: 10 * MiB,
    outputBytes: 10 * MiB,
    otherBytes: 0,
    totalBytes: bytes,
    activeBytes: bytes - 10 * MiB,
    vocabSize: 1000,
    nextn,
    nextnBytes: nextn ? 60 * MiB : 0,
    nextnKvBytesPerToken: nextn ? 1024 : 0,
    recurrent,
    vocab,
    complete: true
  }
}

async function setup (t, { models, ...opts } = {}) {
  const { dir, cleanup } = await tempDir('engine-guesses')
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const cacheDir = path.join(dir, 'cache')
  const list = []
  for (const m of models) list.push({ ...m, path: await scenario(dir, m.id.slice(0, 8), m.behaviour || {}) })
  const engine = new LlamaEngine({ binDir, cacheDir, store: fakeStore(list), contextLength: 4096, parallel: 2, freeMemory: () => 24 * GiB, pressure: () => 'normal', idleSleepSeconds: 0, ...opts })
  const lines = []
  engine.log = (line) => lines.push(line)
  t.after(async () => {
    await engine.close()
    await cleanup()
  })
  return { engine, dir, cacheDir, lines, list }
}

const target = modelId('a')
const small = modelId('b')
const smaller = modelId('c')

async function argvs (cacheDir) {
  return (await readRecords(cacheDir, 'fake-server.jsonl')).map((r) => r.argv)
}

function flag (argv, name) {
  const i = argv.indexOf(name)
  return i === -1 ? null : argv[i + 1]
}

test('guessArgs: each guesser, n-gram lookup first, every number bounded', () => {
  assert.deepEqual(guessArgs({ kind: 'mtp', ngram: true }), ['--spec-type', 'ngram-simple,draft-mtp', '--spec-draft-n-max', '3', '--spec-draft-n-min', '0'])
  assert.deepEqual(guessArgs({ kind: 'mtp', ngram: false, tokens: 99 }), ['--spec-type', 'draft-mtp', '--spec-draft-n-max', '16', '--spec-draft-n-min', '0'])
  assert.deepEqual(guessArgs({ kind: 'mtp', tokens: 0 }).slice(2, 4), ['--spec-draft-n-max', '1'])
  assert.deepEqual(guessArgs({ kind: 'ngram' }), ['--spec-type', 'ngram-simple'])
  // A DSpark guesser drafts its whole block, alone, from its own file, kept
  // on a pipeline head's GPU.
  assert.deepEqual(guessArgs({ kind: 'mtp', spec: 'dspark', ngram: true, draft: '/m/dspark.gguf' }), ['--spec-type', 'draft-dspark', '--spec-draft-n-max', '3', '--spec-draft-n-min', '0', '-md', '/m/dspark.gguf'])
  assert.deepEqual(guessArgs({ kind: 'mtp', spec: 'dspark', draft: '/m/dspark.gguf' }, { pipeline: true, gpu: 'CUDA0' }).slice(-6), ['-md', '/m/dspark.gguf', '-devd', 'CUDA0', '-ngld', 'all'])
  assert.throws(() => guessArgs({ kind: 'mtp', spec: 'dspark' }), { code: 'ERR_BAD_LAYOUT' })
  // A draft alone uses llama.cpp's devices; a pipeline head keeps it on its
  // GPU, or on its CPU without one, never on a stage.
  assert.deepEqual(guessArgs({ kind: 'draft', draft: '/m/d.gguf' }), ['--spec-type', 'draft-simple', '--spec-draft-n-max', '3', '--spec-draft-n-min', '0', '-md', '/m/d.gguf'])
  assert.deepEqual(guessArgs({ kind: 'draft', draft: '/m/d.gguf' }, { pipeline: true, gpu: 'MTL0' }).slice(-6), ['-md', '/m/d.gguf', '-devd', 'MTL0', '-ngld', 'all'])
  assert.deepEqual(guessArgs({ kind: 'draft', draft: '/m/d.gguf' }, { pipeline: true }).slice(-4), ['-md', '/m/d.gguf', '-devd', 'none'])
  assert.throws(() => guessArgs({ kind: 'draft' }), { code: 'ERR_BAD_LAYOUT' })
  for (const none of [null, undefined, {}, { kind: 'lookahead' }, 'mtp']) assert.deepEqual(guessArgs(none), [])
  // In a whole command line, after the model's own options.
  const args = serverArgs({ model: '/m.gguf', port: 1, keyFile: '/k', alias: 'm', guess: { kind: 'mtp', ngram: true } })
  assert.equal(flag(args, '--spec-type'), 'ngram-simple,draft-mtp')
  assert.ok(!serverArgs({ model: '/m.gguf', port: 1, keyFile: '/k', alias: 'm' }).includes('--spec-type'))
})

test('guesses: prediction blocks for an architecture llama.cpp runs them for, a draft with the same vocabulary, n-gram lookup', async (t) => {
  const { engine } = await setup(t, {
    models: [
      { id: target, plan: plan({ arch: 'qwen35', nextn: 1, recurrent: true }) },
      { id: small, name: 'Small', plan: plan({ arch: 'qwen35', blocks: 8, bytes: 500 * MiB, recurrent: true }) },
      { id: smaller, name: 'Smaller', plan: plan({ arch: 'qwen35', blocks: 4, bytes: 300 * MiB, recurrent: true }) }
    ]
  })
  const kinds = engine.guesses(target)
  assert.deepEqual(kinds.map((c) => c.kind), ['mtp', 'draft', 'ngram'])
  assert.equal(kinds[0].bytes, 60 * MiB + 1024 * 4096 + 1000 * 512 * 4)
  // The draft that reads the fewest bytes a token.
  assert.equal(kinds[1].id, smaller)
  assert.equal(kinds[1].name, 'Smaller')
  assert.equal(kinds[2].bytes, NGRAM_BYTES)
  // No model is its own draft, and the small one has no prediction blocks.
  assert.deepEqual(engine.guesses(smaller).map((c) => c.kind), ['ngram'])
  // Off, nothing; a list, only those.
  engine.configure({ speculative: false })
  assert.deepEqual(engine.guesses(target), [])
  engine.configure({ speculative: ['ngram', 'mtp'] })
  assert.deepEqual(engine.guesses(target).map((c) => c.kind), ['ngram', 'mtp'])
  assert.deepEqual(engine.configure(), { on: true, auto: false, kinds: ['ngram', 'mtp'] })
  assert.deepEqual(engine.guesses('nope'), [])
})

test('guesses: a draft must share the vocabulary and read a third of the bytes or less', async (t) => {
  const other = { ...VOCAB, hash: 'b'.repeat(64) }
  const { engine } = await setup(t, {
    models: [
      { id: target, plan: plan({ bytes: 3 * GiB }) },
      { id: small, plan: plan({ blocks: 8, bytes: 500 * MiB, vocab: other }) },
      { id: smaller, plan: plan({ blocks: 12, bytes: 1.2 * GiB }) }
    ]
  })
  // Another vocabulary, and one too large to guess for it cheaply.
  assert.deepEqual(engine.guesses(target).map((c) => c.kind), ['ngram'])
  // Prediction blocks of an architecture llama.cpp does not run them for.
  const { engine: llama } = await setup(t, { models: [{ id: target, plan: plan({ arch: 'llama', nextn: 1 }) }] })
  assert.deepEqual(llama.guesses(target).map((c) => c.kind), ['ngram'])
})

test('a run alone guesses with the model\'s prediction blocks, and its end says how the guesses went', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, { models: [{ id: target, plan: plan({ arch: 'qwen35', nextn: 1, recurrent: true }) }] })
  const { deltas, final } = await collect(engine.run(target, chat('hello')))
  assert.equal(deltas.map((d) => d.content).join(''), 'Hello!')
  const [argv] = await argvs(cacheDir)
  assert.equal(flag(argv, '--spec-type'), 'ngram-simple,draft-mtp')
  assert.equal(flag(argv, '--spec-draft-n-max'), '3')
  assert.equal(argv.indexOf('-md'), -1)
  // llama-server's counts, as guesses made and kept.
  assert.deepEqual(final.guesses, { kind: 'mtp', drafted: 6, accepted: 4 })
  assert.equal(engine.running()[0].guess, 'mtp')
  assert.deepEqual(engine.guesses(target)[0], { ...engine.guesses(target)[0], drafted: 6, accepted: 4 })
})

test('a plan that says how to guess is followed, and one that says not to guess is too', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, {
    models: [
      { id: target, plan: plan({ bytes: 3 * GiB }) },
      { id: small, name: 'Small', plan: plan({ blocks: 8, bytes: 500 * MiB }) }
    ]
  })
  const draft = engine.store.path(small)
  await collect(engine.run(target, chat('hello'), { guess: { kind: 'draft', id: small, ngram: true } }))
  let [argv] = await argvs(cacheDir)
  assert.equal(flag(argv, '--spec-type'), 'ngram-simple,draft-simple')
  assert.equal(flag(argv, '-md'), draft)
  // Alone on this device the draft goes where llama.cpp puts the model.
  assert.equal(argv.indexOf('-devd'), -1)
  assert.equal(engine.running()[0].guess, 'draft')
  await engine.release(target, 'local')
  // Not at all, and a draft this device does not have, which goes without.
  await collect(engine.run(target, chat('hello'), { guess: null }))
  argv = (await argvs(cacheDir)).at(-1)
  assert.equal(argv.indexOf('--spec-type'), -1)
  await engine.release(target, 'local')
  await collect(engine.run(target, chat('hello'), { guess: { kind: 'draft', id: modelId('9'), ngram: false } }))
  argv = (await argvs(cacheDir)).at(-1)
  assert.equal(argv.indexOf('--spec-type'), -1)
})

test('a pipeline head keeps its draft on its GPU, and one without a GPU leaves out the prediction blocks', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, {
    models: [
      { id: target, plan: plan({ arch: 'qwen35', nextn: 1, blocks: 23 }) },
      { id: small, name: 'Small', plan: plan({ blocks: 8, bytes: 500 * MiB }) }
    ],
    speculative: ['draft']
  })
  const s1 = await setup(t, { models: [] })
  const stage = await s1.engine.startStage()
  const rpc = [`127.0.0.1:${stage.port}`]
  await collect(engine.run(target, chat('hello'), { layout: { key: 'p-1', rpc, split: [12, 12], head: 1 } }))
  let argv = (await argvs(cacheDir)).at(-1)
  assert.equal(flag(argv, '--spec-type'), 'draft-simple')
  assert.equal(flag(argv, '-devd'), 'MTL0')
  assert.equal(flag(argv, '-ngld'), 'all')
  await engine.release(target, 'p-1')
  // A head first runs the first blocks: the prediction blocks are on the
  // last stage, so it does not guess with them.
  engine.configure({ speculative: ['mtp', 'ngram'] })
  await collect(engine.run(target, chat('hello'), { layout: { key: 'p-2', rpc, split: [12, 12], head: 0 } }))
  argv = (await argvs(cacheDir)).at(-1)
  assert.equal(flag(argv, '--spec-type'), 'ngram-simple')
  await engine.release(target, 'p-2')
})

test('a start that fails with a guesser starts again without it, and that guesser is not tried again', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, lines } = await setup(t, {
    models: [{ id: target, plan: plan({ arch: 'qwen35', nextn: 1, recurrent: true }), behaviour: { refuseGuess: true } }]
  })
  const { final } = await collect(engine.run(target, chat('hello')))
  const [first, second] = await argvs(cacheDir)
  assert.ok(first.includes('--spec-type'))
  assert.ok(!second.includes('--spec-type'))
  assert.equal(final.guesses, undefined)
  assert.equal(engine.running()[0].guess, null)
  assert.ok(lines.some((l) => /did not start with n-gram lookup and its own prediction blocks/.test(l)), lines.join('\n'))
  // The prediction blocks are left out from now on; n-gram lookup, which
  // reads no model, is not taken for what failed.
  assert.deepEqual(engine.guesses(target).map((c) => c.kind), ['ngram'])
})

test('a llama-server whose /slots says it does not guess is taken as not guessing', { skip: fakeSkip }, async (t) => {
  const { engine, lines } = await setup(t, {
    models: [{ id: target, plan: plan({ arch: 'qwen35', nextn: 1, recurrent: true }), behaviour: { quietGuess: true } }]
  })
  const { final } = await collect(engine.run(target, chat('hello')))
  assert.equal(final.guesses, undefined)
  assert.equal(engine.running()[0].guess, null)
  assert.ok(lines.some((l) => /started without n-gram lookup and its own prediction blocks/.test(l)))
  assert.deepEqual(engine.guesses(target), [])
})

test('a llama-server whose /slots says nothing of guessing keeps the guess it was started with', { skip: fakeSkip }, async (t) => {
  const { engine } = await setup(t, {
    models: [{ id: target, plan: plan({ arch: 'qwen35', nextn: 1, recurrent: true }), behaviour: { oldSlots: true } }]
  })
  const { final } = await collect(engine.run(target, chat('hello')))
  assert.deepEqual(final.guesses, { kind: 'mtp', drafted: 6, accepted: 4 })
  assert.deepEqual(engine.guesses(target).map((c) => c.kind), ['mtp', 'ngram'])
})

test('turned off, a loaded model starts again without guesses once its answer is done', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, { models: [{ id: target, plan: plan({ arch: 'qwen35', nextn: 1, recurrent: true }) }] })
  await collect(engine.run(target, chat('hello')))
  const before = engine.running()[0].pid
  engine.configure({ speculative: false })
  const { final } = await collect(engine.run(target, chat('hello')))
  assert.equal(final.guesses, undefined)
  const [, second] = await argvs(cacheDir)
  assert.ok(!second.includes('--spec-type'))
  assert.notEqual(engine.running()[0].pid, before)
  // Unchanged, it runs on.
  const pid = engine.running()[0].pid
  engine.configure({ speculative: false })
  await collect(engine.run(target, chat('hello')))
  assert.equal(engine.running()[0].pid, pid)
})

test('a model that may load beside others counts what it may guess with', async (t) => {
  const { engine } = await setup(t, {
    models: [
      { id: target, plan: plan({ bytes: 3 * GiB }) },
      { id: small, plan: plan({ blocks: 8, bytes: 500 * MiB }) }
    ]
  })
  const draft = engine.guesses(target).find((c) => c.kind === 'draft')
  assert.ok(draft.bytes > 500 * MiB)
  assert.equal(engine._guessBytes(target, undefined), draft.bytes + NGRAM_BYTES)
  assert.equal(engine._guessBytes(target, null), 0)
  assert.equal(engine._guessBytes(target, { kind: 'ngram', ngram: true }), NGRAM_BYTES)
  assert.equal(engine._guessBytes(target, { kind: 'draft', id: small, ngram: false }), draft.bytes)
})
