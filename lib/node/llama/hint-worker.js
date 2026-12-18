// One tensor of a model's file, hashed as llama.cpp's RPC client hashes it
// (fnv.js), with its guard: the hash of the blocks at the offsets given. Run
// in a worker thread, so hashing a gigabyte never holds up the mesh.
import { parentPort } from 'node:worker_threads'
import fsp from 'node:fs/promises'
import { fnvStart, fnvUpdate, fnvHex } from './fnv.js'

const CHUNK = 8 * 1024 * 1024
const buffer = Buffer.alloc(CHUNK)

async function hashOne ({ file, start, bytes, guard, block }) {
  const fh = await fsp.open(file, 'r')
  try {
    const state = fnvStart()
    for (let done = 0; done < bytes;) {
      const want = Math.min(CHUNK, bytes - done)
      const { bytesRead } = await fh.read(buffer, 0, want, start + done)
      if (bytesRead === 0) throw new Error('The file ended early')
      fnvUpdate(state, buffer.subarray(0, bytesRead))
      done += bytesRead
    }
    const sampled = fnvStart()
    if (guard.length === 1 && guard[0] === 0 && bytes <= block * 16) {
      // Small enough that the guard is all of it.
      return { hash: fnvHex(state), guard: fnvHex(state) }
    }
    for (const offset of guard) {
      const { bytesRead } = await fh.read(buffer, 0, block, start + offset)
      if (bytesRead !== block) throw new Error('The file ended early')
      fnvUpdate(sampled, buffer.subarray(0, block))
    }
    return { hash: fnvHex(state), guard: fnvHex(sampled) }
  } finally {
    await fh.close()
  }
}

parentPort.on('message', async (job) => {
  try {
    parentPort.postMessage({ id: job.id, ...(await hashOne(job)) })
  } catch (err) {
    parentPort.postMessage({ id: job.id, error: String(err?.message || err).slice(0, 300) })
  }
})
