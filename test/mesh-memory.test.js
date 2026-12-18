// Memory as it is now: a model a device runs already is where requests for
// it go, whatever memory that device has left, so no second copy is loaded
// anywhere; a device takes a part of a split model only when it has the
// memory for it now, not when it had it at its last advert; and what a
// device lends never limits what its own requests can use.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, MiB, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, waitFor, collect, tcpTransport } from './helpers/net.js'
import { validateAdvert } from '../lib/capabilities.js'
import { planError, capabilitiesMoved } from '../lib/mesh.js'

let net
before(async () => { net = await testnet(27640) })
after(() => net.destroy())

const MESSAGES = [{ role: 'user', content: 'hi' }]
// Round trips on a busy machine can pass the 25 ms stage bound.
const LOOSE = { constraints: { maxStageLatencyMs: 1000 } }

function runsHere (mesh, other, modelId) {
  return mesh.graph().nodes.some((n) => n.id === other.id && n.running.includes(modelId))
}

test('a device that runs the model now gets the requests for it, though its free memory no longer holds the model', async (t) => {
  const model = fakeModel()
  // Its own chats loaded the model: what is left free cannot hold it again.
  const laptop = await createMesh(t, net.bootstrap, { name: 'Laptop', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * GiB, free: 300 * MiB, loaded: [model.id] }) })
  // A smaller device with room to lend for a split, and no copy of the model.
  const small = await createMesh(t, net.bootstrap, { name: 'Small', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 2 * GiB }) })
  t.after(() => Promise.all([laptop, small].map((m) => m.engine.close?.())))
  await link([laptop, small])
  await waitFor(() => runsHere(small, laptop, model.id), { what: 'the small device to hear the model runs on the laptop' })

  // Counting free memory alone, only the laptop and the small device together
  // hold it: a split, which would load a second copy and put part of it on
  // the small device. The copy that runs is used instead.
  const plan = small.plan({ model: model.id })
  assert.equal(plan.ok, true, plan.reason)
  assert.equal(plan.mode, 'delegate')
  assert.equal(plan.executor, laptop.id)
  assert.equal(plan.running, true)
  // The laptop plans its own request the same way.
  const own = laptop.plan({ model: model.id })
  assert.equal(own.mode, 'delegate')
  assert.equal(own.executor, laptop.id)

  const { final } = await collect(small.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(final.route.executor, laptop.id)
  assert.equal(laptop.engine.calls.length, 1)
  assert.equal(laptop.engine.calls[0].layout, null)
  assert.deepEqual(small.engine.stages, [])
})

test('a model that stops running here stops being sent here for nothing', async (t) => {
  const model = fakeModel({ name: 'Stops-1B' })
  const laptop = await createMesh(t, net.bootstrap, { name: 'Laptop', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * GiB, free: 300 * MiB, loaded: [model.id] }) })
  const small = await createMesh(t, net.bootstrap, { name: 'Small', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 2 * GiB }) })
  await link([laptop, small])
  await waitFor(() => runsHere(small, laptop, model.id), { what: 'the running model to be heard of' })
  // Let go of, as llama.cpp's idle timer does: the next advert says so at
  // once, and the laptop is planned by its memory again.
  laptop.engine.loaded = []
  laptop.engine.emit('instance', { model: model.id, key: 'local', state: 'stopped' })
  await waitFor(() => !runsHere(small, laptop, model.id), { what: 'the stop to be heard of' })
  const plan = small.plan({ model: model.id })
  assert.notEqual(plan.running, true)
})

test('strangers on the public mesh are not told which models run here, nor which ran', async (t) => {
  const model = fakeModel({ name: 'Private-1B' })
  const mesh = await createMesh(t, net.bootstrap, { name: 'Laptop', engine: new FakeEngine({ models: [model], loaded: [model.id] }) })
  await mesh._refreshCapabilities()
  assert.equal(mesh._advert('private').storage.models[0].running, true)
  assert.equal(mesh._advert('public').storage.models[0].running, undefined)
  // The speed a run here measured goes to the person's own devices only.
  await collect(mesh.chat({ model: model.id, messages: [{ role: 'user', content: 'hi' }] }))
  assert.ok(mesh._advert('private').compute.tps[model.id] > 0)
  assert.deepEqual(validateAdvert(mesh._advert('public'), { scope: 'public' }).compute.tps, {})
})

test('a device takes a part of a split model only with the memory for it now', async (t) => {
  const stage = await createMesh(t, net.bootstrap, { name: 'Stage', transport: tcpTransport, engine: new FakeEngine({ memory: 8 * GiB }) })
  await stage._refreshCapabilities()
  const head = { id: 'b'.repeat(64), scope: 'private' }
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), true)
  // Apps opened since its last advert took memory: a head planning from
  // that advert asks for more than is free now, and is turned away rather
  // than pushing this device into swap.
  stage.engine.free = 3 * GiB
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), false)
  assert.equal(await stage.pipelines.canStage(head, { budget: 3 * GiB }), true)
  // A part a little over what is free still fits within the slack.
  assert.equal(await stage.pipelines.canStage(head, { budget: 3.1 * GiB }), true)
})

test('what a device lends does not limit its own requests, and a limit the person sets is lent as set', async (t) => {
  // A model that needs about 3 GiB. On its own the device lends 2 GiB of the
  // 4.3 GiB it can hold, as an 8 GB Mac does, keeping room for its apps.
  const model = fakeModel({ name: 'Own-3B', layerBytes: 352 * MiB })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4.3 * GiB, lend: 2 * GiB }) })
  const other = await createMesh(t, net.bootstrap, { name: 'Other', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: GiB }) })
  t.after(() => Promise.all([mac, other].map((m) => m.engine.close?.())))
  assert.equal(mac.budget(), 2 * GiB)
  assert.equal(mac.status().share.budget, 2 * GiB)
  // Its own request has all 4.3 GiB.
  const own = mac.plan({ model: model.id })
  assert.equal(own.ok, true, own.reason)
  assert.equal(own.executor, mac.id)
  const { final } = await collect(mac.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(final.route.executor, mac.id)
  assert.equal(mac.engine.calls.at(-1).budget, undefined)

  await link([mac, other])
  await waitFor(() => other.graph().nodes.some((n) => n.id === mac.id && n.capacity === 2 * GiB), { what: 'the other device to hear what the Mac lends' })
  assert.equal(other.plan({ model: model.id }).ok, false, 'the Mac does not lend enough for it')
  // The person lends 4 GiB: more than it lends on its own, and lent as set.
  await mac.configure({ share: { memoryLimit: 4 * GiB } })
  assert.equal(mac.budget(), 4 * GiB)
  await waitFor(() => other.graph().nodes.some((n) => n.id === mac.id && n.capacity === 4 * GiB), { what: 'the other device to hear the new limit' })
  const plan = other.plan({ model: model.id })
  assert.equal(plan.ok, true, plan.reason)
  assert.equal(plan.executor, mac.id)
  // llama-server started for it is held to the limit.
  const lent = await collect(other.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(lent.final.route.executor, mac.id)
  assert.deepEqual(mac.engine.calls.at(-1).budget, { memory: 4 * GiB, ram: 0 })
  // More than it can hold is lent as all it can hold.
  await mac.configure({ share: { memoryLimit: 16 * GiB } })
  assert.equal(mac.budget(), 4.3 * GiB)
})

// Another device's request, as the router hands it over.
function serve (mesh, model) {
  return collect(mesh._serve({ kind: 'chat', model: { id: model.id }, body: { messages: MESSAGES } }, { signal: null, peer: { id: 'b'.repeat(64), scope: 'private' } }))
}

test('lending on its own, a device keeps its room in RAM for experts too', async (t) => {
  const model = fakeModel({ name: 'Room-1B' })
  // 9 GiB for models and 3 GiB of RAM past them, 10 GiB lent in all.
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', engine: new FakeEngine({ models: [model], memory: 9 * GiB, ram: 3 * GiB, lend: 10 * GiB }) })
  await mac._refreshCapabilities()
  assert.equal(mac.budget(), 9 * GiB)
  assert.equal(mac._advert('private').memory.ram, GiB)
  // Its own requests have all of it.
  assert.equal(mac._selfNode().capacity, 9 * GiB)
  assert.equal(mac._selfNode().ram, 3 * GiB)
  // llama-server started for another device is held to what it lends.
  await serve(mac, model)
  assert.deepEqual(mac.engine.calls.at(-1).budget, { memory: 9 * GiB, ram: GiB })
  // A device that lends all it has tells llama-server nothing.
  mac.engine.lend = 12 * GiB
  await mac._refreshCapabilities()
  await serve(mac, model)
  assert.equal(mac.engine.calls.at(-1).budget, undefined)
  // A limit the person sets takes the place of the device's own.
  await mac.configure({ share: { memoryLimit: 16 * GiB } })
  assert.equal(mac._advert('private').memory.ram, 3 * GiB)
  await mac.configure({ share: { memoryLimit: 4 * GiB } })
  assert.equal(mac.budget(), 4 * GiB)
  assert.equal(mac._advert('private').memory.ram, 0)
})

test('a device asked to load a model for another measures its memory first: a card held at its last look may be free now', async (t) => {
  const model = fakeModel({ name: 'Fresh-1B' })
  // At its last look another program held the card: 300 MiB free.
  class Held extends FakeEngine {
    async capabilities (opts) {
      if (opts?.fresh) this.free = undefined
      return super.capabilities(opts)
    }
  }
  const pc = await createMesh(t, net.bootstrap, { name: 'PC', engine: new Held({ models: [model], memory: 4 * GiB, free: 300 * MiB }) })
  await pc._refreshCapabilities()
  assert.equal(pc.plan({ model: model.id }).ok, false)
  const { final } = await serve(pc, model)
  assert.equal(final.done, true)
  assert.equal(pc.engine.calls.length, 1)
  assert.equal(pc.engine.asked.some((o) => o.fresh === true), true)
  // A model that runs here already is not measured again for it.
  pc.engine.loaded = [model.id]
  const before = pc.engine.asked.length
  await serve(pc, model)
  assert.equal(pc.engine.asked.slice(before).some((o) => o.fresh === true), false)
})

test('a device under memory pressure takes no part of a split, whatever it lends', async (t) => {
  const stage = await createMesh(t, net.bootstrap, { name: 'Stage', transport: tcpTransport, engine: new FakeEngine({ memory: 8 * GiB, pressure: 'normal' }) })
  await stage._refreshCapabilities()
  const head = { id: 'c'.repeat(64), scope: 'private' }
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), true)
  // The system says memory is short: a part would push it into swap.
  // Its memory was measured again for the part, a graphics card's too.
  assert.equal(stage.engine.asked.at(-1).fresh, true)
  stage.engine.pressure = 'warn'
  assert.equal(await stage.pipelines.canStage(head, { budget: GiB }), false)
  stage.engine.pressure = 'critical'
  assert.equal(await stage.pipelines.canStage(head, { budget: GiB }), false)
  // A system that cannot tell, or a failed check, is judged by memory alone.
  stage.engine.pressure = null
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), true)
  stage.engine.memoryPressure = async () => { throw new Error('no sysctl') }
  const warnings = []
  stage.on('warning', (err) => warnings.push(err))
  assert.equal(await stage.pipelines.canStage(head, { budget: 4 * GiB }), true)
  assert.equal(warnings.length, 1)
})

test('a device under memory pressure loads no model for another device, but answers with one it runs already', async (t) => {
  const model = fakeModel({ name: 'Pressed-1B' })
  const lender = await createMesh(t, net.bootstrap, { name: 'Lender', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 4 * GiB, pressure: 'warn' }) })
  const asker = await createMesh(t, net.bootstrap, { name: 'Asker', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ memory: 512 * MiB }) })
  t.after(() => Promise.all([lender, asker].map((m) => m.engine.close?.())))
  await link([lender, asker])
  await waitFor(() => asker.models().some((m) => m.id === model.id), { what: 'the asker to hear of the model' })

  // Loading it would push the lender into swap: it says it is busy, which
  // is not held against it, and nothing was started. With nowhere else to
  // go the asker waits and asks again, and fails busy once its time is up.
  const err = await collect(asker.chat({ model: model.id, messages: MESSAGES, timeout: 3000 })).then(() => null, (e) => e)
  assert.equal(err?.code, 'ERR_BUSY')
  assert.equal(lender.engine.calls.length, 0)
  assert.equal(asker.cooldowns.has(lender.id), false)

  // Once the model runs there, it costs no more memory to answer with it.
  lender.engine.loaded = [model.id]
  lender._broadcastSoon?.()
  await waitFor(() => runsHere(asker, lender, model.id), { what: 'the asker to hear the model runs on the lender' })
  const { final } = await collect(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(final.route.executor, lender.id)
  assert.equal(lender.engine.calls.length, 1)

  // With the pressure gone, a stopped model loads again.
  lender.engine.loaded = []
  lender.engine.pressure = 'normal'
  const again = await collect(asker.chat({ model: model.id, messages: MESSAGES }))
  assert.equal(again.final.route.executor, lender.id)
})

test('a split whose stage cannot lend the planned part now fails as a refusal, not a swap', async (t) => {
  const model = fakeModel({ name: 'Split-1B' })
  // The head holds the model but not alone; the stage lends what is left.
  const h = await createMesh(t, net.bootstrap, { name: 'Head', transport: tcpTransport, scheduler: LOOSE, engine: new FakeEngine({ models: [model], memory: 700 * MiB }) })
  const s = await createMesh(t, net.bootstrap, { name: 'Stage', transport: tcpTransport, engine: new FakeEngine({ memory: 2 * GiB }) })
  t.after(() => Promise.all([h, s].map((m) => m.engine.close?.())))
  await link([h, s])
  await waitFor(() => h.graph().nodes.some((n) => n.id === s.id && n.capacity > GiB), { what: 'the head to hear what the stage lends' })
  const plan = h.plan({ model: model.id })
  assert.equal(plan.mode, 'pipeline', plan.reason)
  // The stage's memory goes to other apps before the head asks for its part.
  s.engine.free = 64 * MiB
  const err = await collect(h.chat({ model: model.id, messages: MESSAGES })).then(() => null, (e) => e)
  assert.ok(err, 'the chat fails')
  assert.deepEqual(s.engine.stages, [], 'the stage started nothing')
})

test('with no device lending one, the answer names the device that has the model and why it lends nothing', async (t) => {
  const model = fakeModel({ name: 'Idle-1B' })
  const studio = await createMesh(t, net.bootstrap, { name: 'Studio', transport: tcpTransport, engine: new FakeEngine({ models: [model] }), share: { enabled: false, why: 'battery' } })
  const laptop = await createMesh(t, net.bootstrap, { name: 'Laptop', transport: tcpTransport, engine: new FakeEngine() })
  t.after(() => Promise.all([studio, laptop].map((m) => m.engine.close?.())))
  await link([studio, laptop])
  await waitFor(() => laptop.peers().find((p) => p.id === studio.id)?.why === 'battery', { what: 'the laptop to hear why Studio lends nothing' })

  // Automatic, and the model by its name: Studio has it and is on battery.
  const auto = laptop.plan({ model: 'auto', messages: MESSAGES })
  assert.equal(auto.ok, false)
  assert.equal(auto.cause, 'not-lending')
  assert.deepEqual(auto.idle, [{ id: studio.id, name: 'Studio', why: 'battery' }])
  const named = laptop.plan({ model: 'idle-1b:q4_0' })
  assert.equal(named.cause, 'not-lending')
  const err = await collect(laptop.chat({ model: 'auto', messages: MESSAGES })).then(() => null, (e) => e)
  assert.equal(err.code, 'ERR_NO_ROUTE')
  assert.equal(err.message, 'Studio has a model but lends nothing now (it is on battery)')
  const byName = await collect(laptop.chat({ model: model.id, messages: MESSAGES })).then(() => null, (e) => e)
  // Asked by its id, the model is named by its alias.
  assert.equal(byName.message, 'idle-1b:q4_0 is on Studio, which lends nothing now (it is on battery)')
  assert.equal(named.asked, 'idle-1b:q4_0')
  // A model no device has stays unknown.
  assert.equal(laptop.plan({ model: 'other-7b:q4_0' }).cause, undefined)

  // Lending turned off: that is why. On again: it runs there.
  await studio.configure({ share: { enabled: false } })
  studio.advertise()
  await waitFor(() => laptop.peers().find((p) => p.id === studio.id)?.why === 'off', { what: 'off' })
  assert.match(planError(laptop.plan({ model: 'auto', messages: MESSAGES })), /lends nothing now \(lending is off there\)$/)
  await studio.configure({ share: { enabled: true } })
  studio.advertise()
  await waitFor(() => laptop.plan({ model: 'auto', messages: MESSAGES }).ok, { what: 'Studio to lend again' })
})

test('a device that lends nothing says why to the person\'s own devices, and to no one else', async (t) => {
  const phone = await createMesh(t, net.bootstrap, { name: 'iPhone', transport: tcpTransport, engine: new FakeEngine({ models: [fakeModel({ name: 'Why-1B' })] }), share: { enabled: false, why: 'low-power' } })
  const mac = await createMesh(t, net.bootstrap, { name: 'Mac', transport: tcpTransport, engine: new FakeEngine() })
  t.after(() => Promise.all([phone, mac].map((m) => m.engine.close?.())))
  await link([phone, mac])
  const seen = () => mac.peers().find((p) => p.id === phone.id)
  await waitFor(() => seen()?.why === 'low-power', { what: 'the Mac to hear why the phone lends nothing' })
  assert.equal(seen().roles.delegate, false)
  assert.deepEqual(phone.status().share, { enabled: false, stage: true, memoryLimit: 0, why: 'low-power', budget: phone.budget() })

  // On the charger again: it lends, and there is no reason.
  await phone.configure({ share: { enabled: true } })
  phone.advertise()
  await waitFor(() => seen()?.roles.delegate === true, { what: 'the phone to lend' })
  assert.equal(seen().why, null)
  // Turned off without a reason: off. The phone's 'background' is 'closed',
  // and a word outside the list is no reason.
  await phone.configure({ share: { enabled: false } })
  phone.advertise()
  await waitFor(() => seen()?.why === 'off', { what: 'off' })
  await phone.configure({ share: { enabled: false, why: 'background' } })
  phone.advertise()
  await waitFor(() => seen()?.why === 'closed', { what: 'closed' })
  await phone.configure({ share: { enabled: false, why: '<b>on fire</b>' } })
  phone.advertise()
  await waitFor(() => seen()?.why === 'off', { what: 'off again' })

  // Strangers hear no reason, and a device that lends ignores one it is sent.
  assert.equal(validateAdvert({ v: 1, share: { why: 'battery' } }, { scope: 'public' }).share, undefined)
  assert.equal(validateAdvert({ v: 1, roles: { delegate: true }, share: { why: 'battery' } }, { scope: 'private' }).share, undefined)
  assert.deepEqual(validateAdvert({ v: 1, share: { why: 'hot' } }, { scope: 'private' }).share, { why: 'hot' })
})

test('free memory that drifts a little goes with the next advert, a real change goes at once', async (t) => {
  const mesh = await createMesh(t, net.bootstrap, { name: 'Idle', network: false, engine: new FakeEngine({ memory: 16 * GiB, free: 8 * GiB }) })
  let adverts = 0
  mesh._broadcastSoon = () => { adverts++ }
  const tick = async () => { if (await mesh._refreshCapabilities()) mesh._broadcastSoon() }
  // What its devices heard last.
  mesh.engine.utilization = 0.1
  await mesh._refreshCapabilities()
  mesh._broadcast()

  // A machine in use: free memory and load move a little at every look.
  for (const [free, utilization] of [[8 * GiB - 40 * MiB, 0.12], [8 * GiB + 25 * MiB, 0.08], [8 * GiB - 90 * MiB, 0.15]]) {
    mesh.engine.free = free
    mesh.engine.utilization = utilization
    await tick()
    // This device still plans with the numbers as they are now.
    assert.equal(mesh.local.memory.free, free)
  }
  assert.equal(adverts, 0, 'a drift was told ahead of the next advert')

  // Small steps that add up count from what the devices heard, not from the
  // look before.
  mesh.engine.free = 8 * GiB - 150 * MiB
  await tick()
  assert.equal(adverts, 0)
  mesh.engine.free = 8 * GiB - 300 * MiB
  await tick()
  assert.equal(adverts, 1, 'memory 3.7% down was not told at once')
  mesh._broadcast()

  // A model loaded, a busy machine, a request running: told at once.
  mesh.engine.free = 5 * GiB
  await tick()
  assert.equal(adverts, 2)
  mesh._broadcast()
  mesh.engine.utilization = 0.6
  await tick()
  assert.equal(adverts, 3)
  mesh._broadcast()
  await tick()
  assert.equal(adverts, 3, 'nothing moved')
})

test('capabilitiesMoved: only small drifts of free memory, free disk and load wait', () => {
  const caps = (over = {}) => ({
    platform: 'test',
    memory: { total: 16 * GiB, free: 8 * GiB, usable: 6 * GiB, lend: 6 * GiB, ram: 0, unified: true, ...over.memory },
    devices: [{ kind: 'gpu', api: 'metal', name: 'GPU', memory: 12 * GiB, free: 12 * GiB, ...over.gpu }, { kind: 'cpu', api: 'cpu', name: 'CPU', memory: 16 * GiB, free: 8 * GiB }],
    compute: 100,
    storage: { free: 100 * GiB, read: 2, ...over.storage },
    load: { utilization: 0.2, active: 0, queued: 0, ...over.load }
  })
  assert.equal(capabilitiesMoved(null, caps()), true)
  assert.equal(capabilitiesMoved(caps(), caps()), false)
  assert.equal(capabilitiesMoved(caps(), caps({ memory: { free: 8 * GiB - 100 * MiB, lend: 6 * GiB - 100 * MiB }, storage: { free: 99 * GiB }, load: { utilization: 0.28 } })), false)
  // Free RAM is not what plans are made with: a machine in use moves it by
  // a gigabyte in seconds. A tenth of all its memory is a change.
  assert.equal(capabilitiesMoved(caps(), caps({ memory: { free: 7 * GiB } })), false)
  assert.equal(capabilitiesMoved(caps(), caps({ memory: { free: 6 * GiB } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ memory: { usable: 5.8 * GiB } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ memory: { lend: 4 * GiB } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ gpu: { free: 6 * GiB } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ storage: { free: 90 * GiB } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ load: { utilization: 0.35 } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ load: { active: 1 } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ load: { queued: 1 } })), true)
  assert.equal(capabilitiesMoved(caps(), caps({ storage: { read: 1 } })), true)
  assert.equal(capabilitiesMoved(caps(), { ...caps(), devices: caps().devices.slice(1) }), true)
  // From nothing to something is a change, however small the number.
  assert.equal(capabilitiesMoved(caps({ memory: { ram: 0 } }), caps({ memory: { ram: 1 } })), true)
})
