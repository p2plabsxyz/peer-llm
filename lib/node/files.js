// Moving and deleting files in a way Windows allows. There a virus scanner,
// the search indexer or a backup program can hold a file open for a moment
// after it was written, a fresh llama.cpp build or model most of all, and a
// rename or delete of it, or of its folder, fails with EPERM, EACCES or
// EBUSY until they let go. So there those get a few more tries, a little
// further apart each time, for up to about 3 seconds. Elsewhere such an
// error is final at once.

import fs from 'node:fs/promises'

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const WAITS = [20, 40, 80, 160, 320, 640, 1000, 1000]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function rename (from, to, { platform = process.platform } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to)
    } catch (err) {
      if (platform !== 'win32' || attempt >= WAITS.length || !BUSY.has(err.code)) throw err
      await sleep(WAITS[attempt])
    }
  }
}

// A file or a folder with all it holds; nothing there is not an error.
export function removeAll (target, { platform = process.platform } = {}) {
  return fs.rm(target, { recursive: true, force: true, ...(platform === 'win32' ? { maxRetries: 6, retryDelay: 100 } : {}) })
}
