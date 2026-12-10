// Sharing an agent: one text a person can copy to someone else, as a mesh
// invite is (lib/secret.js). It starts with a prefix that says what it is
// and which version, and ends with a checksum, so a cut or mistyped invite
// is refused instead of half read.
//
// An invite carries what makes the agent: its name, picture, instructions,
// tool switches, starters and answer style. It is built from that list and
// nothing else, so an agent's memory, its notes and files, its chats, its
// model and what it knows cannot ride along.
//
// Whoever opens one gets it through normalizeAgent, with every writing
// tool set to ask first, whatever the sender had.

import { AgentError } from './agent-text.js'
import { normalizeAgent, AGENT_SWITCHES } from './agent-def.js'

/** What an agent invite starts with: the kind and the version. */
export const AGENT_INVITE_PREFIX = 'aiagent1'
/** The longest invite, in characters after the prefix. */
export const AGENT_INVITE_MAX = 48 * 1024

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const VALUES = new Map([...ALPHABET].map((ch, i) => [ch, i]))
const CHECK_BYTES = 4

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

// White space, and what takes no room: a soft hyphen, zero width spaces
// and joiners, a word joiner, a byte order mark.
function filler (c) {
  return c <= 0x20 || c === 0x7f || c === 0x85 || c === 0xa0 || c === 0xad || c === 0x1680 || (c >= 0x2000 && c <= 0x200d) ||
    c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x2060 || c === 0x3000 || c === 0xfeff
}

function bad (message) {
  return new AgentError(message, 'ERR_BAD_INVITE')
}

function toUtf8 (text) {
  const out = []
  for (const ch of text) {
    let c = ch.codePointAt(0)
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return out
}

// Strict: bytes that are not UTF-8 as toUtf8 writes it give null.
function fromUtf8 (bytes) {
  let out = ''
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]
    const more = b < 0x80 ? 0 : b >= 0xc2 && b < 0xe0 ? 1 : b >= 0xe0 && b < 0xf0 ? 2 : b >= 0xf0 && b < 0xf5 ? 3 : -1
    if (more === -1 || i + more >= bytes.length) return null
    let c = more === 0 ? b : b & (0xff >> (more + 2))
    for (let k = 1; k <= more; k++) {
      const next = bytes[i + k]
      if ((next & 0xc0) !== 0x80) return null
      c = (c << 6) | (next & 63)
    }
    const least = [0, 0x80, 0x800, 0x10000][more]
    if (c < least || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) return null
    out += String.fromCodePoint(c)
    i += more + 1
  }
  return out
}

function encode64 (bytes) {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63]
  }
  if (i + 1 === bytes.length) {
    const n = bytes[i] << 16
    out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63]
  } else if (i + 2 === bytes.length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63]
  }
  return out
}

// null for a character outside the alphabet or a length no bytes give.
function decode64 (text) {
  if (text.length % 4 === 1) return null
  const out = []
  for (let i = 0; i < text.length; i += 4) {
    const part = text.slice(i, i + 4)
    let n = 0
    for (let k = 0; k < 4; k++) {
      const v = k < part.length ? VALUES.get(part[k]) : 0
      if (v === undefined) return null
      n = (n << 6) | v
    }
    out.push((n >> 16) & 255)
    if (part.length > 2) out.push((n >> 8) & 255)
    if (part.length > 3) out.push(n & 255)
  }
  return out
}

// CRC-32, to catch a cut or changed invite. It proves nothing about who
// made it: anyone can write an invite, which is why an opened one asks
// first for every write.
function checksum (bytes) {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  c = (c ^ 0xffffffff) >>> 0
  return [c >>> 24, (c >>> 16) & 255, (c >>> 8) & 255, c & 255]
}

/**
 * The invite for an agent: one text to copy. It carries the agent's name,
 * picture, instructions, tool switches, starters and answer style, and
 * nothing else of it.
 * @param {object} agent Checked with normalizeAgent first, which throws
 *   for one that is not an agent.
 * @returns {string}
 */
export function encodeAgentInvite (agent) {
  const a = normalizeAgent(agent)
  // Built from this list. A field added to agents later is not shared
  // until it is added here.
  const payload = {
    name: a.name,
    picture: a.picture,
    instructions: a.instructions,
    tools: Object.keys(AGENT_SWITCHES).filter((name) => a.tools[name]),
    starters: a.starters,
    style: a.style
  }
  const bytes = toUtf8(JSON.stringify(payload))
  const invite = AGENT_INVITE_PREFIX + encode64([...bytes, ...checksum(bytes)])
  if (invite.length - AGENT_INVITE_PREFIX.length > AGENT_INVITE_MAX) throw new AgentError('This agent is too large to share', 'ERR_BAD_AGENT')
  return invite
}

/**
 * The agent in an invite, ready for the editor: checked by normalizeAgent,
 * with nothing it knows, no memory of its own, `aboutMe` off, the model on
 * auto and every writing tool on "ask", whatever the invite says. Anything that is not a
 * whole, well-formed invite throws an error with `code: 'ERR_BAD_INVITE'`.
 * @param {string} text
 * @returns {object}
 */
export function decodeAgentInvite (text) {
  if (typeof text !== 'string') throw bad('This is not an agent invite')
  // Before anything is read: an invite of any agent fits in this, with
  // room for the spaces and line breaks an app may have put in it.
  if (text.length > 2 * AGENT_INVITE_MAX) throw bad('This agent invite is too long')
  // Pasted from a chat: spaces, line breaks and the characters some apps
  // put in a long word to wrap it do not matter. Case does.
  let trimmed = ''
  for (const ch of text) if (!filler(ch.codePointAt(0))) trimmed += ch
  if (!trimmed.startsWith(AGENT_INVITE_PREFIX)) throw bad('This is not an agent invite')
  const body = trimmed.slice(AGENT_INVITE_PREFIX.length)
  if (body.length > AGENT_INVITE_MAX) throw bad('This agent invite is too long')
  const bytes = decode64(body)
  if (!bytes || bytes.length <= CHECK_BYTES || encode64(bytes) !== body) throw bad('This agent invite is damaged')
  const data = bytes.slice(0, -CHECK_BYTES)
  const sum = checksum(data)
  if (bytes.slice(-CHECK_BYTES).some((b, i) => b !== sum[i])) throw bad('This agent invite is damaged')
  const json = fromUtf8(data)
  let payload = null
  try {
    payload = json === null ? null : JSON.parse(json)
  } catch {}
  if (!plain(payload)) throw bad('This agent invite is damaged')

  // Every field it carries has the type it should. Anything else in it is
  // never looked at.
  const strings = (list) => Array.isArray(list) && list.every((s) => typeof s === 'string')
  const { name, picture, instructions, tools, starters, style } = payload
  const shaped = typeof name === 'string' && typeof picture === 'string' && typeof instructions === 'string' &&
    strings(tools) && strings(starters) && plain(style) && typeof style.kind === 'string' &&
    (style.text === undefined || typeof style.text === 'string')
  if (!shaped) throw bad('This agent invite is damaged')
  const switches = {}
  for (const key of Object.keys(AGENT_SWITCHES)) switches[key] = tools.includes(key)
  try {
    return normalizeAgent({
      name,
      picture,
      instructions,
      tools: switches,
      starters,
      style: { kind: style.kind, text: style.text },
      // Never the sender's: a write always asks the person who added it.
      ask: { writeNotes: 'ask' },
      // Someone else's instructions do not get what the app remembers about
      // this person until they turn it on.
      aboutMe: false
    })
  } catch {
    throw bad('This agent invite is damaged')
  }
}
