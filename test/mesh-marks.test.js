// The person's word on a device (markDevice): 'never' plans nothing on it,
// and runs nothing here for a stranger so marked; 'prefer' picks it first at
// about the same cost, and leaves a stranger a stranger. Kept on this device
// only.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Mesh } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { CEILING, PUBLIC_START } from '../lib/trust.js'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, linkPublic, isLinked, waitFor, collect, failure, text, tcpTransport } from './helpers/net.js'
import { pngBytes } from './helpers/pictures.js'

let net
before(async () => { net = await testnet(29741) })
after(() => net.destroy())

// Round trips on a busy machine can pass the bounds; these tests are about
// marks, not distance.
const NEAR = { constraints: { maxLatencyMs: 60_000, maxStageLatencyMs: 60_000 } }

const MESSAGES = [{ role: 'user', content: 'hi' }]
let topics = 0

function publicTopic () {
  return `peer-llm-marks-${process.pid}-${++topics}`
}

const peer = (mesh, id) => mesh.peers().find((p) => p.id === id)

test('never: nothing is planned on the device, and the request goes to another or says why', async (t) => {
  const model = fakeModel({ name: 'Shared-1B' })
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop', scheduler: NEAR })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine({ models: [model], compute: 400 }) })
  // Slow per token too: the chat below measures Mini, and a fake engine with
  // no delay would measure faster than Studio and win the last plan.
  const c = await createMesh(t, net.bootstrap, { name: 'Mini', engine: new FakeEngine({ models: [model], compute: 100, delay: 25 }) })
  await link([a, b, c])
  await waitFor(() => a.models()[0]?.peers.length === 2, { what: 'both adverts' })
  assert.equal(a.plan({ model: model.id }).executor, b.id)

  assert.deepEqual(await a.markDevice(b.id, 'never'), [{ id: b.id, mark: 'never' }])
  assert.equal(peer(a, b.id).mark, 'never')
  assert.equal(peer(a, c.id).mark, null)
  // Its models are not in reach from here, and nothing runs there.
  assert.deepEqual(a.models()[0].peers.map((p) => p.id), [c.id])
  for (const ref of [model.id, 'auto', undefined]) assert.equal(a.plan({ model: ref, messages: MESSAGES }).executor, c.id, String(ref))
  assert.equal(a.graph().nodes.some((n) => n.id === b.id), false)
  const ran = await collect(a.chat({ model: 'auto', messages: MESSAGES }))
  assert.equal(ran.final.route.executor, c.id)
  assert.equal(b.engine.calls.length, 0)

  // Both set to never use: the person hears that, not "download a model".
  await a.markDevice(c.id, 'never')
  const plan = a.plan({ model: 'auto', messages: MESSAGES })
  assert.equal(plan.ok, false)
  assert.equal(plan.cause, 'never-used')
  assert.deepEqual(plan.idle.map((d) => d.name).sort(), ['Mini', 'Studio'])
  const { error } = await failure(a.chat({ messages: MESSAGES }))
  assert.equal(error.code, 'ERR_NO_ROUTE')
  assert.match(error.message, /^(Studio and Mini|Mini and Studio) have models, but you set them to never use$/)
  const named = await failure(a.chat({ model: 'shared-1b:q4_0', messages: MESSAGES }))
  assert.match(named.error.message, /^shared-1b:q4_0 is on .+, which you set to never use$/)
  assert.equal(b.engine.calls.length + c.engine.calls.length, 1)

  // Auto again, as the apps say it, or as they said it before: the
  // scheduler decides alone.
  await a.markDevice(b.id, 'auto')
  await a.markDevice(c.id, null)
  await a.markDevice(b.id, 'prefer')
  await a.markDevice(b.id, 'normal')
  assert.deepEqual(a.deviceMarks(), [])
  assert.equal(a.plan({ model: model.id }).executor, b.id)
})

test('an own device set to never use can still use this one, and makes no pictures for it', async (t) => {
  const model = fakeModel()
  const images = { models: () => [{ id: 'sdxs-512', name: 'SDXS 512' }], generate: async () => { throw new Error('not here') } }
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new FakeEngine({ models: [model] }) })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine(), images })
  await link([a, b])
  await waitFor(() => a.imageModels().length === 1 && b.models().length === 1, { what: 'adverts' })
  await a.markDevice(b.id, 'never')
  assert.deepEqual(a.imageModels(), [])
  await assert.rejects(collect(a.image({ prompt: 'a fox' })), { code: 'ERR_NO_ROUTE', message: 'None of your devices can make pictures' })
  // b is not marked on b: it asks a, and a runs it.
  const ran = await collect(b.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(ran.final.route.executor, a.id)
  assert.equal(a.engine.calls.length, 1)
})

test('prefer: of the person\'s devices that make pictures, a preferred one is asked first', async (t) => {
  const made = []
  const images = (name) => ({
    models: () => [{ id: 'sdxs-512', name: 'SDXS 512' }],
    async generate (body, { onProgress }) {
      made.push(name)
      onProgress({ phase: 'start', seed: 1, width: 64, height: 64, steps: 1 })
      return pngBytes(64, 64)
    }
  })
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const b = await createMesh(t, net.bootstrap, { name: 'Studio', engine: new FakeEngine(), images: images('Studio') })
  const c = await createMesh(t, net.bootstrap, { name: 'Mini', engine: new FakeEngine(), images: images('Mini') })
  await link([a, b, c])
  await waitFor(() => a.imageModels()[0]?.peers.length === 2, { what: 'both picture adverts' })
  const first = a._imageTarget(null).name
  const other = first === 'Studio' ? c : b
  await a.markDevice(other.id, 'prefer')
  const { final } = await collect(a.image({ prompt: 'a fox', width: 64, height: 64 }))
  assert.equal(final.route.executor, other.id)
  assert.deepEqual(made, [other.name])
})

test('prefer: an own device a little slower is picked first, a much slower one is not', async (t) => {
  const model = fakeModel()
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop', scheduler: NEAR })
  const fast = await createMesh(t, net.bootstrap, { name: 'Fast', engine: new FakeEngine({ models: [model], compute: 110 }) })
  const slow = await createMesh(t, net.bootstrap, { name: 'Slow', engine: new FakeEngine({ models: [model], compute: 100 }) })
  const slowest = await createMesh(t, net.bootstrap, { name: 'Slowest', engine: new FakeEngine({ models: [model], compute: 40 }) })
  await link([a, fast, slow, slowest])
  await waitFor(() => a.models()[0]?.peers.length === 3, { what: 'the adverts' })
  assert.equal(a.plan({ model: model.id }).executor, fast.id)
  await a.markDevice(slow.id, 'prefer')
  assert.equal(peer(a, slow.id).mark, 'prefer')
  assert.equal(a.graph().nodes.find((n) => n.id === slow.id).prefer, true)
  assert.equal(a.plan({ model: model.id }).executor, slow.id)
  // Preferring the slowest does not make it win.
  await a.markDevice(slowest.id, 'prefer')
  await a.markDevice(slow.id, null)
  assert.equal(a.plan({ model: model.id }).executor, fast.id)
  await a.markDevice(slow.id, 'prefer')
  const ran = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(ran.final.route.executor, slow.id)
})

test('prefer: a preferred device that loaded the model for an answer gets the next one too', async (t) => {
  const model = fakeModel()
  const tokens = Array.from({ length: 12 }, (_, i) => ` ${i + 1}`)
  const a = await createMesh(t, net.bootstrap, { name: 'Laptop', scheduler: NEAR, engine: new FakeEngine({ models: [model], tokens }) })
  const b = await createMesh(t, net.bootstrap, { name: 'Home server', engine: new FakeEngine({ models: [model], tokens, delay: 1, loadDelay: 1500 }) })
  await link([a, b])
  await waitFor(() => a.models()[0]?.peers.length === 1, { what: 'the advert' })
  // This device ran it first: its own speed is measured.
  await a.markDevice(b.id, 'never')
  assert.equal((await collect(a.chat({ model: model.id, messages: MESSAGES }))).final.route.executor, a.id)
  await a.markDevice(b.id, 'prefer')
  await waitFor(() => a.models()[0]?.peers.length === 1, { what: 'its models again' })
  const first = await collect(a.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(first.final.route.executor, b.id)
  // Its speed counts from its first token, as this device's own does: the
  // time its model took to load is not its speed.
  const seen = a.observed.get(b.id + ':' + model.id)
  assert.ok(seen > 0 && seen < 100, String(seen))
  assert.equal(a.plan({ model: model.id }).executor, b.id)
  assert.equal((await collect(a.chat({ model: model.id, messages: MESSAGES }))).final.route.executor, b.id)
})

test('a split lets go of a device set to never use, and plans without it', async (t) => {
  const model = fakeModel()
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: NEAR, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const one = await createMesh(t, net.bootstrap, { name: 'One', transport: tcpTransport, engine: new FakeEngine({ memory: 2 * GiB, stageKey: 0x11 }) })
  const two = await createMesh(t, net.bootstrap, { name: 'Two', transport: tcpTransport, engine: new FakeEngine({ memory: 2 * GiB, stageKey: 0x22 }) })
  t.after(() => Promise.all([h, one, two].map((m) => m.engine.close())))
  await link([h, one, two])
  await waitFor(() => h.peers().every((p) => p.fresh && p.rtt !== null), { what: 'round trips' })
  const first = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(first.final.route.mode, 'pipeline')
  // The head and one lender hold it: set that one to never use.
  const [lent] = h.sessions.get(model.id).stages.filter((s) => !s.head).map((s) => s.id)
  const [used, other] = lent === one.id ? [one, two] : [two, one]
  assert.equal(used.engine.stages.length, 1)

  await h.markDevice(used.id, 'never')
  assert.equal(h.sessions.has(model.id), false)
  assert.equal(h._livePlan(model.id), null)
  const next = await collect(h.chat({ messages: MESSAGES }))
  assert.equal(text(next.events), 'Hello, world')
  assert.deepEqual(h.sessions.get(model.id).stages.filter((s) => !s.head).map((s) => s.id), [other.id])
  assert.equal(used.engine.stages.length, 1)
})

test('marks are kept on this device only, checked, and saved', async (t) => {
  const storage = new MemoryStorage()
  const a = new Mesh({ storage, network: false })
  await a.ready()
  const other = 'ab'.repeat(32)
  for (const [id, mark] of [[a.id, 'never'], [Buffer.from(a.keys.public.publicKey).toString('hex'), 'prefer'], ['nope', 'never'], [other, 'block'], [other, 1]]) {
    await assert.rejects(a.markDevice(id, mark), { code: 'ERR_BAD_REQUEST' }, `${id} ${mark}`)
  }
  await a.markDevice(other, 'never')
  // What a device tells its peers says nothing of it.
  assert.equal(JSON.stringify(a._advert('private')).includes(other), false)
  assert.equal(JSON.stringify(a._advert('public')).includes(other), false)
  assert.deepEqual(a.status().marks, [{ id: other, mark: 'never' }])
  await a.close()
  assert.deepEqual(await storage.get('marks'), { [other]: 'never' })

  // A garbled file loses only what is garbled.
  await storage.put('marks', { [other]: 'never', ['cd'.repeat(32)]: 'trust', bad: 'prefer' })
  const b = new Mesh({ storage, network: false })
  await b.ready()
  assert.deepEqual(b.deviceMarks(), [{ id: other, mark: 'never' }])
  await b.close()
})

// The public mesh: strangers on the test network, each with its own keys.

async function strangers (t, n, opts = {}) {
  const model = fakeModel({ name: 'Open-1B' })
  const list = []
  for (let i = 0; i < n; i++) list.push(await createMesh(t, net.bootstrap, { name: 'Stranger ' + i, engine: new FakeEngine({ models: [model], ...opts }) }))
  return { model, list }
}

test('the public mesh: how many devices this one sees and how many lend', async (t) => {
  const { list } = await strangers(t, 2)
  const idle = await createMesh(t, net.bootstrap, { name: 'Idle' })
  const h = await createMesh(t, net.bootstrap, { name: 'Me' })
  assert.deepEqual([h.status().public.seen, h.status().public.lending], [0, 0])
  await linkPublic([...list, idle, h], publicTopic(), [{ serve: true }, { serve: true }, {}, { use: true }])
  await waitFor(() => h.status().public.lending === 2, { what: 'the lenders\' adverts' })
  const { public: pub } = h.status()
  assert.equal(pub.connected, true)
  assert.equal(pub.seen, 3)
  // Off, there is nothing to see.
  await h.setPublic({ enabled: false, use: false })
  assert.deepEqual([h.status().public.seen, h.status().public.lending, h.status().public.connected], [0, 0, false])
})

test('strangers: never leaves one out, prefer picks one first and keeps it a stranger', async (t) => {
  const { model, list: [p, q] } = await strangers(t, 2)
  const own = await createMesh(t, net.bootstrap, { name: 'Own' })
  const h = await createMesh(t, net.bootstrap, { name: 'Me', scheduler: NEAR })
  await link([own, h])
  await linkPublic([p, q, h], publicTopic(), [{ serve: true }, { serve: true }, { use: true }])
  await waitFor(() => h.models()[0]?.peers.length === 2, { what: 'both strangers\' adverts' })
  const pid = p.public.manager.id
  const qid = q.public.manager.id
  const first = h.plan({ model: model.id }).executor
  const other = first === pid ? qid : pid

  // Never: the other one runs it, and the marked one gets nothing.
  await h.markDevice(first, 'never')
  assert.equal(h.plan({ model: model.id }).executor, other)
  const ran = await collect(h.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(ran.final.route.executor, other)
  assert.equal(ran.final.route.public, true)
  assert.equal((first === pid ? p : q).engine.calls.length, 0)

  // Prefer: picked first, at the top of the public range, still public.
  await h.markDevice(first, null)
  await h.markDevice(other, 'prefer')
  assert.equal(h.plan({ model: model.id }).executor, other)
  const node = h.graph({ includePublic: true }).nodes.find((n) => n.id === other)
  assert.equal(node.trust, CEILING)
  assert.equal(node.prefer, true)
  // Its score as it stands, apart from the mark.
  assert.ok(peer(h, other).trust >= PUBLIC_START)
  assert.ok(peer(h, other).trust < CEILING)
  // Never for what stays on the person's own devices.
  for (const request of [{ public: false }, { agent: true }, { local: true }]) {
    assert.equal(h.plan({ model: model.id, ...request }).ok, false, JSON.stringify(request))
  }
  // Never past minTrust 1, and never a stage.
  assert.equal(h.plan({ model: model.id, constraints: { minTrust: 1 } }).ok, false)
  assert.equal(h.plan({ model: model.id, mode: 'pipeline' }).ok, false)
  // Off with public use off.
  await h.setPublic({ use: false })
  assert.equal(h.plan({ model: model.id }).ok, false)
  await h.setPublic({ use: true })
  // And never when an own device can run it.
  const mine = await createMesh(t, net.bootstrap, { name: 'Mine', engine: new FakeEngine({ models: [model], compute: 5 }) })
  await mine.join(own.invite(own.meshes()[0].id))
  await mine.private.swarm.flush()
  await waitFor(() => isLinked(h, mine), { what: 'the own device\'s advert and round trip' })
  assert.equal(h.plan({ model: model.id }).executor, mine.id)
})

test('a stranger set to never use gets nothing run here, and hears only "not serving"', async (t) => {
  const { model, list: [s] } = await strangers(t, 1)
  const q = await createMesh(t, net.bootstrap, { name: 'Asker' })
  await linkPublic([s, q], publicTopic(), [{ serve: true }, { use: true }])
  await waitFor(() => q.models().length === 1, { what: 'the advert' })
  const qid = q.public.manager.id
  await s.markDevice(qid, 'never')
  assert.equal(peer(s, qid).mark, 'never')
  const { error } = await failure(q.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(error.code, 'ERR_NOT_SERVING')
  assert.equal(error.message, 'This device does not run models for the public mesh')
  assert.equal(s.engine.calls.length, 0)
  // Cleared, it runs again (once q's rest after the refusal is over).
  await s.markDevice(qid, null)
  q.cooldowns.clear()
  const ran = await collect(q.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(ran.final.route.public, true)
  assert.equal(s.engine.calls.length, 1)
})
