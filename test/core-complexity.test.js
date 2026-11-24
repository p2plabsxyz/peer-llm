// How hard a request looks: labelled prompts from a greeting to a proof, in
// English and other languages, what a request needs of a model, and that
// the answer is the same every time and comes in well under a millisecond,
// from the first one.

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { assessRequest } from '../lib/complexity.js'
import { DEV } from './fixtures/complexity-dev.js'
import { slowdown } from './helpers/timing.js'

const user = (content) => ({ messages: [{ role: 'user', content }] })
const chat = (body) => assessRequest({ kind: 'chat', body })

// Text of about n words, for long documents.
function words (n, sentence = 'The committee reviewed the quarterly figures and noted that spending on logistics rose while revenue from the northern region fell short of the forecast. ') {
  let out = ''
  while (out.split(/\s+/).length < n) out += sentence
  return out
}

function japanese (chars) {
  const sentence = '委員会は四半期の数字を検討し、物流費が増えた一方で北部地域の売上が予測を下回ったことを指摘した。'
  return sentence.repeat(Math.ceil(chars / sentence.length)).slice(0, chars)
}

const TOOLS = ['read_file', 'write_file', 'run_command', 'search', 'list_files'].map((name) => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: { path: { type: 'string' } } } }
}))

const IMAGE = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }

// [level, body]: what each request must get.
const LABELLED = [
  // 1: greetings, one-line facts, yes/no, short rewrites.
  [1, user('hi')],
  [1, user('Hello!')],
  [1, user('ok')],
  [1, user('thanks, that helped a lot')],
  [1, user('What is the capital of France?')],
  [1, user('Who wrote Pride and Prejudice?')],
  [1, user('Is the sun a star?')],
  [1, user('Can dogs eat grapes?')],
  [1, user("What's 12 times 7?")],
  [1, user('How many days are in a leap year?')],
  [1, user('What time zone is Tokyo in?')],
  [1, user('Define photosynthesis in one sentence.')],
  [1, user('Tell me a joke.')],
  [1, user('Convert 5 miles to kilometers.')],
  [1, user('Is 97 a prime number?')],
  [1, user("Translate 'good morning' into Spanish.")],
  [1, user('Rewrite this more politely: send me the file now')],
  [1, user("Fix the typo: 'teh cat sat on teh mat'")],
  [1, user('Hola, ¿cómo estás?')],
  [1, user('Bonjour !')],
  [1, user('Was ist die Hauptstadt von Deutschland?')],
  [1, user('东京的人口是多少？')],
  [1, user('नमस्ते')],
  [1, user('こんにちは！元気？')],
  [1, user('Привет! Как дела?')],
  [1, user([{ type: 'text', text: 'What is in this picture?' }, IMAGE])],
  // Lists are not code for the semicolons at their ends.
  [1, user('Which of these is cheapest?\n- apples;\n- oranges;\n- pears;')],
  [1, user('Is this clause fair?\n(a) The tenant shall pay rent monthly;\n(b) The landlord shall make repairs;\n(c) Deposits are non-refundable;')],
  // 2: everyday questions, short writing, small code, simple equations.
  [2, user('Explain how a rainbow forms.')],
  [2, user('How do vaccines train the immune system?')],
  [2, user('What are some good ways to improve my sleep?')],
  [2, user('Explain the difference between TCP and UDP.')],
  [2, user('What is the difference between a virus and a bacterium?')],
  [2, user('Write a short email to my landlord asking him to fix the heater this week.')],
  [2, user('Summarize the plot of Hamlet in one paragraph.')],
  [2, user('Give me a recipe for banana bread.')],
  [2, user('List five fun facts about octopuses.')],
  [2, user('Write a haiku about autumn rain.')],
  [2, user('Write a script for a two-minute YouTube video about saving money.')],
  [2, user('Write a Python function that reverses a string.')],
  [2, user('Write a SQL query that returns the top 5 customers by total order value in 2024.')],
  [2, user('Write a bash one-liner that counts the lines in all .js files.')],
  [2, user('Solve for x: 3x + 7 = 22')],
  [2, user('求解方程 x^2 - 5x + 6 = 0')],
  [2, user('Escribe un correo a mi jefe pidiendo el viernes libre. Explica que mi hermana se casa ese día, que ya terminé el informe trimestral y que Marta puede cubrir mis reuniones del viernes por la mañana. Usa un tono formal y cordial, y no pases de ciento veinte palabras en total.')],
  [2, { messages: [{ role: 'user', content: "What's the weather in Paris?" }], tools: TOOLS.slice(0, 1) }],
  // A greeting that starts a request, and an apostrophe, change nothing.
  [2, user('hi, write a regex for emails')],
  [2, user('good morning! write a haiku about the sea')],
  [2, user("Summarize the plot of Hamlet's first act in one paragraph.")],
  [2, user('Design a logo for my bakery.')],
  [2, {
    messages: [
      { role: 'user', content: 'Write a function to merge two sorted arrays in JavaScript.' },
      { role: 'assistant', content: '```js\nfunction merge (a, b) {\n  const out = []\n  let i = 0\n  let j = 0\n  while (i < a.length && j < b.length) out.push(a[i] <= b[j] ? a[i++] : b[j++]);\n  return out.concat(a.slice(i), b.slice(j));\n}\n```' },
      { role: 'user', content: 'Now make it work for k arrays.' }
    ]
  }],
  // 3: real code, debugging, analysis, maths, long documents.
  [3, user('I get this error when I run my script, can you fix it?\n\nTraceback (most recent call last):\n  File "app.py", line 12, in <module>\n    main()\n  File "app.py", line 8, in main\n    total = sum(prices) / len(prices)\nZeroDivisionError: division by zero')],
  [3, user('Write a Python function that parses ISO 8601 durations like P3DT4H30M into seconds. It must handle weeks, reject invalid input with a ValueError, and come with pytest unit tests.')],
  [3, user('Refactor this function to be more readable and add type hints:\n```python\ndef f(a,b):\n  r=[]\n  for i in a:\n    if i in b: r.append(i)\n  return r\n```')],
  [3, user('Compare PostgreSQL and MongoDB for a social media app with 10 million users. Analyze the trade-offs in consistency, scaling and cost, and recommend one.')],
  [3, user('Explain step by step how to compute the eigenvalues of the matrix [[2, 1], [1, 2]].')],
  [3, user('Calculate the integral of x^2 * e^x dx and show your work.')],
  [3, user('Prove that there are infinitely many primes.')],
  [3, user('Beweise, dass es unendlich viele Primzahlen gibt.')],
  [3, user('证明：对任意正整数 n，n^3 - n 能被 6 整除。')],
  [3, user('Почему этот код падает?\n```js\nconst items = null\nitems.forEach(i => console.log(i))\n```\nTypeError: Cannot read properties of null')],
  [3, user('Summarize the following report in five bullet points:\n\n' + words(5000))],
  [3, user('Translate this into Japanese, keeping the formal tone:\n\n' + words(800))],
  [3, user('次の文章を要約してください。\n\n' + japanese(3000))],
  [3, user('Write a compiler for a small Lisp in Python: tokenizer, parser, evaluator with closures and tail calls, plus a REPL and tests.')],
  [3, user('hey, prove sqrt 2 is irrational')],
  // Design work without a line of code.
  [3, user('Design a scalable chat system like WhatsApp.')],
  [3, user('How would you architect a URL shortener that handles 10k requests per second?')],
  [3, {
    messages: [
      { role: 'system', content: 'You are a coding agent working in a repository. ' + words(9000, 'Use the tools to read files, run commands and edit code. Always explain each change before you make it and keep edits small. ') },
      { role: 'user', content: 'Fix the failing test in src/parser.test.js' }
    ],
    tools: TOOLS
  }],
  // 4: proofs with notation, design work, long technical requests.
  [4, user('Prove that for every integer n ≥ 1, the sum 1^3 + 2^3 + ... + n^3 equals (n(n+1)/2)^2.')],
  [4, user('Design a distributed rate limiter for an API gateway that handles 1M requests per second across 50 nodes. Explain the algorithm, the data structures, failure modes and consistency trade-offs, and write the core logic in Go.')],
  [4, user('Implement an LRU cache in Rust with O(1) get and put. Requirements:\n1. It must be thread-safe.\n2. It must support a TTL per entry.\n3. Do not use external crates.\n4. Include unit tests and benchmarks.\nExplain the design choices.')],
  [4, user('Read this contract and identify every clause that conflicts with GDPR, explain why, and propose replacement wording.\n\n' + words(6000, 'The Supplier may share Customer Data with affiliates and partners for any business purpose and retain it indefinitely after termination. '))],
  [4, user('Analyze this service for race conditions and memory leaks, explain the root cause of each, and rewrite it to be thread-safe:\n```go\npackage cache\n\nimport "sync"\n\ntype Cache struct {\n  mu sync.Mutex\n  items map[string][]byte\n}\n\nfunc (c *Cache) Get(k string) []byte {\n  return c.items[k]\n}\n\nfunc (c *Cache) Set(k string, v []byte) {\n  c.mu.Lock()\n  c.items[k] = v\n  c.mu.Unlock()\n}\n```')]
]

function label (body) {
  const last = body.messages.at(-1).content
  const text = typeof last === 'string' ? last : last.map((p) => p.text || '[image]').join(' ')
  return text.replace(/\s+/g, ' ').slice(0, 60)
}

test('each labelled request gets its level', () => {
  assert.ok(LABELLED.length >= 40)
  const wrong = []
  for (const [level, body] of LABELLED) {
    const got = chat(body)
    if (got.level !== level) wrong.push(`${label(body)}: ${got.level}, not ${level} (score ${got.score}, ${got.reasons.join(', ')})`)
  }
  assert.deepEqual(wrong, [])
  // Every level has examples, in English and in other scripts.
  for (const level of [1, 2, 3, 4]) assert.ok(LABELLED.filter(([l]) => l === level).length >= 5, `level ${level}`)
})

// The dev set (test/fixtures/complexity-dev.js): prompts labelled by the
// rubric in every language PeerSky ships, apart from the held-out ones in
// bench/routing.js. The floors are what the rules reach, less a few
// prompts, so a change that loses ground fails here.
test('the dev set gets its levels in every language', () => {
  const languages = ['en', 'es', 'fr', 'de', 'pt', 'it', 'nl', 'pl', 'ru', 'uk', 'tr', 'ar', 'fa', 'ur', 'hi', 'mr', 'bn', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'th', 'vi', 'id']
  assert.ok(DEV.length >= 220)
  for (const lang of languages) {
    for (const level of [1, 2, 3, 4]) assert.ok(DEV.some(([l, g]) => l === level && g === lang), `${lang} at level ${level}`)
  }
  assert.ok(DEV.some(([, g]) => g === 'sa'))
  const english = DEV.filter(([, g]) => g === 'en').length / DEV.length
  assert.ok(english > 0.2 && english < 0.3, `English ${english}`)

  let exact = 0
  let within = 0
  const wrong = []
  const high = []
  for (const [level, lang, body] of DEV) {
    const got = chat(body)
    if (got.level === level) exact++
    else wrong.push(`${lang} ${label(body)}: ${got.level}, not ${level} (score ${got.score}, ${got.reasons.join(', ')})`)
    if (Math.abs(got.level - level) <= 1) within++
    if (level === 1 && got.level > 2) high.push(label(body))
  }
  assert.ok(exact / DEV.length >= 0.97, `exact ${exact} of ${DEV.length}:\n${wrong.join('\n')}`)
  assert.equal(within, DEV.length, wrong.join('\n'))
  // Greetings, facts, sums and short rewrites are most of the traffic: none
  // goes to a model two tiers up.
  assert.deepEqual(high, [])
})

test('reasons say what was seen, in words a person reads', () => {
  const reasons = (content) => chat(user(content)).reasons
  assert.deepEqual(reasons('hi'), ['greeting'])
  assert.deepEqual(reasons('What is the capital of France?'), ['short question'])
  assert.deepEqual(reasons('Is the sun a star?'), ['yes/no question'])
  assert.deepEqual(reasons('Rewrite this more politely: send me the file now'), ['short rewrite'])
  assert.deepEqual(reasons('Explain how a rainbow forms.'), ['open-ended'])
  assert.deepEqual(reasons('Write a Python function that reverses a string.'), ['code'])
  assert.ok(reasons('Fix this:\nTraceback (most recent call last):\n  File "a.py", line 1, in <module>\nKeyError: 3').includes('stack trace'))
  assert.deepEqual(reasons('Summarize this:\n' + words(5000)), ['long document'])
  assert.deepEqual(reasons('Prove that there are infinitely many primes.'), ['proof', 'math'])
  assert.deepEqual(reasons('Solve for x: 3x + 7 = 22'), ['math'])
  // Each reason is listed once, in the order the checks run.
  const many = chat(user('Implement an LRU cache in Rust with O(1) get and put. It must be thread-safe, must support a TTL and must not use external crates. Explain the design.'))
  assert.deepEqual(many.reasons, [...new Set(many.reasons)])
  assert.ok(many.reasons.includes('code') && many.reasons.includes('constraints') && many.reasons.includes('design'))
})

test('a word that only looks like a signal does not count as one', () => {
  // A video script and a class schedule are not code.
  assert.ok(!chat(user('Write a script for a two-minute YouTube video about saving money.')).reasons.includes('code'))
  assert.ok(!chat(user('Make a class schedule for my school.')).reasons.includes('code'))
  // "Show that" is a proof only next to maths; a proof of concept is none.
  assert.ok(!chat(user('Can you show that picture again?')).reasons.includes('proof'))
  assert.ok(!chat(user('Write a proof of concept chat app')).reasons.includes('proof'))
  // Summarizing a book is a question; summarizing text the request brings is a rewrite.
  assert.deepEqual(chat(user('Summarize the plot of Hamlet in one paragraph.')).reasons, ['open-ended'])
  // Bird migration is not a database migration.
  assert.ok(!chat(user('Explain bird migration.')).reasons.includes('design'))
  // A greeting starts the request, it is not the request, short or long.
  const help = chat(user('Hi, can you help me write a cover letter for a software engineering job?'))
  assert.equal(help.level, 2)
  assert.ok(!help.reasons.includes('greeting'))
  assert.deepEqual(chat(user('hi, write a regex for emails')).reasons, ['code'])
  assert.deepEqual(chat(user('hey, prove sqrt 2 is irrational')).reasons, ['proof'])
  // A list whose items end in semicolons, or carry notes in brackets, is
  // not code; a list of code lines is.
  assert.ok(!chat(user('Which of these is cheapest?\n- apples;\n- oranges;\n- pears;')).reasons.includes('code'))
  assert.ok(!chat(user('My shopping list:\n    - milk (2 litres)\n    - eggs (a dozen)\n    - bread (whole wheat)\nWhat can I cook?')).reasons.includes('code'))
  assert.ok(chat(user('Find the bug:\n- const total = items.reduce((a, b) => a + b);\n- if (total > 10) {\n-   return total;\n- }')).reasons.includes('code'))
  // An apostrophe in a word quotes nothing: still a question, not a rewrite.
  assert.deepEqual(chat(user("Can you summarize what's happening in the news?")).reasons, ['open-ended'])
  assert.deepEqual(chat(user("Translate 'good morning' into Spanish.")).reasons, ['short rewrite'])
  // Designing a system is design work; designing a logo is not.
  assert.ok(chat(user('Design a distributed key-value store with strong consistency.')).reasons.includes('design'))
  assert.ok(!chat(user('Design a logo for my bakery.')).reasons.includes('design'))
})

test('the conversation counts: code before a short follow-up, a long chat, a long system prompt', () => {
  const code = '```js\nfunction merge (a, b) {\n  return [...a, ...b].sort();\n}\n```'
  const follow = chat({ messages: [{ role: 'user', content: 'Merge two sorted arrays in JS' }, { role: 'assistant', content: code }, { role: 'user', content: 'Now make it faster.' }] })
  assert.ok(follow.reasons.includes('code'))
  assert.equal(follow.level, 2)
  // Thanks after code is still thanks, but "ok, now..." is more work.
  const thanks = chat({ messages: [{ role: 'user', content: 'Merge two sorted arrays in JS' }, { role: 'assistant', content: code }, { role: 'user', content: 'thanks!' }] })
  assert.deepEqual(thanks.reasons, ['greeting'])
  assert.equal(thanks.level, 1)
  const more = chat({ messages: [{ role: 'user', content: 'Merge two sorted arrays in JS' }, { role: 'assistant', content: code }, { role: 'user', content: 'ok, now make it faster' }] })
  assert.deepEqual(more.reasons, ['code'])
  assert.equal(more.level, 2)
  // A system prompt says what an app is, not what is asked: code words in
  // it do not make every request code.
  const app = chat({ messages: [{ role: 'system', content: 'You are a coding assistant.\n```js\nconst a = 1;\nconst b = 2;\n```' }, { role: 'user', content: 'hello' }] })
  assert.equal(app.level, 1)
  const turns = []
  for (let i = 0; i < 24; i++) turns.push({ role: i % 2 ? 'assistant' : 'user', content: i % 2 ? 'Sure, that sounds nice.' : 'I went to the park today.' })
  const long = chat({ messages: [...turns, { role: 'user', content: 'and what about tomorrow?' }] })
  assert.ok(long.reasons.includes('long conversation'))
  assert.ok(long.score > chat(user('and what about tomorrow?')).score)
  const agent = chat({ messages: [{ role: 'system', content: words(6000) }, { role: 'user', content: 'Fix the failing test in src/parser.test.js' }], tools: TOOLS })
  assert.ok(agent.reasons.includes('long context'))
  assert.ok(agent.reasons.includes('tools'))
  assert.equal(agent.level, 3)
})

test('needs: images, tools, JSON and the context the request takes', () => {
  const plain = chat(user('hi'))
  assert.deepEqual({ ...plain.needs, tokens: 0 }, { vision: false, tools: false, json: false, tokens: 0 })

  const picture = chat(user([{ type: 'text', text: 'What is this?' }, IMAGE]))
  assert.equal(picture.needs.vision, true)
  assert.ok(picture.reasons.includes('images'))
  // Ollama's images field too, for a body the local API has not turned into parts yet.
  assert.equal(chat({ messages: [{ role: 'user', content: 'What is this?', images: ['iVBORw0KGgo='] }] }).needs.vision, true)
  // An image costs tokens.
  assert.ok(picture.needs.tokens > plain.needs.tokens + 500)

  assert.equal(chat({ ...user('What time is it?'), tools: TOOLS }).needs.tools, true)
  assert.equal(chat({ ...user('What time is it?'), tools: TOOLS, tool_choice: 'none' }).needs.tools, false)
  assert.equal(chat({ ...user('What time is it?'), tools: [] }).needs.tools, false)

  assert.equal(chat({ ...user('List three colours'), response_format: { type: 'json_object' } }).needs.json, true)
  const schema = chat({ ...user('List three colours'), response_format: { type: 'json_schema', json_schema: { name: 'c', schema: { type: 'array' } } } })
  assert.equal(schema.needs.json, true)
  assert.ok(schema.reasons.includes('structured output'))
  assert.equal(chat({ ...user('List three colours'), response_format: { type: 'text' } }).needs.json, false)

  // Tokens: the whole conversation, the tools, and room for the reply.
  const short = chat(user('Summarize this.'))
  const doc = chat(user('Summarize this:\n' + words(2000)))
  assert.ok(doc.needs.tokens > short.needs.tokens + 2000)
  const withTools = chat({ ...user('Summarize this.'), tools: TOOLS })
  assert.ok(withTools.needs.tokens > short.needs.tokens + 100)
  // A small max_tokens is all the reply needs; a huge one ("no limit") is
  // not, or every request would need the whole context.
  const small = chat({ ...user('Summarize this.'), max_tokens: 10 })
  const huge = chat({ ...user('Summarize this.'), max_tokens: 1_000_000 })
  assert.ok(small.needs.tokens < short.needs.tokens)
  assert.equal(huge.needs.tokens, short.needs.tokens)
  // Roughly four bytes a token, in any script.
  const english = chat(user('a'.repeat(4000))).needs.tokens
  const cjk = chat(user('字'.repeat(1333))).needs.tokens
  assert.ok(Math.abs(english - cjk) < 50, `${english} ${cjk}`)
})

test('requests ask for more effort and completions count their prompt', () => {
  const base = chat(user('Why is the sky blue?'))
  const high = chat({ ...user('Why is the sky blue?'), reasoning_effort: 'high' })
  assert.ok(high.score > base.score)
  assert.ok(high.reasons.includes('reasoning effort'))

  const code = assessRequest({ kind: 'completion', body: { prompt: 'def fib(n):\n    if n < 2:\n        return n\n    return fib(n - 1) + fib(n - 2)\n\ndef main():' } })
  assert.ok(code.reasons.includes('code'))
  assert.ok(code.level >= 3)
  const story = assessRequest({ kind: 'completion', body: { prompt: 'Once upon a time' } })
  assert.equal(story.level, 1)
  assert.equal(story.needs.vision, false)
})

test('any input gets an answer, never an exception', () => {
  const odd = [
    undefined, null, 'chat', 42, {}, { body: null }, { body: 'x' }, { body: { messages: null } },
    { body: { messages: [null, 5, 'x', { role: 'user', content: { a: 1 } }] } },
    { body: { messages: [{ role: 'user', content: [null, { type: 'text', text: 7 }, { type: 'image_url' }] }] } },
    { kind: 'completion', body: { prompt: 5 } },
    { body: { messages: [{ role: 'user', content: 'hi' }], tools: 'all', response_format: 'json', max_tokens: -5 } },
    { body: { messages: [{ role: 'assistant', content: 'last word', tool_calls: [{ function: { name: 'f', arguments: '{}' } }] }] } }
  ]
  for (const input of odd) {
    const got = assessRequest(input)
    assert.ok([1, 2, 3, 4].includes(got.level), JSON.stringify(input))
    assert.ok(Number.isFinite(got.score) && got.score >= 0)
    assert.ok(Array.isArray(got.reasons) && got.reasons.length > 0)
    assert.ok(Number.isInteger(got.needs.tokens) && got.needs.tokens > 0)
  }
  // A body that cannot be turned into JSON still gets a token count.
  const cyclic = { type: 'function', function: { name: 'f' } }
  cyclic.function.self = cyclic
  assert.ok(chat({ ...user('hi'), tools: [cyclic] }).needs.tools)
})

test('the same request always gets the same answer', () => {
  for (const [, body] of LABELLED) {
    const first = chat(body)
    const copy = structuredClone(body)
    assert.deepEqual(chat(copy), first)
    assert.deepEqual(chat(body), first)
  }
  // Nothing in the request is changed.
  const body = user('Write a Python function that reverses a string.')
  const before = structuredClone(body)
  chat(body)
  assert.deepEqual(body, before)
})

// Median milliseconds per call.
function timed (request, runs = 200) {
  for (let i = 0; i < 30; i++) assessRequest(request)
  const times = []
  for (let i = 0; i < runs; i++) {
    const start = process.hrtime.bigint()
    assessRequest(request)
    times.push(Number(process.hrtime.bigint() - start) / 1e6)
  }
  times.sort((a, b) => a - b)
  return times[times.length >> 1]
}

test('a 32 KB prompt takes well under a millisecond, and time grows no faster than its length', () => {
  const block = 'The service reads its settings at start and keeps them in memory; when a request comes in it checks the token, looks up the user and writes an audit line.\n```js\nfunction handle (req, res) {\n  const user = users.get(req.token)\n  if (!user) return res.status(401).end();\n}\n```\nTypeError: Cannot read properties of undefined (reading \'id\')\n    at handle (/srv/app.js:12:9)\n- it must not block\n- it should log errors\n1. x^2 + 3x = 10\n'
  const text = (bytes, piece = block) => {
    let s = 'Please review this and explain the bug step by step, then rewrite it:\n'
    while (s.length < bytes) s += piece
    return s.slice(0, bytes)
  }
  const request = (t) => ({ kind: 'chat', body: { messages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: t }], tools: TOOLS } })

  // Limits grow on a slower or busier computer (helpers/timing.js).
  const slow = slowdown()
  const mixed = timed(request(text(32 * 1024)))
  assert.ok(mixed < 1 * slow, `32 KB of prose and code: ${mixed.toFixed(3)} ms`)
  // Hyphenated words are read once, not again from each word in them.
  for (const piece of ['word ', 'x', '字は', '`a` = b ^ 2\n', 'a-', 'well-known-', '- a;\n']) {
    const ms = timed(request(text(32 * 1024, piece)))
    assert.ok(ms < 1 * slow, `32 KB of ${JSON.stringify(piece)}: ${ms.toFixed(3)} ms`)
  }
  const turns = { kind: 'chat', body: { messages: Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: block.slice(0, 80) })) } }
  assert.ok(timed(turns) < 1 * slow)
  // Lines are what costs. A question and the messages before it, each 32 KB
  // of one-letter lines, are read a few thousand lines deep, no more.
  const letters = 'a\n'.repeat(16 * 1024)
  const thread = { kind: 'chat', body: { messages: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: letters })) } }
  const lined = timed(thread)
  assert.ok(lined < 1 * slow, `six messages of 32 KB in one-letter lines: ${lined.toFixed(3)} ms`)

  // Eight times the text takes far less than 64 times as long: nothing is
  // quadratic. Past 80 KB only the size is counted in full.
  const big = timed(request(text(256 * 1024)))
  assert.ok(big < mixed * 16 + 0.2 * slow, `32 KB ${mixed.toFixed(3)} ms, 256 KB ${big.toFixed(3)} ms`)
  const megabyte = timed(request(text(1024 * 1024)), 30)
  assert.ok(megabyte < 5 * slow, `1 MB: ${megabyte.toFixed(3)} ms`)
})

test('it loads and gives its first answers in milliseconds', () => {
  // In a node of its own, so nothing is loaded or warm yet. The word lists
  // in every language used to take a quarter of a second to load, and as
  // long again on the first request.
  const code = `
    const start = performance.now()
    const { assessRequest } = await import(${JSON.stringify(new URL('../lib/complexity.js', import.meta.url).href)})
    for (const content of ['explica cómo funciona una base de datos, paso a paso', 'Why is the sky blue?', 'اشرح لماذا', '请解释一下']) {
      assessRequest({ kind: 'chat', body: { messages: [{ role: 'user', content }] } })
    }
    console.log(performance.now() - start)
  `
  const ms = Number(execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' }))
  assert.ok(ms < 100 * slowdown(), `loaded and answered four requests in ${ms.toFixed(1)} ms`)
})
