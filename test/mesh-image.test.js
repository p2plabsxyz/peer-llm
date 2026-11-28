// Pictures made on another of the person's own devices: the request's
// bounds, progress that keeps a job alive, the PNG checked on both sides,
// one picture at a time, a stop, and no picture jobs over the public mesh.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { FakeEngine, fakeModel, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, waitFor, collect, failure, sleep, tcpTransport } from './helpers/net.js'
import { cleanImageBody, cleanProgress, cleanImageInfo, checkPng, pngSize, sideLimit, MAX_IMAGE_BYTES, MAX_SIDE } from '../lib/image.js'
import { pngBytes } from './helpers/pictures.js'
import { validateAdvert } from '../lib/capabilities.js'
import { TYPES } from '../lib/protocol.js'

let net
before(async () => { net = await testnet(27740) })
after(() => net.destroy())

const SDXS = { id: 'sdxs-512', name: 'SDXS 512' }

// A real PNG of `width` x `height`, grey.
function makePng (width, height) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  const rows = Buffer.alloc((width + 1) * height, 0x80)
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// The images hook a desktop gives its mesh, as E2's engine behaves: progress
// with the seed and size first, then steps, then the PNG. `hold` keeps it at
// its first step until released; `silent` makes it say nothing for that long.
function fakeImages ({ models = [SDXS], steps = 3, every = 20, hold = false, silent = 0, output = null } = {}) {
  const hook = {
    calls: [],
    release: null,
    models: () => models,
    async generate (body, { signal, onProgress }) {
      const call = { body, signal, aborted: false }
      hook.calls.push(call)
      signal.addEventListener('abort', () => { call.aborted = true }, { once: true })
      const width = body.width || 512
      const height = body.height || 512
      const wait = (ms) => new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms)
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('Stopped'), { code: 'ERR_ABORTED' })) }, { once: true })
      })
      onProgress({ phase: 'start', seed: 42, width, height, steps })
      if (silent) await wait(silent)
      for (let step = 1; step <= steps; step++) {
        await wait(every)
        onProgress({ phase: 'steps', step, steps })
        if (hold && step === 1) {
          await new Promise((resolve, reject) => {
            hook.release = resolve
            signal.addEventListener('abort', () => reject(Object.assign(new Error('Stopped'), { code: 'ERR_ABORTED' })), { once: true })
          })
        }
      }
      onProgress({ phase: 'done', ms: 10 })
      return output || makePng(width, height)
    }
  }
  return hook
}

async function pair (t, { images = fakeImages(), limits = {}, askerImages = null } = {}) {
  const maker = await createMesh(t, net.bootstrap, { name: 'Studio', transport: tcpTransport, engine: new FakeEngine({ models: [fakeModel()], memory: 8 * GiB }), images, limits })
  const asker = await createMesh(t, net.bootstrap, { name: 'Phone', transport: tcpTransport, engine: new FakeEngine({ memory: 2 * GiB }), ...(askerImages ? { images: askerImages } : {}), limits })
  t.after(() => Promise.all([maker, asker].map((m) => m.engine.close())))
  await link([maker, asker])
  await waitFor(() => asker.imageModels().some((m) => m.id === SDXS.id && m.peers.length), { what: 'the asker to hear the maker makes pictures' })
  return { maker, asker, images }
}

test('a picture request keeps to tight bounds', () => {
  assert.deepEqual(cleanImageBody({ prompt: '  a red fox\r\nin snow  ', width: 512, height: 768, steps: 4, seed: 7, model: 'sdxs-512', cfg: 30, file: '/etc/passwd' }), {
    prompt: 'a red fox\nin snow', width: 512, height: 768, steps: 4, seed: 7, model: 'sdxs-512'
  })
  assert.equal(cleanImageBody({ prompt: 'x'.repeat(5000) }).prompt.length, 2000)
  assert.equal(cleanImageBody({ prompt: 'fox', negativePrompt: 'y'.repeat(3000) }).negativePrompt.length, 1000)
  assert.equal(cleanImageBody({ prompt: 'a\u0000b\u001bc' }).prompt, 'a b c')
  const bad = [
    null, [], 'fox', {}, { prompt: '   ' }, { prompt: 7 }, { prompt: 'x'.repeat(9000) },
    { prompt: 'fox', width: 32 }, { prompt: 'fox', width: 4096 }, { prompt: 'fox', height: 512.5 }, { prompt: 'fox', width: '512' },
    { prompt: 'fox', steps: 0 }, { prompt: 'fox', steps: 65 }, { prompt: 'fox', seed: -1 }, { prompt: 'fox', seed: 2 ** 31 },
    { prompt: 'fox', model: '../models/x' }, { prompt: 'fox', model: 'A' }, { prompt: 'fox', model: 5 }, { prompt: 'fox', negativePrompt: {} }
  ]
  for (const body of bad) assert.throws(() => cleanImageBody(body), { code: 'ERR_BAD_REQUEST' }, JSON.stringify(body))
})

test('progress and a PNG are checked', () => {
  assert.deepEqual(cleanProgress({ phase: 'steps', step: 2, steps: 4, path: '/x' }), { phase: 'steps', step: 2, steps: 4 })
  assert.deepEqual(cleanProgress({ phase: 'steps', step: 9, steps: 4 }), { phase: 'steps', steps: 4 })
  assert.equal(cleanProgress({ phase: 'rm -rf' }), null)
  assert.equal(cleanProgress('steps'), null)
  const png = makePng(64, 32)
  assert.deepEqual(pngSize(png), { width: 64, height: 32 })
  assert.equal(checkPng(png, { width: 64, height: 32 }).width, 64)
  assert.throws(() => checkPng(Buffer.from('GIF89a, not a png at all, really not')), { code: 'ERR_BAD_OUTPUT' })
  assert.throws(() => checkPng(png, { width: 65 }), { code: 'ERR_BAD_OUTPUT' })
  assert.throws(() => checkPng('png'), { code: 'ERR_BAD_OUTPUT' })
  assert.throws(() => checkPng(Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES)])), { code: 'ERR_BAD_OUTPUT' })
})

test('a picture is no larger than was asked for, and never past 2048 a side', () => {
  // A side asked for, rounded up to a model's step, at least what the
  // smallest model makes; any side up to the most when none was asked for.
  assert.deepEqual([undefined, null, 0, 64, 512, 513, 1000, 1024, 2048, 5000, 1.5, '512'].map(sideLimit), [2048, 2048, 2048, 512, 512, 576, 1024, 1024, 2048, 2048, 2048, 2048])
  assert.equal(MAX_SIDE, 2048)
  const header = (width, height) => pngBytes(width, height, { whole: false })
  // A few hundred bytes of PNG may say any size: 16384 x 16384 is a
  // gigabyte for the app that decodes it.
  const huge = header(16384, 16384)
  assert.ok(huge.length < 200)
  assert.equal(pngSize(huge), null)
  assert.throws(() => checkPng(huge), { code: 'ERR_BAD_OUTPUT', message: 'The picture is larger than a picture may be (2048 pixels a side)' })
  assert.throws(() => checkPng(huge, { width: 16384, height: 16384 }), { code: 'ERR_BAD_OUTPUT' })
  assert.throws(() => checkPng(header(2049, 64)), { code: 'ERR_BAD_OUTPUT' })
  assert.throws(() => checkPng(header(64, 2 ** 31 - 1)), { code: 'ERR_BAD_OUTPUT' })
  assert.deepEqual(pngSize(header(2048, 2048)), { width: 2048, height: 2048 })
  assert.equal(checkPng(header(2048, 2048)).height, 2048)
  // What a result says of its size is kept within the same bound.
  assert.deepEqual(cleanImageInfo({ width: 16384, height: 2048 }), { mime: 'image/png', height: 2048 })
  assert.deepEqual(cleanProgress({ phase: 'start', width: 4096, height: 512 }), { phase: 'start', height: 512 })
  // Held to the request's own size: as asked, a step more, or the smallest
  // a model makes, and nothing past that.
  const asked = { width: 1000, height: 600 }
  for (const [w, h] of [[1000, 600], [1024, 640], [992, 592], [512, 512], [64, 64]]) assert.equal(checkPng(header(w, h), {}, asked).width, w)
  for (const [w, h] of [[1025, 600], [1000, 641], [2048, 2048], [1536, 1536]]) {
    assert.throws(() => checkPng(header(w, h), {}, asked), { code: 'ERR_BAD_OUTPUT', message: 'The picture is larger than was asked for' }, `${w} x ${h}`)
  }
  assert.equal(checkPng(header(512, 512), {}, { width: 64, height: 64 }).width, 512)
  assert.throws(() => checkPng(header(576, 512), {}, { width: 64, height: 64 }), { message: 'The picture is larger than was asked for' })
  // One side asked for leaves the other to the model, up to the most.
  assert.equal(checkPng(header(768, 2048), {}, { width: 768 }).height, 2048)
  assert.throws(() => checkPng(header(832, 512), {}, { width: 768 }), { message: 'The picture is larger than was asked for' })
  // No size asked for: any size a picture may have.
  assert.equal(checkPng(header(1536, 1536), {}, {}).width, 1536)
  // A file that is a PNG by its first bytes only is none.
  assert.throws(() => checkPng(Buffer.concat([huge.subarray(0, 8), Buffer.alloc(40)])), { message: 'The picture is not a PNG' })
})

test('picture models go only to the person\'s own devices, apart from the text models', () => {
  const raw = { v: 1, name: 'Studio', images: [SDXS, { id: 'flux2-klein-4b', name: 'FLUX.2 klein 4B' }, { id: '../x' }, SDXS, ...Array.from({ length: 20 }, (_, i) => ({ id: 'm' + i }))] }
  const own = validateAdvert(raw, { scope: 'private' })
  assert.deepEqual(own.images.slice(0, 2), [SDXS, { id: 'flux2-klein-4b', name: 'FLUX.2 klein 4B' }])
  assert.equal(own.images.length, 8)
  assert.deepEqual(own.storage.models, [])
  assert.equal(validateAdvert(raw, { scope: 'public' }).images, undefined)
  // An advert without any keeps its old shape.
  assert.equal('images' in validateAdvert({ v: 1 }, { scope: 'private' }), false)
})

test('a device asks another of the person\'s devices for a picture: progress, then the PNG', async (t) => {
  const { maker, asker, images } = await pair(t)
  // No text plan sees a picture model.
  assert.equal(asker.models().some((m) => m.id === SDXS.id), false)
  assert.equal(asker.plan({ model: SDXS.id }).ok, false)

  const { events, final } = await collect(asker.image({ prompt: 'a red fox', width: 256, height: 192, path: '/etc/hosts' }))
  assert.deepEqual(events[0], { route: { mode: 'image', executor: maker.id, executorName: 'Studio', local: false } })
  const phases = events.slice(1).map((e) => e.progress?.phase)
  assert.equal(phases[0], 'start')
  assert.ok(phases.includes('steps'))
  assert.deepEqual(images.calls[0].body, { prompt: 'a red fox', width: 256, height: 192 })
  assert.deepEqual(final.png, makePng(256, 192))
  assert.equal(final.mime, 'image/png')
  assert.equal(final.width, 256)
  assert.equal(final.height, 192)
  assert.equal(final.seed, 42)
  assert.equal(final.bytes, final.png.byteLength)
  assert.equal(final.route.executor, maker.id)
  assert.equal(maker._imaging, false)

  // A picture model the maker does not have: nobody to ask.
  await assert.rejects(collect(asker.image({ prompt: 'fox', model: 'z-image-turbo' })), { code: 'ERR_NO_ROUTE', message: 'None of your devices has that picture model' })
})

test('a picture job can be stopped, on both devices', async (t) => {
  const { asker, maker, images } = await pair(t, { images: fakeImages({ hold: true }) })
  const stop = new AbortController()
  const job = asker.image({ prompt: 'a slow fox' }, { signal: stop.signal })
  for (;;) {
    const { value } = await job.next()
    if (value?.progress?.phase === 'steps') break
  }
  const next = job.next()
  stop.abort()
  await assert.rejects(next, { code: 'ERR_ABORTED' })
  await waitFor(() => images.calls[0].aborted, { what: 'the maker to stop' })
  await waitFor(() => !maker._imaging, { what: 'the maker to be free' })
  // It makes the next one.
  images.release = null
  const again = fakeImages()
  maker.images.generate = again.generate
  const { final } = await collect(asker.image({ prompt: 'a quick fox' }))
  assert.equal(final.width, 512)
})

test('one picture at a time per device; another waits and asks again', async (t) => {
  const { asker, maker, images } = await pair(t, { images: fakeImages({ hold: true }) })
  const first = asker.image({ prompt: 'first' })
  for (;;) {
    const { value } = await first.next()
    if (value?.progress?.phase === 'steps') break
  }
  // The maker is busy: the second one waits, asks again, and is still
  // turned away when its time is up.
  const second = await failure(asker.image({ prompt: 'second', timeout: 3000 }))
  assert.equal(second.error.code, 'ERR_BUSY')
  assert.deepEqual(second.events, [{ waiting: { reason: 'busy', ahead: 0 } }])
  assert.equal(images.calls.length, 1)
  // Busy is not a failure.
  assert.equal(asker.cooldowns.has(maker.id), false)
  images.release()
  const { final } = await collect(first)
  assert.equal(final.width, 512)

  // A third waits while the maker is busy, and gets its picture once it is free.
  images.release = null
  const busy = asker.image({ prompt: 'busy one' })
  for (;;) {
    const { value } = await busy.next()
    if (value?.progress?.phase === 'steps') break
  }
  const holding = images.release
  images.release = null
  const third = collect(asker.image({ prompt: 'third' }))
  await sleep(300)
  holding()
  await collect(busy)
  // Asked again, the maker takes it.
  await waitFor(() => images.release, { what: 'the maker to take the third', timeout: 10_000 })
  images.release()
  const done = await third
  assert.deepEqual(done.events[0], { waiting: { reason: 'busy', ahead: 0 } })
  assert.deepEqual(done.events[1], { waiting: false })
  assert.ok(done.events[2].route)
  assert.equal(done.final.width, 512)
})

test('progress keeps a picture job alive; a silent one times out', async (t) => {
  // Each step comes well within the idle time, the whole job does not.
  const steady = await pair(t, { images: fakeImages({ steps: 12, every: 100 }), limits: { idleTimeout: 400 } })
  const { final } = await collect(steady.asker.image({ prompt: 'steady' }))
  assert.equal(final.width, 512)
  const quiet = await pair(t, { images: fakeImages({ silent: 1500 }), limits: { idleTimeout: 400 } })
  const { error } = await failure(quiet.asker.image({ prompt: 'quiet' }))
  assert.equal(error.code, 'ERR_TIMEOUT')
})

test('a picture that is not a PNG, or not the size it says, is refused on either side', async (t) => {
  const { asker, maker } = await pair(t, { images: fakeImages({ output: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>, not a png') }) })
  const made = await failure(asker.image({ prompt: 'fox' }))
  assert.equal(made.error.code, 'ERR_BAD_OUTPUT')
  // A device that sends one anyway: the asker checks it too.
  maker.images.generate = fakeImages().generate
  maker.router.sendImage = (reply) => reply(TYPES.RESULT, { finish_reason: 'stop', image: { width: 512, height: 512 } }, makePng(64, 64))
  const sent = await failure(asker.image({ prompt: 'fox' }))
  assert.equal(sent.error.code, 'ERR_BAD_OUTPUT')
  maker.router.sendImage = (reply) => reply(TYPES.RESULT, { finish_reason: 'stop', image: {} }, randomBytes(512))
  assert.equal((await failure(asker.image({ prompt: 'fox' }))).error.code, 'ERR_BAD_OUTPUT')
})

test('a device of the mesh that answers with a far larger picture than was asked for is refused before the app sees it', async (t) => {
  const { asker, maker } = await pair(t)
  // A member that runs its own code answers with a PNG header that says
  // 16384 x 16384: under 200 bytes on the wire, a gigabyte decoded.
  const answer = (width, height, said = { width, height }) => {
    maker.router.sendImage = (reply) => reply(TYPES.RESULT, { finish_reason: 'stop', image: said }, pngBytes(width, height, { whole: false }))
  }
  answer(16384, 16384)
  const huge = await failure(asker.image({ prompt: 'fox' }))
  assert.equal(huge.error.code, 'ERR_BAD_OUTPUT')
  assert.equal(huge.error.message, 'The picture is larger than a picture may be (2048 pixels a side)')
  // Saying nothing of its size, or another size, changes nothing: the size
  // is read from the picture's own bytes.
  answer(16384, 16384, {})
  assert.equal((await failure(asker.image({ prompt: 'fox' }))).error.code, 'ERR_BAD_OUTPUT')
  answer(16384, 16384, { width: 512, height: 512 })
  assert.equal((await failure(asker.image({ prompt: 'fox' }))).error.code, 'ERR_BAD_OUTPUT')
  // Within the most a picture may be, but far past what was asked for.
  answer(2048, 2048)
  const larger = await failure(asker.image({ prompt: 'fox', width: 256, height: 256 }))
  assert.equal(larger.error.code, 'ERR_BAD_OUTPUT')
  assert.equal(larger.error.message, 'The picture is larger than was asked for')
  // Nothing of any of them reached the caller.
  for (const run of [huge, larger]) assert.ok(run.events.every((event) => !event.png))
  // A model that makes its smallest size for a smaller ask, and one that
  // rounds a side up to its step, are what real engines do: both pass.
  answer(512, 512)
  const small = (await collect(asker.image({ prompt: 'fox', width: 256, height: 256 }))).final
  assert.deepEqual([small.width, small.height], [512, 512])
  answer(1024, 640)
  const stepped = (await collect(asker.image({ prompt: 'fox', width: 1000, height: 600 }))).final
  assert.deepEqual([stepped.width, stepped.height], [1024, 640])
  // And with no size asked for, the model's own, up to the most.
  answer(1536, 1024)
  assert.equal((await collect(asker.image({ prompt: 'fox' }))).final.width, 1536)
})

test('a picture this device makes itself is held to the most a picture may be too', async (t) => {
  const mesh = await createMesh(t, net.bootstrap, { name: 'Studio', network: false, images: fakeImages({ output: pngBytes(4096, 4096, { whole: false }) }) })
  const made = await failure(mesh.image({ prompt: 'fox' }))
  assert.equal(made.error.code, 'ERR_BAD_OUTPUT')
})

test('no picture jobs over the public mesh, and none for a kind a device does not know', async (t) => {
  const images = fakeImages()
  const maker = await createMesh(t, net.bootstrap, { name: 'Studio', transport: tcpTransport, engine: new FakeEngine({ models: [fakeModel()] }), images, public: { serve: true } })
  const stranger = await createMesh(t, net.bootstrap, { name: 'Stranger', transport: tcpTransport, engine: new FakeEngine() })
  t.after(() => Promise.all([maker, stranger].map((m) => m.engine.close())))
  await linkPublic([maker, stranger], 'peer-llm-test-image-' + randomBytes(4).toString('hex'), [{ serve: true }, { use: true }])

  // The stranger never hears of its picture models, so never asks...
  assert.deepEqual(stranger.imageModels(), [])
  await assert.rejects(collect(stranger.image({ prompt: 'fox' })), { code: 'ERR_NO_ROUTE' })
  // ...and asked anyway, the maker refuses before anything runs.
  const publicId = maker.public.manager.id
  await assert.rejects(collect(stranger.router.remote(publicId, { kind: 'image', body: { prompt: 'fox' } })), { code: 'ERR_NOT_SERVING', message: 'Pictures are made only for your own devices' })
  assert.equal(images.calls.length, 0)
  // A kind a device does not know is refused, as an older device refuses
  // 'image'.
  await assert.rejects(collect(stranger.router.remote(publicId, { kind: 'video', model: { id: 'a'.repeat(64) }, body: {} })), { code: 'ERR_BAD_REQUEST', message: 'Unknown request kind' })
})

test('a device makes its own picture with its own hook, and lends it only while it lends', async (t) => {
  const own = fakeImages()
  const { asker, maker } = await pair(t, { askerImages: own })
  const { events, final } = await collect(asker.image({ prompt: 'here' }))
  assert.equal(events[0].route.local, true)
  assert.equal(own.calls.length, 1)
  assert.equal(final.width, 512)
  // Lending off: the maker's adverts stop listing pictures, and it refuses.
  await maker.configure({ share: { enabled: false } })
  maker.advertise()
  await waitFor(() => !asker.imageModels().some((m) => m.peers.length), { what: 'the asker to hear the maker stopped', timeout: 5000 })
  await assert.rejects(collect(asker.router.remote(maker.id, { kind: 'image', body: { prompt: 'fox' } })), { code: 'ERR_NOT_SERVING' })
})
