// The quality bench's code checks: small pure functions over an answer.
// A question lists the ones it needs (questions.js), each made by one of
// the functions below: says(), saysNot(), number(), language(), cites(),
// edited(), newTitle(). Every answer also goes through noLoop(). A check is
// { name, test(answer) }, and test gives { ok, why }; `answer` is
// { text, finish, given, note }: the answer's text, why it ended ('stop' or
// 'length'), for a web search the numbers of the sources the model got
// with their text, and for an edit the note as the answer left it.

import { messageText } from '../../lib/web/prompts.js'

const OK = Object.freeze({ ok: true })
const fail = (why) => ({ ok: false, why })

// Digits of other scripts, by their zero. NFKC already makes fullwidth
// digits plain ones.
const ZEROS = [0x0966, 0x09e6, 0x0be6, 0x0660, 0x06f0]
const NATIVE_DIGIT = /[\u0966-\u096f\u09e6-\u09ef\u0be6-\u0bef\u0660-\u0669\u06f0-\u06f9]/g

/**
 * The text as the checks read it: NFKC, digits of every script as 0 to 9,
 * and a number's groups joined, so 3,776 and 3 776 are both 3776.
 * @param {string} text
 */
export function plainText (text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(NATIVE_DIGIT, (d) => {
      const code = d.codePointAt(0)
      return String(code - ZEROS.find((zero) => code >= zero && code <= zero + 9))
    })
    .replace(/(\d)[,\u066c\u00a0\u202f ](?=\d{3}(?!\d))/g, '$1')
}

const show = (alt) => (alt instanceof RegExp ? String(alt) : `"${alt}"`)

// A number matches only whole: "100" is not in "1000".
function matches (text, alt) {
  if (alt instanceof RegExp) return alt.test(text)
  const want = plainText(alt).toLowerCase()
  if (/^\d+$/.test(want)) return new RegExp(`(?<!\\d)${want}(?!\\d)`).test(text)
  return text.toLowerCase().includes(want)
}

/** The answer names one of `alternatives`: words, numbers or patterns. */
export function says (...alternatives) {
  return {
    name: 'says',
    test: ({ text }) => alternatives.some((alt) => matches(plainText(text), alt)) ? OK : fail(`does not say ${alternatives.map(show).join(' or ')}`)
  }
}

/** The answer names none of `alternatives`. */
export function saysNot (...alternatives) {
  return {
    name: 'says not',
    test: ({ text }) => {
      const said = alternatives.find((alt) => matches(plainText(text), alt))
      return said === undefined ? OK : fail(`says ${show(said)}`)
    }
  }
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty']
const FIRST_NUMBER = new RegExp(`(?<![\\p{L}\\d])(\\d+|${NUMBER_WORDS.join('|')})(?![\\p{L}\\d])`, 'iu')

/** The first number in the text, in digits or English words; null for none. */
export function firstNumber (text) {
  const m = FIRST_NUMBER.exec(plainText(text))
  if (!m) return null
  return /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS.indexOf(m[1].toLowerCase())
}

/**
 * The number an answer comes to: the first on its last line that has one.
 * That is the answer of a one-line reply, and the total after a model
 * counts row by row. null for none.
 */
export function answerNumber (text) {
  const lines = String(text ?? '').split('\n').filter((line) => firstNumber(line) !== null)
  return lines.length ? firstNumber(lines.at(-1)) : null
}

/** The number the answer comes to is `n`. */
export function number (n) {
  return {
    name: 'number',
    test: ({ text }) => {
      const got = answerNumber(text)
      return got === n ? OK : fail(got === null ? 'gives no number' : `says ${got}`)
    }
  }
}

// The languages questions are asked in. A language's script must hold at
// least MIN_SHARE of the answer's letters; one that shares its script with
// another here must also use more of its own small words than of the
// other's: a Marathi answer more आहे and आणि than है and और.
const MIN_SHARE = 0.8
const SCRIPTS = {
  Latin: /\p{scx=Latn}/u,
  Devanagari: /\p{scx=Deva}/u,
  Bengali: /\p{scx=Beng}/u,
  Tamil: /\p{scx=Taml}/u,
  Arabic: /\p{scx=Arab}/u,
  Cyrillic: /\p{scx=Cyrl}/u,
  Han: /\p{scx=Hani}/u,
  Japanese: /[\p{scx=Hani}\p{scx=Hira}\p{scx=Kana}]/u
}
const KANA = /[\p{scx=Hira}\p{scx=Kana}]/u
const words = (list) => new Set(list.split(' '))
export const LANGUAGES = Object.freeze({
  en: { name: 'English', script: 'Latin', words: words('the is are was were and of to in it that this with for from has have which') },
  es: { name: 'Spanish', script: 'Latin', words: words('el los las es son y del una con al más también muy hay lo') },
  fr: { name: 'French', script: 'Latin', words: words('le les est sont et des du une avec pour dans sur il elle au aux ce cette qui pas plus') },
  pt: { name: 'Portuguese', script: 'Latin', words: words('o os é são e do da dos das uma com em na nos não mais também muito') },
  de: { name: 'German', script: 'Latin', words: words('der die das ist sind und von zu mit für den dem ein eine auf nicht auch im sich wird') },
  hi: { name: 'Hindi', script: 'Devanagari', words: words('है हैं और में का की के से को यह ये था थे थी नहीं होता होती करता लिए भी') },
  mr: { name: 'Marathi', script: 'Devanagari', words: words('आहे आहेत आणि मध्ये हे असते असतात म्हणजे करतात केले नाही व किंवा पण त्यामुळे ते हा आपण') },
  bn: { name: 'Bengali', script: 'Bengali' },
  ta: { name: 'Tamil', script: 'Tamil' },
  ar: { name: 'Arabic', script: 'Arabic' },
  ru: { name: 'Russian', script: 'Cyrillic' },
  zh: { name: 'Chinese', script: 'Han' },
  ja: { name: 'Japanese', script: 'Japanese' }
})

// What is not prose: code, links, numbers with the Latin letters joined
// to them (units and formulas such as 3776m, 100°C and H2O, which every
// language writes so; source numbers go with them), and short English
// words in brackets after a word, as in "प्रकाश संश्लेषण (Photosynthesis)".
function proseOf (text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[A-Za-z]*\d[A-Za-z\d.,]*(?: ?° ?[A-Za-z])?/g, ' ')
    .replace(/\(\s*[A-Za-z][A-Za-z\s/,'.&-]{0,38}\)/g, ' ')
}

/**
 * Whether the text is in the language `code` (a key of LANGUAGES), in its
 * script: { ok, why }.
 */
export function inLanguage (text, code) {
  const lang = LANGUAGES[code]
  if (!lang) throw new TypeError(`No language ${code}`)
  const prose = proseOf(text)
  const letters = prose.match(/\p{L}/gu) || []
  if (!letters.length) return fail('has no words')
  // Japanese and Chinese share Han: Japanese is the one with kana.
  const kana = letters.filter((ch) => KANA.test(ch)).length / letters.length
  if (code === 'ja' && kana < 0.1) return fail('has no kana: Chinese, not Japanese')
  if (code === 'zh' && kana > 0.05) return fail('has kana: Japanese, not Chinese')
  const share = letters.filter((ch) => SCRIPTS[lang.script].test(ch)).length / letters.length
  if (share < MIN_SHARE) return fail(`${Math.round(share * 100)}% of its letters are in the ${lang.name} script`)
  if (lang.words) {
    const tokens = prose.toLowerCase().split(/[^\p{L}\p{M}]+/u)
    const hits = (l) => tokens.filter((t) => l.words.has(t)).length
    const own = hits(lang)
    const [other, most] = Object.entries(LANGUAGES)
      .filter(([c, l]) => c !== code && l.script === lang.script && l.words)
      .map(([c, l]) => [c, hits(l)])
      .sort((a, b) => b[1] - a[1])[0] || [null, 0]
    // A short answer may have none of them: its script is all there is.
    if (most && most >= own) return fail(`reads as ${LANGUAGES[other].name}`)
  }
  return OK
}

/** The answer is in the language `code`, in its script. */
export function language (code) {
  if (!LANGUAGES[code]) throw new TypeError(`No language ${code}`)
  return { name: 'language', test: ({ text }) => inLanguage(text, code) }
}

// The apps stop an answer that says the same thing over and over as it
// streams (repeat.js in each). This looks at a whole answer the same way,
// more simply: one that ran to its token limit, a line or sentence of at
// least MIN_LETTERS letters said COPIES times, or a stretch said again and
// again at its end.
const MIN_LETTERS = 12
const COPIES = 3
const LIST_MARK = /^\s*(?:#{1,6}\s+|[-*+]\s+|\d{1,3}[.)]\s+|>\s*)/
const letterCount = (text) => (String(text).match(/\p{L}/gu) || []).length
const quote = (text, max = 60) => {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim())
  return `"${chars.length > max ? chars.slice(0, max).join('') + '...' : chars.join('')}"`
}

// The same `unit` repeated at the end of the text: { unit, copies } or null.
// Short ones need many copies, as "no, no, no" can be meant.
function endRun (text, { tail = 4000, longest = 400 } = {}) {
  const t = String(text).slice(-tail).trimEnd()
  for (let p = 1; p <= Math.min(longest, Math.floor(t.length / 3)); p++) {
    const unit = t.slice(-p)
    if (!letterCount(unit)) continue
    let copies = 1
    while (t.length >= (copies + 1) * p && t.slice(-(copies + 1) * p, -copies * p) === unit) copies++
    if (copies * p >= 60 && copies >= (p < 20 ? 12 : 3)) return { unit, copies }
  }
  return null
}

/**
 * Why the text loops, or null when it does not. finish: why it ended, as
 * llama.cpp says; 'length' is a run to the token limit.
 */
export function looped (text, { finish = null } = {}) {
  if (finish === 'length') return 'ran to its token limit'
  const seen = new Map()
  // Table rows say alike things on purpose.
  const lines = String(text ?? '').split('\n').filter((line) => !line.trim().startsWith('|'))
  for (const line of lines) {
    for (const unit of line.split(/(?<=[。！？])\s*|(?<=[.!?।॥])\s+/u)) {
      const key = unit.replace(LIST_MARK, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
      if (letterCount(key) >= MIN_LETTERS) seen.set(key, (seen.get(key) || 0) + 1)
    }
  }
  for (const [key, n] of seen) if (n >= COPIES) return `says ${quote(key)} ${n} times`
  const run = endRun(lines.join('\n'))
  return run ? `ends with ${quote(run.unit)} ${run.copies} times in a row` : null
}

/** The answer neither loops nor runs to its token limit. */
export function noLoop () {
  return {
    name: 'no loop',
    test: ({ text, finish }) => {
      const why = looped(text, { finish })
      return why ? fail(why) : OK
    }
  }
}

// [1], [1, 2], [1][2] and [Source 1], as a model writes them. Code is left
// out, as lib/citations.js leaves it.
const CITATION = /\[\s*(?:sources?\s*:?\s*)?([1-9]\d?(?:\s*[,;&]\s*[1-9]\d?)*)\s*\]|\(\s*sources?\s*:?\s*([1-9]\d?(?:\s*[,;&]\s*[1-9]\d?)*)\s*\)/gi

/** The source numbers the text cites, each once, in order. */
export function citedNumbers (text) {
  const prose = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ')
  const out = []
  for (const m of prose.matchAll(CITATION)) {
    for (const n of (m[1] || m[2]).split(/[,;&]/).map(Number)) if (!out.includes(n)) out.push(n)
  }
  return out
}

/**
 * The numbers of the sources a web search gave the model with text, a page
 * it read or a result's own words: from its messages, as lib/web's
 * withSources writes them.
 * @param {Array<object>} messages webSearch's messages
 * @param {Array<{ n: number, title: string, url: string }>} sources
 */
export function givenSources (messages, sources) {
  const text = messageText([...(messages || [])].reverse().find((m) => m?.role === 'user'))
  return (sources || []).filter((s) => {
    const head = `[${s.n}] ${s.title || s.url}\n${s.url}\n`
    const at = text.indexOf(head)
    return at !== -1 && /\S/.test(text.charAt(at + head.length))
  }).map((s) => s.n)
}

/** The answer cites a source it was given, and none it was not. */
export function cites () {
  return {
    name: 'sources',
    test: ({ text, given = [] }) => {
      const cited = citedNumbers(text)
      if (!cited.length) return fail('cites no source')
      const unknown = cited.filter((n) => !given.includes(n))
      return unknown.length ? fail(`cites [${unknown.join(', ')}], which it did not read`) : OK
    }
  }
}

// A note as lines, the way an edit is compared: no line ends, no spaces
// at the ends of lines, no blank lines around it, and emoji without the
// variation selector, which models add or leave out.
export function noteLines (text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\uFE0F/g, '').split('\n').map((l) => l.trimEnd())
  while (lines.length && !lines[0]) lines.shift()
  while (lines.length && !lines.at(-1)) lines.pop()
  return lines
}

const same = (a, b) => a.length === b.length && a.every((line, i) => line === b[i])

// Where two lines part, a little before it: "...orange. A small dog" and
// "...orange. 🐱 A small dog" for two lines that start alike.
function parting (a, b) {
  if (a === undefined || b === undefined) return [a === undefined ? 'missing' : quote(a), b === undefined ? 'nothing' : quote(b)]
  const x = Array.from(a)
  const y = Array.from(b)
  let k = 0
  while (k < x.length && k < y.length && x[k] === y[k]) k++
  const from = Math.max(0, k - 20)
  const piece = (chars) => (from ? '...' : '') + chars.slice(from, from + 50).join('') + (chars.length > from + 50 ? '...' : '')
  return [`"${piece(x)}"`, `"${piece(y)}"`]
}

/**
 * Whether an edit of `before` gave one of `accepted`, notes as they should
 * read after it, and if not, what changed: { ok, why }. `after`: the note
 * as the answer left it (placeEdit in edits.js).
 */
export function editCheck (before, after, accepted) {
  const got = noteLines(after)
  if (accepted.some((note) => same(got, noteLines(note)))) return OK
  const old = noteLines(before)
  if (same(got, old)) return fail('changed nothing')
  // The note's lines that are still there as they were, wherever they are.
  const left = new Map()
  for (const line of got) left.set(line, (left.get(line) || 0) + 1)
  const text = old.filter((line) => line)
  let kept = 0
  for (const line of text) {
    if (left.get(line) > 0) {
      kept++
      left.set(line, left.get(line) - 1)
    }
  }
  const want = noteLines(accepted[0])
  let i = 0
  while (i < want.length && got[i] === want[i]) i++
  const [line, wanted] = parting(got[i], want[i])
  return fail(`kept ${kept} of ${text.length} lines; line ${i + 1} is ${line}, wanted ${wanted}`)
}

/** Only the asked part of `before` changed: the note is one of `accepted`. */
export function edited (before, ...accepted) {
  if (!accepted.length) throw new TypeError('edited() needs the note as it should read')
  return { name: 'edit', test: ({ text, note = text }) => editCheck(before, note, accepted) }
}

// The date the model was told, as it shows in a note: a year or a date, or
// the words of the line that tells it (withToday). The notes have none.
const TOLD_DATE = /\b(?:19|20)\d\d\b|\btoday is\b|\bdays after it\b/i
const MAX_TITLE_WORDS = 12

/**
 * A title on top of `before`, which is as it was: "# words", a few words
 * about the note (`topic`), not the date.
 */
export function newTitle (before, topic) {
  const rest = noteLines(before)
  return {
    name: 'title',
    test: ({ text, note = text }) => {
      const [line = '', gap, ...others] = noteLines(note)
      const title = /^#\s+(\S.*)$/.exec(line)?.[1]
      if (!title) return fail(`line 1 is ${quote(line)}, not a title`)
      if (gap !== '' || !same(others, rest)) return fail('changed more than the title')
      if (TOLD_DATE.test(title)) return fail(`the title has the date: ${quote(title)}`)
      const words = title.split(/\s+/).length
      if (words > MAX_TITLE_WORDS) return fail(`a title of ${words} words`)
      return topic.test(title) ? OK : fail(`the title ${quote(title)} does not say what the note is about`)
    }
  }
}

/**
 * The judge's reply, read strictly: true for yes, false for no, null for
 * anything else, which counts as no and is listed.
 */
export function judgeReply (text) {
  const word = String(text ?? '').trim().replace(/^[\s*_`"'([]+|[\s*_`"'.!)\]]+$/g, '').toLowerCase()
  return word === 'yes' ? true : word === 'no' ? false : null
}
