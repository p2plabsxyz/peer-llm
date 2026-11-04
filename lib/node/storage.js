// Mesh storage as JSON files in one folder, for Node apps and the CLI.
//
// The folder holds the device's keys and private mesh secrets, so it is made
// readable by this user only and every file is written whole: a new copy
// goes to a temporary file first and replaces the old one in one rename, so
// a crash mid-write never leaves half a file behind.

import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

const NAME = /^[a-z0-9-]{1,64}$/

function check (name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new TypeError(`Bad storage name: ${String(name).slice(0, 80)}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class FileStorage {
  constructor (dir) {
    if (typeof dir !== 'string' || !dir) throw new TypeError('FileStorage needs a folder')
    this.dir = path.resolve(dir)
    this.making = null
    // One write at a time per name, so the last put always wins.
    this.writes = new Map() // name -> the last queued operation
  }

  file (name) {
    return path.join(this.dir, name + '.json')
  }

  _mkdir () {
    // An existing folder keeps its mode; only one made here is set to 0700.
    if (!this.making) this.making = fs.mkdir(this.dir, { recursive: true, mode: 0o700 }).catch((err) => { this.making = null; throw err })
    return this.making
  }

  // One file operation at a time per name, in the order asked.
  _queue (name, fn) {
    const prev = this.writes.get(name) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.writes.set(name, next)
    const clear = () => { if (this.writes.get(name) === next) this.writes.delete(name) }
    next.then(clear, clear)
    return next
  }

  async get (name) {
    check(name)
    // After the writes already asked for, as with MemoryStorage.
    await this.writes.get(name)?.catch(() => {})
    const file = this.file(name)
    let text
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
    try {
      return JSON.parse(text)
    } catch {
      // Unreadable: keep a copy for whoever wants to look, start fresh. In
      // the queue, so a put that lands meanwhile is never what gets moved.
      await this._queue(name, async () => {
        if (await fs.readFile(file, 'utf8').catch(() => null) === text) await fs.rename(file, file + '.corrupt')
      }).catch(() => {})
      return null
    }
  }

  put (name, value) {
    let data
    try {
      check(name)
      data = JSON.stringify(value)
    } catch (err) {
      // A BigInt or a cycle: refused like any other value that is not JSON.
      return Promise.reject(err instanceof TypeError ? err : new TypeError(err.message))
    }
    if (data === undefined) return Promise.reject(new TypeError('Storage values must be JSON'))
    return this._queue(name, () => this._write(name, data))
  }

  async _write (name, data) {
    await this._mkdir()
    const file = this.file(name)
    const tmp = path.join(this.dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      const handle = await fs.open(tmp, 'wx', 0o600)
      try {
        await handle.writeFile(data)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tmp, file)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {})
      throw err
    }
    await syncDir(this.dir)
  }
}

// The rename itself reaches the disk once the folder is synced. Windows
// cannot open a folder for that, and a failure here loses nothing written.
async function syncDir (dir) {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await fs.open(dir, 'r')
    await handle.sync()
  } catch {} finally {
    await handle?.close().catch(() => {})
  }
}

// Windows refuses to replace a file another program has open for a moment
// (virus scanners, indexers), so a rename there gets a few tries.
async function rename (from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to)
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err
      await sleep(20 * (attempt + 1))
    }
  }
}
