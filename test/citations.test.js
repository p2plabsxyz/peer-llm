// A web answer's citations, out of what memory keeps and reads back
// (lib/citations.js). With memory on, Qwen3.5 0.8B wrote "(Source: [4])" in
// a new chat that had no sources: an older web answer in memory had it.

import test from 'node:test'
import assert from 'node:assert/strict'
import { withoutCitations } from '../index.js'
import * as citations from '@p2plabs/peer-llm/citations'

test('the source numbers after what they support go, and the text reads on', () => {
  assert.equal(citations.withoutCitations, withoutCitations)
  assert.equal(withoutCitations('Paris is the capital of France (Source: [4]).'), 'Paris is the capital of France.')
  assert.equal(withoutCitations('Paris is the capital [1]. It has 2 million people [2, 3].'), 'Paris is the capital. It has 2 million people.')
  assert.equal(withoutCitations('Rain today[1][2], sun tomorrow (Sources: [3], [4]).'), 'Rain today, sun tomorrow.')
  assert.equal(withoutCitations('Prices rose (see [2]) and fell [1; 3].'), 'Prices rose and fell.')
  assert.equal(withoutCitations('It rains [Source 4] and (Source 2, 3) a lot.'), 'It rains and a lot.')
  assert.equal(withoutCitations('Source: [4]'), '')
  assert.equal(withoutCitations('[1] Paris is big.\n[2] Rome too.'), 'Paris is big.\nRome too.')
})

test('the list of sources after an answer goes, as PeerSky and the chat write it, and one the model wrote', () => {
  // AI Chat on a computer.
  assert.equal(withoutCitations('Answer [1].\n\nSources:\n1. [A page](https://example.com/a)\n2. [B](https://example.com/b)'), 'Answer.')
  // The chat in a terminal.
  assert.equal(withoutCitations('Answer [1].\n\nSources:\n1. A page (https://example.com/a)\n'), 'Answer.')
  // The model's own, then the app's.
  assert.equal(withoutCitations('Ans [1].\n\nSources:\n\n1. Its list (https://example.com/m)\n\nSources:\n1. [T](https://example.com/t)'), 'Ans.')
  assert.equal(withoutCitations('Ans.\n\n## References\n\n- https://example.com/a\n- https://example.com/b'), 'Ans.')
  assert.equal(withoutCitations('Answer.\n\n**Sources:**\n- 1. [A](https://example.com)'), 'Answer.')
  // Numbered links with no heading.
  assert.equal(withoutCitations('Text [1].\n\n[1] https://example.com/x\n[2] https://example.com/y'), 'Text.')
})

test('a line of citations only goes whole, with the blank line it leaves', () => {
  // As Qwen3.5 0.8B wrote it in AI Chat: a lone [1] under the answer, then the app's list.
  assert.equal(withoutCitations('Carlos Moedas is the mayor.\n\nHe was elected in 2021.\n\n[1]\n\nSources:\n1. [Carlos Moedas](https://example.com/cm)'), 'Carlos Moedas is the mayor.\n\nHe was elected in 2021.')
  assert.equal(withoutCitations('Para one.\n\n[1][2]\n\nPara two.'), 'Para one.\n\nPara two.')
  assert.equal(withoutCitations('(Source: [4])\n\nIt rains.\nSources: [1], [2]\nIt stops [3].'), 'It rains.\nIt stops.')
  assert.equal(withoutCitations('It rains [1].\r\n[2]\r\nIt stops.'), 'It rains.\r\nIt stops.')
  // A code line stays as it is, and so do the answer's own blank lines.
  assert.equal(withoutCitations('Run:\n\n```\n[1]\n\n\nx\n```\n\n[2]'), 'Run:\n\n```\n[1]\n\n\nx\n```')
  assert.equal(withoutCitations('One [1].\n\n\nTwo.'), 'One.\n\n\nTwo.')
  // With no citation, nothing changes, not even the spaces at the end.
  assert.equal(withoutCitations('No marks.\n\n'), 'No marks.\n\n')
})

test('what is not a citation stays: code, links, notes, years, the answer\'s own lists', () => {
  const code = 'Use `a[1]` and:\n```js\nx[2] = y[3]\n```\nDone [5].'
  assert.equal(withoutCitations(code), 'Use `a[1]` and:\n```js\nx[2] = y[3]\n```\nDone.')
  for (const kept of [
    'See [the docs](https://example.com) and [1](https://example.com/1).',
    '[1]: https://example.com/ref',
    'Year [2024], a box [ ] and items[0].',
    'Steps:\n1. Boil water\n2. Add pasta',
    'Do this:\n\n1. Boil\n\n2. Steep',
    'Pick one:\n- tea\n- coffee',
    'It says so (Source: Wikipedia).',
    'Sources of iron: beans and spinach.'
  ]) assert.equal(withoutCitations(kept), kept)
  assert.equal(withoutCitations(undefined), '')
  assert.equal(withoutCitations(42), '')
})

test('a long or odd text is read once, quickly', () => {
  const odd = [' '.repeat(40_000) + 'x', '[1, '.repeat(20_000), '[1]'.repeat(50_000), '`'.repeat(40_000), '1. a\n'.repeat(20_000), 'Sources: [1] '.repeat(10_000)]
  for (const text of odd) {
    const start = process.hrtime.bigint()
    withoutCitations(text)
    assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 500, text.slice(0, 20))
  }
})

test('spaces between citations are read once, however they could be split', () => {
  // Ten [1] with six spaces between each and no ")" after took seconds, and
  // each space more took longer still. Memory reads its answers at the start
  // of every chat, and a model's answer can hold any text.
  const odd = [
    '(' + Array(10).fill('[1]').join(' '.repeat(6)) + ' '.repeat(20) + 'x',
    '(see' + ' '.repeat(80_000) + 'x',
    '[source' + ' '.repeat(80_000) + 'x',
    'Sources' + ' '.repeat(2400) + 'x\n1. a'
  ]
  for (const text of odd) {
    const start = process.hrtime.bigint()
    withoutCitations(text)
    assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 500, text.slice(0, 20))
  }
  assert.equal(withoutCitations('It rains (see  [1]  and   [2]) a lot.'), 'It rains a lot.')
  assert.equal(withoutCitations('It rains (source : [1]) and [Source: 2] a lot.'), 'It rains and a lot.')
  assert.equal(withoutCitations('Answer.\n\n**Sources :**  \n1. [A](https://example.com)'), 'Answer.')
})
