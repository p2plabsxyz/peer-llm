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
