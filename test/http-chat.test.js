// The local API's inference routes: Ollama's NDJSON and OpenAI's SSE the way
// their clients parse them, what reaches the mesh, errors before and during
// a stream, keepalive while the first token is slow, and clients that leave.

import test from 'node:test'
import assert from 'node:assert/strict'
import { PNG_BASE64 } from './helpers/pictures.js'
import net from 'node:net'
import { createServer, MAX_ANSWER } from '../lib/node/http.js'
import { FakeMesh, QWEN, FINAL, HELLO, request, open, ndjson, openaiStream, waitFor } from './helpers/fake-mesh.js'

async function start (t, opts = {}, mesh = new FakeMesh()) {
  const api = await createServer(mesh, { port: 0, ...opts })
  t.after(() => api.close())
  return { api, mesh, url: api.url }
}

const post = (url, path, body, headers) => request(url, { method: 'POST', path, body, headers })
const user = (content) => [{ role: 'user', content }]
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const ROUTE_HEADER = '{"executor":"Studio","mode":"pipeline","stages":2}'

// llama-server's deltas for a thinking model that calls two tools.
const TOOLS = [
  { delta: { role: 'assistant' } },
  { delta: { reasoning_content: 'Let me' } },
  { delta: { reasoning_content: ' check' } },
  { delta: { content: 'Checking' } },
  { delta: { tool_calls: [{ index: 0, id: 'xK9dP2', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } }] } },
  { delta: { tool_calls: [{ index: 0, function: { arguments: 'ty": "Tokyo"}' } }] } },
  { delta: { tool_calls: [{ index: 1, id: 'Lm3', type: 'function', function: { name: 'get_time', arguments: '' } }] } },
  { final: { ...FINAL, finish_reason: 'tool_calls' } }
]

// One NDJSON line as the strictest readers check it: Cline's zod schema
// (model, created_at, done, message.role and message.content) and Zed's serde
// types, which want an id and object arguments on every tool call.
function chatLine (line) {
  assert.equal(typeof line.model, 'string')
  assert.match(line.created_at, ISO)
  assert.equal(typeof line.done, 'boolean')
  assert.equal(line.message.role, 'assistant')
  assert.equal(typeof line.message.content, 'string')
  if (line.message.thinking !== undefined) assert.equal(typeof line.message.thinking, 'string')
  for (const call of line.message.tool_calls || []) {
    assert.match(call.id, /^call_[a-z0-9]{8}$/)
    assert.equal(typeof call.function.name, 'string')
    assert.ok(call.function.arguments && typeof call.function.arguments === 'object' && !Array.isArray(call.function.arguments))
  }
  assert.equal(line.error, undefined)
  // Continue takes a top-level type for n8n's format.
  assert.equal(line.type, undefined)
}

// The last line: done, why, and Ollama's metrics as integer nanoseconds.
function finalLine (line) {
  assert.equal(line.done, true)
  assert.ok(['stop', 'length'].includes(line.done_reason), line.done_reason)
  for (const k of ['total_duration', 'load_duration', 'prompt_eval_count', 'prompt_eval_duration', 'eval_count', 'eval_duration']) {
    assert.ok(Number.isInteger(line[k]) && line[k] >= 0, k)
  }
}

// Lines as Python's str.splitlines() finds them, the way httpx, and so
// ollama-python and LangChain, read NDJSON: it also ends a line at U+0085,
// U+2028, U+2029 and four control characters.
const PY_BREAKS = [10, 11, 12, 13, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029].map((c) => String.fromCharCode(c))
function pythonLines (text) {
  const lines = []
  let line = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (!PY_BREAKS.includes(c)) {
      line += c
      continue
    }
    if (c === '\r' && text[i + 1] === '\n') i++
    lines.push(line)
    line = ''
  }
  if (line) lines.push(line)
  return lines
}

// Tool calls put together from stream fragments, as the OpenAI SDKs do.
function gather (chunks) {
  const calls = []
  for (const c of chunks) {
    for (const f of c.choices[0]?.delta?.tool_calls || []) {
      const call = (calls[f.index] ??= { id: '', name: '', arguments: '' })
      if (f.id) call.id = f.id
      if (f.function?.name) call.name = f.function.name
      if (f.function?.arguments) call.arguments += f.function.arguments
    }
  }
  return calls
}

// Ollama's NDJSON.

test('/api/chat streams NDJSON lines every Ollama client parses', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = TOOLS
  const res = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('Weather in Tokyo?') })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/x-ndjson')
  assert.equal(res.headers['x-peer-llm-route'], ROUTE_HEADER)
  const lines = ndjson(res.text)
  for (const line of lines) {
    chatLine(line)
    assert.equal(line.model, 'qwen3.5:0.8b')
  }
  // Thinking, then text, then each call whole, then the end.
  assert.deepEqual(lines.slice(0, 3).map((l) => [l.message.thinking ?? null, l.message.content, l.done]), [
    ['Let me', '', false],
    [' check', '', false],
    [null, 'Checking', false]
  ])
  const calls = lines.filter((l) => l.message.tool_calls)
  assert.equal(calls.length, 2)
  for (const l of calls) {
    assert.equal(l.done, false)
    assert.equal(l.message.content, '')
    assert.equal(l.message.tool_calls.length, 1)
  }
  assert.deepEqual(calls.map((l) => l.message.tool_calls[0].function), [
    { index: 0, name: 'get_weather', arguments: { city: 'Tokyo' } },
    { index: 1, name: 'get_time', arguments: {} }
  ])
  assert.notEqual(calls[0].message.tool_calls[0].id, calls[1].message.tool_calls[0].id)

  const last = lines.at(-1)
  assert.equal(lines.filter((l) => l.done).length, 1)
  finalLine(last)
  // Ollama says stop after tool calls too; only its /v1 layer says tool_calls.
  assert.equal(last.done_reason, 'stop')
  assert.deepEqual(last.message, { role: 'assistant', content: '' })
  assert.equal(last.prompt_eval_count, 9)
  assert.equal(last.eval_count, 2)
  assert.equal(last.prompt_eval_duration, 12_500_000)
  assert.equal(last.eval_duration, 30_250_000)
  assert.ok(last.total_duration >= last.load_duration)
  // It went to the mesh by id, as a chat.
  assert.equal(mesh.calls[0].kind, 'chat')
  assert.equal(mesh.calls[0].model, QWEN.id)
})

test('/api/chat with plain text: what ollama-js puts together', async (t) => {
  const { url } = await start(t)
  const res = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  const lines = ndjson(res.text)
  assert.deepEqual(lines.map((l) => [l.message.content, l.done]), [['Hello', false], [' there', false], ['', true]])
  for (const line of lines) chatLine(line)
  // ollama-js throws unless some line says done.
  assert.ok(lines.some((l) => l.done === true))
})

test('/api/chat with stream false answers with one object', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = TOOLS
  const res = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('Weather?'), stream: false })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^application\/json/)
  assert.equal(res.headers['x-peer-llm-route'], ROUTE_HEADER)
  const body = res.json
  chatLine(body)
  finalLine(body)
  assert.equal(body.model, 'qwen3.5:0.8b')
  assert.equal(body.message.content, 'Checking')
  assert.equal(body.message.thinking, 'Let me check')
  assert.deepEqual(body.message.tool_calls.map((c) => c.function), [
    { index: 0, name: 'get_weather', arguments: { city: 'Tokyo' } },
    { index: 1, name: 'get_time', arguments: {} }
  ])
  assert.equal(body.done_reason, 'stop')
  assert.equal(body.eval_count, 2)
})

// A device on an older version sends thinking as answer text. A whole
// answer puts it in its own field all the same, as for other models.
test('a whole answer keeps thinking that came as its text apart, in both APIs', async (t) => {
  const { url, mesh } = await start(t)
  const shapes = [
    // No opening tag: the prompt opened the block (DeepSeek R1).
    [[{ delta: { content: 'The user says hola.\n' } }, { delta: { content: '</think>\n\n' } }, { delta: { content: 'Hello!' } }], 'The user says hola.', 'Hello!'],
    // Between its tags.
    [[{ delta: { content: '<think>The user says hola.</think>\n\nHello!' } }], 'The user says hola.', 'Hello!'],
    // Some in its field already, more as text.
    [[{ delta: { reasoning_content: 'First.' } }, { delta: { content: 'Then this.\n</think>\nHello!' } }], 'First.\nThen this.', 'Hello!'],
    // No thinking: the answer as it is.
    [[{ delta: { content: ' Hello!\n' } }], undefined, ' Hello!\n'],
    // A tag shown in code is part of the answer.
    [[{ delta: { content: 'It ends with `</think>`.' } }], undefined, 'It ends with `</think>`.']
  ]
  for (const [deltas, thinking, content] of shapes) {
    mesh.script = [{ delta: { role: 'assistant' } }, ...deltas, { final: FINAL }]
    const openai = (await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hola') })).json.choices[0].message
    assert.equal(openai.content, content)
    assert.equal(openai.reasoning_content, thinking)
    const ollama = (await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hola'), stream: false })).json.message
    assert.equal(ollama.content, content)
    assert.equal(ollama.thinking, thinking)
    const generate = (await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: 'hola', stream: false })).json
    assert.equal(generate.response, content)
    assert.equal(generate.thinking, thinking)
  }
})

test('Ollama requests reach the mesh as the OpenAI bodies llama-server takes', async (t) => {
  const { url, mesh } = await start(t)
  const png = PNG_BASE64
  const res = await post(url, '/api/chat', {
    model: 'qwen3.5:0.8b',
    stream: false,
    think: false,
    format: 'json',
    keep_alive: '10m',
    truncate: false,
    options: { temperature: 0.2, top_p: 0.9, top_k: 40, seed: 7, num_ctx: 32768, num_predict: 256, stop: ['</s>'], mirostat: 0 },
    tools: [
      { type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
      { function: { name: 'now' } }
    ],
    messages: [
      { role: 'Developer', content: 'Be brief.' },
      { role: 'user', content: 'What is this?', images: [png] },
      {
        role: 'assistant',
        content: '',
        thinking: 'Look it up',
        tool_calls: [
          { id: 'call_ab12cd34', function: { index: 0, name: 'get_weather', arguments: { city: 'Tokyo' } } },
          { function: { index: 1, name: 'now', arguments: {} } }
        ]
      },
      // Zed and Cline answer by the tool's name, the Ollama extension by id.
      { role: 'tool', tool_name: 'now', content: '12:00' },
      { role: 'tool', tool_call_id: 'call_ab12cd34', content: '{"temp":21}' }
    ]
  })
  assert.equal(res.status, 200)
  const { body } = mesh.calls[0]
  assert.equal(body.temperature, 0.2)
  assert.equal(body.top_p, 0.9)
  assert.equal(body.top_k, 40)
  assert.equal(body.seed, 7)
  assert.equal(body.max_tokens, 256)
  assert.deepEqual(body.stop, ['</s>'])
  assert.deepEqual(body.response_format, { type: 'json_object' })
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false })
  assert.deepEqual(body.tools, [
    { type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
    { type: 'function', function: { name: 'now', parameters: { type: 'object', properties: {} } } }
  ])
  const [system, question, assistant, now, weather] = body.messages
  assert.deepEqual(system, { role: 'system', content: 'Be brief.' })
  assert.deepEqual(question, { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } }] })
  assert.equal(assistant.reasoning_content, 'Look it up')
  assert.deepEqual(assistant.tool_calls[0], { id: 'call_ab12cd34', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' } })
  const nowId = assistant.tool_calls[1].id
  assert.match(nowId, /^call_[a-z0-9]{8}$/)
  assert.deepEqual(now, { role: 'tool', content: '12:00', name: 'now', tool_call_id: nowId })
  assert.deepEqual(weather, { role: 'tool', content: '{"temp":21}', tool_call_id: 'call_ab12cd34' })
})

test('a tool result whose id matches no call is tied to the call it answers', async (t) => {
  const { url, mesh } = await start(t)
  await post(url, '/api/chat', {
    model: 'qwen3.5:0.8b',
    stream: false,
    messages: [
      ...user('Weather in Paris and Rome?'),
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Paris' } } }, { function: { name: 'get_weather', arguments: { city: 'Rome' } } }] },
      { role: 'tool', tool_call_id: 'call_zzzzzzzz', content: 'sunny' },
      { role: 'tool', content: 'rain' }
    ]
  })
  const [, assistant, paris, rome] = mesh.calls[0].body.messages
  assert.equal(paris.tool_call_id, assistant.tool_calls[0].id)
  assert.equal(rome.tool_call_id, assistant.tool_calls[1].id)
})

test('a tool result answered by name goes to a call of the latest turn', async (t) => {
  // The first call was never answered: the user moved on.
  const { url, mesh } = await start(t)
  await post(url, '/api/chat', {
    model: 'qwen3.5:0.8b',
    stream: false,
    messages: [
      ...user('Read a'),
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_old00000', function: { name: 'read', arguments: { path: 'a' } } }] },
      ...user('Never mind, read b'),
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_new00000', function: { name: 'read', arguments: { path: 'b' } } }] },
      { role: 'tool', tool_name: 'read', content: 'b says hi' }
    ]
  })
  assert.equal(mesh.calls[0].body.messages.at(-1).tool_call_id, 'call_new00000')
})

test('values nested deeper than JSON can write back are no server error', async (t) => {
  const logs = []
  const { url, mesh } = await start(t, { log: (line) => logs.push(line) })
  // JSON.parse takes this, and JSON.stringify runs out of stack on it.
  const deep = '{"a":'.repeat(200_000) + '{}' + '}'.repeat(200_000)
  const head = '{"model":"qwen3.5:0.8b","stream":false,"messages":[{"role":"user","content":"hi"}'
  const args = await post(url, '/api/chat', head + ',{"role":"assistant","content":"","tool_calls":[{"function":{"name":"f","arguments":' + deep + '}}]}]}')
  assert.equal(args.status, 200)
  // Arguments it cannot read are empty ones, as body.js makes them.
  assert.equal(mesh.calls[0].body.messages[1].tool_calls[0].function.arguments, '{}')
  const think = await post(url, '/api/chat', head + '],"think":' + deep + '}')
  assert.equal(think.status, 400)
  assert.equal(think.json.error, 'invalid think value: object (must be "high", "medium", "low", "max", true, or false)')
  assert.deepEqual(logs, [])
})

test('think and num_predict become the fields the mesh knows', async (t) => {
  const { url, mesh } = await start(t)
  const send = (extra) => post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: false, ...extra })
  await send({ think: 'high' })
  await send({ think: 'max', options: { num_predict: -1 } })
  await send({ think: true, options: { num_predict: -2 } })
  await send({})
  const bodies = mesh.calls.map((c) => c.body)
  assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: true })
  assert.equal(bodies[0].reasoning_effort, 'high')
  assert.equal(bodies[1].reasoning_effort, 'high')
  assert.deepEqual(bodies[2].chat_template_kwargs, { enable_thinking: true })
  assert.equal(bodies[2].reasoning_effort, undefined)
  // Unset, a thinking model thinks, as in Ollama.
  assert.equal(bodies[3].chat_template_kwargs, undefined)
  // No limit asked: as many tokens as the mesh allows, not its short default.
  for (const b of bodies) assert.equal(b.max_tokens, 32768)

  const bad = await send({ think: 'very' })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error, 'invalid think value: "very" (must be "high", "medium", "low", "max", true, or false)')
  assert.equal(mesh.calls.length, 4)
})

test('/api/generate streams response lines and ends with the metrics', async (t) => {
  const { url, mesh } = await start(t)
  const res = await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: 'Say hello', system: 'Be brief.' })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/x-ndjson')
  const lines = ndjson(res.text)
  for (const line of lines) {
    assert.equal(line.model, 'qwen3.5:0.8b')
    assert.match(line.created_at, ISO)
    assert.equal(typeof line.response, 'string')
    assert.equal(typeof line.done, 'boolean')
  }
  assert.deepEqual(lines.map((l) => l.response), ['Hello', ' there', ''])
  finalLine(lines.at(-1))
  // Without raw the prompt is one user turn under the model's template.
  assert.equal(mesh.calls[0].kind, 'chat')
  assert.deepEqual(mesh.calls[0].body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Say hello' }])
})

test('/api/generate raw sends the prompt as written, as Zed\'s edit predictions need', async (t) => {
  const { url, mesh } = await start(t)
  const prompt = '<|fim_prefix|>def add(a, b):\n    <|fim_suffix|>\n<|fim_middle|>'
  const res = await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt, raw: true, stream: false, options: { num_predict: 64, temperature: 0.2, stop: ['\n\n'] } })
  assert.equal(res.status, 200)
  // Zed reads created_at and response.
  assert.match(res.json.created_at, ISO)
  assert.equal(res.json.response, 'Hello there')
  finalLine(res.json)
  const [call] = mesh.calls
  assert.equal(call.kind, 'completion')
  assert.deepEqual(call.body, { prompt, max_tokens: 64, temperature: 0.2, stop: ['\n\n'] })
})

test('/api/generate refuses what Ollama refuses, and loads on an empty prompt', async (t) => {
  const { url, mesh } = await start(t)
  const suffix = await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: 'def', suffix: 'return' })
  assert.equal(suffix.status, 400)
  assert.deepEqual(suffix.json, { error: '"qwen3.5:0.8b" does not support insert' })
  const raw = await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: 'x', raw: true, system: 'no' })
  assert.equal(raw.status, 400)
  assert.deepEqual(raw.json, { error: 'raw mode does not support template, system, or context' })

  const load = await post(url, '/api/generate', { model: 'qwen3.5:0.8b' })
  assert.equal(load.status, 200)
  assert.deepEqual({ ...load.json, created_at: 'now' }, { model: 'qwen3.5:0.8b', created_at: 'now', response: '', done: true, done_reason: 'load' })
  const unload = await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: '', keep_alive: 0 })
  assert.equal(unload.json.done_reason, 'unload')
  const chatLoad = await post(url, '/api/chat', { model: 'qwen3.5:0.8b' })
  assert.deepEqual({ ...chatLoad.json, created_at: 'now' }, { model: 'qwen3.5:0.8b', created_at: 'now', message: { role: 'assistant', content: '' }, done: true, done_reason: 'load' })
  assert.equal(mesh.calls.length, 0)
})

test('Ollama errors: a real status before the stream, an error line during it', async (t) => {
  const { url, mesh } = await start(t)
  const unknown = await post(url, '/api/chat', { model: 'mistral:7b', messages: user('hi') })
  assert.equal(unknown.status, 404)
  assert.deepEqual(unknown.json, { error: "model 'mistral:7b' not found" })

  mesh.script = [{ error: { message: 'No connected device can run that model alone', code: 'ERR_NO_ROUTE' } }]
  const before = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(before.status, 503)
  assert.match(before.headers['content-type'], /^application\/json/)
  assert.deepEqual(before.json, { error: 'No connected device can run that model alone' })

  mesh.script = [...HELLO, { error: { message: 'The answer from llama.cpp broke off', code: 'ERR_ENGINE' } }]
  const during = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(during.status, 200)
  const lines = ndjson(during.text)
  // ollama-js and ollama-python raise on this line.
  assert.deepEqual(lines.at(-1), { error: 'The answer from llama.cpp broke off' })
  for (const line of lines.slice(0, -1)) chatLine(line)
  assert.ok(!lines.some((l) => l.done))

  // What the mesh finds wrong in a body is the client's doing.
  mesh.script = null
  const bad = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: [{ role: 'wizard', content: 'hi' }] })
  assert.equal(bad.status, 400)
  assert.deepEqual(bad.json, { error: 'Each message needs a role: system, user, assistant or tool' })
  const notAList = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: 'hi' })
  assert.equal(notAList.status, 400)
})

test('engine statuses that mean nothing to a client become server errors', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = [{ error: { message: 'Invalid API Key', code: 'ERR_ENGINE', status: 401 } }]
  const auth = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(auth.status, 500)
  mesh.script = [{ error: { message: 'image input is not supported', code: 'ERR_ENGINE', status: 400 } }]
  assert.equal((await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })).status, 400)
  mesh.script = [{ error: { message: 'Loading model', code: 'ERR_ENGINE', status: 503 } }]
  assert.equal((await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi') })).status, 503)
  mesh.script = [{ error: { message: 'The request timed out', code: 'ERR_TIMEOUT' } }]
  const late = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(late.status, 504)
  assert.equal(late.json.error.type, 'server_error')
})

test('mesh failures come out with statuses clients act on', async (t) => {
  const { url, mesh } = await start(t)
  const send = (path, code) => {
    mesh.script = [{ error: { message: 'failed: ' + code, code } }]
    return post(url, path, { model: 'qwen3.5:0.8b', messages: user('hi') })
  }
  // Too large to send to another device: the request's own doing, which
  // the OpenAI SDKs would otherwise retry as a server error.
  const large = await send('/v1/chat/completions', 'ERR_TOO_LARGE')
  assert.equal(large.status, 413)
  assert.equal(large.json.error.type, 'invalid_request_error')
  assert.equal((await send('/api/chat', 'ERR_TOO_LARGE')).status, 413)
  // Another device that failed its part, or answered wrong.
  for (const code of ['ERR_STAGE_REFUSED', 'ERR_STAGE_ENDED', 'ERR_STAGE_UNREACHABLE', 'ERR_STAGE_CRASHED', 'ERR_ENGINE_MISMATCH', 'ERR_RPC_PROTOCOL', 'ERR_TOO_LONG', 'ERR_PEER_GONE']) {
    assert.equal((await send('/api/chat', code)).status, 502, code)
  }
  // This device's own llama.cpp.
  assert.equal((await send('/api/chat', 'ERR_ENGINE_CRASHED')).status, 500)
})

test('a prompt too long for the context keeps llama-server\'s words', async (t) => {
  // The Ollama extension matches this text to retry with a larger num_ctx.
  const message = 'request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it'
  const { url, mesh } = await start(t)
  mesh.script = [{ error: { message, code: 'ERR_CONTEXT', status: 400 } }]
  const ollama = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('long') })
  assert.equal(ollama.status, 400)
  assert.deepEqual(ollama.json, { error: message })
  assert.match(ollama.json.error, /request\s*\((\d+)\s*tokens\)\s*exceeds\s*the\s*available\s*context\s*size\s*\((\d+)\s*tokens\)/i)
  const openai = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('long'), stream: true })
  assert.equal(openai.status, 400)
  assert.deepEqual(openai.json, { error: { message, type: 'invalid_request_error', param: null, code: 'context_length_exceeded' } })
  // From another device the code comes without llama-server's status.
  mesh.script = [{ error: { message, code: 'ERR_CONTEXT' } }]
  assert.equal((await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('long') })).status, 400)
})

test('an answer cut short by the token limit says length in both shapes', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = [...HELLO, { final: { ...FINAL, finish_reason: 'length' } }]
  const ollama = ndjson((await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi'), options: { num_predict: 2 } })).text)
  assert.equal(ollama.at(-1).done_reason, 'length')
  const openai = (await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), max_tokens: 2 })).json
  assert.equal(openai.choices[0].finish_reason, 'length')
  assert.deepEqual(mesh.calls.map((c) => c.body.max_tokens), [2, 2])
})

// OpenAI's SSE.

test('/v1/chat/completions streams OpenAI chunks, the finish, usage and [DONE]', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = TOOLS
  const res = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('Weather?'), stream: true, stream_options: { include_usage: true } })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/event-stream/)
  assert.equal(res.headers['cache-control'], 'no-cache')
  assert.equal(res.headers['x-peer-llm-route'], ROUTE_HEADER)
  // Only data lines: Copilot reads every other line as data too.
  assert.ok(res.text.split('\n').every((l) => l === '' || l.startsWith('data: ')))
  assert.ok(res.text.endsWith('data: [DONE]\n\n'))
  const { chunks, done } = openaiStream(res.text)
  assert.ok(done)
  const id = chunks[0].id
  assert.match(id, /^chatcmpl-/)
  for (const c of chunks) {
    assert.equal(c.id, id)
    assert.equal(c.object, 'chat.completion.chunk')
    assert.equal(c.model, 'qwen3.5:0.8b')
    assert.ok(Number.isInteger(c.created))
    assert.equal(typeof c.system_fingerprint, 'string')
  }
  const choices = chunks.filter((c) => c.choices.length).map((c) => c.choices[0])
  assert.deepEqual(choices[0], { index: 0, delta: { role: 'assistant', content: '' }, logprobs: null, finish_reason: null })
  assert.deepEqual(choices.slice(1, 4).map((c) => c.delta), [{ reasoning_content: 'Let me' }, { reasoning_content: ' check' }, { content: 'Checking' }])
  // A call's first fragment has its id, type, name and an arguments string.
  assert.deepEqual(choices.slice(4, 7).map((c) => c.delta.tool_calls), [
    [{ index: 0, id: 'xK9dP2', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } }],
    [{ index: 0, function: { arguments: 'ty": "Tokyo"}' } }],
    [{ index: 1, id: 'Lm3', type: 'function', function: { name: 'get_time', arguments: '' } }]
  ])
  assert.deepEqual(gather(chunks), [
    { id: 'xK9dP2', name: 'get_weather', arguments: '{"city": "Tokyo"}' },
    { id: 'Lm3', name: 'get_time', arguments: '' }
  ])
  assert.deepEqual(choices.at(-1), { index: 0, delta: {}, logprobs: null, finish_reason: 'tool_calls' })
  // The usage chunk comes after the finish, with no choices.
  const usage = chunks.at(-1)
  assert.deepEqual(usage.choices, [])
  assert.deepEqual(usage.usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })
})

test('/v1/chat/completions sends usage only when asked', async (t) => {
  const { url } = await start(t)
  const res = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  const { chunks, done } = openaiStream(res.text)
  assert.ok(done)
  assert.ok(chunks.every((c) => c.choices.length === 1 && c.usage === undefined))
  assert.equal(chunks.map((c) => c.choices[0].delta.content ?? '').join(''), 'Hello there')
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop')
})

test('/v1/chat/completions without stream answers with one chat.completion', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = TOOLS
  // No stream on /v1 means no stream.
  const res = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('Weather?') })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^application\/json/)
  assert.equal(res.headers['x-peer-llm-route'], ROUTE_HEADER)
  const body = res.json
  assert.equal(body.object, 'chat.completion')
  assert.match(body.id, /^chatcmpl-/)
  assert.equal(body.model, 'qwen3.5:0.8b')
  assert.ok(Number.isInteger(body.created))
  assert.deepEqual(body.choices, [{
    index: 0,
    message: {
      role: 'assistant',
      content: 'Checking',
      reasoning_content: 'Let me check',
      tool_calls: [
        { id: 'xK9dP2', type: 'function', function: { name: 'get_weather', arguments: '{"city": "Tokyo"}' } },
        { id: 'Lm3', type: 'function', function: { name: 'get_time', arguments: '{}' } }
      ]
    },
    logprobs: null,
    finish_reason: 'tool_calls'
  }])
  assert.deepEqual(body.usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })

  // Only calls: content is null, as OpenAI sends it.
  mesh.script = TOOLS.filter((s) => !s.delta?.content)
  const onlyCalls = (await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('Weather?') })).json
  assert.equal(onlyCalls.choices[0].message.content, null)
  mesh.script = null
  const plainText = (await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi') })).json
  assert.deepEqual(plainText.choices[0].message, { role: 'assistant', content: 'Hello there' })
  assert.equal(plainText.choices[0].finish_reason, 'stop')
})

test('OpenAI errors: a real status before the stream, an error event during it', async (t) => {
  const { url, mesh } = await start(t)
  const unknown = await post(url, '/v1/chat/completions', { model: 'gpt-4o', messages: user('hi'), stream: true })
  assert.equal(unknown.status, 404)
  assert.deepEqual(unknown.json, { error: { message: "model 'gpt-4o' not found", type: 'not_found_error', param: null, code: null } })

  mesh.script = [{ error: { message: 'No connected device can run that model alone', code: 'ERR_NO_ROUTE' } }]
  const before = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  assert.equal(before.status, 503)
  assert.match(before.headers['content-type'], /^application\/json/)
  assert.deepEqual(before.json, { error: { message: 'No connected device can run that model alone', type: 'server_error', param: null, code: null } })

  mesh.script = [...HELLO, { error: { message: 'The answer from llama.cpp broke off', code: 'ERR_ENGINE' } }]
  const during = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  assert.equal(during.status, 200)
  assert.throws(() => openaiStream(during.text), (err) => {
    assert.equal(err.message, 'The answer from llama.cpp broke off')
    assert.deepEqual(err.error, { message: 'The answer from llama.cpp broke off', type: 'server_error', param: null, code: null })
    assert.deepEqual(err.chunks.map((c) => c.choices[0].delta.content), ['', 'Hello', ' there'])
    return true
  })
  assert.ok(during.text.endsWith('data: [DONE]\n\n'))

  mesh.script = null
  const bad = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: [] })
  assert.equal(bad.status, 400)
  assert.deepEqual(bad.json, { error: { message: 'A chat needs messages', type: 'invalid_request_error', param: null, code: null } })
})

test('a Copilot request reaches the mesh clean', async (t) => {
  // openAIEndpoint.ts: no max_tokens, include_usage, tools that may lack
  // parameters, extra copilot_* keys, and an empty bearer key.
  const { url, mesh } = await start(t)
  const res = await post(url, '/v1/chat/completions', {
    model: 'qwen3.5:0.8b',
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.1,
    n: 1,
    tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file' } }],
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: 'You are Copilot.', copilot_cache_control: { type: 'ephemeral' } },
      { role: 'user', content: [{ type: 'text', text: 'Open main.js' }], copilot_references: [] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"main.js"}' } }] },
      { role: 'tool', tool_call_id: 'tc1', content: 'console.log(1)' }
    ]
  }, { Authorization: 'Bearer ', 'Content-Type': 'application/json' })
  assert.equal(res.status, 200)
  const { chunks } = openaiStream(res.text)
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })
  const { body } = mesh.calls[0]
  assert.deepEqual(body.tools, [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } } }])
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.max_tokens, 32768)
  assert.equal(body.temperature, 0.1)
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'You are Copilot.' },
    { role: 'user', content: [{ type: 'text', text: 'Open main.js' }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"main.js"}' } }] },
    { role: 'tool', content: 'console.log(1)', tool_call_id: 'tc1' }
  ])
})

test('reasoning effort and token limits reach the mesh as llama-server takes them', async (t) => {
  const { url, mesh } = await start(t)
  for (const effort of ['none', 'low', 'max']) await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), reasoning_effort: effort })
  await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), reasoning: { effort: 'medium' } })
  await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), max_completion_tokens: 50 })
  await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), max_tokens: -1 })
  const [none, low, max, medium, limited, unlimited] = mesh.calls.map((c) => c.body)
  assert.deepEqual(none.chat_template_kwargs, { enable_thinking: false })
  assert.equal(none.reasoning_effort, undefined)
  assert.equal(low.reasoning_effort, 'low')
  assert.equal(max.reasoning_effort, 'high')
  assert.equal(medium.reasoning_effort, 'medium')
  assert.equal(limited.max_tokens, 50)
  assert.equal(unlimited.max_tokens, 32768)
})

test('more than one choice is refused, not quietly answered with one', async (t) => {
  const { url, mesh } = await start(t)
  for (const route of ['/v1/chat/completions', '/v1/completions']) {
    const body = route.endsWith('chat/completions') ? { model: 'qwen3.5:0.8b', messages: user('hi') } : { model: 'qwen3.5:0.8b', prompt: 'hi' }
    for (const n of [2, 0, '2']) {
      const res = await post(url, route, { ...body, n })
      assert.equal(res.status, 400, `${route} n=${n}`)
      assert.equal(res.json.error.message, 'Only one choice is supported: n must be 1')
    }
    assert.equal((await post(url, route, { ...body, n: 1 })).status, 200)
    assert.equal((await post(url, route, { ...body, n: null })).status, 200)
  }
  assert.equal(mesh.calls.length, 4)
})

test('/v1/completions streams text_completion chunks and answers whole without stream', async (t) => {
  const { url, mesh } = await start(t)
  const res = await post(url, '/v1/completions', { model: 'qwen3.5:0.8b', prompt: ['Once'], stream: true, stream_options: { include_usage: true } })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^text\/event-stream/)
  const { chunks, done } = openaiStream(res.text)
  assert.ok(done)
  assert.ok(chunks.every((c) => c.object === 'text_completion' && /^cmpl-/.test(c.id)))
  assert.deepEqual(chunks.filter((c) => c.choices.length).map((c) => [c.choices[0].text, c.choices[0].finish_reason]), [['Hello', null], [' there', null], ['', 'stop']])
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })
  assert.equal(mesh.calls[0].kind, 'completion')
  assert.deepEqual(mesh.calls[0].body, { prompt: 'Once', max_tokens: 32768 })

  mesh.script = [...HELLO, { final: { ...FINAL, finish_reason: 'length' } }]
  const whole = await post(url, '/v1/completions', { model: 'qwen3.5:0.8b', prompt: 'Once', max_tokens: 2 })
  assert.equal(whole.json.object, 'text_completion')
  assert.deepEqual(whole.json.choices, [{ text: 'Hello there', index: 0, logprobs: null, finish_reason: 'length' }])
  assert.deepEqual(whole.json.usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })
  assert.equal(mesh.calls[1].body.max_tokens, 2)

  const many = await post(url, '/v1/completions', { model: 'qwen3.5:0.8b', prompt: ['a', 'b'] })
  assert.equal(many.status, 400)
  assert.equal(many.json.error.message, 'Only one text prompt is supported')
  const suffix = await post(url, '/v1/completions', { model: 'qwen3.5:0.8b', prompt: 'a', suffix: 'b' })
  assert.equal(suffix.status, 400)
  assert.deepEqual(suffix.json, { error: { message: 'suffix is not supported', type: 'invalid_request_error', param: null, code: null } })
  assert.equal(mesh.calls.length, 2)
})

test('an answer kept to go out whole stops at MAX_ANSWER, and a stream keeps nothing', async (t) => {
  const { url, mesh } = await start(t)
  const piece = 'x'.repeat(1024 * 1024)
  const pieces = Math.floor(MAX_ANSWER / piece.length) + 2
  // Past any token limit, as only a peer that misbehaves would send.
  const flood = (delta) => function * () {
    for (let i = 0; i < pieces; i++) yield { delta: delta(i) }
  }
  const tooLong = 'The answer is too long to put together'
  mesh.script = flood(() => ({ content: piece }))
  const ollama = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: false })
  assert.equal(ollama.status, 502)
  assert.deepEqual(ollama.json, { error: tooLong })
  const openai = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(openai.status, 502)
  assert.deepEqual(openai.json, { error: { message: tooLong, type: 'server_error', param: null, code: null } })
  assert.equal((await post(url, '/v1/completions', { model: 'qwen3.5:0.8b', prompt: 'hi' })).status, 502)
  assert.equal((await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: 'hi', stream: false })).status, 502)
  // Ollama's tool calls go out whole, so a stream keeps those.
  mesh.script = flood((i) => ({ tool_calls: [i ? { index: 0, function: { arguments: piece } } : { index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: piece } }] }))
  const calls = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(calls.status, 502)
  assert.deepEqual(calls.json, { error: tooLong })
  // Each one stopped its mesh request.
  assert.equal(mesh.active, 0)

  // Streamed text passes on whole, however long.
  mesh.script = flood(() => ({ content: piece }))
  const sse = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  assert.equal(sse.status, 200)
  const { chunks, done } = openaiStream(sse.text)
  assert.ok(done)
  assert.equal(chunks.reduce((n, c) => n + (c.choices[0]?.delta?.content?.length || 0), 0), pieces * piece.length)
  const lines = ndjson((await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })).text)
  finalLine(lines.at(-1))
  assert.equal(lines.reduce((n, l) => n + l.message.content.length, 0), pieces * piece.length)
  // So do an OpenAI stream's tool call fragments.
  mesh.script = flood((i) => ({ tool_calls: [i ? { index: 0, function: { arguments: piece } } : { index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: piece } }] }))
  const fragments = openaiStream((await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })).text)
  assert.equal(gather(fragments.chunks)[0].arguments.length, pieces * piece.length)
})

test('stream lines escape what Python ends lines at, as Ollama does', async (t) => {
  // U+0085, U+2028 and U+2029, which JSON leaves as they are.
  const odd = String.fromCharCode(0x85, 0x2028, 0x2029)
  const { url, mesh } = await start(t)
  mesh.script = [{ delta: { reasoning_content: 'a' + odd } }, { delta: { content: 'b' + odd + 'c' } }]
  const ollama = (await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })).text
  const sse = (await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })).text
  for (const raw of [ollama, sse]) assert.ok(![...odd].some((c) => raw.includes(c)))
  // ollama-python puts every line httpx gives it through json.loads.
  const lines = pythonLines(ollama).map((l) => JSON.parse(l))
  assert.deepEqual(lines, ndjson(ollama))
  assert.equal(lines.map((l) => l.message.content).join(''), 'b' + odd + 'c')
  assert.equal(lines.map((l) => l.message.thinking ?? '').join(''), 'a' + odd)
  const { chunks } = openaiStream(sse)
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join(''), 'b' + odd + 'c')
})

test('no model named runs this device\'s own, and none at all is a 404', async (t) => {
  const { url, mesh } = await start(t)
  assert.equal((await post(url, '/v1/chat/completions', { messages: user('hi') })).status, 200)
  assert.equal(mesh.calls[0].model, QWEN.id)
  const empty = await start(t, {}, new FakeMesh({ models: [] }))
  const none = await post(empty.url, '/api/chat', { messages: user('hi') })
  assert.equal(none.status, 404)
  assert.deepEqual(none.json, { error: 'No model to run: download one or connect a device that has one' })
})

// Keepalive and clients that leave.

test('a slow first token gets SSE ping comments, which clients skip', async (t) => {
  const { url, mesh } = await start(t, { pingInterval: 20 })
  mesh.script = [{ wait: 200 }, ...HELLO]
  const res = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  assert.equal(res.status, 200)
  assert.ok(res.text.startsWith(': ping\n\n'), res.text.slice(0, 40))
  const { chunks, done } = openaiStream(res.text)
  assert.ok(done)
  assert.equal(chunks.map((c) => c.choices[0].delta.content ?? '').join(''), 'Hello there')
  // Four quiet intervals in, the headers went with the first ping, before
  // the route was known.
  assert.equal(res.headers['x-peer-llm-route'], undefined)
})

test('a first token that comes within four ping intervals, as a split model loads, brings the route header', async (t) => {
  const { url, mesh } = await start(t, { pingInterval: 20 })
  // Two and a half intervals: before, a ping sent the headers at the first.
  mesh.script = [{ wait: 50 }, ...HELLO]
  const sse = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  assert.equal(sse.headers['x-peer-llm-route'], ROUTE_HEADER)
  assert.ok(!sse.text.includes(': ping'), sse.text.slice(0, 40))
  assert.equal(openaiStream(sse.text).chunks.map((c) => c.choices[0].delta.content ?? '').join(''), 'Hello there')
  const nd = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  assert.equal(nd.headers['x-peer-llm-route'], ROUTE_HEADER)

  // A request that waits for room may wait long: its pings start at once.
  mesh.script = [{ waiting: { reason: 'memory', ahead: 1 } }, { wait: 60 }, ...HELLO]
  const waited = await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true })
  assert.ok(waited.text.startsWith(': ping\n\n'), waited.text.slice(0, 40))
  assert.equal(openaiStream(waited.text).chunks.map((c) => c.choices[0].delta.content ?? '').join(''), 'Hello there')
})

test('NDJSON never carries keepalive bytes, but its headers go out while the first token is slow', async (t) => {
  const { url, mesh } = await start(t, { pingInterval: 20 })
  mesh.script = [{ wait: 200 }, ...HELLO]
  const slow = await post(url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('hi') })
  // ndjson() fails on a blank or comment line.
  assert.deepEqual(ndjson(slow.text).map((l) => l.message.content), ['Hello', ' there', ''])

  mesh.script = [{ wait: Infinity }]
  const stream = open(url, { path: '/api/chat', body: { model: 'qwen3.5:0.8b', messages: user('hi') } })
  const response = await stream.response
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['content-type'], 'application/x-ndjson')
  assert.equal(stream.text(), '')
  assert.equal(mesh.active, 1)
  // Leaving before the first token stops the mesh request too.
  stream.req.destroy()
  await waitFor(() => mesh.active === 0)
  assert.equal(mesh.aborted, 1)
  assert.equal(mesh.calls.at(-1).signal.aborted, true)
})

test('a client that leaves mid-stream stops the mesh request', async (t) => {
  const { url, mesh } = await start(t)
  mesh.script = [{ delta: { content: 'Hello' } }, { wait: Infinity }]
  const stream = open(url, { path: '/v1/chat/completions', body: { model: 'qwen3.5:0.8b', messages: user('hi'), stream: true } })
  const response = await stream.response
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['x-peer-llm-route'], ROUTE_HEADER)
  await waitFor(() => stream.text().includes('Hello'))
  assert.equal(mesh.active, 1)
  stream.req.destroy()
  await waitFor(() => mesh.active === 0)
  assert.equal(mesh.aborted, 1)
  assert.equal(mesh.calls[0].signal.aborted, true)

  // And one that leaves while a whole answer is being put together.
  mesh.script = [{ delta: { content: 'Hello' } }, { wait: Infinity }]
  const whole = open(url, { path: '/api/chat', body: { model: 'qwen3.5:0.8b', messages: user('hi'), stream: false } })
  await waitFor(() => mesh.active === 1)
  whole.req.destroy()
  await waitFor(() => mesh.active === 0)
  assert.equal(mesh.aborted, 2)
  assert.equal(mesh.calls[1].signal.aborted, true)

  // The API still answers.
  mesh.script = null
  assert.equal((await post(url, '/v1/chat/completions', { model: 'qwen3.5:0.8b', messages: user('hi') })).status, 200)
})

test('close() stops running requests, tells their clients, and frees the port', async (t) => {
  const mesh = new FakeMesh()
  const api = await createServer(mesh, { port: 0 })
  mesh.script = (call) => call.body.messages[0].content === 'started'
    ? [{ delta: { content: 'Hi' } }, { wait: Infinity }]
    : [{ wait: Infinity }]
  const waiting = post(api.url, '/api/chat', { model: 'qwen3.5:0.8b', messages: user('waiting') })
  const started = open(api.url, { path: '/v1/chat/completions', body: { model: 'qwen3.5:0.8b', messages: user('started'), stream: true } })
  await started.response
  await waitFor(() => started.text().includes('Hi') && mesh.active === 2)
  // And one still sending its body: the server says 100 Continue once the
  // request is in, so close() begins while the body is on its way.
  const late = net.connect({ host: '127.0.0.1', port: api.port })
  const lateBody = JSON.stringify({ model: 'qwen3.5:0.8b', messages: user('late') })
  let heard = ''
  late.setEncoding('utf8')
  late.on('data', (d) => { heard += d })
  const lateGone = new Promise((resolve) => late.on('close', resolve))
  late.write(`POST /api/chat HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: 100-continue\r\nContent-Length: ${Buffer.byteLength(lateBody)}\r\n\r\n`)
  await waitFor(() => heard.includes('100 Continue'))

  const closing = api.close()
  late.write(lateBody)
  await closing
  const before = await waiting
  assert.equal(before.status, 503)
  assert.deepEqual(before.json, { error: 'The local API is shutting down' })
  await started.done
  assert.throws(() => openaiStream(started.text()), { message: 'The local API is shutting down' })
  assert.ok(started.text().endsWith('data: [DONE]\n\n'))
  // The late one never started, and heard why rather than being cut off.
  // Its connection closes with the answer, so close() need not wait for it.
  await lateGone
  assert.match(heard, /\r\n\r\nHTTP\/1\.1 503 /)
  assert.match(heard, /\r\nConnection: close\r\n/i)
  assert.ok(heard.endsWith('{"error":"The local API is shutting down"}'))
  assert.equal(mesh.calls.length, 2)
  assert.equal(mesh.active, 0)
  assert.equal(mesh.aborted, 2)
  // The port is free again.
  const again = await createServer(mesh, { port: api.port })
  await again.close()
})
