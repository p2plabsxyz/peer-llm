// A stand-in Mesh for the HTTP tests: models(), resolveModel(), chat() and
// complete() as the local API uses them. Each request plays a script of
// deltas, waits and errors, and records what it was asked and whether it was
// stopped. Bodies are checked with the mesh's own body rules, so a test sees
// what would reach llama.cpp. Below it, small clients that read responses
// the way Ollama and OpenAI clients do.

import http from 'node:http'
import net from 'node:net'
import { cleanChatBody, cleanCompletionBody } from '../../lib/body.js'

export const QWEN = Object.freeze({
  id: '57d1997790d1744fba5b40a7317df71ea5e2acee28c47e78f0cce39c0703f8cf',
  name: 'Qwen3.5-0.8B-Q4_0',
  alias: 'qwen3.5:0.8b',
  bytes: 563036064,
  layers: 24,
  arch: 'qwen35',
  quant: 'Q4_0',
  ctx: 262144,
  kv: 12288,
  addedAt: Date.parse('2026-11-02T09:00:00.000Z'),
  local: true,
  peers: []
})

// A model only another device has: adverts carry no alias.
export const LLAMA = Object.freeze({
  id: '9c1f2b6a0d4e8f7a3b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a',
  name: 'Llama 3.2 3B Instruct',
  bytes: 2019377696,
  layers: 28,
  arch: 'llama',
  quant: 'Q4_K_M',
  ctx: 131072,
  kv: 114688,
  local: false,
  peers: [{ id: 'e'.repeat(64), name: 'Laptop', scope: 'private' }]
})

// The name the mesh gives LLAMA (capabilities.js modelAlias).
export const LLAMA_ALIAS = 'llama-3.2-3b-instruct:q4_k_m'

export const ROUTE = Object.freeze({
  mode: 'pipeline',
  executor: 'a'.repeat(64),
  executorName: 'Studio',
  local: true,
  stages: [{ id: 'a'.repeat(64), name: 'Studio', layers: 12 }, { id: 'e'.repeat(64), name: 'Laptop', layers: 12 }]
})

export const FINAL = Object.freeze({
  finish_reason: 'stop',
  usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  timings: { prompt_n: 9, prompt_ms: 12.5, predicted_n: 2, predicted_ms: 30.25, predicted_per_second: 66.1 }
})

// What llama-server sends for "Hello there": the role, then the text.
export const HELLO = Object.freeze([
  { delta: { role: 'assistant' } },
  { delta: { content: 'Hello' } },
  { delta: { content: ' there' } }
])

// The limits Mesh._cleanBody uses with no limits configured.
const LIMITS = { maxTokens: 32768, defaultMaxTokens: 2048 }

// What Mesh.models() keeps of a model (modelInfo in lib/mesh.js) and adds to
// it. A field past these, such as the store's addedAt or a parameter count,
// reaches the API only when a test names it in `extra`, the way a mesh that
// passed it on would.
const MESH_FIELDS = ['id', 'name', 'alias', 'bytes', 'layers', 'arch', 'quant', 'ctx', 'kv', 'active', 'local', 'vision', 'visionBytes']

function stopped () {
  const err = new Error('Stopped')
  err.code = 'ERR_ABORTED'
  return err
}

export class FakeMesh {
  constructor ({ models = [QWEN, LLAMA], contextLength = 8192, extra = [] } = {}) {
    this.list = models
    this.fields = [...MESH_FIELDS, ...extra]
    this.schedulerOpts = { contextLength }
    this.route = ROUTE
    // Steps: { delta }, { wait: ms | Infinity }, { error: { message, code } },
    // { final }. Or a function of the call that returns them.
    this.script = null
    this.calls = []
    this.aborted = 0
    this.active = 0
  }

  models () {
    return this.list.map((m) => {
      const out = {}
      for (const k of this.fields) if (m[k] !== undefined) out[k] = m[k]
      out.peers = [...(m.peers || [])]
      return out
    })
  }

  resolveModel (ref) {
    const all = this.models()
    if (!ref) return all.find((m) => m.local) || all[0] || null
    const want = typeof ref === 'string' ? ref : ref.id || ref.name
    return all.find((m) => m.id === want) ||
      all.find((m) => m.name === want) ||
      all.find((m) => m.alias === want) ||
      all.find((m) => want.length >= 8 && m.id.startsWith(want)) ||
      null
  }

  chat (request, opts) {
    return this._run('chat', request, opts)
  }

  complete (request, opts) {
    return this._run('completion', request, opts)
  }

  // Like Mesh: the body is cleaned before anything runs, the route comes as
  // an empty delta just before the first one, and the final result is the
  // generator's return value.
  async * _run (kind, request, { signal } = {}) {
    const call = { kind, ...request, input: request.body, body: null, signal }
    this.calls.push(call)
    if (signal?.aborted) throw stopped()
    call.body = kind === 'completion' ? cleanCompletionBody(request.body, LIMITS) : cleanChatBody(request.body, LIMITS)
    const steps = typeof this.script === 'function' ? this.script(call) : (this.script || HELLO)
    this.active++
    let routed = false
    try {
      for (const step of steps) {
        if (signal?.aborted) throw stopped()
        if ('wait' in step) {
          await this._wait(step.wait, signal)
        } else if ('waiting' in step) {
          yield { delta: {}, waiting: step.waiting }
        } else if (step.error) {
          throw Object.assign(new Error(step.error.message), step.error)
        } else if (step.delta) {
          if (!routed) {
            routed = true
            yield { delta: {}, route: this.route }
          }
          yield { delta: step.delta }
        } else if (step.final) {
          return { ...step.final, route: this.route }
        }
      }
      return { ...FINAL, route: this.route }
    } finally {
      this.active--
    }
  }

  _wait (ms, signal) {
    return new Promise((resolve, reject) => {
      let timer = null
      const onabort = () => {
        clearTimeout(timer)
        this.aborted++
        reject(stopped())
      }
      if (signal?.aborted) {
        onabort()
        return
      }
      signal?.addEventListener('abort', onabort, { once: true })
      if (ms !== Infinity) {
        timer = setTimeout(() => {
          signal?.removeEventListener('abort', onabort)
          resolve()
        }, ms)
      }
    })
  }
}

// URL hostnames keep the brackets of an IPv6 address; sockets want it bare.
function hostOf (url) {
  return url.hostname.replace(/^\[(.*)\]$/, '$1')
}

// One request with any headers, Host included (fetch picks its own Host).
// Resolves with the status, headers and body text, and the JSON when it is.
export function request (base, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(base)
    const data = body === undefined ? null : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
    const req = http.request({
      host: hostOf(url),
      port: url.port,
      method,
      path,
      agent: false,
      headers: { ...(data === null ? {} : { 'Content-Length': Buffer.byteLength(data) }), ...headers }
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(data === null ? undefined : data)
  })
}

// Starts a request and hands back the response as it arrives, for tests
// that read part of a stream and then leave. `text()` is what came so far;
// `done` settles when the response ends or the connection goes.
export function open (base, { method = 'POST', path, headers = {}, body }) {
  const url = new URL(base)
  const data = JSON.stringify(body)
  const req = http.request({
    host: hostOf(url),
    port: url.port,
    method,
    path,
    agent: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers }
  })
  let received = ''
  let finish = null
  const done = new Promise((resolve) => { finish = resolve })
  const response = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk) => { received += chunk })
      res.on('end', finish)
      res.on('close', finish)
      res.on('error', finish)
      resolve(res)
    })
    req.on('error', (err) => {
      finish()
      reject(err)
    })
  })
  // A test that leaves before the answer does not wait for it.
  response.catch(() => {})
  req.end(data)
  return { req, response, done, text: () => received }
}

// Bytes straight onto a socket, for requests no HTTP client would send.
// Resolves with everything the server wrote before it closed.
export function raw (base, bytes, { endAfter = true } = {}) {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostOf(url), port: Number(url.port) })
    const chunks = []
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('error', (err) => {
      // A server that answers and closes while bytes are still going out
      // resets the connection; what it said is still here.
      if (chunks.length) resolve(Buffer.concat(chunks).toString('utf8'))
      else reject(err)
    })
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('connect', () => {
      socket.write(bytes)
      if (endAfter) socket.end()
    })
  })
}

// NDJSON as ollama-js, ollama-python and Zed read it: every line is one JSON
// object, and a blank line is an error (Zed and ollama-python parse each).
export function ndjson (text) {
  if (!text.endsWith('\n')) throw new Error('NDJSON must end with a newline')
  return text.slice(0, -1).split('\n').map((line) => {
    if (!line.trim()) throw new Error('blank NDJSON line')
    return JSON.parse(line)
  })
}

// Server-sent events the way the OpenAI SDKs decode them: comment lines are
// skipped, data lines join, a blank line ends an event.
export function sseEvents (text) {
  const events = []
  let data = []
  let event = null
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '') {
      if (data.length || event) events.push({ event, data: data.join('\n') })
      data = []
      event = null
      continue
    }
    if (line.startsWith(':')) continue
    const i = line.indexOf(':')
    const field = i === -1 ? line : line.slice(0, i)
    let value = i === -1 ? '' : line.slice(i + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') data.push(value)
    else if (field === 'event') event = value
  }
  return events
}

// The OpenAI SDK stream: [DONE] ends it, and an event whose data has `error`
// throws, as APIError does.
export function openaiStream (text) {
  const chunks = []
  let done = false
  for (const sse of sseEvents(text)) {
    if (done) continue
    if (sse.data.startsWith('[DONE]')) {
      done = true
      continue
    }
    const data = JSON.parse(sse.data)
    if (data && data.error) {
      const err = new Error(data.error.message)
      err.error = data.error
      err.chunks = chunks
      throw err
    }
    chunks.push(data)
  }
  return { chunks, done }
}

export async function waitFor (check, { timeout = 3000, interval = 10 } = {}) {
  const until = Date.now() + timeout
  while (!check()) {
    if (Date.now() > until) throw new Error('Timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}
