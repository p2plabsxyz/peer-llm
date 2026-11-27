// A small terminal for tests: it takes what the interactive mode writes and
// keeps the screen as a grid of cells, with the colors, the scroll region
// and the cursor, so a test can read the screen the way a person would see
// it. Erased cells and rows scrolled in take the background in effect, as
// in xterm and the terminals that follow it. It also records what a terminal would act on beyond drawing: window
// titles, clipboard writes and other OSC strings, and bells.

import { graphemes, charWidth } from '../../lib/cli/text.js'

const BASIC = ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff']

function color256 (n) {
  if (n < 16) return BASIC[n]
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return '#' + [v, v, v].map((x) => x.toString(16).padStart(2, '0')).join('')
  }
  const i = n - 16
  const lv = [0, 95, 135, 175, 215, 255]
  return '#' + [lv[Math.floor(i / 36)], lv[Math.floor(i / 6) % 6], lv[i % 6]].map((x) => x.toString(16).padStart(2, '0')).join('')
}

function blank (attr = {}) {
  return { ch: ' ', w: 1, ...attr }
}

export class VT {
  constructor (rows = 24, cols = 80) {
    this.rows = rows
    this.cols = cols
    this.grid = []
    for (let r = 0; r < rows; r++) this.grid.push(this._line())
    this.r = 0
    this.c = 0
    this.top = 0
    this.bottom = rows - 1
    this.attr = {}
    this.wrapNext = false
    this.saved = null
    this.osc = []
    this.bells = 0
    this.modes = new Set()
    this.pending = ''
    // Lines that scrolled off the top of the whole screen.
    this.scrollback = []
  }

  // A blank row, in the background in effect when `erase`.
  _line (erase = false) {
    const l = []
    for (let c = 0; c < this.cols; c++) l.push(erase ? this._erased() : blank())
    return l
  }

  _erased () {
    return this.attr.bg ? blank({ bg: this.attr.bg }) : blank()
  }

  resize (rows, cols) {
    const old = this.grid
    this.rows = rows
    this.cols = cols
    this.grid = []
    for (let r = 0; r < rows; r++) {
      const l = this._line()
      const src = old[r]
      if (src) for (let c = 0; c < Math.min(cols, src.length); c++) l[c] = src[c]
      this.grid.push(l)
    }
    this.top = 0
    this.bottom = rows - 1
    this.r = Math.min(this.r, rows - 1)
    this.c = Math.min(this.c, cols - 1)
  }

  _scrollUp (n = 1) {
    for (let i = 0; i < n; i++) {
      const gone = this.grid.splice(this.top, 1)[0]
      if (this.top === 0) this.scrollback.push(gone)
      this.grid.splice(this.bottom, 0, this._line(true))
    }
  }

  _scrollDown (n = 1) {
    for (let i = 0; i < n; i++) {
      this.grid.splice(this.bottom, 1)
      this.grid.splice(this.top, 0, this._line(true))
    }
  }

  _lf () {
    if (this.r === this.bottom) this._scrollUp()
    else if (this.r < this.rows - 1) this.r++
  }

  _put (g) {
    const w = charWidth(g)
    if (w === 0) {
      const prev = this.grid[this.r][Math.max(0, this.c - 1)]
      prev.ch += g
      return
    }
    if (this.wrapNext || this.c + w > this.cols) {
      this.c = 0
      this._lf()
      this.wrapNext = false
    }
    this.grid[this.r][this.c] = { ch: g, w, ...this.attr }
    if (w === 2 && this.c + 1 < this.cols) this.grid[this.r][this.c + 1] = { ch: '', w: 0, ...this.attr }
    this.c += w
    if (this.c >= this.cols) {
      this.c = this.cols - 1
      this.wrapNext = true
    }
  }

  _sgr (params) {
    const p = params.length ? params.split(/[;:]/).map((x) => Number(x) || 0) : [0]
    for (let i = 0; i < p.length; i++) {
      const n = p[i]
      if (n === 0) this.attr = {}
      else if (n === 1) this.attr = { ...this.attr, b: true }
      else if (n === 2) this.attr = { ...this.attr, d: true }
      else if (n === 3) this.attr = { ...this.attr, i: true }
      else if (n === 4) this.attr = { ...this.attr, u: true }
      else if (n === 7) this.attr = { ...this.attr, inv: true }
      else if (n === 9) this.attr = { ...this.attr, x: true }
      else if (n === 22) this.attr = { ...this.attr, b: false, d: false }
      else if (n === 23) this.attr = { ...this.attr, i: false }
      else if (n === 24) this.attr = { ...this.attr, u: false }
      else if (n === 29) this.attr = { ...this.attr, x: false }
      else if (n >= 30 && n <= 37) this.attr = { ...this.attr, fg: BASIC[n - 30] }
      else if (n >= 90 && n <= 97) this.attr = { ...this.attr, fg: BASIC[n - 90 + 8] }
      else if (n === 39) this.attr = { ...this.attr, fg: undefined }
      else if (n >= 40 && n <= 47) this.attr = { ...this.attr, bg: BASIC[n - 40] }
      else if (n >= 100 && n <= 107) this.attr = { ...this.attr, bg: BASIC[n - 100 + 8] }
      else if (n === 49) this.attr = { ...this.attr, bg: undefined }
      else if (n === 38 || n === 48) {
        const key = n === 38 ? 'fg' : 'bg'
        if (p[i + 1] === 5) {
          this.attr = { ...this.attr, [key]: color256(p[i + 2]) }
          i += 2
        } else if (p[i + 1] === 2) {
          this.attr = { ...this.attr, [key]: '#' + [p[i + 2], p[i + 3], p[i + 4]].map((x) => (x || 0).toString(16).padStart(2, '0')).join('') }
          i += 4
        }
      }
    }
  }

  _csi (params, final) {
    const priv = params.startsWith('?')
    const nums = (priv ? params.slice(1) : params).split(';').map((x) => (x === '' ? null : Number(x)))
    const n = (i, d = 1) => (nums[i] === null || nums[i] === undefined || Number.isNaN(nums[i]) ? d : nums[i])
    this.wrapNext = false
    switch (final) {
      case 'H':
      case 'f':
        this.r = Math.min(this.rows - 1, Math.max(0, n(0) - 1))
        this.c = Math.min(this.cols - 1, Math.max(0, n(1) - 1))
        break
      case 'A': this.r = Math.max(0, this.r - n(0)); break
      case 'B': this.r = Math.min(this.rows - 1, this.r + n(0)); break
      case 'C': this.c = Math.min(this.cols - 1, this.c + n(0)); break
      case 'D': this.c = Math.max(0, this.c - n(0)); break
      case 'G': this.c = Math.min(this.cols - 1, Math.max(0, n(0) - 1)); break
      case 'd': this.r = Math.min(this.rows - 1, Math.max(0, n(0) - 1)); break
      case 'J': {
        const mode = n(0, 0)
        if (mode === 2 || mode === 3) for (let r = 0; r < this.rows; r++) this.grid[r] = this._line(true)
        else if (mode === 0) {
          for (let c = this.c; c < this.cols; c++) this.grid[this.r][c] = this._erased()
          for (let r = this.r + 1; r < this.rows; r++) this.grid[r] = this._line(true)
        } else if (mode === 1) {
          for (let r = 0; r < this.r; r++) this.grid[r] = this._line(true)
          for (let c = 0; c <= this.c; c++) this.grid[this.r][c] = this._erased()
        }
        break
      }
      case 'K': {
        const mode = n(0, 0)
        const [from, to] = mode === 0 ? [this.c, this.cols] : mode === 1 ? [0, this.c + 1] : [0, this.cols]
        for (let c = from; c < to; c++) this.grid[this.r][c] = this._erased()
        break
      }
      case 'r':
        if (priv) break
        this.top = Math.max(0, n(0, 1) - 1)
        this.bottom = Math.min(this.rows - 1, n(1, this.rows) - 1)
        if (this.bottom <= this.top) {
          this.top = 0
          this.bottom = this.rows - 1
        }
        this.r = 0
        this.c = 0
        break
      case 'm': if (!priv) this._sgr(params); break
      case 'S': this._scrollUp(n(0)); break
      case 'T': this._scrollDown(n(0)); break
      case 'h': if (priv) for (const x of nums) this.modes.add(x); break
      case 'l': if (priv) for (const x of nums) this.modes.delete(x); break
      case 's': this.saved = { r: this.r, c: this.c }; break
      case 'u': if (this.saved) ({ r: this.r, c: this.c } = this.saved); break
      default: break
    }
  }

  write (data) {
    const s = this.pending + String(data)
    this.pending = ''
    let i = 0
    let text = ''
    const flushText = () => {
      if (!text) return
      for (const g of graphemes(text)) this._put(g)
      text = ''
    }
    while (i < s.length) {
      const ch = s[i]
      const code = ch.charCodeAt(0)
      if (ch === '\x1b') {
        flushText()
        const rest = s.slice(i)
        let m
        if ((m = /^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(rest))) { // eslint-disable-line no-control-regex
          this._csi(m[1], m[3])
          i += m[0].length
          continue
        }
        if ((m = /^\x1b\]([\s\S]*?)(\x07|\x1b\\)/.exec(rest))) { // eslint-disable-line no-control-regex
          this.osc.push(m[1])
          i += m[0].length
          continue
        }
        if (/^\x1b(\[[0-?]*[ -/]*|\][\s\S]*)?$/.test(rest)) { // eslint-disable-line no-control-regex
          this.pending = rest
          return
        }
        const next = rest[1]
        if (next === '7') this.saved = { r: this.r, c: this.c }
        else if (next === '8' && this.saved) ({ r: this.r, c: this.c } = this.saved)
        else if (next === 'D') this._lf()
        else if (next === 'M') {
          if (this.r === this.top) this._scrollDown()
          else this.r = Math.max(0, this.r - 1)
        } else if (next === 'P' || next === '_' || next === '^' || next === 'X') {
          // String sequences other than OSC: recorded the same way.
          const end = rest.search(/\x07|\x1b\\/) // eslint-disable-line no-control-regex
          this.osc.push(rest.slice(0, end === -1 ? rest.length : end))
          i += end === -1 ? rest.length : end + (rest[end] === '\x07' ? 1 : 2)
          continue
        }
        i += 2
        continue
      }
      if (code < 0x20 || code === 0x7f) {
        flushText()
        if (ch === '\r') {
          this.c = 0
          this.wrapNext = false
        } else if (ch === '\n') {
          this._lf()
          this.wrapNext = false
        } else if (ch === '\b') this.c = Math.max(0, this.c - 1)
        else if (ch === '\t') this.c = Math.min(this.cols - 1, (Math.floor(this.c / 8) + 1) * 8)
        else if (ch === '\x07') this.bells++
        i++
        continue
      }
      text += ch
      i++
    }
    flushText()
  }

  // The screen as text, one string per row, spaces at the ends trimmed.
  lines () {
    return this.grid.map((l) => l.map((cell) => cell.ch).join('').replace(/\s+$/, ''))
  }

  text () {
    return this.lines().join('\n')
  }

  // The cell at a row and column (0-based).
  cell (r, c) {
    return this.grid[r][c]
  }

  // The screen as HTML, for a picture of it.
  html ({ title = 'peer-llm', bg = '#0d1117', fg = '#e6edf3', font = 'Menlo, SFMono-Regular, Consolas, monospace' } = {}) {
    const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const rows = this.grid.map((line, r) => {
      let out = ''
      for (let c = 0; c < line.length; c++) {
        const cell = line[c]
        if (cell.w === 0 && cell.ch === '') continue
        let f = cell.fg || fg
        let b = cell.bg || null
        if (cell.inv) [f, b] = [b || bg, f]
        const style = [`color:${f}`]
        if (b) style.push(`background:${b}`)
        if (cell.b) style.push('font-weight:bold')
        if (cell.d) style.push('opacity:0.6')
        if (cell.i) style.push('font-style:italic')
        const deco = [cell.u && 'underline', cell.x && 'line-through'].filter(Boolean).join(' ')
        if (deco) style.push(`text-decoration:${deco}`)
        const isCursor = r === this.r && c === this.c && !this.modes.has(-1)
        const width = cell.w === 2 ? 'width:2ch;' : 'width:1ch;'
        // Block halves fill the cell, as in a terminal.
        if (cell.ch === '▀' || cell.ch === '▄' || cell.ch === '█') {
          const back = b || 'transparent'
          const fill = cell.ch === '█' ? `background:${f}` : cell.ch === '▀' ? `background:linear-gradient(${f} 50%, ${back} 50%)` : `background:linear-gradient(${back} 50%, ${f} 50%)`
          out += `<span class="c${isCursor ? ' cur' : ''}" style="${width}${fill}">&nbsp;</span>`
          continue
        }
        const ch = cell.ch === ' ' ? '&nbsp;' : esc(cell.ch)
        out += `<span class="c${isCursor ? ' cur' : ''}" style="${width}${style.join(';')}">${ch}</span>`
      }
      return `<div class="r">${out}</div>`
    }).join('\n')
    return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>
body{margin:0;background:#1b1f24;padding:24px;font-family:-apple-system,system-ui,sans-serif}
.win{display:inline-block;background:${bg};border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.45);overflow:hidden}
.bar{height:28px;background:#2b3036;display:flex;align-items:center;gap:8px;padding:0 12px}
.bar i{width:12px;height:12px;border-radius:50%;display:inline-block}
.bar span{color:#9aa4ae;font-size:12px;margin-left:8px}
.t{padding:10px 12px;font-family:${font};font-size:14px;line-height:1.25;color:${fg}}
.r{white-space:pre;height:1.25em;display:flex}
.c{display:inline-block;text-align:left;overflow:visible}
.cur{outline:1px solid #e6edf3}
</style>
<div class="win"><div class="bar"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i><span>${esc(title)}</span></div>
<div class="t">
${rows}
</div></div>`
  }
}
