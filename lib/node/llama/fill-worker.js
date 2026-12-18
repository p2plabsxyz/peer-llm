// One tensor of a stage's part, fetched by Range from where the model came
// from, hashed as it arrives (fnv.js) and written to the RPC cache folder
// under that hash: the next SET_TENSOR_HASH for it finds it there, and the
// head sends a hash, not the tensor. Run in a worker thread, so hashing a
// gigabyte never holds up the mesh.
import { parentPort } from 'node:worker_threads'
import { randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fnvStart, fnvUpdate, fnvHex } from './fnv.js'

// An answer that sends nothing for this long is given up on.
const IDLE = 60_000

async function fetchOne ({ url, start, bytes, dir }) {
  const temp = path.join(dir, `.fill-${randomBytes(8).toString('hex')}`)
  const controller = new AbortController()
  let idle = setTimeout(() => controller.abort(), IDLE)
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(() => controller.abort(), IDLE)
  }
  let handle = null
  try {
    const res = await fetch(url, { headers: { range: `bytes=${start}-${start + bytes - 1}`, 'accept-encoding': 'identity' }, redirect: 'follow', signal: controller.signal })
    // Only the part asked for: a server that ignores Range would send the
    // whole file.
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') || '')
    if (res.status !== 206 || !range || Number(range[1]) !== start || Number(range[2]) !== start + bytes - 1) {
      res.body?.cancel().catch(() => {})
      throw new Error(`HTTP ${res.status} for a part of the model`)
    }
    handle = await fsp.open(temp, 'wx', 0o600)
    const state = fnvStart()
    let got = 0
    for await (const chunk of res.body) {
      touch()
      got += chunk.byteLength
      if (got > bytes) throw new Error('More bytes came than were asked for')
      fnvUpdate(state, chunk)
      await handle.write(chunk)
    }
    if (got !== bytes) throw new Error(`${got} of ${bytes} bytes came`)
    await handle.close()
    handle = null
    const hash = fnvHex(state)
    await fsp.rename(temp, path.join(dir, hash))
    return hash
  } finally {
    clearTimeout(idle)
    if (handle) await handle.close().catch(() => {})
    await fsp.rm(temp, { force: true }).catch(() => {})
  }
}

parentPort.on('message', async (job) => {
  try {
    parentPort.postMessage({ id: job.id, hash: await fetchOne(job) })
  } catch (err) {
    parentPort.postMessage({ id: job.id, error: String(err?.message || err).slice(0, 300) })
  }
})
