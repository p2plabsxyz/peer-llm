// The peer-llm wire format. Every message on the peer-llm/1 protomux channel is
// one frame:
//
//   type (1 byte) | JSON length (uvarint) | JSON control payload | raw payload
//
// Control metadata and binary data (activations, tunnelled bytes) travel in a
// single frame, so nothing is base64-encoded on the way.

import b4a from 'b4a'

export const PROTOCOL = 'peer-llm/1'
export const VERSION = 2

export const MAX_JSON = 256 * 1024
export const MAX_RAW = 4 * 1024 * 1024
// Real messages nest a few levels (a tool schema in a request about 40).
// Deeper JSON parses, but code that walks it by recursion runs out of stack.
export const MAX_DEPTH = 64

export const TYPES = Object.freeze({
  HELLO: 1,
  ADVERT: 2,
  PING: 3,
  PONG: 4,
  REQUEST: 5,
  CHUNK: 6,
  RESULT: 7,
  ERROR: 8,
  CANCEL: 9,
  STAGE_PREPARE: 10,
  STAGE_READY: 11,
  STAGE_RELEASE: 12,
  TUNNEL_OPEN: 13,
  TUNNEL_DATA: 14,
  TUNNEL_END: 15,
  ACTIVATION: 16,
  TUNNEL_ACK: 17,
  MEMBERS: 18,
  // Mesh memory (lib/mesh-memory.js): what a device remembers of its chats
  // and work, asked by the person's other devices. Not the memory a device
  // lends to run models.
  MESH_MEMORY_ASK: 19,
  MESH_MEMORY_ANSWER: 20
})

const NAMES = new Map(Object.entries(TYPES).map(([name, type]) => [type, name]))

export function typeName (type) {
  return NAMES.get(type) || null
}

export class ProtocolError extends Error {
  constructor (message, code = 'ERR_PROTOCOL') {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
  }
}

function uvarintLength (n) {
  let length = 1
  while (n >= 0x80) {
    n = Math.floor(n / 0x80)
    length++
  }
  return length
}

function writeUvarint (buf, offset, n) {
  while (n >= 0x80) {
    buf[offset++] = (n % 0x80) | 0x80
    n = Math.floor(n / 0x80)
  }
  buf[offset++] = n
  return offset
}

function readUvarint (buf, offset) {
  let n = 0
  let scale = 1
  for (let i = 0; i < 5; i++) {
    if (offset >= buf.byteLength) throw new ProtocolError('Truncated frame')
    const byte = buf[offset++]
    // One encoding per length: a last byte of zero after others is padding.
    if (byte === 0 && i > 0) throw new ProtocolError('Frame length is not minimal')
    n += (byte & 0x7f) * scale
    if (byte < 0x80) return { value: n, offset }
    scale *= 0x80
  }
  throw new ProtocolError('Frame length is too long')
}

// How deep objects and arrays nest in JSON text, counted without parsing
// it, so a frame is refused before anything walks it.
function tooDeep (text) {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (inString) {
      if (c === 0x5c) i++ // a backslash escapes the next character
      else if (c === 0x22) inString = false
    } else if (c === 0x22) {
      inString = true
    } else if (c === 0x7b || c === 0x5b) {
      if (++depth > MAX_DEPTH) return true
    } else if (c === 0x7d || c === 0x5d) {
      depth--
    }
  }
  return false
}

// An answer goes one frame per token or so, and over an encrypted
// connection a frame's size still shows. Sizes that follow each token's
// length let a watcher on the path rebuild much of an answer (Weiss et al.,
// USENIX Security 2024). Answer frames are padded to a multiple of
// PAD_BLOCK bytes of JSON, so most tokens look the same size.
export const PAD_BLOCK = 64

export function padded (json) {
  const base = b4a.byteLength(JSON.stringify({ ...json, pad: '' }))
  return { ...json, pad: ' '.repeat((PAD_BLOCK - (base % PAD_BLOCK)) % PAD_BLOCK) }
}

export function encodeFrame (type, json = {}, raw = null) {
  if (!Number.isInteger(type) || type < 1 || type > 255) throw new ProtocolError('Bad frame type')
  if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new ProtocolError('Control payload must be an object')
  if (raw !== null && raw !== undefined && !b4a.isBuffer(raw)) throw new ProtocolError('Binary payload must be bytes')
  let text
  try {
    text = JSON.stringify(json)
  } catch {
    throw new ProtocolError('Control payload is not JSON')
  }
  // An object with its own toJSON could turn into something else.
  if (typeof text !== 'string' || text[0] !== '{') throw new ProtocolError('Control payload must be an object')
  if (tooDeep(text)) throw new ProtocolError('Control payload is nested too deeply')
  const body = b4a.from(text)
  if (body.byteLength > MAX_JSON) throw new ProtocolError('Control payload too large', 'ERR_FRAME_TOO_LARGE')
  const rawLength = raw ? raw.byteLength : 0
  if (rawLength > MAX_RAW) throw new ProtocolError('Binary payload too large', 'ERR_FRAME_TOO_LARGE')

  const frame = b4a.allocUnsafe(1 + uvarintLength(body.byteLength) + body.byteLength + rawLength)
  frame[0] = type
  let offset = writeUvarint(frame, 1, body.byteLength)
  frame.set(body, offset)
  offset += body.byteLength
  if (rawLength) frame.set(raw, offset)
  return frame
}

// A peer's "__proto__" key stays out of every object decoded from it, so no
// later merge can reach a prototype. JSON can also spell the key with \u
// escapes ("\u005f_proto__"), so text with any escape of that kind takes the
// slower parse too.
function noProto (key, value) {
  return key === '__proto__' ? undefined : value
}

function mayHideProto (text) {
  return text.includes('__proto__') || text.includes('\\u')
}

export function decodeFrame (frame) {
  if (!b4a.isBuffer(frame) || frame.byteLength < 2) throw new ProtocolError('Truncated frame')
  if (frame.byteLength > 1 + 5 + MAX_JSON + MAX_RAW) throw new ProtocolError('Frame too large', 'ERR_FRAME_TOO_LARGE')
  const type = frame[0]
  if (type === 0) throw new ProtocolError('Bad frame type')
  const { value: length, offset } = readUvarint(frame, 1)
  if (length > MAX_JSON) throw new ProtocolError('Control payload too large', 'ERR_FRAME_TOO_LARGE')
  if (offset + length > frame.byteLength) throw new ProtocolError('Truncated frame')

  const text = b4a.toString(frame.subarray(offset, offset + length))
  if (tooDeep(text)) throw new ProtocolError('Control payload is nested too deeply')
  let json
  try {
    json = mayHideProto(text) ? JSON.parse(text, noProto) : JSON.parse(text)
  } catch {
    throw new ProtocolError('Control payload is not JSON')
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new ProtocolError('Control payload must be an object')
  }

  const rest = frame.subarray(offset + length)
  if (rest.byteLength > MAX_RAW) throw new ProtocolError('Binary payload too large', 'ERR_FRAME_TOO_LARGE')
  return { type, json, raw: rest.byteLength ? rest : null }
}

// Request and session ids: 16 random bytes as hex, so a peer cannot guess or
// collide with another peer's ids.
const ID = /^[0-9a-f]{32}$/
const KEY = /^[0-9a-f]{64}$/

export function isId (value) {
  return typeof value === 'string' && ID.test(value)
}

export function isKey (value) {
  return typeof value === 'string' && KEY.test(value)
}

export function isFiniteNumber (value, min = -Infinity, max = Infinity) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

// Control characters, line and paragraph separators, the bidi controls that
// can make a name read as something else, and the invisible characters a
// second "Studio" could hide in: the set cleanMeshName drops (NAME_HIDDEN in
// mesh.js). A zero-width joiner inside an emoji shows (it makes one picture
// of two), so that one stays.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g
const PICTURE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier})$/u

function joinsEmoji (text, at) {
  const before = Array.from(text.slice(Math.max(0, at - 3), at).replace(/\ufe0f$/, '')).pop()
  const after = Array.from(text.slice(at + 1, at + 3))[0]
  return PICTURE.test(before || '') && PICTURE.test(after || '')
}

// '/Users/me/models/x.gguf' -> 'x.gguf', and C:\ paths the same. A path
// may hold spaces ("C:\Users\Jane Doe\..."), quoted or not, so one without
// quotes runs to the last separator before a quote, a '|' or the end of the
// line: some words after it may go too, but no folder stays.
export function hidePaths (text) {
  return String(text)
    .replace(/(['"])(?:[A-Za-z]:)?[\\/][^'"]*[\\/]([^'"\\/]*)\1/g, '$1$2$1')
    .replace(/(^|[\s(=,])(?:[A-Za-z]:)?[\\/][^'"|\n]*[\\/]/g, '$1')
}

export function cleanString (value, max) {
  if (typeof value !== 'string') return ''
  // A name ends up in settings pages and logs.
  let out = value.replace(UNSAFE, (c, at) => c === '\u200d' && joinsEmoji(value, at) ? c : '')
  if (out.length > max) {
    out = out.slice(0, max)
    // Do not keep half of a character outside the Basic Multilingual Plane.
    const last = out.charCodeAt(out.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  }
  return out
}

// Why a request waits before its answer starts, as a CHUNK frame and a chat
// stream say it: 'memory', for room on the device that runs it (other
// answers hold the memory its model needs, and it waits for them to end),
// or 'busy', when the devices that can run it take no more requests just
// now and it asks again shortly.
export const WAIT_REASONS = Object.freeze(['memory', 'busy'])

// Why a device of the person's holds a request or turns it away for now, as
// it tells the device that asked: short of memory (its system says so, and
// the model is not loaded), every slot taken by other requests, or the model
// still loading. Strangers hear none of it, only that it is busy.
export const BUSY_WHY = Object.freeze(['memory', 'slots', 'loading'])

// One of BUSY_WHY, or null for anything else.
export function cleanBusyWhy (value) {
  return BUSY_WHY.includes(value) ? value : null
}

// { reason, ahead, why? } as sent: ahead is how many requests wait before
// this one on that device, 0 when that is not known; why, when it says,
// one of BUSY_WHY. false: it waits no more. undefined for anything else.
export function cleanWaiting (value) {
  if (value === false) return false
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const reason = WAIT_REASONS.includes(value.reason) ? value.reason : 'memory'
  const ahead = Number.isSafeInteger(value.ahead) && value.ahead > 0 ? Math.min(value.ahead, 1_000_000) : 0
  const why = cleanBusyWhy(value.why)
  return why ? { reason, ahead, why } : { reason, ahead }
}

// Why a device lends nothing now, as its adverts tell the person's other
// devices: lending turned off, on battery, Low Power Mode, too warm, the app
// not open (a phone lends only while it is), memory short, no model to run,
// or no engine to run one with.
export const LEND_WHY = Object.freeze(['off', 'battery', 'low-power', 'hot', 'closed', 'memory', 'no-model', 'no-engine'])

// One of LEND_WHY, or null for anything else. 'background' is what a phone
// calls 'closed'.
export function cleanLendWhy (value) {
  if (value === 'background') return 'closed'
  return LEND_WHY.includes(value) ? value : null
}
