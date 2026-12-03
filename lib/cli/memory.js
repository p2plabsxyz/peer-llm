// What the chat keeps of its conversations while mesh memory is on
// (`/mesh-memory on`, `meshMemory` in cli.json): each question typed here
// and its answer, as PeerSky keeps its own chats with AI. The person's
// other devices in the mesh memory pool read it through the SDK's mesh
// memory (their askMemory, the search here), and the chat reads it with
// what they remember for a question that bears on it. Off, nothing new is
// kept and nothing is shared.
//
// It is state/chat-memory.json in the data folder, next to the mesh codes
// and this device's keys, and kept as they are: readable by this user only
// (0600 in a 0700 folder) and written whole. It is not encrypted: Node has
// no keychain here to hold a key, and a key next to the file would lock
// nothing. Anyone who can read the data folder can read it, as they can
// join the meshes with its codes.
//
// Only the person's own turns here write to it: a question from another
// device only reads.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { FileStorage } from '../node/storage.js'
import { asksAboutSelf, tellsOfSelf } from '../web/need.js'
import { memoryAsk } from '../intent.js'
import { oneLine } from './text.js'
import { withoutCitations } from '../citations.js'

export const CHAT_MEMORY = Object.freeze({
  // Prompts and answers kept, the oldest let go first, and characters of
  // each, as PeerSky on the phone keeps them.
  entries: 500,
  chars: 8000,
  // Characters of one item another device gets.
  shareChars: 1200,
  // Exchanges the chat gives its model for a question, and characters of
  // all of them, as PeerSky's AI Chat.
  exchanges: 4,
  modelChars: 2400
})

// The app the items say they are from.
export const MEMORY_APP = 'peer-llm'
const NAME = 'chat-memory'
const SESSION = /^[0-9a-f]{16}$/
// The words memory goes by, as PeerSky's own memory picks them
// (src/pages/p2p/ai-chat/memory.js on the desktop, app/ai/ai-memory.mjs on
// the phone): four letters or more and not too common, or three letters
// with no digit ("dog", "cat", "car") and not a filler ("day", "fix", "fun").
const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu
const COMMON = new Set(('about above after again against also among another because been before being below between both cannot could does doing down during each every from further have having here hers herself himself into itself just like more most much must myself never only other ought ours over same shall should some such than that their theirs them themselves then there these they this those through under until upon very want were what when where which while whom will with within without would your yours yourself note notes please thanks thank write make made using used need know think good great well really still even maybe sure okay answer question today tomorrow yesterday time thing things something anything everything nothing people person ' +
  'help pick choose give show tell list lists create build find explain describe idea ideas short simple quick easy best kind sort type plan plans start').split(' '))
const SHORT_COMMON = new Set('the and for are but not you all any can had her was one our out day get has him his how its let may new now old see two way who why did got use say she too yes yet off own per via etc ago bit lot few far put set try ask end top big add fix fun bad odd saw met nor hey bye thx lol yep nah wow omg hmm huh umm yay ugh aww pls plz'.split(' '))
// Words that say a question is about the past, not what it is about.
const PAST = new Set('remember remembered recall recalled earlier previous previously said told asked mentioned talked discussed spoke last latest newest recent recently lately chat session conversation device'.split(' '))

function words (text) {
  const out = []
  for (const match of String(text || '').slice(0, CHAT_MEMORY.chars).toLowerCase().matchAll(WORD)) {
    const word = match[0].replace(/['’]s$/, '').replace(/['’-]+$/, '')
    const counts = word.length > 3 ? !COMMON.has(word) && !/^\d+$/.test(word) : word.length === 3 && /^\p{L}+$/u.test(word) && !SHORT_COMMON.has(word)
    if (counts) out.push(word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word)
  }
  return out
}

/** A new conversation's id, for what it keeps. */
export function newSession () {
  return randomBytes(8).toString('hex')
}

function cleanEntry (raw) {
  if (!raw || typeof raw !== 'object') return null
  const { ts, sessionId, role, content } = raw
  if (typeof ts !== 'string' || !Number.isFinite(Date.parse(ts)) || !SESSION.test(sessionId) || (role !== 'user' && role !== 'assistant')) return null
  if (typeof content !== 'string' || !content.trim()) return null
  return { ts, sessionId, role, content: content.slice(0, CHAT_MEMORY.chars) }
}

function cut (text, max) {
  const value = String(text || '').trim()
  return value.length > max ? value.slice(0, max - 1).trimEnd() + '…' : value
}

/**
 * Whether memory may answer a question at all: it has words that say what
 * it is about, or it is about the person or what was said before. "hi" is
 * not. Only these go to the person's other devices.
 */
export function bearsOnMemory (question) {
  const text = String(question || '').slice(0, 2000)
  return words(text).some((w) => !PAST.has(w)) || asksAboutSelf(text) || memoryAsk(text) === 'remember'
}

/**
 * Exchanges as memory picks from them, oldest first: a question and its
 * answer, kept at one time in one chat, or items another device sent with
 * one time. Each { entries: [{ role, content }], at, session, device, words,
 * said, says }: words, the words it is about (words()), and said, those of
 * the person's own part; says, whether the person told something of
 * themselves in it ("my dog is called Biscuit").
 */
export function exchangesOf (list) {
  const out = []
  const open = new Map()
  for (const e of list) {
    // An answer kept before memory left out its web citations has them
    // still: they never go to the model, nor to another device.
    const content = e.role === 'assistant' ? withoutCitations(e.content) : typeof e.content === 'string' ? e.content : ''
    if (!content.trim()) continue
    const key = `${e.device?.id || ''}\0${e.session || ''}\0${e.at}`
    let ex = open.get(key)
    if (!ex) {
      ex = { entries: [], at: e.at, session: e.session || '', device: e.device || null, app: e.app || MEMORY_APP, words: new Set(), said: new Set(), says: false }
      open.set(key, ex)
      out.push(ex)
    }
    ex.entries.push({ role: e.role, content })
    for (const word of words(content)) {
      ex.words.add(word)
      if (e.role === 'user') ex.said.add(word)
    }
    if (e.role === 'user' && tellsOfSelf(content)) ex.says = true
  }
  return out
}

/**
 * The exchanges that bear on a question, closest first, then newest. One
 * counts when it shares `need` of the question's words with it, or one for
 * a question about what was said before. A question about the person
 * ("what's my dog's name?") gets what they told of themselves ("my dog is
 * called Biscuit"): the statements that share a word with it, or with none
 * that do ("what do you know about me?"), all of them, as PeerSky picks
 * them. Their own words count there, never the answer's guesses ("is
 * Biscuit your dog?"). A question about the past with no word in common
 * gets the newest. '' gets the newest.
 */
export function pickExchanges (exchanges, question, { need = 1 } = {}) {
  const newest = (a, b) => b.at - a.at
  const text = String(question || '').trim()
  if (!text) return exchanges.slice().sort(newest)
  const asked = new Set(words(text).filter((w) => !PAST.has(w)))
  const self = asksAboutSelf(text)
  const shared = new Map()
  for (const ex of exchanges) {
    const words = self ? ex.said : ex.words
    let n = 0
    for (const word of asked) if (words.has(word)) n++
    shared.set(ex, n)
  }
  const best = (list) => list.sort((a, b) => shared.get(b) - shared.get(a) || newest(a, b))
  if (self) {
    const told = exchanges.filter((ex) => ex.says)
    const close = told.filter((ex) => shared.get(ex) > 0)
    if (told.length) return best(close.length ? close : told)
  }
  const back = memoryAsk(text) === 'remember'
  const least = back ? 1 : Math.max(1, Math.min(need, asked.size))
  const picked = asked.size ? exchanges.filter((ex) => shared.get(ex) >= least) : []
  if (picked.length) return best(picked)
  if (back) return exchanges.slice().sort(newest).slice(0, 1)
  return []
}

export class ChatMemory {
  // dir: the data folder.
  constructor (dir, { now = () => Date.now() } = {}) {
    this.storage = new FileStorage(path.join(dir, 'state'))
    this.now = now
    // Mesh memory on: it keeps, and it answers the person's devices. The
    // chat sets it, as /mesh-memory does.
    this.enabled = false
    this.data = null
    this.loading = null
    // exchangesOf all it keeps, made again after each change.
    this.built = null
    // What a question from another device reads: nothing while off. For
    // the SDK's meshMemory.search.
    this.search = async ({ query = '', limit } = {}) => this.enabled ? this.items(query, { limit }) : []
  }

  async load () {
    if (this.data) return this.data
    if (!this.loading) {
      this.loading = this.storage.get(NAME).then((raw) => {
        const entries = Array.isArray(raw?.entries) ? raw.entries.slice(-CHAT_MEMORY.entries).map(cleanEntry).filter(Boolean) : []
        this.data = { version: 1, entries }
        return this.data
      }).finally(() => { this.loading = null })
    }
    return this.loading
  }

  /**
   * Keeps one exchange: what the person typed and the answer, at one time.
   * The answer without its web citations, the sources listed after it
   * included: in another chat they point at sources that chat never had.
   * Nothing while off, or with no text on either side.
   */
  async keep ({ session, question, answer }) {
    const said = withoutCitations(answer)
    if (!this.enabled || !SESSION.test(session) || typeof question !== 'string' || !question.trim() || !said.trim()) return false
    const data = await this.load()
    const ts = new Date(this.now()).toISOString()
    for (const [role, content] of [['user', question], ['assistant', said]]) data.entries.push({ ts, sessionId: session, role, content: content.slice(0, CHAT_MEMORY.chars) })
    if (data.entries.length > CHAT_MEMORY.entries) data.entries.splice(0, data.entries.length - CHAT_MEMORY.entries)
    this.built = null
    await this.storage.put(NAME, data)
    return true
  }

  /** Forgets all of it. Resolves to the exchanges it had. */
  async clear () {
    const data = await this.load()
    const had = this.all(data).length
    data.entries = []
    this.built = null
    await this.storage.put(NAME, data)
    return had
  }

  all (data) {
    if (!this.built) this.built = exchangesOf(data.entries.map((e) => ({ at: Date.parse(e.ts), session: e.sessionId, role: e.role, content: e.content })))
    return this.built
  }

  /**
   * The exchanges kept here that bear on a question, best first
   * (pickExchanges). skip: the conversation going on now, which the model
   * has already.
   */
  async exchanges (question, { skip = '', need = 1 } = {}) {
    const all = this.all(await this.load())
    return pickExchanges(skip ? all.filter((ex) => ex.session !== skip) : all, question, { need })
  }

  /**
   * What another device gets for a question: mesh memory items [{ text,
   * role, app, at }], whole exchanges, best first, at most `limit`.
   */
  async items (query, { limit = 8 } = {}) {
    const max = Math.max(1, Math.min(16, Number.isInteger(limit) ? limit : 8))
    const out = []
    for (const ex of await this.exchanges(query)) {
      const items = ex.entries.map((e) => ({ text: cut(e.content, CHAT_MEMORY.shareChars), role: e.role, app: MEMORY_APP, at: ex.at }))
      if (out.length + items.length > max) {
        // One exchange longer than the limit: its first items.
        if (!out.length) out.push(...items.slice(0, max))
        break
      }
      out.push(...items)
    }
    return out
  }
}

/**
 * Exchanges as memory items another device sent them (the SDK's askMemory
 * items, each with its device), for pickExchanges.
 */
export function deviceExchanges (items) {
  const list = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) continue
    list.push({ at: Number.isSafeInteger(item.at) ? item.at : 0, device: { id: String(item.device?.id || ''), name: oneLine(item.device?.name || '', 40) }, app: item.app, role: item.role === 'user' ? 'user' : item.role === 'assistant' ? 'assistant' : 'note', content: item.text })
  }
  return exchangesOf(list)
}
