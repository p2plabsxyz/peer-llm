// The tools an agent has in this version, built from the app's own
// functions: the web (lib/web), the person's notes, the drives they picked
// for the agent, and tabs.
//
// Reading tools run without asking: web_search, read_page, list_notes,
// read_note, read_drive_file. Writing tools always ask first: write_note,
// append_note, open_tab. Nothing here sends a message, deletes anything or
// changes a setting.
//
// Two reading tools can ask too. read_page opens an address without asking
// when the person gave it (in the chat, or in what the agent knows) or a
// search or a page listed it. An address the model put together itself
// asks first: an address can carry out what the agent has read. And
// web_search asks before a query takes words out that the agent has only
// from what it was told it remembers.

import { AgentError, cleanText, cleanLine, asDataLine } from './agent-text.js'
import { normalizeAgent, drivePath, AGENT_FIELDS } from './agent-def.js'
import { duckDuckGoRequest, parseDuckDuckGo, MAX_QUERY } from './web/duckduckgo.js'
import { readLink, linkProblem } from './web/links.js'
import { isPublicHttpUrl } from './web/url.js'

export { TOOL_NAMES } from './agent-def.js'

export const TOOL_LIMITS = Object.freeze({
  query: MAX_QUERY,
  url: AGENT_FIELDS.url,
  noteName: AGENT_FIELDS.noteName,
  // Characters of a note's text in one write.
  noteText: 20_000,
  drive: AGENT_FIELDS.drive,
  path: AGENT_FIELDS.path,
  // Results of one search, and how long it may take.
  results: 6,
  searchTimeout: 8000,
  retryDelay: 1000,
  // Characters read of one page, before the loop cuts it to its own room.
  pageChars: 24_000,
  // Names in one list of notes or of a folder.
  names: 200
})

// Where a tab may go, at most. An app that opens other schemes says which.
const TAB_SCHEMES = new Set(['http', 'https', 'hyper', 'ipfs', 'ipns'])

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function lineCount (text) {
  return text ? text.split('\n').length : 0
}

function hostOf (url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

// A signal that stops with the outer one, or after ms.
function within (signal, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  const onabort = () => controller.abort()
  if (signal?.aborted) onabort()
  else signal?.addEventListener?.('abort', onabort, { once: true })
  return {
    signal: controller.signal,
    done () {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onabort)
    }
  }
}

function pause (ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

// A note's name as a tool takes it: one line.
function noteName (value) {
  const name = cleanLine(value)
  if (!name) throw new AgentError('A note needs a name', 'ERR_BAD_ARGUMENTS')
  return name
}

// What a write would put in a note: its name and the text, cleaned, so
// what the person is shown is what is written.
function noteChange (args, tool = '') {
  const change = { name: noteName(args.name), text: cleanText(args.text) }
  if (tool === 'append_note' && !change.text) throw new AgentError('There is no text to add', 'ERR_BAD_ARGUMENTS')
  return change
}

// The address a tab would open, or an error for the model.
function tabUrl (value, schemes) {
  let url
  try {
    url = new URL(String(value).trim())
  } catch {
    throw new AgentError('That is not an address', 'ERR_BAD_ARGUMENTS')
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase()
  if (!schemes.has(scheme)) throw new AgentError(`Only ${[...schemes].join(', ')} addresses can be opened`, 'ERR_BLOCKED')
  if ((scheme === 'http' || scheme === 'https') && !isPublicHttpUrl(url)) throw new AgentError('Addresses on this device, on the local network, on other ports or with a login in them are not opened', 'ERR_BLOCKED')
  if (url.username || url.password) throw new AgentError('An address with a login in it is not opened', 'ERR_BLOCKED')
  return url.href
}

/**
 * What a writing call would change, for the person to allow: the same
 * facts in every app.
 *
 *   write_note, append_note: { kind: 'note', mode, name, exists, lines,
 *     before, after, text }. mode is 'create' (no such note yet),
 *     'replace' (write_note on a note that exists) or 'append'. lines: the
 *     lines written or added. before, after: the note's lines now and
 *     then. text: all of the text that would be written or added.
 *   open_tab: { kind: 'tab', url, host }, the whole address.
 *   read_page: { kind: 'page', url, host }, when it asks.
 *   web_search: { kind: 'search', query, remembered }, when it asks:
 *     the whole query, and the words of it that came from memory.
 *
 * @param {string} tool
 * @param {object} args The call's arguments, checked.
 * @param {{ existing?: string|null, name?: string, schemes?: Set<string>, remembered?: string[] }}
 *   [options] existing: the note's text now, or null when there is none.
 *   name: the note's name as the app has it. remembered: for a search,
 *   the words it took from memory.
 */
export function writePreview (tool, args, { existing = null, name = null, schemes = new Set(['http', 'https']), remembered = [] } = {}) {
  if (tool === 'write_note' || tool === 'append_note') {
    const change = noteChange(args, tool)
    const exists = typeof existing === 'string'
    const lines = lineCount(change.text)
    const before = exists ? lineCount(existing) : 0
    const append = tool === 'append_note'
    return {
      kind: 'note',
      mode: !exists ? 'create' : append ? 'append' : 'replace',
      name: typeof name === 'string' && name ? name : change.name,
      exists,
      lines,
      before,
      after: append ? before + lines : lines,
      text: change.text
    }
  }
  if (tool === 'open_tab') {
    const url = tabUrl(args.url, schemes)
    return { kind: 'tab', url, host: hostOf(url) }
  }
  if (tool === 'read_page') {
    const url = String(args.url).trim()
    return { kind: 'page', url, host: hostOf(url) }
  }
  if (tool === 'web_search') {
    const words = (Array.isArray(remembered) ? remembered : []).map((w) => asDataLine(w, 60)).filter(Boolean).slice(0, 16)
    return { kind: 'search', query: cleanLine(args.query), remembered: words }
  }
  return { kind: 'tool', tool, args }
}

// One query's results from DuckDuckGo, and its lite page a moment later
// when it turned the first ask away, as webSearch does.
async function search (query, fetchText, signal) {
  const ask = async (lite) => {
    const request = duckDuckGoRequest(query, { lite })
    const time = within(signal, TOOL_LIMITS.searchTimeout)
    try {
      const res = await fetchText(request.url, { method: request.method, headers: request.headers, body: request.body, signal: time.signal })
      const page = parseDuckDuckGo(res?.text, { limit: TOOL_LIMITS.results, lite })
      return { results: page.results, blocked: page.blocked || res?.status === 202, offline: false }
    } catch {
      return { results: [], blocked: false, offline: true }
    } finally {
      time.done()
    }
  }
  let page = await ask(false)
  if (!page.results.length && page.blocked && !signal?.aborted) {
    await pause(TOOL_LIMITS.retryDelay, signal)
    const again = await ask(true)
    if (again.results.length) page = again
  }
  return page
}

function searchWords (query) {
  return new Set(cleanLine(query).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
}

// The earlier query that says nearly what `query` says: eight in ten of
// their words or more the same. A search for one of the things a long one
// asked for together is not one: it finds other pages. null for none.
function nearlySame (query, earlier) {
  const words = searchWords(query)
  for (const asked of earlier) {
    const before = searchWords(asked)
    let both = 0
    for (const word of words) if (before.has(word)) both++
    const all = words.size + before.size - both
    if (all && both / all >= 0.8) return asked
  }
  return null
}

// The ways an address may stand in a text: as the model wrote it, as it is
// opened, with or without its last slash or its scheme.
function addressForms (raw, url) {
  const forms = new Set([raw, url.href])
  const rest = url.href.slice(url.protocol.length + 2)
  for (const form of [url.href, rest]) {
    forms.add(form)
    if (form.endsWith('/')) forms.add(form.slice(0, -1))
  }
  forms.add('http://' + rest)
  forms.add('https://' + rest)
  return [...forms].filter((f) => f.length >= 4)
}

/**
 * The tools for one agent: those its switches turn on and the app has the
 * functions for. The app's functions (each may throw; an AgentError's
 * message is told to the model):
 *
 *   web.fetchText(url, options)   as for webSearch and readLink: public
 *     addresses only, checked again on every redirect, no cookies.
 *   web.readPdf(bytes, { signal }) -> text   optional.
 *   notes.list({ signal }) -> [{ name, chars? }]
 *   notes.read(name, { signal }) -> { name, text } | null
 *   notes.write(name, text, { signal })    makes the note or replaces all
 *     of its text.
 *   notes.append(name, text, { signal })   adds text on a new line at the
 *     end; makes the note when there is none.
 *   drives.read({ drive, path }, { signal }) -> { text } for a file,
 *     { entries: [{ name, folder? }] } for a folder, or null. `drive` is
 *     the value of the agent's `knows` item, `path` starts with / and has
 *     no part that climbs out.
 *   files.read({ id, name }, { signal }) -> { text } | null   a file the
 *     person dropped on the agent.
 *   tabs.open(url, { signal })   opens a tab. tabs.schemes: what it opens
 *     besides http and https, of 'hyper', 'ipfs' and 'ipns'.
 *
 * @returns {object[]} Tools for runAgent.
 */
export function agentTools ({ agent, web = null, notes = null, drives = null, files = null, tabs = null } = {}) {
  const a = normalizeAgent(agent)
  const fn = (object, name) => (plain(object) && typeof object[name] === 'function' ? object[name].bind(object) : null)
  const tools = []
  const text = (max, description) => ({ type: 'string', minLength: 1, maxLength: max, description })

  const fetchText = fn(web, 'fetchText')
  if (a.tools.webSearch && fetchText) {
    // What the agent was told it remembers stays on the person's devices:
    // a query with words it can only have from there (runAgent's
    // fromMemory) asks first, and the person sees the whole query.
    const remembered = (args, context) => (typeof context?.fromMemory === 'function' ? context.fromMemory(cleanLine(args.query)) : [])
    tools.push({
      name: 'web_search',
      description: 'Search the web. Gives the best results, each with its title, its address and a short text. To read one of them, call read_page with its address.',
      parameters: { type: 'object', properties: { query: text(TOOL_LIMITS.query, 'One thing to search for, in a few words.') }, required: ['query'] },
      writes: false,
      cites: true,
      asks: (args, context) => remembered(args, context).length > 0,
      describe: (args, context) => writePreview('web_search', args, { remembered: remembered(args, context) }),
      async run ({ query }, { signal, earlier }) {
        const q = cleanLine(query)
        if (!q) throw new AgentError('The search needs words', 'ERR_BAD_ARGUMENTS')
        // Searched for already, in other words: its results are above.
        const again = nearlySame(q, typeof earlier === 'function' ? earlier().map((args) => String(args?.query ?? '')) : [])
        if (again !== null) throw new AgentError(`You searched for nearly the same words already ("${cleanLine(again)}"). Use those results: read one of the pages found, or answer`, 'ERR_BAD_ARGUMENTS')
        const page = await search(q, fetchText, signal)
        const source = `a web search for "${q}"`
        if (!page.results.length) {
          if (page.offline) throw new AgentError('The web search could not reach the internet', 'ERR_OFFLINE')
          if (page.blocked) throw new AgentError('The web search did not answer this time', 'ERR_BLOCKED')
          return { text: 'The search found nothing.', source }
        }
        return { text: page.results.map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${r.snippet}`.trim()).join('\n\n'), source }
      }
    })
  }

  if (a.tools.readPages && fetchText) {
    const readPdf = fn(web, 'readPdf')
    // What the person typed into the agent itself is given to it too: its
    // instructions, its starters and its links. Not the text of its notes
    // and files, which the agent may have written.
    const own = [a.instructions, ...a.starters, ...a.knows.filter((k) => k.kind === 'link').map((k) => k.url)].join('\n')
    const readable = (value) => {
      try {
        const url = new URL(String(value).trim())
        return isPublicHttpUrl(url) ? url : null
      } catch {
        return null
      }
    }
    tools.push({
      name: 'read_page',
      description: 'Read the web page at an address and get its text. Use it for a link the person gave you or for a search result.',
      parameters: { type: 'object', properties: { url: text(TOOL_LIMITS.url, 'The whole address, starting with https:// or http://.') }, required: ['url'] },
      writes: false,
      cites: true,
      // An address nobody gave the agent asks first. One that will not be
      // opened anyway (not a public web page) asks nothing.
      asks ({ url }, { seen }) {
        const target = readable(url)
        return !!target && !addressForms(String(url).trim(), target).some((form) => own.includes(form) || seen(form))
      },
      describe: (args) => writePreview('read_page', args),
      async run ({ url }, { signal }) {
        const page = await readLink(String(url).trim(), { fetchText, signal, maxChars: TOOL_LIMITS.pageChars })
        if (!page.ok) throw new AgentError(`The page was not read: ${linkProblem(page.why)}`, 'ERR_PAGE', { why: page.why })
        if (page.kind === 'pdf') {
          if (!readPdf) throw new AgentError(`The page was not read: ${linkProblem('pdf')}`, 'ERR_PAGE', { why: 'pdf' })
          const words = await readPdf(page.bytes, { signal })
          if (typeof words !== 'string' || !words.trim()) throw new AgentError(`The page was not read: ${linkProblem('pdf')}`, 'ERR_PAGE', { why: 'pdf' })
          return { text: `${page.title}\n\n${words}`, source: page.url }
        }
        return { text: page.title ? `${page.title}\n\n${page.text}` : page.text, source: page.url }
      }
    })
  }

  const list = fn(notes, 'list')
  const read = fn(notes, 'read')
  if (a.tools.readNotes && list) {
    tools.push({
      name: 'list_notes',
      description: 'List the names of the person\'s notes.',
      parameters: { type: 'object', properties: {} },
      writes: false,
      async run (args, { signal }) {
        const all = await list({ signal })
        const names = (Array.isArray(all) ? all : []).map((n) => asDataLine(typeof n === 'string' ? n : n?.name, TOOL_LIMITS.noteName)).filter(Boolean)
        if (!names.length) return { text: 'There are no notes yet.', source: 'the person\'s notes' }
        const shown = names.slice(0, TOOL_LIMITS.names)
        return { text: shown.map((n) => '- ' + n).join('\n') + (names.length > shown.length ? `\n(${names.length - shown.length} more notes are not listed.)` : ''), source: 'the person\'s notes' }
      }
    })
  }
  if (a.tools.readNotes && read) {
    tools.push({
      name: 'read_note',
      description: 'Read one of the person\'s notes by its name.',
      parameters: { type: 'object', properties: { name: text(TOOL_LIMITS.noteName, 'The name of the note.') }, required: ['name'] },
      writes: false,
      async run (args, { signal }) {
        const name = noteName(args.name)
        const note = await read(name, { signal })
        if (!note || typeof note.text !== 'string') throw new AgentError(`There is no note named "${name}"${a.tools.readNotes && list ? '. Call list_notes to see the names' : ''}`, 'ERR_NO_NOTE')
        return { text: note.text || '(The note is empty.)', source: `the note "${typeof note.name === 'string' && note.name ? note.name : name}"` }
      }
    })
  }

  const given = a.knows.filter((k) => k.kind === 'drive')
  const dropped = a.knows.filter((k) => k.kind === 'file')
  const readDrive = fn(drives, 'read')
  const readFile = fn(files, 'read')
  if ((given.length && readDrive) || (dropped.length && readFile)) {
    const names = [...new Set([...(readDrive ? given.map((g) => g.name) : []), ...(dropped.length && readFile ? ['files'] : [])])]
    tools.push({
      name: 'read_drive_file',
      description: `Read a file, or list a folder, in a drive the person gave this agent. The drives: ${names.map((n) => `"${n}"`).join(', ')}.`,
      parameters: {
        type: 'object',
        properties: {
          drive: text(TOOL_LIMITS.drive, 'The name of the drive.'),
          path: text(TOOL_LIMITS.path, 'The path of the file or folder in the drive, such as /notes/plan.md. A folder ends with /.')
        },
        required: ['drive', 'path']
      },
      writes: false,
      async run (args, { signal }) {
        const asked = cleanLine(args.drive)
        const path = drivePath(args.path)
        if (!path) throw new AgentError('That path cannot be read: it must stay inside the drive', 'ERR_BLOCKED')
        // The person's dropped files, as a drive of their own.
        if (asked.toLowerCase() === 'files' && dropped.length && readFile) {
          const name = path.slice(1)
          const file = dropped.find((f) => f.name === name) || dropped.find((f) => f.name.toLowerCase() === name.toLowerCase())
          if (!file) throw new AgentError(`There is no file "${name}". The files: ${dropped.map((f) => f.name).join(', ')}`, 'ERR_NO_FILE')
          const out = await readFile({ ...file }, { signal })
          if (!out || typeof out.text !== 'string') throw new AgentError(`The file "${file.name}" could not be read`, 'ERR_NO_FILE')
          return { text: out.text, source: `the file "${file.name}"` }
        }
        // Only a drive in this agent's own list, by its name or its key.
        const mine = readDrive ? given.filter((g) => g.drive === asked || g.name === asked || g.name.toLowerCase() === asked.toLowerCase()) : []
        if (!mine.length) throw new AgentError(`This agent was not given that drive. Its drives: ${names.join(', ') || 'none'}`, 'ERR_BLOCKED')
        // And only inside what was picked there: the folder, or the file.
        const inside = (g) => g.path === '/' || path === g.path || (g.path.endsWith('/') && (path + '/').startsWith(g.path))
        const item = mine.find(inside)
        if (!item) throw new AgentError(`This agent was given only ${mine.map((g) => g.path).join(', ')} in that drive`, 'ERR_BLOCKED')
        const out = await readDrive({ drive: item.drive, path }, { signal })
        const source = `${path} in the drive "${item.name}"`
        if (plain(out) && typeof out.text === 'string') return { text: out.text || '(The file is empty.)', source }
        if (plain(out) && Array.isArray(out.entries)) {
          const entries = out.entries.map((e) => asDataLine(typeof e === 'string' ? e : e?.name, 200) + (e?.folder === true ? '/' : '')).filter((e) => e && e !== '/').slice(0, TOOL_LIMITS.names)
          return { text: entries.length ? entries.map((e) => '- ' + e).join('\n') : '(The folder is empty.)', source }
        }
        throw new AgentError(`There is nothing at ${path} in that drive`, 'ERR_NO_FILE')
      }
    })
  }

  const write = fn(notes, 'write')
  const append = fn(notes, 'append')
  if (a.tools.writeNotes && read && (write || append)) {
    const parameters = (what) => ({
      type: 'object',
      properties: { name: text(TOOL_LIMITS.noteName, 'The name of the note.'), text: { type: 'string', maxLength: TOOL_LIMITS.noteText, description: what } },
      required: ['name', 'text']
    })
    // The note as it is now: its text, and its name as the app has it.
    const current = async (name, signal) => {
      const note = await read(name, { signal })
      const exists = !!note && typeof note.text === 'string'
      return { existing: exists ? note.text : null, name: exists && typeof note.name === 'string' && note.name ? note.name : name }
    }
    // The preview says whether the note exists and how long it is. The
    // write then goes to the note the preview named.
    const describe = (tool) => async (args, { signal }) => writePreview(tool, args, await current(noteChange(args, tool).name, signal))
    if (write) {
      tools.push({
        name: 'write_note',
        description: 'Make a new note, or replace all the text of a note that exists. The person is asked first. To add to a note, use append_note instead.',
        parameters: parameters('All the text of the note.'),
        writes: true,
        describe: describe('write_note'),
        async run (args, { signal }) {
          const change = noteChange(args)
          const { name } = await current(change.name, signal)
          await write(name, change.text, { signal })
          return { text: `Saved the note "${name}" (${lineCount(change.text)} lines).`, source: 'the person\'s notes' }
        }
      })
    }
    if (append) {
      tools.push({
        name: 'append_note',
        description: 'Add text at the end of a note. Makes the note when there is none. The person is asked first.',
        parameters: parameters('The text to add.'),
        writes: true,
        describe: describe('append_note'),
        async run (args, { signal }) {
          const change = noteChange(args, 'append_note')
          const { name } = await current(change.name, signal)
          await append(name, change.text, { signal })
          return { text: `Added ${lineCount(change.text)} lines to the note "${name}".`, source: 'the person\'s notes' }
        }
      })
    }
  }

  const open = fn(tabs, 'open')
  if (a.tools.openTabs && open) {
    const schemes = new Set(['http', 'https', ...(Array.isArray(tabs.schemes) ? tabs.schemes.filter((s) => TAB_SCHEMES.has(s)) : [])])
    tools.push({
      name: 'open_tab',
      description: 'Open a web address in a new browser tab for the person. The person is asked first.',
      parameters: { type: 'object', properties: { url: text(TOOL_LIMITS.url, 'The whole address, starting with https:// or http://.') }, required: ['url'] },
      writes: true,
      describe: (args) => writePreview('open_tab', args, { schemes }),
      async run (args, { signal }) {
        const url = tabUrl(args.url, schemes)
        await open(url, { signal })
        return { text: `Opened ${url} in a new tab.`, source: 'the browser' }
      }
    })
  }
  return tools
}
