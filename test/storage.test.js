import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { FileStorage } from '../lib/node/storage.js'
import { MemoryStorage } from '../lib/storage.js'
import { rename, removeAll } from '../lib/node/files.js'
import { tempDir } from './helpers/engine-fixture.js'

const posix = process.platform !== 'win32'
// Root reads and writes through any mode, so mode checks mean nothing there.
const modeSkip = !posix || process.getuid?.() === 0 ? 'file modes are not enforced here' : false

async function storage (t) {
  const { dir, cleanup } = await tempDir('storage')
  t.after(cleanup)
  const folder = path.join(dir, 'state')
  return { dir, folder, store: new FileStorage(folder) }
}

test('FileStorage keeps JSON values by name, like MemoryStorage', async (t) => {
  const { store } = await storage(t)
  const memory = new MemoryStorage()
  const values = {
    identity: { private: 'ab'.repeat(32), public: 'cd'.repeat(32) },
    meshes: [{ secret: 'ef'.repeat(32), name: 'Home', joinedAt: 1 }],
    reputation: { a: { s: 1, f: 0 } },
    'a-b-1': 'text',
    n: 42
  }
  for (const s of [store, memory]) {
    assert.equal(await s.get('identity'), null)
    for (const [name, value] of Object.entries(values)) await s.put(name, value)
    for (const [name, value] of Object.entries(values)) assert.deepEqual(await s.get(name), value)
  }
  // A value read back is a copy: changing it changes nothing stored.
  const read = await store.get('meshes')
  read[0].name = 'changed'
  assert.equal((await store.get('meshes'))[0].name, 'Home')
  // A new FileStorage on the same folder sees the same values.
  const again = new FileStorage(store.dir)
  assert.deepEqual(await again.get('identity'), values.identity)
})

test('names are checked, and values must be JSON', async (t) => {
  const { store, folder } = await storage(t)
  for (const bad of ['', 'a/b', '../x', '..', 'A', 'x.json', 'a b', 'a'.repeat(65), 42, null, undefined]) {
    await assert.rejects(store.get(bad), TypeError, String(bad))
    await assert.rejects(store.put(bad, {}), TypeError, String(bad))
  }
  const cycle = {}
  cycle.self = cycle
  for (const bad of [undefined, () => {}, Symbol('x'), 1n, cycle]) {
    await assert.rejects(store.put('x', bad), TypeError)
  }
  // Nothing was written for any of it.
  await assert.rejects(fs.access(folder))
  assert.throws(() => new FileStorage(''), TypeError)
  assert.throws(() => new FileStorage(), TypeError)
})

test('the last put wins when writes overlap, and a get sees the puts before it', async (t) => {
  const { store, folder } = await storage(t)
  const writes = []
  for (let i = 0; i < 25; i++) writes.push(store.put('meshes', { n: i }))
  // Not waited for: a get still answers with the last value put.
  assert.deepEqual(await store.get('meshes'), { n: 24 })
  await Promise.all(writes)
  // Every write went through a temporary file that is gone now.
  assert.deepEqual(await fs.readdir(folder), ['meshes.json'])
})

test('the folder is 0700 and every file 0600', { skip: posix ? false : 'POSIX modes' }, async (t) => {
  const { store, folder } = await storage(t)
  await store.put('identity', { secret: 'x' })
  assert.equal((await fs.stat(folder)).mode & 0o777, 0o700)
  assert.equal((await fs.stat(path.join(folder, 'identity.json'))).mode & 0o777, 0o600)
  // A folder that is already there keeps the mode its owner gave it.
  const { dir } = await storage(t)
  const shared = path.join(dir, 'shared')
  await fs.mkdir(shared, { mode: 0o755 })
  await fs.chmod(shared, 0o755)
  await new FileStorage(shared).put('meshes', [])
  assert.equal((await fs.stat(shared)).mode & 0o777, 0o755)
  assert.equal((await fs.stat(path.join(shared, 'meshes.json'))).mode & 0o777, 0o600)
})

test('an unreadable file starts fresh and is kept aside', async (t) => {
  const { store, folder } = await storage(t)
  await store.put('meshes', [{ name: 'Home' }])
  await fs.writeFile(path.join(folder, 'meshes.json'), '{"half": ')
  assert.equal(await store.get('meshes'), null)
  assert.equal(await fs.readFile(path.join(folder, 'meshes.json.corrupt'), 'utf8'), '{"half": ')
  await store.put('meshes', [])
  assert.deepEqual(await store.get('meshes'), [])
  // A put that lands while a get finds the old file broken is kept.
  await fs.writeFile(path.join(folder, 'meshes.json'), 'not json')
  const reading = store.get('meshes')
  const writing = store.put('meshes', [{ name: 'Office' }])
  // The get read either file; either way the new one stays.
  const got = await reading
  assert.ok(got === null || JSON.stringify(got) === '[{"name":"Office"}]', JSON.stringify(got))
  await writing
  assert.deepEqual(await store.get('meshes'), [{ name: 'Office' }])
})

test('a write that fails is reported and leaves nothing behind', { skip: modeSkip }, async (t) => {
  const { dir: root, cleanup } = await tempDir('storage-fail')
  const folder = path.join(root, 'state')
  // Writable again before the folder is removed, even if the test fails.
  t.after(async () => {
    await fs.chmod(folder, 0o700).catch(() => {})
    await cleanup()
  })
  const store = new FileStorage(folder)
  await store.put('identity', { v: 1 })
  await fs.chmod(folder, 0o500)
  await assert.rejects(store.put('identity', { v: 2 }), { code: 'EACCES' })
  // The queue goes on after a failure.
  await fs.chmod(folder, 0o700)
  await store.put('identity', { v: 3 })
  assert.deepEqual(await store.get('identity'), { v: 3 })
  assert.deepEqual(await fs.readdir(folder), ['identity.json'])
  // A folder that cannot be made is an error too, and can be tried again.
  const { dir } = await storage(t)
  const blocked = path.join(dir, 'blocked')
  await fs.writeFile(blocked, 'a file where the folder should be')
  const bad = new FileStorage(path.join(blocked, 'state'))
  await assert.rejects(bad.put('identity', {}), { code: 'ENOTDIR' })
  await fs.rm(blocked)
  await bad.put('identity', { v: 4 })
  assert.deepEqual(await bad.get('identity'), { v: 4 })
})

// Another program holding a file for a moment, as a virus scanner does on
// Windows: the first `times` renames from each path fail with `code`.
function holdRenames (t, { code = 'EPERM', times = 2 } = {}) {
  const real = fs.rename
  const tries = new Map()
  t.mock.method(fs, 'rename', async (from, to) => {
    const n = (tries.get(from) || 0) + 1
    tries.set(from, n)
    if (n <= times) throw Object.assign(new Error(`${code}: operation not permitted, rename '${from}'`), { code })
    return real(from, to)
  })
  return tries
}

test('on Windows, a rename another program holds up for a moment is tried again', async (t) => {
  const { dir } = await storage(t)
  const from = path.join(dir, 'a.json')
  const to = path.join(dir, 'b.json')
  await fs.writeFile(from, '1')
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const tries = holdRenames(t, { code })
    await rename(from, to, { platform: 'win32' })
    assert.equal(tries.get(from), 3, code)
    assert.equal(await fs.readFile(to, 'utf8'), '1')
    t.mock.restoreAll()
    await fs.rename(to, from)
  }
  // Elsewhere such an error is final, and so is any other error on Windows.
  let tries = holdRenames(t)
  await assert.rejects(rename(from, to, { platform: 'linux' }), { code: 'EPERM' })
  assert.equal(tries.get(from), 1)
  t.mock.restoreAll()
  tries = holdRenames(t, { code: 'ENOENT' })
  await assert.rejects(rename(from, to, { platform: 'win32' }), { code: 'ENOENT' })
  assert.equal(tries.get(from), 1)
})

test('on Windows, deleting a folder tries again while it is held', async (t) => {
  const calls = []
  t.mock.method(fs, 'rm', async (target, options) => { calls.push(options) })
  await removeAll('x', { platform: 'win32' })
  await removeAll('x', { platform: 'darwin' })
  assert.ok(calls[0].maxRetries > 0 && calls[0].retryDelay > 0)
  assert.deepEqual(calls[1], { recursive: true, force: true })
})

test('on Windows, a put another program holds the file for still lands', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const { store, folder } = await storage(t)
  await store.put('identity', { v: 1 })
  holdRenames(t)
  await store.put('identity', { v: 2 })
  t.mock.restoreAll()
  assert.deepEqual(await store.get('identity'), { v: 2 })
  assert.deepEqual(await fs.readdir(folder), ['identity.json'])
})
