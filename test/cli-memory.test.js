// What the chat keeps of its conversations with mesh memory on
// (lib/cli/memory.js): kept here for this user only, bounded, picked for a
// question as PeerSky picks its own, and read by the person's other devices
// in the pool through the SDK's mesh memory, never written by them.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ChatMemory, CHAT_MEMORY, newSession, pickExchanges, exchangesOf, deviceExchanges, bearsOnMemory } from '../lib/cli/memory.js'
import { memoryText } from '../lib/cli/recall.js'
import { testnet, createMesh, link, waitFor } from './helpers/net.js'

async function folder (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-chat-memory-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

// A memory on, with its clock a minute later at each exchange.
async function memoryWith (t, exchanges, { at = Date.UTC(2026, 11, 1, 9) } = {}) {
  let now = at
  const memory = new ChatMemory(await folder(t), { now: () => (now += 60_000) })
  memory.enabled = true
  const session = newSession()
  for (const [question, answer] of exchanges) await memory.keep({ session, question, answer })
  return memory
}

const TOLD = [
  ['My cat is called Pixel and she is grey.', 'Pixel sounds lovely!'],
  ['Plan a three day trip to Kyoto in April', 'Day 1: Fushimi Inari at sunrise.'],
  ['How do I make pasta carbonara?', 'Eggs, pecorino and guanciale.']
]

const asked = async (memory, question) => (await memory.items(question)).filter((i) => i.role === 'user').map((i) => i.text)

test('kept for this user only, a question and its answer at one time, only while on', async (t) => {
  const dir = await folder(t)
  const memory = new ChatMemory(dir, { now: () => Date.UTC(2026, 11, 1, 9) })
  const session = newSession()
  assert.equal(await memory.keep({ session, question: 'My cat is Pixel', answer: 'Nice.' }), false)
  memory.enabled = true
  assert.equal(await memory.keep({ session, question: '  ', answer: 'Nice.' }), false)
  assert.equal(await memory.keep({ session: 'not-a-session', question: 'Hi', answer: 'Nice.' }), false)
  assert.equal(await memory.keep({ session, question: 'My cat is Pixel', answer: 'Nice.' }), true)
  const file = path.join(dir, 'state', 'chat-memory.json')
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700)
  }
  const ts = new Date(Date.UTC(2026, 11, 1, 9)).toISOString()
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {
    version: 1,
    entries: [{ ts, sessionId: session, role: 'user', content: 'My cat is Pixel' }, { ts, sessionId: session, role: 'assistant', content: 'Nice.' }]
  })
  // Read back after a restart.
  const again = new ChatMemory(dir)
  again.enabled = true
  assert.equal((await again.exchanges('')).length, 1)
})

test('bounded: the newest prompts and answers, each cut to length; a changed file gives only what is a prompt or an answer', async (t) => {
  const memory = await memoryWith(t, [])
  const session = newSession()
  const last = CHAT_MEMORY.entries / 2 + 19
  for (let i = 0; i <= last; i++) await memory.keep({ session, question: `question ${i}`, answer: i === last ? 'x'.repeat(CHAT_MEMORY.chars + 100) : 'ok' })
  const all = await memory.exchanges('')
  assert.equal(all.length, CHAT_MEMORY.entries / 2)
  assert.equal(all[0].entries[0].content, `question ${last}`)
  assert.equal(all.at(-1).entries[0].content, 'question 20')
  assert.equal(all[0].entries[1].content.length, CHAT_MEMORY.chars)

  const dir = await folder(t)
  await fs.mkdir(path.join(dir, 'state'), { recursive: true })
  const ts = new Date().toISOString()
  const good = { ts, sessionId: session, role: 'user', content: 'My dog is Biscuit' }
  await fs.writeFile(path.join(dir, 'state', 'chat-memory.json'), JSON.stringify({
    entries: [good, { ...good, role: 'system' }, { ...good, sessionId: '../x' }, { ...good, ts: 'never' }, { ...good, content: 42 }, null, 'text', { ...good, content: 'y'.repeat(50_000) }]
  }))
  const read = new ChatMemory(dir)
  const kept = await read.exchanges('')
  assert.deepEqual(kept.flatMap((ex) => ex.entries.map((e) => e.content.length)), [17, CHAT_MEMORY.chars])
  // Not JSON at all: it starts again, and keeps the file aside.
  await fs.writeFile(path.join(dir, 'state', 'chat-memory.json'), '{"entries": [')
  assert.deepEqual(await new ChatMemory(dir).exchanges(''), [])
})

test('a question gets the exchanges that share its words, what the person told of themselves for one about them, the newest for one about the past', async (t) => {
  const memory = await memoryWith(t, TOLD)
  assert.deepEqual(await asked(memory, 'what is my cat\'s name?'), ['My cat is called Pixel and she is grey.'])
  assert.deepEqual(await asked(memory, 'What do you know about me?'), ['My cat is called Pixel and she is grey.'])
  assert.deepEqual(await asked(memory, 'kyoto'), ['Plan a three day trip to Kyoto in April'])
  assert.deepEqual(await asked(memory, 'what did I ask earlier?'), ['How do I make pasta carbonara?'])
  assert.deepEqual(await asked(memory, 'hi'), [])
  assert.deepEqual(await asked(memory, 'what is the capital of France?'), [])
  // About the person, only their own words count: an answer that guessed
  // ("is Biscuit your dog?") does not make the cat a dog.
  const guessed = await memoryWith(t, [['My cat is called Pixel.', 'Lovely! Is Biscuit your dog?']])
  assert.deepEqual(await asked(guessed, 'what is my dog\'s name?'), ['My cat is called Pixel.'])
  assert.equal(pickExchanges(await guessed.exchanges(''), 'tips for my dog Biscuit', { need: 2 }).length, 1)
  // '' asks for the newest, newest first.
  assert.deepEqual(await asked(memory, ''), TOLD.map(([q]) => q).reverse())
  // The chat itself needs two words in common for a question of more.
  const own = await memory.exchanges('')
  assert.equal(pickExchanges(own, 'grey trousers for winter', { need: 2 }).length, 0)
  assert.equal(pickExchanges(own, 'grey cat toys', { need: 2 }).length, 1)
  assert.equal(bearsOnMemory('hi'), false)
  assert.equal(bearsOnMemory('thanks!'), false)
  assert.equal(bearsOnMemory('what\'s my name?'), true)
  assert.equal(bearsOnMemory('Write a haiku about snow'), true)
})

// As PeerSky's own memory: a word of three letters counts when it says
// what a chat is about ("dog", "car"), never a filler one ("day", "fix").
test('short words people type find their chat, and filler words find none', async (t) => {
  const memory = await memoryWith(t, [
    ['My dog is called Biscuit and he loves the beach.', 'Biscuit sounds lovely!'],
    ['Fix my car battery that keeps dying', 'Check the alternator and the terminals.'],
    ['Plan a three day trip to Kyoto in April', 'Day 1: Fushimi Inari.'],
    ['Summarize the news about the Mars rover', 'The rover found new rock samples.'],
    ['Write a haiku about snow', 'Silent white blanket.']
  ])
  assert.deepEqual(await asked(memory, 'dog'), ['My dog is called Biscuit and he loves the beach.'])
  assert.deepEqual(await asked(memory, 'my dog\'s vet is closed'), ['My dog is called Biscuit and he loves the beach.'])
  assert.deepEqual(await asked(memory, 'my car makes a noise'), ['Fix my car battery that keeps dying'])
  assert.deepEqual(await asked(memory, 'what are the top news?'), ['Summarize the news about the Mars rover'])
  for (const question of ['what day is it today?', 'fix the bug in my code', 'write a poem about the sea', 'try again', 'add 2 and 3']) {
    assert.deepEqual(await asked(memory, question), [], question)
  }
  assert.equal(bearsOnMemory('what day is it today?'), false)
  assert.equal(bearsOnMemory('dog'), true)
})

test('what another device gets: whole exchanges, best first, as mesh memory items, at most the limit; nothing while off', async (t) => {
  const memory = await memoryWith(t, [...TOLD, ['My cat Pixel likes tuna', 'Noted: '.padEnd(2000, 'z')]])
  const items = await memory.items('cat', { limit: 3 })
  assert.deepEqual(items.map((i) => [i.role, i.text.slice(0, 12), i.app]), [['user', 'My cat Pixel', 'peer-llm'], ['assistant', 'Noted: zzzzz', 'peer-llm']])
  assert.equal(items[1].text.length, CHAT_MEMORY.shareChars)
  assert.equal(items[0].at, items[1].at)
  assert.equal((await memory.items('cat', { limit: 16 })).length, 4)
  assert.equal((await memory.items('cat', { limit: 1 })).length, 1)
  memory.enabled = false
  assert.deepEqual(await memory.search({ query: 'cat', limit: 8 }), [])
  memory.enabled = true
  assert.equal((await memory.search({ query: 'cat', limit: 8 })).length, 4)
  assert.equal(await memory.clear(), 4)
  assert.deepEqual(await memory.search({ query: '' }), [])
})

test('what devices sent is picked like this device\'s own, marked with the device, and quoted for the model', () => {
  const device = { id: 'd'.repeat(64), name: 'Desk A' }
  const at = Date.UTC(2026, 11, 1, 10)
  const theirs = deviceExchanges([
    { text: 'My dog is called Biscuit and he loves the beach.', role: 'user', app: 'ai-chat', at, device },
    { text: 'Biscuit loves the beach!', role: 'assistant', app: 'ai-chat', at, device },
    { text: '', role: 'user', at, device },
    null
  ])
  assert.equal(theirs.length, 1)
  assert.equal(theirs[0].says, true)
  const own = exchangesOf([{ at: at - 1, session: 'a'.repeat(16), role: 'user', content: 'Book a table for two' }])
  const [picked] = pickExchanges([...own, ...theirs], 'what is my dog\'s name?', { need: 2 })
  assert.equal(picked.device.name, 'Desk A')
  const text = memoryText([
    ...picked.entries.map((e) => ({ text: e.content, role: e.role, app: picked.app, at, device: picked.device })),
    { text: 'Book a table for two', role: 'user', at }
  ], { room: 400 })
  assert.match(text, /^\[Desk A, ai-chat, \d{4}-\d\d-\d\d \d\d:\d\d\] user: "My dog is called Biscuit and he loves the beach\."$/m)
  assert.match(text, /^\[this device, \d{4}-\d\d-\d\d \d\d:\d\d\] user: "Book a table for two"$/m)
  // Only what fits.
  assert.equal(memoryText([{ text: 'x'.repeat(500), role: 'user', at }], { room: 100 }), '')
})

test('an answer is kept without its web citations, and one kept with them is read without', async (t) => {
  const cited = 'Lisbon has trams (Source: [4]) and hills [1][2].\n\nSources:\n1. Trams (https://example.com/trams)\n2. Hills (https://example.com/hills)'
  const memory = await memoryWith(t, [['Tell me about Lisbon trams', cited]])
  const kept = JSON.parse(await fs.readFile(path.join(memory.storage.dir, 'chat-memory.json'), 'utf8'))
  assert.deepEqual(kept.entries.map((e) => e.content), ['Tell me about Lisbon trams', 'Lisbon has trams and hills.'])
  // Only sources: nothing to keep.
  assert.equal(await memory.keep({ session: newSession(), question: 'Lisbon?', answer: 'Sources:\n1. A (https://example.com)' }), false)
  // Kept before: read without them, for the model and for another device.
  const old = { ts: new Date(Date.UTC(2026, 10, 1)).toISOString(), sessionId: 'b'.repeat(16) }
  kept.entries.push({ ...old, role: 'user', content: 'Porto bridges [1]?' }, { ...old, role: 'assistant', content: 'Porto has six bridges [3].\n\nSources:\n1. Bridges (https://example.com/b)' })
  await fs.writeFile(path.join(memory.storage.dir, 'chat-memory.json'), JSON.stringify(kept))
  memory.data = null
  memory.built = null
  const [ex] = await memory.exchanges('porto bridges')
  assert.deepEqual(ex.entries.map((e) => e.content), ['Porto bridges [1]?', 'Porto has six bridges.'])
  assert.deepEqual((await memory.items('porto bridges')).map((i) => i.text), ['Porto bridges [1]?', 'Porto has six bridges.'])
  // What another device sent with them.
  const at = Date.UTC(2026, 11, 1, 10)
  const device = { id: 'd'.repeat(64), name: 'Desk A' }
  const theirs = deviceExchanges([{ text: 'Lisbon trams?', role: 'user', at, device }, { text: 'Tram 28 [2] (Source: [1]).', role: 'assistant', at, device }])
  assert.doesNotMatch(memoryText(theirs[0].entries.map((e) => ({ text: e.content, role: e.role, at, device }))), /\[\d\]|Source/)
  assert.equal(theirs[0].entries[1].content, 'Tram 28.')
})

let net
before(async () => { net = await testnet(27780) })
after(() => net.destroy())

test('the person\'s other device in the pool reads what the chat kept, never writes it, and reads nothing once it is off', async (t) => {
  const memory = await memoryWith(t, TOLD)
  const file = path.join(memory.storage.dir, 'chat-memory.json')
  const before = await fs.readFile(file, 'utf8')
  const term = await createMesh(t, net.bootstrap, { name: 'Term', meshMemory: { share: true, search: memory.search } })
  const desk = await createMesh(t, net.bootstrap, { name: 'Desk', meshMemory: { share: true } })
  await link([term, desk], 'home')
  await waitFor(() => desk.peers().find((p) => p.id === term.id)?.meshMemory === true, { what: 'Term in the pool' })

  const got = await desk.askMemory('what is my cat\'s name?', { limit: 8 })
  assert.deepEqual(got.devices, [{ id: term.id, name: 'Term', ok: true, count: 2 }])
  assert.deepEqual(got.items.map((i) => [i.role, i.text, i.app, i.device.name]), [
    ['user', 'My cat is called Pixel and she is grey.', 'peer-llm', 'Term'],
    ['assistant', 'Pixel sounds lovely!', 'peer-llm', 'Term']
  ])
  // Asking writes nothing here.
  for (let i = 0; i < 3; i++) await desk.askMemory('kyoto')
  assert.equal(await fs.readFile(file, 'utf8'), before)

  // Off, as /mesh-memory off does: nothing from that moment.
  memory.enabled = false
  await term.configure({ meshMemory: { share: false } })
  await waitFor(() => desk.peers().find((p) => p.id === term.id)?.meshMemory === false, { what: 'Term out of the pool' })
  assert.deepEqual(await desk.askMemory('cat'), { items: [], devices: [] })
})
