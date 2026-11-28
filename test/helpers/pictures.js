// Pictures for the tests, real ones: the request filter reads a picture's
// size from its own bytes, as llama.cpp's reader does, so a few letters of
// base64 no longer pass for one.

import { deflateSync } from 'node:zlib'

// A PNG chunk's checksum (zlib.crc32 is not in every Node this runs on).
function crc32 (bytes) {
  let c = 0xffffffff
  for (const byte of bytes) {
    c ^= byte
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function chunk (type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/**
 * A PNG that says it is width x height, gray. `whole` (the default up to a
 * megapixel) gives it every pixel, all black, so it decodes; without, it
 * has its header and no picture, which is all the filter reads.
 * `pad` adds bytes after its end, which readers leave alone.
 */
export function pngBytes (width = 1, height = 1, { whole = width * height <= 1e6, pad = 0 } = {}) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  const rows = Buffer.alloc(whole ? (width + 1) * height : 1)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
    Buffer.alloc(pad)
  ])
}

/** A JPEG's first bytes, up to the header that says its size. */
export function jpegBytes (width = 1, height = 1, { before = [], sof = 0xc0 } = {}) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
  const frame = Buffer.from([0xff, sof, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, ...before.map((b) => Buffer.from(b)), frame])
}

/** A GIF's first bytes: its kind and the size of its screen. */
export function gifBytes (width = 1, height = 1, kind = 'GIF89a') {
  return Buffer.concat([Buffer.from(kind, 'latin1'), Buffer.from([width & 0xff, width >> 8, height & 0xff, height >> 8, 0x00, 0x00, 0x00])])
}

export const base64 = (bytes) => Buffer.from(bytes).toString('base64')
export const dataUrl = (bytes, type = 'png') => `data:image/${type};base64,${base64(bytes)}`

// One pixel, as base64 alone (what Ollama's API takes) and as a data: URL.
export const PNG_BASE64 = base64(pngBytes())
export const PNG_URL = dataUrl(pngBytes())
