// A web answer's citations: the source numbers a model puts after what they
// support, as PeerSky's web search asks it to ([1], [1, 2], (Source: [4])),
// and the list of sources an app puts after the answer ("Sources:", then
// "1. Title (url)"). Memory leaves them out. Read back in another chat they
// point at sources that chat never had, and a small model copies them into
// its own answer. Plain JavaScript with nothing to import, so an app's pages
// and a phone's app can use it too.

// Code is left as it is: a[1] there is no citation.
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g
// The spaces before one, from the first: a long run of spaces is read once.
// And no two runs of spaces meet in a pattern: a mark that may be missing
// takes the spaces after it with it. Two that met could split one run every
// way: ten [1] with six spaces between each and no ")" took seconds.
const SPACE = String.raw`(?<![ \t])[ \t]*`
// [4], or [1, 2] and [1; 2]. Sources are counted from 1: a[0] is no citation.
const NUMBER = String.raw`[1-9]\d?`
const GROUP = String.raw`\[${NUMBER}(?:[ \t]*[,;][ \t]*${NUMBER}){0,9}\]`
// [1][2], [1], [2] and [1] and [2].
const GROUPS = String.raw`${GROUP}(?:[ \t]*(?:(?:[,;&]|and)[ \t]*)?${GROUP}){0,9}`
// (Source: [4]), (Sources: [1], [2]), (see [3]), ([1]).
const SAID = new RegExp(String.raw`${SPACE}\([ \t]*(?:(?:sources?|see)[ \t]*(?::[ \t]*)?)?${GROUPS}[ \t]*\)`, 'gi')
// Source: [4].
const LABELLED = new RegExp(String.raw`${SPACE}\bsources?[ \t]*:[ \t]*${GROUPS}`, 'gi')
// A line that starts with one, and the space after it. Not a link's text
// ([1](url)) nor a note's mark at the start of its line ([1]: url).
const LINE_START = new RegExp(String.raw`^([ \t]*)${GROUPS}(?![(:])[ \t]*(?=\S)`, 'gm')
// One anywhere else, and the space before it, but for those two.
const MARK = new RegExp(String.raw`${SPACE}${GROUP}(?![(:])`, 'g')
// [Source 4] and (Source 4), as a small model writes them too.
const NAMED = new RegExp(String.raw`${SPACE}[[(][ \t]*sources?[ \t]*(?::[ \t]*)?${NUMBER}(?:[ \t]*[,;&][ \t]*${NUMBER}){0,9}[ \t]*[\])]`, 'gi')
// The heading of a list of sources after an answer.
const LIST_HEAD = /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?(?:sources?|references?)(?:\*\*|__)?[ \t]*(?::[ \t]*)?(?:(?:\*\*|__)[ \t]*)?$/i
// A line of a list: "1. ", "1) ", "[1] " or "- ".
const ITEM = /^[ \t]*(?:(?:[-*+][ \t]+)?(?:\d{1,2}[.)]|\[\d{1,2}\])|[-*+])[ \t]+\S/
// [1] https://example.com/page, a source with no heading.
const BRACKETED = /^[ \t]*\[\d{1,2}\][ \t]+(?=\S)(?=.*(?:https?:\/\/|www\.))/i

/**
 * `text` without web citations: no source numbers in brackets outside code,
 * and no list of sources at its end. '' for anything but a string.
 * @param {string} text
 * @returns {string}
 */
export function withoutCitations (text) {
  if (typeof text !== 'string') return ''
  const body = withoutSourceList(text)
  let out = ''
  let at = 0
  for (const code of body.matchAll(CODE)) {
    out += withoutMarks(body.slice(at, code.index)) + code[0]
    at = code.index + code[0].length
  }
  out += withoutMarks(body.slice(at))
  return out === text ? text : withoutEmptied(out, body)
}

// No pattern takes a line break, so the lines stay where they were.
function withoutMarks (text) {
  return text.replace(SAID, '').replace(NAMED, '').replace(LABELLED, '').replace(LINE_START, '$1').replace(MARK, '')
}

// A line that held citations only ("[1]" under an answer) goes, and so does
// a blank line it leaves twice, or at the start. No space is left at the end.
function withoutEmptied (out, body) {
  const was = body.split('\n')
  const kept = []
  let gone = false
  out.split('\n').forEach((line, i) => {
    if (!line.trim() && was[i]?.trim()) {
      gone = true
      return
    }
    if (gone && !line.trim() && !kept[kept.length - 1]?.trim()) return
    gone = false
    kept.push(line)
  })
  return kept.join('\n').trimEnd()
}

// The lists at the end: the lines of each from the last up, after a
// "Sources" or "References" heading, or lines that each start with [n] and
// hold a link, which need none. A numbered list with no such heading is the
// answer's own. An app's list can follow one the model wrote.
function withoutSourceList (text) {
  const lines = text.split('\n')
  let end = lines.length
  for (;;) {
    let last = end
    while (last > 0 && !lines[last - 1].trim()) last--
    let first = last
    let above = last
    while (above > 0 && (ITEM.test(lines[above - 1]) || !lines[above - 1].trim())) {
      above--
      if (lines[above].trim()) first = above
    }
    if (first === last) break
    if (above > 0 && LIST_HEAD.test(lines[above - 1])) end = above - 1
    else if (lines.slice(first, last).every((line) => !line.trim() || BRACKETED.test(line))) end = first
    else break
  }
  return end === lines.length ? text : lines.slice(0, end).join('\n').trimEnd()
}
