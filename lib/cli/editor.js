// The input line: text that may run over several lines, a cursor, and the
// prompts sent before (up and down). It knows nothing of the screen beyond
// laying itself out for a width.

import { graphemes, charWidth, typed } from './text.js'

const MAX_HISTORY = 500

export class Editor {
  constructor ({ history = [] } = {}) {
    this.text = ''
    // In UTF-16 units, always at a grapheme boundary.
    this.cursor = 0
    this.history = history.slice(-MAX_HISTORY)
    // Where up/down is in history: history.length is the line being typed.
    this.at = this.history.length
    this.draft = ''
  }

  // A completed file name is set here too, and a file is named by whoever
  // made it: no escape sequence of theirs is ever in the line.
  set (text, cursor = null) {
    this.text = typed(text)
    this.cursor = Math.max(0, Math.min(this.text.length, cursor ?? this.text.length))
  }

  clear () {
    this.set('')
    this.at = this.history.length
    this.draft = ''
  }

  // Whatever comes in, typed or pasted, without escape sequences and
  // control characters: the line is drawn on the terminal as it stands.
  insert (text) {
    const t = typed(text)
    this.text = this.text.slice(0, this.cursor) + t + this.text.slice(this.cursor)
    this.cursor += t.length
    this.at = this.history.length
  }

  // Grapheme boundaries in the text, start and end included.
  _bounds () {
    const out = [0]
    let i = 0
    for (const g of graphemes(this.text)) {
      i += g.length
      out.push(i)
    }
    return out
  }

  _prev (pos = this.cursor) {
    const b = this._bounds()
    let p = 0
    for (const x of b) {
      if (x >= pos) break
      p = x
    }
    return p
  }

  _next (pos = this.cursor) {
    for (const x of this._bounds()) if (x > pos) return x
    return this.text.length
  }

  left () { this.cursor = this._prev() }
  right () { this.cursor = this._next() }

  backspace () {
    if (this.cursor === 0) return false
    const p = this._prev()
    this.text = this.text.slice(0, p) + this.text.slice(this.cursor)
    this.cursor = p
    return true
  }

  del () {
    if (this.cursor >= this.text.length) return false
    const n = this._next()
    this.text = this.text.slice(0, this.cursor) + this.text.slice(n)
    return true
  }

  _lineStart (pos = this.cursor) {
    return this.text.lastIndexOf('\n', pos - 1) + 1
  }

  _lineEnd (pos = this.cursor) {
    const i = this.text.indexOf('\n', pos)
    return i === -1 ? this.text.length : i
  }

  home () { this.cursor = this._lineStart() }
  end () { this.cursor = this._lineEnd() }

  killStart () {
    const s = this._lineStart()
    if (s === this.cursor && s > 0) {
      // At the start of a line: join it to the one before.
      this.backspace()
      return
    }
    this.text = this.text.slice(0, s) + this.text.slice(this.cursor)
    this.cursor = s
  }

  killEnd () {
    const e = this._lineEnd()
    this.text = this.text.slice(0, this.cursor) + this.text.slice(e === this.cursor ? e + 1 : e)
  }

  _wordLeft () {
    let i = this.cursor
    while (i > 0 && /\s/.test(this.text[i - 1])) i--
    while (i > 0 && !/\s/.test(this.text[i - 1])) i--
    return i
  }

  _wordRight () {
    let i = this.cursor
    while (i < this.text.length && /\s/.test(this.text[i])) i++
    while (i < this.text.length && !/\s/.test(this.text[i])) i++
    return i
  }

  wordLeft () { this.cursor = this._wordLeft() }
  wordRight () { this.cursor = this._wordRight() }

  killWord () {
    const i = this._wordLeft()
    this.text = this.text.slice(0, i) + this.text.slice(this.cursor)
    this.cursor = i
  }

  // Up and down move between the lines of the text; on its first or last
  // line they go through the history. Returns false when there is nothing
  // to go to.
  up () {
    const s = this._lineStart()
    if (s > 0) {
      const col = this.cursor - s
      const ps = this._lineStart(s - 1)
      this.cursor = Math.min(ps + col, s - 1)
      return true
    }
    if (this.at === 0) return false
    if (this.at === this.history.length) this.draft = this.text
    this.at--
    this.set(this.history[this.at])
    this.cursor = Math.min(this.text.length, this._lineEnd(0))
    return true
  }

  down () {
    const e = this._lineEnd()
    if (e < this.text.length) {
      const col = this.cursor - this._lineStart()
      const ne = this._lineEnd(e + 1)
      this.cursor = Math.min(e + 1 + col, ne)
      return true
    }
    if (this.at >= this.history.length) return false
    this.at++
    this.set(this.at === this.history.length ? this.draft : this.history[this.at])
    return true
  }

  // What Enter does: a backslash at the end of the line before the cursor
  // turns into a new line; otherwise the text is ready to send.
  enter () {
    if (this.cursor > 0 && this.text[this.cursor - 1] === '\\' && this.cursor === this._lineEnd()) {
      this.text = this.text.slice(0, this.cursor - 1) + '\n' + this.text.slice(this.cursor)
      return 'newline'
    }
    return 'send'
  }

  // Keeps a sent text for up and down.
  remember (text) {
    const t = String(text)
    if (t.trim() && this.history[this.history.length - 1] !== t) this.history.push(t)
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY)
    this.at = this.history.length
    this.draft = ''
  }

  // The rows the text takes at `cols` columns after a prompt of `lead`
  // columns (the rows after the first start under the prompt), and where
  // the cursor is: { rows: [string], row, col }.
  layout (cols, lead = 2) {
    const room = Math.max(4, cols - lead - 1)
    const rows = ['']
    let used = 0
    let row = 0
    let col = 0
    let i = 0
    const at = () => {
      if (i === this.cursor) {
        row = rows.length - 1
        col = used
      }
    }
    for (const g of graphemes(this.text)) {
      at()
      if (g === '\n') {
        rows.push('')
        used = 0
        i += g.length
        continue
      }
      const w = charWidth(g)
      if (used + w > room) {
        rows.push('')
        used = 0
        // The cursor before a character that moved to the next row.
        if (i === this.cursor) {
          row = rows.length - 1
          col = 0
        }
      }
      rows[rows.length - 1] += g
      used += w
      i += g.length
    }
    at()
    if (this.cursor === this.text.length && used >= room) {
      rows.push('')
      row = rows.length - 1
      col = 0
    }
    return { rows, row, col }
  }
}
