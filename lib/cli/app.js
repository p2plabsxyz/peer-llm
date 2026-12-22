// The interactive mode: a chat with your mesh in the terminal, with the
// mesh's state pinned at the top and slash commands for models, meshes and
// options. bin/peer-llm.js starts the node and hands it here.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Screen } from './screen.js'
import { KeyParser } from './keys.js'
import { Editor } from './editor.js'
import { MarkdownStream } from './markdown.js'
import { indented, wrap } from './lines.js'
import { makeTheme, colorDepth, seg, S, THEMES, findTheme } from './style.js'
import { smallBird } from './bird.js'
import { oneLine, bytes, width, truncate, lendsText } from './text.js'
import * as V from './views.js'
import { COMMANDS, findCommand, matchCommands } from './commands.js'
import { parsePaths, looksDropped, allFiles, readAttachment, userMessage, withMemory, pictureTokens, MAX_FILES } from './attach.js'
import { memoryLabel, memoryLine, memoryText, memoryDevices, MESH_MEMORY_OFF } from './recall.js'
import { newSession, deviceExchanges, pickExchanges, bearsOnMemory, CHAT_MEMORY } from './memory.js'
import { makeFetchText } from './fetch.js'
import { webSearch, needsNoWeb, messageText, mayBeOutOfDate, smallModel, askedToSearch, asksAboutSelf, linksIn, linkLabel, linkProblem, readLink, withPages, MAX_LINKS } from '../web/index.js'
import { askedToMake, memoryAsk } from '../intent.js'
import { MeshError, planError } from '../mesh.js'
import { helpFor } from './help.js'
import { pickProjector } from '../node/models/hf.js'
import { projectorNeed } from '../layers.js'

const GiB = 1024 ** 3
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
// Room kept for the answer when a conversation is cut to fit the context.
const ANSWER_ROOM = 1536
// With web search off, links are not opened.
export const LINKS_NEED_WEB = 'Reading links needs web search. `/web on` turns it on; then send it again.'
// The longest text of linked pages a chat takes, as PeerSky's AI Chat reads them.
const MAX_LINK_CHARS = 24000

// The answer's text as it is kept for the next turns: with its sources
// after it, as PeerSky's AI Chat keeps them, so "what did the second one
// say?" has them.
export function withSourceList (answer, sources) {
  const list = (Array.isArray(sources) ? sources : []).filter((s) => Number.isInteger(s?.n) && typeof s.url === 'string').slice(0, 12)
  if (!list.length) return answer
  return `${String(answer).trimEnd()}\n\nSources:\n${list.map((s) => `${s.n}. ${oneLine(s.title || s.url, 200)} (${oneLine(s.url, 400)})`).join('\n')}`
}

// Under an answer to a question about what was said before, about the
// person, or about what their other devices remember, when no memory went
// with it: with mesh memory off, how to turn it on; on, that nothing bears
// on it. And under one about a device's memory as in RAM.
export const REMEMBER_OFF = 'This chat keeps no memory of past conversations while mesh memory is off. `/mesh-memory on` lets it read what your devices remember, and keep its own chats for them.'
export const REMEMBER_ON = 'Nothing your devices remember bears on this. `/recall <words>` asks them with other words.'
export const DEVICE_MEMORY = '`/memory <GB>` sets the most memory this device lends (`/memory auto` lends what it can spare), `/lend on|off` turns lending on or off, and `/models` shows which models fit here.'
// What the model is told for such a question, so it makes up nothing.
const NO_PAST = 'This chat keeps no memory of earlier conversations, only this one. Never make up what was said before.'
const NOTHING_KEPT = 'Nothing from the person\'s earlier chats bears on this question. Never make up what was said before.'
// What /mesh-memory says.
export const MESH_MEMORY_ON_NOTE = 'Mesh memory is on. Your questions here read what your devices with it on remember, and this device keeps its chats for them to read. `/recall <words>` shows what they remember.'
export const MESH_MEMORY_OFF_NOTE = 'Mesh memory is off. This device asks no one what they remember, and keeps and shares nothing new. `/mesh-memory clear` forgets what it kept.'
// The longest a question waits for the devices of the pool, as PeerSky's AI
// Chat, and how long after the start a question waits for them to be found.
const DEVICES_WAIT = 3000
const POOL_WAIT = 8000

// Under the first answer searched with web search on by default.
export const WEB_ON_NOTE = 'Web search is on. `/web off` turns it off.'

// Under an answer that may be out of date, with web search off.
export const STALE_NOTE = 'This answer is from the model alone, so it may be out of date. `/web on` searches the web for questions like this.'
// When a model spent the whole answer on thinking. Some think whatever the
// chat asks (DeepSeek R1): `/think off` does not change those.
export const THOUGHT_ONLY = 'The model used all of its answer on thinking. `/think off` makes it answer straight away.'
export const THOUGHT_ONLY_ALWAYS = 'The model used all of its answer on thinking, which this one does even with thinking off. Ask again, or pick another with `/model`.'
// Two Ctrl+C within this long quit.
const QUIT_WINDOW = 2000
// Notes kept for /log.
const LOG_LINES = 200
// Starter models shown that fit, as in the desktop app.
const SHOWN = 6

// Tokens a list of messages takes, roughly: three characters a token, and
// each picture by its size (pictureTokens). A thousand a picture let a big
// screenshot, which took four, overrun the context in a long chat.
export function estimateTokens (messages) {
  let chars = 0
  let pictures = 0
  for (const m of messages) {
    if (typeof m?.content === 'string') chars += m.content.length
    else if (Array.isArray(m?.content)) {
      for (const p of m.content) {
        if (p?.type === 'text') chars += String(p.text || '').length
        else if (p?.type === 'image_url') pictures += pictureTokens(p.image_url?.url)
      }
    }
  }
  return Math.ceil(chars / 3) + pictures + messages.length * 8
}

// The characters of web pages a chat has room for, as the desktop app
// counts them.
export function sourceRoom (messages, contextTokens) {
  const used = estimateTokens(messages) + 2048 + 512
  return Math.max(1500, Math.min(8000, (contextTokens - used) * 3))
}

// Why devices of yours hold a request or turn it away, as they say it.
const WHY_ONE = { memory: 'is short of memory', slots: 'is busy with other requests', loading: 'is loading the model' }
const WHY_MANY = { memory: 'are short of memory', slots: 'are busy with other requests', loading: 'are loading the model' }

// What a run that waits says: { reason: 'memory' | 'busy', ahead, why,
// devices }, devices being the others it waits on, with their names. A
// model loading on this device names none.
export function waitingText (waiting) {
  const names = (Array.isArray(waiting?.devices) ? waiting.devices : []).map((d) => oneLine(d?.name || '', 30)).filter(Boolean)
  if (!names.length && !Array.isArray(waiting?.devices) && waiting?.why === 'loading') return 'Loading the model'
  const who = names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} more`
  const one = names.length === 1
  // A device that was running the answer has gone quiet; the mesh goes on.
  if (waiting?.reason === 'silent') return who ? `${who} ${one ? 'is' : 'are'} not answering, still trying` : 'A device is not answering, still trying'
  if (who && WHY_ONE[waiting?.why]) return `${who} ${(one ? WHY_ONE : WHY_MANY)[waiting.why]}, waiting`
  if (waiting?.reason === 'busy') return who ? `${who} ${one ? 'is' : 'are'} busy, waiting` : 'Waiting: your devices are busy or short of memory'
  const ahead = Number.isInteger(waiting?.ahead) && waiting.ahead > 0 ? ` (${waiting.ahead} ahead)` : ''
  return `Waiting for another answer${who ? ` on ${who}` : ''} to finish${ahead}`
}

// Why a link was not read, in words.
function whyNot (why) {
  return why === 'pdf-here' ? 'this chat reads no PDFs (PeerSky\'s AI Chat does)' : linkProblem(why)
}

// The chat's own answer when none of a question's links could be read.
function unreadText (unread) {
  if (unread.length === 1) return `I couldn't read ${linkLabel(unread[0].url)}: ${whyNot(unread[0].why)}.`
  return `I couldn't read these links:\n${unread.map((u) => `- ${linkLabel(u.url)}: ${whyNot(u.why)}`).join('\n')}`
}

function onOff (arg) {
  const a = String(arg || '').toLowerCase()
  if (['on', 'yes', 'true', '1'].includes(a)) return true
  if (['off', 'no', 'false', '0'].includes(a)) return false
  return null
}

function commonPrefix (list) {
  if (!list.length) return ''
  let p = list[0]
  for (const s of list) while (!s.startsWith(p)) p = p.slice(0, -1)
  return p
}

// What a line calls a mesh, as the welcome does: its name, or the start of
// its id while it has none.
function meshLabel (m) {
  return oneLine(m.name || m.id.slice(0, 12), 60)
}

// Words of a command line, with 'quotes' and "quotes" kept together.
function words (text) {
  const out = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

export class App {
  // node: { mesh, engine, store, hf, server }. settings: Settings. cfg: the
  // options in effect; fromFlags: the keys set on the command line.
  // memory: what the chat keeps of its conversations (memory.js), or null.
  constructor ({ node, settings, cfg, fromFlags = new Set(), input, output, env = process.env, version = '', dir = '', api = null, apiNote = null, notes = [], maxTokens = null, fetchText = null, memory = null, now = () => Date.now() }) {
    this.node = node
    this.mesh = node.mesh
    this.store = node.store
    this.engine = node.engine
    this.hf = node.hf
    this.settings = settings
    this.cfg = { ...cfg }
    // The context llama.cpp runs with until the next start; /ctx saves a
    // new one for then.
    this.ctx = cfg.ctx
    this.fromFlags = new Set(fromFlags)
    this.input = input
    this.output = output
    this.env = env
    this.version = version
    this.dir = dir
    this.api = api
    this.maxTokens = maxTokens
    this.apiNote = apiNote
    // [{ text, kind }] to say under the welcome, such as a moved data folder.
    this.notes = notes
    this.fetchText = fetchText || makeFetchText()
    this.now = now
    this.startedAt = now()
    this.chatMemory = memory
    if (memory) memory.enabled = this.cfg.meshMemory === true
    // This conversation, for what memory keeps of it.
    this.session = newSession()
    this.depth = colorDepth(output, env)
    this.theme = makeTheme(this.depth, this.cfg.theme)
    this.editor = new Editor()
    this.parser = new KeyParser((k) => this.onkey(k))
    this.keys = []
    this.keyBusy = false
    this.messages = []
    this.attachments = []
    this.task = null
    this.confirm = null
    this.menu = null
    this.activity = { state: 'idle' }
    this.last = null
    this.lastTable = null
    this.ctrlC = 0
    // Commands and messages waiting for the one before them (enqueue).
    this.queue = Promise.resolve()
    this.queued = 0
    // What the mesh reports in passing (a LAN node it could not reach, a
    // peer that went away): kept for /log, counted in the header, never
    // printed into the conversation.
    this.log = []
    this.unread = 0
    this.flashed = null
    this.sources = null
    this.exited = false
    this._headerAt = 0
    this._headerTimer = null
    this._spin = 0
    this._ticker = null
  }

  // Runs until /exit or Ctrl+C twice. Resolves then.
  run () {
    this.screen = new Screen({ out: this.output, theme: this.theme, rows: this.output.rows || 24, cols: this.output.columns || 80 })
    // The welcome's bird scrolled away or came back: the header with the
    // small one, or without it.
    this.screen.onbird = () => this.headerRows()
    this.screen.setHeader(this.headerRows())
    this._footer(false)
    this.input.setRawMode?.(true)
    this.input.setEncoding?.('utf8')
    this._ondata = (d) => this.parser.push(d)
    this._onend = () => this.exit()
    this._onresize = () => this.resize()
    this._onupdate = () => this.refresh()
    this._onwarning = (err) => this.warning(err)
    this._onpipeline = ({ model, stages }) => this.note(`Split ${oneLine(model?.alias || model?.name || 'a model', 60)} across ${stages?.length || 0} devices.`, 'dim')
    this.input.on('data', this._ondata)
    this.input.on('end', this._onend)
    this.input.resume?.()
    this.output.on?.('resize', this._onresize)
    this.mesh.on('update', this._onupdate)
    this.mesh.on('warning', this._onwarning)
    this.mesh.on('pipeline', this._onpipeline)
    this.store.on?.('added', this._onupdate)
    this.store.on?.('removed', this._onupdate)
    this.screen.start()
    const tip = this.tip = !this.cfg.tipShown
    this.welcome = { key: this.welcomeKey(), lines: this.welcomeLines() }
    this.screen.add(this.welcome.lines)
    for (const { text, kind } of this.notes) this.note(text, kind)
    if (this.apiNote) this.note(this.apiNote, 'warn')
    if (tip) {
      this.cfg.tipShown = true
      this.settings.save({ tipShown: true }).catch(() => {})
    }
    this._footer()
    return new Promise((resolve) => { this._resolve = resolve })
  }

  exit () {
    if (this.exited) return
    this.exited = true
    this.task?.controller.abort()
    clearInterval(this._ticker)
    clearTimeout(this._headerTimer)
    this.parser.flush()
    this.input.off('data', this._ondata)
    this.input.off('end', this._onend)
    this.output.off?.('resize', this._onresize)
    this.mesh.off('update', this._onupdate)
    this.mesh.off('warning', this._onwarning)
    this.mesh.off('pipeline', this._onpipeline)
    this.store.off?.('added', this._onupdate)
    this.store.off?.('removed', this._onupdate)
    this.screen.stop()
    this.input.setRawMode?.(false)
    this.input.pause?.()
    this._resolve?.()
  }

  // State.

  lending () {
    return this.cfg.lend && !!this.engine?.info?.()
  }

  // The welcome: the bird, and what this device is now.
  welcomeLines () {
    return V.welcomeView({
      version: this.version,
      name: this.mesh.name,
      lends: this.mesh.budget(),
      lending: this.lending(),
      models: this.store.list().length,
      meshes: this.mesh.meshes(),
      api: this.api,
      depth: this.depth,
      cols: this.screen.cols,
      tip: this.tip
    })
  }

  // What the welcome says that a command can change: the name, lending,
  // the models here and the meshes. What it lends moves with free memory,
  // and the header says it.
  welcomeKey () {
    return JSON.stringify([this.mesh.name, this.lending(), this.store.list().length, this.mesh.meshes().map((m) => m.name || m.id), this.api])
  }

  // The /join line names the mesh as the welcome does. A mesh joined with a
  // code has no name here until the device that made it connects and says
  // it: the line is drawn again in place then, once.
  followJoined () {
    const joined = this.joinedLine
    if (!joined) return
    const mesh = this.mesh.meshes().find((m) => m.id === joined.id)
    if (mesh && !mesh.name) return
    this.joinedLine = null
    if (mesh) this.screen.swap(joined.lines, [joined.line(meshLabel(mesh))])
  }

  // The welcome stays true: drawn again in place once what it says has
  // changed, so it never says "not in a mesh yet" above "Joined mesh".
  followWelcome () {
    if (!this.welcome) return
    const key = this.welcomeKey()
    if (key === this.welcome.key) return
    const lines = this.welcomeLines()
    // Cleared, or kept no longer: there is nothing to follow.
    this.welcome = this.screen.swap(this.welcome.lines, lines) ? { key, lines } : null
  }

  // Memory the models loaded here take now.
  inUse () {
    let total = 0
    const seen = new Set()
    for (const inst of this.engine?.running?.() || []) {
      if (!inst || seen.has(inst.model) || (inst.state !== 'ready' && inst.state !== 'starting')) continue
      seen.add(inst.model)
      total += this.store.get(inst.model)?.bytes || 0
    }
    return total
  }

  // What this device has for models, and with the devices that lend memory
  // for split models: as the desktop app counts for fit.
  async memory () {
    const memory = (await this.engine?.capabilities?.().catch(() => null))?.memory
    const local = memory?.usable ?? this.mesh.budget()
    // Beside a discrete GPU, llama.cpp runs what it cannot hold from RAM.
    const ram = memory?.unified === false ? memory.ram || 0 : 0
    let pooled = local
    for (const p of this.mesh.peers()) if (p.scope === 'private' && p.roles?.stage) pooled += p.memory?.budget || 0
    return { local, ram, pooled }
  }

  modelLabel (ref = this.cfg.model) {
    if (ref === 'auto') return 'auto'
    const m = this.mesh.resolveModel(ref)
    return oneLine(m?.alias || ref, 60)
  }

  // The header: who and where, this device, and what runs now. One row in a
  // small terminal. Once the welcome's bird has scrolled away, a small one
  // stands before the name.
  headerRows () {
    const cols = this.screen?.cols || this.output.columns || 80
    const rows = this.screen?.rows || this.output.rows || 24
    const mesh = this.mesh
    const peers = mesh.peers()
    const own = peers.filter((p) => p.scope !== 'public' && p.fresh)
    const pub = peers.filter((p) => p.scope === 'public')
    const meshes = mesh.meshes()
    const lends = mesh.budget()
    const online = own.length + 1
    const activity = this.activityRow()
    const small = this.screen?.bigBird === false ? smallBird(this.depth) : []
    if (rows < 16 || cols < 60) {
      return [V.statsRow([
        seg(' peer-llm', S.brand),
        seg(` · ${online} ${online === 1 ? 'device' : 'devices'}`),
        seg(' · '),
        this.lending() ? seg(lendsText(lends), S.good) : seg('not lending', S.bad),
        ...(this.unread ? [seg(' · '), ...this.notesHint()] : []),
        seg(' · ')
      ], [], cols, small, activity)]
    }
    const right = []
    if (meshes.length) {
      right.push(seg(oneLine(meshes.map((m) => m.name || m.id.slice(0, 8)).join(', '), 40), S.bold), seg(' · '))
      right.push(seg(`${online} ${online === 1 ? 'device' : 'devices'} online`, online > 1 ? S.good : S.dim))
    } else {
      right.push(seg('not in a mesh', S.warn))
    }
    if (this.cfg.public) right.push(seg(' · '), seg(`public mesh: ${pub.length} ${pub.length === 1 ? 'device' : 'devices'}`, S.warn))
    if (this.unread) right.push(seg(' · '), ...this.notesHint())
    right.push(seg(' '))
    const first = V.statsRow([seg(' '), seg('peer-llm', S.brand), seg('  '), seg(oneLine(mesh.name, 40), S.bold)], right, cols, small)
    const me = [seg(' '), seg('this device ', S.dim)]
    me.push(this.lending() ? seg(lendsText(lends), S.good) : seg('not lending', S.bad))
    me.push(seg(` · ${bytes(this.inUse()) || '0 B'} in use`))
    me.push(seg(' · model '), seg(this.modelLabel(), S.sky))
    if (this.cfg.mode !== 'auto') me.push(seg(` · ${this.cfg.mode}`))
    if (this.cfg.web) me.push(seg(' · web', S.sky))
    // Off unless turned on, so only on is worth a word.
    if (this.cfg.think) me.push(seg(' · thinking', S.dim))
    if (this.cfg.servePublic) me.push(seg(' · serving the public', S.warn))
    else if (this.cfg.usePublic) me.push(seg(' · uses public devices', S.warn))
    return [
      first,
      V.fitRow(me, cols),
      V.fitRow([seg(' '), ...activity], cols),
      // Under the header's bar, on the paper.
      [seg('─'.repeat(cols), { fg: 'line', bg: 'paper' })]
    ]
  }

  notesHint () {
    return [seg(`${this.unread} ${this.unread === 1 ? 'note' : 'notes'}, `, S.dim), seg('/log', S.sky)]
  }

  activityRow () {
    const a = this.activity
    const spin = SPINNER[this._spin % SPINNER.length]
    if (a.state === 'pull') {
      const pct = a.total > 0 ? Math.min(100, Math.floor((a.received / a.total) * 100)) : 0
      return [seg('↓ ', S.sky), seg(oneLine(a.label, 60), S.bold), seg(` ${pct}%`), a.speed ? seg(` · ${bytes(a.speed)}/s`, S.dim) : seg('')]
    }
    if (a.state === 'import') return [seg(spin + ' ', S.sky), seg('checking ', S.dim), seg(oneLine(a.label, 60), S.bold)]
    if (a.state === 'search') return [seg('⌕ ', S.sky), seg(oneLine(a.label || 'searching the web', 80))]
    if (a.state === 'waiting') return [seg('◌ ', S.warn), seg(waitingText(a.waiting), S.warn), seg(a.model ? ` · ${oneLine(a.model, 40)}` : '', S.dim)]
    if (a.state === 'starting' || a.state === 'thinking' || a.state === 'answering') {
      const out = [seg(a.state === 'starting' ? spin + ' ' : '● ', S.sky), seg(oneLine(a.model || 'starting', 50), S.bold)]
      if (a.route) out.push(seg(' on '), ...V.devicesText(a.route))
      if (a.state === 'thinking') out.push(seg(' · thinking', S.dim))
      if (a.tps > 0) out.push(seg(' · '), seg(`${a.tps.toFixed(1)} tok/s`, S.good))
      if (a.tokens > 0) out.push(seg(` · ${a.tokens} tokens`, S.dim))
      return out
    }
    if (a.state === 'settle') return [seg(spin + ' ', S.sky), seg('looking for your devices', S.dim)]
    if (this.last) {
      return [seg('○ ready', S.dim), seg(' · last answer ', S.dim), seg(oneLine(this.last.model, 40)), seg(' on '), ...V.devicesText(this.last.route), seg(' · '), seg(`${this.last.tps.toFixed(1)} tok/s`, S.good)]
    }
    return [seg('○ ready', S.dim)]
  }

  // The header again, and the welcome when it says another thing now, at
  // most every 150 ms.
  refresh () {
    if (this.exited || !this.screen) return
    this.ticking()
    const wait = 150 - (this.now() - this._headerAt)
    if (wait > 0) {
      if (!this._headerTimer) {
        this._headerTimer = setTimeout(() => {
          this._headerTimer = null
          this.refresh()
        }, wait)
        this._headerTimer.unref?.()
      }
      return
    }
    this._headerAt = this.now()
    this.screen.setHeader(this.headerRows())
    this.followWelcome()
    this.followJoined()
  }

  // The spinner turns while a task runs. Idle, no timer wakes the chat
  // eight times a second.
  ticking () {
    if (this._ticker || !this.task) return
    this._ticker = setInterval(() => this.tick(), 120)
    this._ticker.unref?.()
  }

  tick () {
    if (!this.task || this.exited) {
      clearInterval(this._ticker)
      this._ticker = null
      return
    }
    this._spin++
    if (this.task.tick) this.task.tick()
    const s = this.activity.state
    if (s === 'starting' || s === 'settle' || s === 'import') this.refresh()
  }

  resize () {
    if (this.exited) return
    this.screen.rows = this.output.rows || 24
    this.screen.cols = this.output.columns || 80
    this.screen.header = this.headerRows()
    const f = this.footerRows()
    this.screen.footer = f.rows
    this.screen.cursor = f.cursor
    this.screen.resize(this.output.rows, this.output.columns)
  }

  // The bottom: attached files, the input, the command menu and a hint.
  footerRows () {
    const cols = this.screen?.cols || 80
    const rows = []
    if (this.attachments.length) {
      const chips = [seg(' ')]
      for (const a of this.attachments) {
        chips.push(seg(` ${a.kind === 'picture' ? '▣' : a.kind === 'memory' ? '◌' : '≡'} ${truncate(oneLine(a.name, 40), 30)} ${bytes(a.size)} `, { fg: 'white', bg: 'deep' }), seg(' '))
      }
      chips.push(seg('Backspace removes the last', S.dim))
      rows.push(V.fitRow(chips, cols))
    }
    rows.push([seg('─'.repeat(cols), { fg: 'line' })])
    let cursor
    if (this.confirm) {
      const q = wrap({ first: [seg('? ', S.warn)], rest: [seg('  ')], segs: [...V.hinted(this.confirm.question), seg(' (y/N)', S.dim)] }, cols - 1)
      rows.push(...q)
      cursor = { row: rows.length - 1, col: Math.min(cols - 1, q[q.length - 1].reduce((n, s) => n + width(s.t), 0) + 1) }
    } else {
      const lay = this.editor.layout(cols - 1, 2)
      const max = Math.max(1, Math.min(8, Math.floor((this.screen?.rows || 24) / 3)))
      let from = 0
      if (lay.rows.length > max) from = Math.min(Math.max(0, lay.row - max + 1), lay.rows.length - max)
      const shown = lay.rows.slice(from, from + max)
      const start = rows.length
      shown.forEach((text, i) => {
        const lead = i === 0 && from === 0 ? seg('› ', this.task ? S.dim : S.brand) : seg('  ')
        rows.push([lead, seg(text)])
      })
      if (!this.editor.text) {
        rows[start] = [rows[start][0], seg(this.task ? 'Esc stops it. You can type your next message meanwhile.' : 'Ask anything, or type / for commands', S.dim)]
      }
      cursor = { row: start + lay.row - from, col: 2 + lay.col }
    }
    if (this.menu?.items.length) {
      const top = Math.max(0, Math.min(this.menu.index - 7, this.menu.items.length - 8))
      for (const [i, item] of this.menu.items.slice(top, top + 8).entries()) {
        const on = top + i === this.menu.index
        rows.push(V.fitRow([
          seg(on ? ' › ' : '   ', S.sky),
          seg(oneLine(item.label, 200), on ? { fg: 'sky', b: true } : S.sky),
          seg(item.args ? ' ' + item.args : '', S.dim),
          seg(item.help ? '  ' + item.help : '', S.dim)
        ], cols))
      }
    }
    rows.push(V.fitRow([seg(' '), ...this.hint()], cols))
    return { rows, cursor }
  }

  // A hint under the input for a few seconds.
  flash (text) {
    this.flashed = { text, until: this.now() + 3000 }
    setTimeout(() => this._footer(), 3050).unref?.()
    this._footer()
  }

  hint () {
    if (this.flashed && this.now() < this.flashed.until) return [seg(this.flashed.text, S.warn)]
    if (this.confirm) return [seg('y', S.sky), seg(' yes · ', S.dim), seg('n', S.sky), seg(' or Esc no', S.dim)]
    if (this.now() - this.ctrlC < QUIT_WINDOW) return [seg('Press Ctrl+C again to quit', S.warn)]
    if (this.screen?.scrolledBack) return [seg('PageDown', S.sky), seg(this.screen.behind ? ' for the new lines' : ' to go back down', S.dim)]
    if (this.task?.kind === 'chat') return [seg('Esc', S.sky), seg(' stops the answer', S.dim)]
    if (this.task?.kind === 'pull') return [seg('Esc', S.sky), seg(' stops the download; /pull again picks up where it stopped', S.dim)]
    if (this.task) return [seg('Esc', S.sky), seg(' stops it', S.dim)]
    if (this.menu) return [seg('Tab', S.sky), seg(' or ', S.dim), seg('Enter', S.sky), seg(' picks · ', S.dim), seg('↑↓', S.sky), seg(' moves · ', S.dim), seg('Esc', S.sky), seg(' closes', S.dim)]
    return [seg('/help', S.sky), seg(' commands · ', S.dim), seg('Enter', S.sky), seg(' sends · ', S.dim), seg('Shift+Enter', S.sky), seg(' or ', S.dim), seg('\\', S.sky), seg(' new line', S.dim)]
  }

  _footer (draw = true) {
    if (!this.screen) return
    const f = this.footerRows()
    if (draw) this.screen.setFooter(f.rows, f.cursor)
    else {
      this.screen.footer = f.rows
      this.screen.cursor = f.cursor
    }
  }

  // Lines in the conversation.

  add (lines) {
    this.screen.add(Array.isArray(lines) ? lines : [lines])
    // Scrolled back: the hint says there is more below.
    if (this.screen.scrolledBack) this._footer()
  }

  note (text, kind = null) {
    this.add(V.say(text, kind))
  }

  // A note from the mesh goes to the log. The same one again only counts.
  warning (err) {
    const text = oneLine(err?.message || err, 300)
    const last = this.log[this.log.length - 1]
    if (last && last.text === text) {
      last.times++
      last.at = this.now()
    } else {
      this.log.push({ at: this.now(), text, times: 1 })
      if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES)
      this.unread++
    }
    this.refresh()
  }

  // Keys, one after another: a paste that turns out to be dropped files is
  // read before the keys after it.
  onkey (k) {
    this.keys.push(k)
    if (!this.keyBusy) this.drainKeys()
  }

  async drainKeys () {
    this.keyBusy = true
    try {
      while (this.keys.length && !this.exited) {
        const k = this.keys.shift()
        try {
          await this.key(k)
        } catch (err) {
          this.note(oneLine(err?.message || err, 300), 'error')
        }
      }
    } finally {
      this.keyBusy = false
    }
  }

  key (k) {
    if (this.exited) return
    if (this.confirm) return this.confirmKey(k)
    const e = this.editor
    let changed = true
    if (k.name === 'c' && k.ctrl) {
      if (this.task) this.stop()
      else if (e.text || this.attachments.length) {
        e.clear()
        this.attachments = []
      } else if (this.now() - this.ctrlC < QUIT_WINDOW) return this.exit()
      else {
        this.ctrlC = this.now()
        setTimeout(() => this._footer(), QUIT_WINDOW + 50).unref?.()
      }
    } else if (k.name === 'd' && k.ctrl) {
      if (!e.text && !this.task) return this.exit()
      e.del()
    } else if (k.name === 'escape') {
      if (this.menu) this.menu = null
      else if (this.task) this.stop()
      else if (this.screen.scrolledBack) this.screen.scroll(-1e6)
    } else if (k.name === 'return' && (k.shift || k.meta || k.ctrl)) {
      e.insert('\n')
    } else if (k.name === 'enter') {
      e.insert('\n')
    } else if (k.name === 'return') {
      if (this.menu && this.acceptMenu(true)) return this._footer()
      if (e.enter() === 'send') return this.submit()
    } else if (k.name === 'tab') {
      this.complete()
    } else if (k.name === 'up') {
      if (this.menu) this.menu.index = (this.menu.index - 1 + this.menu.items.length) % this.menu.items.length
      else e.up()
    } else if (k.name === 'down') {
      if (this.menu) this.menu.index = (this.menu.index + 1) % this.menu.items.length
      else e.down()
    } else if (k.name === 'left') {
      if (k.ctrl || k.meta) e.wordLeft()
      else e.left()
    } else if (k.name === 'right') {
      if (k.ctrl || k.meta) e.wordRight()
      else e.right()
    } else if (k.name === 'home' || (k.name === 'a' && k.ctrl)) e.home()
    else if (k.name === 'end' || (k.name === 'e' && k.ctrl)) e.end()
    else if (k.name === 'b' && (k.ctrl || k.meta)) k.meta ? e.wordLeft() : e.left()
    else if (k.name === 'f' && (k.ctrl || k.meta)) k.meta ? e.wordRight() : e.right()
    else if (k.name === 'backspace') {
      if (k.meta || k.ctrl) e.killWord()
      else if (!e.text && this.attachments.length) this.attachments.pop()
      else e.backspace()
    } else if (k.name === 'delete') e.del()
    else if (k.name === 'u' && k.ctrl) e.killStart()
    else if (k.name === 'k' && k.ctrl) e.killEnd()
    else if (k.name === 'w' && k.ctrl) e.killWord()
    else if (k.name === 'l' && k.ctrl) {
      this.screen.repaint()
      changed = false
    } else if (k.name === 'pageup') {
      this.screen.scroll(1)
    } else if (k.name === 'pagedown') {
      this.screen.scroll(-1)
    } else if (k.name === 'paste') {
      return this.paste(k.text)
    } else if (k.name === 'text') {
      // Text that came in one piece and reads as a path: a drop on a
      // terminal without bracketed paste.
      if (looksDropped(k.text)) return this.paste(k.text)
      e.insert(k.text)
    } else {
      changed = false
    }
    if (changed) this.updateMenu()
    this._footer()
  }

  async paste (text) {
    const clean = String(text).replace(/\r\n?/g, '\n')
    const paths = parsePaths(clean)
    if (paths && await allFiles(paths)) {
      await this.attach(paths)
      return
    }
    this.editor.insert(clean)
    this.updateMenu()
    this._footer()
  }

  async attach (paths) {
    for (const p of paths) {
      if (this.attachments.length >= MAX_FILES) {
        this.note(`At most ${MAX_FILES} files go with one message.`, 'warn')
        break
      }
      try {
        const a = await readAttachment(p)
        this.attachments.push(a)
        if (a.kind === 'picture') {
          const why = this.pictureProblem()
          if (why) this.note(`${oneLine(a.name, 80)} is attached, but ${why}`, 'warn')
        }
      } catch (err) {
        this.note(oneLine(err.message, 300), 'error')
      }
    }
    this._footer()
  }

  // Why the pictures cannot go with the next message, or null.
  pictureProblem () {
    if (this.cfg.model === 'auto') {
      return this.mesh.models().some((m) => m.vision === true)
        ? null
        : 'no model on this device or your devices reads pictures. `/models` says which ones do; download one, then send it again.'
    }
    const m = this.mesh.resolveModel(this.cfg.model)
    if (!m) return `${oneLine(this.cfg.model, 60)} is not on this device or a connected one.`
    if (m.vision !== true) return `${oneLine(m.alias, 60)} does not read pictures. Pick one that does with \`/model\`, or \`/models\` to download one.`
    return null
  }

  confirmKey (k) {
    const done = (answer) => {
      const { resolve } = this.confirm
      this.confirm = null
      this._footer()
      resolve(answer)
    }
    if (k.name === 'text' && /^y/i.test(k.text)) return done(true)
    if ((k.name === 'text' && /^n/i.test(k.text)) || k.name === 'escape' || k.name === 'return' || (k.name === 'c' && k.ctrl)) return done(false)
  }

  ask (question) {
    return new Promise((resolve) => {
      this.confirm = { question, resolve }
      this.menu = null
      this._footer()
    })
  }

  stop () {
    if (!this.task) return
    this.task.controller.abort()
  }

  // The command menu, shown while a command name is being typed.
  updateMenu () {
    const text = this.editor.text
    if (/^\/[\w-]*$/.test(text)) {
      const list = matchCommands(text.slice(1))
      const exact = list.find((c) => '/' + c.name === text)
      if (!list.length || (exact && list.length === 1)) {
        this.menu = null
        return
      }
      const sorted = exact ? [exact, ...list.filter((c) => c !== exact)] : list
      const index = this.menu?.kind === 'command' ? Math.min(this.menu.index, sorted.length - 1) : 0
      this.menu = { kind: 'command', index, items: sorted.map((c) => ({ value: '/' + c.name, label: '/' + c.name, args: c.args || '', help: c.help, command: c })) }
      return
    }
    if (this.menu?.kind === 'args' && this.menu.text !== text) this.menu = null
    if (this.menu?.kind === 'command') this.menu = null
  }

  // Tab or Enter on the menu. Returns whether it took the key.
  acceptMenu (enter = false) {
    const item = this.menu?.items[this.menu.index]
    if (!item) return false
    const e = this.editor
    if (this.menu.kind === 'command') {
      // Enter on a name typed in full runs that one.
      const typed = findCommand(e.text.slice(1))
      if (enter && typed) {
        this.menu = null
        return false
      }
      this.menu = null
      if (enter && !item.command.args) {
        e.set(item.value)
        this.submit()
        return true
      }
      e.set(item.value + (item.command.args ? ' ' : ''))
      return true
    }
    const before = e.text.slice(0, this.menu.from)
    e.set(before + item.value + (item.dir ? '' : ' '))
    this.menu = null
    return true
  }

  complete () {
    if (this.menu) {
      this.acceptMenu()
      this.updateMenu()
      return
    }
    const e = this.editor
    const text = e.text
    const m = /^\/([\w-]+)\s+(.*)$/.exec(text)
    if (!m) {
      this.updateMenu()
      return
    }
    const cmd = findCommand(m[1])
    if (!cmd?.complete) return
    const args = m[2]
    const lastSpace = args.lastIndexOf(' ')
    const current = args.slice(lastSpace + 1)
    const argIndex = args.slice(0, lastSpace + 1).trim() ? args.slice(0, lastSpace + 1).trim().split(/\s+/).length : 0
    const from = text.length - current.length
    const options = this.argOptions(cmd, current, argIndex, args)
    const list = options.filter((o) => o.value.toLowerCase().startsWith(current.toLowerCase()))
    if (list.length === 0) return
    if (list.length === 1) {
      e.set(text.slice(0, from) + list[0].value + (list[0].dir ? '' : ' '))
      return
    }
    const prefix = commonPrefix(list.map((o) => o.value))
    if (prefix.length > current.length) e.set(text.slice(0, from) + prefix)
    this.menu = { kind: 'args', from, text: e.text, index: 0, items: list.slice(0, 50).map((o) => ({ ...o, label: o.label || o.value })) }
  }

  argOptions (cmd, current, index, args) {
    const values = (list) => list.map((v) => ({ value: v }))
    switch (cmd.complete) {
      case 'onoff': return values(['on', 'off'])
      case 'meshMemory': return values(['on', 'off', 'clear'])
      case 'mode': return values(['auto', 'delegate', 'pipeline'])
      case 'memory': return values(['auto'])
      case 'models': return values(['auto', ...this.mesh.models().map((m) => m.alias)])
      case 'local': return values(this.store.list().map((m) => m.alias))
      case 'meshes': return values(this.mesh.meshes().map((m) => m.name || m.id.slice(0, 12)))
      case 'leftMeshes': return values(this.leftMeshes().map((m) => m.name || m.id.slice(0, 12)))
      case 'allMeshes': return index === 0 ? values([...this.mesh.meshes(), ...this.leftMeshes()].map((m) => m.name || m.id.slice(0, 12))) : []
      case 'repos': return values(this.knownRepos())
      case 'pull': {
        if (index === 0) return values(this.knownRepos())
        const repo = args.trim().split(/\s+/)[0]
        if (this.lastTable?.kind === 'files' && this.lastTable.repo === repo) return values(this.lastTable.rows.map((r) => r.quant).filter(Boolean))
        return []
      }
      case 'themes': return values(THEMES.map((t) => t.name))
      case 'path': return this.pathOptions(current)
      default: return []
    }
  }

  knownRepos () {
    const out = new Set()
    if (this.lastTable?.kind === 'search') for (const r of this.lastTable.rows) out.add(r.repo)
    if (this.lastTable?.kind === 'models') for (const r of this.lastTable.rows) out.add(r.repo)
    if (this.lastTable?.kind === 'files') out.add(this.lastTable.repo)
    return [...out]
  }

  // File names in the folder being typed, for Tab.
  pathOptions (current) {
    const typed = current.replace(/^~(?=\/|$)/, os.homedir())
    const dir = typed.endsWith('/') ? typed : path.dirname(typed || '.')
    const base = typed.endsWith('/') ? '' : path.basename(typed)
    let names = []
    try {
      names = fs.readdirSync(dir || '.', { withFileTypes: true }).slice(0, 500)
    } catch {
      return []
    }
    const shown = current.endsWith('/') || !current.includes('/') ? current.slice(0, current.length - base.length) : current.slice(0, current.lastIndexOf('/') + 1)
    return names
      .filter((d) => d.name.startsWith(base) && (base.startsWith('.') || !d.name.startsWith('.')))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((d) => ({ value: shown + d.name.replace(/ /g, '\\ ') + (d.isDirectory() ? '/' : ''), label: d.name + (d.isDirectory() ? '/' : ''), dir: d.isDirectory() }))
  }

  // Enter.
  submit () {
    const e = this.editor
    const text = e.text
    this.menu = null
    if (!text.trim() && !this.attachments.length) return this._footer()
    const trimmed = text.trim()
    const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
    if (m) {
      const cmd = findCommand(m[1].toLowerCase())
      if (!cmd) {
        this.note(`No command /${oneLine(m[1], 40)}. \`/help\` lists them.`, 'warn')
        return this._footer()
      }
      if (this.task && !cmd.busy) return this.flash(`/${cmd.name} waits for the ${this.task.kind === 'pull' ? 'download' : 'answer'}: Esc stops it`)
      e.remember(text)
      e.clear()
      this._footer()
      this.enqueue(() => this.runCommand(cmd, m[2] || ''))
      return
    }
    // What was typed stays, to send once this one is done.
    if (this.task) return this.flash(`Press Enter again once the ${this.task.kind === 'pull' ? 'download' : 'answer'} is done (Esc stops it)`)
    e.remember(text)
    e.clear()
    this.enqueue(() => this.sendChat(text.replace(/\s+$/, '')).catch((err) => this.note(oneLine(err?.message || err, 300), 'error')))
  }

  // Commands and messages run in the order they were typed: one typed while
  // the one before still runs (saving a setting, asking the Hub) waits for
  // it, so their lines never cross. One that goes on as a task, an answer
  // or a download, lets the next start once it has begun, as it always
  // did: a command that may run meanwhile still can.
  enqueue (start) {
    const run = () => {
      const before = this.task
      const done = start()
      return this.task && this.task !== before ? null : done
    }
    // Nothing before it: at once, as typed.
    const first = this.queued === 0 ? run() : null
    if (this.queued === 0 && !first) return
    this.queued++
    this.queue = (first ? Promise.resolve(first) : this.queue.then(run)).catch(() => {}).finally(() => { this.queued-- })
  }

  async runCommand (cmd, argText) {
    // It waited behind a task that started meanwhile.
    if (this.task && !cmd.busy) return this.flash(`/${cmd.name} waits for the ${this.task.kind === 'pull' ? 'download' : 'answer'}: Esc stops it, Up brings it back`)
    const name = 'cmd' + cmd.name.replace(/(^|-)(\w)/g, (_, __, c) => c.toUpperCase())
    this.add({ first: [seg('› ', S.brand)], segs: [seg('/' + cmd.name, S.sky), seg(argText ? ' ' + oneLine(argText, 300) : '', S.dim)] })
    try {
      await this[name](argText.trim())
    } catch (err) {
      this.note(oneLine(err?.message || err, 300), 'error')
    }
    this.refresh()
    this._footer()
  }

  // Chat.

  echo (text, atts) {
    const lines = []
    const parts = text.split('\n')
    parts.forEach((p, i) => lines.push({ first: [seg(i === 0 ? '› ' : '  ', S.brand)], rest: [seg('  ')], segs: [seg(oneLine(p, 100000) || ' ', S.bold)] }))
    if (atts.length) lines.push({ first: [seg('  ')], segs: atts.map((a) => seg(`${a.kind === 'picture' ? '▣' : a.kind === 'memory' ? '◌' : '≡'} ${oneLine(a.name, 60)}  `, S.dim)) })
    lines.push(V.blankLine())
    this.add(lines)
  }

  async sendChat (text) {
    // It waited behind a command that started a task meanwhile: back in the
    // input, to send once that is done.
    if (this.task) {
      if (!this.editor.text) this.editor.set(text)
      return this.flash(`Press Enter again once the ${this.task.kind === 'pull' ? 'download' : 'answer'} is done (Esc stops it)`)
    }
    const atts = this.attachments.splice(0)
    if (atts.some((a) => a.kind === 'picture')) {
      const why = this.pictureProblem()
      if (why) {
        this.attachments = atts
        this.editor.set(text)
        this.note(`Not sent: ${why}`, 'error')
        return this._footer()
      }
    }
    const message = userMessage(text, atts)
    const size = estimateTokens([message])
    if (size > this.ctx - ANSWER_ROOM) {
      this.attachments = atts
      this.editor.set(text)
      this.note(`Not sent: that is about ${size} tokens, more than the context of ${this.ctx} holds with room for an answer. \`/ctx\` sets a longer one.`, 'error')
      return this._footer()
    }
    // Busy from here, so the input never shows idle in between.
    this.task = { kind: 'chat', controller: new AbortController() }
    this._footer()
    this.echo(text, atts)
    const turn = this.messages.length
    this.messages.push(message)
    // The oldest turns go first when the conversation outgrows the context.
    let messages = this.messages.slice()
    while (messages.length > 1 && estimateTokens(messages) > this.ctx - ANSWER_ROOM) messages = messages.slice(messages[0].role === 'user' && messages[1]?.role === 'assistant' ? 2 : 1)
    await this.answer(messages, { text, attachments: atts })
    // A message that got no answer (it failed, was stopped before a word,
    // or the model only thought) is not kept: it would go again with the
    // next one, and some models refuse two in a row from the person.
    if (this.messages.length === turn + 1 && this.messages[turn] === message) this.messages.pop()
  }

  request (messages, extra = {}) {
    const body = { messages, ...(this.maxTokens ? { max_tokens: this.maxTokens } : {}), ...extra }
    if (!this.cfg.think || extra.think === false) body.chat_template_kwargs = { enable_thinking: false }
    delete body.think
    return { model: this.cfg.model === 'auto' ? 'auto' : this.cfg.model, mode: this.cfg.mode, body }
  }

  // Waits for peers before the first plan, as `peer-llm chat` does.
  async settle (request, signal) {
    if (!(this.mesh.meshes().length || this.cfg.usePublic)) return
    if (this.mesh.plan(request).ok) return
    await this.lookFor(() => this.mesh.plan(request).ok, 20_000, signal)
  }

  // "Looking for your devices…" until ready() says they are there, and a
  // moment more for the others, or for at most `cap` ms.
  async lookFor (ready, cap, signal) {
    this.activity = { ...this.activity, state: 'settle' }
    this.screen.setPending([V.say('Looking for your devices…', 'dim')])
    this.refresh()
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.mesh.off('update', check)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const check = () => { if (ready()) setTimeout(done, 500) }
      const timer = setTimeout(done, cap)
      this.mesh.on('update', check)
      signal.addEventListener('abort', done, { once: true })
      check()
    })
    this.activity = { ...this.activity, state: 'starting' }
    this.screen.setPending([])
  }

  /**
   * What bears on a question of what this device kept and of what the
   * person's devices in the mesh memory pool remember, at most four
   * exchanges as PeerSky's AI Chat gives its model: { text, devices, own },
   * the lines for the model (memoryText), the devices whose memory is in
   * them and whether this device's is; null for none. The question goes
   * to those devices, as /recall's words do. aboutMe: the question is about
   * the person, and only what they said goes.
   */
  async recallFor (question, signal, { aboutMe = false } = {}) {
    if (!bearsOnMemory(question)) return null
    const pool = () => this.mesh.peers().filter((p) => p.meshMemory)
    // Just started: the devices of the pool may not have said so yet.
    const early = POOL_WAIT - (this.now() - this.startedAt)
    if (early > 0 && !pool().length && this.mesh.meshes().length) await this.lookFor(() => pool().length > 0, early, signal)
    let items = []
    const asked = pool()
    if (asked.length) {
      this.screen.setPending([{ first: [seg('◌ ', S.sky)], segs: [seg(`Asking ${asked.length === 1 ? oneLine(asked[0].name || 'a device', 40) : `${asked.length} devices`} what they remember…`, S.dim)] }])
      this.refresh()
      try {
        items = (await this.mesh.askMemory(question, { limit: 8, timeout: DEVICES_WAIT, signal })).items
      } catch (err) {
        if (signal.aborted) throw err
        this.warning(err)
      } finally {
        this.screen.setPending([])
      }
    }
    const own = this.chatMemory ? await this.chatMemory.exchanges('', { skip: this.session }) : []
    const picked = pickExchanges([...own, ...deviceExchanges(items)], question, { need: 2 }).slice(0, CHAT_MEMORY.exchanges)
    const lines = picked.flatMap((ex) => ex.entries.filter((e) => !aboutMe || e.role === 'user').map((e) => ({ text: e.content, role: e.role, at: ex.at, ...(ex.device ? { app: ex.app, device: ex.device } : {}) })))
    const text = memoryText(lines, { room: CHAT_MEMORY.modelChars })
    if (!text) return null
    const devices = [...new Set(picked.filter((ex) => ex.device).map((ex) => ex.device.name || 'a device'))]
    return { text, devices, own: picked.some((ex) => !ex.device) }
  }

  // Keeps what the person asked here and the answer, while mesh memory is
  // on (memory.js). Only the person's own turns are kept.
  keepTurn (question, answer) {
    if (!this.chatMemory || !this.cfg.meshMemory) return
    this.chatMemory.keep({ session: this.session, question, answer }).catch((err) => this.warning(err))
  }

  // turn: what the person typed for this answer and what went with it.
  async answer (messages, turn = {}) {
    if (!this.task) this.task = { kind: 'chat', controller: new AbortController() }
    const signal = this.task.controller.signal
    this.activity = { state: 'starting', model: this.modelLabel(), route: null, tokens: 0, tps: 0 }
    this.sources = null
    this.refresh()
    this._footer()
    let search = null
    const before = this.messages.length
    try {
      await this.settle(this.request(messages), signal)
      if (signal.aborted) throw Object.assign(new Error('Stopped'), { code: 'ERR_ABORTED' })
      // Nothing in reach can run it: said now, as the answer would say it,
      // before the question goes to the web or to other devices for an
      // answer that cannot come.
      const plan = this.planFor(messages)
      if (plan && !plan.ok) throw new MeshError(planError(plan), 'ERR_NO_ROUTE', { plan })
      let msgs = messages
      const question = typeof turn.text === 'string' ? turn.text : messageText(messages[messages.length - 1])
      const atts = Array.isArray(turn.attachments) ? turn.attachments : []
      // What other devices remember (/recall) never goes to the web, nor does
      // a file: a question with files is searched only for what they show.
      const recalled = atts.some((a) => a.kind === 'memory')
      const files = atts.some((a) => a.kind === 'text' || a.kind === 'picture')
      // A question about peer-llm is answered from its own help, never the
      // web, unless it asks in so many words to search.
      const help = !recalled && !files && !askedToSearch(question) && !askedToMake(question)
        ? await helpFor(question, { previous: this.previousQuestion(messages), maxBytes: this.helpRoom(messages) }).catch(() => '')
        : ''
      // Links in it: the pages are read here and the answer is from them,
      // in place of a search for its words.
      const links = help || recalled || files ? [] : linksIn(question, { max: MAX_LINKS })
      // A question about what was said before, what other devices
      // remember, or the person ("what's my dog's name?"): memory's, never
      // the web's. Or one about a device's memory as in RAM. Each gets the
      // commands for it under the answer, when no memory went with it.
      const memory = files ? null : memoryAsk(question)
      const self = !files && !recalled && asksAboutSelf(question)
      const past = (memory === 'remember' || self) && !recalled
      // With mesh memory on, what bears on it of what this device kept and
      // what the person's devices in the pool remember goes with it.
      const kept = this.cfg.meshMemory && (!help || past) && !files && !recalled ? await this.recallFor(question, signal, { aboutMe: self }) : null
      const noPast = this.cfg.meshMemory ? NOTHING_KEPT : NO_PAST
      // With web search off, a question for facts or for something that
      // changes is answered from the model alone, which may be out of date:
      // the answer says so, and how to turn it on.
      let stale = false
      if (help) {
        msgs = [{ role: 'system', content: past && !kept ? `${help}\n\n${noPast}` : help }, ...messages]
      } else if (past) {
        if (!kept) msgs = [{ role: 'system', content: noPast }, ...messages]
      } else if (links.length && !this.cfg.web) {
        this.answerSelf(LINKS_NEED_WEB)
        return
      } else if (links.length) {
        const read = await this.readLinks(links, signal)
        if (!read.pages.length) {
          this.answerSelf(unreadText(read.unread))
          return
        }
        msgs = withPages(messages, read.pages, { date: new Date(this.now()), maxChars: Math.min(MAX_LINK_CHARS, sourceRoom(messages, this.ctx) * 3), unread: read.unread })
        search = { searched: false, sources: read.pages.map(({ n, title, url }) => ({ n, title, url })) }
      } else if (this.cfg.web && !recalled) {
        search = await this.webStep(messages, signal, { files })
        if (search?.searched) msgs = search.messages
      } else if (!this.cfg.web) {
        stale = !files && !recalled && mayBeOutOfDate(question, { date: new Date(this.now()) })
      }
      // Quoted in the question's turn, after any search: the web never sees it.
      if (kept) {
        msgs = withMemory(msgs, kept.text, { aboutMe: self })
        const names = kept.devices.join(' and ')
        this.add({ first: [seg('◌ ', S.sky)], segs: [seg(names ? `From ${kept.own ? 'your earlier chats here and ' : ''}what ${names} ${kept.devices.length > 1 ? 'remember' : 'remembers'}` : 'From your earlier chats here', S.dim)] })
      }
      await this.stream(msgs, signal, search)
      const answered = this.messages.length > before ? this.messages[this.messages.length - 1] : null
      if (answered?.role === 'assistant') this.keepTurn(question, answered.content)
      if (stale) this.note(STALE_NOTE, 'dim')
      // Searched with web search on by default, never chosen: once, how to
      // turn it off.
      if (search?.searched && !this.cfg.webNoteShown && !Object.hasOwn(this.settings.chosen || {}, 'web')) {
        this.note(WEB_ON_NOTE, 'dim')
        this.cfg.webNoteShown = true
        this.settings.save({ webNoteShown: true }).catch(() => {})
      }
      if (past && !kept) this.note(this.cfg.meshMemory ? REMEMBER_ON : REMEMBER_OFF, 'dim')
      else if (memory === 'device') this.note(DEVICE_MEMORY, 'dim')
    } catch (err) {
      this.screen.setPending([])
      if (signal.aborted || err?.code === 'ERR_ABORTED') this.note('Stopped.', 'dim')
      // No model here or on any device in reach: where to get one.
      else if (err?.plan?.reason === 'no-model' && !err.plan.cause && !this.store.list().length && !this.mesh.peers().some((p) => p.models?.length)) this.note(`${oneLine(err.message, 300)}. \`/models\` suggests models for this device.`, 'error')
      else this.note(oneLine(err?.message || err, 400), 'error')
      this.add(V.blankLine())
    } finally {
      this.task = null
      this.activity = { state: 'idle' }
      this.refresh()
      this._footer()
    }
  }

  // A reply's whole text, for writing search queries: short, no thinking.
  async chatOnce (messages, { maxTokens = 64, temperature = 0, signal } = {}) {
    let text = ''
    const it = this.mesh.chat(this.request(messages, { max_tokens: maxTokens, temperature, think: false }), { signal })
    for (;;) {
      const { value, done } = await it.next()
      if (done) break
      if (value?.delta?.content) text += value.delta.content
    }
    return text
  }

  // The person's message before the last, for a follow-up to a question
  // about peer-llm ("and how do I leave it?").
  previousQuestion (messages) {
    const users = messages.filter((m) => m?.role === 'user')
    return users.length > 1 ? messageText(users[users.length - 2]).slice(-2000) : ''
  }

  // The bytes of help the context has room for beside the conversation and
  // the answer.
  helpRoom (messages) {
    return Math.max(0, Math.min(6000, (this.ctx - ANSWER_ROOM - estimateTokens(messages)) * 3))
  }

  // An answer the chat gives itself, with no model: why the links in a
  // question could not be read, or that reading them needs the web.
  answerSelf (text) {
    this.screen.setPending([])
    const md = new MarkdownStream()
    md.push(text)
    const { done } = md.take(true)
    this.add([...done.map((l, i) => indented(l, i === 0 ? [seg('● ', S.sky)] : [seg('  ')])), V.blankLine()])
    this.messages.push({ role: 'assistant', content: text })
  }

  // The links of a question, read here with the web search's fetcher:
  // { pages: [{ n, url, title, text }], unread: [{ url, why }] }.
  async readLinks (links, signal) {
    const label = (t) => {
      this.activity = { ...this.activity, state: 'search', label: t }
      this.screen.setPending([{ first: [seg('⌕ ', S.sky)], segs: [seg(t, S.dim)] }])
      this.refresh()
    }
    // A link's name is its address as it reads, which whoever wrote the
    // link chose: it goes through oneLine() like every other name.
    const name = (url) => oneLine(linkLabel(url), 60)
    label(`Reading ${name(links.find((l) => !l.why)?.url || links[0].url)}${links.length > 1 ? ` and ${links.length - 1} more` : ''}…`)
    const read = await Promise.all(links.map(async (link) => {
      if (link.why) return { ok: false, url: link.url, why: link.why }
      // This chat reads no PDFs.
      if (/\.pdf$/i.test(new URL(link.url).pathname)) return { ok: false, url: link.url, why: 'pdf-here' }
      return readLink(link.url, { fetchText: this.fetchText, signal })
    }))
    this.screen.setPending([])
    this.activity = { ...this.activity, state: 'starting' }
    const pages = []
    const unread = []
    for (const r of read) {
      if (r.ok && r.kind === 'text') pages.push({ n: pages.length + 1, url: r.url, title: r.title || '', text: r.text })
      else unread.push({ url: r.url, why: r.ok ? 'pdf-here' : r.why })
    }
    for (const u of unread) this.note(`Could not read ${name(u.url)}: ${whyNot(u.why)}.`, 'warn')
    if (pages.length) this.add({ first: [seg('⌕ ', S.sky)], segs: [seg(`Read: ${pages.map((p) => name(p.url)).join(' · ')}`, S.dim)] })
    return { pages, unread: unread.map((u) => ({ url: u.url, why: u.why === 'pdf-here' ? 'not-text' : u.why })) }
  }

  // The mesh's plan for these messages, or null when it cannot make one.
  planFor (messages) {
    try {
      return this.mesh.plan(this.request(messages)) || null
    } catch {
      return null
    }
  }

  // Whether the model planned for these messages is a small one.
  smallModel (messages) {
    const plan = this.planFor(messages)
    return !!plan?.ok && smallModel(plan.model)
  }

  // files: the question came with files, which the model sees; it searches
  // only for something on the web about them, with words from what they
  // show, and the question's own text is never searched.
  async webStep (messages, signal, { files = false } = {}) {
    const last = messages[messages.length - 1]
    const question = messageText(last)
    // Small talk, writing, math and code never go to the web, unless they
    // ask for something that changes or name a site ("a summary of today's
    // news"), as in webSearch; for the rest the model writes the searches,
    // or says none would help.
    if (!files && needsNoWeb(question, { date: new Date(this.now()) })) return null
    const label = (t) => {
      this.activity = { ...this.activity, state: 'search', label: t }
      this.screen.setPending([{ first: [seg('⌕ ', S.sky)], segs: [seg(t, S.dim)] }])
      this.refresh()
    }
    label('Deciding what to search for…')
    const result = await webSearch({
      messages,
      chat: (m, o) => this.chatOnce(m, o),
      fetchText: this.fetchText,
      signal,
      date: new Date(this.now()),
      files,
      // A small model knows too little to say no search would help.
      small: this.smallModel(messages),
      maxChars: sourceRoom(messages, this.ctx),
      onStep: (step) => {
        if (step.step === 'searching') label(`Searching: ${step.queries.map((q) => oneLine(q, 60)).join(' · ')}`)
        else if (step.step === 'reading') label(`Reading ${step.sources.length} ${step.sources.length === 1 ? 'page' : 'pages'}…`)
      }
    })
    this.screen.setPending([])
    this.activity = { ...this.activity, state: 'starting' }
    if (!result.searched) {
      this.note('No web search needed for this one.', 'dim')
      return null
    }
    this.add({ first: [seg('⌕ ', S.sky)], segs: [seg(`Searched: ${result.queries.map((q) => oneLine(q, 60)).join(' · ')}`, S.dim)] })
    if (result.reason === 'blocked') this.note('DuckDuckGo did not give results this time; the answer goes without them.', 'warn')
    else if (result.reason === 'offline') this.note('The web could not be reached; the answer goes without it.', 'warn')
    else if (result.reason === 'no-results') this.note('The search found nothing; the answer goes without it.', 'warn')
    this.add(V.blankLine())
    return result
  }

  async stream (messages, signal, search = null) {
    const md = new MarkdownStream()
    const a = this.activity
    a.state = 'starting'
    let thinkingSince = 0
    let thought = 0
    let firstAt = 0
    let tokens = 0
    let content = false
    let final = null
    let route = null
    let drawn = 0
    const startedAt = this.now()
    const answerLines = (lines, start) => lines.map((l, i) => indented(l, start + i === 0 ? [seg('● ', S.sky)] : [seg('  ')]))
    const thinkingLine = () => {
      const secs = Math.floor((this.now() - (thinkingSince || startedAt)) / 1000)
      const what = a.state === 'waiting' ? waitingText(a.waiting) : a.state === 'thinking' ? 'Thinking' : 'Starting'
      return { first: [seg(SPINNER[this._spin % SPINNER.length] + ' ', a.state === 'waiting' ? S.warn : S.sky)], segs: [seg(`${what}… `, a.state === 'waiting' ? S.warn : S.sky), seg(`${a.model}${secs ? ` · ${secs}s` : ''}`, S.dim)] }
    }
    const draw = (end = false) => {
      if (!content) {
        if (!end) this.screen.setPending([thinkingLine()])
        return
      }
      const before = md.lines
      const { done, pending } = md.take(end)
      if (done.length) {
        this.screen.pending = []
        this.screen.commit(answerLines(done, before))
      }
      this.screen.setPending(end ? [] : answerLines(pending, md.lines))
      drawn = this.now()
    }
    this.task.tick = () => {
      if (!content) draw()
    }
    draw()
    const it = this.mesh.chat(this.request(messages), { signal })
    let timer = null
    const later = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        draw()
      }, Math.max(0, 33 - (this.now() - drawn)))
    }
    try {
      for (;;) {
        const { value, done } = await it.next()
        if (done) {
          final = value
          break
        }
        if (!value) continue
        if (value.route) {
          route = value.route
          a.route = route
          if (a.state === 'waiting') a.state = 'starting'
          const picked = route.choice?.model
          if (picked) a.model = oneLine(picked.alias || picked.name, 60)
          this.refresh()
        }
        if (value.waiting !== undefined) {
          a.waiting = value.waiting || null
          if (value.waiting) a.state = 'waiting'
          else if (a.state === 'waiting') a.state = 'starting'
          this.refresh()
          if (!content) draw()
        }
        // The device running it stopped and another carries it on: the
        // answer goes on in place, the header names the new device, and
        // the line under the answer says it moved.
        if (value.recovered) {
          const r = value.recovered
          a.route = { ...(a.route || {}), executorName: r.toName, devices: undefined, stages: [] }
          if (r.model) a.model = oneLine(r.model.alias || r.model.name, 60)
          this.refresh()
        }
        const d = value.delta
        if (!d) continue
        if (d.reasoning_content || d.content) {
          tokens++
          if (!firstAt) firstAt = this.now()
          const secs = (this.now() - firstAt) / 1000
          a.tokens = tokens
          if (secs > 0.4) a.tps = tokens / secs
        }
        if (d.reasoning_content && !content) {
          if (!thinkingSince) thinkingSince = this.now()
          a.state = 'thinking'
        }
        // The answer starts at its first word: some models begin it with a
        // space or a blank line, which would push it off the ● mark.
        const text = content ? d.content : String(d.content || '').replace(/^\s+/, '')
        if (text) {
          if (!content) {
            content = true
            if (thinkingSince) {
              thought = this.now() - thinkingSince
              this.screen.pending = []
              this.screen.commit([{ first: [seg('✻ ', S.dim)], segs: [seg(`Thought for ${Math.max(1, Math.round(thought / 1000))}s`, S.dim)] }])
            } else {
              this.screen.setPending([])
            }
          }
          a.state = 'answering'
          md.push(text)
        }
        this.refresh()
        later()
      }
    } finally {
      clearTimeout(timer)
      this.task.tick = null
      if (content) draw(true)
      else this.screen.setPending([])
      const text = md.text
      if (text.trim()) this.messages.push({ role: 'assistant', content: withSourceList(text, search?.sources) })
      if (!final) {
        if (content) this.add(V.blankLine())
      }
    }
    // A model that always thinks does so with thinking off too.
    if (!content) this.note(!thinkingSince ? 'The model gave no answer.' : this.cfg.think ? THOUGHT_ONLY : THOUGHT_ONLY_ALWAYS, 'warn')
    // The line under the answer: which model, where, how fast.
    const r = final?.route || route
    const seconds = firstAt ? (this.now() - firstAt) / 1000 : 0
    const tps = final?.timings?.predicted_per_second || (seconds > 0 ? (final?.usage?.completion_tokens || tokens) / seconds : 0)
    const meta = [seg(a.model || this.modelLabel())]
    if (r) meta.push(seg(' · '), ...V.devicesText(r).map((s) => seg(s.t, S.dim)))
    if (tps > 0) meta.push(seg(` · ${tps.toFixed(1)} tok/s`))
    meta.push(seg(` · ${final?.usage?.completion_tokens || tokens} tokens`))
    // Words guessed ahead and kept, when the device that ran it guessed.
    const g = final?.guesses
    if (g?.drafted > 0) meta.push(seg(` · ${g.accepted} of ${g.drafted} guesses kept`))
    if (thought) meta.push(seg(` · thought ${Math.max(1, Math.round(thought / 1000))}s`))
    if (r?.choice?.model && r.choice.reasons?.length) meta.push(seg(` · picked for a level ${r.choice.level} request: ${oneLine(r.choice.reasons.join(', '), 120)}`))
    for (const moved of r?.recovered || []) meta.push(seg(` · continued from ${oneLine(moved.fromName, 40)}`))
    if (final?.finish_reason === 'length') meta.push(seg(' · cut off at the length limit', S.warn))
    const lines = [V.blankLine(), { first: [seg('  ')], segs: meta.map((s) => seg(s.t, s.s ? { ...s.s, d: true } : S.dim)) }]
    if (search?.sources?.length) {
      lines.push(V.blankLine(), { first: [seg('  ')], segs: [seg('Sources', S.bold)] })
      for (const s of search.sources) {
        lines.push({ first: [seg(`  [${s.n}] `, S.sky)], rest: [seg('      ')], segs: [seg(oneLine(s.title || s.url, 200)), seg('  '), seg(oneLine(s.url, 400), { d: true, u: true })] })
      }
    }
    lines.push(V.blankLine())
    this.add(lines)
    this.last = { model: a.model || this.modelLabel(), route: r, tps }
  }

  // Commands. Each takes the text after its name.

  async cmdHelp () {
    this.add(V.helpView(COMMANDS))
  }

  async cmdExit () {
    this.exit()
  }

  async cmdQuit () {
    this.exit()
  }

  // The mesh's notes, newest last: the last 30, or as many as asked.
  async cmdLog (arg) {
    const n = /^\d{1,3}$/.test(arg) ? Math.max(1, Number(arg)) : 30
    this.unread = 0
    if (!this.log.length) return this.note('Nothing in the log.', 'dim')
    const shown = this.log.slice(-n)
    this.note(`The mesh's last ${shown.length} ${shown.length === 1 ? 'note' : 'notes'}. They need nothing from you unless something does not work.`, 'dim')
    for (const entry of shown) {
      const time = new Date(entry.at).toTimeString().slice(0, 8)
      this.add({ first: [seg(`  ${time}  `, S.dim)], rest: [seg(' '.repeat(12))], segs: [seg(entry.text), seg(entry.times > 1 ? ` (${entry.times} times)` : '', S.dim)] })
    }
    this.refresh()
  }

  async cmdClear () {
    this.screen.clear()
  }

  async cmdNew () {
    this.session = newSession()
    this.messages = []
    this.attachments = []
    this.screen.clear()
    this.note('A new conversation. The model has forgotten the last one.', 'dim')
  }

  async cmdModel (arg) {
    if (!arg) {
      const list = this.mesh.models()
      if (!list.length) return this.note('No models yet. `/models` suggests some for this device.', 'warn')
      const current = this.cfg.model === 'auto' ? 'auto' : (this.mesh.resolveModel(this.cfg.model)?.id || this.cfg.model)
      this.note(`Chatting with ${this.cfg.model === 'auto' ? 'auto: the smallest model up to each question' : this.modelLabel()}.`)
      this.add(V.chatModelsView(list, current))
      this.note('`/model <name>` picks one; `/model auto` lets the mesh pick for each question.', 'dim')
      return
    }
    if (arg.toLowerCase() === 'auto') {
      await this.set({ model: 'auto' })
      return this.note('The mesh now picks a model for each question: the smallest one up to it.', 'ok')
    }
    const m = this.mesh.resolveModel(arg)
    if (!m) return this.note(`No model ${oneLine(arg, 60)} here or on your devices. \`/model\` lists them.`, 'error')
    await this.set({ model: m.alias })
    this.note(`Chatting with ${oneLine(m.alias, 60)}${m.local ? '' : ', on another device'}${m.vision ? '. It reads pictures' : ''}.`, 'ok')
  }

  async set (changes) {
    Object.assign(this.cfg, changes)
    for (const key of Object.keys(changes)) this.fromFlags.delete(key)
    await this.settings.save(changes)
    this.refresh()
  }

  async toggle (key, arg, label) {
    const v = onOff(arg)
    if (v === null) {
      this.note(`${label} is ${this.cfg[key] ? 'on' : 'off'}. Say \`on\` or \`off\` to change it.`)
      return null
    }
    await this.set({ [key]: v })
    return v
  }

  async cmdThink (arg) {
    const v = await this.toggle('think', arg, 'Thinking')
    if (v === true) this.note('Models that reason think before they answer. The thinking stays hidden.', 'ok')
    if (v === false) this.note('Models answer straight away, without thinking first.', 'ok')
  }

  async cmdWeb (arg) {
    const v = await this.toggle('web', arg, 'Web search')
    if (v === true) this.note('Web search is on. For a question the web helps with, the model writes searches, DuckDuckGo finds pages, this device reads them, and the answer lists its sources. Only the searches and page requests leave this device.', 'ok')
    if (v === false) this.note('Web search is off.', 'ok')
  }

  // In the mesh memory pool, or out of it: in it, questions here read what
  // the person's other devices with it on remember, and this one keeps its
  // chats for them (memory.js). Out of it, it asks no one, and keeps and
  // shares nothing new from that moment. `clear` forgets what it kept.
  async cmdMeshMemory (arg) {
    if (arg.toLowerCase() === 'clear') {
      const had = this.chatMemory ? await this.chatMemory.clear() : 0
      return this.note(had ? `Forgot the ${had === 1 ? 'question and answer' : `${had} questions and answers`} this device kept.` : 'This device keeps nothing to forget.', 'ok')
    }
    const v = onOff(arg)
    if (v === null) return this.note(`Mesh memory is ${this.cfg.meshMemory ? 'on' : 'off'}. Say \`on\`, \`off\` or \`clear\`.`)
    if (this.chatMemory) this.chatMemory.enabled = v
    await this.set({ meshMemory: v })
    await this.mesh.configure({ meshMemory: { share: v } })
    this.note(v ? MESH_MEMORY_ON_NOTE : MESH_MEMORY_OFF_NOTE, 'ok')
  }

  async cmdAttach (arg) {
    if (!arg) {
      if (!this.attachments.length) return this.note('Nothing attached. `/attach <file>`, or drop a file on this window.')
      return this.note(`Attached: ${this.attachments.map((a) => oneLine(a.name, 60)).join(', ')}.`)
    }
    const paths = parsePaths(arg) || [path.resolve(arg.replace(/^~(?=\/|$)/, os.homedir()))]
    await this.attach(paths)
  }

  // What the person's other devices remember: the devices in the mesh memory
  // pool with this one are asked, what they send is shown, and it goes with
  // the next message, quoted as data. Only while this one is in the pool
  // too (/mesh-memory).
  async cmdRecall (arg) {
    if (!this.cfg.meshMemory) return this.note(MESH_MEMORY_OFF, 'dim')
    const sharing = this.mesh.peers().filter((p) => p.meshMemory)
    if (!sharing.length) {
      return this.note(this.mesh.meshes().length
        ? 'None of your devices shares its memory with this one now. In PeerSky, turn on "Share memory with my meshes" on the device that has it.'
        : 'Not in a mesh yet: `/create` makes one, `/join <code>` joins one.', 'dim')
    }
    this.note(`Asking ${sharing.length === 1 ? oneLine(sharing[0].name || 'a device', 40) : `${sharing.length} devices`} what they remember…`, 'dim')
    const result = await this.mesh.askMemory(arg.trim(), { limit: 8 })
    for (const d of result.devices) {
      if (!d.ok) this.note(`${oneLine(d.name || 'A device', 40)} did not answer: ${oneLine(d.message || d.code, 120)}`, 'warn')
    }
    if (!result.items.length) return this.note(arg.trim() ? 'Your devices remember nothing about that.' : 'Your devices remember nothing yet.', 'dim')
    for (const item of result.items) {
      this.add({ first: [seg('◌ ', S.sky)], segs: [seg(memoryLabel(item), S.dim)] })
      this.add({ first: [seg('  ')], rest: [seg('  ')], segs: [seg(memoryLine(item))] })
    }
    this.add(V.blankLine())
    const text = memoryText(result.items)
    this.attachments = this.attachments.filter((a) => a.kind !== 'memory')
    this.attachments.push({ kind: 'memory', name: `memory from ${memoryDevices(result.items).join(', ')}`, text, size: Buffer.byteLength(text) })
    this.note('It goes with your next message. Backspace on an empty input takes it off.', 'ok')
  }

  // As the desktop app shows them: the largest that fit this device, one
  // quantization each, those that run partly in RAM, and those that fit only
  // with your other devices. The rest are named on a line; `/models all`
  // lists every one.
  async cmdModels (arg) {
    const { local, ram, pooled } = await this.memory()
    const opts = { contextLength: this.ctx }
    const all = arg.toLowerCase() === 'all'
    const fitting = this.store.recommended({ ...opts, memory: local })
    const shown = all ? fitting : fitting.slice(0, SHOWN)
    const here = new Set(fitting.map((r) => r.repo))
    const rated = (list) => list.map((r) => ({ ...r, fit: V.fitOf(r.need, local, pooled, ram) }))
    const larger = rated(this.store.recommended({ ...opts, memory: Infinity }).filter((r) => !here.has(r.repo)))
    const tooBig = larger.filter((r) => r.fit === 'too-big')
    const list = [...larger.filter((r) => r.fit !== 'too-big'), ...rated(shown), ...(all ? tooBig : [])]
    this.lastTable = { kind: 'models', rows: list.map((r) => ({ repo: r.repo, quant: r.quant })) }
    if (!list.length) this.note('None of the starter models fits this device. `/search` finds smaller ones.', 'warn')
    else this.add(V.modelsView(list, { local, ram, pooled }))
    if (!all && fitting.length > shown.length) this.note(`${fitting.length - shown.length} smaller ones fit too: ${fitting.slice(shown.length).map((r) => oneLine(r.name, 40)).join(', ')}. \`/models all\` lists every one.`, 'dim')
    if (!all && tooBig.length) this.note(`Too big for this device${pooled > local ? ' and your mesh' : ''}: ${tooBig.map((r) => `${oneLine(r.name, 40)} (needs ${bytes(r.need)})`).join(', ')}.`, 'dim')
  }

  async cmdSearch (arg) {
    if (!arg) return this.note('`/search <words>`, for example `/search qwen3.5`.', 'warn')
    this.note('Searching Hugging Face…', 'dim')
    const results = await this.hf.search(arg, { limit: 20 })
    if (!results.length) return this.note('No GGUF models found.', 'warn')
    this.lastTable = { kind: 'search', rows: results.map((r) => ({ repo: r.repo })) }
    this.add(V.searchView(results))
  }

  // A row of the last table, by its number.
  row (arg, kinds) {
    if (!/^\d{1,3}$/.test(arg) || !this.lastTable || !kinds.includes(this.lastTable.kind)) return null
    return this.lastTable.rows[Number(arg) - 1] || null
  }

  async cmdFiles (arg) {
    if (!arg) return this.note('`/files <repo>` or `/files <#>` after `/search`.', 'warn')
    const repo = this.row(arg, ['search', 'models'])?.repo || arg
    const files = await this.hf.files(repo)
    if (!files.quants.length) return this.note('No GGUF models in that repository.', 'warn')
    const { local, ram, pooled } = await this.memory()
    const have = new Set(this.store.list().map((m) => m.id))
    // The file that reads pictures comes along, and takes memory too.
    const projector = pickProjector(files.extras?.mmproj)
    this.lastTable = { kind: 'files', repo, rows: files.quants.map((q) => ({ repo, quant: q.quant })) }
    this.add(V.filesView(repo, { ...files, projector: projector ? { bytes: projector.bytes } : null }, { local, ram, pooled, have, extra: projectorNeed(projector?.bytes) }))
  }

  async cmdPull (arg) {
    const parts = words(arg)
    let repo = parts[0]
    let quant = parts[1]
    const picked = parts.length === 1 ? this.row(parts[0], ['models', 'files']) : null
    if (picked) ({ repo, quant } = picked)
    if (!repo || !quant) return this.note('`/pull <repo> <type>`, for example `/pull ggml-org/Qwen3.5-0.8B-GGUF Q4_0`, or `/pull <#>` after `/models` or `/files`.', 'warn')
    const controller = new AbortController()
    const label = `${repo} ${quant}`
    this.task = { kind: 'pull', controller }
    this.activity = { state: 'pull', label, received: 0, total: 0, speed: 0 }
    const samples = []
    const bar = () => {
      const a = this.activity
      const pct = a.total > 0 ? Math.min(1, a.received / a.total) : 0
      const n = 24
      const full = Math.round(pct * n)
      return {
        first: [seg('↓ ', S.sky)],
        segs: [
          seg(oneLine(label, 80), S.bold), seg('  '),
          seg('█'.repeat(full), S.sky), seg('░'.repeat(n - full), { fg: 'line' }),
          seg(` ${Math.floor(pct * 100)}%`),
          seg(a.total > 0 ? `  ${bytes(a.received)} of ${bytes(a.total)}` : '  starting', S.dim),
          seg(a.speed > 0 ? `  ${bytes(a.speed)}/s` : '', S.dim)
        ]
      }
    }
    this.screen.setPending([bar()])
    this.refresh()
    this._footer()
    let last = 0
    try {
      const entry = await this.store.add({ repo, quant }, {
        signal: controller.signal,
        onprogress: ({ received, total }) => {
          const t = this.now()
          samples.push([t, received])
          while (samples.length > 2 && t - samples[0][0] > 3000) samples.shift()
          const [t0, r0] = samples[0]
          Object.assign(this.activity, { received, total, speed: t - t0 > 300 ? ((received - r0) * 1000) / (t - t0) : this.activity.speed })
          if (t - last > 100) {
            last = t
            this.screen.setPending([bar()])
            this.refresh()
          }
        }
      })
      this.activity.received = this.activity.total
      this.screen.commit([bar()])
      this.note(`${oneLine(entry.alias, 60)} is ready (${bytes(entry.bytes)}), checked against its SHA-256 ${entry.id.slice(0, 16)}…`, 'ok')
      this.mesh.advertise?.()
    } catch (err) {
      this.screen.commit([bar()])
      if (controller.signal.aborted) this.note('Stopped. `/pull` again picks up where it stopped.', 'dim')
      else throw err
    } finally {
      this.task = null
      this.activity = { state: 'idle' }
    }
  }

  async cmdRm (arg) {
    if (!arg) return this.note('`/rm <model>`: its name or the start of its id.', 'warn')
    const list = this.store.list().filter((m) => m.alias === arg || m.id.startsWith(arg.toLowerCase()))
    if (!list.length) return this.note(`No model ${oneLine(arg, 60)} on this device.`, 'error')
    if (list.length > 1) return this.note(`${oneLine(arg, 60)} fits more than one model: give more of its id.`, 'error')
    const [entry] = list
    const yes = await this.ask(entry.external
      ? `Stop using ${oneLine(entry.alias, 60)}? The file stays where it is.`
      : `Delete ${oneLine(entry.alias, 60)} (${bytes(entry.bytes)}) from this device?`)
    if (!yes) return this.note('Kept.', 'dim')
    await this.store.remove(entry.id)
    if (this.cfg.model === entry.alias) await this.set({ model: 'auto' })
    this.note(`Removed ${oneLine(entry.alias, 60)}${entry.external ? '; the file stays where it is' : ''}.`, 'ok')
  }

  async cmdImport (arg) {
    if (!arg) return this.note('`/import <file.gguf>`: a model file already on this device.', 'warn')
    const file = parsePaths(arg)?.[0] || path.resolve(arg.replace(/^~(?=\/|$)/, os.homedir()))
    const controller = new AbortController()
    this.task = { kind: 'import', controller }
    this.activity = { state: 'import', label: path.basename(file) }
    this.refresh()
    try {
      const had = new Set(this.store.list().map((m) => m.id))
      const entry = await this.store.importFile(file, { signal: controller.signal })
      if (had.has(entry.id)) this.note(`${oneLine(entry.alias, 60)} is on this device already.`, 'ok')
      else this.note(`${oneLine(entry.alias, 60)} is ready; the file stays where it is.`, 'ok')
      this.mesh.advertise?.()
    } finally {
      this.task = null
      this.activity = { state: 'idle' }
    }
  }

  // A mesh by its name or the start of its id, in `list` (the joined ones
  // unless said). With one in the list, none needs naming.
  findMesh (ref, list = this.mesh.meshes(), { none = 'Not in a mesh yet: `/create` makes one, `/join <code>` joins one.', what = 'mesh' } = {}) {
    if (!list.length) throw new Error(none)
    if (!ref && list.length === 1) return list[0]
    if (!ref) throw new Error('Which mesh? `/mesh` lists them.')
    const byName = list.filter((m) => m.name && m.name === ref)
    const matches = byName.length ? byName : list.filter((m) => m.id.startsWith(ref.toLowerCase()))
    if (!matches.length) throw new Error(`No ${what} ${oneLine(ref, 60)}.`)
    if (matches.length > 1) throw new Error(`${oneLine(ref, 60)} fits more than one mesh: give more of its id.`)
    return matches[0]
  }

  // The meshes this device left, which it can join again without a code.
  leftMeshes () {
    return this.mesh.leftMeshes?.() || []
  }

  async cmdMesh () {
    const list = this.mesh.meshes()
    const left = this.leftMeshes()
    if (!list.length && !left.length) return this.note('Not in a mesh yet: `/create` makes one, `/join <code>` joins one.', 'warn')
    this.add(V.meshesView(list, left))
    if (left.length) this.note('`/rejoin <mesh>` joins a left one again without its code; `/forget <mesh>` drops its code from this device.', 'dim')
  }

  async cmdRename (arg) {
    const [ref, ...rest] = words(arg)
    const name = rest.join(' ')
    if (!ref || !name.trim()) return this.note('`/rename <mesh> <name>`, such as `/rename Home Studio`. The name stays on this device.', 'warn')
    const m = this.findMesh(ref, [...this.mesh.meshes(), ...this.leftMeshes()])
    const renamed = await this.mesh.rename(m.id, name)
    this.note(renamed.name ? `This device calls ${m.id.slice(0, 12)} ${oneLine(renamed.name, 60)} now.` : `${m.id.slice(0, 12)} has no name now.`, 'ok')
  }

  async cmdRejoin (arg) {
    const joined = arg && this.mesh.meshes().find((m) => m.name === arg || m.id.startsWith(arg.toLowerCase()))
    if (joined) return this.note(`This device is in ${oneLine(joined.name || joined.id.slice(0, 12), 60)} already.`, 'warn')
    const m = this.findMesh(arg, this.leftMeshes(), { none: 'No mesh to join again: this device has not left one, or forgot it. `/join <code>` joins with a code.', what: 'left mesh' })
    await this.mesh.rejoin(m.id)
    this.note(`Joined ${oneLine(m.name || m.id.slice(0, 12), 60)} again. Its devices show at the top once they connect.`, 'ok')
  }

  async cmdForget (arg) {
    const joined = arg && this.mesh.meshes().find((m) => m.name === arg || m.id.startsWith(arg.toLowerCase()))
    if (joined) return this.note(`This device is in ${oneLine(joined.name || joined.id.slice(0, 12), 60)}: \`/leave\` it first.`, 'warn')
    const m = this.findMesh(arg, this.leftMeshes(), { none: 'No left mesh to forget.', what: 'left mesh' })
    const label = oneLine(m.name || m.id.slice(0, 12), 60)
    if (!await this.ask(`Forget ${label}? Joining it again will take its code from another device.`)) return this.note('Kept.', 'dim')
    await this.mesh.forget(m.id)
    this.note(`Forgot ${label}: its code is gone from this device.`, 'ok')
  }

  async cmdCreate (arg) {
    const created = await this.mesh.create(arg)
    this.note(`Mesh ${meshLabel(created)} created. Add a device with this code:`, 'ok')
    this.add([{ first: [seg('    ')], segs: [seg(created.code, S.bold)], hard: true }])
    this.note('Whoever has the code can join, so share it only with your own devices.', 'dim')
  }

  async cmdJoin (arg) {
    const [code, ...name] = arg.split(/\s+/)
    if (!code) return this.note('`/join <code>`: the code `/create` or `/invite` shows on another device.', 'warn')
    const joined = await this.mesh.join(code, name.join(' '))
    const line = (label) => V.say(`Joined mesh ${label}. Its devices show at the top once they connect.`, 'ok')
    const lines = [line(meshLabel(joined))]
    this.add(lines)
    this.joinedLine = joined.name ? null : { id: joined.id, line, lines }
  }

  async cmdInvite (arg) {
    const m = this.findMesh(arg)
    this.note(`The code for ${oneLine(m.name || m.id.slice(0, 12), 60)}:`)
    this.add([{ first: [seg('    ')], segs: [seg(this.mesh.invite(m.id), S.bold)], hard: true }])
    this.note('Whoever has the code can join, so share it only with your own devices.', 'dim')
  }

  async cmdLeave (arg) {
    if (!arg && this.mesh.meshes().length !== 1) return this.note('`/leave <mesh>`: its name or the start of its id.', 'warn')
    const m = this.findMesh(arg)
    const label = oneLine(m.name || m.id.slice(0, 12), 60)
    if (!await this.ask(`Leave ${label}? Your devices there stop seeing this one.`)) return this.note('Still in it.', 'dim')
    await this.mesh.leave(m.id)
    this.note(`Left ${label}. \`/rejoin\` joins it again without its code; \`/forget\` drops the code from this device.`, 'ok')
  }

  async cmdDevices () {
    const models = this.store.list()
    const here = models.length ? models.slice(0, 3).map((m) => oneLine(m.alias, 40)).join(', ') + (models.length > 3 ? ` and ${models.length - 3} more` : '') : 'no models'
    this.add(V.devicesView({ name: this.mesh.name, lends: this.mesh.budget(), lending: this.lending(), here }, this.mesh.peers()))
    if (!this.mesh.peers().length) this.note(this.mesh.meshes().length ? 'No other device is connected yet.' : 'Not in a mesh yet: `/create` makes one, `/join <code>` joins one.', 'dim')
  }

  async cmdLend (arg) {
    const v = await this.toggle('lend', arg, 'Lending')
    if (v === null) return
    await this.mesh.configure({ share: { enabled: v } })
    this.note(v
      ? `This device runs requests from your other devices, with up to ${bytes(this.mesh.budget())} of memory.`
      : 'This device no longer runs requests from your other devices. It still uses theirs.', 'ok')
  }

  async cmdMemory (arg) {
    if (!arg) return this.note(`This device lends ${this.cfg.memory > 0 ? `at most ${this.cfg.memory} GB` : 'what it can spare'}: ${bytes(this.mesh.budget())} now. \`/memory <GB>\` or \`/memory auto\` changes it.`)
    const gb = arg.toLowerCase() === 'auto' ? 0 : Number(arg.replace(/\s*gb$/i, ''))
    if (!Number.isFinite(gb) || gb < 0 || gb > 4096) return this.note('`/memory <GB>`, such as `/memory 8`, or `/memory auto`.', 'warn')
    await this.set({ memory: gb })
    await this.mesh.configure({ share: { memoryLimit: gb * GiB } })
    this.note(gb > 0 ? `This device lends at most ${gb} GB: ${bytes(this.mesh.budget())} now.` : `This device lends what it can spare: ${bytes(this.mesh.budget())} now.`, 'ok')
  }

  async applyPublic () {
    await this.mesh.setPublic({ enabled: this.cfg.public, use: this.cfg.usePublic, serve: this.cfg.servePublic })
  }

  async cmdPublic (arg) {
    const v = onOff(arg)
    if (v === null) return this.note(`The public mesh is ${this.cfg.public ? 'on' : 'off'}. On, this device joins it and sees its devices; nothing goes to them and nothing of theirs runs here unless \`/use-public\` or \`/serve-public\` is on too.`)
    await this.set(v ? { public: true } : { public: false, usePublic: false, servePublic: false })
    await this.applyPublic()
    this.note(v
      ? 'This device is on the public mesh. It sees strangers\' devices there; your prompts stay on your devices and theirs do not run here, unless `/use-public` or `/serve-public` is on.'
      : 'This device left the public mesh: no strangers\' devices, for either direction.', 'ok')
  }

  async cmdUsePublic (arg) {
    const v = onOff(arg)
    if (v === null) return this.note(`Using public devices is ${this.cfg.usePublic ? 'on' : 'off'}. On, a prompt your own devices cannot run goes to a stranger's device on the public mesh, which sees that prompt.`)
    await this.set(v ? { usePublic: true, public: true } : { usePublic: false })
    await this.applyPublic()
    this.note(v
      ? 'When none of your devices can run a prompt, it goes to a stranger\'s device on the public mesh. That device sees the prompt and its answer. Your own devices always come first.'
      : 'Your prompts stay on your own devices.', 'ok')
  }

  async cmdServePublic (arg) {
    const v = onOff(arg)
    if (v === null) return this.note(`Serving the public is ${this.cfg.servePublic ? 'on' : 'off'}. On, strangers on the public mesh can run their prompts on this device.`)
    if (v && !this.cfg.servePublic) {
      const yes = await this.ask(`Let strangers on the public mesh run their prompts on this device, with up to ${bytes(this.mesh.budget())} of its memory? They never see your files or chats, but they use its power.`)
      if (!yes) return this.note('Strangers\' prompts still do not run here.', 'dim')
    }
    await this.set(v ? { servePublic: true, public: true } : { servePublic: false })
    await this.applyPublic()
    this.note(v
      ? 'This device now runs strangers\' prompts from the public mesh. `/serve-public off` stops it.'
      : 'Strangers\' prompts no longer run on this device.', 'ok')
  }

  async cmdMode (arg) {
    if (!arg) return this.note(`The mode is ${this.cfg.mode}: auto picks for each prompt, delegate runs it on one device, pipeline splits the model across devices.`)
    const mode = arg.toLowerCase()
    if (!['auto', 'delegate', 'pipeline'].includes(mode)) return this.note('`/mode auto`, `/mode delegate` or `/mode pipeline`.', 'warn')
    await this.set({ mode })
    await this.mesh.configure({ scheduler: { mode } })
    this.note(`Mode ${mode}.`, 'ok')
  }

  async cmdCtx (arg) {
    if (!arg) return this.note(`The context is ${this.cfg.ctx} tokens. \`/ctx <n>\` sets it from the next start.`)
    const n = Number(arg)
    if (!Number.isInteger(n) || n < 512 || n > 1048576) return this.note('`/ctx <n>`: a whole number of tokens, at least 512.', 'warn')
    await this.set({ ctx: n })
    this.note(`The context is ${n} tokens from the next time peer-llm starts: models already loaded keep theirs until then.`, 'ok')
  }

  // Guessing words ahead (speculative decoding) on this device: a model
  // loaded here starts again with it once its answer is done.
  async cmdGuesses (arg) {
    const v = await this.toggle('guesses', arg, 'Guessing ahead')
    if (v === null) return
    this.engine?.configure?.({ speculative: v })
    if (v) this.note('Guessing ahead is on. The model\'s own prediction layers, a small model of the same family on this device, or text the answer repeats guess the next words, and the model checks them all in one pass, so answers come sooner and read the same.', 'ok')
    else this.note('Guessing ahead is off: every word takes its own pass.', 'ok')
  }

  // PeerSky's browser themes: the colors change at once, everything on the
  // screen is drawn again in them, and the next start uses them too.
  async cmdTheme (arg) {
    const names = THEMES.map((t) => t.label)
    const list = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
    if (!arg) {
      this.add(V.themesView(THEMES, this.theme.name, this.depth))
      this.note(this.depth === 16
        ? '`/theme <name>` changes it. In 16 colors no theme paints a background, so the light ones are for a light terminal.'
        : '`/theme <name>` changes it. Dark keeps the terminal\'s own background; the others paint their own, as in PeerSky.', 'dim')
      if (this.depth === 0) this.note('Colors are off here (NO_COLOR, or a terminal without them), so a theme shows once they are on.', 'dim')
      return
    }
    const theme = findTheme(arg)
    if (!theme) return this.note(`No theme ${oneLine(arg, 40)}. The themes: ${list}.`, 'warn')
    this.theme = makeTheme(this.depth, theme.name)
    this.screen.theme = this.theme
    this.screen.repaint()
    await this.set({ theme: theme.name })
    if (this.depth === 0) return this.note(`Theme ${theme.label} is saved. Colors are off here (NO_COLOR, or a terminal without them), so it shows once they are on.`, 'ok')
    this.note(`Theme ${theme.label}.`, 'ok')
  }

  async cmdSettings () {
    this.add(V.settingsView(this.cfg, { fromFlags: this.fromFlags, api: this.api, dir: this.dir, lends: this.mesh.budget() }))
  }
}
