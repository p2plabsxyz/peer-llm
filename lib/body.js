// What a request may carry to another device's model. Only known
// OpenAI-style fields pass, each checked and bounded, so a peer cannot reach
// llama-server options such as file paths, slots or LoRA adapters, or send a
// request that ties a device up for an hour.

import b4a from 'b4a'

const ROLES = new Set(['system', 'user', 'assistant', 'tool'])
const MAX_MESSAGES = 512
const MAX_TEXT = 1024 * 1024
const MAX_IMAGE = 12 * 1024 * 1024
const MAX_TOTAL = 24 * 1024 * 1024
// A message with many pictures or files, one part each. Each part still
// counts against MAX_TOTAL, so this bounds only how many there are.
const MAX_PARTS = 256
const MAX_CALLS = 32
const MAX_ARGUMENTS = 256 * 1024
const MAX_STOP = 8
const MAX_TOOLS = 64
const MAX_TOOLS_BYTES = 128 * 1024
const MAX_SCHEMA_BYTES = 32 * 1024
// JSON schemas become grammars on the other device, by recursion: real ones
// nest a few levels, so a deeper one is refused before it gets there.
const MAX_DEPTH = 32
// llama.cpp checks every token against that grammar. A `pattern` is a
// regular expression it turns into grammar rules, and one of 49 bytes,
// "^(a?){1500}a{1500}$", keeps llama-server's sampler busy for good, so
// patterns are refused (and patternProperties, which hold them). Length and
// item bounds become one rule per step, and every value of a schema (an
// alternative, an enum entry) can be one more path checked against each
// token, so both are kept small.
const MAX_REPEAT = 256
const MAX_SCHEMA_VALUES = 256
const REPEATS = new Set(['minLength', 'maxLength', 'minItems', 'maxItems'])
const DEFAULT_MAX_TOKENS = 32768
// What llama.cpp reads. WebP it does not: the run would fail once the model
// had loaded. Padding only at the end: base64 readers do not agree on what
// follows an "=" in the middle, and the bytes checked here must be the
// bytes llama.cpp decodes.
const IMAGE_URL = /^data:image\/(png|jpeg|jpg|gif);base64,[A-Za-z0-9+/]+={0,2}$/
// llama.cpp decodes a picture whole before it makes it the size the model
// reads, three bytes a pixel and more while it works, and a file says its
// own size: a PNG of 140 KB that says 12000 x 12000 took 1.5 GB there. So a
// picture is at most MAX_PIXELS, a phone's largest photo and more, and the
// pictures of one request MAX_REQUEST_PIXELS together.
export const MAX_PIXELS = 64_000_000
export const MAX_REQUEST_PIXELS = 256_000_000

export class BodyError extends Error {
  constructor (message) {
    super(message)
    this.name = 'BodyError'
    this.code = 'ERR_BAD_REQUEST'
  }
}

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function num (v, min, max) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined
}

function int (v, min, max) {
  return Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : undefined
}

function jsonSize (v) {
  try { return JSON.stringify(v).length } catch { return Infinity }
}

function tooDeep (v, depth) {
  if (v === null || typeof v !== 'object') return false
  if (depth <= 0) return true
  for (const item of Object.values(v)) if (tooDeep(item, depth - 1)) return true
  return false
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function ascii (b, at, text) {
  if (at + text.length > b.byteLength) return false
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false
  return true
}

/**
 * { width, height } of a PNG, a JPEG or a GIF from its bytes, read the way
 * llama.cpp's reader (stb_image) reads them, so both see one size, or null
 * for anything else: another kind of file, whatever its name says, or one
 * that reader would refuse too.
 */
export function pictureSize (b) {
  const n = b?.byteLength
  if (!(n > 0)) return null
  const u16 = (at) => (at + 2 <= n ? (b[at] << 8) | b[at + 1] : -1)
  const u32 = (at) => (at + 4 <= n ? b[at] * 0x1000000 + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) : -1)
  if (n >= 8 && PNG.every((byte, i) => b[i] === byte)) {
    let at = 8
    // Apple's own PNGs put a chunk before the header.
    if (ascii(b, at + 4, 'CgBI')) at += 12 + u32(at)
    if (!(at > 0) || u32(at) !== 13 || !ascii(b, at + 4, 'IHDR')) return null
    const width = u32(at + 8)
    const height = u32(at + 12)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) {
    if (n < 10) return null
    const width = b[6] | (b[7] << 8)
    const height = b[8] | (b[9] << 8)
    return width > 0 && height > 0 ? { width, height } : null
  }
  // JPEG: markers up to the frame header, which has the size. Fill bytes
  // before a marker and bytes left over between two segments are skipped;
  // only tables, comments and application segments may come before it.
  let at = 0
  const marker = () => {
    if (b[at++] !== 0xff) return -1
    while (at < n && b[at] === 0xff) at++
    return at < n ? b[at++] : -1
  }
  if (marker() !== 0xd8) return null
  let m = marker()
  for (;;) {
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      // Length, 8 bits a sample, then height and width.
      if (u16(at) < 11 || b[at + 2] !== 8) return null
      const height = u16(at + 3)
      const width = u16(at + 5)
      return height > 0 && width > 0 ? { width, height } : null
    }
    if (!(m === 0xdb || m === 0xc4 || m === 0xdd || m === 0xfe || (m >= 0xe0 && m <= 0xef))) return null
    const length = u16(at)
    if (length < 2) return null
    at += length
    do {
      if (at >= n) return null
      m = marker()
    } while (m === -1)
  }
}

// The bytes of an inline picture, or null when its base64 is not whole.
function pictureBytes (url) {
  try {
    return b4a.from(url.slice(url.indexOf(',') + 1), 'base64')
  } catch {
    return null
  }
}

// Refuses a schema llama.cpp could not turn into a grammar it gets through
// quickly. Every object is looked at, not only the schema's keywords: a
// $ref can point anywhere in it, an enum's values included.
function checkSchema (schema, tooLarge) {
  let values = 0
  const walk = (v) => {
    if (++values > MAX_SCHEMA_VALUES) throw new BodyError(tooLarge)
    if (v === null || typeof v !== 'object') return
    if (Array.isArray(v)) {
      for (const item of v) walk(item)
      return
    }
    for (const [key, item] of Object.entries(v)) {
      if (key === 'pattern' && typeof item === 'string') throw new BodyError('JSON schemas with a pattern are not supported')
      if (key === 'patternProperties' && plain(item)) throw new BodyError('JSON schemas with patternProperties are not supported')
      if (REPEATS.has(key) && typeof item === 'number' && !(Number.isInteger(item) && item >= 0 && item <= MAX_REPEAT)) {
        throw new BodyError(`${key} in a JSON schema is at most ${MAX_REPEAT}`)
      }
      walk(item)
    }
  }
  walk(schema)
}

// Text counts against one budget for the whole request, checked as it grows.
function spend (budget, n) {
  budget.used += n
  if (budget.used > MAX_TOTAL) throw new BodyError('The request is too large')
}

function content (value, budget) {
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) throw new BodyError('A message is too long')
    spend(budget, value.length)
    return value
  }
  if (value === null || value === undefined) return ''
  if (!Array.isArray(value)) throw new BodyError('Message content must be text or a list of parts')
  const parts = []
  for (const part of value.slice(0, MAX_PARTS)) {
    if (!plain(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text.length > MAX_TEXT) throw new BodyError('A message is too long')
      spend(budget, part.text.length)
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url' && plain(part.image_url) && typeof part.image_url.url === 'string') {
      const url = part.image_url.url
      // Only inline images: a URL would make the other device fetch it.
      if (url.length > MAX_IMAGE || !IMAGE_URL.test(url)) throw new BodyError('Images must be inline PNG, JPEG or GIF data')
      spend(budget, url.length)
      // And only what its bytes say is one of those, of a size a device
      // can hold once it is decoded.
      const size = pictureSize(pictureBytes(url))
      if (!size) throw new BodyError('An image is not a PNG, JPEG or GIF that can be read')
      const pixels = size.width * size.height
      if (!(pixels > 0 && pixels <= MAX_PIXELS)) throw new BodyError(`An image is too large: at most ${MAX_PIXELS / 1e6} megapixels`)
      budget.pixels = (budget.pixels || 0) + pixels
      if (budget.pixels > MAX_REQUEST_PIXELS) throw new BodyError(`The images are too large together: at most ${MAX_REQUEST_PIXELS / 1e6} megapixels in one request`)
      parts.push({ type: 'image_url', image_url: { url } })
    }
  }
  return parts
}

function toolArguments (args) {
  if (typeof args === 'string') return args.slice(0, MAX_ARGUMENTS)
  // Some clients send the arguments as an object.
  if (plain(args) && !tooDeep(args, MAX_DEPTH) && jsonSize(args) <= MAX_ARGUMENTS) return JSON.stringify(args)
  return '{}'
}

function toolCalls (calls, budget) {
  if (!Array.isArray(calls)) return undefined
  const out = []
  for (const call of calls.slice(0, MAX_CALLS)) {
    if (!plain(call) || !plain(call.function)) continue
    const args = toolArguments(call.function.arguments)
    spend(budget, args.length)
    out.push({
      id: typeof call.id === 'string' ? call.id.slice(0, 128) : undefined,
      type: 'function',
      function: {
        name: typeof call.function.name === 'string' ? call.function.name.slice(0, 128) : '',
        arguments: args
      }
    })
  }
  return out
}

// Only what a function tool is: its name, what it does and its parameters.
function tool (t) {
  if (!plain(t) || t.type !== 'function' || !plain(t.function) || typeof t.function.name !== 'string' || !t.function.name) return null
  const f = t.function
  if (tooDeep(f.parameters, MAX_DEPTH)) throw new BodyError('A tool\'s parameters are nested too deeply')
  const out = { name: f.name.slice(0, 128) }
  if (typeof f.description === 'string') out.description = f.description
  if (plain(f.parameters)) {
    checkSchema(f.parameters, 'A tool\'s parameters are too large')
    out.parameters = f.parameters
  }
  if (typeof f.strict === 'boolean') out.strict = f.strict
  return { type: 'function', function: out }
}

function toolChoice (choice) {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice
  if (plain(choice) && choice.type === 'function' && plain(choice.function) && typeof choice.function.name === 'string') {
    return { type: 'function', function: { name: choice.function.name.slice(0, 128) } }
  }
  return undefined
}

// limits: { maxTokens, defaultMaxTokens }
export function cleanChatBody (body, limits = {}) {
  if (!plain(body)) throw new BodyError('The request body must be an object')
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new BodyError('A chat needs messages')
  if (body.messages.length > MAX_MESSAGES) throw new BodyError('Too many messages')

  const budget = { used: 0 }
  const messages = []
  for (const m of body.messages) {
    // Newer OpenAI clients call system prompts "developer"; chat templates
    // only know "system".
    const role = plain(m) && m.role === 'developer' ? 'system' : m?.role
    if (!plain(m) || !ROLES.has(role)) throw new BodyError('Each message needs a role: system, user, assistant or tool')
    const out = { role, content: content(m.content, budget) }
    if (typeof m.name === 'string') out.name = m.name.slice(0, 64)
    if (role === 'assistant') {
      const calls = toolCalls(m.tool_calls, budget)
      if (calls && calls.length) out.tool_calls = calls
      if (typeof m.reasoning_content === 'string') {
        out.reasoning_content = m.reasoning_content.slice(0, MAX_TEXT)
        spend(budget, out.reasoning_content.length)
      }
    }
    if (role === 'tool' && typeof m.tool_call_id === 'string') out.tool_call_id = m.tool_call_id.slice(0, 128)
    messages.push(out)
  }

  const out = { messages }
  copySampling(body, out, limits)

  if (Array.isArray(body.tools) && body.tools.length) {
    if (body.tools.length > MAX_TOOLS) throw new BodyError('Too many tools')
    if (jsonSize(body.tools) > MAX_TOOLS_BYTES) throw new BodyError('The tools are too large')
    const tools = body.tools.map(tool).filter(Boolean)
    // Two tools of one name are two grammars that read alike token after
    // token.
    if (new Set(tools.map((t) => t.function.name)).size !== tools.length) throw new BodyError('Each tool needs a name of its own')
    // A tool choice without tools is one llama-server refuses.
    if (tools.length) {
      out.tools = tools
      const choice = toolChoice(body.tool_choice)
      if (choice !== undefined) out.tool_choice = choice
      if (typeof body.parallel_tool_calls === 'boolean') out.parallel_tool_calls = body.parallel_tool_calls
    }
  }

  if (plain(body.chat_template_kwargs) && typeof body.chat_template_kwargs.enable_thinking === 'boolean') {
    out.chat_template_kwargs = { enable_thinking: body.chat_template_kwargs.enable_thinking }
  }
  if (['low', 'medium', 'high'].includes(body.reasoning_effort)) out.reasoning_effort = body.reasoning_effort
  return out
}

export function cleanCompletionBody (body, limits = {}) {
  if (!plain(body)) throw new BodyError('The request body must be an object')
  if (typeof body.prompt !== 'string') throw new BodyError('A completion needs a prompt')
  if (body.prompt.length > MAX_TEXT) throw new BodyError('The prompt is too long')
  const out = { prompt: body.prompt }
  copySampling(body, out, limits)
  return out
}

function copySampling (body, out, limits) {
  const maxTokens = Number.isInteger(limits.maxTokens) && limits.maxTokens > 0 ? limits.maxTokens : DEFAULT_MAX_TOKENS
  const fallback = Number.isInteger(limits.defaultMaxTokens) && limits.defaultMaxTokens > 0 ? limits.defaultMaxTokens : maxTokens
  // 0 and -1 mean "no limit" to some clients; here they get the default.
  const asked = body.max_tokens ?? body.max_completion_tokens
  const requested = Number.isInteger(asked) && asked > 0 ? asked : undefined
  out.max_tokens = Math.min(requested ?? fallback, maxTokens)

  const fields = {
    temperature: num(body.temperature, 0, 2),
    top_p: num(body.top_p, 0, 1),
    top_k: int(body.top_k, 0, 1000),
    min_p: num(body.min_p, 0, 1),
    presence_penalty: num(body.presence_penalty, -2, 2),
    frequency_penalty: num(body.frequency_penalty, -2, 2),
    repeat_penalty: num(body.repeat_penalty, 0, 2),
    seed: int(body.seed, -1, 2 ** 31 - 1)
  }
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v

  // An empty stop string would end every reply before it starts.
  const stops = typeof body.stop === 'string' ? [body.stop] : (Array.isArray(body.stop) ? body.stop : [])
  const stop = stops.filter((s) => typeof s === 'string' && s.length > 0).slice(0, MAX_STOP).map((s) => s.slice(0, 64))
  if (stop.length) out.stop = stop

  const rf = body.response_format
  if (plain(rf)) {
    if (rf.type === 'json_object') out.response_format = { type: 'json_object' }
    else if (rf.type === 'json_schema' && plain(rf.json_schema) && jsonSize(rf.json_schema) <= MAX_SCHEMA_BYTES) {
      if (tooDeep(rf.json_schema, MAX_DEPTH)) throw new BodyError('The response schema is nested too deeply')
      checkSchema(rf.json_schema, 'The response schema is too large')
      out.response_format = { type: 'json_schema', json_schema: rf.json_schema }
    }
  }
}
