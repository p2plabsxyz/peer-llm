// What every benchmark script shares: where results and figures go, command
// line flags, and a few small helpers. No network code here, so figures.js
// can use it on its own.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const RESULTS = path.join(here, 'results')
export const FIGURES = path.join(here, 'results', 'figures')
// Quick runs go here unless --out says otherwise, so a smoke test never
// replaces the numbers in bench/results.
export const QUICK = path.join(os.tmpdir(), 'peer-llm-bench-quick')

// Where results and figures go: { results, figures }.
export function outputs ({ quick = false, out = null } = {}) {
  const root = typeof out === 'string' && out ? path.resolve(out) : quick ? QUICK : null
  return root ? { results: path.join(root, 'results'), figures: path.join(root, 'figures') } : { results: RESULTS, figures: FIGURES }
}

export async function writeResult (name, data, dir = RESULTS) {
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  // A whole new file or none: a run that stops halfway keeps the old one.
  const tmp = file + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(data, null, 1) + '\n')
  await fs.rename(tmp, file)
  return file
}

// Whether a script is the one node was started with.
export function isMain (url) {
  return !!process.argv[1] && fileURLToPath(url) === path.resolve(process.argv[1])
}

// --flag and --name value pairs, nothing more.
export function args (argv = process.argv.slice(2)) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++ } else out[key] = true
  }
  return out
}

export function list (value, fallback) {
  if (value === undefined || value === true) return fallback
  return String(value).split(',').map(Number).filter((n) => Number.isFinite(n))
}

export function median (values) {
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor (fn, { timeout = 10_000, interval = 20, what = 'a condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(interval)
  }
}
