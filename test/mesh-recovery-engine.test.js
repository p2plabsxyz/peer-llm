// Answers that move part way, through the real engine: each device runs the
// LlamaEngine over the fake llama.cpp programs (test/helpers/engine-fake-*),
// which die part way as a llama-server the system stops for memory does, or
// as one whose stage went away. The device that takes the answer on is sent
// the conversation with the answer so far, which its llama-server goes on
// from.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { LlamaEngine } from '../lib/node/llama/engine.js'
import { tempDir, fakeLlama, scenario, modelId, fakeStore, readRecords, alive } from './helpers/engine-fixture.js'
import { testnet, createMesh, link, collect, text, waitFor, tcpTransport } from './helpers/net.js'

const GiB = 1024 ** 3
const posix = process.platform !== 'win32'
const skip = posix ? false : 'the fake llama.cpp programs are shell scripts'
const MODEL = modelId('c')

let net
before(async () => { net = await testnet(23510) })
after(() => net.destroy())

function moves (events) {
  return events.filter((e) => e.recovered).map((e) => e.recovered)
}

function reasoning (events) {
  return events.map((e) => e.delta?.reasoning_content || '').join('')
}

// A device whose engine runs the fake llama.cpp, with the model file a
// scenario written later (the fake reads it when llama-server starts).
async function device (t, name, { memory = 24 * GiB, ...opts } = {}) {
  const { dir, cleanup } = await tempDir('mesh-recovery-' + name.toLowerCase())
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const cacheDir = path.join(dir, 'cache')
  const file = await scenario(dir, 'model', {})
  const engine = new LlamaEngine({ binDir, cacheDir, store: fakeStore([{ id: MODEL, path: file, bytes: 600 * 1024 ** 2 }]), contextLength: 4096, parallel: 2, freeMemory: () => memory, pressure: () => 'normal', idleSleepSeconds: 0 })
  await engine.ready()
  const mesh = await createMesh(t, net.bootstrap, { name, engine, ...opts })
  t.after(async () => {
    await mesh.close()
    await engine.close()
    await cleanup()
  })
  return { mesh, engine, dir, cacheDir, behave: (b) => scenario(dir, 'model', b) }
}

test('a llama-server stopped part way: another device goes on from the text, and from the thinking', { skip }, async (t) => {
  const a = await device(t, 'iPhone')
  const b = await device(t, 'Mac mini')
  const phone = await createMesh(t, net.bootstrap, { name: 'Pi' })
  await link([a.mesh, b.mesh, phone])
  await waitFor(() => phone.plan({ model: MODEL }).ok, { what: 'a plan' })
  // Whichever runs it first dies after two pieces; the other goes on.
  const first = phone.plan({ model: MODEL }).executor === a.mesh.id ? a : b
  const other = first === a ? b : a
  await first.behave({ crashAfter: 2 })

  const { events, final } = await collect(phone.chat({ model: MODEL, body: { messages: [{ role: 'user', content: 'count' }], max_tokens: 50 } }))
  assert.equal(text(events), '1, 2, 3, 4, 5, 6.')
  const [moved] = moves(events)
  assert.equal(moved.from, first.mesh.id)
  assert.equal(moved.to, other.mesh.id)
  assert.equal(moved.code, 'ERR_ENGINE_CRASHED')
  assert.equal(moved.afterTokens, 2)
  assert.equal(final.route.executor, other.mesh.id)
  // Its llama-server was asked to go on from the answer so far.
  const asked = (await readRecords(other.cacheDir, 'fake-requests.jsonl')).map((r) => r.body)
  assert.deepEqual(asked.at(-1).messages, [{ role: 'user', content: 'count' }, { role: 'assistant', content: '1, 2,' }])
  assert.equal(asked.at(-1).max_tokens, 48)
  // The one that failed sits out for a while.
  assert.ok(phone.peers().find((p) => p.id === first.mesh.id).cooldown > 50_000)

  // Cut off while it thinks: it goes on inside the thinking. Neither has
  // the model loaded now, so the plan is as at first.
  await other.engine.release(MODEL, 'local')
  phone.cooldowns.clear()
  phone.observed.clear()
  const next = phone.plan({ model: MODEL }).executor === a.mesh.id ? a : b
  const rest = next === a ? b : a
  await next.behave({ crashAfter: 1 })
  await rest.behave({})
  const thought = await collect(phone.chat({ model: MODEL, body: { messages: [{ role: 'user', content: 'count, think' }], max_tokens: 50 } }))
  assert.equal(reasoning(thought.events), 'Let me think.')
  assert.equal(text(thought.events), '1, 2, 3, 4, 5, 6.')
  assert.deepEqual(moves(thought.events).map((m) => [m.from, m.to, m.afterTokens]), [[next.mesh.id, rest.mesh.id, 1]])
  const again = (await readRecords(rest.cacheDir, 'fake-requests.jsonl')).map((r) => r.body)
  assert.deepEqual(again.at(-1).messages.at(-1), { role: 'assistant', content: '', reasoning_content: 'Let me ' })
})

test('a split whose stage goes away part way: the answer goes on, from where it was', { skip }, async (t) => {
  const loose = { constraints: { maxStageLatencyMs: 1000 } }
  const head = await device(t, 'Studio', { transport: tcpTransport, scheduler: loose })
  const one = await device(t, 'Laptop', { transport: tcpTransport, scheduler: loose })
  const two = await device(t, 'Desk', { transport: tcpTransport, scheduler: loose })
  // Slow enough to lose a stage while it answers.
  await head.behave({ pieceMs: 150 })
  await link([head.mesh, one.mesh, two.mesh])
  await waitFor(() => head.mesh.plan({ model: MODEL, mode: 'pipeline' }).ok, { what: 'a split' })
  const run = head.mesh.chat({ model: MODEL, mode: 'pipeline', body: { messages: [{ role: 'user', content: 'count, staged' }], max_tokens: 50 } })
  const events = []
  let lost = null
  for (;;) {
    const { value, done } = await run.next()
    if (done) {
      events.final = value
      break
    }
    events.push(value)
    // Two pieces in, a stage's ggml-rpc-server is killed, as when its
    // device is closed.
    if (!lost && text(events) === '1, 2,') {
      const session = head.mesh.sessions.get(MODEL)
      const id = session.peers.find((p) => p !== head.mesh.id)
      lost = [one, two].find((d) => d.mesh.id === id)
      const [{ pid }] = await readRecords(lost.cacheDir, 'fake-rpc.jsonl')
      process.kill(pid, 'SIGKILL')
      await waitFor(() => !alive(pid), { what: 'the stage to die' })
    }
  }
  assert.ok(lost, 'a stage was lost')
  assert.equal(text(events), '1, 2, 3, 4, 5, 6.')
  const [moved] = moves(events)
  assert.ok(moved, 'the answer moved')
  assert.equal(moved.afterTokens, 2)
  // The head went on: alone, or with the stage left.
  assert.equal(events.final.route.executor, head.mesh.id)
  const asked = (await readRecords(head.cacheDir, 'fake-requests.jsonl')).map((r) => r.body)
  assert.deepEqual(asked.at(-1).messages.at(-1), { role: 'assistant', content: '1, 2,' })
})
