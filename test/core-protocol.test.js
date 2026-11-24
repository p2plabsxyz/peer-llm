import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanMeshName } from '../lib/mesh.js'
import b4a from 'b4a'
import {
  TYPES, MAX_JSON, MAX_RAW, MAX_DEPTH, ProtocolError, encodeFrame, decodeFrame, typeName,
  isId, isKey, isFiniteNumber, cleanString, cleanWaiting, cleanBusyWhy, BUSY_WHY
} from '../lib/protocol.js'

function refused (fn, message, code = 'ERR_PROTOCOL') {
  assert.throws(fn, (err) => err instanceof ProtocolError && err.code === code && (message === undefined || message.test(err.message)))
}

// A frame by hand: type, the length bytes as given, then the JSON and raw.
function frame (type, lengthBytes, json = '', raw = []) {
  return b4a.concat([b4a.from([type, ...lengthBytes]), b4a.from(json), b4a.from(raw)])
}

test('every frame type round trips with its JSON and raw bytes', () => {
  const raw = b4a.from(Array.from({ length: 300 }, (_, i) => i & 0xff))
  for (const type of Object.values(TYPES)) {
    const json = { id: 'a'.repeat(32), n: type, nested: { list: [1, 'two', null, true] }, text: 'h\u00e9llo \u{1f30d}' }
    const out = decodeFrame(encodeFrame(type, json, raw))
    assert.equal(out.type, type)
    assert.deepEqual(out.json, json)
    assert.deepEqual(out.raw, raw)
    assert.equal(typeName(type), Object.keys(TYPES).find((k) => TYPES[k] === type))
  }
})

test('a frame without raw bytes, or with none, decodes with raw null', () => {
  assert.equal(decodeFrame(encodeFrame(TYPES.PING, { seq: 1 })).raw, null)
  assert.equal(decodeFrame(encodeFrame(TYPES.PING, { seq: 1 }, b4a.alloc(0))).raw, null)
  assert.deepEqual(decodeFrame(encodeFrame(TYPES.CANCEL)).json, {})
})

test('the largest allowed JSON and raw payloads round trip', () => {
  // {"s":"..."} is 8 bytes around the string.
  const json = { s: 'x'.repeat(MAX_JSON - 8) }
  const raw = b4a.alloc(MAX_RAW, 7)
  const encoded = encodeFrame(TYPES.ACTIVATION, json, raw)
  assert.equal(encoded.byteLength, 1 + 3 + MAX_JSON + MAX_RAW)
  const out = decodeFrame(encoded)
  assert.equal(out.json.s.length, MAX_JSON - 8)
  assert.equal(out.raw.byteLength, MAX_RAW)
})

test('every length encoding boundary round trips', () => {
  for (const size of [0, 1, 126, 127, 128, 16383, 16384, 100000]) {
    const json = { s: 'y'.repeat(size) }
    assert.equal(decodeFrame(encodeFrame(TYPES.CHUNK, json)).json.s.length, size)
  }
})

test('an unknown type still decodes, so newer peers can add frames', () => {
  const out = decodeFrame(encodeFrame(200, { future: true }))
  assert.equal(out.type, 200)
  assert.equal(typeName(200), null)
})

test('encoding refuses what is not a frame', () => {
  for (const type of [0, -1, 256, 1.5, '2', null, NaN]) refused(() => encodeFrame(type, {}), /Bad frame type/)
  for (const json of [null, [], 'text', 42, true]) refused(() => encodeFrame(TYPES.PING, json), /must be an object/)
  refused(() => encodeFrame(TYPES.PING, { n: 1n }), /not JSON/)
  const cyclic = {}
  cyclic.self = cyclic
  refused(() => encodeFrame(TYPES.PING, cyclic), /not JSON/)
  // An object that serialises to something else is not an object frame.
  refused(() => encodeFrame(TYPES.PING, { toJSON: () => 'text' }), /must be an object/)
  refused(() => encodeFrame(TYPES.PING, { toJSON: () => undefined }), /must be an object/)
  refused(() => encodeFrame(TYPES.TUNNEL_DATA, {}, 'not bytes'), /must be bytes/)
  refused(() => encodeFrame(TYPES.TUNNEL_DATA, {}, [1, 2, 3]), /must be bytes/)
  refused(() => encodeFrame(TYPES.CHUNK, { s: 'x'.repeat(MAX_JSON) }), /too large/, 'ERR_FRAME_TOO_LARGE')
  refused(() => encodeFrame(TYPES.TUNNEL_DATA, {}, b4a.alloc(MAX_RAW + 1)), /too large/, 'ERR_FRAME_TOO_LARGE')
})

test('decoding refuses truncated and malformed frames', () => {
  refused(() => decodeFrame(null), /Truncated/)
  refused(() => decodeFrame('frame'), /Truncated/)
  refused(() => decodeFrame(new ArrayBuffer(8)), /Truncated/)
  refused(() => decodeFrame(b4a.alloc(0)), /Truncated/)
  refused(() => decodeFrame(b4a.from([TYPES.PING])), /Truncated/)
  // Type 0 is never sent.
  refused(() => decodeFrame(frame(0, [2], '{}')), /Bad frame type/)
  // The length runs off the end of the frame.
  refused(() => decodeFrame(frame(TYPES.PING, [0x80])), /Truncated/)
  refused(() => decodeFrame(frame(TYPES.PING, [0x80, 0x80])), /Truncated/)
  // Five continuation bytes: no length is that long.
  refused(() => decodeFrame(frame(TYPES.PING, [0x80, 0x80, 0x80, 0x80, 0x80, 0x01])), /too long/)
  // Zero padded onto a length: one encoding per length.
  refused(() => decodeFrame(frame(TYPES.PING, [0x82, 0x00], '{}')), /not minimal/)
  refused(() => decodeFrame(frame(TYPES.PING, [0x80, 0x00])), /not minimal/)
  // A length larger than any control payload.
  refused(() => decodeFrame(frame(TYPES.PING, [0x81, 0x80, 0x10], '{}')), /too large/, 'ERR_FRAME_TOO_LARGE')
  refused(() => decodeFrame(frame(TYPES.PING, [0xff, 0xff, 0xff, 0x7f], '{}')), /too large/, 'ERR_FRAME_TOO_LARGE')
  // A length longer than the bytes that follow.
  refused(() => decodeFrame(frame(TYPES.PING, [10], '{}')), /Truncated/)
})

test('decoding refuses a control payload that is not a JSON object', () => {
  refused(() => decodeFrame(frame(TYPES.PING, [0])), /not JSON/)
  refused(() => decodeFrame(frame(TYPES.PING, [3], '{"a')), /not JSON/)
  refused(() => decodeFrame(frame(TYPES.PING, [5], 'hello')), /not JSON/)
  refused(() => decodeFrame(frame(TYPES.PING, [3], '\xff\xfe{')), /not JSON/)
  for (const text of ['[]', '"s"', '42', 'null', 'true']) {
    refused(() => decodeFrame(frame(TYPES.PING, [text.length], text)), /must be an object/)
  }
})

test('decoding refuses frames larger than the limits', () => {
  const huge = b4a.alloc(1 + 5 + MAX_JSON + MAX_RAW + 1)
  huge[0] = TYPES.TUNNEL_DATA
  huge[1] = 2
  huge.set(b4a.from('{}'), 2)
  refused(() => decodeFrame(huge), /too large/, 'ERR_FRAME_TOO_LARGE')
  // Small JSON, then more raw bytes than a frame may carry.
  const raw = b4a.concat([frame(TYPES.TUNNEL_DATA, [2], '{}'), b4a.alloc(MAX_RAW + 1)])
  refused(() => decodeFrame(raw), /Binary payload too large/, 'ERR_FRAME_TOO_LARGE')
})

test('JSON nested deeper than any message needs is refused both ways', () => {
  // The frame's own object is the first level.
  const nested = (levels) => '{"a":' + '['.repeat(levels - 1) + ']'.repeat(levels - 1) + '}'
  const ok = nested(MAX_DEPTH)
  assert.equal(JSON.stringify(decodeFrame(frame(TYPES.REQUEST, lengthOf(ok), ok)).json), ok)
  const deep = nested(MAX_DEPTH + 1)
  refused(() => decodeFrame(frame(TYPES.REQUEST, lengthOf(deep), deep)), /nested too deeply/)
  // Far deeper than a stack: refused before anything parses or walks it,
  // with or without a key that takes the slower parse.
  for (const prefix of ['{"x":', '{"__proto__":1,"x":']) {
    const huge = prefix + '['.repeat(100_000) + ']'.repeat(100_000) + '}'
    refused(() => decodeFrame(frame(TYPES.REQUEST, lengthOf(huge), huge)), /nested too deeply/)
  }
  let obj = {}
  for (let i = 0; i < MAX_DEPTH; i++) obj = { a: obj }
  refused(() => encodeFrame(TYPES.REQUEST, obj), /nested too deeply/)
  assert.ok(encodeFrame(TYPES.REQUEST, obj.a))
  // Brackets inside strings are text, escaped quotes included.
  const text = { s: '['.repeat(1000) + '\\"{{{' + '"'.repeat(5), t: '\\' }
  assert.deepEqual(decodeFrame(encodeFrame(TYPES.CHUNK, text)).json, text)
})

function lengthOf (text) {
  const out = []
  let n = Buffer.byteLength(text)
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 0x80)
  }
  out.push(n)
  return out
}

test('a "__proto__" key from a peer never reaches a prototype', () => {
  const text = '{"__proto__":{"polluted":true},"a":{"__proto__":{"x":1},"b":2},"c":[{"__proto__":{}}]}'
  const out = decodeFrame(frame(TYPES.ADVERT, [text.length], text))
  assert.equal(Object.getPrototypeOf(out.json), Object.prototype)
  assert.equal(Object.hasOwn(out.json, '__proto__'), false)
  assert.equal(Object.hasOwn(out.json.a, '__proto__'), false)
  assert.equal(out.json.a.b, 2)
  assert.deepEqual(Object.keys(out.json.c[0]), [])
  // Merging the decoded object leaves every prototype alone.
  const target = Object.assign({}, out.json)
  assert.equal(target.polluted, undefined)
  assert.equal({}.polluted, undefined)
  // Other keys that look special stay ordinary data.
  const other = '{"constructor":{"prototype":1},"prototype":2}'
  assert.deepEqual(decodeFrame(frame(TYPES.ADVERT, [other.length], other)).json, { constructor: { prototype: 1 }, prototype: 2 })
  // The same key spelled with JSON escapes is the same key.
  const escaped = '{"\\u005f_proto__":{"polluted":true},"a":{"_\\u005fpr\\u006fto\\u005f_":{"x":1},"b":2},"s":"\\u0001"}'
  const out2 = decodeFrame(frame(TYPES.ADVERT, [escaped.length], escaped))
  assert.equal(Object.hasOwn(out2.json, '__proto__'), false)
  assert.equal(Object.hasOwn(out2.json.a, '__proto__'), false)
  assert.deepEqual(out2.json, { a: { b: 2 }, s: '\u0001' })
  assert.equal(Object.assign({}, out2.json).polluted, undefined)
  assert.equal(Object.assign({}, out2.json.a).x, undefined)
})

test('ids and keys are lowercase hex of the right length', () => {
  assert.equal(isId('0123456789abcdef0123456789abcdef'), true)
  assert.equal(isId('0123456789ABCDEF0123456789abcdef'), false)
  assert.equal(isId('0123456789abcdef0123456789abcde'), false)
  assert.equal(isId('0123456789abcdef0123456789abcdeg'), false)
  assert.equal(isId(12), false)
  assert.equal(isKey('ab'.repeat(32)), true)
  assert.equal(isKey('ab'.repeat(32) + '\n'), false)
  assert.equal(isKey('ab'.repeat(16)), false)
  assert.equal(isKey(null), false)
})

test('isFiniteNumber checks type and bounds', () => {
  assert.equal(isFiniteNumber(1), true)
  assert.equal(isFiniteNumber(1, 2), false)
  assert.equal(isFiniteNumber(3, 0, 2), false)
  assert.equal(isFiniteNumber(Infinity), false)
  assert.equal(isFiniteNumber(NaN), false)
  assert.equal(isFiniteNumber('1'), false)
})

test('cleanString drops control, separator and bidi characters and cuts at a whole character', () => {
  assert.equal(cleanString('Studio\u0000\u0007\u001b[31m Mac\u007f\u0085', 64), 'Studio[31m Mac')
  assert.equal(cleanString('line\u2028break\u2029here', 64), 'linebreakhere')
  // Right-to-left overrides and isolates could make a name read as another.
  assert.equal(cleanString('evil\u202egnp.exe', 64), 'evilgnp.exe')
  assert.equal(cleanString('a\u202ab\u202bc\u202cd\u202de\u2066f\u2067g\u2068h\u2069i', 64), 'abcdefghi')
  // Ordinary text in any script, emoji and the joiners inside them stay.
  assert.equal(cleanString('Akhilesh\u2019s Mac \u{1f469}\u200d\u{1f4bb} \u0645\u0631\u062d\u0628\u0627', 64), 'Akhilesh\u2019s Mac \u{1f469}\u200d\u{1f4bb} \u0645\u0631\u062d\u0628\u0627')
  assert.equal(cleanString('\u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u2764\ufe0f\u200d\u{1f525}', 64), '\u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u2764\ufe0f\u200d\u{1f525}')
  // Invisible characters a second "Studio" could hide in go, as they do
  // from mesh names: a joiner that joins no emoji included.
  for (const name of ['Studio\u200b', '\u200fStudio', 'Studio\u061c', 'Stu\u2060dio', '\ufeffStudio', 'Stu\u200ddio', 'Stu\u200cdio', 'Stu\u00addio', 'Stu\u200edio', 'Studio\u180e', 'Stu\u206fdio', 'Studio\ufff9', '\u{1f469}\u200d', '\u200d\u{1f469}']) {
    assert.equal(cleanString(name, 64), cleanMeshName(name).replace(/ /g, ''), JSON.stringify(name))
    assert.ok(['Studio', '\u{1f469}'].includes(cleanString(name, 64)), JSON.stringify(name))
  }
  assert.equal(cleanString('abcdef', 3), 'abc')
  // A cut in the middle of an emoji drops the half.
  assert.equal(cleanString('ab\u{1f600}', 3), 'ab')
  assert.equal(cleanString('ab\u{1f600}', 4), 'ab\u{1f600}')
  for (const v of [null, undefined, 42, {}, ['a']]) assert.equal(cleanString(v, 10), '')
})

test('a wait says why only with a reason it knows', () => {
  assert.deepEqual(BUSY_WHY, ['memory', 'slots', 'loading'])
  for (const why of BUSY_WHY) assert.deepEqual(cleanWaiting({ reason: 'busy', ahead: 0, why }), { reason: 'busy', ahead: 0, why })
  // Unknown, of the wrong kind, or from a prototype: left out.
  for (const why of ['hungry', '', 5, null, ['memory'], { memory: true }, '__proto__', 'MEMORY']) {
    assert.deepEqual(cleanWaiting({ reason: 'busy', ahead: 2, why }), { reason: 'busy', ahead: 2 }, JSON.stringify(why))
    assert.equal(cleanBusyWhy(why), null)
  }
  // What it already was stays.
  assert.equal(cleanWaiting(false), false)
  assert.equal(cleanWaiting('soon'), undefined)
  assert.deepEqual(cleanWaiting({ reason: 'later', ahead: -1, devices: [{ name: 'x' }] }), { reason: 'memory', ahead: 0 })
})
