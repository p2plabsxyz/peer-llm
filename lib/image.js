// Pictures made on another of the person's own devices: what a request may
// ask for, what progress and a result may say, and the checks a PNG passes
// before it is passed on. Picture jobs go between the person's own devices
// only, never over the public mesh.

import b4a from 'b4a'
import { MAX_RAW, cleanString } from './protocol.js'
import { pictureSize } from './body.js'

// A PNG comes back as one frame's raw payload.
export const MAX_IMAGE_BYTES = MAX_RAW
export const MAX_PROMPT = 2000
export const MAX_NEGATIVE = 1000
export const MIN_SIDE = 64
// The longest side a request may ask for, and the longest a picture may
// have, made here or on another device: 2048 x 2048 is 16 MB once an app
// decodes it, which any of them holds.
export const MAX_SIDE = 2048
// How far past the size asked for a picture may be. A model makes sides in
// steps of its own, 64 at most, and none makes a side under SMALL_SIDE, so
// a request for 100 x 100 may come back 512 x 512, and no larger.
const SIDE_STEP = 64
const SMALL_SIDE = 512
export const MAX_STEPS = 64
export const MAX_SEED = 2 ** 31 - 1
// Picture models a device lists, and the phases a job goes through.
export const MAX_IMAGE_MODELS = 8
export const PHASES = Object.freeze(['start', 'engine', 'load', 'steps', 'decode', 'save', 'done'])
// A picture model's id, as a device names it ('sdxs-512').
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * The longest a side of the picture may be for a request that asked for
 * `asked` pixels there: that, rounded up to a model's step, at least what
 * the smallest model makes, never past MAX_SIDE. MAX_SIDE for a request
 * that named no size.
 */
export function sideLimit (asked) {
  if (!(Number.isInteger(asked) && asked > 0)) return MAX_SIDE
  return Math.min(MAX_SIDE, Math.max(SMALL_SIDE, Math.ceil(asked / SIDE_STEP) * SIDE_STEP))
}

export class ImageBodyError extends Error {
  constructor (message) {
    super(message)
    this.name = 'ImageBodyError'
    this.code = 'ERR_BAD_REQUEST'
  }
}

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function int (v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max ? v : null
}

// Text as a person typed it: no control characters but new lines and tabs.
function text (value, max, name) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new ImageBodyError(`${name} must be text`)
  if (value.length > max * 4) throw new ImageBodyError(`${name} is too long`)
  // eslint-disable-next-line no-control-regex
  return value.normalize('NFC').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

function optionalInt (body, key, min, max) {
  const v = body[key]
  if (v === undefined || v === null) return undefined
  if (int(v, min, max) === null) throw new ImageBodyError(`${key} must be a whole number from ${min} to ${max}`)
  return v
}

/**
 * A picture request as it may go to another device: { prompt,
 * negativePrompt?, width?, height?, steps?, seed?, model? }. Anything else
 * is dropped; a field of the wrong type or out of bounds is refused, not
 * guessed at. The device that makes it brings the size and steps within
 * what its model can do.
 */
export function cleanImageBody (body) {
  if (!plain(body)) throw new ImageBodyError('A picture request is an object')
  const prompt = text(body.prompt, MAX_PROMPT, 'prompt')
  if (!prompt) throw new ImageBodyError('Say what the picture should show')
  const out = { prompt }
  const negative = text(body.negativePrompt, MAX_NEGATIVE, 'negativePrompt')
  if (negative) out.negativePrompt = negative
  for (const [key, min, max] of [['width', MIN_SIDE, MAX_SIDE], ['height', MIN_SIDE, MAX_SIDE], ['steps', 1, MAX_STEPS], ['seed', 0, MAX_SEED]]) {
    const v = optionalInt(body, key, min, max)
    if (v !== undefined) out[key] = v
  }
  if (body.model !== undefined && body.model !== null && body.model !== '') {
    if (typeof body.model !== 'string' || !MODEL_ID.test(body.model)) throw new ImageBodyError('Not a picture model name')
    out.model = body.model
  }
  return out
}

export function isImageModelId (id) {
  return typeof id === 'string' && MODEL_ID.test(id)
}

// Progress as the device that makes the picture tells it: { phase, step,
// steps, seed, width, height, ms, received, total }, each only when it is
// a number that makes sense. null for anything else.
export function cleanProgress (p) {
  if (!plain(p) || !PHASES.includes(p.phase)) return null
  const out = { phase: p.phase }
  const take = (key, min, max) => {
    const v = int(p[key], min, max)
    if (v !== null) out[key] = v
  }
  take('step', 0, 100_000)
  take('steps', 0, 100_000)
  take('seed', 0, MAX_SEED)
  take('width', 1, MAX_SIDE)
  take('height', 1, MAX_SIDE)
  take('ms', 0, 24 * 3600_000)
  take('received', 0, 2 ** 50)
  take('total', 0, 2 ** 50)
  if (out.step !== undefined && out.steps !== undefined && out.step > out.steps) delete out.step
  return out
}

// What a result says of its picture, besides the bytes.
export function cleanImageInfo (info) {
  const src = plain(info) ? info : {}
  const out = { mime: 'image/png' }
  const take = (key, min, max) => {
    const v = int(src[key], min, max)
    if (v !== null) out[key] = v
  }
  take('width', 1, MAX_SIDE)
  take('height', 1, MAX_SIDE)
  take('seed', 0, MAX_SEED)
  take('steps', 0, 100_000)
  take('ms', 0, 24 * 3600_000)
  take('bytes', 0, MAX_IMAGE_BYTES)
  if (isImageModelId(src.model)) out.model = src.model
  return out
}

// { width, height } as a PNG's own bytes say them, whatever they are, or
// null when the bytes are not a PNG. Read with the reader requests' own
// pictures are read with (lib/body.js), which reads as decoders do.
function readPng (bytes) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length < 33) return null
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return null
  return pictureSize(bytes)
}

/**
 * { width, height } of a PNG, or null when the bytes are not one: the
 * signature, then an IHDR chunk with sides from 1 to MAX_SIDE.
 */
export function pngSize (bytes) {
  const size = readPng(bytes)
  return size && size.width <= MAX_SIDE && size.height <= MAX_SIDE ? size : null
}

/**
 * The PNG a device sent or made, checked before anything shows it: bytes,
 * at most MAX_IMAGE_BYTES, a PNG by its signature and header, no side past
 * MAX_SIDE, and of the size its result says when it says one. `asked`
 * ({ width?, height? }, the request's own) holds one made on another device
 * to what was asked for (sideLimit): its file is 4 MiB at most, but a PNG
 * of that size can say it is 16384 x 16384, a gigabyte for the app that
 * decodes it. Returns { png, width, height } or throws ERR_BAD_OUTPUT.
 */
export function checkPng (bytes, info = {}, asked = null) {
  const bad = (message) => Object.assign(new Error(message), { code: 'ERR_BAD_OUTPUT' })
  if (!(bytes instanceof Uint8Array)) throw bad('The picture came without its bytes')
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw bad('The picture is larger than a device may send')
  const size = readPng(bytes)
  if (!size) throw bad('The picture is not a PNG')
  if (size.width > MAX_SIDE || size.height > MAX_SIDE) throw bad(`The picture is larger than a picture may be (${MAX_SIDE} pixels a side)`)
  if (asked && (size.width > sideLimit(asked.width) || size.height > sideLimit(asked.height))) throw bad('The picture is larger than was asked for')
  if ((info.width && info.width !== size.width) || (info.height && info.height !== size.height)) throw bad('The picture is not the size it says')
  return { png: b4a.from(bytes), ...size }
}

// The picture models a device lists in its adverts to the person's own
// devices: [{ id, name }], at most MAX_IMAGE_MODELS.
export function cleanImageModels (list) {
  const out = []
  const seen = new Set()
  for (const m of Array.isArray(list) ? list.slice(0, MAX_IMAGE_MODELS * 4) : []) {
    if (out.length >= MAX_IMAGE_MODELS) break
    if (!plain(m) || !isImageModelId(m.id) || seen.has(m.id)) continue
    seen.add(m.id)
    out.push({ id: m.id, name: cleanString(m.name, 64) || m.id })
  }
  return out
}
