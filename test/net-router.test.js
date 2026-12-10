// The router over direct encrypted connections: delegate requests between
// two devices, and the generic stage chain across three.

import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import { PeerManager } from '../lib/peer-manager.js'
import { Router, MeshError, MAX_REPLY_TEXT } from '../lib/router.js'
import { createKeyPair, createSecret, deriveMesh } from '../lib/secret.js'
import { TYPES, PAD_BLOCK } from '../lib/protocol.js'
import { pair, waitFor, collect, failure, sleep, holdEachTest } from './helpers/net.js'
import { pngBytes, dataUrl } from './helpers/pictures.js'

// A chain's timeout is a timer that holds nothing: see holdEachTest.
holdEachTest()

const MODEL = 'ab'.repeat(32)
const MESSAGES = [{ role: 'user', content: 'hi' }]

function advert (name) {
  return { v: 1, name, memory: { total: 8e9, free: 4e9, budget: 2e9 }, roles: { delegate: true, stage: true }, ts: Date.now() }
}

function node (t, { meshes, scope = 'private', name = 'node', peerOptions = {}, ...opts } = {}) {
  const manager = new PeerManager({ scope, keyPair: createKeyPair(), meshes: () => meshes, advert: () => advert(name), ...peerOptions })
  const router = new Router({ id: scope === 'private' ? manager.id : null, managers: [manager], ...opts })
  t.after(() => {
    router.close()
    manager.close()
  })
  return { manager, router, id: manager.id, name }
}

async function connect (a, b, opts) {
  const link = pair(a.manager, b.manager, opts)
  await waitFor(() => a.manager.peers.get(b.id)?.connections.size >= 1 && b.manager.peers.get(a.id)?.connections.size >= 1, { what: 'a connection' })
  return link
}

function meshOf () {
  const { id, tokenKey } = deriveMesh(createSecret())
  return { id, tokenKey }
}

// An executor that streams `tokens`, pausing after `pauseAfter` of them until
// stopped (in its first `pauses` runs), and keeps what it saw.
function executor ({ tokens = ['one', ' two', ' three'], pauseAfter = null, pauses = Infinity, fail = null } = {}) {
  const seen = { requests: [], signals: [], aborts: [] }
  async function * run (request, { signal, peer }) {
    seen.requests.push({ request, peer: peer.id })
    seen.signals.push(signal)
    signal.addEventListener('abort', () => seen.aborts.push(signal.reason), { once: true })
    if (fail) throw Object.assign(new Error(fail.message), { code: fail.code })
    const pause = seen.requests.length <= pauses ? pauseAfter : null
    yield { delta: { role: 'assistant' } }
    let n = 0
    for (const token of tokens) {
      if (n === pause) {
        await new Promise((resolve) => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true }))
        throw new MeshError('Stopped', 'ERR_ABORTED')
      }
      yield { delta: { content: token } }
      n++
    }
    return { done: true, finish_reason: 'stop', usage: { prompt_tokens: 4, completion_tokens: n }, timings: { predicted_n: n, predicted_ms: 12.5 } }
  }
  run.seen = seen
  return run
}

test('a request streams its chunks in order and ends with the result', async (t) => {
  const mesh = meshOf()
  const run = executor()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  await connect(a, b)

  const body = { messages: MESSAGES, max_tokens: 10_000_000, temperature: 9, slot_id: 3, cache_prompt: true }
  const { events, final } = await collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body }))
  assert.deepEqual(events.map((e) => e.delta), [{ role: 'assistant' }, { content: 'one' }, { content: ' two' }, { content: ' three' }])
  assert.equal(final.done, true)
  assert.equal(final.finish_reason, 'stop')
  assert.deepEqual(final.usage, { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 })
  assert.deepEqual(final.timings, { predicted_n: 3, predicted_ms: 12.5 })

  // The executor cleaned the body again with its own limits.
  const { request, peer } = run.seen.requests[0]
  assert.equal(peer, a.id)
  assert.equal(request.body.max_tokens, 32768)
  assert.equal(request.body.temperature, 2)
  assert.equal(request.body.slot_id, undefined)
  assert.equal(request.body.cache_prompt, undefined)
  assert.equal(b.router.running, 0)
  assert.equal(a.router.outgoing.size, 0)
})

test('answer chunks are padded, so their sizes do not show how long each token is', async (t) => {
  const mesh = meshOf()
  const tokens = ['a', ' hello', ' 日本語', ' world!', 'x'.repeat(70), '']
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: executor({ tokens }) })
  await connect(a, b)
  const sizes = []
  const onframe = a.router.onframe.bind(a.router)
  a.router.onframe = (peer, type, json, raw, conn) => {
    if (type === TYPES.CHUNK) sizes.push(b4a.byteLength(JSON.stringify(json)))
    return onframe(peer, type, json, raw, conn)
  }
  const { events } = await collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }))
  // The padding never reaches the caller.
  assert.deepEqual(events.map((e) => e.delta), [{ role: 'assistant' }, ...tokens.map((content) => ({ content }))])
  assert.ok(sizes.length >= 5)
  for (const size of sizes) assert.equal(size % PAD_BLOCK, 0, `a chunk of ${size} bytes`)
  // Short tokens of different lengths all look the same.
  assert.equal(new Set(sizes.slice(0, 5)).size, 1)
})

test('a body too big for the control part goes as the raw part; one too big for a frame is refused', async (t) => {
  const mesh = meshOf()
  const run = executor()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  await connect(a, b)

  // Four messages of 300 KiB: more than a control part holds.
  const long = 'é'.repeat(150 * 1024)
  const messages = [1, 2, 3, 4].map(() => ({ role: 'user', content: long }))
  const { final } = await collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages } }))
  assert.equal(final.finish_reason, 'stop')
  const [{ request }] = run.seen.requests
  assert.equal(request.body.messages.length, 4)
  assert.equal(request.body.messages[3].content, long)

  // Over 4 MiB: refused here, before anything is sent.
  const huge = 'y'.repeat(5 * 1024 * 1024)
  await assert.rejects(collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: [{ role: 'user', content: huge }] } })), { code: 'ERR_TOO_LARGE' })
  assert.equal(run.seen.requests.length, 1)
  assert.equal(a.router.outgoing.size, 0)

  // A raw part that is not JSON is a bad request.
  const id = 'ef'.repeat(16)
  const answer = new Promise((resolve) => a.manager.on('frame', (peer, type, json) => { if (json.id === id) resolve({ type, json }) }))
  a.router.send(b.id, TYPES.REQUEST, { id, kind: 'chat', model: { id: MODEL } }, b4a.from('{"messages": ['))
  const { type, json } = await answer
  assert.equal(type, TYPES.ERROR)
  assert.equal(json.code, 'ERR_BAD_REQUEST')
  assert.equal(run.seen.requests.length, 1)
})

test('a stop on the requester reaches the executor\'s signal', async (t) => {
  const mesh = meshOf()
  const run = executor({ pauseAfter: 1 })
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  await connect(a, b)

  const controller = new AbortController()
  const gen = a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }, { signal: controller.signal })
  assert.deepEqual((await gen.next()).value.delta, { role: 'assistant' })
  assert.deepEqual((await gen.next()).value.delta, { content: 'one' })
  const next = gen.next()
  controller.abort()
  await assert.rejects(next, { code: 'ERR_ABORTED' })
  await waitFor(() => run.seen.aborts.length === 1, { what: 'the executor to see the stop' })
  assert.equal(run.seen.aborts[0].code, 'ERR_ABORTED')
  await waitFor(() => b.router.incoming.size === 0 && b.router.running === 0)
})

test('a request ends with its connection, even while another one to the device is up', async (t) => {
  const mesh = meshOf()
  const run = executor({ pauseAfter: 1, pauses: 1 })
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  const internet = await connect(a, b)
  t.after(() => internet.destroy())
  const lan = pair(a.manager, b.manager, { lan: true })
  await waitFor(() => a.manager.peers.get(b.id).connections.size === 2 && b.manager.peers.get(a.id).connections.size === 2)
  assert.equal(a.manager.peers.get(b.id).connection, lan.connA)

  const gen = a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })
  await gen.next()
  await gen.next()
  lan.destroy()
  const { error } = await failure(gen)
  assert.equal(error.code, 'ERR_PEER_GONE')
  await waitFor(() => run.seen.aborts.length === 1)
  assert.equal(run.seen.aborts[0].code, 'ERR_PEER_GONE')
  // The device is still there, over the other connection.
  assert.equal(a.manager.peers.get(b.id).connection, internet.connA)
  const again = await collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }))
  assert.equal(again.final.finish_reason, 'stop')
  assert.equal(run.seen.requests.length, 2)
})

test('the executor going away ends the request with ERR_PEER_GONE', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: executor({ pauseAfter: 1 }) })
  await connect(a, b)
  const gen = a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })
  await gen.next()
  await gen.next()
  b.manager.close()
  const { error } = await failure(gen)
  assert.equal(error.code, 'ERR_PEER_GONE')
  await assert.rejects(collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })), { code: 'ERR_NOT_CONNECTED' })
})

test('what the executor throws comes back with its code', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: executor({ fail: { code: 'ERR_NO_MODEL', message: 'Not here' } }) })
  const c = node(t, { meshes: [mesh] })
  await connect(a, b)
  await connect(a, c)
  let cancels = 0
  b.manager.on('frame', (peer, type) => { if (type === TYPES.CANCEL) cancels++ })
  await assert.rejects(collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })), { code: 'ERR_NO_MODEL', message: 'Not here' })
  // The executor ended it with its error: nothing is sent back to stop it.
  await sleep(50)
  assert.equal(cancels, 0)
  // No executor at all.
  await assert.rejects(collect(a.router.remote(c.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })), { code: 'ERR_NOT_SERVING' })
  // A request the executor cannot read.
  await assert.rejects(collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: [] } })), { code: 'ERR_BAD_REQUEST' })
  await assert.rejects(collect(a.router.remote(b.id, { kind: 'embedding', model: { id: MODEL }, body: {} })), { code: 'ERR_BAD_REQUEST' })
})

test('an error that names a file of the device that ran it goes out without its folders', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const message = "ENOSPC: no space left on device, open '/Users/jane/peer-llm/cache/run/41-a.key'"
  const b = node(t, { meshes: [mesh], executor: executor({ fail: { code: 'ENOSPC', message } }) })
  await connect(a, b)
  const { error } = await failure(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }))
  assert.equal(error.message, "ENOSPC: no space left on device, open '41-a.key'")
})

test('a serve-start listener that throws fails that request and frees its place', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: executor(), maxConcurrent: 1 })
  await connect(a, b)
  b.router.on('serve-start', () => { throw new Error('Listener failed') })
  for (let i = 0; i < 2; i++) {
    const { error } = await failure(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }))
    assert.equal(error.message, 'Listener failed')
  }
  assert.equal(b.router.running, 0)
  assert.equal(b.router.incoming.size, 0)
})

test('an executor at its limits says it is busy', async (t) => {
  const mesh = meshOf()
  const run = executor({ pauseAfter: 0 })
  const a = node(t, { meshes: [mesh] })
  const c = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run, maxConcurrent: 2, perPeerPrivate: 1 })
  await connect(a, b)
  await connect(c, b)
  const request = { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }

  const first = a.router.remote(b.id, request)
  await first.next()
  // One per device...
  await assert.rejects(collect(a.router.remote(b.id, request)), { code: 'ERR_BUSY' })
  const second = c.router.remote(b.id, request)
  await second.next()
  // ...and two at once in all.
  const d = node(t, { meshes: [mesh] })
  await connect(d, b)
  await assert.rejects(collect(d.router.remote(b.id, request)), { code: 'ERR_BUSY' })
  assert.equal(b.router.running, 2)
  await first.return()
  await second.return()
  await waitFor(() => b.router.running === 0)
  // Room again.
  const third = d.router.remote(b.id, request)
  assert.deepEqual((await third.next()).value.delta, { role: 'assistant' })
  await third.return()
})

test('strangers together leave one request for the person\'s own devices', async (t) => {
  const mesh = meshOf()
  // One device with a private and a public side, as a Mesh has.
  const own = new PeerManager({ scope: 'private', keyPair: createKeyPair(), meshes: () => [mesh], advert: () => advert('Lender') })
  const pub = new PeerManager({ scope: 'public', keyPair: createKeyPair(), advert: () => advert('') })
  const router = new Router({ id: own.id, managers: [own, pub], executor: executor({ pauseAfter: 0 }), maxConcurrent: 2, servePublic: true })
  t.after(() => {
    router.close()
    own.close()
    pub.close()
  })
  const lender = { manager: own, router, id: own.id }
  const lenderPublic = { manager: pub, router, id: pub.id }
  const s1 = node(t, { scope: 'public' })
  const s2 = node(t, { scope: 'public' })
  const laptop = node(t, { meshes: [mesh] })
  await connect(s1, lenderPublic)
  await connect(s2, lenderPublic)
  await connect(laptop, lender)
  const request = { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }

  const held = s1.router.remote(pub.id, request)
  await held.next()
  // A second stranger, with a node key of its own, finds no room...
  await assert.rejects(collect(s2.router.remote(pub.id, request)), { code: 'ERR_BUSY' })
  // ...while one of the person's devices does.
  const mine = laptop.router.remote(own.id, request)
  assert.deepEqual((await mine.next()).value.delta, { role: 'assistant' })
  assert.equal(router.running, 2)
  await held.return()
  await mine.return()
})

test('while a model here runs more at once, the person\'s devices get more; strangers still one', async (t) => {
  const mesh = meshOf()
  const own = new PeerManager({ scope: 'private', keyPair: createKeyPair(), meshes: () => [mesh], advert: () => advert('Lender') })
  const pub = new PeerManager({ scope: 'public', keyPair: createKeyPair(), advert: () => advert('') })
  let most = 4
  const router = new Router({ id: own.id, managers: [own, pub], executor: executor({ pauseAfter: 0 }), maxConcurrent: 2, concurrency: () => most, servePublic: true })
  t.after(() => {
    router.close()
    own.close()
    pub.close()
  })
  const s1 = node(t, { scope: 'public' })
  const s2 = node(t, { scope: 'public' })
  const laptop = node(t, { meshes: [mesh] })
  await connect(s1, { manager: pub, router, id: pub.id })
  await connect(s2, { manager: pub, router, id: pub.id })
  await connect(laptop, { manager: own, router, id: own.id })
  const request = { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }

  const held = [s1.router.remote(pub.id, request)]
  await held[0].next()
  await assert.rejects(collect(s2.router.remote(pub.id, request)), { code: 'ERR_BUSY' })
  // Three of the person's own beside the stranger's: four in all.
  for (let i = 0; i < 3; i++) {
    const mine = laptop.router.remote(own.id, request)
    assert.deepEqual((await mine.next()).value.delta, { role: 'assistant' })
    held.push(mine)
  }
  assert.equal(router.running, 4)
  await assert.rejects(collect(laptop.router.remote(own.id, request)), { code: 'ERR_BUSY', why: 'slots' })
  // Fewer at once now: what runs goes on, and nothing more starts.
  most = 2
  await held.pop().return()
  await waitFor(() => router.running === 3)
  await assert.rejects(collect(laptop.router.remote(own.id, request)), { code: 'ERR_BUSY' })
  for (const run of held) await run.return()
})

test('a body sent as raw bytes keeps no "__proto__" key, however it is spelt', async () => {
  let seen = null
  const router = new Router({ id: 'f'.repeat(64), executor: async function * (request) { seen = request; yield { done: true } } })
  router.peer = () => ({ connection: { closed: false, send: () => true } })
  // Over 192 KiB, so it travels as the frame's raw bytes.
  const params = '{"type":"object","\\u005f_proto__":{"polluted":true},"properties":{}}'
  for (const key of ['__proto__', '\\u005f_proto__']) {
    const text = '{"messages":[{"role":"user","content":"' + 'x'.repeat(200 * 1024) + '"}],"tools":[{"type":"function","function":{"name":"f","parameters":' + params.replace('\\u005f_proto__', key) + '}}]}'
    await router.onrequest({ id: 'e'.repeat(64), scope: 'private' }, { id: 'a'.repeat(32), kind: 'chat', model: { id: MODEL }, timeout: 1000 }, b4a.from(text), { closed: false, send: () => true })
    assert.equal(Object.hasOwn(seen.body.tools[0].function.parameters, '__proto__'), false, key)
  }
  assert.equal(({}).polluted, undefined)
  router.close()
})

test('only the device a request went to may answer it', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: executor({ pauseAfter: 1 }) })
  const eve = node(t, { meshes: [mesh] })
  await connect(a, b)
  await connect(a, eve)
  const gen = a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })
  await gen.next()
  await gen.next()
  const [id] = a.router.outgoing.keys()
  eve.router.send(a.id, TYPES.CHUNK, { id, delta: { content: 'injected' } })
  eve.router.send(a.id, TYPES.RESULT, { id, finish_reason: 'stop' })
  await sleep(50)
  assert.equal(a.router.outgoing.size, 1)
  assert.deepEqual(a.router.outgoing.get(id).inbox.items, [])
  await gen.return()
})

test('a public device is not served unless serving the public is on', async (t) => {
  const a = node(t, { scope: 'public' })
  const b = node(t, { scope: 'public', executor: executor() })
  await connect(a, b)
  const request = { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES, max_tokens: 100_000 } }
  await assert.rejects(collect(a.router.remote(b.id, request)), { code: 'ERR_NOT_SERVING' })
  b.router.opts.servePublic = true
  const run = b.router.executor
  const { final } = await collect(a.router.remote(b.id, request))
  assert.equal(final.finish_reason, 'stop')
  // Public requests get the public token limit.
  assert.equal(run.seen.requests.at(-1).request.body.max_tokens, 2048)
})

test('a picture that says it is far larger than its file never reaches the model, from a stranger or a device of one\'s own', async (t) => {
  // 140 KB of PNG that said 12000 x 12000 took 1.5 GB in llama.cpp, which
  // decodes a picture whole before it makes it small.
  const bomb = dataUrl(pngBytes(12000, 12000, { whole: false }))
  const fine = dataUrl(pngBytes(640, 480, { whole: false }))
  const withPicture = (url) => ({ kind: 'chat', model: { id: MODEL }, body: { messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url } }] }] } })
  const mesh = meshOf()
  for (const scope of ['public', 'private']) {
    const a = node(t, { scope, meshes: [mesh] })
    const b = node(t, { scope, meshes: [mesh], executor: executor(), servePublic: true })
    await connect(a, b)
    await assert.rejects(collect(a.router.remote(b.id, withPicture(bomb))), { code: 'ERR_BAD_REQUEST', message: 'An image is too large: at most 64 megapixels' })
    await assert.rejects(collect(a.router.remote(b.id, withPicture('data:image/png;base64,Qk0AAAAA'))), { code: 'ERR_BAD_REQUEST', message: 'An image is not a PNG, JPEG or GIF that can be read' })
    assert.equal(b.router.executor.seen.requests.length, 0)
    // One of a size it says, and is, runs.
    const { final } = await collect(a.router.remote(b.id, withPicture(fine)))
    assert.equal(final.finish_reason, 'stop')
    assert.equal(b.router.executor.seen.requests.length, 1)
  }
})

test('how a split ran comes back from the person\'s own device, by name and numbers only, and never from a stranger\'s', async (t) => {
  const evil = '\u202e' + 'x'.repeat(100)
  const devices = [
    { name: 'Studio', bytes: 21e9, layers: 40, modelBytes: 19e9, id: 'ab'.repeat(32), extra: 'dropped' },
    { name: evil, bytes: -5, layers: 9999, modelBytes: 2 ** 60 },
    ...Array.from({ length: 30 }, (_, i) => ({ name: 'D' + i, bytes: 1, layers: 1 }))
  ]
  const split = (exec) => async function * (request, opts) {
    yield * exec(request, opts)
    return { done: true, finish_reason: 'stop', route: { mode: 'pipeline', stages: 2, devices } }
  }
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: split(executor({ tokens: [] })) })
  await connect(a, b)
  const request = { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }
  const { final } = await collect(a.router.remote(b.id, request))
  assert.equal(final.route.mode, 'pipeline')
  assert.equal(final.route.devices.length, 16)
  assert.deepEqual(final.route.devices[0], { name: 'Studio', bytes: 21e9, layers: 40, modelBytes: 19e9 })
  // Text a terminal or page would act on, and numbers out of bounds, go.
  assert.ok(!final.route.devices[1].name.includes('\u202e') && final.route.devices[1].name.length <= 40)
  assert.deepEqual([final.route.devices[1].bytes, final.route.devices[1].layers, final.route.devices[1].modelBytes], [0, undefined, undefined])

  const p = node(t, { scope: 'public' })
  const q = node(t, { scope: 'public', executor: split(executor({ tokens: [] })), servePublic: true })
  await connect(p, q)
  const stranger = await collect(p.router.remote(q.id, request))
  assert.deepEqual(stranger.final.route, { mode: 'pipeline', stages: 2 })
})

// An executor that never stops: the same delta again and again, until it is
// told to stop. It waits a turn now and then, as one reading a model would.
function forever (delta) {
  const seen = { stops: [], sent: 0 }
  async function * run (request, { signal }) {
    signal.addEventListener('abort', () => seen.stops.push(signal.reason), { once: true })
    for (;;) {
      if (seen.sent % 16 === 0) await new Promise((resolve) => setImmediate(resolve))
      if (signal.aborted) return
      seen.sent++
      yield { delta }
    }
  }
  run.seen = seen
  return run
}

test('an answer with more chunks than the tokens asked for stops with ERR_TOO_LONG', async (t) => {
  const mesh = meshOf()
  const run = forever({ content: 'x' })
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  await connect(a, b)

  const { error, events } = await failure(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES, max_tokens: 100 } }))
  assert.equal(error.code, 'ERR_TOO_LONG')
  // max_tokens and 64 more.
  assert.equal(events.length, 164)
  await waitFor(() => run.seen.stops.length === 1, { what: 'the executor to stop' })
  assert.equal(run.seen.stops[0].code, 'ERR_ABORTED')
  await waitFor(() => b.router.running === 0 && b.router.incoming.size === 0)
  assert.equal(a.router.outgoing.size, 0)
})

test('an answer past 32 MiB of text stops with ERR_TOO_LONG, reasoning and tool calls included', async (t) => {
  const mesh = meshOf()
  const big = 'y'.repeat(64 * 1024)
  const deltas = [
    { content: big },
    { reasoning_content: big },
    // The arguments of one call, streamed in pieces that never end.
    { tool_calls: [{ index: 0, function: { arguments: 'z'.repeat(200 * 1024) } }] },
    // Counted in bytes: two for each of these.
    { content: 'é'.repeat(32 * 1024) }
  ]
  const a = node(t, { meshes: [mesh] })
  for (const delta of deltas) {
    const run = forever(delta)
    const b = node(t, { meshes: [mesh], executor: run })
    await connect(a, b)
    // No max_tokens: the chunk limit is 32768 and some, far past the text.
    const { error, events } = await failure(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } }))
    assert.equal(error.code, 'ERR_TOO_LONG', Object.keys(delta)[0])
    const bytes = events.reduce((n, e) => n + Buffer.byteLength(e.delta.content || e.delta.reasoning_content || e.delta.tool_calls?.[0].function.arguments || ''), 0)
    assert.ok(bytes <= MAX_REPLY_TEXT && bytes > MAX_REPLY_TEXT - 256 * 1024, `${bytes} bytes`)
    await waitFor(() => run.seen.stops.length === 1, { what: 'the executor to stop' })
  }
  assert.equal(a.router.outgoing.size, 0)
})

test('an answer that floods a caller who reads slowly stops without waiting for the caller', async (t) => {
  const mesh = meshOf()
  const run = forever({ content: 'x' })
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  await connect(a, b)

  const gen = a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES, max_tokens: 1000 } })
  await gen.next()
  // The caller reads nothing more, and the executor is still told to stop.
  await waitFor(() => run.seen.stops.length === 1, { what: 'the executor to stop' })
  const [pending] = a.router.outgoing.values()
  assert.equal(pending.inbox.done, true)
  assert.ok(pending.inbox.items.length <= 1064 - 1, `${pending.inbox.items.length} chunks queued`)
  const sent = run.seen.sent
  await sleep(50)
  assert.equal(run.seen.sent, sent)
  // What was queued within the limit still comes, then the error.
  const { error, events } = await failure(gen)
  assert.equal(error.code, 'ERR_TOO_LONG')
  assert.equal(events.length + 1, 1064)
  assert.equal(a.router.outgoing.size, 0)
})

// Stage chains: each stage adds its name and stage number, so the output
// shows the order the stages ran in.
function stages (name, { fail = false } = {}) {
  return {
    supportsPartial: true,
    calls: 0,
    async run (model, stage, input) {
      this.calls++
      if (fail) throw Object.assign(new Error(`${name} cannot`), { code: 'ERR_STAGE_BROKEN' })
      return b4a.concat([input, b4a.from(`|${name}${stage}`)])
    }
  }
}

test('a chain runs its stages in route order and answers the origin', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh], stages: stages('A') })
  const b = node(t, { meshes: [mesh], stages: stages('B') })
  const c = node(t, { meshes: [mesh], stages: stages('C') })
  await connect(a, b)
  await connect(b, c)
  await connect(a, c)

  const result = await a.router.runChain([a.id, b.id, c.id], { id: MODEL }, b4a.from('in'))
  assert.equal(b4a.toString(result.output), 'in|A0|B1|C2')
  assert.equal(result.stages, 3)
  const other = await a.router.runChain([c.id, b.id], { id: MODEL }, b4a.from('x'))
  assert.equal(b4a.toString(other.output), 'x|C0|B1')
})

test('the last stage hands the result back along the route when it cannot reach the origin', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], stages: stages('B') })
  const c = node(t, { meshes: [mesh], stages: stages('C') })
  // a - b - c: no connection between a and c.
  await connect(a, b)
  await connect(b, c)
  assert.equal(c.router.peer(a.id), null)
  const relayed = []
  const relay = b.router.relay.bind(b.router)
  b.router.relay = (peer, type, json, raw) => {
    relayed.push({ from: peer.id, type })
    return relay(peer, type, json, raw)
  }

  const result = await a.router.runChain([b.id, c.id], { id: MODEL }, b4a.from('in'))
  assert.equal(b4a.toString(result.output), 'in|B0|C1')
  assert.deepEqual(relayed, [{ from: c.id, type: TYPES.RESULT }])

  // An error takes the same way back, over two hops.
  const broken = node(t, { meshes: [mesh], stages: stages('D', { fail: true }) })
  await connect(c, broken)
  await assert.rejects(a.router.runChain([b.id, c.id, broken.id], { id: MODEL }, b4a.from('in')), { code: 'ERR_STAGE_BROKEN' })
  assert.deepEqual(relayed.at(-1), { from: c.id, type: TYPES.ERROR })

  // Nobody else can ask b to relay: only a later stage of the route.
  const eve = node(t, { meshes: [mesh] })
  await connect(eve, b)
  let forwarded = 0
  const toOrigin = b.router.toOrigin.bind(b.router)
  b.router.toOrigin = (...args) => {
    forwarded++
    return toOrigin(...args)
  }
  eve.router.send(b.id, TYPES.RESULT, { id: 'cd'.repeat(16), origin: a.id, route: [b.id, c.id], at: 0, finish_reason: 'stop' })
  await waitFor(() => relayed.length === 3)
  await sleep(20)
  assert.equal(forwarded, 0)
})

test('a chain fails fast when a stage is missing or the backend cannot run part of a model', async (t) => {
  const mesh = meshOf()
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh] })
  await connect(a, b)
  await assert.rejects(a.router.runChain([b.id], { id: MODEL }, b4a.from('in')), { code: 'ERR_NO_PARTIAL' })
  await assert.rejects(a.router.runChain(['cd'.repeat(32)], { id: MODEL }, b4a.from('in')), { code: 'ERR_NOT_CONNECTED' })
  await assert.rejects(a.router.runChain([], { id: MODEL }, b4a.from('in')), { code: 'ERR_BAD_ROUTE' })
  await assert.rejects(a.router.runChain([a.id], { id: MODEL }, b4a.from('in')), { code: 'ERR_NO_PARTIAL' })
  // A stage that never answers runs into the timeout.
  const slow = node(t, { meshes: [mesh], stages: { supportsPartial: true, run: () => new Promise(() => {}) } })
  await connect(a, slow)
  await assert.rejects(a.router.runChain([slow.id], { id: MODEL }, b4a.from('in'), { timeout: 100 }), { code: 'ERR_TIMEOUT' })
})

test('close() ends requests in flight on both sides', async (t) => {
  const mesh = meshOf()
  const run = executor({ pauseAfter: 0 })
  const a = node(t, { meshes: [mesh] })
  const b = node(t, { meshes: [mesh], executor: run })
  await connect(a, b)
  const gen = a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })
  await gen.next()
  a.router.close()
  a.router.close()
  const { error } = await failure(gen)
  assert.equal(error.code, 'ERR_CLOSED')
  await waitFor(() => run.seen.aborts.length === 1)
  await assert.rejects(collect(a.router.remote(b.id, { kind: 'chat', model: { id: MODEL }, body: { messages: MESSAGES } })), { code: 'ERR_CLOSED' })
})
