// Long docs start with an index of their sections, linked the way GitHub
// links headings, so a reader can go straight to one
// (scripts/docs-index.mjs). The chat's help leaves the index out.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LONG_DOC_LINES, NO_INDEX, anchors, docFiles, headings, needsIndex, slug, staleDocs, withIndex } from '../scripts/docs-index.mjs'
import { HELP_SOURCES, splitSections } from '../lib/cli/help.js'

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const doc = (sections, lines = 0) => ['# Doc', '', 'What it is.', '', ...sections.flatMap((s) => [s, '', ...Array(lines).fill('Text.'), ''])].join('\n')
const DOCS = ['docs/benchmarks.md', 'docs/cli.md', 'docs/compare.md', 'docs/local-api.md', 'docs/protocol.md', 'docs/sdk.md', 'docs/security.md']

test('every long doc has an index that lists its sections as they are', () => {
  assert.deepEqual(staleDocs(), [], 'run node scripts/docs-index.mjs')
  const indexed = docFiles().filter((file) => /^## Contents\r?$/m.test(read(file)))
  for (const file of DOCS) assert.ok(indexed.includes(file), file)
  for (const file of docFiles()) {
    if (needsIndex(read(file))) assert.ok(indexed.includes(file), file)
  }
})

test('the README has no index: it opens the project\'s page', () => {
  assert.deepEqual(NO_INDEX, ['README.md'])
  assert.ok(!docFiles().includes('README.md'))
  assert.ok(!/^## Contents\r?$/m.test(read('README.md')))
})

test('the index links each heading as GitHub does', () => {
  assert.equal(slug('2. Electron Integration: Why We Use `contextBridge`'), '2-electron-integration-why-we-use-contextbridge')
  assert.equal(slug('Why not using`webFrame`?'), 'why-not-usingwebframe')
  assert.equal(slug('Define Default & Validation'), 'define-default--validation')
  assert.equal(slug('E2E Tests: `test:p2p:e2e`'), 'e2e-tests-testp2pe2e')
  assert.equal(slug('✅ Done'), '-done')
  assert.equal(slug('[Link Device](link-device.md) and *backups*'), 'link-device-and-backups')
  assert.equal(slug('`snake_case` and 日本語'), 'snake_case-and-日本語')
  assert.equal(slug('Measured on rented GPUs'), 'measured-on-rented-gpus')
  assert.deepEqual(anchors([{ text: 'Notes' }, { text: 'Notes' }, { text: 'Notes-1' }, { text: 'Notes' }]), ['notes', 'notes-1', 'notes-1-1', 'notes-2'])
})

test('the index goes before the first section, lists ## and ###, and is kept up to date', () => {
  const long = doc(['## Start', '### First steps', '#### Small print', '## Settings', '## Settings', '## More', '```', '## Not a heading', '```'], 50)
  assert.equal(needsIndex(long), true)
  const indexed = withIndex(long)
  assert.deepEqual(indexed.split('\n').slice(0, 13), [
    '# Doc', '', 'What it is.', '', '## Contents', '',
    '- [Start](#start)', '  - [First steps](#first-steps)', '- [Settings](#settings)', '- [Settings](#settings-1)', '- [More](#more)', '', '## Start'
  ])
  assert.equal(withIndex(indexed), indexed)
  assert.ok(!headings(indexed).map((h) => h.text).includes('Not a heading'))
  const renamed = indexed.replace('## More', '## Later')
  assert.equal(withIndex(renamed), renamed.replace('[More](#more)', '[Later](#later)'))
  assert.equal(withIndex(indexed.replace(/\n/g, '\r\n')), indexed.replace(/\n/g, '\r\n'))
})

test('short docs and docs with few sections stay as they are', () => {
  const short = doc(['## A', '## B', '## C', '## D'], 2)
  assert.ok(short.split('\n').length < LONG_DOC_LINES)
  assert.equal(withIndex(short), short)
  const few = doc(['## A', '## B', '## C'], 100)
  assert.equal(withIndex(few), few)
})

test('the chat\'s help reads the same sections with or without the index', () => {
  let indexedSources = 0
  for (const source of HELP_SOURCES) {
    const text = read(source.file)
    const without = text.replace(/^## Contents\n[\s\S]*?(?=^## )/m, '')
    if (without !== text) indexedSources++
    assert.deepEqual(splitSections(text, source), splitSections(without, source), source.file)
  }
  assert.ok(indexedSources >= 2, 'docs/cli.md and docs/security.md have an index')
})
