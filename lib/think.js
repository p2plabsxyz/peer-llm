// A model's thinking, kept apart from its answer.
//
// A model that reasons writes its thinking first, between tags such as
// <think> and </think>. llama.cpp reads them and sends the thinking in a
// field of its own (reasoning_content), but only the one block an answer
// starts with, and only where it knows the tags. The rest comes as answer
// text:
//
//   - A chat template may open the block in the prompt (DeepSeek R1 and its
//     distills end the prompt with "<think>\n"). The model then writes no
//     opening tag, only "</think>" where its thinking ends. When it closes
//     the block at once and goes on thinking, llama.cpp has read its one
//     block already: what follows is answer text to it, the thinking and its
//     closing tag included, with no opening tag before them.
//   - A server that does not know a template's tags sends all of it as
//     answer text, with or without the opening tag.
//
// splitThinking reads a whole answer. ThinkingStream does the same for one
// that streams, where text already given out cannot be taken back: when the
// prompt opened a thinking block, it holds the answer's first text until a
// closing tag says it was thinking, or the model ends the answer and it was
// not. Cut off at the length limit before either, it was still thinking.
//
// A tag inside code (a fenced block or a code span) is text: an answer may
// show the tags themselves. So is a closing tag in the middle of a line,
// and one that follows an opening tag the answer only named ("it thinks
// between <think> and </think>"): a model ends its thinking with the tag at
// the start or the end of a line.
//
// Plain JavaScript with no dependencies: it runs in Node, Bare and React
// Native.

// The tags models think between, as llama.cpp knows them.
export const THINK_TAGS = Object.freeze([
  Object.freeze(['<think>', '</think>']),
  Object.freeze(['<mm:think>', '</mm:think>']),
  Object.freeze(['[THINK]', '[/THINK]']),
  Object.freeze(['<|START_THINKING|>', '<|END_THINKING|>'])
])

const OPEN = THINK_TAGS.map(([open]) => open.toLowerCase())
const CLOSE = THINK_TAGS.map(([, close]) => close.toLowerCase())
const TAGS = [...OPEN.map((tag) => ({ tag, open: true })), ...CLOSE.map((tag) => ({ tag, open: false }))]
const LONGEST = Math.max(...TAGS.map((t) => t.tag.length))
// The characters a tag starts with.
const STARTS = new Set(TAGS.map((t) => t.tag[0]))

/**
 * Whether a prompt, as a chat template wrote it, leaves a thinking block
 * open for the model to fill ("...<｜Assistant｜><think>\n"): the last
 * thinking tag in its end is an opening one.
 * @param {string} prompt
 * @returns {boolean}
 */
export function opensThinking (prompt) {
  if (typeof prompt !== 'string') return false
  const end = prompt.slice(-2000).toLowerCase()
  const last = (tags) => Math.max(...tags.map((tag) => end.lastIndexOf(tag)))
  const opened = last(OPEN)
  return opened !== -1 && opened > last(CLOSE)
}

// Reads text for thinking tags, a piece at a time. It gives the text between
// them and each tag it finds outside code, and keeps back an end that may be
// the start of a tag, or of a code mark, until the rest of it comes.
class Scanner {
  constructor () {
    this.rest = ''
    // Inside a fenced code block: the mark that opened it ("```").
    this.fence = ''
    // Inside a code span: how many backticks opened it. A span ends with
    // its line here: thinking with one stray backtick still closes.
    this.span = 0
    // The spaces this line starts with, while it has nothing else yet.
    this.indent = 0
    // Nothing but blanks on this line so far.
    this.blank = true
  }

  // [['text', string] | ['open', tag] | ['close', tag, edge]...] for the
  // next piece. edge: the closing tag starts its line or ends it. last:
  // nothing follows, so nothing is kept back.
  read (piece, last = false) {
    const text = this.rest + String(piece ?? '')
    const out = []
    let run = ''
    const flush = () => {
      if (run) out.push(['text', run])
      run = ''
    }
    let i = 0
    for (; i < text.length; i++) {
      const ch = text[i]
      if (ch === '\n') {
        this.span = 0
        this.indent = 0
        this.blank = true
        run += ch
        continue
      }
      if (this.indent !== null && ch === ' ' && this.indent < 3) {
        this.indent++
        run += ch
        continue
      }
      if (this.indent !== null && (ch === '`' || ch === '~')) {
        // A fence: three or more of one mark at the start of a line.
        let n = 1
        while (text[i + n] === ch) n++
        if (i + n === text.length && !last) break
        if (n >= 3) {
          if (!this.fence) this.fence = ch.repeat(n)
          else if (this.fence[0] === ch && n >= this.fence.length) this.fence = ''
          this.indent = null
          run += text.slice(i, i + n)
          i += n - 1
          continue
        }
      }
      this.indent = null
      const blank = this.blank
      if (ch !== ' ' && ch !== '\t') this.blank = false
      if (this.fence) {
        run += ch
        continue
      }
      if (ch === '`') {
        let n = 1
        while (text[i + n] === '`') n++
        if (i + n === text.length && !last) break
        if (!this.span) this.span = n
        else if (this.span === n) this.span = 0
        run += text.slice(i, i + n)
        i += n - 1
        continue
      }
      if (this.span || !STARTS.has(ch)) {
        run += ch
        continue
      }
      const here = text.slice(i, i + LONGEST)
      const lower = here.toLowerCase()
      const found = TAGS.find((t) => lower.startsWith(t.tag))
      if (found) {
        const literal = here.slice(0, found.tag.length)
        if (found.open) {
          flush()
          out.push(['open', literal])
        } else {
          // Whether it ends its line: the blanks after it, then a line end.
          let j = i + literal.length
          while (text[j] === ' ' || text[j] === '\t' || text[j] === '\r') j++
          if (j === text.length && !last) {
            this.blank = blank
            break
          }
          flush()
          out.push(['close', literal, blank || j === text.length || text[j] === '\n'])
        }
        i += literal.length - 1
        continue
      }
      // The start of a tag whose rest has not come yet.
      if (!last && here.length < LONGEST && TAGS.some((t) => t.tag.startsWith(lower))) {
        this.blank = blank
        break
      }
      run += ch
    }
    this.rest = text.slice(i)
    flush()
    return out
  }
}

/**
 * A whole answer as { thinking, answer }.
 *
 * Thinking is what stands between an opening tag at the answer's start and
 * its closing tag (all of it while the block is still open), and what
 * stands before a closing tag that nothing opened, as long as an answer
 * follows it: with nothing after it, that text stays the answer. Such a
 * tag starts its line or ends it. A tag inside code is text, and so are
 * tags the answer only names. An answer with no thinking comes back as it
 * is.
 * @param {string} text
 * @returns {{ thinking: string, answer: string }}
 */
export function splitThinking (text) {
  const value = String(text ?? '')
  // The common case costs nothing.
  const lower = value.toLowerCase()
  if (!TAGS.some((t) => lower.includes(t.tag))) return { thinking: '', answer: value }
  const thinking = []
  let answer = ''
  // Inside a block an opening tag began, and what it holds so far.
  let inside = false
  let block = ''
  // What stood before the last closing tag nothing opened.
  let before = null
  let found = false
  // Opening tags the answer only named, not yet closed.
  let named = 0
  for (const [kind, piece, edge] of new Scanner().read(value, true)) {
    if (kind === 'text') {
      if (inside) {
        block += piece
        continue
      }
      if (before !== null && /\S/.test(piece)) {
        thinking.push(before)
        before = null
      }
      answer += piece
    } else if (kind === 'open') {
      // Only at the answer's start: later it is a word of the answer.
      if (!inside && before === null && !/\S/.test(answer)) {
        inside = true
        found = true
        answer = ''
      } else if (inside) block += piece
      else {
        named++
        answer += piece
      }
    } else if (inside) {
      inside = false
      thinking.push(block)
      block = ''
    } else if (named > 0 || !edge) {
      // The other half of a tag the answer named, or one in mid-line.
      if (named > 0) named--
      answer += piece
    } else if (/\S/.test(answer)) {
      found = true
      if (before !== null) thinking.push(before)
      before = answer
      answer = ''
    } else {
      // Nothing before it: a closing tag left over.
      found = true
      answer = ''
    }
  }
  if (!found) return { thinking: '', answer: value }
  if (inside) thinking.push(block)
  // Nothing came after the closing tag: what stood before it is the answer.
  if (before !== null) {
    if (/\S/.test(answer)) thinking.push(before)
    else answer = before
  }
  return { thinking: thinking.map((part) => part.trim()).filter(Boolean).join('\n'), answer: answer.replace(/^\s+/, '') }
}

/**
 * An answer's text without its thinking: splitThinking(text).answer.
 * @param {string} text
 * @returns {string}
 */
export function withoutThinking (text) {
  return splitThinking(text).answer
}

/**
 * The thinking kept apart from an answer that streams. push() takes each
 * delta as llama.cpp sends it ({ content, reasoning_content, ... }) and
 * gives it back with thinking that came as answer text moved to
 * reasoning_content, or null when it has nothing to pass on yet. end()
 * gives what was held, once the answer is over.
 *
 * open: the prompt opened a thinking block (opensThinking), so the model
 * thinks first. Answer text that comes before any thinking is then held: a
 * closing tag after it says it was thinking, and it goes out as
 * reasoning_content; an answer the model ended without one was the answer,
 * and goes out whole; one cut off at the length limit before any closing
 * tag was still thinking. Without open nothing is held. Text that went out as the
 * answer cannot be taken back, so a closing tag that comes after it stays
 * in the text, for an app that keeps the whole answer to split
 * (splitThinking).
 */
export class ThinkingStream {
  constructor ({ open = false } = {}) {
    this.scanner = new Scanner()
    // Inside a block an opening tag in the answer text began.
    this.inside = false
    // Holding the answer's first text, which may be thinking.
    this.holding = open === true
    this.held = ''
    // Text that stood before a closing tag nothing opened, until what
    // follows says what it was: thinking when an answer follows.
    this.before = null
    // Words of the answer have gone out, and the blank text before them.
    this.answered = false
    this.lead = ''
    // The answer starts after thinking: the blank lines between are not its.
    this.trim = false
    // Opening tags the answer only named, not yet closed.
    this.named = 0
    this.role = null
  }

  /**
   * @param {object | null} delta
   * @returns {object | null}
   */
  push (delta) {
    if (!delta || typeof delta !== 'object') return null
    const out = { content: '', reasoning: '' }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      out.reasoning += delta.reasoning_content
      // The model thinks where llama.cpp reads it: nothing to hold.
      if (/\S/.test(delta.reasoning_content)) this._release(out)
    }
    if (typeof delta.content === 'string' && delta.content) this._take(this.scanner.read(delta.content), out)
    return this._delta(delta, out)
  }

  /**
   * What was held, once the answer is over. finish: its finish_reason.
   * With 'length' (cut off) it was thinking the model never got to end:
   * a model whose prompt opens the block thinks first. Otherwise it was
   * the answer.
   * @param {string} [finish]
   * @returns {object | null}
   */
  end (finish = 'stop') {
    const out = { content: '', reasoning: '' }
    this._take(this.scanner.read('', true), out)
    const cut = finish === 'length'
    if (this.before !== null) {
      if (cut) out.reasoning += this.before
      else this._answer(this.before, out)
      this.before = null
    }
    if (cut && this.holding) {
      out.reasoning += this.held.replace(/^\s+/, '')
      this.held = ''
      this.holding = false
    }
    this._release(out)
    return this._delta({}, out)
  }

  _take (events, out) {
    for (const [kind, piece, edge] of events) {
      if (kind === 'text') {
        if (this.inside) out.reasoning += piece
        else if (this.holding) this.held += piece
        else if (this.before === null) this._answer(piece, out)
        else if (/\S/.test(piece)) {
          // An answer follows: what stood before the tag was thinking.
          out.reasoning += this.before
          this.before = null
          this.trim = true
          this._answer(piece, out)
        }
      } else if (kind === 'open') {
        // Only at the answer's start: later it is a word of the answer.
        if (!this.inside && !this.answered && this.before === null && !/\S/.test(this.held)) {
          this.inside = true
          this.held = ''
          this.lead = ''
        } else if (this.inside) out.reasoning += piece
        else {
          this.named++
          if (this.holding) this.held += piece
          else this._answer(piece, out)
        }
      } else if (this.inside) {
        this.inside = false
        this.holding = false
        this.trim = true
      } else if (this.named > 0 || !edge) {
        // The other half of a tag the answer named, or one in mid-line.
        if (this.named > 0) this.named--
        if (this.holding) this.held += piece
        else if (this.before === null) this._answer(piece, out)
        else {
          out.reasoning += this.before
          this.before = null
          this.trim = true
          this._answer(piece, out)
        }
      } else if (this.holding && /\S/.test(this.held)) {
        // What is held was written before a closing tag: thinking, when
        // an answer follows. The blank lines it began with are no one's.
        this.before = this.held.replace(/^\s+/, '')
        this.held = ''
        this.holding = false
      } else if (this.before !== null) {
        // A closing tag again, with nothing new before it.
      } else if (!this.answered) {
        // A closing tag left over at the start.
        this.held = ''
        this.lead = ''
        this.holding = false
        this.trim = true
      } else {
        // The answer is out already: the tag stays, for whoever keeps the
        // whole answer to split.
        out.content += piece
      }
    }
  }

  _answer (text, out) {
    if (this.answered) {
      out.content += text
      return
    }
    const at = text.search(/\S/)
    if (at === -1) {
      this.lead += text
      return
    }
    out.content += this.trim ? text.slice(at) : this.lead + text
    this.lead = ''
    this.trim = false
    this.answered = true
  }

  // What was held goes out as the answer.
  _release (out) {
    if (!this.holding) return
    this.holding = false
    const held = this.held
    this.held = ''
    if (held) this._answer(held, out)
  }

  _delta (delta, out) {
    const next = {}
    for (const [key, value] of Object.entries(delta)) {
      if (key !== 'content' && key !== 'reasoning_content') next[key] = value
    }
    if (out.reasoning) next.reasoning_content = out.reasoning
    if (out.content) next.content = out.content
    // The role alone says nothing: it goes with the first words.
    if (Object.keys(next).every((key) => key === 'role')) {
      if (typeof next.role === 'string') this.role = next.role
      return null
    }
    if (this.role && !next.role) next.role = this.role
    this.role = null
    return next
  }
}

// The most text one delta carries when held text goes out at once: a device
// that asked takes at most 64 KiB of text in a delta (lib/router.js).
export const MAX_DELTA_TEXT = 16 * 1024

/**
 * A delta as deltas of at most `max` characters of text each: the thinking
 * first, then the answer, with the delta's other fields on the first. Text
 * held by ThinkingStream goes out whole, and a long one would be cut on its
 * way to another device.
 * @param {object | null} delta
 * @param {number} [max]
 * @returns {object[]}
 */
export function deltaPieces (delta, max = MAX_DELTA_TEXT) {
  if (!delta || typeof delta !== 'object') return []
  const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
  const content = typeof delta.content === 'string' ? delta.content : ''
  if (reasoning.length <= max && content.length <= max) return [delta]
  const { reasoning_content: _thinking, content: _answer, ...rest } = delta
  const out = []
  // Cut between characters, never inside one that takes two code units.
  const cut = (text, field) => {
    for (let at = 0; at < text.length;) {
      let end = Math.min(text.length, at + max)
      const last = text.charCodeAt(end - 1)
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
      out.push({ [field]: text.slice(at, end) })
      at = end
    }
  }
  cut(reasoning, 'reasoning_content')
  cut(content, 'content')
  if (out.length) out[0] = { ...rest, ...out[0] }
  else out.push(rest)
  return out
}
