// Text for the terminal: what is safe to print, and how wide it shows.
//
// Model answers, peer names, Hugging Face results, web pages and file names
// come from others. A terminal acts on escape sequences in what it prints:
// they can write the clipboard (OSC 52), set the window title, move the
// cursor over what is on screen, or ask the terminal to type an answer back.
// So every string from outside goes through safe() or oneLine() before it is
// printed, and only this program's own color codes reach the terminal.

/* eslint-disable no-control-regex */

// Escape sequences, whole: CSI, then the string kinds (OSC, DCS, SOS, PM,
// APC) up to their end or the end of the text, then the short ones.
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const STRINGS = /\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|\u009c|$)/g
const SHORT = /\x1b[ -/]*[0-~]/g
// C1 controls as code points (U+0080 to U+009F): some terminals read U+009B
// as CSI and U+009D as OSC. With them their strings go too.
const C1_STRINGS = /[\u0090\u0098\u009d\u009e\u009f][\s\S]*?(?:\x07|\u009c|$)/g
const C1_CSI = /\u009b[0-?]*[ -/]*[@-~]/g
// Every other control but the line feed and the tab, a lone escape included.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\u009f]/g
// Bidirectional overrides and isolates, which can make text read in another
// order than it is.
const BIDI = /[\u202a-\u202e\u2066-\u2069]/g

// Text with every escape sequence and control character taken out. Line
// feeds stay; tabs turn into spaces; carriage returns go.
export function safe (value) {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(STRINGS, '')
    .replace(CSI, '')
    .replace(SHORT, '')
    .replace(C1_STRINGS, '')
    .replace(C1_CSI, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(CONTROLS, '')
    .replace(BIDI, '')
}

// What a person typed or pasted, as the input line keeps it. A paste can
// carry what a page, a chat or a file put in it, and the line is drawn as it
// is typed, so escape sequences and control characters go as in safe().
// Tabs and line feeds stay, and so do the order marks of the person's own
// writing: this is their text, sent as they wrote it.
export function typed (value) {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(STRINGS, '')
    .replace(CSI, '')
    .replace(SHORT, '')
    .replace(C1_STRINGS, '')
    .replace(C1_CSI, '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROLS, '')
}

// The most piped text taken as a question: a megabyte, as for a paste.
export const MAX_PIPED = 1024 * 1024

/**
 * What was piped into a command (`echo "question" | peer-llm chat`,
 * `peer-llm chat < file`), as a question: read to its end or to `max`
 * bytes, whichever comes first, then cleaned as typed or pasted text is, so
 * no escape sequence or control character rides along. '' for nothing, or
 * for a stream that cannot be read.
 * @param {AsyncIterable<Uint8Array | string>} stream
 */
export async function pipedText (stream, max = MAX_PIPED) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      chunks.push(bytes)
      size += bytes.length
      if (size >= max) break
    }
  } catch {
    return ''
  }
  const text = Buffer.concat(chunks).subarray(0, max).toString('utf8')
  // A character cut in two at the limit is dropped, not shown as a mark.
  return typed(size > max ? text.replace(/\uFFFD+$/, '') : text).trim()
}

// The same on one line, cut to `max` characters: names, titles, errors.
export function oneLine (value, max = 200) {
  // Each line trimmed, then joined: a pattern for the blanks around a line
  // break reads a long run of blanks once for every blank in it.
  const text = safe(value).split('\n').map((line) => line.trim()).filter(Boolean).join(' ')
  return text.length > max ? text.slice(0, Math.max(0, max - 1)) + '…' : text
}

// This program's own color codes, which width() skips.
const SGR = /\x1b\[[0-9;:]*m/g

export function stripSgr (text) {
  return String(text).replace(SGR, '')
}

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null

export function graphemes (text) {
  const s = String(text)
  if (!segmenter) return Array.from(s)
  const out = []
  for (const { segment } of segmenter.segment(s)) out.push(segment)
  return out
}

// Wide characters: CJK, Hangul, full-width forms and emoji shown as pictures.
const WIDE = /^(?:[\u1100-\u115f\u231a\u231b\u2329\u232a\u23e9-\u23ec\u23f0\u23f3\u25fd\u25fe\u2614\u2615\u2648-\u2653\u267f\u2693\u26a1\u26aa\u26ab\u26bd\u26be\u26c4\u26c5\u26ce\u26d4\u26ea\u26f2\u26f3\u26f5\u26fa\u26fd\u2705\u270a\u270b\u2728\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b\u2b1c\u2b50\u2b55\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{16fe0}-\u{1f64f}\u{1f680}-\u{1faff}\u{20000}-\u{3fffd}])/u
const PICTURE = /\p{Extended_Pictographic}/u
const ZERO = /^(?:\p{Mn}|\p{Me}|\p{Cf}|[\u200b-\u200f])+$/u

// Columns one grapheme takes.
export function charWidth (g) {
  if (!g) return 0
  const code = g.codePointAt(0)
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0
  if (code < 0x300) return 1
  if (ZERO.test(g)) return 0
  if (WIDE.test(g)) return 2
  // An emoji with the picture selector, or joined from several.
  if (PICTURE.test(g) && (g.includes('\ufe0f') || g.includes('\u200d'))) return 2
  return 1
}

// Columns a string takes, color codes aside.
export function width (text) {
  const s = stripSgr(text)
  // Plain ASCII, the common case, needs no segmenting.
  if (/^[\x20-\x7e]*$/.test(s)) return s.length
  let n = 0
  for (const g of graphemes(s)) n += charWidth(g)
  return n
}

// Plain text cut to `max` columns, with … when it was longer.
export function truncate (text, max) {
  const s = String(text)
  if (max <= 0) return ''
  if (width(s) <= max) return s
  let out = ''
  let n = 0
  for (const g of graphemes(s)) {
    const w = charWidth(g)
    if (n + w > max - 1) break
    out += g
    n += w
  }
  return out + '…'
}

// Plain text padded with spaces to `cols` columns (cut first if longer).
export function padEnd (text, cols) {
  const s = width(text) > cols ? truncate(text, cols) : String(text)
  return s + ' '.repeat(Math.max(0, cols - width(s)))
}

export function padStart (text, cols) {
  const s = width(text) > cols ? truncate(text, cols) : String(text)
  return ' '.repeat(Math.max(0, cols - width(s))) + s
}

const GiB = 1024 ** 3
const MiB = 1024 ** 2

// 1.2 GB, 640 MB, 12 KB.
// What a device that lends says: how much, or only that it lends when it
// has no memory to spare and runs requests with its own models, never
// "lends 0 B".
export function lendsText (amount, show = bytes) {
  return amount > 0 ? `lends ${show(amount)}` : 'lending'
}

export function bytes (n) {
  if (!Number.isFinite(n) || n < 0) return ''
  if (n >= 10 * GiB) return Math.round(n / GiB) + ' GB'
  if (n >= GiB) return (n / GiB).toFixed(1) + ' GB'
  if (n >= MiB) return Math.round(n / MiB) + ' MB'
  if (n >= 1024) return Math.round(n / 1024) + ' KB'
  return n + ' B'
}

// 1234567 as 1.2M, 12345 as 12K.
export function count (n) {
  if (!Number.isFinite(n) || n < 0) return ''
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'K'
  return String(Math.round(n))
}
