import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanChatBody, cleanCompletionBody, BodyError, pictureSize, MAX_PIXELS, MAX_REQUEST_PIXELS } from '../lib/body.js'
import { pngBytes, jpegBytes, gifBytes, dataUrl, PNG_URL } from './helpers/pictures.js'

const MiB = 1024 * 1024
const PNG = PNG_URL

function refused (fn, message) {
  assert.throws(fn, (err) => err instanceof BodyError && err.code === 'ERR_BAD_REQUEST' && message.test(err.message))
}

function chat (extra = {}, messages = [{ role: 'user', content: 'Hi' }]) {
  return { messages, ...extra }
}

test('only known fields pass, at every level', () => {
  const out = cleanChatBody({
    model: 'qwen3.5:0.8b',
    stream: true,
    messages: [
      { role: 'system', content: 'Be brief.', cache_control: { type: 'ephemeral' } },
      { role: 'user', content: 'Hi', name: 'akhilesh', images: ['x'] }
    ],
    temperature: 0.5,
    // llama-server options a peer must not reach.
    slot_id: 3,
    id_slot: 3,
    lora: [{ id: 0, scale: 1 }],
    n_probs: 10,
    cache_prompt: false,
    grammar: 'root ::= "x"',
    json_schema: { type: 'object' },
    samplers: ['dry'],
    n_predict: 100000,
    t_max_predict_ms: 1e9,
    logit_bias: { 1: 100 },
    n: 4
  })
  assert.deepEqual(out, {
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi', name: 'akhilesh' }
    ],
    max_tokens: 32768,
    temperature: 0.5
  })
})

test('the request must be a chat with messages in known roles', () => {
  for (const body of [null, 'hi', [], 42]) refused(() => cleanChatBody(body), /must be an object/)
  refused(() => cleanChatBody({}), /needs messages/)
  refused(() => cleanChatBody({ messages: [] }), /needs messages/)
  refused(() => cleanChatBody({ messages: 'Hi' }), /needs messages/)
  refused(() => cleanChatBody(chat({}, Array.from({ length: 513 }, () => ({ role: 'user', content: 'x' })))), /Too many messages/)
  assert.equal(cleanChatBody(chat({}, Array.from({ length: 512 }, () => ({ role: 'user', content: 'x' })))).messages.length, 512)
  for (const role of ['root', 'System', 'function', '', undefined]) {
    refused(() => cleanChatBody(chat({}, [{ role, content: 'x' }])), /needs a role/)
  }
  refused(() => cleanChatBody(chat({}, ['Hi'])), /needs a role/)
  refused(() => cleanChatBody(chat({}, [null])), /needs a role/)
  // "developer" is what newer clients call the system prompt.
  assert.deepEqual(cleanChatBody(chat({}, [{ role: 'developer', content: 'Rules' }])).messages, [{ role: 'system', content: 'Rules' }])
})

test('content is text or parts, with images inline only', () => {
  const parts = [
    { type: 'text', text: 'What is this?' },
    { type: 'image_url', image_url: { url: PNG, detail: 'high' } },
    { type: 'input_audio', input_audio: { data: 'x', format: 'wav' } },
    { type: 'text', text: 42 },
    'loose text'
  ]
  const out = cleanChatBody(chat({}, [{ role: 'user', content: parts }]))
  assert.deepEqual(out.messages[0].content, [
    { type: 'text', text: 'What is this?' },
    { type: 'image_url', image_url: { url: PNG } }
  ])
  // A URL would make the other device fetch it.
  for (const url of ['https://example.com/cat.png', 'http://127.0.0.1:8080/admin', 'file:///etc/passwd', 'data:text/html;base64,PGgxPg==', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png,raw', PNG + '\n']) {
    refused(() => cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }])), /inline PNG, JPEG or GIF/)
  }
  // Padding in the middle, where two readers could decode two pictures.
  for (const url of [PNG.replace(';base64,', ';base64,iVBO=='), PNG + '=' + PNG.slice(22), PNG.replace(/=*$/, '===')]) {
    refused(() => cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }])), /inline PNG, JPEG or GIF/)
  }
  // WebP, which llama.cpp does not read, is refused before any model loads.
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,UklGR' } }] }])), /inline PNG, JPEG or GIF/)
  for (const [type, bytes] of [['jpeg', jpegBytes(640, 480)], ['jpg', jpegBytes(640, 480)], ['gif', gifBytes(320, 200)]]) {
    const url = dataUrl(bytes, type)
    assert.equal(cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }])).messages[0].content[0].image_url.url, url)
  }
  const big = dataUrl(pngBytes(1, 1, { pad: 9 * MiB }))
  assert.ok(big.length > 12 * MiB)
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'image_url', image_url: { url: big } }] }])), /inline/)
  // No content is empty text; anything else is refused.
  assert.equal(cleanChatBody(chat({}, [{ role: 'assistant', content: null }])).messages[0].content, '')
  assert.equal(cleanChatBody(chat({}, [{ role: 'user' }])).messages[0].content, '')
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: { text: 'x' } }])), /text or a list of parts/)
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: 42 }])), /text or a list of parts/)
  // At most 256 parts are read: a message may carry many pictures or files.
  const many = Array.from({ length: 300 }, (_, i) => ({ type: 'text', text: String(i) }))
  const read = cleanChatBody(chat({}, [{ role: 'user', content: many }])).messages[0].content
  assert.equal(read.length, 256)
  assert.equal(read[255].text, '255')
  const pictures = Array.from({ length: 200 }, () => ({ type: 'image_url', image_url: { url: PNG } }))
  assert.equal(cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'text', text: 'Compare these' }, ...pictures] }])).messages[0].content.length, 201)
  // Many parts still fit the request's whole budget, or are refused.
  const heavy = Array.from({ length: 100 }, () => ({ type: 'image_url', image_url: { url: dataUrl(pngBytes(1, 1, { pad: 225 * 1024 })) } }))
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: heavy }])), /The request is too large/)
})

test('an image is what its bytes say, of a size a device can hold once decoded', () => {
  const picture = (url) => chat({}, [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url } }] }])
  const passes = (url) => assert.equal(cleanChatBody(picture(url)).messages[0].content[1].image_url.url, url)
  // The largest that pass: a phone's 50 megapixel photo, 64 megapixels.
  passes(dataUrl(jpegBytes(8160, 6120), 'jpeg'))
  passes(dataUrl(pngBytes(8000, 8000, { whole: false })))
  passes(dataUrl(gifBytes(8000, 8000), 'gif'))
  assert.equal(MAX_PIXELS, 64_000_000)
  // A small file that says it is huge: llama.cpp would decode all of it
  // before it made it the size the model reads. 140 KB of PNG that said
  // 12000 x 12000 took 1.5 GB there.
  const bomb = pngBytes(12000, 12000, { whole: false })
  assert.ok(bomb.length < 1024)
  for (const url of [
    dataUrl(bomb),
    dataUrl(pngBytes(8001, 8000, { whole: false })),
    dataUrl(pngBytes(2 ** 31 - 1, 2 ** 31 - 1, { whole: false })),
    dataUrl(jpegBytes(65535, 65535), 'jpeg'),
    dataUrl(jpegBytes(9000, 9000, { sof: 0xc2 }), 'jpeg'),
    dataUrl(gifBytes(65535, 65535), 'gif'),
    dataUrl(gifBytes(20000, 4000, 'GIF87a'), 'gif')
  ]) refused(() => cleanChatBody(picture(url)), /An image is too large: at most 64 megapixels/)
  // Many that each pass, too many together.
  const eight = dataUrl(pngBytes(8000, 8000, { whole: false }))
  const some = (n) => chat({}, [{ role: 'user', content: Array.from({ length: n }, () => ({ type: 'image_url', image_url: { url: eight } })) }])
  assert.equal(cleanChatBody(some(4)).messages[0].content.length, 4)
  assert.equal(MAX_REQUEST_PIXELS, 4 * 8000 * 8000)
  refused(() => cleanChatBody(some(5)), /The images are too large together: at most 256 megapixels/)
  // Across messages too.
  refused(() => cleanChatBody(chat({}, [...some(3).messages, ...some(2).messages])), /too large together/)

  // Not a picture llama.cpp is given at all, whatever its name says: other
  // kinds its reader would decode (a BMP, a Photoshop file, a TGA, sound),
  // and ones cut short or made up.
  const not = [
    Buffer.from('BM' + '\0'.repeat(60), 'latin1'),
    Buffer.from('8BPS\0\x01' + '\0'.repeat(40), 'latin1'),
    Buffer.from('RIFF\x24\0\0\0WAVEfmt ', 'latin1'),
    Buffer.from('P6\n20000 20000\n255\n', 'latin1'),
    Buffer.alloc(64),
    Buffer.from('not a picture at all'),
    Buffer.from('iVBORw0KGgo=', 'base64'),
    pngBytes(4, 4).subarray(0, 20),
    Buffer.concat([pngBytes(4, 4).subarray(0, 8), pngBytes(4, 4).subarray(33)]),
    jpegBytes(4, 4).subarray(0, 22),
    Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 1, 2, 3, 4, 5, 6]),
    Buffer.from('GIF89a\x01', 'latin1')
  ]
  for (const bytes of not) {
    for (const type of ['png', 'jpeg', 'gif']) refused(() => cleanChatBody(picture(dataUrl(bytes, type))), /An image is not a PNG, JPEG or GIF that can be read/)
  }
})

test('pictureSize reads a size as llama.cpp does', () => {
  assert.deepEqual(pictureSize(pngBytes(640, 480)), { width: 640, height: 480 })
  assert.deepEqual(pictureSize(gifBytes(320, 200)), { width: 320, height: 200 })
  assert.deepEqual(pictureSize(gifBytes(1, 2, 'GIF87a')), { width: 1, height: 2 })
  assert.deepEqual(pictureSize(jpegBytes(640, 480)), { width: 640, height: 480 })
  // Extended and progressive JPEGs, and one with tables, a comment, fill
  // bytes before a marker and bytes left over after a segment.
  assert.deepEqual(pictureSize(jpegBytes(3, 4, { sof: 0xc1 })), { width: 3, height: 4 })
  assert.deepEqual(pictureSize(jpegBytes(3, 4, { sof: 0xc2 })), { width: 3, height: 4 })
  const before = [[0xff, 0xdb, 0x00, 0x04, 1, 2], [0xff, 0xfe, 0x00, 0x05, 0x68, 0x69, 0x21], [9, 9, 9], [0xff, 0xff, 0xff, 0xc4, 0x00, 0x03, 7], [0xff, 0xdd, 0x00, 0x04, 0, 0], [0xff, 0xef, 0x00, 0x02]]
  assert.deepEqual(pictureSize(jpegBytes(640, 480, { before })), { width: 640, height: 480 })
  // Apple's PNGs have a chunk before the header.
  const apple = pngBytes(30, 20)
  const cgbi = Buffer.from([0, 0, 0, 4, 0x43, 0x67, 0x42, 0x49, 1, 2, 3, 4, 0, 0, 0, 0])
  assert.deepEqual(pictureSize(Buffer.concat([apple.subarray(0, 8), cgbi, apple.subarray(8)])), { width: 30, height: 20 })
  // What llama.cpp's reader refuses is no picture here either: a JPEG whose
  // frame comes after its scan, of another kind (lossless, 12 bits), with
  // no size, or with a segment that says less than its own length.
  for (const bytes of [
    jpegBytes(4, 4, { before: [[0xff, 0xda, 0x00, 0x02]] }),
    jpegBytes(4, 4, { sof: 0xc3 }),
    jpegBytes(4, 4, { sof: 0xc9 }),
    jpegBytes(0, 4),
    jpegBytes(4, 0),
    jpegBytes(4, 4, { before: [[0xff, 0xe1, 0x00, 0x01]] }),
    Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xc0, 0x00, 0x0b, 8, 0, 4, 0, 4, 1, 1, 0x11, 0]),
    Buffer.from([0xd8, 0xff]),
    Buffer.from([0xff, 0xd8]),
    Buffer.alloc(0)
  ]) assert.equal(pictureSize(bytes), null)
  assert.equal(pictureSize(null), null)
  // Random bytes after each kind's first ones never throw, and never read
  // past the end.
  let seed = 5
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648)
  for (const start of [pngBytes(2, 2).subarray(0, 8), Buffer.from('GIF89a', 'latin1'), Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd8, 0xff, 0xe0])]) {
    for (let i = 0; i < 2000; i++) {
      const tail = Buffer.from(Array.from({ length: next() % 40 }, () => [0xff, 0x00, 0xc0, 0xd8, 0xe0, 0xdb, next() % 256][next() % 7]))
      const size = pictureSize(Buffer.concat([start, tail]))
      assert.ok(size === null || (Number.isInteger(size.width) && Number.isInteger(size.height) && size.width >= 0 && size.height >= 0))
    }
  }
})

test('text is bounded per message and for the whole request', () => {
  const long = 'x'.repeat(MiB + 1)
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: long }])), /too long/)
  refused(() => cleanChatBody(chat({}, [{ role: 'user', content: [{ type: 'text', text: long }] }])), /too long/)
  const full = 'x'.repeat(MiB)
  assert.equal(cleanChatBody(chat({}, [{ role: 'user', content: full }])).messages[0].content.length, MiB)
  // 25 messages of 1 MiB are more than one request may carry.
  refused(() => cleanChatBody(chat({}, Array.from({ length: 25 }, () => ({ role: 'user', content: full })))), /request is too large/)
  assert.equal(cleanChatBody(chat({}, Array.from({ length: 24 }, () => ({ role: 'user', content: full })))).messages.length, 24)
  refused(() => cleanCompletionBody({ prompt: long }), /prompt is too long/)
})

test('max_tokens is clamped to what the device allows', () => {
  const max = (body, limits) => cleanChatBody(chat(body), limits).max_tokens
  assert.equal(max({}), 32768)
  assert.equal(max({ max_tokens: 100 }), 100)
  assert.equal(max({ max_tokens: 1e9 }), 32768)
  assert.equal(max({ max_completion_tokens: 50 }), 50)
  assert.equal(max({ max_tokens: 70, max_completion_tokens: 50 }), 70)
  assert.equal(max({ max_tokens: 100 }, { maxTokens: 64 }), 64)
  // Unset, 0, -1 and junk get the default the device sets.
  for (const asked of [undefined, 0, -1, 1.5, '100', null]) {
    assert.equal(max({ max_tokens: asked }, { maxTokens: 4096, defaultMaxTokens: 2048 }), 2048, String(asked))
  }
  assert.equal(max({}, { maxTokens: 1024, defaultMaxTokens: 2048 }), 1024)
  // Limits that make no sense keep the built-in ones.
  assert.equal(max({ max_tokens: 1e9 }, { maxTokens: -5, defaultMaxTokens: 'x' }), 32768)
  assert.equal(cleanCompletionBody({ prompt: 'x', max_tokens: 1e9 }, { maxTokens: 512 }).max_tokens, 512)
})

test('sampling settings are clamped, and junk is dropped', () => {
  const out = cleanChatBody(chat({
    temperature: 9,
    top_p: -1,
    top_k: 5000,
    min_p: 0.05,
    presence_penalty: -3,
    frequency_penalty: 3,
    repeat_penalty: 1.1,
    seed: 2 ** 40
  }))
  assert.deepEqual(out, {
    messages: [{ role: 'user', content: 'Hi' }],
    max_tokens: 32768,
    temperature: 2,
    top_p: 0,
    top_k: 1000,
    min_p: 0.05,
    presence_penalty: -2,
    frequency_penalty: 2,
    repeat_penalty: 1.1,
    seed: 2 ** 31 - 1
  })
  const junk = cleanChatBody(chat({ temperature: '0.5', top_p: NaN, top_k: 1.5, seed: Infinity, min_p: null }))
  assert.deepEqual(Object.keys(junk), ['messages', 'max_tokens'])
})

test('stop strings: at most 8, none empty, each short', () => {
  assert.deepEqual(cleanChatBody(chat({ stop: '</s>' })).stop, ['</s>'])
  const stop = cleanChatBody(chat({ stop: ['', 'a', 42, 'b'.repeat(100), ...'cdefghijk'] })).stop
  assert.deepEqual(stop, ['a', 'b'.repeat(64), 'c', 'd', 'e', 'f', 'g', 'h'])
  // An empty stop string would end every reply at once.
  assert.equal(Object.hasOwn(cleanChatBody(chat({ stop: '' })), 'stop'), false)
  assert.equal(Object.hasOwn(cleanChatBody(chat({ stop: { a: 1 } })), 'stop'), false)
})

function weather (extra = {}) {
  return { type: 'function', function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } } }, ...extra } }
}

test('tools: function name, description, parameters and strict only', () => {
  const out = cleanChatBody(chat({
    tools: [
      weather({ strict: true, handler: '/bin/sh', examples: [1] }),
      { type: 'code_interpreter' },
      { type: 'function', function: { name: '' } },
      { type: 'function', function: { name: 'n'.repeat(200), parameters: 'any' } },
      'tool'
    ],
    tool_choice: 'required',
    parallel_tool_calls: false
  }))
  assert.deepEqual(out.tools, [
    { type: 'function', function: { name: 'get_weather', description: 'Weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } } }, strict: true } },
    { type: 'function', function: { name: 'n'.repeat(128) } }
  ])
  assert.equal(out.tool_choice, 'required')
  assert.equal(out.parallel_tool_calls, false)
  // Tool choices llama-server knows.
  const choice = (value) => cleanChatBody(chat({ tools: [weather()], tool_choice: value })).tool_choice
  assert.equal(choice('auto'), 'auto')
  assert.equal(choice('none'), 'none')
  assert.deepEqual(choice({ type: 'function', function: { name: 'get_weather', extra: 1 } }), { type: 'function', function: { name: 'get_weather' } })
  assert.equal(choice('always'), undefined)
  assert.equal(choice({ type: 'function' }), undefined)
  // No usable tool: no tools and no tool choice.
  const none = cleanChatBody(chat({ tools: [{ type: 'retrieval' }], tool_choice: 'required', parallel_tool_calls: true }))
  assert.deepEqual(Object.keys(none), ['messages', 'max_tokens'])
  assert.deepEqual(Object.keys(cleanChatBody(chat({ tools: [], tool_choice: 'auto' }))), ['messages', 'max_tokens'])
})

test('tools are bounded in number, size and depth', () => {
  const named = (i) => weather({ name: 'get_weather_' + i })
  refused(() => cleanChatBody(chat({ tools: Array.from({ length: 65 }, (_, i) => named(i)) })), /Too many tools/)
  assert.equal(cleanChatBody(chat({ tools: Array.from({ length: 64 }, (_, i) => named(i)) })).tools.length, 64)
  refused(() => cleanChatBody(chat({ tools: [weather({ description: 'x'.repeat(128 * 1024) })] })), /tools are too large/)
  let deep = { type: 'string' }
  for (let i = 0; i < 40; i++) deep = { type: 'object', properties: { a: deep } }
  refused(() => cleanChatBody(chat({ tools: [weather({ parameters: deep })] })), /nested too deeply/)
  // Real schemas nest a few levels.
  let ok = { type: 'string' }
  for (let i = 0; i < 6; i++) ok = { type: 'object', properties: { a: ok } }
  assert.deepEqual(cleanChatBody(chat({ tools: [weather({ parameters: ok })] })).tools[0].function.parameters, ok)
})

test('assistant tool calls keep their shape, bounded', () => {
  const calls = [
    { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Pune"}' }, index: 0 },
    // Some clients send the arguments as an object.
    { id: 'call_2', function: { name: 'now', arguments: { tz: 'IST' } } },
    { id: 'x'.repeat(200), function: { name: 'n'.repeat(200), arguments: 'a'.repeat(300 * 1024) } },
    { function: { name: 'bad', arguments: 42 } },
    { id: 'no-function' },
    null
  ]
  const out = cleanChatBody(chat({}, [
    { role: 'user', content: 'Weather?' },
    { role: 'assistant', content: '', tool_calls: calls, reasoning_content: 'Look it up' },
    { role: 'tool', tool_call_id: 'call_1', content: '{"temp":21}', tool_calls: calls }
  ]))
  const [, assistant, tool] = out.messages
  assert.deepEqual(assistant.tool_calls[0], { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Pune"}' } })
  assert.deepEqual(assistant.tool_calls[1], { id: 'call_2', type: 'function', function: { name: 'now', arguments: '{"tz":"IST"}' } })
  assert.equal(assistant.tool_calls[2].id.length, 128)
  assert.equal(assistant.tool_calls[2].function.name.length, 128)
  assert.equal(assistant.tool_calls[2].function.arguments.length, 256 * 1024)
  assert.deepEqual(assistant.tool_calls[3].function, { name: 'bad', arguments: '{}' })
  assert.equal(assistant.tool_calls.length, 4)
  assert.equal(assistant.reasoning_content, 'Look it up')
  // Only the assistant makes calls.
  assert.deepEqual(tool, { role: 'tool', content: '{"temp":21}', tool_call_id: 'call_1' })
  // At most 32 calls in one message.
  const many = Array.from({ length: 40 }, (_, i) => ({ id: String(i), function: { name: 'f', arguments: '{}' } }))
  assert.equal(cleanChatBody(chat({}, [{ role: 'assistant', content: '', tool_calls: many }])).messages[0].tool_calls.length, 32)
  // Arguments nested too deeply become an empty object.
  let deep = 1
  for (let i = 0; i < 40; i++) deep = { a: deep }
  const nested = cleanChatBody(chat({}, [{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'f', arguments: deep } }] }]))
  assert.equal(nested.messages[0].tool_calls[0].function.arguments, '{}')
})

test('response formats: JSON, or a JSON schema of bounded size and depth', () => {
  assert.deepEqual(cleanChatBody(chat({ response_format: { type: 'json_object', schema: { x: 1 } } })).response_format, { type: 'json_object' })
  const schema = { name: 'answer', strict: true, schema: { type: 'object', properties: { ok: { type: 'boolean' } } } }
  assert.deepEqual(cleanChatBody(chat({ response_format: { type: 'json_schema', json_schema: schema } })).response_format, { type: 'json_schema', json_schema: schema })
  // A schema larger than 32 KiB is dropped, not sent on.
  const large = { name: 'big', schema: { type: 'object', description: 'x'.repeat(32 * 1024) } }
  assert.equal(Object.hasOwn(cleanChatBody(chat({ response_format: { type: 'json_schema', json_schema: large } })), 'response_format'), false)
  let deep = { type: 'string' }
  for (let i = 0; i < 40; i++) deep = { type: 'object', properties: { a: deep } }
  refused(() => cleanChatBody(chat({ response_format: { type: 'json_schema', json_schema: { name: 'deep', schema: deep } } })), /nested too deeply/)
  for (const rf of [{ type: 'text' }, { type: 'grammar', grammar: 'root ::= "x"' }, 'json', { type: 'json_schema', json_schema: 'x' }]) {
    assert.equal(Object.hasOwn(cleanChatBody(chat({ response_format: rf })), 'response_format'), false)
  }
})

test('schemas that would make a grammar llama.cpp cannot get through are refused, wherever they come from', () => {
  const asked = (schema) => chat({ response_format: { type: 'json_schema', json_schema: { name: 'x', schema } } })
  const tool = (parameters) => chat({ tools: [weather({ parameters })] })
  // 49 bytes that kept llama-server at 100% CPU for good.
  const freeze = { type: 'string', pattern: '^(a?){1500}a{1500}$' }
  refused(() => cleanChatBody(asked(freeze)), /pattern are not supported/)
  refused(() => cleanCompletionBody({ prompt: 'x', response_format: { type: 'json_schema', json_schema: { schema: freeze } } }), /pattern are not supported/)
  refused(() => cleanChatBody(tool({ type: 'object', properties: { x: freeze } })), /pattern are not supported/)
  // Deep inside, or where only a $ref reaches it, is the same.
  refused(() => cleanChatBody(asked({ $ref: '#/$defs/a', $defs: { a: { anyOf: [{ type: 'integer' }, freeze] } } })), /pattern are not supported/)
  refused(() => cleanChatBody(asked({ $ref: '#/properties/x/enum/0', properties: { x: { enum: [freeze] } } })), /pattern are not supported/)
  refused(() => cleanChatBody(asked({ type: 'object', patternProperties: { '^a': { type: 'string' } } })), /patternProperties are not supported/)
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    refused(() => cleanChatBody(asked({ type: 'array', items: { type: 'string' }, [key]: 257 })), new RegExp(`${key} in a JSON schema is at most 256`))
    refused(() => cleanChatBody(asked({ type: 'string', [key]: 1e9 })), /at most 256/)
    refused(() => cleanChatBody(asked({ type: 'string', [key]: 2.5 })), /at most 256/)
    refused(() => cleanChatBody(asked({ type: 'string', [key]: -1 })), /at most 256/)
  }
  // Every value is one more path for each token to be checked against.
  refused(() => cleanChatBody(asked({ enum: Array.from({ length: 256 }, (_, i) => 'a'.repeat(1 + (i % 64))) })), /response schema is too large/)
  refused(() => cleanChatBody(tool({ type: 'object', properties: Object.fromEntries(Array.from({ length: 130 }, (_, i) => ['p' + i, { type: 'string' }])) })), /parameters are too large/)
  // Two tools of one name.
  refused(() => cleanChatBody(chat({ tools: [weather(), weather()] })), /a name of its own/)

  // What real schemas use still passes: formats, bounds up to 256, a
  // property named "pattern", enums, $defs, nested objects.
  const real = {
    type: 'object',
    properties: {
      pattern: { type: 'string', maxLength: 256 },
      when: { type: 'string', format: 'date-time' },
      id: { type: 'string', format: 'uuid' },
      tags: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 32 }, minItems: 1, maxItems: 16 },
      size: { enum: ['small', 'medium', 'large'] },
      count: { type: 'integer', minimum: 0, maximum: 1000 },
      owner: { $ref: '#/$defs/person' }
    },
    required: ['pattern', 'tags'],
    additionalProperties: false,
    $defs: { person: { type: 'object', properties: { name: { type: 'string' } } } }
  }
  assert.deepEqual(cleanChatBody(asked(real)).response_format.json_schema.schema, real)
  assert.deepEqual(cleanChatBody(tool(real)).tools[0].function.parameters, real)
  assert.deepEqual(cleanChatBody(asked({ enum: Array.from({ length: 200 }, (_, i) => 'v' + i) })).response_format.json_schema.schema.enum.length, 200)
})

test('thinking switches pass only as booleans and known levels', () => {
  assert.deepEqual(cleanChatBody(chat({ chat_template_kwargs: { enable_thinking: false, custom: '{{ evil }}' } })).chat_template_kwargs, { enable_thinking: false })
  assert.equal(Object.hasOwn(cleanChatBody(chat({ chat_template_kwargs: { enable_thinking: 'no' } })), 'chat_template_kwargs'), false)
  assert.equal(cleanChatBody(chat({ reasoning_effort: 'high' })).reasoning_effort, 'high')
  assert.equal(Object.hasOwn(cleanChatBody(chat({ reasoning_effort: 'max' })), 'reasoning_effort'), false)
})

test('completions take a prompt and the same sampling settings', () => {
  assert.deepEqual(cleanCompletionBody({ prompt: 'Once', temperature: 3, stop: '\n', suffix: 'x', echo: true, logprobs: 5, n_probs: 3 }), {
    prompt: 'Once',
    max_tokens: 32768,
    temperature: 2,
    stop: ['\n']
  })
  for (const body of [null, [], 'Once']) refused(() => cleanCompletionBody(body), /must be an object/)
  for (const prompt of [undefined, ['a', 'b'], [1, 2, 3], 42]) refused(() => cleanCompletionBody({ prompt }), /needs a prompt/)
})

test('no request picks how a device guesses tokens ahead: llama-server\'s speculative fields never pass', () => {
  const asked = {
    messages: [{ role: 'user', content: 'hi' }],
    'speculative.n_max': 64,
    'speculative.n_min': 32,
    'speculative.p_min': 0,
    'speculative.types': 'draft-simple',
    speculative: { n_max: 64, types: ['draft-simple'], model: '/etc/passwd' },
    model_draft: '/Users/me/models/big.gguf',
    draft_model: '/Users/me/models/big.gguf',
    'spec-type': 'draft-mtp',
    n_draft: 64
  }
  for (const out of [cleanChatBody(asked), cleanCompletionBody({ ...asked, messages: undefined, prompt: 'hi' })]) {
    assert.deepEqual(Object.keys(out).filter((k) => /spec|draft/i.test(k)), [])
    assert.ok(!JSON.stringify(out).includes('/Users/me'))
  }
})
