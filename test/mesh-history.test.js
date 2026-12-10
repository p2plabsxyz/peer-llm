// Mesh names and the meshes a device left: a name is plain and short, a
// device that joins with a code learns the creator's name, a rename stays on
// the device that made it, and a left mesh is kept to join again without a
// code until it is forgotten.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import { Mesh, cleanMeshName, MESH_NAME_MAX, MAX_LEFT_MESHES } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'
import { createSecret, deriveMesh, encodeInvite } from '../lib/secret.js'
import { testnet, createMesh, isLinked, waitFor } from './helpers/net.js'

let net
before(async () => {
  net = await testnet(27590)
})
after(() => net.destroy())

async function offline (t, storage = new MemoryStorage()) {
  const mesh = new Mesh({ storage, network: false })
  t.after(() => mesh.close())
  await mesh.ready()
  return mesh
}

test('a mesh name is plain text, 40 characters at most', () => {
  assert.equal(MESH_NAME_MAX, 40)
  assert.equal(cleanMeshName('  Home  '), 'Home')
  assert.equal(cleanMeshName('Ho‮me'), 'Ho me')
  assert.equal(cleanMeshName('Ho​me⁦x⁩'), 'Ho me x')
  assert.equal(cleanMeshName('a\nb\tc\u0000d'), 'a b c d')
  assert.equal(cleanMeshName('x'.repeat(100)).length, 40)
  // Characters, not halves of one.
  assert.equal(cleanMeshName('😀'.repeat(50)), '😀'.repeat(40))
  for (const odd of [null, undefined, 7, {}, ['Home'], '‮​  ']) assert.equal(cleanMeshName(odd), '')
})

test('create, rename and restart keep the name; another device keeps its own', async (t) => {
  const storage = new MemoryStorage()
  const mesh = await offline(t, storage)
  const home = await mesh.create('  Home‮ ')
  assert.equal(home.name, 'Home')
  assert.deepEqual(await mesh.rename(home.id, 'Family devices'), { id: home.id, name: 'Family devices' })
  await assert.rejects(mesh.rename('f'.repeat(64), 'x'), { code: 'ERR_NO_MESH' })
  await mesh.close()
  const again = await offline(t, storage)
  assert.deepEqual(again.meshes().map((m) => m.name), ['Family devices'])
})

test('leaving keeps the mesh to join again with no code, until it is forgotten', async (t) => {
  const storage = new MemoryStorage()
  const mesh = await offline(t, storage)
  const home = await mesh.create('Home')
  const work = await mesh.create('Work')
  const before = Date.now()
  assert.equal(await mesh.leave(home.id), true)
  assert.deepEqual(mesh.meshes().map((m) => m.name), ['Work'])
  const [left] = mesh.leftMeshes()
  assert.equal(left.id, home.id)
  assert.equal(left.name, 'Home')
  assert.ok(left.leftAt >= before)
  assert.deepEqual(mesh.status().left.map((m) => m.id), [home.id])
  // Its secret is kept as the joined ones' are, under its own name.
  assert.equal((await storage.get('left'))[0].secret.length, 64)
  assert.equal((await storage.get('meshes')).length, 1)

  // After a restart too.
  await mesh.close()
  const again = await offline(t, storage)
  assert.deepEqual(again.leftMeshes().map((m) => [m.id, m.name]), [[home.id, 'Home']])
  // A left mesh can be renamed.
  await again.rename(home.id, 'Old home')

  // Back in one step, with its name; the code is the same as before.
  assert.deepEqual(await again.rejoin(home.id), { id: home.id, name: 'Old home' })
  assert.deepEqual(again.meshes().map((m) => m.name).sort(), ['Old home', 'Work'])
  assert.deepEqual(again.leftMeshes(), [])
  assert.equal(again.invite(home.id), encodeInvite(b4a.from((await storage.get('meshes')).find((m) => m.name === 'Old home').secret, 'hex')))

  // Forgotten: gone, secret and all, and only a code brings it back.
  const code = again.invite(work.id)
  await again.leave(work.id)
  assert.equal(await again.forget(work.id), true)
  assert.equal(await again.forget(work.id), false)
  assert.deepEqual(again.leftMeshes(), [])
  assert.deepEqual(await storage.get('left'), [])
  await assert.rejects(again.rejoin(work.id), { code: 'ERR_NO_MESH' })
  assert.deepEqual(await again.join(code), { id: work.id, name: '' })
})

test('joining a left mesh with its code takes it off the left list, with its name', async (t) => {
  const mesh = await offline(t)
  const home = await mesh.create('Home')
  const code = mesh.invite(home.id)
  await mesh.leave(home.id)
  assert.deepEqual(await mesh.join(code), { id: home.id, name: 'Home' })
  assert.deepEqual(mesh.leftMeshes(), [])
})

test('a linked mesh is not kept as left, and the left list stays bounded', async (t) => {
  const mesh = await offline(t)
  const linked = await mesh.joinSecret(createSecret(), 'Linked devices')
  await mesh.leave(linked.id)
  assert.deepEqual(mesh.leftMeshes(), [])
  for (let i = 0; i < MAX_LEFT_MESHES + 3; i++) {
    const made = await mesh.create(`Mesh ${i}`)
    await mesh.leave(made.id)
  }
  assert.equal(mesh.leftMeshes().length, MAX_LEFT_MESHES)
  assert.equal(mesh.leftMeshes()[0].name, `Mesh ${MAX_LEFT_MESHES + 2}`)
})

test('what is read back as left is checked', async (t) => {
  const storage = new MemoryStorage()
  const secret = createSecret()
  const joined = createSecret()
  await storage.put('meshes', [{ secret: b4a.toString(joined, 'hex'), name: 'Joined', joinedAt: 1 }])
  await storage.put('left', [
    null,
    { secret: 'nope' },
    { secret: b4a.toString(joined, 'hex'), name: 'Also joined' },
    { secret: b4a.toString(secret, 'hex'), name: '‮Evil'.padEnd(90, 'x'), named: 'yes', leftAt: -5 }
  ])
  const mesh = await offline(t, storage)
  const left = mesh.leftMeshes()
  assert.equal(left.length, 1)
  assert.equal(left[0].id, deriveMesh(secret).id)
  assert.equal(left[0].name.length, 40)
  assert.equal(left[0].name.startsWith('Evil'), true)
  assert.equal(left[0].leftAt, 0)
  assert.deepEqual(mesh.meshes().map((m) => m.name), ['Joined'])
})

test('a device that joins with a code learns the creator\'s name; renames stay where they are made', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'Studio' })
  const b = await createMesh(t, net.bootstrap, { name: 'Phone' })
  const c = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const home = await a.create('Studio mesh')
  await a.private.swarm.flush()
  await b.join(home.code)
  await waitFor(() => isLinked(a, b) && b.meshes()[0]?.name === 'Studio mesh', { what: 'b to learn the name' })

  // b names it for itself: a keeps its own name.
  await b.rename(home.id, 'Mine')
  // c joins with its own name, and keeps it.
  await c.join(home.code, 'Office')
  await waitFor(() => isLinked(c, a) && isLinked(c, b), { what: 'c to connect' })
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(a.meshes()[0].name, 'Studio mesh')
  assert.equal(b.meshes()[0].name, 'Mine')
  assert.equal(c.meshes()[0].name, 'Office')
  // Each device's peers say which of its meshes they share.
  assert.deepEqual(a.peers().find((p) => p.id === b.id).meshes, [home.id])
})

// The maker of "Family mesh" forgot it and joined again with the code: it
// showed "Your mesh" there, and "Family mesh" on the device that had learned
// the name, which never passed it on.
test('a learned name is passed on: the maker gets it back after forget and join, and so does a device that joins while the maker is away', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'Studio' })
  const b = await createMesh(t, net.bootstrap, { name: 'Laptop' })
  const home = await a.create('Family mesh')
  await a.private.swarm.flush()
  await b.join(home.code)
  await waitFor(() => isLinked(a, b) && b.meshes()[0]?.name === 'Family mesh', { what: 'b to learn the name' })

  // The maker leaves, forgets, and joins again with the code and no name.
  await a.leave(home.id)
  await a.forget(home.id)
  assert.deepEqual(a.meshes(), [])
  await waitFor(() => !isLinked(b, a), { what: 'b to see a go' })
  await a.join(home.code)
  assert.equal(a.meshes()[0].name, '')
  await waitFor(() => isLinked(a, b) && a.meshes()[0]?.name === 'Family mesh', { what: 'a to get the name back from b' })
  assert.equal(b.meshes()[0].name, 'Family mesh')

  // The maker is away: a third device joins and learns the name from b.
  await a.close()
  const c = await createMesh(t, net.bootstrap, { name: 'Phone' })
  await c.join(home.code)
  await waitFor(() => isLinked(c, b) && c.meshes()[0]?.name === 'Family mesh', { what: 'c to learn the name from b' })
  // A name chosen on a device still stays where it was chosen.
  await c.rename(home.id, 'Mine')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(b.meshes()[0].name, 'Family mesh')
  assert.equal(c.meshes()[0].name, 'Mine')
})

test('a mesh name goes only to the devices of that mesh', async (t) => {
  const a = await createMesh(t, net.bootstrap, { name: 'Studio' })
  const d = await createMesh(t, net.bootstrap, { name: 'Friend' })
  const secret = await a.create('Only mine')
  const shared = await a.create('Shared with a friend')
  await a.private.swarm.flush()
  const heard = []
  await d.join(shared.code)
  d.private.manager.on('mesh-name', (peer, id, name) => heard.push([id, name]))
  await waitFor(() => isLinked(a, d) && d.meshes()[0]?.name === 'Shared with a friend', { what: 'd to learn the shared name' })
  // Asked again, a sends what d may know, and nothing about the other mesh.
  d.private.manager.announceMeshes()
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.ok(heard.every(([id]) => id === shared.id), JSON.stringify(heard))
  assert.ok(!JSON.stringify(d.status()).includes('Only mine'))
  assert.notEqual(secret.id, shared.id)
})
