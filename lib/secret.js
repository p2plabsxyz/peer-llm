// Keys and private mesh secrets.
//
// A private mesh is a 32-byte secret. Everything else is derived from it with
// keyed BLAKE2b, so the swarm topic, the membership tokens and the local id
// cannot be turned back into the secret or into each other.

import b4a from 'b4a'
import sodium from 'sodium-universal'
import z32 from 'z32'

// The prefix and CONTEXT keep the old name, ai-mesh, so saved meshes work.
export const CODE_PREFIX = 'aimesh1'
const CHECKSUM_BYTES = 2
// z32 characters after the prefix: 5 bits each.
const CODE_BODY = Math.ceil((32 + CHECKSUM_BYTES) * 8 / 5)
// A code is 62 characters; anything much longer is not one, whatever spaces
// it carries.
const MAX_CODE = 1024

const CONTEXT = {
  topic: 'ai-mesh/v1/topic',
  token: 'ai-mesh/v1/token',
  id: 'ai-mesh/v1/id',
  publicTopic: 'ai-mesh/v1/public',
  hello: 'ai-mesh/v1/hello',
  member: 'ai-mesh/v1/member',
  relay: 'ai-mesh/v1/relay'
}

function hash (message, key = null, length = 32) {
  const out = b4a.alloc(length)
  if (key) sodium.crypto_generichash(out, message, key)
  else sodium.crypto_generichash(out, message)
  return out
}

function concat (...parts) {
  return b4a.concat(parts.map((part) => (typeof part === 'string' ? b4a.from(part) : part)))
}

function isSecret (secret) {
  return b4a.isBuffer(secret) && secret.byteLength === 32
}

export function randomBytes (length) {
  const out = b4a.alloc(length)
  sodium.randombytes_buf(out)
  return out
}

export function createSecret () {
  return randomBytes(32)
}

export function createKeyPair (seed = null) {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  if (seed) sodium.crypto_sign_seed_keypair(publicKey, secretKey, seed)
  else sodium.crypto_sign_keypair(publicKey, secretKey)
  return { publicKey, secretKey }
}

function checksum (secret) {
  return hash(concat('ai-mesh/v1/code', secret), null, 16).subarray(0, CHECKSUM_BYTES)
}

// What a person copies or scans to add a device. Whoever has it can join, so
// it is shown only on request and never logged.
export function encodeInvite (secret) {
  if (!isSecret(secret)) throw new TypeError('A mesh secret is 32 bytes')
  return CODE_PREFIX + z32.encode(b4a.concat([secret, checksum(secret)]))
}

function badCode (message) {
  const err = new Error(message)
  err.code = 'ERR_BAD_CODE'
  return err
}

export function decodeInvite (code) {
  if (typeof code !== 'string') throw new TypeError('A mesh code is a string')
  if (code.length > MAX_CODE) throw badCode('This is not an AI mesh code')
  // Codes get pasted from chats and read out loud: spaces, line breaks,
  // capitals and the invisible characters some apps add when they wrap a
  // long word do not matter.
  const trimmed = code.replace(/[\s\u00ad\u200b-\u200d\u2060]+/g, '').toLowerCase()
  if (!trimmed.startsWith(CODE_PREFIX)) throw badCode('This is not an AI mesh code')
  const body = trimmed.slice(CODE_PREFIX.length)
  if (body.length !== CODE_BODY) throw badCode('This AI mesh code is not complete')
  let bytes
  try {
    bytes = z32.decode(body)
  } catch {
    throw badCode('This AI mesh code has a typo')
  }
  // The last character carries a few spare bits; a code that only differs
  // there is a typo too, not a second spelling of the same secret.
  if (z32.encode(bytes) !== body) throw badCode('This AI mesh code has a typo')
  const secret = b4a.from(bytes.subarray(0, 32))
  if (!b4a.equals(checksum(secret), bytes.subarray(32))) throw badCode('This AI mesh code has a typo')
  return secret
}

export function deriveMesh (secret) {
  if (!isSecret(secret)) throw new TypeError('A mesh secret is 32 bytes')
  return {
    topic: hash(b4a.from(CONTEXT.topic), secret),
    tokenKey: hash(b4a.from(CONTEXT.token), secret),
    id: b4a.toString(hash(b4a.from(CONTEXT.id), secret), 'hex')
  }
}

export function publicTopic (name = '') {
  return hash(b4a.from(name ? `${CONTEXT.publicTopic}/${name}` : CONTEXT.publicTopic))
}

// Both values are fixed-size in practice (a Noise handshake hash and a stream
// key). Anything else makes no proof.
function bound (handshakeHash, streamPublicKey) {
  return b4a.isBuffer(handshakeHash) && handshakeHash.byteLength > 0 &&
    b4a.isBuffer(streamPublicKey) && streamPublicKey.byteLength === 32
}

// Proof that the sender holds the node key, bound to this connection: the
// Noise handshake hash is different for every connection, and the sender's
// stream key fixes the direction, so a proof cannot be replayed or reflected.
export function signHello (keyPair, handshakeHash, streamPublicKey) {
  if (!bound(handshakeHash, streamPublicKey)) throw new TypeError('A hello is bound to a handshake hash and a 32-byte stream key')
  const message = concat(CONTEXT.hello, handshakeHash, streamPublicKey)
  const signature = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(signature, message, keyPair.secretKey)
  return signature
}

export function verifyHello (nodeId, signature, handshakeHash, streamPublicKey) {
  if (!b4a.isBuffer(nodeId) || nodeId.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES) return false
  if (!b4a.isBuffer(signature) || signature.byteLength !== sodium.crypto_sign_BYTES) return false
  if (!bound(handshakeHash, streamPublicKey)) return false
  const message = concat(CONTEXT.hello, handshakeHash, streamPublicKey)
  try {
    return sodium.crypto_sign_verify_detached(signature, message, nodeId)
  } catch {
    // Not a point on the curve.
    return false
  }
}

// Proof that a relay is the one of the device that names it in its advert:
// the relay's key signs that device's swarm key, the key its connections
// prove. A device cannot name another device's key, or a stranger's, as its
// relay (lib/relay.js).
export function signRelay (relayKeyPair, swarmPublicKey) {
  if (!b4a.isBuffer(swarmPublicKey) || swarmPublicKey.byteLength !== 32) throw new TypeError('A relay proof is bound to a 32-byte swarm key')
  const signature = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(signature, concat(CONTEXT.relay, swarmPublicKey), relayKeyPair.secretKey)
  return signature
}

export function verifyRelay (relayKey, signature, swarmPublicKey) {
  if (!b4a.isBuffer(relayKey) || relayKey.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES) return false
  if (!b4a.isBuffer(signature) || signature.byteLength !== sodium.crypto_sign_BYTES) return false
  if (!b4a.isBuffer(swarmPublicKey) || swarmPublicKey.byteLength !== 32) return false
  try {
    return sodium.crypto_sign_verify_detached(signature, concat(CONTEXT.relay, swarmPublicKey), relayKey)
  } catch {
    // Not a point on the curve.
    return false
  }
}

// One token per private mesh the sender is in. Only a holder of the same
// secret can compute it, it is different on every connection, and it names
// the sender's side, so the other end cannot echo it back as its own.
export function membershipToken (tokenKey, handshakeHash, streamPublicKey) {
  if (!isSecret(tokenKey)) throw new TypeError('A token key is 32 bytes')
  if (!bound(handshakeHash, streamPublicKey)) throw new TypeError('A token is bound to a handshake hash and a 32-byte stream key')
  return hash(concat(CONTEXT.member, handshakeHash, streamPublicKey), tokenKey)
}

export function safeEqual (a, b) {
  if (!b4a.isBuffer(a) || !b4a.isBuffer(b) || a.byteLength !== b.byteLength) return false
  return sodium.sodium_memcmp(a, b)
}
