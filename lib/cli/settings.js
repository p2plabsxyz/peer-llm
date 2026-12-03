// What the interactive mode keeps between runs, in cli.json in the data
// folder: the chat model and the options set with slash commands, and only
// those, so a default that changes reaches everyone who never set it.
// Options given on the command line win for that run and are not saved.

import fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_THEME, findTheme } from './style.js'
import { rename } from '../node/files.js'

// A cli.json bigger than this is not ours: it is not read.
const MAX_BYTES = 64 * 1024

export const DEFAULTS = Object.freeze({
  model: 'auto',
  // Off, as in PeerSky's apps: /think on lets models that reason think.
  think: false,
  // On, as the globe in PeerSky's apps starts on: a question for facts or
  // for something that changes is searched. /web off turns it off and is
  // kept, so only someone who never chose gets this.
  web: true,
  mode: 'auto',
  ctx: 8192,
  // Guess tokens ahead (speculative decoding), so answers come sooner and
  // read the same: /guesses off turns it off.
  guesses: true,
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
  // So does the line that web search is on, under the first answer it
  // searched for with web search on by default.
  webNoteShown: false,
  // One of PeerSky's browser themes (style.js).
  theme: DEFAULT_THEME
})

const MODES = ['auto', 'delegate', 'pipeline']

// Until thinking went off by default, cli.json held every option, set or
// not. A file with all of these keys is one of those: a value that is the
// default of then was not chosen, and is dropped. Web search was off then,
// so its off in such a file says nothing either: it goes on, as for
// everyone who never chose. Since then only what was set is kept, so a
// /web off saved after is kept as it is.
const OLD_DEFAULTS = Object.freeze({ model: 'auto', think: true, web: false, mode: 'auto', ctx: 8192, lend: true, stage: true, memory: 0, public: false, usePublic: false, servePublic: false, tipShown: false })

// Only known keys, each of the right kind; anything else gets its default.
export function cleanSettings (raw) {
  const out = { ...DEFAULTS }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  if (typeof raw.model === 'string' && raw.model.trim() && raw.model.length <= 200) out.model = raw.model.trim()
  for (const key of ['think', 'web', 'guesses', 'lend', 'stage', 'public', 'usePublic', 'servePublic', 'meshMemory', 'tipShown', 'webNoteShown']) {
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

// The keys of `raw` that were set, each as cleanSettings reads it: one it
// would give its default for is left out.
export function chosenSettings (raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const old = Object.keys(OLD_DEFAULTS).every((key) => Object.hasOwn(raw, key))
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.hasOwn(raw, key) || (old && raw[key] === (OLD_DEFAULTS[key] ?? DEFAULTS[key]))) continue
    const one = cleanSettings({ [key]: raw[key] })[key]
    const given = typeof raw[key] === 'string' ? (key === 'theme' ? findTheme(raw[key])?.name : raw[key].trim()) : raw[key]
    if (one === given) out[key] = one
  }
  return out
}

export class Settings {
  constructor (dir) {
    this.file = path.join(dir, 'cli.json')
    this.saved = { ...DEFAULTS }
    // What was set, the only keys written.
    this.chosen = {}
    this.saving = Promise.resolve()
  }

  // What is saved, or the defaults for a file that is missing, not a file,
  // too big or not JSON. Never throws.
  async load () {
    try {
      const stat = await fs.stat(this.file)
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('not a settings file')
      this.chosen = chosenSettings(JSON.parse(await fs.readFile(this.file, 'utf8')))
    } catch {
      this.chosen = {}
    }
    this.saved = cleanSettings(this.chosen)
    return { ...this.saved }
  }

  // Saves these keys over what is saved, one save after another.
  save (changes) {
    this.chosen = chosenSettings({ ...this.chosen, ...changes })
    this.saved = cleanSettings(this.chosen)
    const data = JSON.stringify(this.chosen, null, 2) + '\n'
    const run = this.saving.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`
      await fs.writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, this.file).catch(async (err) => {
        await fs.rm(tmp, { force: true }).catch(() => {})
        throw err
      })
    })
    this.saving = run
    return run
  }
}
