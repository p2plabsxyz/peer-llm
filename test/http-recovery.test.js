// The local API over a real Mesh: an answer keeps streaming, in each wire
// format, when the device running it fails part way and another device
// carries it on. Fake engines on a local DHT.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from '../lib/node/http.js'
import { FakeEngine, fakeModel } from './helpers/fake-engine.js'
import { testnet, createMesh, link } from './helpers/net.js'
import { request, openaiStream, ndjson } from './helpers/fake-mesh.js'

let net
before(async () => { net = await testnet(23110) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'Count to twelve.' }]
const COUNT = Array.from({ length: 12 }, (_, i) => `${i ? ' ' : ''}${i + 1},`)
const ALL = COUNT.join('')

// The API runs on a phone. Each answer starts on the fast device, which
// fails after five tokens, and the slow one carries it on.
async function setup (t) {
  const model = fakeModel({ name: 'Qwen3.5-0.8B-Q4_0' })
  const fast = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [model], compute: 1000, tokens: COUNT, failAfter: 5 }) })
  const slow = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 50, tokens: COUNT, prefill: true }) })
  const phone = await createMesh(t, net.bootstrap, { name: 'Phone' })
  t.after(() => Promise.all([fast, slow].map((m) => m.engine.close())))
  await link([fast, slow, phone])
  const api = await createServer(phone, { port: 0 })
  t.after(() => api.close())
  const post = (path, body) => {
    // What the last answer taught the phone (who failed, who is fast) is
    // forgotten, so the fast device goes first again.
    phone.cooldowns.clear()
    phone.observed.clear()
    assert.equal(phone.plan({ model: model.id }).executor, fast.id)
    return request(api.url, { method: 'POST', path, body })
  }
  return { slow, post, alias: phone.models()[0].alias }
}

test('an OpenAI stream goes on across a recovery, and so does a whole answer', async (t) => {
  const { slow, post, alias } = await setup(t)
  const res = await post('/v1/chat/completions', { model: alias, messages: MESSAGES, stream: true, stream_options: { include_usage: true } })
  assert.equal(res.status, 200)
  // Headers go out with the first event, which names the first device.
  assert.equal(res.headers['x-peer-llm-route'], '{"executor":"Fast","mode":"delegate","stages":1}')
  // openaiStream throws on an error event, as the OpenAI SDKs do.
  const { chunks, done } = openaiStream(res.text)
  assert.ok(done)
  const choices = chunks.filter((c) => c.choices.length).map((c) => c.choices[0])
  assert.deepEqual(choices[0].delta, { role: 'assistant', content: '' })
  assert.equal(choices.filter((c) => c.delta.role).length, 1)
  assert.equal(choices.map((c) => c.delta.content || '').join(''), ALL)
  assert.ok(choices.slice(1, -1).every((c) => c.delta.content), 'no empty chunks')
  assert.equal(choices.at(-1).finish_reason, 'stop')
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 3, completion_tokens: 12, total_tokens: 15 })
  assert.deepEqual(slow.engine.calls.at(-1).body.messages.at(-1), { role: 'assistant', content: COUNT.slice(0, 5).join('') })

  const whole = await post('/v1/chat/completions', { model: alias, messages: MESSAGES })
  assert.equal(whole.status, 200)
  assert.equal(whole.json.choices[0].message.content, ALL)
  assert.equal(whole.json.choices[0].finish_reason, 'stop')
  assert.equal(whole.json.usage.completion_tokens, 12)
})

test('Ollama lines and OpenAI completions go on across a recovery', async (t) => {
  const { slow, post, alias } = await setup(t)
  const chat = await post('/api/chat', { model: alias, messages: MESSAGES })
  assert.equal(chat.status, 200)
  const lines = ndjson(chat.text)
  assert.ok(lines.every((line) => line.error === undefined))
  assert.equal(lines.at(-1).done, true)
  assert.equal(lines.at(-1).done_reason, 'stop')
  assert.equal(lines.slice(0, -1).map((line) => line.message.content).join(''), ALL)

  const completion = await post('/v1/completions', { model: alias, prompt: 'Count: ', stream: true })
  assert.equal(completion.status, 200)
  const { chunks, done } = openaiStream(completion.text)
  assert.ok(done)
  assert.equal(chunks.map((c) => c.choices[0]?.text || '').join(''), ALL)
  const call = slow.engine.calls.at(-1)
  assert.equal(call.kind, 'completion')
  assert.equal(call.body.prompt, 'Count: ' + COUNT.slice(0, 5).join(''))
})
