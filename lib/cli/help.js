// The chat answers questions about peer-llm from peer-llm's own help and
// docs, as PeerSky's AI Chat answers questions about PeerSky from PeerSky's:
// first lib/cli/help.md, the steps with the commands' own names, then the
// chat's commands as lib/cli/commands.js has them, then docs/cli.md, the
// README and docs/security.md. They ship in the npm package (package.json
// "files"). They are split into sections by heading, and the few sections
// that best match the question go to the model with it, in the system
// message. A question about peer-llm is never searched on the web: other
// projects use these words too, and their pages led small models away.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMMANDS } from './commands.js'
import { webNeed } from '../web/need.js'

// The package's own folder.
const ROOT = fileURLToPath(new URL('../../', import.meta.url))

// The docs the chat reads, fixed here: nothing a prompt says picks a file.
// skip leaves out a section and everything under it; skipOwn only its own
// text. Both match the start of a heading.
export const HELP_SOURCES = Object.freeze([
  { file: 'lib/cli/help.md', title: 'peer-llm help', steps: true, skipOwn: ['peer-llm help'] },
  { file: 'docs/cli.md', title: 'The peer-llm command', skip: ['Exit codes', 'Environment'] },
  { file: 'README.md', title: 'About peer-llm', skip: ['Use it from code', 'Tests and benchmarks', 'Contributing', 'License', 'Citation', 'Docs'] },
  { file: 'docs/security.md', title: 'Security and privacy', tags: 'privacy private', skip: ['Pipelines and llama.cpp', 'llama-server', 'Answer sizes'] }
])

export const MAX_FILE_BYTES = 256 * 1024
export const SECTION_CHARS = 1500
export const MAX_PICKS = 4
export const MAX_DOCS_BYTES = 6000
// Docs go only where this much still fits beside the conversation.
export const MIN_DOCS_BYTES = 1000
const MAX_QUESTION_CHARS = 2000
const MAX_QUESTION_TERMS = 48

// What comes before the docs.
export const DOCS_INTRO = 'Below are parts of peer-llm\'s own help and docs that match the question. ' +
  'You are the chat of peer-llm, in a terminal. Answer from them, with the exact commands they give, such as /create or /recall. ' +
  'If they do not cover what was asked, say that the help does not cover it and that /help lists the commands, instead of guessing. ' +
  'Never answer with other apps or projects that have the same name.'

// How sure a match must be, as in PeerSky's own help (src/llm/help.js): a
// question that names peer-llm, one of its commands or options, or a thing
// of its own needs one section that scores SCORE_NAMED. One that names none
// needs a section that scores SCORE_UNNAMED, matches two of its words, and
// matches most of what it says (COVERAGE, its words weighed by how rare
// they are in the docs). A follow-up to a question that named one needs
// the same, with a lower score.
const SCORE_NAMED = 2
const SCORE_UNNAMED = 1.5
const SCORE_FOLLOW_UP = 1.5
const COVERAGE = 0.75
const RELATIVE_CUTOFF = 0.5
const STEPS_BOOST = 1.5
const INTRO_BOOST = 1.2
const HEADING_WEIGHT = 3
const K1 = 1.2
const B = 0.75

// Words that make a question about peer-llm, written as terms() gives them:
// SURE ones on their own (peer-llm, a command of the chat, an option), the
// others with a section that scores SCORE_NAMED.
const SURE = new Set(['peerllm', 'aimesh', 'slashcommand'])
const NAMES = new Set([...SURE, ...['mesh', 'meshmemory', 'publicmesh', 'recall', 'lend', 'localapi', 'llamacpp'].map(stem)])
// What peer-llm is about: a question that names none of these is not about
// it, however its words match the docs ("plan a trip" is no round trip).
const TOPICS = new Set(['model', 'mesh', 'device', 'lend', 'memory', 'gpu', 'ram', 'vram', 'quantization', 'quant', 'gguf', 'download', 'pull',
  'huggingface', 'llama', 'context', 'ctx', 'token', 'api', 'port', 'web', 'search', 'think', 'thinking', 'attach', 'theme', 'public', 'stage',
  'split', 'pipeline', 'delegate', 'recall', 'join', 'invite', 'serve', 'node', 'peer', 'setting', 'option', 'flag', 'command', 'privacy', 'lan',
  'dht', 'bootstrap', 'cli', 'terminal', 'guess', 'computer', 'phone', 'laptop', 'lending', 'share', 'sharing', 'folder'].map(stem))
// Words about this chat itself: a question with only these ("what commands
// are there?", "which options can I set?") is about the chat.
const CHAT_WORDS = new Set(['command', 'slash', 'flag', 'option', 'setting', 'shortcut', 'key', 'keyboard', 'feature', 'cli', 'chat', 'terminal'].map(stem))

const ALIASES = [
  [/\bpeer[\s-]*llm\b/g, 'peerllm'],
  [/\bai[\s-]*mesh\b/g, 'aimesh'],
  [/\bmesh[\s-]+memory\b/g, 'meshmemory'],
  [/\bpublic[\s-]+mesh\b/g, 'publicmesh'],
  [/\blocal[\s-]+api\b/g, 'localapi'],
  [/\bslash[\s-]+commands?\b/g, 'slashcommand'],
  [/\bllama[\s.-]*cpp\b/g, 'llamacpp'],
  [/\bhugging[\s-]*face\b/g, 'huggingface'],
  [/\bprivate(?:ly)?\b|\bprivacy\b/g, 'privacy']
]

const STOP = new Set(('a about above after again all also am an and any are as at be because been before being below ' +
  'between both but by can could did do does doing done down during each few for from further had has have having he ' +
  'her here hers him his how i if in into is it its itself just let lets me more most my myself no nor not now of off on ' +
  'once only or other our ours out over own please same she should so some such tell than that the their them then there ' +
  'these they this those through to too under until up very was we were what whats when where which while who whom why ' +
  'will with would you your yours yourself thing things something anything way ways want need know like get got use used ' +
  'using explain show give help really maybe http https www com org html md list there available ' +
  'cant cannot dont doesnt isnt wont didnt arent ' +
  'hi hello hey thanks thank thx ok okay yes yeah cool great nice bye').split(' '))

// Endings off, so "lending", "lends" and "lend" meet.
export function stem (word) {
  let w = word
  if (w.length <= 3 || /\d/.test(w)) return w
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
  if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3)
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2)
  else if (/(?:sh|ch|x|z|ss)es$/.test(w)) w = w.slice(0, -2)
  else if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1)
  if (/([^aeiouls])\1$/.test(w)) w = w.slice(0, -1)
  if (w.endsWith('e') && w.length > 4) w = w.slice(0, -1)
  return w
}

// The chat's commands and the options of bin/peer-llm.js, as names: "/web"
// and "--port" in a question name peer-llm. The options are the ones
// docs/cli.md lists.
const COMMAND_NAMES = new Set(COMMANDS.map((c) => c.name))
const OPTION = /(?:^|\s)--([a-z][a-z-]{1,20})(?![\w-])/g
const COMMAND = /(?:^|[\s(`'"])\/([a-z][a-z-]{1,20})(?![\w/-])/g

/** The words of a text that count, endings off. */
export function terms (text) {
  let lower = String(text || '').toLowerCase()
  const extra = []
  for (const [pattern, name] of ALIASES) {
    const found = lower.match(pattern)
    if (found) for (let i = 0; i < found.length; i++) extra.push(name)
  }
  for (const m of lower.matchAll(COMMAND)) {
    if (COMMAND_NAMES.has(m[1])) extra.push('slashcommand', m[1].replace(/-/g, ''))
  }
  for (const m of lower.matchAll(OPTION)) extra.push('slashcommand', m[1].replace(/-/g, ''))
  if (extra.length) lower += ' ' + extra.join(' ')
  const out = []
  for (const word of lower.split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 2 || STOP.has(word)) continue
    out.push(stem(word))
  }
  return out
}

function cleanHeading (text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim()
}

function matchesHeading (heading, list = []) {
  const h = heading.toLowerCase()
  return list.some((entry) => {
    const e = entry.toLowerCase()
    return h === e || (h.startsWith(e) && !/[\p{L}\p{N}]/u.test(h[e.length]))
  })
}

// A line a model can read: no pictures or HTML, links as their text with
// their address when it is a web address. Inline code stays as it is.
function cleanLine (line) {
  return line.split(/(`[^`]*`)/).map((part, i) => i % 2
    ? part
    : part
      .replace(/<!--.*?(?:-->|$)/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi, '')
      .replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => label ? `${label} (${url})` : '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')).join('')
}

// A long doc's index (scripts/docs-index.mjs): a list of its headings, with
// no answer in it, so it is left out.
const DOC_INDEX = 'Contents'

/** The sections of one markdown doc: { path: [title, headings...], text }. */
export function splitSections (markdown, source = {}) {
  const sections = []
  const stack = []
  let lines = []
  let skipBelow = 0
  let skipThis = false
  let fence = null
  const flush = () => {
    const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    lines = []
    if (skipThis || skipBelow || !text) return
    const headings = stack.filter((s) => s.level > 1).map((s) => s.heading)
    sections.push({ path: [source.title || stack[0]?.heading || '', ...headings].filter(Boolean), text })
  }
  for (const line of String(markdown).split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (fence) {
      lines.push(line)
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length && !marker[2].trim()) fence = null
      continue
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length }
      lines.push(line)
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (!heading) {
      lines.push(cleanLine(line))
      continue
    }
    flush()
    const level = heading[1].length
    const text = cleanHeading(heading[2])
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop()
    stack.push({ level, heading: text })
    if (skipBelow && level <= skipBelow) skipBelow = 0
    if (!skipBelow && (matchesHeading(text, source.skip) || (level === 2 && text === DOC_INDEX))) skipBelow = level
    skipThis = matchesHeading(text, source.skipOwn)
  }
  flush()
  return sections
}

// Pieces of at most max characters, cut between paragraphs, then lines.
export function chunk (text, max = SECTION_CHARS) {
  const pieces = []
  let piece = ''
  const add = (part, joint) => {
    if (piece && piece.length + joint.length + part.length > max) {
      pieces.push(piece)
      piece = ''
    }
    piece = piece ? piece + joint + part : part
  }
  for (const paragraph of text.split(/\n\s*\n/)) {
    if (paragraph.length <= max) {
      add(paragraph, '\n\n')
      continue
    }
    for (const line of paragraph.split('\n')) {
      for (let i = 0; i < line.length || i === 0; i += max) add(line.slice(i, i + max), '\n')
    }
  }
  if (piece) pieces.push(piece)
  return pieces
}

// The chat's commands as a section of their own, from commands.js, so they
// are always the ones it has.
export function commandsSection () {
  const lines = COMMANDS.filter((c) => !c.hidden).map((c) => `- /${c.name}${c.args ? ' ' + c.args : ''}: ${c.help}`)
  return `# Commands of the chat\n\nThe commands of this chat, as /help lists them:\n\n${lines.join('\n')}\n`
}

/** The index: every section with its words counted, and how many sections have each word. */
export function buildIndex (docs) {
  const sections = []
  for (const { source, markdown } of docs) {
    for (const section of splitSections(markdown, source)) {
      for (const text of chunk(section.text)) {
        const counts = new Map()
        let length = 0
        const count = (words, weight) => {
          for (const word of words) {
            counts.set(word, (counts.get(word) || 0) + weight)
            length += weight
          }
        }
        count(terms(section.path.join(' ') + ' ' + (source.tags || '')), HEADING_WEIGHT)
        count(terms(text), 1)
        sections.push({ label: section.path.join(' > '), text, counts, length, intro: section.path.length === 1, steps: source.steps === true })
      }
    }
  }
  const df = new Map()
  for (const section of sections) for (const word of section.counts.keys()) df.set(word, (df.get(word) || 0) + 1)
  const average = sections.reduce((sum, s) => sum + s.length, 0) / (sections.length || 1)
  return { sections, df, average }
}

function idf (index, word) {
  const n = index.df.get(word) || 0
  return Math.log(1 + (index.sections.length - n + 0.5) / (n + 0.5))
}

function score (index, section, words) {
  let sum = 0
  let matched = 0
  let weight = 0
  for (const word of words) {
    const tf = section.counts.get(word)
    if (!tf) continue
    matched++
    const rare = idf(index, word)
    weight += rare
    sum += rare * tf * (K1 + 1) / (tf + K1 * (1 - B + B * section.length / index.average))
  }
  return { sum, matched, weight }
}

// A section in the prompt: its doc and its own heading, not the headings
// above it, which a small model read as a menu.
function heading (label) {
  const parts = label.split(' > ')
  if (parts[0] === 'peer-llm help' && parts.length > 1) return `${parts.at(-1)}:`
  return parts.length > 1 ? `${parts[0]}, part "${parts.at(-1)}":` : `${parts[0]}:`
}

/**
 * The sections that answer a question about peer-llm, best first, or none
 * when the question is not about peer-llm. context is the person's message
 * before this one: a name in it counts for a follow-up that names nothing
 * ("and how do I leave it?").
 */
export function searchHelp (index, question, { context = '', maxBytes = MAX_DOCS_BYTES } = {}) {
  if (!index?.sections?.length || maxBytes < MIN_DOCS_BYTES) return []
  const own = [...new Set(terms(String(question || '').slice(0, MAX_QUESTION_CHARS)))].slice(0, MAX_QUESTION_TERMS)
  if (!own.length) return []
  const sure = own.some((w) => SURE.has(w))
  const named = sure || own.some((w) => NAMES.has(w))
  const aboutChat = own.every((w) => CHAT_WORDS.has(w))
  const carried = named || aboutChat || !context ? [] : [...new Set(terms(String(context).slice(0, MAX_QUESTION_CHARS)))].filter((w) => NAMES.has(w))
  // Writing, maths, code, small talk and personal chat are the model's own
  // work, unless they name peer-llm: the docs' examples have a haiku too.
  if (!named && !aboutChat && webNeed(question) === 'no') return []
  if (!named && !aboutChat && !carried.length && !own.some((w) => TOPICS.has(w))) return []
  const scored = []
  for (const section of index.sections) {
    const mine = score(index, section, own)
    if (!mine.matched) continue
    let total = mine.sum + (carried.length ? score(index, section, carried).sum : 0)
    if (section.intro) total *= INTRO_BOOST
    if (section.steps) total *= STEPS_BOOST
    scored.push({ section, own: mine.sum, matched: mine.matched, weight: mine.weight, total })
  }
  if (!scored.length) return []
  scored.sort((a, b) => b.total - a.total)
  const asked = own.reduce((sum, w) => sum + idf(index, w), 0)
  const enough = carried.length ? SCORE_FOLLOW_UP : SCORE_UNNAMED
  const about = named || aboutChat
    ? scored.some((s) => s.own >= SCORE_NAMED || aboutChat || sure)
    : scored.some((s) => s.own >= enough && s.matched >= Math.min(2, own.length) && s.weight >= asked * COVERAGE)
  if (!about) return []
  const best = scored[0]
  return fit(scored.filter((s) => s.total >= best.total * RELATIVE_CUTOFF), maxBytes)
}

function fit (list, maxBytes) {
  const picks = []
  let used = 0
  for (const s of list) {
    if (picks.length >= MAX_PICKS) break
    let text = s.section.label ? `${heading(s.section.label)}\n${s.section.text}` : s.section.text
    const bytes = Buffer.byteLength(text) + (picks.length ? 2 : 0)
    if (used + bytes > maxBytes) {
      if (picks.length) continue
      text = Buffer.from(text).subarray(0, maxBytes).toString('utf8').replace(/�$/, '')
    }
    picks.push({ label: s.section.label, text })
    used += Buffer.byteLength(text) + (picks.length > 1 ? 2 : 0)
  }
  return picks
}

async function readCapped (file) {
  let handle
  try {
    handle = await fs.open(file, 'r')
    const info = await handle.stat()
    if (!info.isFile()) return null
    const size = Math.min(info.size, MAX_FILE_BYTES)
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

const loaded = new Map()

/** The index of the help, read once. A doc that is missing is left out. */
export function loadHelpIndex (root = ROOT) {
  if (!loaded.has(root)) {
    loaded.set(root, (async () => {
      const docs = []
      for (const [i, source] of HELP_SOURCES.entries()) {
        const markdown = await readCapped(path.join(root, source.file))
        if (markdown) docs.push({ source, markdown })
        // The commands go right after the steps.
        if (i === 0) docs.push({ source: { file: 'lib/cli/commands.js', title: 'Commands of the chat', steps: true }, markdown: commandsSection() })
      }
      return buildIndex(docs)
    })().catch(() => buildIndex([])))
  }
  return loaded.get(root)
}

/**
 * The help for the person's last message, as text for the system message,
 * or '' when it is not about peer-llm. previous: the message before it.
 */
export async function helpFor (question, { previous = '', maxBytes = MAX_DOCS_BYTES, root = ROOT } = {}) {
  const picks = searchHelp(await loadHelpIndex(root), question, { context: previous, maxBytes })
  return picks.length ? `${DOCS_INTRO}\n\n${picks.map((p) => p.text).join('\n\n')}` : ''
}
