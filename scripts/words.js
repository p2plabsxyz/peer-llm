#!/usr/bin/env node
// The SDK's word lists, from lib/words/<language>.json into the modules the
// SDK imports: npm run words writes lib/words/<group>.js, one module for
// each group of lists. Nothing reads the JSON at run time, and no pattern is
// built per call: the patterns are plain strings in those modules, and the
// words lib/complexity.js counts a tree of their letters, ready to follow.
//
// A list is plain words and phrases. Each word is checked here (a string,
// not too long, no control or hidden characters, in small letters) and
// escaped, so no word can change what a pattern means. Words that start
// alike share their start in the pattern ("cafes", "cafe" and "cafés" make
// caf(?:es?|és)), and the pattern tries them in the order the list has
// them, which counts only where one word starts another.
//
//   node scripts/words.js           writes lib/words/<group>.js
//   node scripts/words.js --check   says which of them are out of date

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WORDS_DIR = fileURLToPath(new URL('../lib/words/', import.meta.url))

// The languages lib/intent.js reads asks for pictures and audio in, past
// English: each needs its lists here and a line there (how an ask starts in
// it, and whether the verb comes last). Chinese, Japanese and Korean are
// read on their own, with no spaces between words.
const OTHER = ['es', 'pt', 'fr', 'de', 'it', 'ru', 'tr', 'id', 'vi', 'ar', 'hi']
const CJK = ['zh', 'ja', 'ko']
const EN = ['en']

// Each group of lists and what reads it. A list with languages is needed in
// each of them; one without may be in any language file (but not those in
// `except`). set: words looked up whole. stems: a '*' at a word's end means
// the word may go on. merge: one pattern of the list in every language,
// 'script' split into words written with spaces and those without (Chinese,
// Japanese, Korean, Thai), 'lexicon' as complexity.js reads its kinds. also:
// lists of other groups whose words a merged list takes in too.
export const GROUPS = {
  // lib/web/maps.js: which questions are about a place.
  places: {
    placeKinds: { langs: EN },
    notAPlace: { langs: EN },
    notWhere: { langs: EN },
    placeAdjectives: { langs: EN },
    genericAdjectives: { langs: EN },
    genericPlaces: { langs: EN },
    notLocated: { langs: EN },
    notAReply: { langs: EN },
    months: { langs: EN },
    days: { langs: EN },
    notSomewhereStart: { langs: EN },
    notSomewhere: { langs: EN },
    landmarks: { langs: EN },
    notAName: { langs: EN },
    tripKinds: { langs: EN },
    oneWordSights: { langs: EN },
    sightWords: { langs: EN }
  },
  // lib/web/need.js and prompts.js: whether a question needs the web. Small
  // talk is read in every language, with the greetings of `complexity`.
  web: {
    smallTalk: { merge: 'script', also: [['complexity', 'greetings']] },
    greetings: { langs: EN },
    personal: { langs: EN },
    writingVerbs: { langs: EN },
    writingForms: { langs: EN },
    languages: { langs: EN },
    mathVerbs: { langs: EN },
    mathWords: { langs: EN },
    mathNouns: { langs: EN },
    numbers: { langs: EN },
    codeWords: { langs: EN },
    makeVerbs: { langs: EN },
    madeThings: { langs: EN },
    live: { langs: EN },
    currencies: { langs: EN },
    now: { langs: EN },
    outing: { langs: EN },
    state: { langs: EN },
    travel: { langs: EN },
    booked: { langs: EN }
  },
  // lib/intent.js: asks for a picture or for audio.
  make: {
    textWork: { langs: EN },
    draw: { langs: [...EN, ...OTHER] },
    make: { langs: [...EN, ...OTHER, ...CJK] },
    image: { langs: [...EN, ...OTHER, ...CJK] },
    audio: { langs: [...EN, ...OTHER, ...CJK] },
    sing: { langs: [...EN, ...OTHER] },
    notModifier: { langs: EN, set: true },
    notAfter: { langs: EN },
    drawNot: { langs: EN },
    sketchNot: { langs: EN },
    speech: { langs: EN },
    composeAudio: { langs: EN },
    notAsk: { langs: CJK },
    gapNot: { set: true, merge: 'set' },
    music: { stems: true, merge: 'script' }
  },
  // lib/intent.js: questions about memory, what was said before ('recall')
  // or a device's memory as in RAM ('device'), in the languages asks to
  // make are read in.
  memory: {
    recall: { langs: [...EN, ...OTHER, ...CJK], merge: 'script' },
    device: { langs: [...EN, ...OTHER, ...CJK], merge: 'script' }
  },
  // lib/complexity.js: words that make a request harder or easier. English
  // has its own patterns there.
  complexity: {
    open: { except: EN, stems: true, merge: 'lexicon' },
    whatif: { except: EN, stems: true, merge: 'lexicon' },
    analysis: { except: EN, stems: true, merge: 'lexicon' },
    detail: { except: EN, stems: true, merge: 'lexicon' },
    code: { except: EN, stems: true, merge: 'lexicon' },
    fail: { except: EN, stems: true, merge: 'lexicon' },
    proof: { except: EN, stems: true, merge: 'lexicon' },
    design: { except: EN, stems: true, merge: 'lexicon' },
    scale: { except: EN, stems: true, merge: 'lexicon' },
    rewrite: { except: EN, stems: true, merge: 'lexicon' },
    say: { except: EN, stems: true, merge: 'lexicon' },
    must: { except: EN, stems: true, merge: 'lexicon' },
    basic: { except: EN, stems: true, merge: 'lexicon' },
    hard: { except: EN, stems: true, merge: 'lexicon' },
    math: { except: EN, stems: true, merge: 'lexicon' },
    quantity: { except: EN, stems: true, merge: 'lexicon' },
    not: { except: EN, stems: true, merge: 'lexicon' },
    greetings: { merge: 'script' }
  }
}

export const MAX_WORD = 64
export const MAX_LIST = 4000
const LANGUAGE = /^[a-z]{2,3}$/
// Language codes that are words of JavaScript, which an export cannot be.
const RESERVED = new Set(['do', 'if', 'in', 'for', 'let', 'new', 'try', 'var'])
// Control, format, private and unpaired characters, and spaces but the
// plain one. The joiners that shape Persian and Indic words are allowed.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Z}]/u
const JOINERS = new Set([0x200c, 0x200d])
const SYNTAX = /[\\^$.*+?()[\]{}|]/
const STEM = '\\p{L}*'
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u

function allowed (spec, lang) {
  return spec.langs ? spec.langs.includes(lang) : !(spec.except || []).includes(lang)
}

/**
 * What is wrong with one word of a list, or null.
 * @param {unknown} word
 * @param {{ stems?: boolean }} [options] stems: the list takes a '*' at a
 *   word's end.
 */
export function checkWord (word, { stems = false } = {}) {
  if (typeof word !== 'string') return 'not a string'
  const body = stems && word.endsWith('*') ? word.slice(0, -1) : word
  if (!body) return 'empty'
  if ([...body].length > MAX_WORD) return `longer than ${MAX_WORD} characters`
  for (const ch of body) {
    const c = ch.codePointAt(0)
    if (ch !== ' ' && !JOINERS.has(c) && HIDDEN.test(ch)) return `a control or hidden character in it (U+${c.toString(16).toUpperCase().padStart(4, '0')})`
  }
  if (body !== body.trim() || body.includes('  ')) return 'a space at an end, or two in a row'
  if (body.includes('|')) return "a '|' in it: one word or phrase each"
  if (body.includes('*')) return stems ? "a '*' before its end" : "a '*' in a list that takes none"
  if (body !== body.toLowerCase()) return 'capitals in it: text is in small letters by the time it is read'
  return null
}

/**
 * Every problem with the word files, as "file: where: what" lines.
 * @param {Record<string, unknown>} files Each language's parsed JSON.
 * @returns {string[]}
 */
export function check (files) {
  const problems = []
  const say = (where, what) => problems.push(`${where}: ${what}`)
  for (const [lang, file] of Object.entries(files)) {
    const name = `${lang}.json`
    if (!LANGUAGE.test(lang) || RESERVED.has(lang)) say(name, 'not a language code of two or three small letters')
    if (!plain(file)) {
      say(name, 'not an object of groups')
      continue
    }
    for (const [group, lists] of Object.entries(file)) {
      if (!Object.hasOwn(GROUPS, group)) {
        say(name, `no group "${group}" (the groups: ${Object.keys(GROUPS).join(', ')})`)
        continue
      }
      if (!plain(lists)) {
        say(`${name} ${group}`, 'not an object of lists')
        continue
      }
      for (const [key, words] of Object.entries(lists)) {
        const spec = GROUPS[group][key]
        const where = `${name} ${group}.${key}`
        if (!spec) {
          say(where, `no such list in "${group}"`)
          continue
        }
        if (!allowed(spec, lang)) {
          say(where, 'not read in this language')
          continue
        }
        if (!Array.isArray(words) || words.length === 0) {
          say(where, 'not a list of words')
          continue
        }
        if (words.length > MAX_LIST) say(where, `more than ${MAX_LIST} words`)
        const seen = new Set()
        for (const word of words) {
          const wrong = checkWord(word, spec)
          if (wrong) say(where, `${JSON.stringify(word)}: ${wrong}`)
          else if (seen.has(word)) say(where, `${JSON.stringify(word)} twice`)
          seen.add(word)
        }
      }
    }
  }
  // The lists the SDK reads in a language, there.
  for (const [group, lists] of Object.entries(GROUPS)) {
    for (const [key, spec] of Object.entries(lists)) {
      for (const lang of spec.langs || []) {
        if (!Array.isArray(files[lang]?.[group]?.[key])) say(`${lang}.json ${group}.${key}`, 'missing')
      }
    }
  }
  return problems
}

/** A word escaped, to match only itself in a pattern. */
export function escapeWord (word) {
  return String(word).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

function escapeChar (ch) {
  return SYNTAX.test(ch) ? '\\' + ch : ch
}

/**
 * The words as the alternatives of a pattern, for (?:...): each escaped,
 * those that start alike sharing their start, and tried in the order given.
 * @param {string[]} words
 * @param {{ stems?: boolean }} [options] stems: a '*' at a word's end lets
 *   it go on with more letters.
 * @returns {string}
 */
export function alternation (words, { stems = false } = {}) {
  const items = []
  const seen = new Set()
  for (const word of words) {
    if (seen.has(word)) continue
    seen.add(word)
    const stem = stems && word.length > 1 && word.endsWith('*')
    items.push({ chars: [...(stem ? word.slice(0, -1) : word)], end: stem ? STEM : '' })
  }
  return branches(items).map((b) => b.src).join('|')
}

// The words in order, by their first letter: words with the same one share
// it, unless a word that ends here comes between them. A pattern tries its
// alternatives in order, so one that ends ("voice") stays between those
// before it ("voices") and those after ("voice-over").
function branches (items) {
  const out = []
  const ends = new Set()
  let open = new Map()
  for (const { chars, end } of items) {
    if (chars.length === 0) {
      if (!ends.has(end)) {
        ends.add(end)
        out.push({ end })
      }
      open = new Map()
      continue
    }
    let branch = open.get(chars[0])
    if (!branch) {
      branch = { char: chars[0], items: [] }
      open.set(chars[0], branch)
      out.push(branch)
    }
    branch.items.push({ chars: chars.slice(1), end })
  }
  return out.map((b) => {
    if (b.end !== undefined) return { src: b.end, atom: false }
    const head = escapeChar(b.char)
    const rest = group(branches(b.items))
    // One letter on its own is an atom ('s' in 's?'); a letter past the
    // first 65536 is two in a pattern without the u flag.
    return { src: head + rest.src, atom: !rest.src && b.char.length === 1 }
  })
}

// Alternatives as one part of a longer pattern.
function group (alts) {
  if (alts.length === 1) return alts[0]
  if (alts.length === 2 && alts[1].src === '') return { src: alts[0].atom ? alts[0].src + '?' : `(?:${alts[0].src})?`, atom: false }
  return { src: `(?:${alts.map((a) => a.src).join('|')})`, atom: true }
}

// A letter, a mark or a digit: none may come before a word, or after one
// that may not go on.
const LETTER = '[\\p{L}\\p{M}\\p{N}]'

// The prefixes a word in Arabic script may follow, in the order they are
// tried: و, ف, ب or ك with ال, then ال, لل, one of و ف ب ل ك, and none.
export const ARABIC_PREFIXES = Object.freeze(['وال', 'فال', 'بال', 'كال', 'ال', 'لل', 'و', 'ف', 'ب', 'ل', 'ك', ''])

// complexity.js's kinds of word, every language in one tree of the words'
// letters, which lib/complexity.js follows along a request in one pass: at
// each place it reads a letter at a time and gives up at the first that
// starts no word, and where one word starts another ('cómo' and 'cómo
// funciona') it takes the longer. A word ends where a word does, but with a
// '*' (it may go on) and in scripts written without spaces. In Arabic script
// a word may follow a prefix such as و or ال. A space matches any spaces, and
// an apostrophe either kind. The words are only ever compared letter by
// letter, so none can change how another is read.
function lexiconTrees (files) {
  const kinds = Object.keys(GROUPS.complexity).filter((key) => GROUPS.complexity[key].merge === 'lexicon')
  const words = new Map()
  for (const lang of Object.keys(files).sort()) {
    const lists = files[lang].complexity || {}
    for (const kind of kinds) {
      for (const entry of lists[kind] || []) {
        const key = entry.replace(/\*$/, '').replace(/'/g, '’')
        const k = words.get(key) || { stem: false, mask: 0 }
        if (entry.endsWith('*')) k.stem = true
        k.mask |= 1 << kinds.indexOf(kind)
        words.set(key, k)
      }
    }
  }
  const ARABIC = /^\p{Script=Arabic}/u
  const trees = { spaced: new Map(), arabic: new Map(), unspaced: new Map() }
  const firsts = { spaced: new Set(), arabic: new Set('وفبلكا'), unspaced: new Set() }
  for (const [key, k] of words) {
    const group = UNSPACED.test(key) ? 'unspaced' : ARABIC.test(key) ? 'arabic' : 'spaced'
    let node = trees[group]
    for (const ch of key) {
      if (!node.has(ch)) node.set(ch, new Map())
      node = node.get(ch)
    }
    // open: a letter may follow.
    node.set('', { open: group === 'unspaced' || k.stem, mask: k.mask })
    firsts[group].add(key[0])
  }
  return { kinds, trees, firsts }
}

/**
 * The lexicon as lib/words/complexity.js holds it: for each group of
 * words, a tree of their letters, each node keyed by the code of the next
 * letter (a space for any spaces, ’ for either apostrophe), and `end` where
 * a word ends: the kinds it is (a bit each, in the order of `kinds`) times
 * two, plus one when a letter may not follow. With it, the characters a
 * word of each group starts with (a prefix's too) and the prefixes of
 * Arabic script.
 * @param {Record<string, object>} files Each language's parsed JSON.
 */
export function lexicon (files) {
  const { kinds, trees, firsts } = lexiconTrees(files)
  const plainTree = (node) => {
    const out = {}
    for (const [ch, next] of node) {
      if (ch === '') out.end = next.mask * 2 + (next.open ? 0 : 1)
      else out[ch.codePointAt(0)] = plainTree(next)
    }
    return out
  }
  const tree = { prefixes: ARABIC_PREFIXES, firsts: {} }
  for (const group of Object.keys(trees)) {
    tree.firsts[group] = [...firsts[group]].join('')
    tree[group] = plainTree(trees[group])
  }
  return { kinds, tree }
}

/**
 * The same lexicon as one regular expression, which finds what
 * lib/complexity.js finds along a request: for the tests, which hold the
 * two to each other.
 * @param {Record<string, object>} files Each language's parsed JSON.
 * @returns {string} The pattern, for the flags 'gu'.
 */
export function lexiconPattern (files) {
  const { trees, firsts } = lexiconTrees(files)
  const set = (chars) => '[' + [...chars].join('').replace(/[\]\\^-]/g, '\\$&') + ']'
  return [
    `(?=${set(firsts.spaced)})(?<!${LETTER})${tree(trees.spaced)}`,
    `(?=${set(firsts.arabic)})(?<!${LETTER})(?:[وفبك]?ال|لل|[وفبلك])?(?<w>${tree(trees.arabic)})`,
    `(?=${set(firsts.unspaced)})${tree(trees.unspaced)}`
  ].join('|')
}

// A tree of letters as a pattern: a branch for each next letter, the longer
// words before the end of a shorter one.
function tree (node) {
  const branches = []
  for (const [ch, next] of node) if (ch !== '') branches.push(letter(ch) + tree(next))
  if (node.has('')) branches.push(node.get('').open ? '' : `(?!${LETTER})`)
  return branches.length === 1 ? branches[0] : `(?:${branches.join('|')})`
}

function letter (ch) {
  if (ch === ' ') return '\\s+'
  if (ch === '’') return "['’]"
  return escapeChar(ch)
}

// A list in every language, split into words written with spaces and those
// written without.
function byScript (files, group, key, spec) {
  const spaced = []
  const unspaced = []
  for (const [g, k] of [[group, key], ...(spec.also || [])]) {
    for (const lang of Object.keys(files).sort()) {
      for (const word of files[lang][g]?.[k] || []) (UNSPACED.test(word) ? unspaced : spaced).push(word)
    }
  }
  return { spaced: alternation(spaced, spec), unspaced: alternation(unspaced, spec) }
}

function quote (text) {
  for (const ch of text) {
    const c = ch.codePointAt(0)
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) throw new Error('A line break in a pattern')
  }
  // Hidden characters (the joiners Persian is written with) as escapes, to
  // be seen.
  return "'" + text.replace(/[\\']/g, '\\$&').replace(/\p{Cf}/gu, (c) => '\\u' + c.codePointAt(0).toString(16).padStart(4, '0')) + "'"
}

function constName (key) {
  return key.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase()
}

const HEADER = (group) => [
  `// Made by \`npm run words\` from the "${group}" lists in lib/words/*.json.`,
  '// Do not change it here: change the JSON and run that again.',
  '//',
  '// A list is the alternatives of a pattern, every word escaped, to go in',
  '// (?:...) of a regular expression; a set is the words as they are.',
  ''
]

/**
 * The modules for the word files, by group: the text of
 * lib/words/<group>.js.
 * @param {Record<string, object>} files Each language's parsed JSON.
 * @returns {Record<string, string>}
 */
export function build (files) {
  const problems = check(files)
  if (problems.length) throw new Error(`The word lists have problems:\n${problems.join('\n')}`)
  const out = {}
  for (const [group, lists] of Object.entries(GROUPS)) {
    const lines = HEADER(group)
    const kinds = Object.keys(lists).filter((key) => lists[key].merge === 'lexicon')
    if (kinds.length) {
      const { tree } = lexicon(files)
      lines.push(`export const LEXICON_KINDS = Object.freeze([${kinds.map(quote).join(', ')}])`)
      lines.push('// The words as a tree of their letters by their codes, a group each')
      lines.push('// (scripts/words.js, lexicon()). `end` ends a word: the kinds it is, one')
      lines.push('// bit each in the order above, times two, plus one when a letter may not')
      lines.push('// follow.')
      lines.push(`export const LEXICON = Object.freeze(JSON.parse(${quote(JSON.stringify(tree))}))`)
    }
    for (const [key, spec] of Object.entries(lists)) {
      if (spec.merge === 'set') {
        const words = new Set()
        for (const lang of Object.keys(files).sort()) for (const word of files[lang][group]?.[key] || []) words.add(word)
        lines.push(`export const ${constName(key)} = Object.freeze([${[...words].map(quote).join(', ')}])`)
      } else if (spec.merge === 'script') {
        const { spaced, unspaced } = byScript(files, group, key, spec)
        lines.push(`export const ${constName(key)} = Object.freeze({ spaced: ${quote(spaced)}, unspaced: ${quote(unspaced)} })`)
      }
    }
    for (const lang of Object.keys(files).sort()) {
      const own = Object.entries(lists).filter(([key, spec]) => !spec.merge && Array.isArray(files[lang][group]?.[key]))
      if (!own.length) continue
      lines.push(`export const ${lang} = Object.freeze({`)
      own.forEach(([key, spec], i) => {
        const words = files[lang][group][key]
        const value = spec.set ? `Object.freeze([${words.map(quote).join(', ')}])` : quote(alternation(words, spec))
        lines.push(`  ${key}: ${value}${i < own.length - 1 ? ',' : ''}`)
      })
      lines.push('})')
    }
    out[group] = lines.join('\n') + '\n'
  }
  return out
}

/**
 * The word files in a folder, by language: every <code>.json there.
 * @param {string} [dir]
 */
export function readWords (dir = WORDS_DIR) {
  const files = {}
  for (const name of readdirSync(dir).sort()) {
    const m = /^([a-z]{2,3})\.json$/.exec(name)
    if (!m) continue
    try {
      files[m[1]] = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch (err) {
      throw new Error(`${name}: ${err.message}`)
    }
  }
  return files
}

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const modules = build(readWords())
  const stale = []
  for (const [group, text] of Object.entries(modules)) {
    const file = join(WORDS_DIR, `${group}.js`)
    let now = ''
    try {
      now = readFileSync(file, 'utf8')
    } catch {}
    if (now === text) continue
    stale.push(`lib/words/${group}.js`)
    if (!process.argv.includes('--check')) writeFileSync(file, text)
  }
  if (process.argv.includes('--check')) {
    if (stale.length) {
      console.error(`Out of date: ${stale.join(', ')}. Run npm run words.`)
      process.exit(1)
    }
  } else {
    console.log(stale.length ? `Wrote ${stale.join(', ')}` : 'The word modules are up to date')
  }
}
