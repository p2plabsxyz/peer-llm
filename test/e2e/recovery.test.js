// An answer that goes on when the device running it is killed part way,
// against the real llama.cpp. Skipped unless PEER_LLM_LLAMA_DIR (an unpacked
// b12063 release) and PEER_LLM_TEST_MODEL (a small chat GGUF; the notes use
// Qwen3.5 0.8B Q4_0) are set. In-process meshes on a local DHT: a phone with
// no model, and four devices whose real engines hold it. Every process the
// engines start is stopped when the file ends.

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
const modelFile = process.env.PEER_LLM_TEST_MODEL
const skip = !(binDir && modelFile) && 'set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MODEL to run against llama.cpp'

const ASK = { role: 'user', content: 'Count from 1 to 60. Write the numbers separated by commas, on one line, and nothing else.' }
// Thinking off, and the same answer every time.
const BODY = { messages: [ASK], max_tokens: 400, temperature: 0, chat_template_kwargs: { enable_thinking: false } }
const SIXTY = Array.from({ length: 60 }, (_, i) => i + 1)

// Meshes close before their engines, engines before the store.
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
  const { dir, cleanup } = await tempDir('e2e-recovery')
  closers.push(cleanup)
  const net = await testnet(23410)
  closers.push(() => net.destroy())
  const store = new ModelStore({ dir: path.join(dir, 'models') })
  closers.push(() => store.close())
  const entry = await store.importFile(modelFile)
  const mesh = async (name, engine = null) => {
    const m = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name, engine })
    closers.push(() => m.close())
    await m.ready()
    return m
  }
  const devices = []
  for (const name of ['Studio', 'Laptop', 'Desk', 'Shelf']) {
    const engine = new LlamaEngine({ binDir, store, cacheDir: path.join(dir, name), contextLength: 4096, parallel: 2 })
    closers.push(() => engine.close())
    await engine.ready()
    devices.push(await mesh(name, engine))
  }
  const phone = await mesh('Phone')
  await link([...devices, phone])
  return { model: entry.id, devices, phone }
}

function warm (device, model) {
  return collect(device.engine.run(model, { kind: 'chat', body: { messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 4, temperature: 0, chat_template_kwargs: { enable_thinking: false } } }))
}

// The device dies at once: llama.cpp is killed and its connections drop.
function kill (device) {
  const pids = device.engine.running().map((r) => r.pid).filter(Boolean)
  for (const pid of pids) process.kill(pid, 'SIGKILL')
  return { pids, closing: device.close() }
}

// The phone asks for the count, and the device running the answer is
// killed once it has said 20. Times are from the kill.
async function countAndKill (w) {
  const run = w.phone.chat({ model: w.model, body: BODY })
  const events = []
  let route = null
  let text = ''
  let killed = null
  let killedAt = 0
  let heardAt = 0
  let movedAt = 0
  let nextAt = 0
  const onreroute = () => { heardAt = heardAt || Date.now() }
  w.phone.on('reroute', onreroute)
  for (;;) {
    const { value, done } = await run.next()
    if (done) {
      w.phone.off('reroute', onreroute)
      await killed.closing
      return { events, final: value, text, killed, heard: heardAt - killedAt, moved: movedAt - killedAt, next: nextAt - killedAt }
    }
    events.push(value)
    if (value.route) route = value.route
    if (value.recovered) movedAt = Date.now()
    if (movedAt && !nextAt && value.delta.content) nextAt = Date.now()
    text += value.delta.content || ''
    if (!killed && /\b20,/.test(text)) {
      const victim = w.devices.find((d) => d.id === route.executor)
      killedAt = Date.now()
      killed = { victim, ...kill(victim), text }
    }
  }
}

function check (r) {
  // Every number once, in order, across both devices.
  assert.deepEqual(r.text.match(/\d+/g).map(Number), SIXTY, r.text)
  const moves = r.events.filter((e) => e.recovered).map((e) => e.recovered)
  assert.equal(moves.length, 1)
  const [moved] = moves
  assert.equal(moved.from, r.killed.victim.id)
  assert.notEqual(moved.to, r.killed.victim.id)
  assert.ok(['ERR_PEER_GONE', 'ERR_ENGINE_CRASHED', 'ERR_CLOSED'].includes(moved.code), moved.code)
  assert.ok(moved.afterTokens > 0)
  // The role is never said twice (this engine passes on no role-only chunk).
  assert.ok(r.events.filter((e) => e.delta.role).length <= 1)
  assert.equal(r.final.finish_reason, 'stop')
  assert.equal(r.final.route.executor, moved.to)
  assert.deepEqual(r.final.route.recovered, moves)
  for (const pid of r.killed.pids) assert.equal(alive(pid), false, `pid ${pid}`)
  return moved
}

test('llama.cpp: an answer goes on on another device when the one running it is killed', { skip }, async (t) => {
  const w = await world()
  // Every device has the model loaded, as on a mesh in use.
  await Promise.all(w.devices.map((d) => warm(d, w.model)))
  const r = await countAndKill(w)
  const moved = check(r)
  t.diagnostic(`killed ${moved.fromName} after ${JSON.stringify(r.killed.text.slice(-12))} (${moved.afterTokens} tokens, ${moved.code}); the phone heard ${r.heard} ms later, and ${moved.toName} carried on: next token of the answer ${r.next} ms after the kill`)
})

test('llama.cpp: a device that takes over loads the model first when it had not', { skip }, async (t) => {
  const w = await world()
  const left = w.devices.filter((d) => !d.closed)
  assert.equal(left.length, 3)
  // None has the model loaded: the first loads it to answer, another to
  // carry on.
  for (const d of left) await d.engine.release(w.model, 'local')
  const r = await countAndKill(w)
  const moved = check(r)
  t.diagnostic(`killed ${moved.fromName} after ${JSON.stringify(r.killed.text.slice(-12))} (${moved.afterTokens} tokens, ${moved.code}); the phone heard ${r.heard} ms later, and ${moved.toName} loaded the model and carried on: next token of the answer ${r.next} ms after the kill`)
})

test('llama.cpp: an answer cut off while it thinks goes on inside the thinking on another device', { skip }, async (t) => {
  const w = await world()
  const left = w.devices.filter((d) => !d.closed)
  assert.ok(left.length >= 2)
  await Promise.all(left.map((d) => warm(d, w.model)))
  // Thinking on, the same answer every time. The 0.8B model thinks for
  // longer than this, so the answer is all thinking, cut at the length.
  const body = { messages: [{ role: 'user', content: 'Is 91 a prime number? Answer yes or no, with one short reason.' }], max_tokens: 200, temperature: 0 }
  const run = w.phone.chat({ model: w.model, body })
  const events = []
  let route = null
  let reasoning = ''
  let content = ''
  let killed = null
  let final = null
  for (;;) {
    const { value, done } = await run.next()
    if (done) {
      final = value
      break
    }
    events.push(value)
    if (value.route) route = value.route
    reasoning += value.delta.reasoning_content || ''
    content += value.delta.content || ''
    if (!killed && !content && reasoning.length > 60) {
      killed = { victim: w.devices.find((d) => d.id === route.executor), at: reasoning }
      Object.assign(killed, kill(killed.victim))
    }
  }
  await killed.closing
  const moves = events.filter((e) => e.recovered).map((e) => e.recovered)
  assert.equal(moves.length, 1)
  assert.equal(moves[0].from, killed.victim.id)
  // The thinking went on from where it was: its start is there once.
  const start = killed.at.slice(0, 40)
  assert.equal(reasoning.indexOf(start), 0)
  assert.equal(reasoning.indexOf(start, 1), -1, reasoning)
  assert.ok(reasoning.length > killed.at.length)
  assert.equal(final.route.executor, moves[0].to)
  // Both parts together keep to max_tokens.
  assert.ok(final.usage.completion_tokens <= body.max_tokens + 2, JSON.stringify(final.usage))
  t.diagnostic(`killed ${moves[0].fromName} ${moves[0].afterTokens} tokens into its thinking (${moves[0].code}); ${moves[0].toName} went on: ${JSON.stringify(killed.at.slice(-30))} then ${JSON.stringify(reasoning.slice(killed.at.length, killed.at.length + 40))}; ${final.usage.completion_tokens} tokens in all, finish ${final.finish_reason}`)
})
