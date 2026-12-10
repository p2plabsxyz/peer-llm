// Markdown from a model, for the terminal: bold, italics, code, headings,
// lists, quotes, tables and links (the text, then the address). Answers come
// a few characters at a time, so MarkdownStream gives the lines that are
// finished, which never change again, and the line still coming in, which is
// drawn again with each piece. Everything goes through safe() first.

import { safe } from './text.js'
import { seg } from './style.js'

const FENCE = /^(\s{0,3})(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TASK = /^\[([ xX])\]\s+(.*)$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/

// A line is read up to this many characters at a time. A longer one, as a
// model stuck on one word or another device may send, is read in pieces: a
// line of a million "[" would otherwise be read again for each of them, and
// again with every piece that streams in, and the chat would stop answering
// its keys.
export const MAX_LINE = 4096
// Inline marks are looked for this far at a time, and a table is drawn again
// with each piece that comes while it is still open, so it holds this much.
const MAX_INLINE = 2048
const MAX_TABLE = 32 * 1024
// A run of blanks longer than this says no more than this many do.
const MAX_BLANKS = 128
const BLANKS = new RegExp(`[ \\t]{${MAX_BLANKS + 1},}`, 'g')

// Where to cut text longer than max: after the last space near the end of
// what fits, else at max, never inside a character of two code units.
function cutAt (text, max) {
  const space = text.lastIndexOf(' ', max - 1)
  if (space >= max - 256) return space + 1
  const last = text.charCodeAt(max - 1)
  return last >= 0xd800 && last <= 0xdbff ? max - 1 : max
}

// A line as the pieces it is read in, each of at most max characters.
function pieces (line, max = MAX_LINE) {
  if (line.length <= max) return [line]
  const out = []
  let rest = line
  while (rest.length > max) {
    const at = cutAt(rest, max)
    out.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  if (rest) out.push(rest)
  return out
}

const CODE = { fg: 'sky' }
const BAR = { fg: 'line' }
const BULLET = { fg: 'sky' }
const DIM = { d: true }

function merge (base, extra) {
  return base ? { ...base, ...extra } : extra
}

// Inline markdown in `text` as segments in `base` style.
const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"\n]*")?\)|\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)|<(https?:\/\/[^>\s]+)>|\*\*\*(?=[^\s*])([\s\S]*?[^\s*])\*\*\*(?!\*)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}])|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)|(?<![\p{L}\p{N}_])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\p{L}\p{N}_])|\\([\\`*_{}[\]()#+\-.!|~<>])/u

export function inline (text, base = null, depth = 0) {
  const out = []
  let rest = String(text)
  if (rest.length > MAX_INLINE) {
    for (const piece of pieces(rest, MAX_INLINE)) out.push(...inline(piece, base, depth))
    return out
  }
  const plain = (t) => { if (t) out.push(seg(t, base)) }
  while (rest) {
    const m = depth > 4 ? null : INLINE.exec(rest)
    if (!m) {
      plain(rest)
      break
    }
    plain(rest.slice(0, m.index))
    rest = rest.slice(m.index + m[0].length)
    if (m[1] !== undefined) {
      // A code span: its text as it is, spaces at its ends trimmed once.
      const code = m[2].length > 2 && m[2].startsWith(' ') && m[2].endsWith(' ') ? m[2].slice(1, -1) : m[2]
      out.push(seg(code, merge(base, CODE)))
    } else if (m[4] !== undefined) {
      out.push(seg(`[picture${m[3] ? ': ' + m[3] : ''}]`, merge(base, DIM)))
      if (m[4]) out.push(seg(` (${m[4]})`, merge(base, DIM)))
    } else if (m[6] !== undefined) {
      const label = inline(m[5], merge(base, { u: true }), depth + 1)
      out.push(...label)
      const shown = label.map((s) => s.t).join('')
      if (shown !== m[6] && shown !== m[6].replace(/^mailto:/, '')) out.push(seg(` (${m[6]})`, merge(base, DIM)))
    } else if (m[7] !== undefined) {
      out.push(seg(m[7], merge(base, { u: true })))
    } else if (m[8] !== undefined) {
      out.push(...inline(m[8], merge(base, { b: true, i: true }), depth + 1))
    } else if (m[9] !== undefined || m[10] !== undefined) {
      out.push(...inline(m[9] ?? m[10], merge(base, { b: true }), depth + 1))
    } else if (m[11] !== undefined) {
      out.push(...inline(m[11], merge(base, { x: true }), depth + 1))
    } else if (m[12] !== undefined || m[13] !== undefined) {
      out.push(...inline(m[12] ?? m[13], merge(base, { i: true }), depth + 1))
    } else if (m[14] !== undefined) {
      plain(m[14])
    }
  }
  return out
}

function cells (row) {
  let text = row.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const out = []
  let cell = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      cell += '|'
      i++
    } else if (text[i] === '|') {
      out.push(cell.trim())
      cell = ''
    } else {
      cell += text[i]
    }
  }
  out.push(cell.trim())
  return out
}

function tableLine (rows) {
  let header = []
  let align = []
  let body = rows
  if (rows.length >= 2 && TABLE_RULE.test(rows[1])) {
    header = cells(rows[0]).map((c) => inline(c))
    align = cells(rows[1]).map((c) => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left')
    body = rows.slice(2)
  }
  return { table: { header, align, rows: body.filter((r) => !TABLE_RULE.test(r)).map((r) => cells(r).map((c) => inline(c))) } }
}

export function newState () {
  return { fence: null, table: null, tableChars: 0, blank: true }
}

function copyState (st) {
  return { ...st, table: st.table ? st.table.slice() : null }
}

// What a buffered table and an open state leave when the text ends or
// moves on.
function flush (st) {
  if (!st.table) return []
  const line = tableLine(st.table)
  st.table = null
  st.tableChars = 0
  return [line]
}

// The lines one line of markdown gives, with `st` updated.
export function block (text, st) {
  if (text.length > MAX_BLANKS) text = text.replace(BLANKS, (run) => run.slice(0, MAX_BLANKS))
  if (st.fence) {
    const close = FENCE.exec(text)
    if (close && close[2][0] === st.fence.ch && close[2].length >= st.fence.len && !close[3]) {
      st.fence = null
      st.blank = false
      return []
    }
    const body = st.fence.indent ? text.replace(new RegExp(`^ {0,${st.fence.indent}}`), '') : text
    return [{ first: [seg('│ ', BAR)], rest: [seg('│ ', BAR)], segs: [seg(body)], hard: true }]
  }
  const out = []
  if (st.table) {
    // A table past what one holds is drawn, and its next row starts another.
    if (TABLE_ROW.test(text) && st.tableChars + text.length <= MAX_TABLE) {
      st.table.push(text)
      st.tableChars += text.length
      return []
    }
    out.push(...flush(st))
  }
  if (TABLE_ROW.test(text)) {
    st.table = [text]
    st.tableChars = text.length
    st.blank = false
    return out
  }
  const open = FENCE.exec(text)
  if (open) {
    st.fence = { ch: open[2][0], len: open[2].length, indent: open[1].length }
    st.blank = false
    if (open[3]) out.push({ first: [seg('│ ', BAR)], segs: [seg(open[3], DIM)] })
    return out
  }
  if (!text.trim()) {
    if (!st.blank) out.push({ segs: [] })
    st.blank = true
    return out
  }
  st.blank = false
  let m
  if ((m = HEADING.exec(text))) {
    const level = m[1].length
    out.push({ segs: inline(m[2], level <= 2 ? { fg: 'sky', b: true } : { b: true }) })
  } else if (RULE.test(text)) {
    out.push({ rule: true })
  } else if ((m = QUOTE.exec(text))) {
    out.push({ first: [seg('│ ', DIM)], segs: inline(m[1], { i: true }) })
  } else if ((m = ITEM.exec(text))) {
    const depth = Math.min(4, Math.floor(m[1].replace(/\t/g, '    ').length / 2))
    const ordered = /\d/.test(m[2])
    let body = m[3]
    let mark = ordered ? m[2].replace(')', '.') : '•'
    const task = TASK.exec(body)
    if (task) {
      mark = task[1] === ' ' ? '☐' : '☑'
      body = task[2]
    }
    const lead = '  '.repeat(depth)
    out.push({ first: [seg(lead), seg(mark, BULLET), seg(' ')], rest: [seg(lead + ' '.repeat(mark.length + 1))], segs: inline(body) })
  } else {
    // Text, or the lines under a list item, kept at their indent.
    const indent = Math.min(8, (/^ */.exec(text)[0]).length)
    out.push({ first: indent ? [seg(' '.repeat(indent))] : undefined, segs: inline(text.trim()) })
  }
  return out
}

// All of a markdown text at once.
export function render (text) {
  const st = newState()
  const out = []
  for (const line of safe(text).split('\n')) for (const piece of pieces(line)) out.push(...block(piece, st))
  out.push(...flush(st))
  while (out.length && !out[out.length - 1].table && !out[out.length - 1].rule && out[out.length - 1].segs?.length === 0 && !out[out.length - 1].first) out.pop()
  return out
}

// An answer as it streams in. push() the pieces; take() gives the lines
// finished since the last take and the lines of the part still coming in.
export class MarkdownStream {
  constructor () {
    this.raw = ''
    // Where the text not yet made into finished lines starts.
    this.start = 0
    this.state = newState()
    this.lines = 0
  }

  push (text) {
    this.raw += text
  }

  get text () {
    return safe(this.raw)
  }

  take (final = false) {
    const done = []
    const finish = (text) => {
      for (const line of safe(text).split('\n')) for (const piece of pieces(line)) done.push(...block(piece, this.state))
    }
    const end = final ? this.raw.length : this.raw.lastIndexOf('\n')
    if (end >= this.start && (final || end >= 0)) {
      finish(this.raw.slice(this.start, end))
      this.start = final ? this.raw.length : end + 1
    }
    // A line that goes on and on is finished in pieces as it comes, so what
    // is drawn again with each piece stays short.
    while (this.raw.length - this.start > MAX_LINE) {
      const at = this.start + cutAt(this.raw.slice(this.start, this.start + MAX_LINE), MAX_LINE)
      finish(this.raw.slice(this.start, at))
      this.start = at
    }
    let pending = []
    if (final) {
      done.push(...flush(this.state))
      while (done.length && done[done.length - 1].segs?.length === 0 && !done[done.length - 1].first) done.pop()
    } else {
      const st = copyState(this.state)
      const tail = safe(this.raw.slice(this.start))
      if (tail) for (const line of tail.split('\n')) pending.push(...block(line, st))
      pending.push(...flush(st))
      pending = pending.filter((l) => l.table || l.rule || l.first || l.segs?.length)
    }
    this.lines += done.length
    return { done, pending }
  }
}
