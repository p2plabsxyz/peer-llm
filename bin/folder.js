// The command's data folder, ~/.peer-llm. Before the rename it was
// ~/.ai-mesh, so the first start moves that one over with a single rename
// in the same folder: the models in it are never copied or deleted.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const FOLDER = '.peer-llm'
export const OLD_FOLDER = '.ai-mesh'

function exists (file) {
  try {
    fs.lstatSync(file)
    return true
  } catch {
    return false
  }
}

// { dir, moved, failed }: moved is the old folder when it was just moved,
// failed the error when it could not be, and dir is then the old folder.
export function dataFolder ({ home = os.homedir(), rename = fs.renameSync } = {}) {
  const dir = path.join(home, FOLDER)
  const old = path.join(home, OLD_FOLDER)
  // Both there: the new one is used and the old one left alone.
  if (exists(dir) || !exists(old)) return { dir }
  try {
    rename(old, dir)
    return { dir, moved: old }
  } catch (err) {
    // Another start may have made or moved it a moment ago.
    if (exists(dir)) return { dir }
    return { dir: old, failed: err }
  }
}

// What to tell the person about it, once, or null.
export function folderNote ({ dir, moved, failed }, home = os.homedir()) {
  const short = (file) => file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file
  const now = short(path.join(home, FOLDER))
  const before = short(path.join(home, OLD_FOLDER))
  if (moved) return { text: `Moved ${before} to ${now}, the data folder's new name.`, kind: 'ok' }
  if (failed) return { text: `Could not move ${before} to ${now} (${failed.code || failed.message}), so ${short(dir)} is still used.`, kind: 'warn' }
  return null
}
