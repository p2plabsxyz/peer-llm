// The person's devices a mesh has met: one that is not reachable now is
// listed as offline (offline(), status().offline) until it is back, across
// restarts, and one that left the mesh is not listed at all.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Mesh, MAX_KNOWN_DEVICES } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { testnet, createMesh, link, isLinked, waitFor, once } from './helpers/net.js'

let net
before(async () => {
  net = await testnet(27560)
})
after(() => net.destroy())

const ids = (list) => list.map((d) => d.id).sort()

test('a device that goes away shows as offline, and as online again when it is back', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'Studio' })
  const storageB = new MemoryStorage()
  const b = await createMesh(t, net.bootstrap, { name: 'Phone', app: 'peersky-mobile/1.0.0', storage: storageB })
  const home = await link([a, b], 'home')
  assert.deepEqual(a.offline(), [])

  const told = once(a, 'update', () => a.peers().length === 0)
  await b.close()
  await waitFor(() => a.peers().length === 0, { what: 'a to see b go' })
  await told
  const [phone] = a.offline()
  assert.equal(phone.id, b.id)
  assert.equal(phone.name, 'Phone')
  assert.equal(phone.app, 'peersky-mobile/1.0.0')
  assert.deepEqual(phone.meshes, [home.id])
  assert.ok(phone.seenAt > 0 && phone.seenAt <= Date.now())
  assert.deepEqual(ids(a.status().offline), [b.id])

  // Back with its keys: online again, and not offline.
  const again = await createMesh(t, net.bootstrap, { name: 'Phone', storage: storageB })
  assert.equal(again.id, b.id)
  await waitFor(() => isLinked(a, again), { what: 'b to come back' })
  assert.deepEqual(a.offline(), [])
})

test('the devices met are there after a restart, offline until they come', async (t) => {
  const storage = new MemoryStorage()
  const a = await createMesh(t, net.bootstrap, { name: 'Studio', storage })
  const b = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  await link([a, b], 'home')
  await a.close()

  const restarted = new Mesh({ storage, network: false })
  t.after(() => restarted.close())
  await restarted.ready()
  assert.deepEqual(restarted.offline().map((d) => [d.id, d.name]), [[b.id, 'Laptop']])
})

test('a device that leaves the mesh is forgotten, not shown offline', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'Studio' })
  const b = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const c = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const home = await link([a, b, c], 'home')
  await b.leave(home.id)
  await waitFor(() => a.peers().every((p) => p.id !== b.id), { what: 'a to see b leave' })
  assert.deepEqual(a.offline(), [])
  assert.deepEqual(b.offline(), [])

  // This device leaving forgets the devices it knew only through that mesh.
  await c.close()
  await waitFor(() => ids(a.offline()).includes(c.id), { what: 'c to be offline' })
  await a.leave(home.id)
  assert.deepEqual(a.offline(), [])
})

test('what is read back is checked, and the list stays bounded', async (t) => {
  const storage = new MemoryStorage()
  const mesh = new Mesh({ storage, network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  const home = await mesh.create('home')
  await mesh.close()

  const good = { id: 'b'.repeat(64), name: 'Laptop', app: 'peersky-desktop/1.0.0', meshes: [home.id], seenAt: 5 }
  await storage.put('devices', [
    good,
    null,
    'x',
    { id: 'not a key', meshes: [home.id] },
    { id: mesh.id, name: 'This one', meshes: [home.id] },
    { id: 'c'.repeat(64), name: 'No mesh', meshes: [] },
    { id: 'd'.repeat(64), name: 'A\u0000B'.padEnd(300, 'x'), meshes: [home.id, 'nope'], seenAt: -1 },
    ...Array.from({ length: MAX_KNOWN_DEVICES + 10 }, (_, i) => ({ id: i.toString(16).padStart(64, 'e'), meshes: [home.id] }))
  ])
  const again = new Mesh({ storage, network: false })
  t.after(() => again.close())
  await again.ready()
  const list = again.offline()
  assert.ok(list.length <= MAX_KNOWN_DEVICES)
  assert.deepEqual(list[0], { ...good, mark: null })
  const odd = list.find((d) => d.id === 'd'.repeat(64))
  assert.equal(odd.name.length, 64)
  assert.equal(odd.name.includes('\u0000'), false)
  assert.deepEqual(odd.meshes, [home.id])
  assert.equal(odd.seenAt, 0)
  for (const id of ['not a key', mesh.id, 'c'.repeat(64)]) assert.equal(list.some((d) => d.id === id), false, id)
})
