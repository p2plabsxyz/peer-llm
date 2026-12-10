// Text an agent handles: what a person types into an agent's fields, and
// what a tool reads from a page, a note or a file. Both are cleaned the same
// way, so what a person sees is what the model gets: no control characters,
// no characters that hide text or turn it around.
//
// Characters are told apart by their code points, never by a pattern with
// the characters themselves in it, so this file has no invisible character.

/**
 * An error with a code. A tool throws one to tell the model what went wrong:
 * its message goes to the model as the call's result. Any other error a
 * tool throws reaches the model only as "The tool failed."
 */
export class AgentError extends Error {
  constructor (message, code = 'ERR_TOOL', extra = null) {
    super(message)
    this.name = 'AgentError'
    this.code = code
    if (extra) Object.assign(this, extra)
  }
}

// A character that is dropped: controls, the ones that change the direction
// of text, the ones that take no room, and the tag and variation characters
// that can spell text nobody sees.
function hidden (c) {
  return c < 0x20 || // C0 controls; tab and line feed are kept by the caller
    (c >= 0x7f && c <= 0x9f) || // delete and the C1 controls
    c === 0xad || // soft hyphen
    c === 0x61c || // Arabic letter mark
    c === 0x180e || // Mongolian vowel separator
    c === 0x200b || c === 0x200e || c === 0x200f || // zero width space, direction marks
    (c >= 0x202a && c <= 0x202e) || // direction embeddings and overrides
    (c >= 0x2060 && c <= 0x2069) || // word joiner, invisible operators, direction isolates
    c === 0xfeff || // byte order mark
    (c >= 0xfff9 && c <= 0xfffb) || // interlinear annotation
    (c >= 0xd800 && c <= 0xdfff) || // half of a pair on its own
    (c >= 0xe0000 && c <= 0xe0fff) // tags and variation selectors
}

// Text with its line breaks, without the hidden characters. A line or
// paragraph separator becomes a line break.
function shown (value) {
  let out = ''
  for (const ch of value) {
    const c = ch.codePointAt(0)
    if (c === 0x0a || c === 0x09) out += ch
    else if (c === 0x2028 || c === 0x2029) out += '\n'
    else if (!hidden(c)) out += ch
  }
  return out
}

/** `text` cut to `max` characters, never through the middle of one. */
export function cut (text, max) {
  if (text.length <= max) return text
  let out = text.slice(0, max)
  const last = out.charCodeAt(out.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  return out
}

/**
 * Text of several lines, cleaned: line breaks kept, hidden characters
 * dropped, at most two empty lines in a row. Not a string gives ''. It is
 * not cut: the caller says what happens to text that is too long.
 * @param {unknown} value
 * @param {number} [read] Characters looked at, so a huge value costs little.
 */
export function cleanText (value, read = 1024 * 1024) {
  if (typeof value !== 'string') return ''
  // Line by line, so a megabyte of spaces costs one pass: a pattern for
  // spaces before a line break takes minutes on that.
  const out = []
  let empty = 0
  for (const raw of shown(value.slice(0, read).replace(/\r\n?/g, '\n')).split('\n')) {
    const line = raw.trimEnd()
    empty = line ? 0 : empty + 1
    if (empty <= 2) out.push(line)
  }
  return out.join('\n').trim()
}

/** One line of text, cleaned: any run of white space is one space. */
export function cleanLine (value, read = 64 * 1024) {
  if (typeof value !== 'string') return ''
  return shown(value.slice(0, read)).split(/\s+/).filter(Boolean).join(' ')
}

// The marks around a tool's result. Text inside never holds them: asData
// turns them into plain brackets, so nothing a tool reads can end a result
// early or begin another.
export const MARK_OPEN = String.fromCharCode(0x27e6)
export const MARK_CLOSE = String.fromCharCode(0x27e7)

const FULL_BAR = String.fromCharCode(0xff5c)
// What chat templates write between the turns of a chat. llama.cpp reads a
// prompt for these wherever they stand, a message's own text included, so a
// page could end the tool's turn and begin one of its own. A space inside
// takes their meaning away and leaves them readable.
const TURN_TAGS = /<(\/?)(tool_call|tool_response|tool_result|tools|function_call|think|thinking|start_of_turn|end_of_turn|im_start|im_end|s|bos|eos)(?=[\s>=/])/gi
const TURN_BRACKETS = /\[(\/?)(INST|TOOL_CALLS|AVAILABLE_TOOLS|TOOL_RESULTS|SYSTEM_PROMPT)\]/g

function withoutTurns (text) {
  return text
    .split('<|').join('< |').split('|>').join('| >')
    .split('<' + FULL_BAR).join('< ' + FULL_BAR).split(FULL_BAR + '>').join(FULL_BAR + ' >')
    .replace(/<<(\/?)SYS>>/g, '< <$1SYS> >')
    .replace(TURN_TAGS, '< $1$2')
    .replace(TURN_BRACKETS, '[ $1$2 ]')
}

/**
 * Text from outside (a page, a note, a file, a search) as it goes to the
 * model: cleaned, without the result marks or anything a chat template
 * would read as the end of a turn, and cut to `max` characters with a line
 * that says how much was left out.
 */
export function asData (value, max = Infinity) {
  const text = withoutTurns(cleanText(value).split(MARK_OPEN).join('[').split(MARK_CLOSE).join(']'))
  if (text.length <= max) return text
  const kept = cut(text, Math.max(0, max))
  return `${kept}\n(Cut here: ${text.length - kept.length} more characters were not read.)`
}

/** One line from outside, such as a page's address or a note's name. */
export function asDataLine (value, max = 200) {
  return cut(withoutTurns(cleanLine(value).split(MARK_OPEN).join('[').split(MARK_CLOSE).join(']')), max).trim()
}

// How models write a tool call, by the mark it starts with, in small
// letters. llama.cpp turns such text into a call only on a turn asked with
// tools whose form it could read; on any other turn the call comes as
// answer text, and a person must never get it as an answer. Qwen, Hermes
// and GLM; Qwen's form without its wrapper; Gemma, Granite, Phi and Kimi;
// Mistral; Llama; gpt-oss, whose turns llama.cpp passes on with their
// marks only when it did not read them; DeepSeek; Nemotron; MiniMax; Seed;
// FunctionGemma.
const CALL_MARKS = Object.freeze([
  '<tool_call', '<function=', '<function_call', '<|tool_call', '[tool_calls]', '<|python_tag|>', '<|channel|>', '<|start|>', 'to=functions.',
  '<' + String.fromCharCode(0xff5c) + 'tool' + String.fromCharCode(0x2581), '<toolcall>', '<minimax:tool_call', '<seed:tool_call', '<start_function_call>'
])
const LONGEST_MARK = Math.max(...CALL_MARKS.map((m) => m.length))
const FENCE = /^ {0,3}(`{3,}|~{3,})/
// A call as bare JSON on a line of its own, as Llama models write it:
// counted only for a tool the agent has.
const JSON_CALL = /^\s*\[?\s*\{\s*"(?:name|function)"\s*:\s*"([a-z][a-z0-9_]{0,63})"/i

// Where a mark begins in one line, outside code spans, or -1.
function markIn (line, names) {
  const json = JSON_CALL.exec(line)
  if (json && names.includes(json[1])) return 0
  let at = 0
  for (const [i, part] of line.split('`').entries()) {
    if (i % 2 === 0) {
      // A-Z only: toLowerCase makes a dotted capital I (U+0130) two
      // characters, and every place found after it would be one off.
      const lower = part.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
      for (const mark of CALL_MARKS) {
        const found = lower.indexOf(mark)
        if (found !== -1) return at + found
      }
    }
    at += part.length + 1
  }
  return -1
}

// Reads `text` line by line from `from`, where `fence` was open, for the
// first call written in it. Gives where it is (-1 for none), and where the
// last line starts with the fence open there, to go on from.
function findCall (text, names, from = 0, fence = '') {
  for (let start = from; ;) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) {
      const at = fence ? -1 : markIn(text.slice(start), names)
      return { at: at === -1 ? -1 : start + at, line: start, fence }
    }
    const line = text.slice(start, nl)
    const mark = FENCE.exec(line)
    if (mark) {
      if (!fence) fence = mark[1]
      else if (mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = ''
    } else if (!fence) {
      const at = markIn(line, names)
      if (at !== -1) return { at: start + at, line: start, fence }
    }
    start = nl + 1
  }
}

/**
 * Where a tool call the model wrote as text begins in its answer, or -1.
 * Inside code (a fenced block, a code span) it is text: an answer may show
 * such a call. names: the agent's tools, for calls written as bare JSON.
 * @param {string} text
 * @param {string[]} [names]
 */
export function writtenCallAt (text, names = []) {
  return typeof text === 'string' ? findCall(text, names).at : -1
}

/**
 * An answer as it streams, without a tool call the model wrote as text:
 * push() gives each piece back up to where a call begins, and keeps back an
 * end that may be the start of one until the rest comes. end() gives what
 * was kept back, once the answer is over.
 */
export class WrittenCalls {
  constructor (names = []) {
    this.names = names
    this.text = ''
    this.shown = 0
    this.found = false
    // Where the last line starts, and the fence open there.
    this.line = 0
    this.fence = ''
  }

  push (piece) {
    if (this.found || typeof piece !== 'string' || !piece) return ''
    this.text += piece
    const { at, line, fence } = findCall(this.text, this.names, this.line, this.fence)
    this.line = line
    this.fence = fence
    if (at !== -1) {
      this.found = true
      return this.give(at)
    }
    return this.give(this.text.length - this.unsure())
  }

  end () {
    return this.found ? '' : this.give(this.text.length)
  }

  give (upTo) {
    if (upTo <= this.shown) return ''
    const out = this.text.slice(this.shown, upTo)
    this.shown = upTo
    return out
  }

  // How much of the end may still turn out to begin a call: a line that may
  // be bare JSON, or the start of a mark.
  unsure () {
    if (this.fence) return 0
    const last = this.text.slice(this.line)
    if (/^\s*\[?\s*\{/.test(last) && last.length < 160) return last.length
    const tail = last.slice(-LONGEST_MARK).toLowerCase()
    for (let n = Math.min(tail.length, LONGEST_MARK - 1); n > 0; n--) {
      const end = tail.slice(-n)
      if (CALL_MARKS.some((mark) => mark.startsWith(end))) return n
    }
    return 0
  }
}
