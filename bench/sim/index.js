// A mesh of many emulated devices on peer-llm's own code: Mesh, scheduler,
// router, pipeline tunnels, adverts and recovery all real, on a local DHT
// testnet; the devices' llama.cpp programs are stand-ins that take the time
// the device would (bench/sim/devices.js), and their links delay every frame
// as the link would (bench/sim/links.js).
//
//   node bench/sim/index.js [--only devices,home,capacity,distance,giant,load,failures,cost]
//                           [--quick] [--sizes 10,25,50,100] [--port 29650]
//                           [--per <devices per process>] [--out <dir>]
//                           [--work <dir>]
//
// Writes bench/results/sim-<name>.json and sim-<name>.md (a quick run writes
// to a temporary folder unless --out names one). The testnet takes UDP port
// --port (the first of ten DHT nodes); everything else gets ports from the
// system. The devices' folders go in a new folder in --work (the system's
// temporary folder by default), removed at the end.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { SCENARIOS } from './scenarios.js'
import { markdown } from './report.js'
import { writeResult, outputs, args, list, isMain } from '../common.js'
import { machine } from './cluster.js'

export const NAMES = Object.keys(SCENARIOS)

const QUICK = {
  devices: { runs: 1, tokens: 32 },
  home: { runs: 1, tokens: 8, lends: [13] },
  giant: { tokens: 8, keys: ['kimi-k2-1bit'], meshes: [{ id: 'quick', size: 4, layout: 'home', extra: ['mac-studio-m4-max', 'mac-studio-m4-max', 'macbook-pro-m4-pro', 'desktop-rtx-4090'] }] },
  capacity: { sizes: [10], tokens: 16, fast: 0 },
  distance: { layouts: ['home', 'world'], keys: ['deepseek-70b-q2'], tokens: 16 },
  load: { sizes: [10], seconds: 30, tokens: 24, heavy: [] },
  failures: { size: 20, shares: [0.05], picks: ['busy'], big: 2, small: 2, tokens: 48 },
  cost: { sizes: [10], tokens: 32, splitTokens: 16 }
}

// Worker processes for a mesh: about one per 12 devices, at most one per
// core less two, so the machine stays usable.
export function workersFor (size, { per = 12, cores = os.cpus().length } = {}) {
  return Math.max(1, Math.min(Math.max(1, cores - 2), Math.ceil(size / per)))
}

async function version () {
  const pkg = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  return pkg.version
}

export async function run ({ only = NAMES, quick = false, sizes = null, port = 29650, per = 12, out = null, work = os.tmpdir(), log = () => {} } = {}) {
  const dirs = outputs({ quick, out })
  const root = path.join(work, `peer-llm-sim-${process.pid}-${randomBytes(3).toString('hex')}`)
  const written = {}
  const failed = []
  try {
    for (const name of only) {
      const opts = { log, port, root: path.join(root, name), workers: (size) => workersFor(size, { per }), ...(quick ? QUICK[name] : {}) }
      if (sizes && ['capacity', 'load', 'cost'].includes(name)) opts.sizes = sizes
      log(`sim ${name}`)
      const t0 = Date.now()
      try {
        const result = { date: new Date().toISOString(), sdk: await version(), quick, ...(await SCENARIOS[name](opts)), minutes: Math.round((Date.now() - t0) / 6000) / 10, machineAtEnd: machine() }
        written[name] = await writeResult(`sim-${name}.json`, result, dirs.results)
        await fs.writeFile(path.join(dirs.results, `sim-${name}.md`), markdown(name, result))
        log(`  wrote ${written[name]} (${result.minutes} min)`)
      } catch (err) {
        failed.push(name)
        log(`  ${name} failed: ${err?.stack || err}`)
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
  return { written, failed, results: dirs.results }
}

// One line per result, for bench/run.js.
export function summarize (written) {
  return Object.keys(written).length ? `wrote ${Object.keys(written).map((n) => `sim-${n}`).join(', ')}` : 'nothing written'
}

if (isMain(import.meta.url)) {
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  const opts = args()
  const only = typeof opts.only === 'string' ? opts.only.split(',').map((s) => s.trim()).filter(Boolean) : NAMES
  const unknown = only.filter((n) => !NAMES.includes(n))
  if (unknown.length) {
    console.error(`No sim scenario called ${unknown.join(', ')}: there are ${NAMES.join(', ')}`)
    process.exit(1)
  }
  const { failed } = await run({
    only,
    quick: !!opts.quick,
    sizes: opts.sizes ? list(opts.sizes, null) : null,
    port: Number(opts.port) || 29650,
    per: Number(opts.per) || 12,
    out: opts.out,
    ...(typeof opts.work === 'string' ? { work: path.resolve(opts.work) } : {}),
    log: (line) => console.error(line)
  })
  if (failed.length) process.exitCode = 1
}
