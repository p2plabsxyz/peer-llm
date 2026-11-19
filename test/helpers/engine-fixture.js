// Shared setup for the engine tests: a folder of fake llama.cpp programs,
// scenario "models" for the fake llama-server, and a minimal model store.

import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A folder under the repo's .test-cache, removed by the returned cleanup.
export async function tempDir (name) {
  const dir = path.join(ROOT, '.test-cache', `${name}-${process.pid}-${randomBytes(3).toString('hex')}`)
  await fs.mkdir(dir, { recursive: true })
  return { dir, cleanup: () => fs.rm(dir, { recursive: true, force: true }) }
}

// llama-server and ggml-rpc-server that run the fakes with this Node. They
// exec, so the pid the engine sees is the fake's own.
export async function fakeLlama (dir) {
  await fs.mkdir(dir, { recursive: true })
  const wrap = async (name, script) => {
    const file = path.join(dir, name)
    await fs.writeFile(file, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(HERE, script))} "$@"\n`, { mode: 0o755 })
  }
  await wrap('llama-server', 'engine-fake-server.js')
  await wrap('ggml-rpc-server', 'engine-fake-rpc.js')
  return dir
}

// A "model" file: JSON the fake llama-server reads to know how to behave.
export async function scenario (dir, name, behaviour = {}) {
  const file = path.join(dir, name + '.gguf')
  await fs.writeFile(file, JSON.stringify(behaviour))
  return file
}

export function modelId (char) {
  return char.repeat(64)
}

// The store interface the engine uses: list(), path(id), plan(id). Entries
// carry what the real store keeps too, file paths included, which the engine
// must never pass on. A model may bring its own layer plan (a mixture of
// experts, say); `dir` is where the store would keep its files.
export function fakeStore (models, { dir } = {}) {
  return {
    ...(dir ? { dir } : {}),
    list: () => models.map((m) => ({
      id: m.id,
      name: m.name || 'Fake ' + m.id.slice(0, 4),
      alias: m.alias ?? '',
      repo: 'test/fake-GGUF',
      revision: null,
      files: [{ path: m.path ?? null, bytes: m.bytes ?? 1000, sha256: m.id }],
      // mmproj: { path, bytes } for a model that reads images.
      extras: m.mmproj ? [{ kind: 'mmproj', path: m.mmproj.path, bytes: m.mmproj.bytes, sha256: null }] : [],
      bytes: m.bytes ?? 1000,
      quant: 'Q4_0',
      arch: 'fake',
      layers: m.blockCount ?? 24,
      ctx: 4096,
      kv: 1024,
      parameters: 1000,
      addedAt: 1,
      ...(m.active !== undefined ? { active: m.active } : {}),
      ...(m.expertBytes !== undefined ? { expertBytes: m.expertBytes } : {})
    })),
    path: (id) => models.find((m) => m.id === id)?.path ?? null,
    extraPath: (id, kind = 'mmproj') => (kind === 'mmproj' ? models.find((m) => m.id === id)?.mmproj?.path ?? null : null),
    get (id) {
      return this.list().find((m) => m.id === id) || null
    },
    plan: (id) => {
      const m = models.find((m) => m.id === id)
      if (!m) return null
      return m.plan || { blockCount: m.blockCount ?? 24, totalBytes: m.bytes ?? 1000 }
    }
  }
}

export async function readRecords (dir, file) {
  let text = ''
  try { text = await fs.readFile(path.join(dir, file), 'utf8') } catch { return [] }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

export async function until (fn, { timeout = 10_000, every = 20 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error('Timed out waiting')
    await sleep(every)
  }
}

export function alive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

// Every event of a run: the deltas it yielded, what it said while it waited
// for room, and what it returned.
export async function collect (iterator) {
  const deltas = []
  const waits = []
  for (;;) {
    const { value, done } = await iterator.next()
    if (done) return { deltas, waits, final: value }
    if (value.waiting !== undefined) waits.push(value.waiting)
    else deltas.push(value.delta)
  }
}
