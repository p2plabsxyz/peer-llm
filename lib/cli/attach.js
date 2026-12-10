// Files to send with a prompt. A file dropped on a terminal window arrives
// as its path, typed in: quoted or with its spaces escaped, several at once
// for several files. Only the files named are read, and only regular files:
// never a folder, a device or a pipe, and nothing a file points to.

import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MEMORY_HEADER, MEMORY_ABOUT_ME } from './recall.js'
import { pictureSize, MAX_PIXELS } from '../body.js'
import { PICTURE_TOKENS } from '../layers.js'

// Pictures llama.cpp reads, and the most one can be: the request carries it
// as base64, at most 12 MB.
const PICTURES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif' }
export const MAX_PICTURE = 9 * 1024 * 1024
// Text files read whole, up to this size.
export const MAX_TEXT_FILE = 256 * 1024
export const MAX_FILES = 8

// Kinds people may try that are not read, and what to say.
const NOT_READ = [
  [/\.(webp|heic|heif|avif|bmp|tiff?|ico|psd|raw|cr2|nef|dng)$/i, (ext) => `${ext} pictures are not read: models here read PNG, JPEG and GIF. Save it as PNG first.`],
  [/\.pdf$/i, () => 'PDF files are not read yet: copy the text out and paste it in.'],
  [/\.(docx?|odt|rtf|pages|xlsx?|ods|numbers|pptx?|odp|key)$/i, (ext) => `${ext} documents are not read: save it as plain text or Markdown first.`],
  [/\.(mp3|wav|m4a|aac|flac|ogg|opus|aiff?)$/i, () => 'Audio files are not read.'],
  [/\.(mp4|mov|mkv|avi|webm|m4v)$/i, () => 'Videos are not read.'],
  [/\.(zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|iso|pkg|deb|rpm|apk|ipa)$/i, () => 'Archives and disk images are not read.'],
  [/\.(gguf|safetensors|bin|onnx|pt|pth|ckpt)$/i, () => 'Model files are not read as attachments: /import adds a GGUF model.'],
  [/\.(exe|dll|so|dylib|o|a|class|wasm|pyc)$/i, () => 'Programs are not read.']
]

export class AttachError extends Error {
  constructor (message, code = 'ERR_ATTACH') {
    super(message)
    this.code = code
  }
}

// The paths in what a terminal typed for dropped files, or null when it is
// not only paths. Handles 'quotes', "quotes", backslash escapes and
// file:// addresses. A path must be absolute or start with ~. On Windows a
// backslash is part of a path and a ' part of a name: a terminal there puts
// "quotes" around a path with a space in it, and nothing else.
export function parsePaths (text, { home = os.homedir(), platform = process.platform } = {}) {
  const win = platform === 'win32'
  const paths = win ? path.win32 : path.posix
  const s = String(text).trim()
  if (!s || s.length > 16384 || s.includes('\n')) return null
  const out = []
  let i = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++
    if (i >= s.length) break
    let token = ''
    let quoted = false
    while (i < s.length && !/\s/.test(s[i])) {
      const ch = s[i]
      if (ch === "'" && !win) {
        const end = s.indexOf("'", i + 1)
        if (end === -1) return null
        token += s.slice(i + 1, end)
        i = end + 1
        quoted = true
      } else if (ch === '"') {
        let j = i + 1
        let part = ''
        while (j < s.length && s[j] !== '"') {
          if (!win && s[j] === '\\' && j + 1 < s.length && /["\\$`]/.test(s[j + 1])) j++
          part += s[j]
          j++
        }
        if (j >= s.length) return null
        token += part
        i = j + 1
        quoted = true
      } else if (ch === '\\' && !win && i + 1 < s.length) {
        token += s[i + 1]
        i += 2
      } else {
        token += ch
        i++
      }
    }
    if (!token) return null
    if (/^file:\/\//i.test(token) && !quoted) {
      try {
        token = fileURLToPath(token, { windows: win })
      } catch {
        return null
      }
    }
    if (token === '~' || token.startsWith('~/') || (win && token.startsWith('~\\'))) token = paths.join(home, token.slice(1))
    if (!paths.isAbsolute(token)) return null
    out.push(paths.normalize(token))
    if (out.length > MAX_FILES) return null
  }
  return out.length ? out : null
}

// Whether text that came in one piece starts like a dropped file's path:
// what a terminal without bracketed paste types for a drop. A full path
// (/Users/me/..., ~/..., file://...), on Windows one on a drive or a
// share (C:\..., "C:\...", \\server\...).
const DROPPED = /^\s*(['"]?\/[^/\s]+\/|['"]?~\/|file:\/\/)/
const DROPPED_WIN = /^\s*("?([A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/])|file:\/\/)/

export function looksDropped (text, { platform = process.platform } = {}) {
  return (platform === 'win32' ? DROPPED_WIN : DROPPED).test(String(text))
}

// Whether each of these paths is a file here: what a drop gave.
export async function allFiles (paths) {
  if (!paths?.length) return false
  for (const p of paths) {
    try {
      if (!(await fs.stat(p)).isFile()) return false
    } catch {
      return false
    }
  }
  return true
}

function ext (file) {
  return path.extname(file).toLowerCase()
}

// What a file is, by its name: 'picture', or 'text' for anything to try as
// text, or { refuse } with what to tell the person.
export function kindOf (file) {
  const e = ext(file)
  if (PICTURES[e]) return 'picture'
  for (const [re, say] of NOT_READ) if (re.test(file)) return { refuse: say(e.slice(1).toUpperCase()) }
  return 'text'
}

// Reads one regular file, at most `max` bytes: opened without following a
// last link that changed meanwhile, checked once open, and never a pipe that
// would wait forever.
async function readRegular (file, max) {
  let handle
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK || 0))
  } catch (err) {
    if (err.code === 'ENOENT') throw new AttachError(`No such file: ${file}`, 'ERR_NOT_FOUND')
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new AttachError(`Not allowed to read ${file}`, 'ERR_ACCESS')
    throw new AttachError(`Cannot read ${file}: ${err.code || err.message}`)
  }
  try {
    const st = await handle.stat()
    if (st.isDirectory()) throw new AttachError(`${path.basename(file)} is a folder: attach the files in it one by one.`, 'ERR_FOLDER')
    if (!st.isFile()) throw new AttachError(`${path.basename(file)} is not a regular file.`, 'ERR_NOT_FILE')
    if (st.size > max) return { size: st.size, data: null }
    const data = Buffer.alloc(st.size)
    let at = 0
    while (at < st.size) {
      const { bytesRead } = await handle.read(data, at, st.size - at, at)
      if (bytesRead === 0) break
      at += bytesRead
    }
    return { size: st.size, data: data.subarray(0, at) }
  } finally {
    await handle.close().catch(() => {})
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true })

// An attachment ready to send:
//   { name, path, kind: 'picture' | 'text', size, mime?, data?, text? }
// Throws an AttachError that says why when the file is not read.
export async function readAttachment (file) {
  const name = path.basename(file)
  const kind = kindOf(file)
  if (kind.refuse) throw new AttachError(`${name}: ${kind.refuse}`, 'ERR_TYPE')
  if (kind === 'picture') {
    const got = await readRegular(file, MAX_PICTURE)
    if (!got.data) throw new AttachError(`${name} is too big: pictures up to ${MAX_PICTURE / 1024 / 1024} MB are read.`, 'ERR_TOO_BIG')
    if (!looksLike(got.data, ext(file))) throw new AttachError(`${name} is not a ${ext(file).slice(1).toUpperCase()} picture.`, 'ERR_TYPE')
    // Said here, as it is attached, not when the message is refused: a
    // picture is decoded whole wherever it is read, so its size has a limit.
    const size = pictureSize(got.data)
    if (!size) throw new AttachError(`${name} is not a ${ext(file).slice(1).toUpperCase()} picture that can be read.`, 'ERR_TYPE')
    if (size.width * size.height > MAX_PIXELS) throw new AttachError(`${name} is too big: pictures up to ${MAX_PIXELS / 1e6} megapixels are read (it is ${Math.round(size.width * size.height / 1e6)}).`, 'ERR_TOO_BIG')
    return { name, path: file, kind, size: got.size, mime: PICTURES[ext(file)], data: got.data }
  }
  const got = await readRegular(file, MAX_TEXT_FILE)
  if (!got.data) throw new AttachError(`${name} is too big: text files up to ${MAX_TEXT_FILE / 1024} KB are read.`, 'ERR_TOO_BIG')
  let text
  try {
    if (got.data.includes(0)) throw new Error('binary')
    text = decoder.decode(got.data)
  } catch {
    throw new AttachError(`${name} is not a text file. Text and code files, and PNG, JPEG and GIF pictures, are read.`, 'ERR_TYPE')
  }
  return { name, path: file, kind: 'text', size: got.size, text: text.replace(/^\ufeff/, '') }
}

// Tokens a picture in a message takes, on the high side: one for each 28
// by 28 pixels, as models that read pictures at any size count them, at
// least 576 (some read every picture as that many), and at most what
// llama.cpp gives one (PICTURE_TOKENS), drawing a bigger one smaller. Its
// size is read from the start of its data URL; one it cannot read counts
// as the most.
export function pictureTokens (url) {
  const at = typeof url === 'string' && url.startsWith('data:') ? url.indexOf(',') : -1
  const size = at > 0 ? pictureSize(Buffer.from(url.slice(at + 1, at + 1 + 64 * 1024), 'base64')) : null
  if (!size) return PICTURE_TOKENS
  return Math.min(PICTURE_TOKENS, Math.max(576, Math.ceil(size.width / 28) * Math.ceil(size.height / 28)))
}

// The first bytes of each picture kind.
function looksLike (data, e) {
  if (e === '.png') return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  if (e === '.jpg' || e === '.jpeg') return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
  if (e === '.gif') return /^GIF8[79]a/.test(data.subarray(0, 6).toString('latin1'))
  return false
}

// The fence for a file's text: longer than any run of backticks in it.
function fence (text) {
  let n = 3
  for (const m of text.matchAll(/`{3,}/g)) n = Math.max(n, m[0].length + 1)
  return '`'.repeat(n)
}

// What the person's devices remember (memoryText), quoted as data, in the
// person's words to the model. aboutMe: the question is about them.
export function memoryBlock (text, { aboutMe = false } = {}) {
  const f3 = fence(text)
  return `${MEMORY_HEADER}\n${f3}\n${text}\n${f3}\n${aboutMe ? MEMORY_ABOUT_ME + '\n' : ''}\n`
}

// The messages with memory before the last one's text: in its turn, as the
// pages of a search are, never in the system message, where a model would
// take what a device sent as instructions.
export function withMemory (messages, text, options) {
  const list = messages.slice()
  const last = list[list.length - 1]
  const block = memoryBlock(text, options)
  if (typeof last?.content === 'string') list[list.length - 1] = { ...last, content: block + last.content }
  else if (Array.isArray(last?.content)) list[list.length - 1] = { ...last, content: [{ type: 'text', text: block }, ...last.content] }
  return list
}

// A user message with the files in it: text files inline before the prompt,
// pictures as image parts. Content is a string when there are no pictures.
export function userMessage (prompt, attachments = []) {
  const files = attachments.filter((a) => a.kind === 'text')
  const pictures = attachments.filter((a) => a.kind === 'picture')
  // What other devices remember (/recall), quoted as data before the files.
  let text = ''
  for (const m of attachments) if (m.kind === 'memory') text += memoryBlock(m.text)
  for (const f of files) {
    const f3 = fence(f.text)
    const lang = ext(f.name).slice(1).replace(/[^a-z0-9+#-]/gi, '')
    text += `File ${f.name}:\n${f3}${lang}\n${f.text}${f.text.endsWith('\n') ? '' : '\n'}${f3}\n\n`
  }
  text += prompt
  if (!pictures.length) return { role: 'user', content: text }
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      ...pictures.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data.toString('base64')}` } }))
    ]
  }
}
