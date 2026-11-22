import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import z32 from 'z32'
import {
  CODE_PREFIX, createSecret, createKeyPair, randomBytes, encodeInvite, decodeInvite, deriveMesh,
  publicTopic, signHello, verifyHello, membershipToken, safeEqual
} from '../lib/secret.js'

// A fixed secret, so the typo checks below are the same on every run.
const SECRET = b4a.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 0xff))

function badCode (fn, message) {
  assert.throws(fn, (err) => err.code === 'ERR_BAD_CODE' && message.test(err.message))
}

// One connection as both ends see it: the Noise handshake hash is the same
// on both sides, each side has its own stream key.
function connection () {
  return { handshakeHash: randomBytes(64), initiator: randomBytes(32), responder: randomBytes(32) }
}

test('an invite code round trips to the same secret', () => {
  for (const secret of [SECRET, createSecret(), b4a.alloc(32), b4a.alloc(32, 0xff)]) {
    const code = encodeInvite(secret)
    assert.ok(code.startsWith(CODE_PREFIX))
    assert.equal(code.length, CODE_PREFIX.length + 55)
    assert.match(code.slice(CODE_PREFIX.length), new RegExp(`^[${z32.ALPHABET}]+$`))
    assert.deepEqual(decodeInvite(code), secret)
  }
})

test('capitals, spaces and line breaks in a code do not matter', () => {
  const code = encodeInvite(SECRET)
  assert.deepEqual(decodeInvite(code.toUpperCase()), SECRET)
  assert.deepEqual(decodeInvite(`  ${code}\n`), SECRET)
  const spaced = code.match(/.{1,5}/g).join(' ')
  assert.deepEqual(decodeInvite(spaced), SECRET)
  assert.deepEqual(decodeInvite(code.slice(0, 20) + '\r\n\t' + code.slice(20)), SECRET)
  // No-break and zero-width spaces, soft hyphens and word joiners from chat
  // apps that wrap a long word.
  for (const c of ['\u00a0', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u3000']) {
    assert.deepEqual(decodeInvite(code.slice(0, 30) + c + code.slice(30) + c), SECRET)
  }
  assert.deepEqual(decodeInvite(code.slice(0, 7).toUpperCase() + code.slice(7)), SECRET)
})

test('a typo anywhere in a code is caught', () => {
  const code = encodeInvite(SECRET)
  const body = code.slice(CODE_PREFIX.length)
  for (let i = 0; i < body.length; i++) {
    // Every other character of the alphabet in this position.
    for (const c of z32.ALPHABET) {
      if (c === body[i]) continue
      const typo = CODE_PREFIX + body.slice(0, i) + c + body.slice(i + 1)
      badCode(() => decodeInvite(typo), /typo/)
    }
  }
  // Characters z32 leaves out, the ones people mix up.
  for (const c of ['0', 'l', 'v', '2', '-', '!']) badCode(() => decodeInvite(code.slice(0, -3) + c + code.slice(-2)), /typo/)
  // Two characters swapped.
  const swapped = CODE_PREFIX + body[1] + body[0] + body.slice(2)
  if (swapped !== code) badCode(() => decodeInvite(swapped), /typo/)
})

test('a code cut short or run long is not complete', () => {
  const code = encodeInvite(SECRET)
  badCode(() => decodeInvite(code.slice(0, -1)), /not complete/)
  badCode(() => decodeInvite(code.slice(0, -8)), /not complete/)
  badCode(() => decodeInvite(code + 'y'), /not complete/)
  badCode(() => decodeInvite(code + 'yyyyyyyy'), /not complete/)
  badCode(() => decodeInvite(CODE_PREFIX), /not complete/)
})

test('anything else is not an AI mesh code', () => {
  const code = encodeInvite(SECRET)
  badCode(() => decodeInvite(''), /not an AI mesh code/)
  badCode(() => decodeInvite('hello'), /not an AI mesh code/)
  badCode(() => decodeInvite('aimesh2' + code.slice(CODE_PREFIX.length)), /not an AI mesh code/)
  badCode(() => decodeInvite(code.slice(CODE_PREFIX.length)), /not an AI mesh code/)
  badCode(() => decodeInvite('hyper://' + code), /not an AI mesh code/)
  // A huge paste is refused before any work on it.
  badCode(() => decodeInvite(code + ' '.repeat(2000)), /not an AI mesh code/)
  for (const v of [null, undefined, 42, SECRET, {}]) assert.throws(() => decodeInvite(v), TypeError)
})

test('only a 32-byte secret makes a code or a mesh', () => {
  for (const v of [b4a.alloc(31), b4a.alloc(33), 'secret', null, undefined, new Array(32).fill(0)]) {
    assert.throws(() => encodeInvite(v), TypeError)
    assert.throws(() => deriveMesh(v), TypeError)
  }
})

test('a mesh derives its topic, token key and id from the secret alone', () => {
  const a = deriveMesh(SECRET)
  const again = deriveMesh(b4a.from(SECRET))
  assert.deepEqual(a, again)
  assert.equal(a.topic.byteLength, 32)
  assert.equal(a.tokenKey.byteLength, 32)
  assert.match(a.id, /^[0-9a-f]{64}$/)
  // None of them is the secret or another of them.
  const all = [SECRET, a.topic, a.tokenKey, b4a.from(a.id, 'hex')].map((b) => b4a.toString(b, 'hex'))
  assert.equal(new Set(all).size, 4)
  const b = deriveMesh(createSecret())
  assert.notDeepEqual(b.topic, a.topic)
  assert.notDeepEqual(b.tokenKey, a.tokenKey)
  assert.notEqual(b.id, a.id)
})

// The values a mesh made under the old name, ai-mesh, got. A change here
// would cut every saved mesh off from its devices and its codes.
test('a mesh saved before the rename keeps its code, topic, id and proofs', () => {
  assert.equal(encodeInvite(SECRET), 'aimesh1bcafk6w9auwohc4axstcx5ytg3pabjqk7hkd1zwdidg9rf3hcgdbmta')
  const mesh = deriveMesh(SECRET)
  assert.equal(b4a.toString(mesh.topic, 'hex'), 'aa8ec42e53a73464226084479e743cb203c1f5b52d81cb0914f2a25bb617525a')
  assert.equal(b4a.toString(mesh.tokenKey, 'hex'), 'd598d29694d12b85f1b80662702cfad10bedbdc98bdc23f6702a57064a3d1784')
  assert.equal(mesh.id, '5ab8f1c90870419a804c314d4e90ced040f990678d64deb2a7f1a4dd808f0890')
  assert.equal(b4a.toString(publicTopic(), 'hex'), '4254092e7584dce7217fd96309c9e3abc7f5cbce1f0e06c4ea7132b552f341fd')
  assert.equal(b4a.toString(publicTopic('home'), 'hex'), 'f5f009db7d337d4430edf5f0811dbb1ed181ba27827fe011789a95458f5510c0')
  const handshakeHash = b4a.alloc(64, 7)
  const streamKey = b4a.alloc(32, 9)
  assert.equal(b4a.toString(membershipToken(mesh.tokenKey, handshakeHash, streamKey), 'hex'), 'fd993cbc3af3ec28f6a03899d7af95ac7dfc476164eda0071fb1338c576c4de9')
  const keyPair = createKeyPair(b4a.alloc(32, 3))
  assert.equal(b4a.toString(signHello(keyPair, handshakeHash, streamKey), 'hex'), '2af68b888b44f901bc4730b89b517eec6502b6bcec2c34980183efac2b50bfefa20c074a50e8b999526b516bdf052b7111224b99a9f6ac94c3ee4a6dcc474504')
})

test('the public topic is fixed, and a named one differs from it', () => {
  assert.deepEqual(publicTopic(), publicTopic(''))
  assert.equal(publicTopic().byteLength, 32)
  assert.notDeepEqual(publicTopic('lab'), publicTopic())
  assert.deepEqual(publicTopic('lab'), publicTopic('lab'))
  assert.notDeepEqual(publicTopic('lab'), deriveMesh(SECRET).topic)
})

test('a hello proves the node key on this connection only', () => {
  const alice = createKeyPair()
  const bob = createKeyPair()
  const one = connection()
  const two = connection()
  // Alice is the initiator; Bob checks her hello against her stream key.
  const sig = signHello(alice, one.handshakeHash, one.initiator)
  assert.equal(sig.byteLength, 64)
  assert.equal(verifyHello(alice.publicKey, sig, one.handshakeHash, one.initiator), true)
  // Replayed on another connection, even from the same stream key.
  assert.equal(verifyHello(alice.publicKey, sig, two.handshakeHash, two.initiator), false)
  assert.equal(verifyHello(alice.publicKey, sig, two.handshakeHash, one.initiator), false)
  // Reflected back at Alice as if the other side had sent it: Alice checks
  // it against the other side's stream key, and it fails.
  assert.equal(verifyHello(alice.publicKey, sig, one.handshakeHash, one.responder), false)
  // Claimed for another node key.
  assert.equal(verifyHello(bob.publicKey, sig, one.handshakeHash, one.initiator), false)
  // A tampered signature.
  const tampered = b4a.from(sig)
  tampered[0] ^= 1
  assert.equal(verifyHello(alice.publicKey, tampered, one.handshakeHash, one.initiator), false)
  // Bob's own hello on the same connection is his, bound to his stream key.
  const bobSig = signHello(bob, one.handshakeHash, one.responder)
  assert.equal(verifyHello(bob.publicKey, bobSig, one.handshakeHash, one.responder), true)
  assert.equal(verifyHello(bob.publicKey, bobSig, one.handshakeHash, one.initiator), false)
})

test('a seeded key pair is the same every time', () => {
  const seed = b4a.alloc(32, 9)
  assert.deepEqual(createKeyPair(seed).publicKey, createKeyPair(seed).publicKey)
  assert.notDeepEqual(createKeyPair().publicKey, createKeyPair().publicKey)
})

test('a malformed hello is refused, never thrown', () => {
  const alice = createKeyPair()
  const one = connection()
  const sig = signHello(alice, one.handshakeHash, one.initiator)
  assert.equal(verifyHello(alice.publicKey.subarray(1), sig, one.handshakeHash, one.initiator), false)
  assert.equal(verifyHello(alice.publicKey, sig.subarray(1), one.handshakeHash, one.initiator), false)
  assert.equal(verifyHello('key', sig, one.handshakeHash, one.initiator), false)
  assert.equal(verifyHello(alice.publicKey, 'sig', one.handshakeHash, one.initiator), false)
  assert.equal(verifyHello(alice.publicKey, sig, null, one.initiator), false)
  assert.equal(verifyHello(alice.publicKey, sig, b4a.alloc(0), one.initiator), false)
  assert.equal(verifyHello(alice.publicKey, sig, one.handshakeHash, one.initiator.subarray(1)), false)
  assert.equal(verifyHello(alice.publicKey, sig, one.handshakeHash, undefined), false)
  // A node id that is not a point on the curve.
  assert.equal(verifyHello(b4a.alloc(32, 0xff), sig, one.handshakeHash, one.initiator), false)
  assert.equal(verifyHello(b4a.alloc(32), sig, one.handshakeHash, one.initiator), false)
  assert.throws(() => signHello(alice, null, one.initiator), TypeError)
  assert.throws(() => signHello(alice, one.handshakeHash, b4a.alloc(16)), TypeError)
})

test('a membership token proves the secret on this connection, from this side', () => {
  const mesh = deriveMesh(SECRET)
  const one = connection()
  const two = connection()
  // The initiator sends its token; the responder computes what it expects
  // from the initiator's stream key, its remote key.
  const sent = membershipToken(mesh.tokenKey, one.handshakeHash, one.initiator)
  const expected = membershipToken(mesh.tokenKey, one.handshakeHash, one.initiator)
  assert.equal(sent.byteLength, 32)
  assert.equal(safeEqual(sent, expected), true)
  // Replayed on another connection.
  assert.equal(safeEqual(sent, membershipToken(mesh.tokenKey, two.handshakeHash, one.initiator)), false)
  assert.equal(safeEqual(sent, membershipToken(mesh.tokenKey, two.handshakeHash, two.initiator)), false)
  // Reflected: the responder's own token is not what it expects from the
  // initiator, so echoing a token back proves nothing.
  const own = membershipToken(mesh.tokenKey, one.handshakeHash, one.responder)
  assert.equal(safeEqual(own, expected), false)
  assert.equal(safeEqual(sent, own), false)
  // Another mesh's key.
  const other = deriveMesh(createSecret())
  assert.equal(safeEqual(membershipToken(other.tokenKey, one.handshakeHash, one.initiator), expected), false)
  // A node that found the topic but has no secret cannot make one.
  assert.equal(safeEqual(membershipToken(mesh.topic, one.handshakeHash, one.initiator), expected), false)
})

test('a membership token needs a 32-byte key and a bound connection', () => {
  const mesh = deriveMesh(SECRET)
  const one = connection()
  assert.throws(() => membershipToken(b4a.alloc(16), one.handshakeHash, one.initiator), TypeError)
  assert.throws(() => membershipToken(null, one.handshakeHash, one.initiator), TypeError)
  assert.throws(() => membershipToken(mesh.tokenKey, 'hash', one.initiator), TypeError)
  assert.throws(() => membershipToken(mesh.tokenKey, one.handshakeHash, b4a.alloc(31)), TypeError)
})

test('safeEqual compares bytes of the same length only', () => {
  const a = randomBytes(32)
  assert.equal(safeEqual(a, b4a.from(a)), true)
  assert.equal(safeEqual(a, randomBytes(32)), false)
  assert.equal(safeEqual(a, a.subarray(1)), false)
  assert.equal(safeEqual(a, 'a'), false)
  assert.equal(safeEqual(null, a), false)
  assert.equal(safeEqual(b4a.alloc(0), b4a.alloc(0)), true)
})
