// A model's thinking is kept apart from its answer, whichever way it came:
// in a field of its own, between tags in the answer text, or before a
// closing tag that nothing opened (a template that opens the thinking block
// in the prompt, as DeepSeek R1's does). The stream shapes here are as
// llama-server b12063 sent them under such templates.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitThinking, withoutThinking, opensThinking, ThinkingStream, deltaPieces, MAX_DELTA_TEXT, THINK_TAGS } from '../lib/think.js'
import * as sdk from '../index.js'
import { parseQueries } from '../lib/web/index.js'

// A stream's deltas through ThinkingStream, joined by field in the order
// they went out: [['reasoning_content', text], ['content', text]...].
function run (pieces, options = {}, finish = 'stop') {
  const stream = new ThinkingStream(options)
  const out = []
  const add = (delta) => {
    if (!delta) return
    for (const field of ['reasoning_content', 'content']) {
      if (typeof delta[field] !== 'string') continue
      const last = out.at(-1)
      if (last?.[0] === field) last[1] += delta[field]
      else out.push([field, delta[field]])
    }
  }
  for (const piece of pieces) add(stream.push(typeof piece === 'string' ? { content: piece } : piece))
  add(stream.end(finish))
  return out
}

// One piece a character, the hardest way a stream can be cut.
const letters = (text) => [...text]

const THOUGHT = 'Alright, the user just sent "hola," which is Spanish for "hello."\nI will greet them back. That should do it.\n'
const ANSWER = 'Hello! How can I assist you?'

test('the SDK exports the thinking helpers', () => {
  for (const name of ['splitThinking', 'withoutThinking', 'opensThinking', 'ThinkingStream', 'deltaPieces', 'THINK_TAGS']) assert.ok(sdk[name], name)
  assert.ok(THINK_TAGS.some(([open, close]) => open === '<think>' && close === '</think>'))
})

test('a whole answer: thinking between its tags, or before a closing tag nothing opened', () => {
  const cases = [
    // No thinking: the text as it is.
    ['Hello!', '', 'Hello!'],
    ['  Hello!\n', '', '  Hello!\n'],
    ['', '', ''],
    // Between its tags, at the start.
    [`<think>${THOUGHT}</think>\n\n${ANSWER}`, THOUGHT.trim(), ANSWER],
    [`\n<think>\nplan\n</think>${ANSWER}`, 'plan', ANSWER],
    // Still thinking: no answer yet.
    ['<think>still going', 'still going', ''],
    // No opening tag: the prompt opened the block.
    [`${THOUGHT}</think>\n\n${ANSWER}`, THOUGHT.trim(), ANSWER],
    [`\n${THOUGHT}\n</think>${ANSWER}`, THOUGHT.trim(), ANSWER],
    // The block closed at once, then more thinking and another closing tag.
    [`\n</think>\n\n${THOUGHT}</think>\n\n${ANSWER}`, THOUGHT.trim(), ANSWER],
    [`<think>one</think>two\n</think>${ANSWER}`, 'one\ntwo', ANSWER],
    ['A\n</think>B\n</think>C', 'A\nB', 'C'],
    ['A </think>\nB</think>  \nC', 'A\nB', 'C'],
    // Lines that end in CR LF.
    ['A </think>\r\nB</think> \r\nC', 'A\nB', 'C'],
    // A closing tag with nothing after it: what stood before stays the answer.
    ['NONE\n</think>', '', 'NONE\n'],
    ['NONE\n</think>\n\nNONE\n</think>', 'NONE', 'NONE\n'],
    // A closing tag left over at the start.
    [`</think>\n\n${ANSWER}`, '', ANSWER],
    // Other models' tags.
    [`[THINK]plan[/THINK]${ANSWER}`, 'plan', ANSWER],
    [`plan[/THINK]\n${ANSWER}`, 'plan', ANSWER],
    [`<|START_THINKING|>plan<|END_THINKING|>${ANSWER}`, 'plan', ANSWER],
    [`<mm:think>plan</mm:think>${ANSWER}`, 'plan', ANSWER],
    [`<THINK>plan</Think>${ANSWER}`, 'plan', ANSWER]
  ]
  for (const [text, thinking, answer] of cases) {
    assert.deepEqual(splitThinking(text), { thinking, answer }, JSON.stringify(text))
    assert.equal(withoutThinking(text), answer, JSON.stringify(text))
  }
})

test('a tag inside code is text, and so is an opening tag in the middle of an answer', () => {
  const kept = [
    'Close the block with `</think>` and go on.',
    'The model writes:\n\n```\n<think>\nplan\n</think>\nanswer\n```\n\nand that is all.',
    '```html\n</think>\n```',
    '~~~\nstray </think> here\n~~~\ndone',
    'Use ``</think>`` in a span.',
    'The tag <think> opens the block.',
    'Models write [THINK] before they answer.',
    '    indented\n```\n[/THINK]\n```',
    // Tags the answer only names, with no code marks around them.
    'DeepSeek R1 thinks between <think> and </think> tags.',
    'It writes <think>, its thoughts, and then\n</think>\nwhich ends them.',
    'Its thinking ends with </think> and the answer follows.',
    'No thinking here <think>x</think>'
  ]
  for (const text of kept) assert.deepEqual(splitThinking(text), { thinking: '', answer: text }, JSON.stringify(text))
  // A code block that is still open as the answer streams.
  assert.deepEqual(splitThinking('Here:\n```js\nconst tag = "</think>"'), { thinking: '', answer: 'Here:\n```js\nconst tag = "</think>"' })
  // Thinking with a stray backtick in it still ends at its tag.
  assert.deepEqual(splitThinking(`The user typed \`hola.\nI greet them.\n</think>\n\n${ANSWER}`), { thinking: 'The user typed `hola.\nI greet them.', answer: ANSWER })
  // A tag in code inside the thinking, then the real one.
  assert.deepEqual(splitThinking(`I must not print \`</think>\` myself.\n</think>\n${ANSWER}`), { thinking: 'I must not print `</think>` myself.', answer: ANSWER })
})

test('a prompt that leaves a thinking block open is told from one that does not', () => {
  for (const prompt of [
    '<｜begin▁of▁sentence｜><｜User｜>Hi<｜Assistant｜><think>\n',
    '<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n<think>\n',
    '<｜User｜>Hi<｜Assistant｜><think>',
    '<｜User｜>Hi<｜Assistant｜><think>\nAlright, ',
    '[INST]Hi[/INST][THINK]',
    '<|START_OF_TURN_TOKEN|><|CHATBOT_TOKEN|><|START_THINKING|>'
  ]) assert.equal(opensThinking(prompt), true, prompt)
  for (const prompt of [
    '<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n',
    '<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n',
    '<|start|>user<|message|>Hi<|end|><|start|>assistant',
    '', null, undefined, 42
  ]) assert.equal(opensThinking(prompt), false, String(prompt))
})

test('stream: thinking llama.cpp sent in its own field passes as it is', () => {
  const deltas = [{ reasoning_content: '\n' }, { reasoning_content: 'Okay, ' }, { reasoning_content: 'a greeting.\n' }, { content: '\n\n' }, { content: 'Hello' }, { content: '!' }]
  for (const open of [false, true]) {
    assert.deepEqual(run(deltas, { open }), [['reasoning_content', '\nOkay, a greeting.\n'], ['content', '\n\nHello!']])
  }
  // Each delta goes out as it came: nothing is held once the model thinks.
  const stream = new ThinkingStream({ open: true })
  assert.deepEqual(stream.push({ role: 'assistant', reasoning_content: 'Okay' }), { role: 'assistant', reasoning_content: 'Okay' })
  assert.deepEqual(stream.push({ content: 'Hi' }), { content: 'Hi' })
  assert.equal(stream.end(), null)
})

test('stream: no opening tag, the prompt opened the block: the thinking is held, then goes to its field', () => {
  const text = `${THOUGHT}</think>\n\n${ANSWER}`
  for (const pieces of [[text], [THOUGHT, '</think>', '\n\n', ANSWER], letters(text), ['Alright, the user', THOUGHT.slice(17), '</th', 'ink>\n\nHello', ANSWER.slice(5)]]) {
    assert.deepEqual(run(pieces, { open: true }), [['reasoning_content', THOUGHT], ['content', ANSWER]], JSON.stringify(pieces).slice(0, 80))
  }
  // Nothing goes out while it may be thinking, then the answer streams.
  const stream = new ThinkingStream({ open: true })
  assert.equal(stream.push({ role: 'assistant', content: 'Alright, the user said hola.' }), null)
  assert.equal(stream.push({ content: '\n</th' }), null)
  assert.equal(stream.push({ content: 'ink>\n\n' }), null)
  assert.deepEqual(stream.push({ content: 'Hello' }), { role: 'assistant', reasoning_content: 'Alright, the user said hola.\n', content: 'Hello' })
  assert.deepEqual(stream.push({ content: '!' }), { content: '!' })
  assert.equal(stream.end(), null)
})

test('stream: the block closed at once and the model thought on: llama.cpp sends it all as answer text', () => {
  // What b12063 sends for "<think>\n" + "\n</think>\n\nthinking</think>\n\nanswer":
  // an empty block, then everything as content.
  const pieces = [{ reasoning_content: '\n' }, '\n\n', 'Alright, the user', ' said hola.\n', '</think>', '\n\n', 'Hello', '!']
  assert.deepEqual(run(pieces, { open: true }), [['reasoning_content', '\nAlright, the user said hola.\n'], ['content', 'Hello!']])
})

test('stream: no tags at all: an answer is the answer, held whole only when the prompt opened a block', () => {
  assert.deepEqual(run(['Hel', 'lo', '!']), [['content', 'Hello!']])
  assert.deepEqual(run(['\n\n', 'Hel', 'lo', '!']), [['content', '\n\nHello!']])
  // Not held: each piece goes out as it comes.
  const plain = new ThinkingStream()
  assert.deepEqual(plain.push({ role: 'assistant', content: 'Hel' }), { role: 'assistant', content: 'Hel' })
  assert.deepEqual(plain.push({ content: 'lo' }), { content: 'lo' })
  // Held: it may still turn out to be thinking.
  const held = new ThinkingStream({ open: true })
  assert.equal(held.push({ role: 'assistant', content: 'Hel' }), null)
  assert.equal(held.push({ content: 'lo!' }), null)
  assert.deepEqual(held.end('stop'), { role: 'assistant', content: 'Hello!' })
  // Cut off at the length limit before any closing tag: a model that thinks
  // first never got to the end of its thinking.
  assert.deepEqual(run(['Alright, the user', ' said hola. I will'], { open: true }, 'length'), [['reasoning_content', 'Alright, the user said hola. I will']])
  assert.deepEqual(run(['\n\n', 'Alright'], { open: true }, 'length'), [['reasoning_content', 'Alright']])
  // A model that does not think first was answering.
  assert.deepEqual(run(['Hel', 'lo'], {}, 'length'), [['content', 'Hello']])
})

test('stream: thinking only', () => {
  assert.deepEqual(run([{ reasoning_content: 'Okay, ' }, { reasoning_content: 'still thinking' }], { open: true }, 'length'), [['reasoning_content', 'Okay, still thinking']])
  assert.deepEqual(run(['<think>', 'still ', 'thinking'], {}, 'length'), [['reasoning_content', 'still thinking']])
  assert.deepEqual(run(letters('<think>still thinking'), { open: true }, 'length'), [['reasoning_content', 'still thinking']])
  // Text, a closing tag and nothing after it: cut off, it was thinking;
  // ended by the model, it was its answer.
  assert.deepEqual(run(['plan plan', '\n</think>'], { open: true }, 'length'), [['reasoning_content', 'plan plan\n']])
  assert.deepEqual(run(['NONE', '\n</think>'], { open: true }, 'stop'), [['content', 'NONE\n']])
})

test('stream: thinking between its tags in the answer text goes to its field, however it is cut', () => {
  const text = `<think>${THOUGHT}</think>\n\n${ANSWER}`
  for (const open of [false, true]) {
    for (const pieces of [[text], ['<thi', `nk>${THOUGHT}`, '</think>', `\n\n${ANSWER}`], letters(text), ['\n', '<think>', THOUGHT, '</thin', 'k>', ANSWER]]) {
      assert.deepEqual(run(pieces, { open }), [['reasoning_content', THOUGHT], ['content', ANSWER]], JSON.stringify(pieces).slice(0, 80))
    }
  }
  // A line that ends in CR LF, cut between the two.
  assert.deepEqual(run(['plan </think>', '\r', '\nAnswer'], { open: true }), [['reasoning_content', 'plan '], ['content', 'Answer']])
  // The thinking streams as it comes.
  const stream = new ThinkingStream()
  assert.equal(stream.push({ content: '<think>' }), null)
  assert.deepEqual(stream.push({ content: 'plan ' }), { reasoning_content: 'plan ' })
  assert.deepEqual(stream.push({ content: 'more</think>\n\nHi' }), { reasoning_content: 'more', content: 'Hi' })
})

test('stream: tags inside code are left alone, cut anywhere', () => {
  const texts = [
    'Close the block with `</think>` and go on.',
    'The model writes:\n\n```\n<think>\nplan\n</think>\nanswer\n```\n\nand that is all.',
    'Use ``</think>`` in a span.\n\n~~~\n[/THINK]\n~~~\n',
    'The tag <think> opens the block, </b> closes bold, and < is less than.',
    'DeepSeek R1 thinks between <think> and </think> tags, and ends with </think> then answers.'
  ]
  for (const text of texts) {
    for (const pieces of [[text], letters(text), text.match(/[\s\S]{1,3}/g), text.match(/[\s\S]{1,7}/g)]) {
      assert.deepEqual(run(pieces), [['content', text]], JSON.stringify(text))
      assert.deepEqual(run(pieces, { open: true }), [['content', text]], JSON.stringify(text))
    }
  }
})

test('stream: a closing tag after the answer began stays in the text, for whoever keeps the whole answer', () => {
  // Nothing said the model thinks first, so its first words went out.
  const out = run(['Alright, the user', ' said hola.\n', '</think>', '\n\nHello!'])
  assert.deepEqual(out, [['content', 'Alright, the user said hola.\n</think>\n\nHello!']])
  // The whole answer is split right all the same.
  assert.deepEqual(splitThinking(out[0][1]), { thinking: 'Alright, the user said hola.', answer: 'Hello!' })
})

test('stream: what is not text passes through, and the role goes with the first words', () => {
  const stream = new ThinkingStream({ open: true })
  const call = { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }
  assert.deepEqual(stream.push(call), call)
  assert.equal(stream.push(null), null)
  assert.equal(stream.push({}), null)
  assert.equal(stream.push({ role: 'assistant' }), null)
  assert.deepEqual(stream.push({ reasoning_content: 'Okay' }), { role: 'assistant', reasoning_content: 'Okay' })
})

test('stream: long input costs one pass', () => {
  const started = Date.now()
  const long = ('<'.repeat(50) + ' text `code` </thin ').repeat(4000)
  assert.equal(run(long.match(/[\s\S]{1,5}/g))[0][1], long)
  assert.equal(splitThinking(long + '\n</think>ok').answer, 'ok')
  assert.ok(Date.now() - started < 3000)
})

test('held text goes out in pieces another device takes whole', () => {
  // A device that asked takes at most 64 KiB of text in one delta.
  assert.ok(MAX_DELTA_TEXT <= 64 * 1024)
  const small = { role: 'assistant', content: 'Hello' }
  assert.deepEqual(deltaPieces(small), [small])
  assert.deepEqual(deltaPieces(null), [])
  const thinking = 'a'.repeat(40000)
  const answer = 'b'.repeat(20000)
  const pieces = deltaPieces({ role: 'assistant', reasoning_content: thinking, content: answer })
  assert.ok(pieces.every((piece) => (piece.reasoning_content || piece.content).length <= MAX_DELTA_TEXT))
  assert.equal(pieces[0].role, 'assistant')
  assert.ok(pieces.slice(1).every((piece) => !('role' in piece)))
  // The thinking first, then the answer, nothing lost.
  assert.equal(pieces.map((piece) => piece.reasoning_content || '').join(''), thinking)
  assert.equal(pieces.map((piece) => piece.content || '').join(''), answer)
  assert.ok(pieces.findIndex((piece) => piece.content) > pieces.findLastIndex((piece) => piece.reasoning_content))
  // Never cut inside a character.
  const emoji = '😀'.repeat(20)
  const cut = deltaPieces({ content: emoji }, 5)
  assert.equal(cut.map((piece) => piece.content).join(''), emoji)
  assert.ok(cut.every((piece) => !/[\ud800-\udbff]$/.test(piece.content)))
  // A whole answer held and released by the stream comes out the same way.
  const stream = new ThinkingStream({ open: true })
  assert.equal(stream.push({ content: thinking + '\n</think>\n' }), null)
  const out = deltaPieces(stream.push({ content: 'Hi' }))
  assert.ok(out.length > 1)
  assert.equal(out.map((piece) => piece.reasoning_content || '').join(''), thinking + '\n')
  assert.equal(out.at(-1).content, 'Hi')
})

test('search queries are never read out of thinking', () => {
  const question = 'hola'
  // Cut off while it thought, the block open or opened by the prompt: no
  // line of the thinking is a query, so the question itself is searched.
  assert.deepEqual(parseQueries('<think>\nThe user says hola\nGreeting in Spanish', question), [question])
  assert.deepEqual(parseQueries('<think>\nThe user says hola\nGreeting in Spanish', question, { strict: true }), [])
  // Thinking with no opening tag, then the reply.
  assert.deepEqual(parseQueries('The user says hola\nGreeting in Spanish\n</think>\n\nNONE', question), [])
  assert.deepEqual(parseQueries('It is a fact question\nSearch helps\n</think>\n\nexample bridge opening year', 'when did the example bridge open'), ['example bridge opening year'])
  assert.deepEqual(parseQueries('<think>plan</think>\ncheetah top speed', 'how fast is a cheetah'), ['cheetah top speed'])
  // A reply the model closed a block after, again and again.
  assert.deepEqual(parseQueries('\n\nNONE\n</think>\n\nNONE\n</think>', question), [])
  assert.deepEqual(parseQueries('\n\nTesla Model 3 range\n</think>\n\nTesla Model 3 range\n</think>', 'tesla model 3 range'), ['Tesla Model 3 range'])
})
