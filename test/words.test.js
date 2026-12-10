// The word lists in lib/words: each file holds plain words in the groups and
// lists the SDK reads, the modules made from them are up to date, and no
// word can change what a pattern means.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { GROUPS, MAX_WORD, alternation, build, check, checkWord, escapeWord, lexiconPattern, readWords } from '../scripts/words.js'
import { PLACE_KINDS } from '../lib/web/index.js'
import * as places from '../lib/words/places.js'
import * as web from '../lib/words/web.js'
import * as make from '../lib/words/make.js'
import * as complexity from '../lib/words/complexity.js'
import * as memory from '../lib/words/memory.js'
import { lexiconWords } from '../lib/complexity.js'

const DIR = new URL('../lib/words/', import.meta.url)
const MODULES = { places, web, make, complexity, memory }
const constName = (key) => key.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase()

test('each word file parses, has only the groups and lists the SDK reads, and no word twice', () => {
  const names = readdirSync(DIR).filter((name) => name.endsWith('.json'))
  assert.ok(names.includes('en.json'))
  for (const name of names) {
    assert.match(name, /^[a-z]{2,3}\.json$/)
    const file = JSON.parse(readFileSync(new URL(name, DIR), 'utf8'))
    for (const [group, lists] of Object.entries(file)) {
      assert.ok(Object.hasOwn(GROUPS, group), `${name}: no group "${group}"`)
      for (const [key, words] of Object.entries(lists)) {
        const spec = GROUPS[group][key]
        assert.ok(spec, `${name}: no list "${group}.${key}"`)
        assert.ok(Array.isArray(words) && words.length > 0, `${name}: ${group}.${key} is not a list of words`)
        assert.equal(new Set(words).size, words.length, `${name}: ${group}.${key} has a word twice`)
        for (const word of words) assert.equal(checkWord(word, spec), null, `${name}: ${group}.${key}: ${JSON.stringify(word)}`)
      }
    }
  }
  assert.deepEqual(check(readWords()), [])
})

test('the modules in lib/words are made from the JSON as it is now (npm run words)', () => {
  const modules = build(readWords())
  assert.deepEqual(readdirSync(DIR).filter((name) => name.endsWith('.js')).sort(), Object.keys(modules).map((group) => `${group}.js`).sort())
  for (const [group, text] of Object.entries(modules)) {
    assert.equal(readFileSync(new URL(`${group}.js`, DIR), 'utf8'), text, `lib/words/${group}.js is out of date: run npm run words`)
    // Data only: they read nothing and run nothing.
    assert.doesNotMatch(text, /\bimport\b|\brequire\(|\beval\(|\bFunction\(/)
  }
})

test('no module of the SDK reads a JSON file of words at run time', () => {
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(new URL(`${e.name}/`, dir)) : e.name.endsWith('.js') ? [new URL(e.name, dir)] : [])
  for (const file of files(new URL('../lib/', import.meta.url))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:from|import\(|require\()\s*['"][^'"]*\.json['"]|words\/[a-z]{2,3}\.json['"`]/, file.pathname)
  }
})

test('the lexicon is read as its pattern would read it, and with no pattern to build', () => {
  // The tree is data: no pattern of the words is in the module.
  assert.equal(typeof complexity.LEXICON.spaced, 'object')
  assert.doesNotMatch(readFileSync(new URL('complexity.js', DIR), 'utf8'), /\(\?!\[\\\\p\{L\}/)
  // The pattern scripts/words.js makes of the same words, which is what
  // lib/complexity.js used to build at load.
  const re = new RegExp(lexiconPattern(readWords()), 'gu')
  const scan = (text) => {
    const out = []
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) out.push({ index: m.index, text: m[0], word: (m.groups.w ?? m[0]).replace(/\s+/g, ' ').replace(/'/g, '’') })
    return out
  }
  const found = (text) => lexiconWords(text).map(({ index, text, word }) => ({ index, text, word }))
  const keys = []
  for (const groups of Object.values(readWords())) {
    for (const [key, words] of Object.entries(groups.complexity || {})) if (GROUPS.complexity[key].merge === 'lexicon') keys.push(...words.map((w) => w.replace(/\*$/, '')))
  }
  let n = 0
  for (const [i, key] of keys.entries()) {
    const other = keys[(i * 7 + 3) % keys.length]
    const texts = [
      key, key + 'x', 'x' + key, key + 'ё', key + '\u0301', key + '1', key + ' ' + other, other + ', ' + key + '?',
      'و' + key, 'ال' + key, 'وال' + key, 'لل' + key, key.replace(/ /g, '\u00a0\t '), key.replace(/’/g, "'"), '中' + key + '😀', '😀' + key, key.slice(0, -1)
    ]
    for (const text of texts) {
      assert.deepEqual(found(text), scan(text), JSON.stringify(text))
      n++
    }
  }
  assert.ok(n > 10000)
})

test('a word is escaped, and matches only itself', () => {
  for (const evil of ['a|.*', '(a+)+$', '.*', '[a-z]+', '\\d', '^$', 'a{1,99999}', '(?=x)', '\\', '(?<w>x)', ')|(', '\\p{L}*']) {
    const re = new RegExp(`^(?:${alternation([evil])})$`, 'u')
    assert.ok(re.test(evil), evil)
    for (const other of ['a', 'aaaa', '', 'x', 'abc', 'd', evil + 'x', 'a'.repeat(30) + '!']) {
      if (other !== evil) assert.equal(re.test(other), false, `${evil} matched ${other}`)
    }
  }
  assert.equal(escapeWord('a|.*'), 'a\\|\\.\\*')
  // Among other words, in a longer pattern.
  const re = new RegExp(`(?<![\\p{L}])(?:${alternation(['cat', 'a|.*', 'cats', '(a+)+$'])})(?![\\p{L}])`, 'u')
  assert.equal(re.test('a dog'), false)
  assert.ok(re.test('see a|.* here'))
  assert.ok(re.test('two cats'))
  // Nothing to backtrack over: a long run of a's is quick.
  const start = process.hrtime.bigint()
  for (let i = 0; i < 100; i++) re.test('a'.repeat(5000) + '!')
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 200)
})

test('a list takes plain words and phrases only', () => {
  const bad = [
    [42, /not a string/], ['', /empty/], ['a'.repeat(MAX_WORD + 1), /longer/], [' cafe', /space/], ['cafe  bar', /space/],
    ['cafe|cafes', /'\|'/], ['caf*e', /'\*'/], ['cafe*', /'\*'/], ['Cafe', /capitals/],
    ['ca' + String.fromCharCode(0) + 'fe', /control or hidden/], ['cafe' + String.fromCharCode(0x202e), /U\+202E/],
    ['a' + String.fromCharCode(0xa0) + 'b', /hidden/], ['a' + String.fromCharCode(0x2028) + 'b', /hidden/]
  ]
  for (const [word, why] of bad) assert.match(String(checkWord(word)), why, JSON.stringify(word))
  assert.equal(checkWord('объясн*', { stems: true }), null)
  assert.match(checkWord('объ*сн*', { stems: true }), /before its end/)
  // The joiner Persian words are written with stays.
  assert.equal(checkWord('می' + String.fromCharCode(0x200c) + 'توانم'), null)

  const say = (files) => check(files).join('\n')
  assert.match(say({ en: { places: { nope: ['x'] } } }), /no such list/)
  assert.match(say({ xx: { nope: {} } }), /no group "nope"/)
  assert.match(say({ es: { places: { placeKinds: ['bar'] } } }), /not read in this language/)
  assert.match(say({ en: { complexity: { open: ['explain'] } } }), /not read in this language/)
  assert.match(say({ fr: { complexity: { open: ['a', 'a'] } } }), /"a" twice/)
  assert.match(say({ fr: { complexity: { open: [] } } }), /not a list of words/)
  assert.match(say({ en: {} }), /en\.json places\.placeKinds: missing/)
  assert.match(say({ IN: {}, do: {} }), /IN\.json: not a language code[\s\S]*do\.json: not a language code/)
  assert.throws(() => build({ ...readWords(), es: { places: { placeKinds: ['a|b'] } } }), /The word lists have problems/)
})

test('words that start alike are tried in the order the list has them', () => {
  const first = (words, text) => new RegExp(`^(?:${alternation(words)})`).exec(text)?.[0]
  assert.equal(first(['voices', 'voice', 'voice-over'], 'voices'), 'voices')
  assert.equal(first(['voices', 'voice', 'voice-over'], 'voice-over'), 'voice')
  assert.equal(first(['voice-over', 'voice'], 'voice-over'), 'voice-over')
  assert.equal(alternation(['cafes', 'cafe', 'cafés']), 'caf(?:es?|és)')
  assert.equal(alternation(['песн*', 'музык*'], { stems: true }), 'песн\\p{L}*|музык\\p{L}*')
})

// Where a word ends in the lexicon's tree: the kinds it is, times two, and
// one when a letter may not follow.
function lexiconEnd (word) {
  for (const group of ['spaced', 'arabic', 'unspaced']) {
    let node = complexity.LEXICON[group]
    for (const ch of word) node = node && Object.hasOwn(node, ch.codePointAt(0)) ? node[ch.codePointAt(0)] : null
    if (node && node.end !== undefined) return node.end
  }
  return 0
}

test('every word of every list matches its own pattern, whole', () => {
  const files = readWords()
  const made = new Map()
  const whole = (own) => made.get(own) || made.set(own, new RegExp(`^(?:${typeof own === 'string' ? own : `${own.spaced}|${own.unspaced}`})$`, 'u')).get(own)
  for (const [lang, groups] of Object.entries(files)) {
    for (const [group, lists] of Object.entries(groups)) {
      for (const [key, words] of Object.entries(lists)) {
        const spec = GROUPS[group][key]
        if (spec.merge === 'lexicon') {
          const bit = 1 << complexity.LEXICON_KINDS.indexOf(key)
          for (const word of words) {
            const plain = word.replace(/\*$/, '').replace(/'/g, '’')
            assert.ok((lexiconEnd(plain) >>> 1) & bit, `${lang} complexity.${key}: ${word}`)
            assert.equal(lexiconWords(plain + (word.endsWith('*') ? 'x' : ''))[0]?.index, 0, `${lang} complexity.${key}: ${word}`)
          }
          continue
        }
        const own = spec.merge ? MODULES[group][constName(key)] : MODULES[group][lang][key]
        for (const word of words) {
          if (spec.set) {
            assert.ok(own.includes(word), `${lang} ${group}.${key}: ${word}`)
            continue
          }
          const text = word.endsWith('*') ? word.slice(0, -1) + 'ю' : word
          assert.ok(whole(own).test(text), `${lang} ${group}.${key}: ${word}`)
        }
      }
    }
  }
  // The kinds of place, as the SDK has always given them out.
  assert.ok(new RegExp(`^(?:${PLACE_KINDS})$`).test('coffee shops'))
  assert.equal(new RegExp(`^(?:${PLACE_KINDS})$`).test('coffee shopsx'), false)
})
