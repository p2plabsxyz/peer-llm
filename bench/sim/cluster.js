// The coordinator of an emulated mesh: a local DHT testnet, worker
// processes that host the devices (worker.js), and calls into them.

import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TYPES, REAL_4B, fit, fitPoints, measuredSpeeds, measuredSplits, splitFit, speedOf, tokenMs, promptMs, typeOf } from './devices.js'
import { part } from './wire.js'
import { linkClass, pairRtt } from './links.js'
import { memoryPressure } from '../../lib/node/system.js'
import { loadModels } from './models.js'
import { sleep } from '../common.js'

const require = createRequire(import.meta.url)
const createTestnet = require('hyperdht/testnet')
const here = path.dirname(fileURLToPath(import.meta.url))
const HOME = path.join(here, '..', 'results', 'home', 'devices.json')

// The speed model, fitted once: { fit, speeds: { typeId: speed }, cpu,
// stage, tokenBytes }.
let calibrated = null
export function calibration ({ batch = 0 } = {}) {
  if (calibrated && calibrated.batch === batch) return calibrated
  const home = JSON.parse(readFileSync(HOME, 'utf8'))
  const plan = loadModels()['qwen-0.8b'].plan
  const tokenBytes = plan.activeBytes
  // The 4B run from the results folder when it is there, else as recorded.
  let real = { alone: { tokensPerSecond: REAL_4B.tokensPerSecond, prompt: REAL_4B.prompt } }
  try { real = JSON.parse(readFileSync(path.join(here, '..', 'results', REAL_4B.file), 'utf8')) } catch {}
  const points = fitPoints({ home, tokenBytes, real, realTokenBytes: REAL_4B.tokenBytes })
  const model = fit(points)
  const speeds = measuredSpeeds(home)
  const speedFor = (type) => speedOf(type, model, { measured: type.measured ? speeds[type.measured] : null, tokenBytes })
  const splits = measuredSplits(home)
  const gpuSplit = splits.find((s) => s.ran.includes('Mac mini M1'))
  const piSplit = splits.find((s) => s.ran.includes('Raspberry Pi 5'))
  const rtt = (name) => home.devices.find((d) => d.name === name)?.rtt?.median
  // The stage held the first half of the blocks, the M5 the rest and the
  // output layer.
  const half = plan.blockCount / 2
  const stage = part(plan, { start: 0, end: half, head: false, last: false, ctx: 4096 }).reads
  const head = part(plan, { start: half, end: plan.blockCount, head: true, last: true, ctx: 4096 }).reads
  const ms = (id, bytes) => tokenMs(speedFor(typeOf(id)), bytes, { share: 0.5 })
  const first = (label) => home.results.find((r) => r.mode === 'pipeline' && r.ran?.includes(label))
  const prompt = (id, bytes) => promptMs(speedFor(typeOf(id)), bytes, first('Mac mini M1').promptTokens)
  const split = splitFit({ gpuSplit: gpuSplit.tokensPerSecond, piSplit: piSplit.tokensPerSecond, headMs: ms('macbook-air-m5', head), m1Ms: ms('mac-mini-m1', stage), piMs: ms('raspberry-pi-5', stage), rttM1: rtt('Mac mini M1'), rttPi: rtt('Raspberry Pi 5'), gpuFirst: first('Mac mini M1').firstTokenMs, piFirst: first('Raspberry Pi 5').firstTokenMs, headPromptMs: prompt('macbook-air-m5', head), m1PromptMs: prompt('mac-mini-m1', stage), piPromptMs: prompt('raspberry-pi-5', stage) })
  const out = {}
  for (const type of TYPES) {
    out[type.id] = { ...speedOf(type, model, { measured: type.measured ? speeds[type.measured] : null, tokenBytes, stageFactor: split.factor, promptFactor: split.promptFactor }), batch }
  }
  // The CPU beside a discrete GPU, for what does not fit the GPU: the
  // machine's RAM at the CPU class's efficiency.
  const cpu = {}
  for (const type of TYPES) cpu[type.id] = { decode: model.classes.cpu.eff * (type.group === 'pc' && type.gpu ? 89.6 : type.bandwidth) }
  calibrated = { batch, fit: model, points, speeds: out, cpu, split, tokenBytes, home: { speeds, splits, rtts: { 'Mac mini M1': rtt('Mac mini M1'), 'Raspberry Pi 5': rtt('Raspberry Pi 5') } } }
  return calibrated
}

// `promise`, or nothing after `ms`, with no timer left behind.
export function within (promise, ms) {
  let timer = null
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms) })]).finally(() => clearTimeout(timer))
}

// Waits until fn() is true.
async function until (fn, { timeout, every = 500, what }) {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await sleep(every)
  }
}

class Worker {
  constructor (index, { execArgv = [] } = {}) {
    this.index = index
    this.seq = 0
    this.waiting = new Map()
    this.listeners = new Set()
    this.child = fork(path.join(here, 'worker.js'), [], { execArgv: ['--max-old-space-size=2048', ...execArgv], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    this.log = []
    this.child.stderr.on('data', (d) => {
      this.log.push(String(d))
      if (this.log.length > 200) this.log.shift()
    })
    this.ready = new Promise((resolve, reject) => {
      this.child.once('error', reject)
      this.child.once('exit', (code) => reject(new Error(`worker ${index} exited (${code}): ${this.log.join('').slice(-2000)}`)))
      const onready = (msg) => {
        if (msg?.event === 'ready') {
          this.child.off('message', onready)
          resolve()
        }
      }
      this.child.on('message', onready)
    })
    this.child.on('message', (msg) => {
      if (msg?.reply !== undefined) {
        const w = this.waiting.get(msg.reply)
        if (!w) return
        this.waiting.delete(msg.reply)
        if (msg.error) w.reject(Object.assign(new Error(msg.error.message), { stack: msg.error.stack }))
        else w.resolve(msg.result)
      } else if (msg?.event) {
        for (const fn of this.listeners) fn(msg)
      }
    })
    this.child.on('exit', (code, signal) => {
      for (const w of this.waiting.values()) w.reject(new Error(`worker ${index} exited (${code ?? signal}): ${this.log.join('').slice(-1500)}`))
      this.waiting.clear()
    })
  }

  call (op, args = {}) {
    const seq = ++this.seq
    return new Promise((resolve, reject) => {
      this.waiting.set(seq, { resolve, reject })
      this.child.send({ op, seq, ...args })
    })
  }

  kill () {
    try { this.child.kill('SIGKILL') } catch {}
  }
}

// devices: [{ name, type, place: { home, city, region }, held: [model key] }]
// workers: processes to spread them over.
export class Cluster {
  constructor ({ root, port, workers, devices, batch = 0, links = {}, log = () => {} }) {
    this.links = links
    this.root = root
    this.port = port
    this.count = Math.max(1, Math.min(workers, devices.length))
    this.devices = devices
    this.batch = batch
    this.log = log
    this.workers = []
    this.where = new Map() // name -> worker
    this.ids = new Map() // name -> id
    this.names = new Map() // id -> name
    this.testnet = null
    this.chats = 0
  }

  async start () {
    await fs.mkdir(this.root, { recursive: true })
    // Ten DHT nodes, the first on this run's fixed port, the others where
    // the system puts them.
    this.testnet = await createTestnet(10, { host: '127.0.0.1', port: this.port })
    const bootstrap = this.testnet.bootstrap
    const settings = path.join(this.root, 'settings.json')
    // A part of a model loads from the device's disk as it would; one a
    // device has not had before would come over the network, which is
    // recorded but not waited for: the devices are taken to have had their
    // parts before, as on a mesh in use for a while.
    await this.setSettings({ diskScale: 1, netScale: 0 })
    // One model file (JSON with its plan) per model, shared by every device.
    const models = loadModels()
    const modelFiles = {}
    await fs.mkdir(path.join(this.root, 'models'), { recursive: true })
    for (const m of Object.values(models)) {
      const file = path.join(this.root, 'models', m.key + '.json')
      await fs.writeFile(file, JSON.stringify({ id: m.id, label: m.label, plan: m.plan }))
      modelFiles[m.id] = file
    }
    const cal = calibration({ batch: this.batch })
    for (let i = 0; i < this.count; i++) this.workers.push(new Worker(i))
    await Promise.all(this.workers.map((w) => w.ready))
    // Devices go round the workers so each has a mix.
    const groups = this.workers.map(() => [])
    this.devices.forEach((d, i) => groups[i % this.count].push({ ...d, speed: cal.speeds[d.type], cpu: cal.cpu[d.type] }))
    const created = await Promise.all(this.workers.map((w, i) => w.call('create', { devices: groups[i], root: this.root, bootstrap, settings, batch: this.batch, modelFiles })))
    created.forEach((list, i) => {
      for (const { name, id } of list) {
        this.where.set(name, this.workers[i])
        this.ids.set(name, id)
        this.names.set(id, name)
      }
    })
    const table = {}
    for (const d of this.devices) table[this.ids.get(d.name)] = { name: d.name, place: d.place }
    await Promise.all(this.workers.map((w) => w.call('table', { table, links: this.links })))
  }

  async setSettings (s) {
    await fs.writeFile(path.join(this.root, 'settings.json'), JSON.stringify(s))
  }

  worker (name) {
    const w = this.where.get(name)
    if (!w) throw new Error(`No device ${name}`)
    return w
  }

  // Every device in one private mesh: the first creates it, the others
  // join, each worker's one after the other, the workers side by side.
  async link ({ timeout = 300_000, expect = null } = {}) {
    const [first] = this.devices
    const code = await this.worker(first.name).call('mesh', { device: first.name })
    const rest = this.workers.map((w) => this.devices.filter((d) => d !== first && this.where.get(d.name) === w).map((d) => d.name))
    await Promise.all(this.workers.map((w, i) => w.call('join', { code, devices: rest[i] })))
    const want = expect ?? Math.min(this.devices.length - 1, 63)
    const t0 = Date.now()
    // Every device sees all the others. A device keeps 64 peers at most
    // (Hyperswarm's and the peer manager's default), so in a mesh larger
    // than that the counts stop growing short of it: then the mesh is as
    // linked as it gets once no count has grown for 30 s.
    let best = -1
    let since = Date.now()
    let seen = null
    await until(async () => {
      const all = (await Promise.all(this.workers.map((w) => w.call('status')))).flat()
      const low = all.filter((s) => s.fresh < want)
      const total = all.reduce((a, s) => a + s.fresh, 0)
      if (total > best) {
        best = total
        since = Date.now()
      }
      seen = all.map((s) => s.fresh).sort((a, b) => a - b)
      this.log(`  linked: ${all.length - low.length}/${all.length} devices see ${want}+ others (${Math.round((Date.now() - t0) / 1000)} s)`)
      if (low.length === 0) return true
      return this.devices.length > 64 && Date.now() - t0 > 60_000 && Date.now() - since > 30_000
    }, { timeout, every: 3000, what: 'the devices to see each other' })
    return { ms: Date.now() - t0, seen: { min: seen[0], median: seen[Math.floor(seen.length / 2)], max: seen.at(-1) } }
  }

  async status () {
    return (await Promise.all(this.workers.map((w) => w.call('status')))).flat()
  }

  sees (name) {
    return this.worker(name).call('sees', { device: name })
  }

  plan (name, request) {
    return this.worker(name).call('plan', { device: name, request })
  }

  // Plans of `name` see only these devices (names), as bench/devices.js
  // focuses its setups; null sees all again.
  focus (name, focus) {
    return this.worker(name).call('focus', { device: name, focus: focus ? { ...focus, ids: (focus.names || []).map((n) => this.ids.get(n)) } : null })
  }

  // A chat from one device: resolves to what worker.js chat() gives.
  // onEvent gets { event: 'first' | 'progress', tokens }.
  chat (name, request, onEvent = null) {
    const w = this.worker(name)
    const id = ++this.chats
    const listen = onEvent ? (msg) => { if (msg.id === id) onEvent(msg) } : null
    if (listen) w.listeners.add(listen)
    return w.call('chat', { device: name, id, request }).finally(() => listen && w.listeners.delete(listen))
  }

  forget (name) {
    return this.worker(name).call('forget', { device: name })
  }

  inUse (name) {
    return this.worker(name).call('inUse', { device: name })
  }

  // The round trip of a pair as its links give it, ms.
  rttOf (a, b) {
    const da = this.devices.find((d) => d.name === a)
    const db = this.devices.find((d) => d.name === b)
    const named = this.links.rtts?.[a + '|' + b] ?? this.links.rtts?.[b + '|' + a]
    if (Number.isFinite(named)) return named
    return pairRtt(this.ids.get(a), this.ids.get(b), linkClass(da.place, db.place))
  }

  // The pairs of each link class and their round trips, ms.
  rtts () {
    const out = {}
    for (let i = 0; i < this.devices.length; i++) {
      for (let j = i + 1; j < this.devices.length; j++) {
        const cls = linkClass(this.devices[i].place, this.devices[j].place)
        const ms = this.rttOf(this.devices[i].name, this.devices[j].name)
        out[cls] ||= { pairs: 0, min: Infinity, max: 0 }
        out[cls].pairs++
        out[cls].min = Math.min(out[cls].min, Math.round(ms * 10) / 10)
        out[cls].max = Math.max(out[cls].max, Math.round(ms * 10) / 10)
      }
    }
    return out
  }

  // What each llama-server start loaded: { device, at, loadMs, networkMs,
  // freshBytes, diskMs, stages }.
  async reloads () {
    const out = []
    for (const d of this.devices) {
      const dir = path.join(this.root, d.name.replace(/[^a-zA-Z0-9_-]+/g, '-'))
      let text = ''
      try { text = await fs.readFile(path.join(dir, 'fake-server.jsonl'), 'utf8') } catch { continue }
      for (const line of text.split('\n').filter(Boolean)) {
        const r = JSON.parse(line)
        out.push({ device: d.name, at: r.at, loadMs: Math.round(r.loadMs), networkMs: Math.round(r.networkMs), freshBytes: r.freshBytes || 0, diskMs: Math.round(r.diskMs), stages: r.stages })
      }
    }
    return out
  }

  async kill (names) {
    const byWorker = new Map()
    for (const n of names) {
      const w = this.worker(n)
      if (!byWorker.has(w)) byWorker.set(w, [])
      byWorker.get(w).push(n)
    }
    await Promise.all([...byWorker].map(([w, list]) => w.call('kill', { devices: list })))
  }

  async frames (start) {
    const all = await Promise.all(this.workers.map((w) => w.call('frames', { start })))
    if (start) return true
    const out = { frames: 0, bytes: 0, byType: {} }
    for (const r of all) {
      out.frames += r.frames
      out.bytes += r.bytes
      for (const [k, v] of Object.entries(r.byType)) out.byType[k] = (out.byType[k] || 0) + v
    }
    return out
  }

  async health ({ reset = false } = {}) {
    const all = await Promise.all(this.workers.map((w) => w.call('health', { reset })))
    return {
      lagP99Ms: Math.max(...all.map((h) => h.lagP99)),
      lagMaxMs: Math.max(...all.map((h) => h.lagMax)),
      frameLateMs: all.reduce((a, h) => a + h.lateMs * h.frames, 0) / Math.max(1, all.reduce((a, h) => a + h.frames, 0)),
      rssMB: Math.round(all.reduce((a, h) => a + h.rss, 0) / 1e6)
    }
  }

  async release () {
    await Promise.all(this.workers.map((w) => w.call('release')))
  }

  async close () {
    await Promise.allSettled(this.workers.map((w) => within(w.call('close'), 30_000)))
    for (const w of this.workers) w.kill()
    await this.testnet?.destroy().catch(() => {})
    // Any fake llama.cpp program left of these devices goes too.
    await killLeftovers(this.root)
  }
}

// Fake llama.cpp programs of the devices under `root` that still run: each
// says its pid in its device's folder as it starts, and only a process
// whose command line is one of these fakes is stopped, so a pid the system
// has given to another program since is left alone.
export async function killLeftovers (root) {
  let names = []
  try { names = await fs.readdir(root) } catch { return 0 }
  const pids = new Set()
  for (const name of names) {
    let text = ''
    try { text = await fs.readFile(path.join(root, name, 'fake-pids.jsonl'), 'utf8') } catch { continue }
    for (const line of text.split('\n').filter(Boolean)) pids.add(JSON.parse(line).pid)
  }
  if (!pids.size) return 0
  const { execFile } = await import('node:child_process')
  const ps = await new Promise((resolve) => execFile('/bin/ps', ['-Ao', 'pid=,command='], { maxBuffer: 32 * 1024 * 1024 }, (err, out) => resolve(err ? '' : out)))
  let killed = 0
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!m || !pids.has(Number(m[1]))) continue
    if (!m[2].includes(path.join(here, 'fake-server.js')) && !m[2].includes(path.join(here, 'fake-rpc.js'))) continue
    try {
      process.kill(Number(m[1]), 'SIGKILL')
      killed++
    } catch {}
  }
  return killed
}

// System load, for keeping the machine usable: the 1-minute load average
// per core, and free memory as the OS counts it.
export function machine () {
  return { load: os.loadavg()[0], cores: os.cpus().length, freeGB: os.freemem() / 1e9 }
}

// Waits, up to `timeout`, until the machine has room for another mesh: a
// load average below `load` of its cores and no memory pressure (the
// system's own level, lib/node/system.js). Resolves to what it saw.
// A busy CPU is waited for at most `timeout`; memory pressure for up to
// `memoryTimeout`, since a mesh adds to it.
export async function roomy ({ load = 0.7, timeout = 600_000, memoryTimeout = 3_600_000, log = () => {} } = {}) {
  const started = Date.now()
  for (;;) {
    const m = machine()
    const pressure = await memoryPressure().catch(() => null)
    const short = pressure === 'warn' || pressure === 'critical'
    const ok = m.load < load * m.cores && !short
    const waited = Date.now() - started
    if (ok || (waited > timeout && !short) || waited > memoryTimeout) return { ...m, pressure, waited: !ok }
    log(`  waiting for the machine: load ${m.load.toFixed(1)} on ${m.cores} cores, memory ${pressure || 'unknown'}`)
    await sleep(15_000)
  }
}
