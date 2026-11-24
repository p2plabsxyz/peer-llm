// What the interactive mode keeps between runs, in cli.json in the data
// folder: the chat model and the options set with slash commands. Options
// given on the command line win for that run and are not saved.

import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_THEME, findTheme } from './style.js'

// A cli.json bigger than this is not ours: it is not read.
const MAX_BYTES = 64 * 1024

export const DEFAULTS = Object.freeze({
  model: 'auto',
  think: true,
  web: false,
  mode: 'auto',
  ctx: 8192,
  lend: true,
  stage: true,
  // GB to lend at most; 0 for what the device can spare.
  memory: 0,
  // In the mesh memory pool, so /recall and `peer-llm recall` read what the
  // person's other devices remember of their chats. Not `memory` (RAM).
  meshMemory: false,
  public: false,
  usePublic: false,
  servePublic: false,
  // The first-run tip shows once.
  tipShown: false,
  // One of PeerSky's browser themes (style.js).
  theme: DEFAULT_THEME
})

const MODES = ['auto', 'delegate', 'pipeline']

// Only known keys, each of the right kind; anything else gets its default.
export function cleanSettings (raw) {
  const out = { ...DEFAULTS }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  if (typeof raw.model === 'string' && raw.model.trim() && raw.model.length <= 200) out.model = raw.model.trim()
  for (const key of ['think', 'web', 'lend', 'stage', 'public', 'usePublic', 'servePublic', 'meshMemory', 'tipShown']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key]
  }
  if (MODES.includes(raw.mode)) out.mode = raw.mode
  if (Number.isInteger(raw.ctx) && raw.ctx >= 512 && raw.ctx <= 1048576) out.ctx = raw.ctx
  if (typeof raw.memory === 'number' && Number.isFinite(raw.memory) && raw.memory >= 0 && raw.memory <= 4096) out.memory = raw.memory
  const theme = findTheme(raw.theme)
  if (theme) out.theme = theme.name
  // Using or serving the public mesh means being on it.
  if (out.usePublic || out.servePublic) out.public = true
  return out
}

export class Settings {
  constructor (dir) {
    this.file = path.join(dir, 'cli.json')
    this.saved = { ...DEFAULTS }
    this.saving = Promise.resolve()
  }

  // What is saved, or the defaults for a file that is missing, not a file,
  // too big or not JSON. Never throws.
  async load () {
    try {
      const stat = await fs.stat(this.file)
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('not a settings file')
      this.saved = cleanSettings(JSON.parse(await fs.readFile(this.file, 'utf8')))
    } catch {
      this.saved = { ...DEFAULTS }
    }
    return { ...this.saved }
  }

  // Saves these keys over what is saved, one save after another.
  save (changes) {
    this.saved = cleanSettings({ ...this.saved, ...changes })
    const data = JSON.stringify(this.saved, null, 2) + '\n'
    const run = this.saving.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`
      await fs.writeFile(tmp, data, { mode: 0o600 })
      await fs.rename(tmp, this.file)
    })
    this.saving = run
    return run
  }
}
