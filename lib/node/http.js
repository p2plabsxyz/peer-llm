// The local API: Ollama's and OpenAI's HTTP shapes over a Mesh, so editors,
// chat apps and SDKs that speak either one can use the mesh the way they use
// a local Ollama. Field names and types follow what those clients parse; the
// strict ones (Zed, Cline, Roo) drop a whole list over one wrong type.
//
// It listens on loopback only. A browser page gets in only from an allowed
// origin, and a page that sends none is caught by Sec-Fetch-Site
// (pageWithoutOrigin). The Host check stops DNS-rebinding pages, which the
// browser counts as same-origin.

import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { modelAlias } from '../capabilities.js'
import { isAuto, AUTO } from '../routing.js'
import { planError, aliasOrder } from '../mesh.js'
import { splitThinking } from '../think.js'

export const DEFAULT_PORT = 11435
// Copilot wants 0.6.4 or later, and Open WebUI parses dotted integers.
export const OLLAMA_VERSION = '0.18.3'
export const MAX_BODY = 32 * 1024 * 1024
// /api/show and /api/pull only name a model. They are not counted against
// the requests at once, so a large body there would be memory for nothing.
const SMALL_BODY = 64 * 1024
// The most text one answer may keep here, where it goes out whole: without
// stream, and Ollama's tool calls. No real answer comes near it, but a peer
// can send past any token limit. Streamed text passes on and is not kept.
export const MAX_ANSWER = 32 * 1024 * 1024

const MAX_IN_FLIGHT = 16
const PING_INTERVAL = 15_000
// Until the answer starts, a stream sends nothing, so its headers can carry
// where it runs (X-Peer-LLM-Route): a split model that loads for most of a
// minute still names its devices. After this many ping intervals with no
// first token, or once the mesh says the request waits for room, the headers
// go out without it, for clients that stop waiting for headers, and an SSE
// stream gets its pings. NDJSON never carries keepalive bytes (Zed and
// ollama-python parse every line).
const HEADERS_AFTER = 4
const KEEP_ALIVE = 5 * 60_000
const FOREVER = 100 * 365 * 24 * 3600_000
// Ollama and OpenAI clients that set no limit expect the answer to run until
// the model stops. The mesh still holds it to its own maximum.
const NO_LIMIT = 1_000_000
const MAX_CALLS = 128
const FINGERPRINT = 'fp_peer_llm'

const GET = ['GET', 'HEAD']
const POST = ['POST']
const ROUTES = {
  '/': { methods: GET, open: true, run: 'root' },
  '/health': { methods: GET, open: true, run: 'health' },
  '/api/version': { methods: GET, run: 'version' },
  '/api/tags': { methods: GET, run: 'tags' },
  '/api/ps': { methods: GET, run: 'ps' },
  '/api/show': { methods: POST, body: SMALL_BODY, run: 'show' },
  '/api/pull': { methods: POST, body: SMALL_BODY, run: 'pull' },
  '/api/chat': { methods: POST, body: true, heavy: true, run: 'ollamaChat' },
  '/api/generate': { methods: POST, body: true, heavy: true, run: 'ollamaGenerate' },
  '/api/embed': { methods: POST, run: 'embeddings' },
  '/api/embeddings': { methods: POST, run: 'embeddings' },
  '/api/experimental/model-recommendations': { methods: GET, run: 'recommendations' },
  '/v1/models': { methods: GET, run: 'openaiModels' },
  '/v1/chat/completions': { methods: POST, body: true, heavy: true, run: 'openaiChat' },
  '/v1/completions': { methods: POST, body: true, heavy: true, run: 'openaiComplete' },
  '/v1/embeddings': { methods: POST, run: 'embeddings' }
}
const MODEL_ROUTE = { methods: GET, run: 'openaiModel' }

// Ollama's CORS lists, plus x-api-key for the optional key.
const ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS'
const ALLOW_HEADERS = [
  'Authorization', 'Content-Type', 'User-Agent', 'Accept', 'X-Requested-With', 'X-Api-Key', 'OpenAI-Beta',
  'x-stainless-arch', 'x-stainless-async', 'x-stainless-custom-poll-interval', 'x-stainless-helper-method',
  'x-stainless-lang', 'x-stainless-os', 'x-stainless-package-version', 'x-stainless-poll-helper',
  'x-stainless-retry-count', 'x-stainless-runtime', 'x-stainless-runtime-version', 'x-stainless-timeout'
].join(', ')

// Pages from loopback servers and desktop app webviews may call the API.
// File pages and the P2P schemes PeerSky renders hold other people's code,
// so they never may, even when listed.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/
const APP_ORIGIN = /^(vscode-webview|vscode-file|app|tauri):\/\/[^/]*$/
const NEVER_ORIGIN = /^(null$|(file|hyper|hypercore|dat|ipfs|ipns|bt|bittorrent|webtorrent|magnet|hs|web3|pubsub|pear|ssb|data|blob):)/
// One loopback server answers to all of these names, so an origin denied
// under one of them is denied under the others too.
const LOOPBACK_ORIGIN = /^(https?:\/\/)(localhost|[a-z0-9.-]+\.localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(?=:|$)/

// llama-server's message for a prompt longer than the context. The Ollama
// VS Code extension matches it to retry, so it goes out as it came.
const CONTEXT_OVERFLOW = /exceeds the available context size/i

// Mesh error codes as HTTP statuses. A request too large to send to another
// device is the request's own doing, so clients should not retry it.
const STATUS = {
  ERR_BAD_REQUEST: 400,
  ERR_CONTEXT: 400,
  ERR_TOO_LARGE: 413,
  ERR_ABORTED: 503,
  ERR_BUSY: 503,
  ERR_NO_ROUTE: 503,
  ERR_NO_MODEL: 503,
  ERR_NO_ENGINE: 503,
  ERR_NOT_SERVING: 503,
  ERR_NOT_CONNECTED: 502,
  ERR_PEER_GONE: 502,
  ERR_CLOSED: 502,
  ERR_FAILED: 502,
  ERR_TOO_LONG: 502,
  ERR_STAGE_UNREACHABLE: 502,
  ERR_STAGE_REFUSED: 502,
  ERR_STAGE_ENDED: 502,
  ERR_STAGE_FAILED: 502,
  ERR_STAGE_CRASHED: 502,
  ERR_ENGINE_MISMATCH: 502,
  ERR_RPC_UNREACHABLE: 502,
  ERR_RPC_TIMEOUT: 502,
  ERR_RPC_PROTOCOL: 502,
  ERR_TIMEOUT: 504
}

// Plan causes that refuse a request with images (lib/mesh.js planError).
const VISION_CAUSES = new Set(['no-vision', 'vision'])

const OPENAI_TYPES = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  405: 'invalid_request_error',
  413: 'invalid_request_error',
  429: 'rate_limit_error',
  501: 'not_supported_error'
}

// No GGUF field says whether a model thinks. These families do; a wrong
// guess only shows a thinking switch in the client.
const THINKING = /qwen3|qwq|deepseek-?r1|gpt-?oss|magistral|smollm3|glm-?4\.[5-9]|glm4moe|exaone-?deep|think|reason/i
const IMAGE_MAGIC = [['/9j/', 'jpeg'], ['iVBORw0KGgo', 'png'], ['R0lGOD', 'gif'], ['UklGR', 'webp']]
const OLLAMA_OPTIONS = ['temperature', 'top_p', 'top_k', 'min_p', 'seed', 'repeat_penalty', 'presence_penalty', 'frequency_penalty', 'stop']
const DURATION_UNITS = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 }
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'
const LINE_BREAKS = new RegExp('[' + String.fromCharCode(0x85, 0x2028, 0x2029) + ']', 'g')

class HttpError extends Error {
  constructor (status, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

// opts:
//   host, port     loopback only; port 0 picks a free one
//   origins        more origins that may call it, * for any run of characters
//   denyOrigins    origins that never may, such as a loopback server that
//                  shows untrusted pages
//   apiKey         when set, every route but / and /health needs it
//   contextLength  the context models are served with (number or fn(model))
//   log            log(line), or an object with warn and error like console
//   maxBody, concurrency, pingInterval
// Rejects when the port is taken (EADDRINUSE), so the app can pick another.
export async function createServer (mesh, opts = {}) {
  if (!mesh || typeof mesh.models !== 'function' || typeof mesh.chat !== 'function' || typeof mesh.complete !== 'function') {
    throw new TypeError('createServer needs a Mesh')
  }
  const { host = '127.0.0.1', port = DEFAULT_PORT } = opts
  if (!loopbackName(host)) {
    const err = new Error(`The local API only listens on loopback, not ${host}`)
    err.code = 'ERR_NOT_LOOPBACK'
    throw err
  }
  const api = new LocalAPI(mesh, opts)
  const server = http.createServer((req, res) => {
    api.handle(req, res).catch((err) => {
      api.log('error', messageOf(err))
      res.destroy()
    })
  })
  // Slow senders lose the connection; a long answer does not, since these
  // only count until the request is in.
  server.headersTimeout = 20_000
  server.requestTimeout = 120_000
  server.keepAliveTimeout = 5_000
  server.timeout = 0

  await listen(server, port, host)
  // Once listening, an error such as accept() running out of file
  // descriptors would end the whole app if nothing listened for it.
  server.on('error', (err) => api.log('error', messageOf(err)))
  const address = server.address()
  if (!loopbackName(address.address)) {
    server.close()
    const err = new Error(`${host} is not a loopback address here`)
    err.code = 'ERR_NOT_LOOPBACK'
    throw err
  }
  const name = address.address.includes(':') ? `[${address.address}]` : address.address
  return {
    port: address.port,
    url: `http://${name}:${address.port}`,
    close: () => api.close(server)
  }
}

class LocalAPI {
  constructor (mesh, opts) {
    this.mesh = mesh
    this.contextLength = opts.contextLength ?? null
    this.log = logger(opts.log)
    this.maxBody = opts.maxBody || MAX_BODY
    this.concurrency = opts.concurrency || MAX_IN_FLIGHT
    this.pingInterval = opts.pingInterval || PING_INTERVAL
    this.allowOrigin = originCheck(opts.origins || [], opts.denyOrigins || [])
    this.keyOk = keyCheck(opts.apiKey)
    this.startedAt = Date.now()
    this.inFlight = 0
    this.active = new Map() // AbortController -> response, per running mesh request
    this.loaded = new Map() // model id -> when /api/ps stops listing it
    this.closing = null
  }

  async handle (req, res) {
    const path = pathOf(req.url)
    const family = path === '/v1' || path.startsWith('/v1/') ? 'openai' : 'ollama'
    try {
      res.setHeader('Vary', 'Origin')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      // No browser keeps an answer, which a page could read from its cache
      // later (fetch's cache: 'force-cache') with no request to judge.
      res.setHeader('Cache-Control', 'no-store')
      if (!allowedHost(req.headers.host)) throw new HttpError(403, 'Forbidden: the Host header must name this machine')
      const origin = req.headers.origin
      if (origin !== undefined) {
        if (!this.allowOrigin(origin)) throw new HttpError(403, 'Forbidden: this origin may not use the local API')
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Access-Control-Expose-Headers', 'X-Peer-LLM-Route')
      } else if (pageWithoutOrigin(req.headers['sec-fetch-site'])) {
        throw new HttpError(403, 'Forbidden: a page with no origin may not use the local API')
      }
      if (req.method === 'OPTIONS') return preflight(req, res, origin)

      const route = Object.hasOwn(ROUTES, path) ? ROUTES[path] : path.startsWith('/v1/models/') ? MODEL_ROUTE : null
      if (this.keyOk && !route?.open && !this.keyOk(req)) throw new HttpError(401, 'Invalid API key')
      if (!route) throw new HttpError(404, family === 'openai' ? `Unknown request URL: ${req.method} ${short(path)}` : '404 page not found')
      if (!route.methods.includes(req.method)) {
        res.setHeader('Allow', route.methods.join(', '))
        throw new HttpError(405, 'Method not allowed')
      }
      if (this.closing) throw new HttpError(503, 'The local API is shutting down')
      if (route.heavy) {
        if (this.inFlight >= this.concurrency) {
          res.setHeader('Retry-After', '1')
          throw new HttpError(429, 'Too many requests at once, try again shortly')
        }
        this.inFlight++
        res.once('close', () => { this.inFlight-- })
      }
      const body = route.body ? await readJSON(req, route.body === true ? this.maxBody : Math.min(route.body, this.maxBody)) : null
      await this[route.run](body, req, res, path)
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy()
        return
      }
      const status = statusOf(err)
      if (status === 500) this.log('error', `${req.method} ${short(path)}: ${messageOf(err)}`)
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer')
      // The rest of a body that is too large is not read, and a connection
      // kept open would hold up close().
      if (status === 413 || this.closing) res.setHeader('Connection', 'close')
      sendJSON(res, status, errorBody(family, status, messageOf(err)))
    }
  }

  close (server) {
    if (this.closing) return this.closing
    this.closing = (async () => {
      const closed = new Promise((resolve) => server.close(() => resolve()))
      server.closeIdleConnections()
      // Stopped requests get a moment to say why, until their last bytes are
      // out, and connections a moment to finish. Then what is left is cut.
      const stopping = new HttpError(503, 'The local API is shutting down')
      const said = [...this.active.values()].map((res) => res.writableFinished || res.destroyed
        ? null
        : new Promise((resolve) => { res.once('finish', resolve); res.once('close', resolve) }))
      for (const controller of this.active.keys()) controller.abort(stopping)
      const grace = new AbortController()
      const until = sleep(1000, null, { signal: grace.signal }).catch(() => {})
      await Promise.race([Promise.all(said), until])
      server.closeIdleConnections()
      await Promise.race([closed, until])
      grace.abort()
      server.closeAllConnections()
      await closed
    })()
    return this.closing
  }

  // Models.

  list () {
    return catalog(this.mesh)
  }

  // "auto" names no file: the mesh picks a model for each request (see
  // choose). Its context is the longest any model is served with, since a
  // long request goes to a model it fits.
  find (name, list = this.list()) {
    if (isAuto(name)) return list.length ? { auto: true, alias: AUTO, entry: { id: AUTO, name: AUTO, ctx: list.reduce((most, m) => Math.max(most, this.served(m.entry)), 0) } } : null
    return findModel(this.mesh, list, name)
  }

  pick (name) {
    const m = this.find(name)
    if (m) return m
    // One of the person's devices has it but lends nothing now: say which
    // and why.
    const idle = this.idle(name)
    if (idle) throw new HttpError(404, idle)
    if (name === undefined || name === null || name === '' || isAuto(name)) throw new HttpError(404, 'No model to run: download one or connect a device that has one')
    throw new HttpError(404, `model '${short(name)}' not found`)
  }

  idle (name) {
    if (typeof this.mesh.plan !== 'function') return null
    try {
      const plan = this.mesh.plan({ model: name === undefined || name === null || name === '' ? AUTO : name })
      return plan?.cause === 'not-lending' ? planError(plan) : null
    } catch {
      return null
    }
  }

  // Model "auto": the mesh picks the model for this request's task, and the
  // answer names the model that runs it. When the mesh cannot pick one, the
  // request goes to it as "auto" and it says why. The request goes to the
  // mesh as "auto" either way (see run), so a device that fails before it
  // answers can hand it to another model.
  choose (m, kind, body) {
    if (!m.auto || typeof this.mesh.plan !== 'function') return m
    const request = { model: AUTO, kind, body }
    if (Number.isInteger(this.contextLength) && this.contextLength > 0) request.contextLength = this.contextLength
    let plan = null
    try {
      plan = this.mesh.plan(request)
    } catch {}
    const id = plan?.ok ? plan.model?.id : null
    return (id && this.list().find((x) => x.entry.id === id)) || m
  }

  // The context a model is served with, never more than it was trained on.
  served (entry) {
    let ctx = typeof this.contextLength === 'function' ? this.contextLength(entry) : this.contextLength
    if (!Number.isInteger(ctx) || ctx <= 0) ctx = this.mesh.schedulerOpts?.contextLength
    if (!Number.isInteger(ctx) || ctx <= 0) ctx = 8192
    return Number.isInteger(entry.ctx) && entry.ctx > 0 ? Math.min(ctx, entry.ctx) : ctx
  }

  // When the model came to this device; a peer's model has no such time.
  // One that is no date (past year 275760) would fail every model list.
  modified (entry) {
    const value = entry.modified ?? entry.addedAt
    const t = typeof value === 'number' ? value : Date.parse(value || '')
    return Number.isFinite(t) && t > 0 && t <= 8.64e15 ? t : this.startedAt
  }

  // /api/ps lists the models this API ran lately, for as long as their
  // keep_alive says.
  touch (m, keepAlive) {
    const ms = keepAliveMs(keepAlive)
    if (ms <= 0) this.loaded.delete(m.entry.id)
    else this.loaded.set(m.entry.id, Date.now() + ms)
  }

  tagEntry (m) {
    return {
      name: m.alias,
      model: m.alias,
      modified_at: new Date(this.modified(m.entry)).toISOString(),
      size: sizeOf(m.entry),
      digest: digestOf(m.entry),
      details: { ...details(m), context_length: this.served(m.entry) },
      capabilities: capabilities(m)
    }
  }

  // Routes. Each gets the parsed body (POST routes) and may throw HttpError.

  root (body, req, res) {
    sendText(res, 'Ollama is running')
  }

  health (body, req, res) {
    sendJSON(res, 200, { status: 'ok' })
  }

  version (body, req, res) {
    sendJSON(res, 200, { version: OLLAMA_VERSION })
  }

  tags (body, req, res) {
    sendJSON(res, 200, { models: this.list().map((m) => this.tagEntry(m)) })
  }

  ps (body, req, res) {
    const now = Date.now()
    const models = []
    for (const m of this.list()) {
      const expires = this.loaded.get(m.entry.id)
      if (!expires) continue
      if (expires <= now) {
        this.loaded.delete(m.entry.id)
        continue
      }
      const size = sizeOf(m.entry)
      models.push({
        name: m.alias,
        model: m.alias,
        size,
        digest: digestOf(m.entry),
        details: details(m),
        expires_at: new Date(expires).toISOString(),
        size_vram: size,
        context_length: this.served(m.entry)
      })
    }
    models.sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))
    sendJSON(res, 200, { models })
  }

  show (body, req, res) {
    const name = text(body.model) ? body.model : body.name
    if (!text(name)) throw new HttpError(400, 'model is required')
    const m = this.find(name)
    if (!m) throw new HttpError(404, `model '${short(name)}' not found`)
    const d = details(m)
    const ctx = this.served(m.entry)
    // Copilot and Zed read the context from "<arch>.context_length", and
    // Copilot names the model after general.basename, so that stays out.
    const info = { [`${d.family}.context_length`]: ctx, 'general.architecture': d.family }
    if (Number.isFinite(m.entry.parameters) && m.entry.parameters > 0) info['general.parameter_count'] = Math.round(m.entry.parameters)
    const caps = capabilities(m)
    const out = {
      modelfile: `# Served by peer-llm\nFROM ${m.alias}\nPARAMETER num_ctx ${ctx}\n`,
      parameters: `num_ctx ${ctx}`,
      // No .Suffix: Continue would send fill-in-the-middle requests, and
      // /api/generate has no suffix support yet.
      template: '{{ .Prompt }}',
      details: d,
      model_info: info,
      capabilities: caps,
      modified_at: new Date(this.modified(m.entry)).toISOString()
    }
    if (caps.includes('thinking')) out.thinking = { values: [false, true], default: true }
    sendJSON(res, 200, out)
  }

  // Nothing to download: a model is there when some device in the mesh has it.
  pull (body, req, res) {
    const name = text(body.model) ? body.model : body.name
    if (!text(name)) throw new HttpError(400, 'model is required')
    if (!this.find(name)) throw new HttpError(404, `model '${short(name)}' not found`)
    if (body.stream === false) return sendJSON(res, 200, { status: 'success' })
    const line = JSON.stringify({ status: 'success' }) + '\n'
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/x-ndjson')
    res.setHeader('Content-Length', Buffer.byteLength(line))
    res.end(line)
  }

  embeddings () {
    throw new HttpError(501, 'Embeddings are not supported yet')
  }

  // The Ollama VS Code extension asks; there are none to give.
  recommendations (body, req, res) {
    sendJSON(res, 200, { recommendations: [] })
  }

  async ollamaChat (body, req, res) {
    const named = this.pick(body.model)
    if (body.messages === undefined || body.messages === null || (Array.isArray(body.messages) && body.messages.length === 0)) {
      return sendJSON(res, 200, this.load(named, body, { message: { role: 'assistant', content: '' } }))
    }
    const chat = { ...ollamaFields(body), messages: chatMessages(body.messages), tools: chatTools(body.tools) }
    const m = this.choose(named, 'chat', chat)
    const stream = body.stream !== false
    await this.run(res, { family: 'ollama', kind: 'chat', m, auto: named.auto, body: chat, out: (alias) => ollamaOut({ alias, stream }), keepAlive: body.keep_alive })
  }

  async ollamaGenerate (body, req, res) {
    const named = this.pick(body.model)
    const raw = body.raw === true
    if (raw && (text(body.system) || text(body.template) || (Array.isArray(body.context) && body.context.length))) {
      throw new HttpError(400, 'raw mode does not support template, system, or context')
    }
    if (text(body.suffix)) throw new HttpError(400, `"${named.alias}" does not support insert`)
    const images = Array.isArray(body.images) ? body.images : []
    if (!text(body.prompt) && !images.length) return sendJSON(res, 200, this.load(named, body, { response: '' }))

    let kind = 'completion'
    let request = { ...ollamaFields(body), prompt: body.prompt }
    if (!raw) {
      // Without raw the prompt is one user turn under the model's own template.
      const messages = []
      if (text(body.system)) messages.push({ role: 'system', content: body.system })
      messages.push({ role: 'user', content: typeof body.prompt === 'string' ? body.prompt : '', images })
      kind = 'chat'
      request = { ...ollamaFields(body), messages: chatMessages(messages) }
    }
    const m = this.choose(named, kind, request)
    const stream = body.stream !== false
    await this.run(res, { family: 'ollama', kind, m, auto: named.auto, body: request, out: (alias) => ollamaOut({ alias, stream, generate: true }), keepAlive: body.keep_alive })
  }

  // An empty Ollama request loads a model, or with keep_alive 0 unloads it.
  // Mesh models need no loading, so this only answers in kind.
  load (m, body, fields) {
    const unload = body.keep_alive !== undefined && keepAliveMs(body.keep_alive) === 0
    if (unload) this.loaded.delete(m.entry.id)
    return { model: m.alias, created_at: new Date().toISOString(), ...fields, done: true, done_reason: unload ? 'unload' : 'load' }
  }

  async openaiChat (body, req, res) {
    oneChoice(body)
    const named = this.pick(body.model)
    const chat = {
      ...body,
      messages: chatMessages(body.messages),
      tools: chatTools(body.tools),
      max_tokens: tokenLimit(body.max_tokens ?? body.max_completion_tokens)
    }
    const effort = body.reasoning_effort ?? (plain(body.reasoning) ? body.reasoning.effort : undefined)
    if (effort === 'none' && !plain(body.chat_template_kwargs)) chat.chat_template_kwargs = { enable_thinking: false }
    else if (effort === 'max') chat.reasoning_effort = 'high'
    else if (effort !== undefined) chat.reasoning_effort = effort
    const m = this.choose(named, 'chat', chat)
    const stream = body.stream === true
    const usage = body.stream_options?.include_usage === true
    await this.run(res, { family: 'openai', kind: 'chat', m, auto: named.auto, body: chat, out: (alias) => openaiChatOut({ alias, stream, usage }) })
  }

  async openaiComplete (body, req, res) {
    oneChoice(body)
    const named = this.pick(body.model)
    let prompt = body.prompt
    if (Array.isArray(prompt)) {
      if (prompt.length !== 1 || typeof prompt[0] !== 'string') throw new HttpError(400, 'Only one text prompt is supported')
      prompt = prompt[0]
    }
    if (text(body.suffix)) throw new HttpError(400, 'suffix is not supported')
    const completion = { ...body, prompt, max_tokens: tokenLimit(body.max_tokens) }
    const m = this.choose(named, 'completion', completion)
    const stream = body.stream === true
    const usage = body.stream_options?.include_usage === true
    await this.run(res, { family: 'openai', kind: 'completion', m, auto: named.auto, body: completion, out: (alias) => openaiCompletionOut({ alias, stream, usage }) })
  }

  // OpenAI clients pick from data[].id alone, so "auto" is listed last,
  // after the files, where it changes no client's first choice. /api/tags
  // keeps to real files: its strict clients want a size and a digest.
  openaiModels (body, req, res) {
    const list = this.list()
    const data = list.map((m) => this.modelObject(m))
    if (list.length) data.push(this.modelObject(this.find(AUTO, list)))
    sendJSON(res, 200, { object: 'list', data })
  }

  openaiModel (body, req, res, path) {
    let id = ''
    try { id = decodeURIComponent(path.slice('/v1/models/'.length)) } catch {}
    const m = id ? this.find(id) : null
    if (!m) throw new HttpError(404, `model '${short(id)}' not found`)
    sendJSON(res, 200, this.modelObject(m))
  }

  modelObject (m) {
    return { id: m.alias, object: 'model', created: Math.floor(this.modified(m.entry) / 1000), owned_by: 'peer-llm' }
  }

  // Runs one request on the mesh, which checks the body against its own
  // limits, and writes it out through the writer `out` makes for a model's
  // name, which knows the wire format. Headers wait for the first event, so
  // errors before it keep their real status and the route can go in a
  // header. With model "auto" the first event also says which model the
  // mesh runs, which the writer then names. A client that goes away stops
  // the mesh request.
  async run (res, { family, kind, m, auto = false, body, out: writer, keepAlive }) {
    // Its body was still coming in when close() began, so close() could not
    // stop it: it never starts.
    if (this.closing) throw new HttpError(503, 'The local API is shutting down')
    let out = writer(m.alias)
    const controller = new AbortController()
    this.active.set(controller, res)
    let gone = false
    const onclose = () => {
      if (res.writableFinished) return
      gone = true
      controller.abort()
    }
    res.on('close', onclose)

    let route = null
    let quiet = true
    const head = () => {
      if (res.headersSent) return
      res.statusCode = 200
      res.setHeader('Content-Type', out.type === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/x-ndjson')
      res.setHeader('Cache-Control', 'no-cache')
      if (route) res.setHeader('X-Peer-LLM-Route', routeHeader(route))
      res.flushHeaders()
    }
    const write = async (data) => {
      if (!data || res.destroyed || res.writableEnded) return
      head()
      quiet = false
      if (!res.write(data)) await drained(res)
    }

    let timer = null
    // The mesh said the request waits for room: it may wait long.
    let waits = false
    if (out.stream) {
      let ticks = 0
      timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) return
        ticks++
        if (!res.headersSent && !waits && ticks < HEADERS_AFTER) return
        // SSE clients skip comment lines, so a quiet stream says it is alive.
        if (out.type === 'sse' && quiet) {
          head()
          res.write(': ping\n\n')
        } else if (out.type === 'ndjson') {
          head()
        }
        quiet = true
      }, this.pingInterval)
    }

    let events = null
    try {
      const request = { model: auto ? AUTO : m.entry.id, body }
      // A context set here is the one the mesh plans and serves with.
      if (this.contextLength !== null) request.contextLength = this.served(m.entry)
      events = kind === 'chat'
        ? this.mesh.chat(request, { signal: controller.signal })
        : this.mesh.complete(request, { signal: controller.signal })
      let first = true
      let final = null
      for (;;) {
        const step = await events.next()
        if (gone) return
        if (step.done) {
          final = plain(step.value) ? step.value : {}
          break
        }
        const event = plain(step.value) ? step.value : {}
        // Waiting for room says nothing to these clients: the stream stays
        // quiet (SSE pings keep it alive) until the answer starts.
        if (event.waiting !== undefined) {
          if (event.waiting) waits = true
          continue
        }
        if (first) {
          first = false
          if (plain(event.route)) route = event.route
          const picked = auto ? route?.choice?.model?.id : null
          const other = picked && picked !== m.entry.id ? this.list().find((x) => x.entry.id === picked) : null
          if (other) {
            m = other
            out = writer(m.alias)
          }
          this.touch(m, keepAlive)
          await write(out.start())
        }
        if (plain(event.delta)) await write(out.delta(event.delta))
      }
      if (!route && plain(final.route)) route = final.route
      this.touch(m, keepAlive)
      if (out.stream) {
        await write(out.end(final))
        if (!res.writableEnded) res.end()
      } else {
        if (route) res.setHeader('X-Peer-LLM-Route', routeHeader(route))
        sendJSON(res, 200, out.end(final))
      }
    } catch (err) {
      if (gone) return
      const reason = controller.signal.reason instanceof HttpError ? controller.signal.reason : err
      const status = statusOf(reason)
      const message = messageOf(reason)
      if (status >= 500) this.log('warn', `${m.alias}: ${message}`)
      if (!res.headersSent) {
        sendJSON(res, status, errorBody(family, status, message))
      } else {
        await write(out.error(status, message))
        if (!res.writableEnded) res.end()
      }
    } finally {
      clearInterval(timer)
      res.off('close', onclose)
      this.active.delete(controller)
      // A request left early still runs its generator's cleanup.
      try {
        Promise.resolve(events?.return?.()).catch(() => {})
      } catch {}
    }
  }
}

// An answer kept whole, with thinking a device sent as answer text (in
// tags, or before a closing tag nothing opened) joined to its thinking
// (lib/think.js). The engine does this as an answer streams; a device on an
// older version does not, and text already streamed cannot be taken back.
function apart (content, thinking) {
  const split = splitThinking(content)
  if (!split.thinking) return { content, thinking }
  return { content: split.answer, thinking: thinking ? `${thinking}\n${split.thinking}` : split.thinking }
}

// Wire formats. Each `out` turns mesh deltas into the text of one response:
// start() at the first event, delta() for each delta, end() with the final
// result (the whole JSON body when not streaming), error() mid-stream.

function openaiChatOut ({ alias, stream, usage: withUsage }) {
  const id = 'chatcmpl-' + randomBytes(12).toString('hex')
  const created = Math.floor(Date.now() / 1000)
  const spend = answerBudget()
  // A stream passes the fragments on as they come; only a whole answer
  // keeps them.
  const calls = new ToolCalls(stream ? null : spend)
  let content = ''
  let reasoning = ''
  let started = false
  const chunk = (choices, extra) => sse({ id, object: 'chat.completion.chunk', created, model: alias, system_fingerprint: FINGERPRINT, choices, ...extra })
  const start = () => {
    started = true
    return stream ? chunk([{ index: 0, delta: { role: 'assistant', content: '' }, logprobs: null, finish_reason: null }]) : ''
  }
  return {
    stream,
    type: 'sse',
    start,
    delta (d) {
      const delta = {}
      if (text(d.reasoning_content)) delta.reasoning_content = d.reasoning_content
      if (text(d.content)) delta.content = d.content
      const fragments = calls.add(d.tool_calls)
      if (fragments.length) delta.tool_calls = fragments
      if (stream) return Object.keys(delta).length ? chunk([{ index: 0, delta, logprobs: null, finish_reason: null }]) : ''
      spend((delta.reasoning_content || '').length + (delta.content || '').length)
      reasoning += delta.reasoning_content || ''
      content += delta.content || ''
      return ''
    },
    end (final) {
      const finish = openaiFinish(final, calls.size > 0)
      const usage = usageOf(final)
      if (!stream) {
        // A whole answer: thinking that came as its text goes to its field.
        const split = apart(content, reasoning)
        const message = { role: 'assistant', content: split.content || (calls.size ? null : '') }
        if (split.thinking) message.reasoning_content = split.thinking
        if (calls.size) message.tool_calls = calls.list().map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }))
        return { id, object: 'chat.completion', created, model: alias, system_fingerprint: FINGERPRINT, choices: [{ index: 0, message, logprobs: null, finish_reason: finish }], usage }
      }
      // The OpenAI SDKs refuse a stream that never named the role.
      let out = started ? '' : start()
      out += chunk([{ index: 0, delta: {}, logprobs: null, finish_reason: finish }])
      if (withUsage) out += chunk([], { usage })
      return out + 'data: [DONE]\n\n'
    },
    error: (status, message) => sse(errorBody('openai', status, message)) + 'data: [DONE]\n\n'
  }
}

function openaiCompletionOut ({ alias, stream, usage: withUsage }) {
  const id = 'cmpl-' + randomBytes(12).toString('hex')
  const created = Math.floor(Date.now() / 1000)
  const spend = answerBudget()
  let all = ''
  const chunk = (choices, extra) => sse({ id, object: 'text_completion', created, model: alias, system_fingerprint: FINGERPRINT, choices, ...extra })
  return {
    stream,
    type: 'sse',
    start: () => '',
    delta (d) {
      if (!text(d.content)) return ''
      if (stream) return chunk([{ text: d.content, index: 0, logprobs: null, finish_reason: null }])
      spend(d.content.length)
      all += d.content
      return ''
    },
    end (final) {
      const finish = final.finish_reason === 'length' ? 'length' : 'stop'
      const usage = usageOf(final)
      if (!stream) {
        return { id, object: 'text_completion', created, model: alias, system_fingerprint: FINGERPRINT, choices: [{ text: all, index: 0, logprobs: null, finish_reason: finish }], usage }
      }
      let out = chunk([{ text: '', index: 0, logprobs: null, finish_reason: finish }])
      if (withUsage) out += chunk([], { usage })
      return out + 'data: [DONE]\n\n'
    },
    error: (status, message) => sse(errorBody('openai', status, message)) + 'data: [DONE]\n\n'
  }
}

// /api/chat lines carry `message`, /api/generate lines `response`. Every line
// has model, created_at and done, which Zed and Cline check on each one.
function ollamaOut ({ alias, stream, generate = false }) {
  const started = Date.now()
  const spend = answerBudget()
  // Tool calls go out whole, so they are kept even in a stream.
  const calls = new ToolCalls(spend)
  let firstAt = null
  let content = ''
  let thinking = ''
  const stamp = () => ({ model: alias, created_at: new Date().toISOString() })
  const part = (c, t) => {
    if (generate) return { ...stamp(), response: c, ...(t ? { thinking: t } : {}), done: false }
    return { ...stamp(), message: { role: 'assistant', content: c, ...(t ? { thinking: t } : {}) }, done: false }
  }
  const line = (obj) => wire(obj) + '\n'
  return {
    stream,
    type: 'ndjson',
    start () {
      firstAt = Date.now()
      return ''
    },
    delta (d) {
      const c = text(d.content) ? d.content : ''
      const t = text(d.reasoning_content) ? d.reasoning_content : ''
      calls.add(d.tool_calls)
      if (stream) return c || t ? line(part(c, t)) : ''
      spend(c.length + t.length)
      content += c
      thinking += t
      return ''
    },
    end (final) {
      const done = {
        done: true,
        done_reason: final.finish_reason === 'length' ? 'length' : 'stop',
        ...metrics(final, started, firstAt)
      }
      // A whole answer: thinking that came as its text goes to its field.
      if (!stream) ({ content, thinking } = apart(content, thinking))
      if (generate) {
        if (!stream) return { ...stamp(), response: content, ...(thinking ? { thinking } : {}), ...done }
        return line({ ...stamp(), response: '', ...done })
      }
      // Calls go out whole, once their last fragment is in: Ollama clients
      // want the arguments as an object, and an id in Ollama's own form.
      const toolCalls = calls.list().map((c, index) => ({ id: callId(), function: { index, name: c.name, arguments: callArguments(c.args) } }))
      if (!stream) {
        const message = { role: 'assistant', content }
        if (thinking) message.thinking = thinking
        if (toolCalls.length) message.tool_calls = toolCalls
        return { ...stamp(), message, ...done }
      }
      let out = ''
      for (const call of toolCalls) out += line({ ...stamp(), message: { role: 'assistant', content: '', tool_calls: [call] }, done: false })
      return out + line({ ...stamp(), message: { role: 'assistant', content: '' }, ...done })
    },
    error: (status, message) => line({ error: message })
  }
}

// Tool call fragments as llama-server streams them: by index, the id and
// name first and the arguments in pieces. `keep` is the answer's budget when
// the arguments are put together here, null when they only pass through.
class ToolCalls {
  constructor (keep = null) {
    this.calls = new Map()
    this.keep = keep
  }

  get size () {
    return this.calls.size
  }

  // Keeps the fragments and returns them cleaned. A call's first fragment
  // has its id, type, name and an arguments string, as OpenAI sends it.
  add (fragments) {
    const out = []
    if (!Array.isArray(fragments)) return out
    for (const f of fragments.slice(0, 32)) {
      if (!plain(f)) continue
      const fn = plain(f.function) ? f.function : {}
      const index = Number.isInteger(f.index) && f.index >= 0 && f.index < 1024
        ? f.index
        : text(f.id) ? this.calls.size : Math.max(0, this.calls.size - 1)
      let call = this.calls.get(index)
      const fragment = { index }
      const piece = {}
      if (!call) {
        if (this.calls.size >= MAX_CALLS) continue
        call = { id: text(f.id) ? f.id.slice(0, 128) : callId(), name: '', args: '' }
        this.calls.set(index, call)
        fragment.id = call.id
        fragment.type = 'function'
        piece.arguments = ''
      }
      if (text(fn.name) && !call.name) piece.name = call.name = fn.name.slice(0, 256)
      if (text(fn.arguments)) {
        if (this.keep) {
          this.keep(fn.arguments.length)
          call.args += fn.arguments
        }
        piece.arguments = fn.arguments
      }
      fragment.function = piece
      out.push(fragment)
    }
    return out
  }

  list () {
    return [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call)
  }
}

// Counts what an answer keeps, and stops it once that passes MAX_ANSWER.
function answerBudget () {
  let left = MAX_ANSWER
  return (n) => {
    left -= n
    if (left < 0) throw new HttpError(502, 'The answer is too long to put together')
  }
}

// Ollama's tool call ids: call_ and 8 characters from [a-z0-9].
function callId () {
  let id = 'call_'
  for (const b of randomBytes(8)) id += ID_CHARS[b % ID_CHARS.length]
  return id
}

// A model that wrote broken JSON gets empty arguments: the tool call then
// fails in the client, which tells the model, instead of the reply failing.
function callArguments (args) {
  if (!args.trim()) return {}
  try {
    const value = JSON.parse(args)
    return plain(value) ? value : {}
  } catch {
    return {}
  }
}

function openaiFinish (final, hadCalls) {
  if (final.finish_reason === 'length' || final.finish_reason === 'content_filter') return final.finish_reason
  return final.finish_reason === 'tool_calls' || hadCalls ? 'tool_calls' : 'stop'
}

function usageOf (final) {
  const usage = plain(final.usage) ? final.usage : {}
  const timings = plain(final.timings) ? final.timings : {}
  const count = (...values) => values.find((v) => Number.isInteger(v) && v >= 0) ?? 0
  const prompt = count(usage.prompt_tokens, timings.prompt_n)
  const completion = count(usage.completion_tokens, timings.predicted_n)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

// Ollama's metrics are integer nanoseconds. Load time is what passed before
// the first token less the prompt: routing, and loading on whichever device.
function metrics (final, started, firstAt) {
  const timings = plain(final.timings) ? final.timings : {}
  const usage = usageOf(final)
  const ns = (ms) => Number.isFinite(ms) ? Math.max(0, Math.round(ms * 1e6)) : 0
  const promptMs = Number.isFinite(timings.prompt_ms) ? timings.prompt_ms : 0
  return {
    total_duration: ns(Date.now() - started),
    load_duration: ns((firstAt ?? Date.now()) - started - promptMs),
    prompt_eval_count: usage.prompt_tokens,
    prompt_eval_duration: ns(promptMs),
    eval_count: usage.completion_tokens,
    eval_duration: ns(timings.predicted_ms)
  }
}

// Requests in. The mesh keeps only the fields it knows, so these only turn
// Ollama's shapes into OpenAI's.

// Messages in either shape become OpenAI messages. Ollama sends tool call
// arguments as objects and images as bare base64, and Zed and Cline answer a
// tool by its name, not by the call's id.
function chatMessages (messages) {
  if (!Array.isArray(messages)) return messages
  const calls = []
  // The calls of the latest assistant message. A tool result without a
  // known id answers one of these, never a call an earlier turn left open.
  let turn = []
  return messages.map((m) => {
    if (!plain(m)) return m
    const role = typeof m.role === 'string' ? m.role.toLowerCase() : m.role
    const out = { ...m, role: role === 'developer' ? 'system' : role }
    if (Array.isArray(m.images) && m.images.length) {
      const parts = typeof m.content === 'string' ? (m.content ? [{ type: 'text', text: m.content }] : []) : Array.isArray(m.content) ? [...m.content] : []
      for (const image of m.images.slice(0, 16)) parts.push({ type: 'image_url', image_url: { url: imageURL(image) } })
      out.content = parts
    }
    if (out.role === 'assistant') {
      turn = []
      if (text(m.thinking) && !text(m.reasoning_content)) out.reasoning_content = m.thinking
      if (Array.isArray(m.tool_calls)) {
        out.tool_calls = m.tool_calls.filter(plain).map((call) => {
          const fn = plain(call.function) ? call.function : {}
          const id = text(call.id) ? call.id : callId()
          const name = typeof fn.name === 'string' ? fn.name : ''
          const entry = { id, name, answered: false }
          calls.push(entry)
          turn.push(entry)
          const args = typeof fn.arguments === 'string' ? fn.arguments : jsonText(fn.arguments ?? {}, '{}')
          return { id, type: 'function', function: { name, arguments: args } }
        })
      }
    }
    if (out.role === 'tool') {
      // By the call's id when it is one of the calls above, else the first
      // call not yet answered, of that name when there is one.
      const name = text(m.tool_name) ? m.tool_name : text(m.name) ? m.name : null
      const call = calls.find((c) => text(m.tool_call_id) && c.id === m.tool_call_id) ||
        turn.find((c) => !c.answered && (name === null || c.name === name)) ||
        null
      if (call) {
        call.answered = true
        out.tool_call_id = call.id
      }
      if (name) out.name = name
    }
    return out
  })
}

// Every tool needs its type and parameters for llama-server; Copilot makes
// the same fix.
function chatTools (tools) {
  if (!Array.isArray(tools)) return tools
  return tools.map((t) => {
    if (!plain(t) || !plain(t.function)) return t
    const fn = plain(t.function.parameters) ? t.function : { ...t.function, parameters: { type: 'object', properties: {} } }
    return { ...t, type: 'function', function: fn }
  })
}

function imageURL (data) {
  if (typeof data !== 'string') throw new HttpError(400, 'Images must be base64 text')
  const b64 = data.replace(/\s+/g, '')
  if (b64.startsWith('data:')) return b64
  const type = IMAGE_MAGIC.find(([magic]) => b64.startsWith(magic))?.[1] || 'jpeg'
  return `data:image/${type};base64,${b64}`
}

// Ollama's options, format and think as OpenAI fields.
function ollamaFields (body) {
  const out = {}
  const options = plain(body.options) ? body.options : {}
  for (const k of OLLAMA_OPTIONS) if (options[k] !== undefined) out[k] = options[k]
  // -1 means until the model stops and -2 until the context fills, which is
  // what no limit does here too.
  out.max_tokens = tokenLimit(options.num_predict)
  if (body.format === 'json') out.response_format = { type: 'json_object' }
  else if (plain(body.format)) out.response_format = { type: 'json_schema', json_schema: { name: 'response', schema: body.format } }
  const think = body.think
  if (typeof think === 'boolean') {
    out.chat_template_kwargs = { enable_thinking: think }
  } else if (['low', 'medium', 'high', 'max'].includes(think)) {
    out.chat_template_kwargs = { enable_thinking: true }
    out.reasoning_effort = think === 'max' ? 'high' : think
  } else if (think !== undefined && think !== null) {
    throw new HttpError(400, `invalid think value: ${short(jsonText(think, typeof think))} (must be "high", "medium", "low", "max", true, or false)`)
  }
  return out
}

// One answer per request: an app that asked for more would otherwise get
// one and not know why.
function oneChoice (body) {
  if (body.n !== undefined && body.n !== null && body.n !== 1) throw new HttpError(400, 'Only one choice is supported: n must be 1')
}

function tokenLimit (n) {
  return Number.isInteger(n) && n > 0 ? n : NO_LIMIT
}

// Ollama's keep_alive: seconds as a number, or a Go duration such as "5m".
// Negative means forever, and so does anything longer: /api/ps writes the
// expiry as a date, and past year 275760 there is no date to write.
function keepAliveMs (value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 0 ? FOREVER : Math.min(value * 1000, FOREVER)
  if (typeof value !== 'string' || !value.trim()) return KEEP_ALIVE
  const s = value.trim()
  if (/^-?\d+(\.\d+)?$/.test(s)) return keepAliveMs(Number(s))
  const m = /^(-?)((?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+)$/.exec(s)
  if (!m) return KEEP_ALIVE
  if (m[1]) return FOREVER
  let ms = 0
  for (const [, n, unit] of m[2].matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g)) ms += Number(n) * DURATION_UNITS[unit]
  return Math.min(ms, FOREVER)
}

function readBody (req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) {
      reject(new HttpError(413, 'The request body is too large'))
      return
    }
    const chunks = []
    let size = 0
    let over = false
    req.on('data', (chunk) => {
      if (over) return
      size += chunk.length
      if (size <= limit) {
        chunks.push(chunk)
        return
      }
      over = true
      chunks.length = 0
      reject(new HttpError(413, 'The request body is too large'))
    })
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)) })
    // A client that leaves halfway is its own doing, not a server error.
    const cut = () => reject(new HttpError(400, 'The request body did not arrive whole'))
    req.on('error', cut)
    req.on('close', () => { if (!req.complete) cut() })
  })
}

// JSON whatever the Content-Type: Ollama's docs use curl -d, which sends a
// form type.
async function readJSON (req, limit) {
  let source = (await readBody(req, limit)).toString('utf8')
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1)
  if (!source.trim()) throw new HttpError(400, 'missing request body')
  let body
  try {
    body = JSON.parse(source)
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON')
  }
  if (!plain(body)) throw new HttpError(400, 'The request body must be a JSON object')
  return body
}

// Clients join a base URL and a path, so `//api/tags` and `/api/tags/` come in.
function pathOf (url = '/') {
  let path = url.split(/[?#]/)[0]
  if (/^https?:\/\//i.test(path)) path = path.replace(/^https?:\/\/[^/]*/i, '')
  path = path.replace(/\/{2,}/g, '/')
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  return path || '/'
}

// Models out.

// Every model the mesh can reach, each with the one name clients use for it:
// the alias the mesh gives it. Two different files with one alias: the
// first keeps it (aliasOrder: this device's, then the person's own
// devices', then by id), the others get their id's
// start added. Peers name their own models, so a name made that way can be
// taken too; then a count follows until it is free. Names match in any case,
// so they are unique in any case.
function catalog (mesh) {
  const entries = (mesh.models() || []).filter((m) => plain(m) && text(m.id))
  const order = [...entries].sort(aliasOrder)
  // "auto" is the mesh's pick, never a file's name.
  const taken = new Set([AUTO])
  const aliases = new Map()
  for (const entry of order) {
    const base = text(entry.alias) && entry.alias.trim() ? entry.alias.trim() : modelAlias(entry.name || '', entry.quant)
    let alias = base
    for (let n = 1; taken.has(alias.toLowerCase()); n++) {
      alias = base + (base.includes(':') ? '-' : ':') + entry.id.slice(0, 8) + (n > 1 ? '-' + n : '')
    }
    taken.add(alias.toLowerCase())
    aliases.set(entry.id, alias)
  }
  return entries.map((entry) => ({ entry, alias: aliases.get(entry.id) }))
}

// By alias as listed, in any case, with or without ":latest", by family
// when one model has it, then whatever the mesh resolves (id, name, id
// prefix). No name at all means this device's first model, else any.
function findModel (mesh, list, want) {
  if (want === undefined || want === null || want === '') return list.find((m) => m.entry.local) || list[0] || null
  if (typeof want !== 'string') return null
  const name = want.trim()
  const lower = name.toLowerCase()
  const bare = lower.endsWith(':latest') ? lower.slice(0, -':latest'.length) : lower
  const hit = list.find((m) => m.alias === name) ||
    list.find((m) => m.alias.toLowerCase() === lower) ||
    list.find((m) => m.alias.toLowerCase() === bare || m.alias.toLowerCase() === bare + ':latest')
  if (hit) return hit
  if (!bare.includes(':')) {
    const family = list.filter((m) => m.alias.toLowerCase().split(':')[0] === bare)
    if (family.length === 1) return family[0]
  }
  const entry = typeof mesh.resolveModel === 'function' ? mesh.resolveModel(name) : null
  return entry ? list.find((m) => m.entry.id === entry.id) || null : null
}

function details ({ entry, alias }) {
  const family = text(entry.arch) ? entry.arch : alias.split(':')[0]
  return {
    parent_model: '',
    format: 'gguf',
    family,
    families: [family],
    parameter_size: parameterSize(entry),
    quantization_level: text(entry.quant) ? entry.quant : ''
  }
}

// llama-server applies chat templates with Jinja, which gives every model
// tool calls. A model with a vision projector reads images, which apps
// written for Ollama look for to offer attachments.
function capabilities ({ entry, alias }) {
  const caps = ['completion', 'tools']
  if (entry.vision === true) caps.push('vision')
  if (THINKING.test(`${entry.name || ''} ${entry.arch || ''} ${alias}`)) caps.push('thinking')
  return caps
}

// "0.8B" and the like, as Ollama shows it: from the parameter count when
// known, else from the name.
function parameterSize (entry) {
  const n = entry.parameters
  if (Number.isFinite(n) && n > 0) {
    const fixed = (v, digits) => Number.isInteger(v) ? String(v) : v.toFixed(digits)
    if (n >= 1e9) return fixed(n / 1e9, 1) + 'B'
    if (n >= 1e6) return fixed(n / 1e6, 2) + 'M'
    if (n >= 1e3) return Math.round(n / 1e3) + 'K'
    return String(Math.round(n))
  }
  const m = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*([bm])(?![a-z0-9])/i.exec(entry.name || '')
  return m ? m[1] + m[2].toUpperCase() : ''
}

function sizeOf (entry) {
  return Number.isFinite(entry.bytes) && entry.bytes > 0 ? Math.round(entry.bytes) : 0
}

// Model ids are the sha256 of the file. Anything else is hashed into that
// shape: the ollama CLI cuts the digest to 12 characters, and Zed wants it.
function digestOf (entry) {
  return /^[0-9a-f]{64}$/.test(entry.id) ? entry.id : createHash('sha256').update(String(entry.id)).digest('hex')
}

// Security.

function loopbackIP (host) {
  if (host.startsWith('::ffff:')) host = host.slice(7)
  if (host === '::1') return true
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  return !!m && m.slice(1).every((n) => Number(n) <= 255)
}

function loopbackName (host) {
  return host === 'localhost' || (typeof host === 'string' && loopbackIP(host))
}

// The Host header must name this machine: a loopback address, localhost or a
// name under it, or the name Docker Desktop gives the host (Open WebUI in a
// container). A DNS-rebinding page sends its own name and gets 403. An
// address such as 0.0.0.0 is no name a page could rebind, so it may come too.
function allowedHost (value) {
  // Browsers always send Host; old HTTP/1.0 tools may not.
  if (value === undefined) return true
  if (typeof value !== 'string' || value.length > 255) return false
  let host = value.trim().toLowerCase()
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end < 0 || !/^(:\d{1,5})?$/.test(host.slice(end + 1))) return false
    const ip = host.slice(1, end)
    return ip === '::' || loopbackIP(ip)
  }
  const m = /^([^:]+)(?::\d{1,5})?$/.exec(host)
  if (!m) return false
  host = m[1].replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || host === 'host.docker.internal' || host === '0.0.0.0' || loopbackIP(host)
}

// Listed origins may use * for any run of characters, as in
// chrome-extension://*. Denied ones win, so an app can shut out its own
// loopback servers that show untrusted pages, under any loopback name.
function originCheck (allow, deny) {
  const usable = (list) => (Array.isArray(list) ? list : []).map((o) => typeof o === 'string' ? o.trim().toLowerCase() : '').filter(Boolean)
  const pattern = (origin) => new RegExp('^' + origin.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  const sameHost = (origin) => origin.replace(LOOPBACK_ORIGIN, '$1127.0.0.1')
  const allowed = usable(allow).filter((o) => !NEVER_ORIGIN.test(o)).map(pattern)
  const denied = usable(deny).flatMap((o) => [pattern(o), pattern(sameHost(o))])
  return (value) => {
    const origin = String(value).trim().toLowerCase()
    if (!origin || NEVER_ORIGIN.test(origin)) return false
    if (denied.some((re) => re.test(origin) || re.test(sameHost(origin)))) return false
    return LOCAL_ORIGIN.test(origin) || APP_ORIGIN.test(origin) || allowed.some((re) => re.test(origin))
  }
}

// A browser does not always say which page a request comes from: a local
// file in an Electron app sends no Origin, as its file privileges skip CORS,
// and reads the answer. But a browser sends Sec-Fetch-Site to localhost and
// loopback addresses, and programs do not (Node's fetch sends only
// Sec-Fetch-Mode). So with no origin, a browser gets in only for an address
// the person typed (none) or this server's own page (same-origin; it serves
// none). To 0.0.0.0 and [::] a browser sends neither header, so an app must
// keep its own pages from those.
function pageWithoutOrigin (site) {
  if (site === undefined) return false
  const value = String(site).trim().toLowerCase()
  return value !== 'none' && value !== 'same-origin'
}

function preflight (req, res, origin) {
  res.statusCode = 204
  if (origin !== undefined && req.headers['access-control-request-method']) {
    res.setHeader('Access-Control-Allow-Methods', ALLOW_METHODS)
    res.setHeader('Access-Control-Allow-Headers', ALLOW_HEADERS)
    res.setHeader('Access-Control-Max-Age', '43200')
  } else {
    res.setHeader('Allow', ALLOW_METHODS)
  }
  res.end()
}

// The optional key, as a bearer token or x-api-key. Both sides are hashed
// first, so the comparison takes the same time whatever the key's length.
function keyCheck (apiKey) {
  if (apiKey === null || apiKey === undefined || apiKey === '') return null
  if (typeof apiKey !== 'string') throw new TypeError('apiKey must be a string')
  const digest = (s) => createHash('sha256').update(s).digest()
  const want = digest(apiKey)
  return (req) => {
    const given = []
    const auth = req.headers.authorization
    const bearer = typeof auth === 'string' ? /^Bearer\s+(\S.*)$/i.exec(auth.trim()) : null
    if (bearer) given.push(bearer[1].trim())
    if (typeof req.headers['x-api-key'] === 'string') given.push(req.headers['x-api-key'].trim())
    let ok = false
    for (const key of given) if (timingSafeEqual(digest(key), want)) ok = true
    return ok
  }
}

// Responses.

// Engine errors carry llama-server's status. Only a bad request and a model
// still loading mean the same to a client; anything else from there is the
// engine's own problem.
function statusOf (err) {
  if (err instanceof HttpError) return err.status
  if (err?.code === 'ERR_ENGINE' && (err.status === 400 || err.status === 503)) return err.status
  // Pictures for a model that does not read them (or, with auto, when none
  // in reach does) fail the same way every time: the request's own doing,
  // not a device that may free up, so clients should not retry it.
  if (err?.code === 'ERR_NO_ROUTE' && VISION_CAUSES.has(err.plan?.cause)) return 400
  if (STATUS[err?.code]) return STATUS[err.code]
  if (CONTEXT_OVERFLOW.test(err?.message || '')) return 400
  return 500
}

function messageOf (err) {
  return typeof err?.message === 'string' && err.message ? err.message : 'The request failed'
}

function errorBody (family, status, message) {
  if (family === 'ollama') return { error: message }
  const code = CONTEXT_OVERFLOW.test(message) ? 'context_length_exceeded' : null
  return { error: { message, type: OPENAI_TYPES[status] || 'server_error', param: null, code } }
}

// Executor, mode and stage count as JSON. A device names itself, so the name
// loses control characters and length, and anything past ASCII is escaped:
// header values are bytes.
function routeHeader (route) {
  // eslint-disable-next-line no-control-regex
  const name = typeof route.executorName === 'string' ? route.executorName.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 48) : ''
  const mode = typeof route.mode === 'string' && /^[a-z-]{1,16}$/.test(route.mode) ? route.mode : ''
  const stages = Array.isArray(route.stages) ? Math.min(route.stages.length, 9999) : 0
  return JSON.stringify({ executor: name, mode, stages })
    .replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

function sendJSON (res, status, body) {
  const data = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(data))
  res.end(data)
}

function sendText (res, body) {
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

function sse (obj) {
  return 'data: ' + wire(obj) + '\n\n'
}

// One value of a stream as JSON. Python's str.splitlines() also ends a line
// at U+0085, U+2028 and U+2029, which JSON leaves as they are, and httpx
// reads lines with it: ollama-python and LangChain would get half a line.
// Ollama's Go encoder escapes the last two.
function wire (obj) {
  return JSON.stringify(obj).replace(LINE_BREAKS, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

function drained (res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.on('drain', done)
    res.on('close', done)
  })
}

function listen (server, port, host) {
  return new Promise((resolve, reject) => {
    const onerror = (err) => {
      server.off('listening', onlistening)
      reject(err)
    }
    const onlistening = () => {
      server.off('error', onerror)
      resolve()
    }
    server.once('error', onerror)
    server.once('listening', onlistening)
    server.listen(port, host)
  })
}

// log(line) like the engine's and the model store's, or an object with warn
// and error like console. Never a prompt: only routes and error messages.
function logger (log) {
  const write = typeof log === 'function'
    ? (level, line) => log(line)
    : log && typeof log.warn === 'function' ? (level, line) => (log[level] || log.warn).call(log, line) : null
  return (level, message) => {
    if (!write) return
    try {
      write(level, `local API: ${message}`)
    } catch {}
  }
}

// A client's value as JSON text, or the fallback when it cannot be written:
// JSON.parse takes nesting deeper than JSON.stringify can go back through.
function jsonText (value, fallback) {
  try {
    return JSON.stringify(value) ?? fallback
  } catch {
    return fallback
  }
}

// What a client sent, cut short for an error message.
function short (value) {
  const s = String(value)
  return s.length > 200 ? s.slice(0, 200) + '...' : s
}

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function text (v) {
  return typeof v === 'string' && v.length > 0
}
