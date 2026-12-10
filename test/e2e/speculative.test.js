// Guessing tokens ahead against the real llama.cpp: answers word for word the
// same with guesses as without, alone and split, the memory a guesser takes
// counted, and an answer that moves going on with guesses or without.
//
// Skipped unless PEER_LLM_LLAMA_DIR (an unpacked b12063 release) and
// PEER_LLM_TEST_MTP_MODEL (a model with multi-token prediction blocks that
// llama.cpp runs; the notes use Qwen3.5 4B Q4_0 from unsloth's MTP repo) are
// set. PEER_LLM_TEST_DRAFT_MODEL is a smaller model with the same vocabulary
// for the draft tests (Qwen3.5 0.8B Q4_0), PEER_LLM_TEST_MODEL when it is
// not set. Every process the engines start listens on 127.0.0.1 and is
// stopped when the file ends.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { LlamaEngine } from '../../lib/node/llama/engine.js'
import { ModelStore } from '../../lib/node/models/store.js'
import { Mesh } from '../../lib/mesh.js'
import { MemoryStorage } from '../../lib/storage.js'
import { tempDir, collect, alive } from '../helpers/engine-fixture.js'
import { testnet, link } from '../helpers/net.js'

const binDir = process.env.PEER_LLM_LLAMA_DIR
const mtpFile = process.env.PEER_LLM_TEST_MTP_MODEL
const draftFile = process.env.PEER_LLM_TEST_DRAFT_MODEL || process.env.PEER_LLM_TEST_MODEL
const skip = !(binDir && mtpFile) && 'set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MTP_MODEL to run against llama.cpp'
const noDraft = skip || (!draftFile && 'set PEER_LLM_TEST_DRAFT_MODEL to a smaller model with the same vocabulary')

const MiB = 1024 * 1024
const CONTEXT = 4096
// Prose, an explanation, code, a list and a rewrite: guesses that are kept
// often and seldom.
const PROMPTS = [
  'Write a short paragraph about the sea.',
  'Explain in a few sentences why the sky is blue.',
  'Write a JavaScript function that returns the n-th Fibonacci number, with a short comment.',
  'List the first twenty prime numbers, separated by commas.',
  'Here is a function:\n\nfunction add (a, b) {\n  const sum = a + b\n  console.log("adding", a, b)\n  return sum\n}\n\nRewrite it with the name plus instead of add, and change nothing else.'
]

function chat (content, tokens = 96) {
  return { kind: 'chat', body: { messages: [{ role: 'user', content }], max_tokens: tokens, temperature: 0, chat_template_kwargs: { enable_thinking: false } } }
}

const text = (deltas) => deltas.map((d) => d.content || '').join('')

const closers = []
after(async () => {
  for (const close of closers.reverse()) await close().catch(() => {})
})

let shared = null
function world () {
  if (!shared) shared = setup()
  return shared
}

async function setup () {
  const { dir, cleanup } = await tempDir('e2e-guesses')
  closers.push(cleanup)
  const store = new ModelStore({ dir: path.join(dir, 'models') })
  closers.push(() => store.close())
  const target = await store.importFile(mtpFile)
  const draft = draftFile ? await store.importFile(draftFile) : null
  const engine = (name, opts = {}) => {
    const e = new LlamaEngine({ binDir, cacheDir: path.join(dir, name), store, contextLength: CONTEXT, parallel: 1, idleSleepSeconds: 0, ...opts })
    closers.push(() => e.close())
    return e
  }
  const stage = engine('stage', { store: null })
  await stage.ready()
  return { dir, store, target: target.id, draft: draft?.id ?? null, engine, stage, lent: null }
}

// The stage's RPC server, started once.
async function lend (w) {
  if (!w.lent) w.lent = await w.stage.startStage({ budget: 8 * 1024 * MiB })
  return [`127.0.0.1:${w.lent.port}`]
}

// Every prompt answered by `engine`, with `options` (a layout, say). The
// guesses of all of them added up, and what llama-server printed as it
// started, before the answers' own lines push it out of the engine's log.
async function answers (engine, model, options = {}) {
  const out = []
  const guessed = { drafted: 0, accepted: 0, kinds: new Set() }
  let started = null
  for (const prompt of PROMPTS) {
    const { deltas, final } = await collect(engine.run(model, chat(prompt), options))
    started ||= engine.logs(model, options.layout?.key || 'local')
    out.push(text(deltas))
    if (final.guesses) {
      guessed.drafted += final.guesses.drafted
      guessed.accepted += final.guesses.accepted
      guessed.kinds.add(final.guesses.kind)
    }
  }
  return { texts: out, guessed, started }
}

function same (a, b) {
  for (let i = 0; i < a.length; i++) assert.equal(b[i], a[i], `prompt ${i + 1} differs: ${JSON.stringify(a[i].slice(0, 80))} and ${JSON.stringify(b[i].slice(0, 80))}`)
}

// The guessers llama-server says it set up as it started, in its order.
function guessers (lines) {
  return lines.map((line) => /adding speculative implementation '([\w-]+)'/.exec(line)?.[1]).filter(Boolean)
}

// MiB llama.cpp says it put in buffers, in the lines after the one that
// matches `from` and before the one that matches `to`.
function buffers (lines, from, to = null) {
  let on = !from
  let mib = 0
  for (const line of lines) {
    if (!on && from.test(line)) on = true
    else if (on && to && to.test(line)) break
    if (!on) continue
    const m = /(?:model buffer size|KV buffer size|compute buffer size) =\s+([\d.]+) MiB/.exec(line)
    if (m) mib += Number(m[1])
  }
  return mib
}

test('llama.cpp: the model\'s own prediction blocks give the same answers, alone and split', { skip }, async (t) => {
  const w = await world()
  const off = w.engine('off', { speculative: false, verbosity: 4 })
  const on = w.engine('on', { verbosity: 4 })
  await Promise.all([off.ready(), on.ready()])
  // Alone on this device.
  const plain = await answers(off, w.target)
  await off.release(w.target, 'local')
  const guessed = await answers(on, w.target)
  same(plain.texts, guessed.texts)
  assert.deepEqual([...guessed.guessed.kinds], ['mtp'])
  assert.ok(guessed.guessed.drafted > 0 && guessed.guessed.accepted > 0)
  // On one device n-gram lookup goes first beside them.
  assert.deepEqual(guessers(guessed.started), ['ngram-simple', 'draft-mtp'])
  // What the engine counts for the prediction blocks holds what llama.cpp
  // put in memory for them: their weights, which loaded only now, and
  // their context.
  const counted = on.guesses(w.target).find((c) => c.kind === 'mtp').bytes
  const weights = buffers(guessed.started, /load_tensors/, /llama_context/) - buffers(plain.started, /load_tensors/, /llama_context/)
  const context = buffers(guessed.started, /creating MTP draft context/, /adding speculative implementation 'draft-mtp'/)
  assert.ok(weights > 0 && context > 0, `${weights} and ${context} MiB`)
  assert.ok(counted / MiB >= weights + context, `counted ${(counted / MiB).toFixed(0)} MiB for ${(weights + context).toFixed(0)} MiB`)
  t.diagnostic(`alone: ${guessed.guessed.accepted} of ${guessed.guessed.drafted} guesses kept; the blocks took ${weights.toFixed(0)} MiB and their context ${context.toFixed(0)} MiB, counted ${(counted / MiB).toFixed(0)} MiB`)
  await on.release(w.target, 'local')

  // Split with the stage, this device's GPU last: the prediction blocks are
  // the model's last, on this device.
  const rpc = await lend(w)
  const blocks = w.store.plan(w.target).blockCount
  const layout = (key) => ({ key, rpc, split: [Math.floor(blocks / 2), blocks - Math.floor(blocks / 2)], head: 1 })
  const plainSplit = await answers(off, w.target, { layout: layout('off-split') })
  await off.release(w.target, 'off-split')
  const guessedSplit = await answers(on, w.target, { layout: layout('on-split') })
  await on.release(w.target, 'on-split')
  same(plainSplit.texts, guessedSplit.texts)
  assert.deepEqual([...guessedSplit.guessed.kinds], ['mtp'])
  assert.ok(guessedSplit.guessed.drafted > 0)
  // Split, a model with recurrent blocks guesses with them alone.
  assert.deepEqual(guessers(guessedSplit.started), ['draft-mtp'])
  t.diagnostic(`split: ${guessedSplit.guessed.accepted} of ${guessedSplit.guessed.drafted} guesses kept, ${PROMPTS.length} answers the same word for word`)
})

test('llama.cpp: a draft model with the same vocabulary gives the same answers, stays on this device and is counted', { skip: noDraft }, async (t) => {
  const w = await world()
  assert.ok(w.draft, 'the draft is in the store')
  // Only a draft: the setting may name the guessers.
  const off = w.engine('draft-off', { speculative: false, verbosity: 4 })
  const on = w.engine('draft-on', { speculative: ['draft'], verbosity: 4 })
  await Promise.all([off.ready(), on.ready()])
  const candidate = on.guesses(w.target).find((c) => c.kind === 'draft')
  assert.equal(candidate.id, w.draft)
  const plain = await answers(off, w.target)
  await off.release(w.target, 'local')
  const guessed = await answers(on, w.target)
  same(plain.texts, guessed.texts)
  assert.deepEqual([...guessed.guessed.kinds], ['draft'])
  assert.ok(guessed.guessed.drafted > 0)
  const measured = buffers(guessed.started, /loading draft model/, /adding speculative implementation 'draft-simple'/)
  assert.ok(measured > 0)
  assert.ok(candidate.bytes / MiB >= measured, `counted ${(candidate.bytes / MiB).toFixed(0)} MiB for ${measured.toFixed(0)} MiB`)
  t.diagnostic(`alone: ${guessed.guessed.accepted} of ${guessed.guessed.drafted} guesses kept; the draft took ${measured.toFixed(0)} MiB, counted ${(candidate.bytes / MiB).toFixed(0)} MiB`)
  await on.release(w.target, 'local')

  // Split: the draft's buffers are all on this device, none on the stage.
  const rpc = await lend(w)
  const blocks = w.store.plan(w.target).blockCount
  const layout = (key) => ({ key, rpc, split: [Math.floor(blocks / 2), blocks - Math.floor(blocks / 2)], head: 1 })
  const plainSplit = await answers(off, w.target, { layout: layout('draft-off-split') })
  await off.release(w.target, 'draft-off-split')
  const guessedSplit = await answers(on, w.target, { layout: layout('draft-on-split') })
  same(plainSplit.texts, guessedSplit.texts)
  const draftLines = guessedSplit.started
  const from = draftLines.findIndex((l) => /loading draft model/.test(l))
  assert.ok(from > 0)
  assert.ok(!draftLines.slice(from).some((l) => /RPC\d+\[.*\] (?:model|KV|compute) buffer size/.test(l)), 'no draft buffer on a stage')
  assert.ok(draftLines.slice(from).some((l) => /MTL0(?:_Mapped)? model buffer size/.test(l)) || draftLines.slice(from).some((l) => /CPU(?:_Mapped)? model buffer size/.test(l)))
  await on.release(w.target, 'draft-on-split')
})

test('llama.cpp: n-gram lookup alone gives the same answers, and guesses a rewrite', { skip }, async (t) => {
  const w = await world()
  const off = w.engine('ngram-off', { speculative: false })
  const on = w.engine('ngram-on', { speculative: ['ngram'] })
  await Promise.all([off.ready(), on.ready()])
  const plain = await answers(off, w.target)
  await off.release(w.target, 'local')
  const guessed = await answers(on, w.target)
  same(plain.texts, guessed.texts)
  assert.ok(guessed.guessed.drafted > 0, 'the rewrite repeats the function')
  t.diagnostic(`${guessed.guessed.accepted} of ${guessed.guessed.drafted} guesses kept`)
  await on.release(w.target, 'local')
})

// The count of the recovery tests, on devices that guess or do not.
const ASK = { role: 'user', content: 'Count from 1 to 60. Write the numbers separated by commas, on one line, and nothing else.' }
const COUNT_BODY = { messages: [ASK], max_tokens: 400, temperature: 0, chat_template_kwargs: { enable_thinking: false } }
const SIXTY = Array.from({ length: 60 }, (_, i) => i + 1)

test('llama.cpp: an answer goes on on another device with guesses there or without', { skip }, async (t) => {
  const w = await world()
  const net = await testnet(23830)
  t.after(() => net.destroy())
  const devices = []
  for (const name of ['Studio', 'Laptop', 'Desk']) {
    const engine = w.engine('mesh-' + name, { parallel: 2 })
    await engine.ready()
    const mesh = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name, engine })
    t.after(() => mesh.close())
    await mesh.ready()
    devices.push(mesh)
  }
  const phone = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name: 'Phone' })
  t.after(() => phone.close())
  await phone.ready()
  await link([...devices, phone])

  // `first` runs the answer and is killed once it has said 20; the other
  // that is left carries it on.
  const once = async (guessFirst) => {
    const first = devices.find((d) => d.id === phone.plan({ model: w.target }).executor)
    const others = devices.filter((d) => d !== first && !d.closed)
    first.engine.configure({ speculative: guessFirst })
    for (const d of others) d.engine.configure({ speculative: !guessFirst })
    // Every device has the model loaded, with its setting.
    for (const d of [first, ...others]) await collect(d.engine.run(w.target, chat('Say OK.', 4)))
    const run = phone.chat({ model: w.target, body: COUNT_BODY })
    let said = ''
    let killed = null
    const events = []
    for (;;) {
      const { value, done } = await run.next()
      if (done) {
        await killed?.closing
        return { said, events, final: value, first, killed }
      }
      events.push(value)
      said += value.delta?.content || ''
      if (!killed && /\b20,/.test(said)) {
        const pids = first.engine.running().map((r) => r.pid).filter(Boolean)
        for (const pid of pids) process.kill(pid, 'SIGKILL')
        killed = { pids, closing: first.close() }
      }
    }
  }
  for (const guessFirst of [true, false]) {
    const r = await once(guessFirst)
    assert.deepEqual(r.said.match(/\d+/g).map(Number), SIXTY, r.said)
    const moves = r.events.filter((e) => e.recovered).map((e) => e.recovered)
    assert.equal(moves.length, 1)
    assert.equal(moves[0].from, r.first.id)
    for (const pid of r.killed.pids) assert.equal(alive(pid), false)
    // The device that finished it guessed when its setting said so.
    if (guessFirst) assert.equal(r.final.guesses, undefined)
    else assert.equal(r.final.guesses?.kind, 'mtp')
    t.diagnostic(`${r.first.name} ${guessFirst ? 'guessing' : 'not guessing'} was killed after ${moves[0].afterTokens} tokens; ${moves[0].toName} ${guessFirst ? 'without' : 'with'} guesses carried the count on to 60${r.final.guesses ? ` (${r.final.guesses.accepted} of ${r.final.guesses.drafted} guesses kept)` : ''}`)
  }
})
