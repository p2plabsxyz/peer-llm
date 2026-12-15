// P2PMD's edits to a note as 1.1.1 sends them, for the edit questions
// (questions.js). The app works out which part of the note an ask is about,
// without a model, and the model writes only that part again (editScope,
// editMessages and planEdit in desktop src/pages/p2p/p2pmd/ai-edit.js and
// ai-generator.js; phone backend/p2pmd/ai-edit.mjs and server.mjs). Each
// question names the path the apps take for its ask:
//
//   title    a note with no heading, asked for a title: the model reads the
//            note and writes the title, which goes on top as "# words".
//   heading  the note's title or a heading the ask names: the model gets
//            that line alone.
//   part     the section the ask names, or the lines of a selection: the
//            model gets that part alone.
//   note     nothing says which part: the whole note. The fallback.
//
// A title given word for word ("Change the title to "ABC"") goes in with no
// model. How the apps pick the path is not copied here, nor all they do to
// an answer before it goes in: they also drop what the model says around
// the part, keep only what was added for an ask to add, and keep the end of
// a part an answer stopped short of. An answer that fails here can still go
// in right there.

export const PATHS = Object.freeze(['title', 'heading', 'part', 'note'])
export const PATH_NAMES = Object.freeze({ title: 'New title', heading: 'Heading', part: 'Part', note: 'Whole note' })

// The system prompts, word for word.
export const EDITOR = "You are a document editor. Apply the user's edit instruction to the draft below. Return ONLY the complete updated document. Do not add explanations, commentary, or any text outside the document."
const TITLER = 'You are a document editor. Write a title for the note below, as the user asks. Return ONLY the title, on one line. Do not add explanations.'
const HEADING = "You are a document editor. Apply the user's edit instruction to the heading below, which is a heading of a note. Return ONLY the new heading line. Do not add explanations."
const PART = "You are a document editor. Apply the user's edit instruction to the part of a note below. Return ONLY the complete updated part. Do not add explanations, commentary, or any text outside it."
// What of a note the model reads for its title.
const TITLE_NOTE_CHARS = 3000

const PROMPTS = {
  title: [TITLER, (q) => `Note:\n${q.note.slice(0, TITLE_NOTE_CHARS)}`],
  heading: [HEADING, (q) => `Heading:\n${q.part}`],
  part: [PART, (q) => `Part of the note:\n${q.part}`],
  note: [EDITOR, (q) => `Document:\n${q.note}`]
}

/** What the model is told for an edit question, by its path. */
export function editMessages (question) {
  const [system, given] = PROMPTS[question.path]
  return [
    { role: 'system', content: system },
    { role: 'user', content: `Edit instruction: ${question.ask}\n\n${given(question)}` }
  ]
}

/**
 * How much the model may write: 4096 tokens for the whole note, and for a
 * part, room for it again and a good deal more.
 */
export function editTokens ({ path, part = '' }) {
  return path === 'note' ? 4096 : Math.max(700, Math.min(4096, Math.round(part.length / 2) + 700))
}

const HEADING_LINE = /^ {0,3}#{1,6}(\s|$)/
const MARKS = /^ {0,3}#{1,6}/
const firstLine = (text) => text.split('\n').find((line) => line.trim()) || ''
const wordsOf = (line) => (line.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(' ')

/**
 * The note after an edit's answer goes in: a title on top, a heading's one
 * line with its marks, or the part without a code fence around it and with
 * its heading back when the model left that out. An empty answer changes
 * nothing.
 */
export function placeEdit ({ path, note, part = '' }, answer) {
  const raw = String(answer ?? '').replace(/\r\n?/g, '\n').trim()
  if (!raw) return note
  if (path === 'title') {
    const words = firstLine(raw).replace(/^[#\s]+/, '').trim()
    return words ? `# ${words}\n\n${note}` : note
  }
  // The whole note without the blank lines at its end, which no model
  // writes back.
  const old = path === 'note' ? note.trimEnd() : part
  const at = note.indexOf(old)
  if (!old || at === -1) throw new TypeError('An edit question needs its part as it is in its note')
  const text = path === 'heading' ? headingLine(old, raw) : rewritten(old, raw)
  return note.slice(0, at) + text + note.slice(at + old.length)
}

// One line, with the heading's own marks when the model left them out.
function headingLine (heading, raw) {
  const line = firstLine(raw)
  return HEADING_LINE.test(line) ? line : `${MARKS.exec(heading)?.[0] || '#'} ${line.replace(/^[#\s]+/, '').trim()}`
}

// The model's words as a part's new text.
function rewritten (part, raw) {
  const fenced = /^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/.exec(raw)
  const text = (fenced && !/^\s*```/.test(part) ? fenced[1] : raw).replace(/^\n+/, '').trimEnd()
  const lines = part.split('\n')
  const first = firstLine(text)
  if (!HEADING_LINE.test(lines[0]) || !text || HEADING_LINE.test(first)) return text
  // The heading itself, written without its marks.
  if (wordsOf(first) === wordsOf(lines[0])) return text.replace(first, `${MARKS.exec(lines[0])[0]} ${first.trim()}`)
  // The heading, and the blank lines under it, as they were.
  let body = 1
  while (body < lines.length && !lines[body].trim()) body++
  return lines.slice(0, body).join('\n') + '\n' + text
}
