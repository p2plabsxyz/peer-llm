// The quality bench's pictures, drawn when it runs: shapes and digits in
// plain colors on white, so what a picture holds is known exactly and the
// repo keeps no picture files. draw(spec) gives a PNG.
//
//   { width: 320, height: 240, shapes: [
//     { shape: 'circle', color: 'red', x: 60, y: 60, r: 30 },
//     { shape: 'square', color: 'blue', x: 160, y: 120, size: 50 },
//     { shape: 'triangle', color: 'green', x: 260, y: 120, size: 70 },
//     { shape: 'digits', color: 'black', text: '47', x: 100, y: 60, scale: 12 }
//   ] }
//
// A circle, square or triangle is placed by its center, digits by their
// top left corner.

import { deflateSync } from 'node:zlib'

export const COLORS = Object.freeze({
  white: [255, 255, 255],
  black: [20, 20, 20],
  red: [220, 40, 40],
  green: [40, 160, 70],
  blue: [40, 90, 220],
  yellow: [240, 200, 30]
})
const MAX_SIDE = 1024

// Digits five cells wide and seven high, a row a string.
const DIGITS = {
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100']
}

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

/** A PNG of `rgb`, three bytes a pixel, row after row. */
export function png (width, height, rgb) {
  const stride = width * 3
  const rows = Buffer.alloc((stride + 1) * height)
  // Each row starts with its filter, 0: none.
  for (let y = 0; y < height; y++) rgb.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bits per channel
  header[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const side = (n) => Number.isInteger(n) && n >= 16 && n <= MAX_SIDE
const num = (n) => typeof n === 'number' && Number.isFinite(n)

function colorOf (name) {
  const color = COLORS[name]
  if (!color) throw new TypeError(`No color ${name}`)
  return color
}

/** The PNG a picture spec says. */
export function draw ({ width, height, background = 'white', shapes = [] } = {}) {
  if (!side(width) || !side(height)) throw new TypeError(`A picture is 16 to ${MAX_SIDE} pixels a side`)
  const rgb = Buffer.alloc(width * height * 3)
  const paint = (x, y, color) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    const at = (y * width + x) * 3
    rgb[at] = color[0]
    rgb[at + 1] = color[1]
    rgb[at + 2] = color[2]
  }
  const fill = (x0, y0, x1, y1, inside, color) => {
    for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(height - 1, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(width - 1, Math.ceil(x1)); x++) {
        if (inside(x + 0.5, y + 0.5)) paint(x, y, color)
      }
    }
  }
  fill(0, 0, width - 1, height - 1, () => true, colorOf(background))
  for (const s of shapes) {
    const color = colorOf(s.color)
    if (!num(s.x) || !num(s.y)) throw new TypeError(`A ${s.shape} needs x and y`)
    if (s.shape === 'circle') {
      if (!num(s.r) || s.r <= 0) throw new TypeError('A circle needs r')
      fill(s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r, (x, y) => (x - s.x) ** 2 + (y - s.y) ** 2 <= s.r ** 2, color)
    } else if (s.shape === 'square') {
      if (!num(s.size) || s.size <= 0) throw new TypeError('A square needs size')
      const h = s.size / 2
      fill(s.x - h, s.y - h, s.x + h, s.y + h, (x, y) => Math.abs(x - s.x) <= h && Math.abs(y - s.y) <= h, color)
    } else if (s.shape === 'triangle') {
      if (!num(s.size) || s.size <= 0) throw new TypeError('A triangle needs size')
      // Pointing up, its center a third of the way up from its base.
      const tall = s.size * Math.sqrt(3) / 2
      const top = s.y - tall * 2 / 3
      const base = s.y + tall / 3
      fill(s.x - s.size / 2, top, s.x + s.size / 2, base, (x, y) => y <= base && Math.abs(x - s.x) <= (y - top) / tall * s.size / 2, color)
    } else if (s.shape === 'digits') {
      if (typeof s.text !== 'string' || !/^\d{1,8}$/.test(s.text)) throw new TypeError('Digits need text, 1 to 8 digits')
      const scale = Number.isInteger(s.scale) && s.scale > 0 ? s.scale : 10
      ;[...s.text].forEach((digit, i) => {
        DIGITS[digit].forEach((row, cy) => {
          for (let cx = 0; cx < 5; cx++) {
            if (row[cx] !== '1') continue
            const x = s.x + (i * 6 + cx) * scale
            const y = s.y + cy * scale
            fill(x, y, x + scale - 1, y + scale - 1, () => true, color)
          }
        })
      })
    } else {
      throw new TypeError(`No shape ${s.shape}`)
    }
  }
  return png(width, height, rgb)
}

/** A picture as an OpenAI-style message part, as PeerSky's apps send one. */
export function picturePart (spec) {
  return { type: 'image_url', image_url: { url: `data:image/png;base64,${draw(spec).toString('base64')}` } }
}
