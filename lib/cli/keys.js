// Keys from a terminal in raw mode, as events:
//   { name, ctrl, meta, shift, text }
// name is a key ('return', 'up', 'backspace', 'a'...), 'text' for typed
// characters (several at once when they came together), or 'paste' for a
// bracketed paste, which a terminal also sends for a file dropped on it.
// A lone Escape is told from the start of a sequence by a short wait.

/* eslint-disable no-control-regex */

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
// Longest paste kept; the rest is dropped.
const MAX_PASTE = 1024 * 1024

const CSI_KEYS = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'tab',
  P: 'f1',
  Q: 'f2',
  R: 'f3',
  S: 'f4'
}

const TILDE_KEYS = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end'
}

const SS3_KEYS = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', P: 'f1', Q: 'f2', R: 'f3', S: 'f4', M: 'return' }

function key (name, mods = {}) {
  return { name, ctrl: !!mods.ctrl, meta: !!mods.meta, shift: !!mods.shift }
}

// xterm's modifier parameter: 1 + shift(1) + alt(2) + ctrl(4).
function mods (param) {
  const m = Math.max(0, (Number(param) || 1) - 1)
  return { shift: !!(m & 1), meta: !!(m & 2) || !!(m & 8), ctrl: !!(m & 4) }
}

function control (ch) {
  const code = ch.charCodeAt(0)
  if (ch === '\r') return key('return')
  if (ch === '\n') return key('enter', { ctrl: true })
  if (ch === '\t') return key('tab')
  if (ch === '\x7f' || ch === '\b') return key('backspace')
  if (ch === '\x00') return key('space', { ctrl: true })
  if (code >= 1 && code <= 26) return key(String.fromCharCode(code + 96), { ctrl: true })
  if (ch === '\x1c') return key('\\', { ctrl: true })
  if (ch === '\x1d') return key(']', { ctrl: true })
  if (ch === '\x1f') return key('-', { ctrl: true })
  return null
}

function csi (params, final) {
  // Shift+Enter as kitty and iTerm2 (CSI u) or xterm (modifyOtherKeys) send it.
  if (final === 'u') {
    const [code, mod] = params.split(';')
    const m = mods(mod)
    const n = Number(code)
    if (n === 13) return key('return', m)
    if (n === 27) return key('escape', m)
    if (n === 9) return key('tab', m)
    if (n === 127) return key('backspace', m)
    if (n >= 32 && n < 0x110000) {
      if (m.ctrl || m.meta) return key(String.fromCodePoint(n).toLowerCase(), m)
      return { ...key('text'), text: String.fromCodePoint(n) }
    }
    return null
  }
  if (final === '~') {
    const parts = params.split(';')
    if (parts[0] === '27' && parts.length >= 3) {
      const n = Number(parts[2])
      if (n === 13) return key('return', mods(parts[1]))
      if (n === 9) return key('tab', mods(parts[1]))
      return null
    }
    const name = TILDE_KEYS[parts[0]]
    return name ? key(name, mods(parts[1])) : null
  }
  const name = CSI_KEYS[final]
  if (!name) return null
  const parts = params.split(';')
  const k = key(name, mods(parts[1]))
  if (final === 'Z') k.shift = true
  return k
}

export class KeyParser {
  // onkey(event); wait: ms to wait after an Escape for the rest of a sequence.
  constructor (onkey, { wait = 40 } = {}) {
    this.onkey = onkey
    this.wait = wait
    this.buf = ''
    this.paste = null
    this.timer = null
  }

  push (data) {
    clearTimeout(this.timer)
    this.timer = null
    this.buf += typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
    this._drain('more')
    if (this.buf) {
      this.timer = setTimeout(() => {
        this.timer = null
        this._drain('timeout')
      }, this.wait)
      this.timer.unref?.()
    }
  }

  // Ends whatever is half read, as when input closes.
  flush () {
    clearTimeout(this.timer)
    this.timer = null
    this._drain('close')
  }

  _emit (event) {
    try {
      this.onkey(event)
    } catch (err) {
      queueMicrotask(() => { throw err })
    }
  }

  // why: 'more' (data came in), 'timeout' (nothing more came for a moment),
  // or 'close'. A paste ends only at its end marker or a close: a long one
  // can come in pieces with pauses between them.
  _drain (why) {
    const final = why !== 'more'
    const closing = why === 'close'
    let text = ''
    const flushText = () => {
      if (text) this._emit({ ...key('text'), text })
      text = ''
    }
    while (this.buf) {
      if (this.paste !== null) {
        const end = this.buf.indexOf(PASTE_END)
        if (end === -1) {
          // Keep what might be the start of the end marker.
          const keep = closing ? 0 : Math.min(this.buf.length, PASTE_END.length - 1)
          if (this.paste.length < MAX_PASTE) this.paste += this.buf.slice(0, this.buf.length - keep)
          this.buf = this.buf.slice(this.buf.length - keep)
          if (!closing) return
          this._emit({ ...key('paste'), text: this.paste.slice(0, MAX_PASTE) })
          this.paste = null
          this.buf = ''
          return
        }
        if (this.paste.length < MAX_PASTE) this.paste += this.buf.slice(0, end)
        this.buf = this.buf.slice(end + PASTE_END.length)
        this._emit({ ...key('paste'), text: this.paste.slice(0, MAX_PASTE) })
        this.paste = null
        continue
      }
      const ch = this.buf[0]
      if (ch === '\x1b') {
        flushText()
        if (this.buf.startsWith(PASTE_START)) {
          this.buf = this.buf.slice(PASTE_START.length)
          this.paste = ''
          continue
        }
        if (this.buf.length === 1) {
          if (!final) return
          this.buf = ''
          this._emit(key('escape'))
          return
        }
        const next = this.buf[1]
        if (next === '[') {
          // F1 to F5 as the Linux console sends them, and Windows' console
          // when Node turns its keys into sequences itself: ESC [ [ A to E.
          if (this.buf[2] === '[') {
            if (this.buf.length < 4 && !final) return
            const f = /^\x1b\[\[([A-E])/.exec(this.buf)
            if (f) {
              this.buf = this.buf.slice(4)
              this._emit(key(`f${f[1].charCodeAt(0) - 64}`))
              continue
            }
          }
          const m = /^\x1b\[([0-9;:<=>?]*)([ -/]*)([@-~])/.exec(this.buf)
          if (!m) {
            // Unfinished, or not a sequence at all.
            if (!final && /^\x1b\[[0-9;:<=>?]*[ -/]*$/.test(this.buf)) return
            this.buf = this.buf.slice(2)
            this._emit(key('[', { meta: true }))
            continue
          }
          this.buf = this.buf.slice(m[0].length)
          // Mouse reports and focus changes are not keys.
          if (m[1].startsWith('<') || m[3] === 'M' || m[3] === 'I' || m[3] === 'O') continue
          const k = csi(m[1].replace(/:/g, ';'), m[3])
          if (k) this._emit(k)
          continue
        }
        if (next === 'O') {
          if (this.buf.length < 3) {
            if (!final) return
            this.buf = this.buf.slice(2)
            this._emit(key('o', { meta: true, shift: true }))
            continue
          }
          const name = SS3_KEYS[this.buf[2]]
          this.buf = this.buf.slice(3)
          if (name) this._emit(key(name))
          continue
        }
        if (next === '\x1b') {
          // Escape, then whatever follows on its own.
          this.buf = this.buf.slice(1)
          this._emit(key('escape'))
          continue
        }
        // Alt (Option) with a key.
        this.buf = this.buf.slice(1)
        const c = this.buf[0]
        const ctl = control(c)
        this.buf = this.buf.slice(c.length)
        if (ctl) this._emit({ ...ctl, meta: true })
        else this._emit(key(c.toLowerCase(), { meta: true, shift: c !== c.toLowerCase() }))
        continue
      }
      const ctl = control(ch)
      if (ctl) {
        flushText()
        this.buf = this.buf.slice(1)
        this._emit(ctl)
        continue
      }
      // Characters, with a surrogate pair kept whole.
      const cp = this.buf.codePointAt(0)
      const c = String.fromCodePoint(cp)
      this.buf = this.buf.slice(c.length)
      if (cp >= 0x80 && cp < 0xa0) continue
      text += c
    }
    flushText()
  }
}
