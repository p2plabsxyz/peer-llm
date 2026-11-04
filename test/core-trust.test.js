import test from 'node:test'
import assert from 'node:assert/strict'
import { Reputation, PUBLIC_START, FLOOR, CEILING, MAX_TRACKED } from '../lib/trust.js'

const stranger = (id) => ({ id, scope: 'public' })

test('private members and this device are trusted fully, strangers start in the middle', () => {
  const rep = new Reputation()
  assert.equal(rep.get({ id: 'a', scope: 'private' }), 1)
  assert.equal(rep.get({ id: 'me', scope: 'public', self: true }), 1)
  assert.equal(rep.get(stranger('b')), PUBLIC_START)
  assert.equal(rep.get(null), 0)
  assert.equal(rep.get(undefined), 0)
  // A private member's record does not change its trust.
  for (let i = 0; i < 10; i++) rep.record('a', 'failure')
  assert.equal(rep.get({ id: 'a', scope: 'private' }), 1)
})

test('a stranger never starts trusted, nor below the floor', () => {
  assert.equal(new Reputation({ start: 1 }).start, CEILING)
  assert.equal(new Reputation({ start: 0 }).start, FLOOR)
  assert.equal(new Reputation({ start: 0.7 }).start, 0.7)
  for (const start of [NaN, Infinity, '0.9', null]) assert.equal(new Reputation({ start }).start, PUBLIC_START, String(start))
})

test('answers raise a score slowly and failures lower it quickly, within bounds', () => {
  const rep = new Reputation()
  rep.record('b', 'success')
  const up = rep.get(stranger('b')) - PUBLIC_START
  assert.ok(up > 0)
  rep.record('c', 'failure')
  const down = PUBLIC_START - rep.get(stranger('c'))
  assert.ok(down > 2 * up, `${down} vs ${up}`)
  // A timeout is a failure.
  rep.record('d', 'timeout')
  assert.equal(rep.get(stranger('d')), rep.get(stranger('c')))
  // One failure undoes several answers.
  const e = stranger('e')
  for (let i = 0; i < 3; i++) rep.record('e', 'success')
  rep.record('e', 'failure')
  assert.ok(rep.get(e) < PUBLIC_START)
  // However long the record, the score stays inside the bounds.
  for (let i = 0; i < 10_000; i++) rep.record('f', 'success')
  assert.ok(rep.get(stranger('f')) <= CEILING && rep.get(stranger('f')) > CEILING - 1e-6)
  for (let i = 0; i < 10_000; i++) rep.record('g', 'failure')
  assert.ok(rep.get(stranger('g')) >= FLOOR && rep.get(stranger('g')) < FLOOR + 1e-6)
  // Back up from the floor, slowly.
  rep.record('g', 'success')
  assert.ok(rep.get(stranger('g')) > FLOOR && rep.get(stranger('g')) < PUBLIC_START)
  for (const score of Object.values(rep.toJSON())) assert.ok(score >= FLOOR && score <= CEILING)
})

test('outcomes and ids it does not know are ignored', () => {
  const rep = new Reputation()
  for (const outcome of ['win', '', null, undefined, 1]) rep.record('h', outcome)
  for (const id of ['', null, undefined, 42, {}, 'x'.repeat(129)]) rep.record(id, 'failure')
  assert.deepEqual(rep.toJSON(), {})
  assert.equal(rep.get(stranger('h')), PUBLIC_START)
})

test('only the most recently seen strangers are kept', () => {
  const rep = new Reputation()
  for (let i = 0; i < MAX_TRACKED; i++) rep.record('p' + i, 'failure')
  assert.equal(rep.scores.size, MAX_TRACKED)
  // p0 is seen again, so p1 is now the oldest and goes first.
  rep.record('p0', 'failure')
  rep.record('new', 'success')
  assert.equal(rep.scores.size, MAX_TRACKED)
  assert.equal(rep.scores.has('p1'), false)
  assert.equal(rep.get(stranger('p1')), PUBLIC_START)
  assert.ok(rep.get(stranger('p0')) < rep.get(stranger('p2')))
  assert.ok(rep.scores.has('new'))
  // Many more: the size never grows past the bound.
  for (let i = 0; i < 3 * MAX_TRACKED; i++) rep.record('q' + i, 'success')
  assert.equal(rep.scores.size, MAX_TRACKED)
  assert.equal(rep.scores.has('new'), false)
  assert.ok(rep.scores.has('q' + (3 * MAX_TRACKED - 1)))
})

test('saved scores load back, and what this device saw since wins', () => {
  const before = new Reputation()
  before.record('a', 'success')
  before.record('b', 'failure')
  const saved = JSON.parse(JSON.stringify(before))
  const after = new Reputation()
  after.record('b', 'success')
  after.load(saved)
  assert.equal(after.get(stranger('a')), before.get(stranger('a')))
  // b changed here after the save: the newer score stays.
  assert.equal(after.get(stranger('b')), PUBLIC_START + (CEILING - PUBLIC_START) * 0.1)
  // ...and stays the most recent, so it outlives the saved ones.
  assert.deepEqual([...after.scores.keys()], ['a', 'b'])
})

test('a saved file is input too: bad entries are dropped and the size is bounded', () => {
  const rep = new Reputation()
  rep.load({ ok: 0.5, high: 1, low: 0, nan: NaN, text: '0.5', none: null, '': 0.5, edge: CEILING, ['x'.repeat(129)]: 0.5 })
  assert.deepEqual(rep.toJSON(), { ok: 0.5, edge: CEILING })
  for (const saved of [null, 'x', [0.5], 42]) {
    const r = new Reputation()
    r.load(saved)
    assert.deepEqual(r.toJSON(), {})
  }
  // A key that looks special is only a peer id.
  const odd = new Reputation()
  odd.load(JSON.parse('{"__proto__": 0.6, "constructor": 0.7}'))
  assert.equal(odd.get(stranger('__proto__')), 0.6)
  assert.equal(odd.get(stranger('constructor')), 0.7)
  assert.equal({}.polluted, undefined)
  // More than the bound: the last entries, the newest, are kept.
  const big = {}
  for (let i = 0; i < MAX_TRACKED + 100; i++) big['s' + i] = 0.5
  const trimmed = new Reputation()
  trimmed.record('mine', 'failure')
  trimmed.load(big)
  assert.equal(trimmed.scores.size, MAX_TRACKED)
  assert.equal(trimmed.scores.has('s0'), false)
  assert.ok(trimmed.scores.has('s' + (MAX_TRACKED + 99)))
  assert.ok(trimmed.scores.has('mine'))
})
