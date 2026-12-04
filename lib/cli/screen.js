// The terminal as the interactive mode uses it: a header pinned at the top,
// the conversation scrolling under it in a scroll region, and the input
// with its hints at the bottom.
//
// The conversation is kept as lines (lines.js), laid out at the current
// width when drawn, so a resized terminal draws them again. Finished lines
// are added once; the line an answer is still writing is drawn again in
// place as it grows. Only this file writes to the terminal.
//
// A theme that paints (style.js) fills each row before it is drawn: the
// header on its bar, the rest on its paper.

import { wrap } from './lines.js'
import { seg } from './style.js'

// Lines kept for drawing again after a resize, and for PageUp.
const KEEP = 4000

const ESC = '\x1b['
const at = (row, col = 1) => `${ESC}${row};${col}H`

export class Screen {
  constructor ({ out, theme, rows = 24, cols = 80 }) {
    this.out = out
    this.theme = theme
    this.rows = rows
    this.cols = cols
    this.header = []
    this.footer = []
    // Where the cursor goes in the footer: { row, col }.
    this.cursor = { row: 0, col: 0 }
    this.lines = []
    this.pending = []
    this.buf = ''
    this.started = false
    // Rows scrolled back with PageUp; 0 follows the end.
    this.offset = 0
    this.behind = false
    // The terminal rows that show a row of a line marked bird (the
    // welcome's big bird), and whether any does: null until the
    // conversation is first drawn. onbird(shown) is called when that
    // changes and gives the header again, drawn with the change.
    this.birdRows = []
    this.bigBird = null
    this.onbird = null
    this._layout()
  }

  _layout () {
    this.top = this.header.length + 1
    this.bottom = Math.max(this.top, this.rows - this.footer.length)
    // Where the next row goes: bottom + 1 means after a scroll.
    this.y = this.top
    this.pendStart = this.top
    this.pendRows = 0
  }

  // Columns the conversation is laid out in: one short of the edge, so a
  // character the terminal draws wider than expected never wraps a row.
  get width () {
    return Math.max(10, this.cols - 1)
  }

  get height () {
    return Math.max(1, this.bottom - this.top + 1)
  }

  _write (s) {
    this.buf += s
  }

  // Sends what is drawn in one write, inside synchronized output so the
  // terminals that know it show it at once.
  flush () {
    if (!this.started || !this.buf) {
      this.buf = ''
      return
    }
    const r = Math.min(this.rows, Math.max(1, this.rows - this.footer.length + 1 + this.cursor.row))
    const c = Math.min(this.cols, 1 + this.cursor.col)
    const show = this.cursor.hidden ? '' : `${ESC}?25h`
    this.out.write(`${ESC}?2026h${ESC}?25l${this.buf}${at(r, c)}${show}${ESC}?2026l`)
    this.buf = ''
  }

  start () {
    this.started = true
    // The shell's lines move up into the scrollback instead of being wiped.
    this._write('\n'.repeat(Math.max(0, this.rows - 1)))
    // Bracketed paste: a paste or a dropped file comes marked as one.
    this._write(`${ESC}?2004h`)
    this.repaint()
  }

  // The terminal back as it was: no scroll region, and the input with its
  // hints wiped, so the shell goes on under the conversation and no stale
  // "Press Ctrl+C again" stays behind.
  stop () {
    if (!this.started) return
    const first = Math.max(1, this.rows - this.footer.length + 1)
    this.out.write(`${ESC}?2026l${ESC}?2004l${ESC}r${ESC}0m${at(first)}${ESC}J${ESC}?25h`)
    this.started = false
  }

  resize (rows, cols) {
    this.rows = Math.max(3, rows || 24)
    this.cols = Math.max(10, cols || 80)
    this.repaint()
  }

  // A row drawn from its start, on `under` (a color name) or the paper.
  _row (row, segs, under = null) {
    this._write(`${at(row)}${this._blank(under)}${this.theme.ansi(segs, under)}`)
  }

  // The codes that wipe the row the cursor is on, in the theme's paper.
  _blank (under = null) {
    return `${this.theme.fill(under)}${ESC}2K`
  }

  _drawHeader () {
    for (let i = 0; i < this.header.length; i++) this._row(i + 1, this.header[i], 'bar')
  }

  // The rows a line takes, each marked bird when the line is.
  _wrap (line) {
    const rows = wrap(line, this.width)
    if (line.bird) for (const r of rows) r.bird = true
    return rows
  }

  // Notes that terminal row `r` of the conversation now shows `segs`.
  _mark (r, segs) {
    this.birdRows = this.birdRows.filter((x) => x !== r)
    if (segs?.bird) this.birdRows.push(r)
  }

  // Whether the big bird shows changed: if so, the header that goes with
  // it (from onbird) replaces this one. Returns whether it did.
  _birdChanged () {
    if (this.bigBird === null && this.lines.length === 0 && this.pending.length === 0) return false
    const shown = this.birdRows.length > 0
    if (shown === this.bigBird) return false
    this.bigBird = shown
    const rows = this.onbird?.(shown)
    if (!Array.isArray(rows) || rows.length !== this.header.length) return false
    this.header = rows
    return true
  }

  // After the conversation moved: the header with the small bird or
  // without it, in the same write.
  _settle () {
    if (this._birdChanged()) this._drawHeader()
    this.flush()
  }

  // Sets the header rows; draws them, or everything when its height changed.
  setHeader (rows) {
    const changed = rows.length !== this.header.length
    this.header = rows
    if (!this.started) return
    if (changed) return this.repaint()
    this._drawHeader()
    this.flush()
  }

  setFooter (rows, cursor) {
    const changed = rows.length !== this.footer.length
    this.footer = rows
    this.cursor = cursor || { row: 0, col: 0 }
    if (!this.started) return
    if (changed) return this.repaint()
    this._drawFooter()
    this.flush()
  }

  _drawFooter () {
    const first = this.rows - this.footer.length + 1
    for (let i = 0; i < this.footer.length; i++) this._row(first + i, this.footer[i])
  }

  // Writes one conversation row at the end, scrolling when the region is
  // full. Returns whether it scrolled.
  _append (segs) {
    if (this.y > this.bottom) {
      this._write(`${at(this.bottom)}${this.theme.fill()}\n${this._blank()}${this.theme.ansi(segs)}`)
      // Everything in the region moved up a row; the top one left.
      this.birdRows = this.birdRows.map((r) => r - 1).filter((r) => r >= this.top)
      this._mark(this.bottom, segs)
      return true
    }
    this._row(this.y, segs)
    this._mark(this.y, segs)
    this.y++
    return false
  }

  _clearPending () {
    if (this.pendRows === 0) return
    for (let r = this.pendStart; r < this.pendStart + this.pendRows; r++) {
      if (r >= this.top && r <= this.bottom) {
        this._write(`${at(r)}${this._blank()}`)
        this._mark(r, null)
      }
    }
    this.y = this.pendStart
    this.pendRows = 0
  }

  _drawPending () {
    let rows = this.pending.flatMap((l) => this._wrap(l))
    // An unfinished part taller than the region shows its end.
    if (rows.length > this.height) rows = rows.slice(rows.length - this.height)
    if (rows.length === 0) return
    let start = Math.min(this.y, this.bottom)
    let first = true
    for (const r of rows) {
      const scrolled = this._append(r)
      if (scrolled && !first) start--
      first = false
    }
    this.pendStart = start
    this.pendRows = rows.length
  }

  // Adds finished lines to the conversation.
  add (lines) {
    if (!lines.length) return
    this.lines.push(...lines)
    if (this.lines.length > KEEP) this.lines.splice(0, this.lines.length - KEEP)
    if (!this.started) return
    if (this.offset > 0) {
      this.behind = true
      return
    }
    this._clearPending()
    for (const line of lines) for (const r of this._wrap(line)) this._append(r)
    this._drawPending()
    this._settle()
  }

  // Sets the lines still being written, drawn after the finished ones.
  setPending (lines) {
    this.pending = lines
    if (!this.started || this.offset > 0) return
    this._clearPending()
    this._drawPending()
    this._settle()
  }

  // Finishes the lines being written: they become ordinary lines.
  commit (lines = this.pending) {
    this.pending = []
    if (!this.started || this.offset > 0) {
      this.lines.push(...lines)
      if (this.offset > 0) this.behind = true
      return
    }
    this._clearPending()
    this.add(lines)
  }

  // Puts `lines` in the place of `old`, lines added before, and draws them
  // again. False when they are not kept whole any more.
  swap (old, lines) {
    const at = old.length ? this.lines.indexOf(old[0]) : -1
    if (at === -1 || this.lines[at + old.length - 1] !== old.at(-1)) return false
    this.lines.splice(at, old.length, ...lines)
    this.repaint()
    return true
  }

  // Empties the conversation on screen.
  clear () {
    this.lines = []
    this.pending = []
    this.offset = 0
    this.behind = false
    this.repaint()
  }

  // The rows at the end of the conversation, `skip` rows up from it, as many
  // as fit: { rows, pendingRows }.
  _tail (skip, count) {
    const need = skip + count
    const pend = this.pending.flatMap((l) => this._wrap(l))
    const rows = pend.slice()
    for (let i = this.lines.length - 1; i >= 0 && rows.length < need; i--) rows.unshift(...this._wrap(this.lines[i]))
    const end = rows.length - skip
    const start = Math.max(0, end - count)
    return { rows: rows.slice(start, Math.max(start, end)), pendingRows: skip === 0 ? Math.min(pend.length, end - start) : 0, total: rows.length }
  }

  // Draws everything again: after a resize, or when the header or footer
  // changed height.
  repaint () {
    if (!this.started) return
    this._layout()
    this._write(`${ESC}0m${ESC}${this.top};${this.bottom}r`)
    const { rows, pendingRows, total } = this._tail(this.offset, this.height)
    // Scrolled back past the start: stop at the first row.
    if (this.offset > 0 && total < this.offset + this.height) this.offset = Math.max(0, total - this.height)
    // Where the bird will be, so the header is drawn once, as it goes.
    this.birdRows = []
    rows.forEach((row, i) => this._mark(this.top + i, row))
    this._birdChanged()
    this._drawHeader()
    let r = this.top
    for (const row of rows) this._row(r++, row)
    this.y = r
    this.pendStart = r - pendingRows
    this.pendRows = pendingRows
    for (; r <= this.bottom; r++) this._write(`${at(r)}${this._blank()}`)
    this._drawFooter()
    this.flush()
  }

  // PageUp and PageDown: back through the conversation and forward again.
  scroll (pages) {
    const step = Math.max(1, this.height - 2) * pages
    const next = Math.max(0, this.offset + step)
    if (next === this.offset) return
    this.offset = next
    if (this.offset === 0) this.behind = false
    this.repaint()
  }

  get scrolledBack () {
    return this.offset > 0
  }
}

// A row of one segment, for small things.
export function textRow (t, s = null) {
  return [seg(t, s)]
}
