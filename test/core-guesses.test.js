// Guessing tokens ahead (lib/guesses.js): the setting, the vocabulary check,
// what a guesser takes in memory, and which guesser a device picks.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { guessSetting, sameVocab, draftNeed, mtpNeed, guessGain, chooseGuess, MTP_ARCHS, NGRAM_BYTES, MIN_GAIN } from '../lib/guesses.js'
import { memoryNeed } from '../lib/layers.js'

const MiB = 1024 * 1024
const GiB = 1024 * MiB

const VOCAB = Object.freeze({ model: 'gpt2', pre: 'qwen35', size: 248320, bos: null, eos: 248046, eot: null, eom: null, addBos: false, addEos: null, hash: 'a'.repeat(64) })

test('the setting: on lets the device decide, off is off, a list is used as given', () => {
  assert.deepEqual(guessSetting(true), { on: true, auto: true, kinds: ['mtp', 'draft', 'ngram'] })
  assert.deepEqual(guessSetting(undefined), { on: true, auto: true, kinds: ['mtp', 'draft', 'ngram'] })
  assert.deepEqual(guessSetting(false), { on: false, auto: false, kinds: [] })
  assert.deepEqual(guessSetting(null), { on: false, auto: false, kinds: [] })
  // Unknown kinds and repeats are dropped; an empty list is off.
  assert.deepEqual(guessSetting(['draft', 'lookahead', 'draft', 'ngram']), { on: true, auto: false, kinds: ['draft', 'ngram'] })
  assert.deepEqual(guessSetting(['lookahead']), { on: false, auto: false, kinds: [] })
  assert.deepEqual(guessSetting('mtp'), { on: true, auto: true, kinds: ['mtp', 'draft', 'ngram'] })
})

test('a draft needs the same tokenizer, size, tokens and end tokens', () => {
  assert.equal(sameVocab(VOCAB, { ...VOCAB }), true)
  // A file that does not say whether it adds a start token leaves llama.cpp
  // its default: Qwen3.5 4B says nothing where 0.8B says false.
  assert.equal(sameVocab(VOCAB, { ...VOCAB, addBos: null }), true)
  assert.equal(sameVocab(VOCAB, { ...VOCAB, addBos: true }), false)
  assert.equal(sameVocab(VOCAB, { ...VOCAB, bos: 1 }), true)
  assert.equal(sameVocab({ ...VOCAB, bos: 2 }, { ...VOCAB, bos: 1 }), false)
  for (const change of [{ hash: 'b'.repeat(64) }, { model: 'llama' }, { pre: 'qwen2' }, { size: 151936 }, { eos: 1 }, { eot: 248045 }, { eom: 7 }]) {
    assert.equal(sameVocab(VOCAB, { ...VOCAB, ...change }), false, JSON.stringify(change))
  }
  // Without the hash of every token there is no check, so no draft.
  assert.equal(sameVocab({ ...VOCAB, hash: undefined }, { ...VOCAB, hash: undefined }), false)
  assert.equal(sameVocab(null, VOCAB), false)
  assert.equal(sameVocab(VOCAB, { ...VOCAB, size: 0 }), false)
})

test('memory: a draft as a model without a second reserve, prediction blocks with their cache and logits', () => {
  const plan = { blockCount: 2, layerBytes: [100 * MiB, 100 * MiB], kvBytesPerToken: [2048, 0], inputBytes: 50 * MiB, outputBytes: 50 * MiB, otherBytes: 0, vocabSize: 1000 }
  const need = memoryNeed(plan, { contextLength: 4096 })
  assert.equal(draftNeed(plan, { contextLength: 4096 }), need.total - need.reserve)
  assert.equal(draftNeed(null), 0)
  const mtp = { nextnBytes: 70 * MiB, nextnKvBytesPerToken: 4096, vocabSize: 248320 }
  assert.equal(mtpNeed(mtp, { contextLength: 8192 }), 70 * MiB + 4096 * 8192 + 248320 * 512 * 4)
  assert.equal(mtpNeed({ nextnBytes: 0 }), 0)
})

test('the gain: kept guesses pay for a pass, round trips make each pass worth more', () => {
  // Nothing kept: a pass checks for nothing.
  assert.ok(guessGain({ tokenMs: 25, kept: 0 }) < 1)
  // All kept on one device: four tokens a pass, less what the pass costs.
  const alone = guessGain({ tokenMs: 25, kept: 1, guessMs: 1 })
  assert.ok(alone > 2.5 && alone < 4, alone)
  // The same guesses on a split with 30 ms of round trips a token pay more.
  assert.ok(guessGain({ tokenMs: 25, commMs: 30, kept: 0.5, guessMs: 5 }) > guessGain({ tokenMs: 25, kept: 0.5, guessMs: 5 }))
  assert.equal(guessGain({ tokenMs: 0, kept: 1 }), 0)
})

const mtp = { kind: 'mtp', bytes: 300 * MiB, tokenBytes: 600 * MiB }
const draft = { kind: 'draft', id: 'd'.repeat(64), name: 'Small', bytes: 1.3 * GiB, tokenBytes: 550 * MiB }
const ngram = { kind: 'ngram', bytes: NGRAM_BYTES, tokenBytes: 0 }

test('the device decides: its prediction blocks whenever they fit, n-gram lookup first beside them', () => {
  assert.deepEqual(chooseGuess([mtp, draft, ngram], { room: 4 * GiB, tokenMs: 25, msPerByte: 1e-8, recurrent: true }), { kind: 'mtp', bytes: mtp.bytes + NGRAM_BYTES, ngram: true })
  // Without room for them, n-gram lookup alone; without room for that, none.
  assert.deepEqual(chooseGuess([mtp, ngram], { room: 100 * MiB }), { kind: 'ngram', bytes: NGRAM_BYTES, ngram: true })
  assert.equal(chooseGuess([mtp, ngram], { room: MiB }), null)
  assert.equal(chooseGuess([], { room: Infinity }), null)
  assert.equal(chooseGuess(null), null)
})

test('a split of a model with recurrent blocks guesses with its prediction blocks alone', () => {
  // n-gram lookup's long guesses, kept in part, step such a model back
  // through a saved copy of its state, which on a split waits on the stage.
  assert.deepEqual(chooseGuess([mtp, ngram], { room: 4 * GiB, recurrent: true, pipeline: true }), { kind: 'mtp', bytes: mtp.bytes, ngram: false })
  assert.equal(chooseGuess([ngram], { room: 4 * GiB, recurrent: true, pipeline: true }), null)
  // On one device, and for a model of attention blocks, it goes first.
  assert.equal(chooseGuess([mtp, ngram], { room: 4 * GiB, recurrent: true }).ngram, true)
  assert.equal(chooseGuess([mtp, ngram], { room: 4 * GiB, pipeline: true }).ngram, true)
  // A list the person set is theirs.
  assert.equal(chooseGuess([mtp, ngram], { room: 4 * GiB, recurrent: true, pipeline: true, auto: false }).ngram, true)
})

test('a draft model is weighed, and never used for a model with recurrent blocks', () => {
  // Qwen3.5 is one: llama.cpp steps it back through a saved copy of its
  // state, slower alone and much slower split.
  assert.deepEqual(chooseGuess([draft, ngram], { room: 4 * GiB, tokenMs: 25, commMs: 60, msPerByte: 25 / (2.6 * GiB), recurrent: true }), { kind: 'ngram', bytes: NGRAM_BYTES, ngram: true })
  // A model of attention blocks only: on a split, where every pass pays
  // round trips, a draft that reads a fifth of the bytes pays.
  const split = chooseGuess([draft, ngram], { room: 4 * GiB, tokenMs: 25, commMs: 60, msPerByte: 25 / (2.6 * GiB) })
  assert.equal(split.kind, 'draft')
  assert.equal(split.id, draft.id)
  assert.equal(split.bytes, draft.bytes + NGRAM_BYTES)
  // Alone, the same draft costs more than it gives.
  assert.equal(chooseGuess([draft], { room: 4 * GiB, tokenMs: 25, msPerByte: 25 / (2.6 * GiB) }), null)
  // What it kept here before counts once there is enough of it.
  const keeps = { ...draft, drafted: 1000, accepted: 990 }
  assert.equal(chooseGuess([keeps], { room: 4 * GiB, tokenMs: 25, msPerByte: 25 / (2.6 * GiB) })?.kind, 'draft')
  const misses = { ...draft, drafted: 1000, accepted: 50 }
  assert.equal(chooseGuess([misses], { room: 4 * GiB, tokenMs: 25, commMs: 60, msPerByte: 25 / (2.6 * GiB) }), null)
  assert.ok(MIN_GAIN > 1)
})

test('a list the person set is used in its order whenever it fits', () => {
  assert.equal(chooseGuess([draft, ngram], { room: 4 * GiB, tokenMs: 25, recurrent: true, auto: false }).kind, 'draft')
  assert.deepEqual(chooseGuess([draft], { room: GiB, auto: false }), null)
  assert.deepEqual(chooseGuess([ngram], { room: GiB, auto: false }), { kind: 'ngram', bytes: NGRAM_BYTES, ngram: true })
})

test('the architectures with prediction blocks the pinned llama.cpp runs', () => {
  for (const arch of ['qwen35', 'qwen35moe', 'qwen3next', 'glm4moe', 'deepseek2']) assert.ok(MTP_ARCHS.has(arch), arch)
  for (const arch of ['llama', 'qwen3', 'gemma3', 'qwen2']) assert.ok(!MTP_ARCHS.has(arch), arch)
})

test('chooseGuess: a DSpark guesser is the model\'s own, and says so', () => {
  const dspark = { kind: 'mtp', spec: 'dspark', bytes: 100, tokenBytes: 90 }
  assert.deepEqual(chooseGuess([dspark, { kind: 'ngram', bytes: 1 }], { room: 200 }), { kind: 'mtp', bytes: 101, ngram: true, spec: 'dspark' })
  assert.deepEqual(chooseGuess([dspark], { room: 50 }), null)
})
