// A mesh of real devices: what each one is, the round trip the mesh
// measures to it, and how fast a model runs on this device alone,
// delegated to each other device, and split over two and three devices.
//
// Every device gets its own bench node, in its own folder (~/.peer-llm-bench
// unless --dir says otherwise), so nothing of a person's own peer-llm or
// PeerSky data is used. On the device that measures:
//
//   node bench/devices.js code             creates the bench mesh, prints its code
//
// On every other computer (Node 20 or later, this repository, npm ci):
//
//   node bench/devices.js serve --join <code>
//
// A phone joins the same code in PeerSky, with the same model. Then, on the
// device that measures:
//
//   node bench/devices.js run [--expect 2]
//
// which waits for the other devices, measures and prints a markdown table.
// It writes devices.json and devices.md to bench/results (or --out <dir>).
//
// Options, for all three:
//   --dir <folder>        the bench node's folder (default ~/.peer-llm-bench)
//   --name <name>         how the device shows (default its model and chip)
//   --llama <folder>      a llama.cpp b12063 folder; without it the pinned
//                         build is downloaded into the bench folder
//   --model <repo>:<quant>  the model, downloaded from Hugging Face; by
//                         default the Qwen3.5 0.8B file PeerSky's phone app
//                         uses, so a phone can take part
//   --model-file <gguf>   a GGUF file on this device instead
//   --lan-port <port>     hyperdht-mdns port (default 49803); --no-lan for none
//   --bootstrap <host:port,...>  DHT bootstrap nodes, or none for the LAN only
//   --ctx <tokens>        context (default 4096)
//   --guesses             let llama.cpp guess tokens ahead (off by default)
// For serve:
//   --memory <GB>         the most memory to lend; without it a machine whose
//                         models share the RAM with its apps keeps 6 GiB of it,
//                         so an 8 GB device lends about 2 GB
// For run:
//   --expect <n>          other devices to wait for (default: those that
//                         join within --wait)
//   --wait <s>            how long to wait for them (default 120 with
//                         --expect, else 30)
//   --settle <s>          how long to sample round trips first (default 20)
//   --runs <n>            timed runs per setup, after a warmup (default 3)
//   --tokens <n>          tokens each run generates (default 256)
//   --sizes 2,3           the splits to try (default 2,3)
//   --shares auto         let the mesh size each device's part of a split from
//                         what it lends, as it does outside the bench, instead
//                         of parts just large enough that the model needs every
//                         device; for a model only several devices together hold
//   --link <name>=<wifi|ethernet>,...  how a device that does not say is
//                         connected, a phone for one
//   --loose               lift the scheduler's latency bounds (25 ms to a
//                         stage, 250 ms to a delegate)
//   --head <GB>           the most this device holds of a split, as a device
//                         lending that much would; with it the splits are
//                         run alone, without this device alone or the
//                         others alone, so a model too large to run here
//                         is never loaded here whole
//   --out <dir>           where devices.json and devices.md go
//
// A serve node says how it is connected in its app name, which private
// peers see ("peer-llm-bench/1;link=wifi"). Requests ask the model to
// continue a list of numbers, a prompt of about 950 tokens, with thinking
// off and a new prefix each time, as in bench/llama.js. Numbers are medians
// of --runs runs after a warmup. Tokens/s is counted at this device as the
// tokens arrive; llama.cpp's own counts are in devices.json too.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createNodeMesh } from '../lib/node/index.js'
import { body, timed, summary, capacities } from './llama.js'
import { args, median, sleep, writeResult, isMain } from './common.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const RESULTS = path.join(here, 'results')
export const DIR = path.join(os.homedir(), '.peer-llm-bench')
export const LAN_PORT = 49803
export const CONTEXT = 4096
// The file PeerSky's phone app runs (backend/ai/models.mjs there), so that
// every device holds the same model and a phone can take part.
export const MODEL = Object.freeze({ repo: 'unsloth/Qwen3.5-0.8B-GGUF', quant: 'Q4_K_M', revision: '6ab461498e2023f6e3c1baea90a8f0fe38ab64d0' })
const TAG = 'peer-llm-bench/1'
const LINKS = Object.freeze({ wifi: 'Wi-Fi', ethernet: 'Ethernet', other: 'other' })
const LOOSE = Object.freeze({ maxLatencyMs: 60_000, maxStageLatencyMs: 60_000 })
// Splits with more devices than this many choices of partners try only the
// first ones, those with the shortest round trips.
const MAX_CHOICES = 3

// How a device is connected, from what macOS or Linux says.

// The interface of the default route in `route -n get default` (macOS).
export function defaultInterface (text) {
  const m = /^\s*interface:\s*(\S+)/m.exec(String(text || ''))
  return m ? m[1] : null
}

// The hardware port of an interface in `networksetup -listallhardwareports`.
export function portOf (text, iface) {
  if (!iface) return null
  for (const block of String(text || '').split(/\n\s*\n/)) {
    const port = /Hardware Port:\s*(.+)/.exec(block)
    const device = /Device:\s*(\S+)/.exec(block)
    if (port && device && device[1] === iface) return port[1].trim()
  }
  return null
}

// 'wifi', 'ethernet' or 'other' for a hardware port's name.
export function linkOf (port) {
  if (!port) return null
  if (/wi-?fi|airport|wlan|wireless/i.test(port)) return 'wifi'
  if (/ethernet|thunderbolt|lan/i.test(port)) return 'ethernet'
  return 'other'
}

// The interface of the default route in /proc/net/route (Linux).
export function linuxDefault (text) {
  for (const line of String(text || '').split('\n').slice(1)) {
    const [iface, destination] = line.trim().split(/\s+/)
    if (iface && destination === '00000000') return iface
  }
  return null
}

function run (file, argv) {
  return new Promise((resolve) => {
    execFile(file, argv, { timeout: 10_000, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
}

async function exists (file) {
  return fs.access(file).then(() => true, () => false)
}

export async function localLink () {
  if (process.platform === 'darwin') {
    const iface = defaultInterface(await run('/sbin/route', ['-n', 'get', 'default']))
    return linkOf(portOf(await run('/usr/sbin/networksetup', ['-listallhardwareports']), iface))
  }
  if (process.platform === 'linux') {
    const iface = linuxDefault(await fs.readFile('/proc/net/route', 'utf8').catch(() => ''))
    if (!iface || !/^[\w.-]+$/.test(iface)) return null
    const wireless = await exists(`/sys/class/net/${iface}/wireless`) || await exists(`/sys/class/net/${iface}/phy80211`)
    return wireless ? 'wifi' : 'ethernet'
  }
  return null
}

// One field of `system_profiler SPHardwareDataType`, such as "Chip".
export function field (text, name) {
  const m = new RegExp(`^\\s*${name}:\\s*(.+)$`, 'm').exec(String(text || ''))
  return m ? m[1].trim() : null
}

// { model, chip, memory, link } of this device.
export async function hardware () {
  const out = { model: null, chip: null, memory: os.totalmem(), link: await localLink() }
  if (process.platform === 'darwin') {
    const text = await run('/usr/sbin/system_profiler', ['SPHardwareDataType'])
    out.model = field(text, 'Model Name')
    out.chip = field(text, 'Chip') || field(text, 'Processor Name')
  }
  out.chip = out.chip || os.cpus()[0]?.model?.trim() || null
  return out
}

// "MacBook Air M5" from the model and the chip, else the host name.
export function deviceName ({ model, chip } = {}) {
  const short = String(chip || '').replace(/^Apple\s+/, '')
  return [model, model ? short : ''].filter(Boolean).join(' ').slice(0, 64) || os.hostname().slice(0, 64)
}

// The app name a serve node sends, and what it says. Anything else a peer
// sends there is not read.
export function appTag (link) {
  return LINKS[link] ? `${TAG};link=${link}` : TAG
}

export function readTag (app) {
  const m = /^peer-llm-bench\/1(?:;link=(wifi|ethernet|other))?$/.exec(String(app || ''))
  return m ? { bench: true, link: m[1] || null } : { bench: false, link: null }
}

// --link "iPhone 13 mini=wifi,Mac mini=ethernet" as { name: link }.
export function parseLinks (value) {
  const out = {}
  if (typeof value !== 'string') return out
  for (const part of value.split(',')) {
    const at = part.lastIndexOf('=')
    if (at < 1) continue
    const name = part.slice(0, at).trim()
    const link = part.slice(at + 1).trim().toLowerCase().replace(/^wi-fi$/, 'wifi')
    if (name && LINKS[link]) out[name] = link
  }
  return out
}

// "host:port,host:port" as [{ host, port }], 'none' as [] for the LAN only.
export function parseBootstrap (value) {
  if (typeof value !== 'string' || !value) return null
  if (value === 'none') return []
  return value.split(',').map((s) => {
    const m = /^([\w.-]+):(\d{1,5})$/.exec(s.trim())
    if (!m || +m[2] < 1 || +m[2] > 65535) throw new Error(`Not a host:port: ${s}`)
    return { host: m[1], port: +m[2] }
  })
}

// Every way to pick `k` of `list`, in order, at most `max` of them.
export function choices (list, k, max = MAX_CHOICES) {
  const out = []
  const walk = (start, picked) => {
    if (out.length >= max) return
    if (picked.length === k) return out.push(picked)
    for (let i = start; i < list.length; i++) walk(i + 1, [...picked, list[i]])
  }
  if (k >= 0 && k <= list.length) walk(0, [])
  return out
}

// The node.

// What a node lends: nothing for the device that measures; for a serve node
// what it can spare, or at most --memory GB when given.
// --head in bytes, or 0 when not given.
export function headShare (value) {
  const gb = Number(value)
  return typeof value === 'string' && value !== '' && Number.isFinite(gb) && gb > 0 && gb <= 4096 ? Math.floor(gb * 2 ** 30) : 0
}

export function lendShare (lend, memory) {
  if (!lend) return { enabled: false, why: 'off' }
  const gb = Number(memory)
  const limit = typeof memory === 'string' && memory !== '' && Number.isFinite(gb) && gb > 0 && gb <= 4096 ? Math.floor(gb * 2 ** 30) : 0
  return { enabled: true, stage: true, memoryLimit: limit }
}

function modelSpec (value) {
  if (typeof value !== 'string' || !value) return MODEL
  const at = value.lastIndexOf(':')
  return at > 0 ? { repo: value.slice(0, at), quant: value.slice(at + 1) } : { repo: value }
}

export async function openNode (opts, { lend, log }) {
  const hw = await hardware()
  const name = typeof opts.name === 'string' && opts.name ? opts.name.slice(0, 64) : deviceName(hw)
  const dir = path.resolve(typeof opts.dir === 'string' ? opts.dir : DIR)
  const ctx = Number(opts.ctx) > 0 ? Math.floor(Number(opts.ctx)) : CONTEXT
  const bootstrap = parseBootstrap(opts.bootstrap)
  const lanPort = Number(opts['lan-port']) || LAN_PORT
  const node = await createNodeMesh({
    dir,
    name,
    app: appTag(hw.link),
    http: false,
    lan: opts['no-lan'] ? false : { port: lanPort },
    ...(bootstrap ? { bootstrap } : {}),
    llama: { binDir: typeof opts.llama === 'string' ? path.resolve(opts.llama) : null, contextLength: ctx, parallel: 1, speculative: !!opts.guesses },
    scheduler: { contextLength: ctx, ...(opts.loose ? { constraints: LOOSE } : {}) },
    share: lendShare(lend, opts.memory),
    // A ping a second, so a short wait gives enough round trips.
    peerOptions: { pingInterval: 1000 }
  })
  return { ...node, hw, name, dir, ctx }
}

// The model to measure: a file on this device, one already in the store,
// or a download.
export async function ensureModel (node, opts, log) {
  if (typeof opts['model-file'] === 'string') {
    log(`hashing ${path.basename(opts['model-file'])}`)
    return node.store.importFile(path.resolve(opts['model-file']))
  }
  const spec = modelSpec(opts.model)
  const want = (m) => (m.repo || '').toLowerCase() === spec.repo.toLowerCase() && (!spec.quant || (m.quant || '').toLowerCase() === spec.quant.toLowerCase())
  const have = node.store.list().find(want)
  if (have) return have
  log(`downloading ${spec.repo}${spec.quant ? ' ' + spec.quant : ''}`)
  let shown = 0
  return node.store.add({ ...spec, vision: false }, {
    onprogress: ({ received, total }) => {
      const pct = total ? Math.floor((received / total) * 100) : 0
      if (pct >= shown + 10) { shown = pct; log(`  ${pct}%`) }
    }
  })
}

function card (node) {
  const { hw } = node
  return `${node.name}: ${hw.chip || 'chip unknown'}, ${gb(hw.memory)} GB, ${LINKS[hw.link] || 'connection unknown'}`
}

// A number of seconds from a flag, 0 included, else the default.
export function seconds (value, fallback) {
  const n = Number(value)
  return typeof value === 'string' && value !== '' && Number.isFinite(n) && n >= 0 ? n : fallback
}

const gb = (bytes) => (bytes > 0 ? Math.round(bytes / 2 ** 30) : null)
const round = (v, digits = 1) => (typeof v === 'number' && Number.isFinite(v) ? +v.toFixed(digits) : null)

// Who is in the mesh, as this device sees them.

function managerOf (mesh) {
  return mesh.private?.manager || null
}

function advertOf (mesh, id) {
  return managerOf(mesh)?.peers.get(id)?.advert || null
}

// Round trips to every peer for `ms`, from the mesh's own pings.
async function sampleRtts (mesh, ms) {
  const samples = new Map()
  const manager = managerOf(mesh)
  const on = (peer, conn) => {
    const last = conn?.samples?.at(-1)
    if (!peer || !last) return
    if (!samples.has(peer.id)) samples.set(peer.id, [])
    samples.get(peer.id).push(last.rtt)
  }
  manager?.on('measure', on)
  await sleep(ms)
  manager?.off('measure', on)
  return samples
}

function describe (mesh, peer, model, samples, links) {
  const advert = advertOf(mesh, peer.id)
  const tag = readTag(peer.app)
  const gpu = peer.devices.find((d) => d.kind === 'gpu')
  const list = samples.get(peer.id) || []
  return {
    id: peer.id,
    self: false,
    name: peer.name || 'Device ' + peer.id.slice(0, 6),
    app: peer.app || null,
    chip: (gpu || peer.devices[0])?.name || null,
    memory: peer.memory?.total || null,
    platform: advert?.platform || null,
    link: links[peer.name] || tag.link,
    linkFrom: links[peer.name] ? 'flag' : tag.link ? 'device' : null,
    lan: !!peer.lan,
    rtt: { median: round(median(list), 1), min: list.length ? Math.min(...list) : null, samples: list.length, scheduler: peer.rtt === null ? null : round(peer.rtt, 1) },
    hasModel: peer.models.some((m) => m.id === model.id),
    delegate: !!peer.roles?.delegate,
    stage: !!peer.roles?.stage,
    why: peer.why || null,
    engine: peer.engine || null
  }
}

// What the planner sees: only the devices of one setup, with this device
// running nothing itself when the request is delegated, and with the
// memory of a split's devices set so that it needs all of them. The mesh
// plans and runs requests as it always does; only its view is narrowed.
export function focusable (mesh) {
  const graph = mesh.graph.bind(mesh)
  let focus = null
  mesh.graph = (opts) => {
    const g = graph(opts)
    if (!focus) return g
    g.nodes = g.nodes.filter((n) => n.self || focus.ids.has(n.id))
    for (const n of g.nodes) {
      if (n.self && !focus.self) {
        n.roles = { delegate: false, stage: false }
        n.head = false
      }
      if (focus.caps) n.capacity = Math.min(n.capacity, n.self ? focus.caps.head : focus.caps.stage)
      if (focus.head && n.self) n.capacity = Math.min(n.capacity, focus.head)
    }
    return g
  }
  return (f) => { focus = f }
}

// Stops the pipelines and the models this device runs, so one setup does
// not carry into the next.
async function reset (node) {
  if (typeof node.mesh._dropSessions === 'function') await node.mesh._dropSessions()
  for (const inst of node.engine.running?.() || []) await node.engine.release(inst.model, inst.key).catch(() => {})
}

function planError (plan) {
  if (plan.ok) return null
  const why = (plan.reasons || []).map((r) => r.reason).filter(Boolean)
  return `${plan.reason}${plan.cause ? ` (${plan.cause})` : ''}${why.length ? `: ${[...new Set(why)].join(', ')}` : ''}`
}

export async function measure (node, setup, { model, tokens, runs, names, log }) {
  const { mesh } = node
  const request = (signal) => mesh.chat({ model: model.id, body: body(tokens), mode: setup.mode, recover: false }, { signal })
  const plan = mesh.plan({ model: model.id, mode: setup.mode })
  if (!plan.ok) return { ...setup.row, error: planError(plan) }
  if (setup.count && plan.stages.length !== setup.count) return { ...setup.row, error: `planned ${plan.stages.length} devices, not ${setup.count}` }
  try {
    await timed(request())
    const list = []
    for (let i = 0; i < runs; i++) list.push(await timed(request()))
    const route = list[0].route
    const s = summary(list)
    const layers = route?.mode === 'pipeline' ? route.stages.map((st) => st.layers) : null
    log(`  ${setup.row.label}: ${round(s.client)} tokens/s, prompt ${round(s.prompt, 0)} tokens/s, first token ${round(s.firstTokenMs, 0)} ms`)
    return {
      ...setup.row,
      ran: (route?.stages || []).map((st) => st.name),
      layers,
      tokensPerSecond: round(s.client, 1),
      generation: round(s.generation, 1),
      prompt: round(s.prompt, 0),
      firstTokenMs: round(s.firstTokenMs, 0),
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      runs: s.runs
    }
  } catch (err) {
    // A stage that refused or failed is named: its message says "this device".
    const who = names.get(err?.peer) || null
    const error = `${who ? who + ': ' : ''}${String(err?.message ?? err).slice(0, 200)}`
    log(`  ${setup.row.label} failed: ${error}`)
    return { ...setup.row, error, code: err?.code || null }
  }
}

// The setups for this device and its peers, in the order they run.
export function setups ({ self, devices, plan, sizes, ctx, shares = 'even', head = 0 }) {
  const out = []
  if (!head) out.push({ row: { id: 'local', label: 'This device alone', mode: 'delegate', devices: [self.name] }, mode: 'delegate', focus: { ids: new Set(), self: true } })
  for (const d of head ? [] : devices) {
    const row = { id: `delegate-${d.id.slice(0, 8)}`, label: `Delegated to ${d.name}`, mode: 'delegate', devices: [d.name] }
    if (!d.hasModel) out.push({ row, skip: `${d.name} does not have the model` })
    else if (!d.delegate) out.push({ row, skip: `${d.name} does not run requests for other devices now${d.why ? ` (${d.why})` : ''}` })
    else out.push({ row, mode: 'delegate', focus: { ids: new Set([d.id]), self: false } })
  }
  const lenders = devices.filter((d) => d.stage).sort((a, b) => (a.rtt.min ?? Infinity) - (b.rtt.min ?? Infinity))
  for (const count of sizes) {
    const base = { id: `split-${count}`, label: `Split over ${count} devices`, mode: 'pipeline' }
    const picks = choices(lenders, count - 1)
    if (picks.length === 0) {
      out.push({ row: { ...base, devices: [self.name] }, skip: `${lenders.length} other device${lenders.length === 1 ? '' : 's'} lend${lenders.length === 1 ? 's' : ''} memory, ${count - 1} needed` })
      continue
    }
    // With auto shares the planner sees what each device really lends.
    let caps = null
    if (shares !== 'auto') {
      try {
        caps = capacities(plan, count, ctx)
      } catch (err) {
        out.push({ row: { ...base, devices: [self.name] }, skip: err.message })
        continue
      }
    }
    for (const pick of picks) {
      const names = [self.name, ...pick.map((d) => d.name)]
      const id = picks.length > 1 ? `${base.id}-${pick.map((d) => d.id.slice(0, 4)).join('')}` : base.id
      out.push({ row: { ...base, id, devices: names }, mode: 'pipeline', count, focus: { ids: new Set(pick.map((d) => d.id)), self: true, caps, ...(head ? { head } : {}) } })
    }
  }
  return out
}

// The order the setups run in, as indexes into them: this device alone,
// then the splits, then each device alone. A device that ran a model for
// this one keeps it loaded for a while, and on an 8 GB machine that memory
// is what a split would ask it to lend next: the splits go first, on devices
// that hold nothing yet. The tables keep the order of `list`.
export function runOrder (list) {
  const order = list.map((_, i) => i)
  const rank = (s) => (s.row.id === 'local' ? 0 : s.mode === 'pipeline' || s.row.mode === 'pipeline' ? 1 : 2)
  return order.sort((a, b) => rank(list[a]) - rank(list[b]) || a - b)
}

// The tables for the paper's evaluation.

const cell = (v) => (v === null || v === undefined ? 'n/a' : String(v).replace(/\|/g, '/'))

export function markdown (result) {
  const lines = []
  const m = result.model
  const title = m.quant && !String(m.name).toUpperCase().includes(m.quant.toUpperCase()) ? `${m.name} ${m.quant}` : m.name
  lines.push(`${title}, ${result.settings.tokens} tokens after a prompt of about ${result.settings.promptTokens ?? 950}, medians of ${result.settings.runs} runs after a warmup, ${result.settings.ctx}-token context, llama.cpp b${result.llama?.build ?? '?'}, guessing ahead ${result.settings.guesses ? 'on' : 'off'}${result.settings.shares === 'auto' ? ', each device\'s part of a split sized by what it lends' : ''}${result.settings.head ? `, this device holding at most ${gb(result.settings.head)} GB of it` : ''}, ${result.date.slice(0, 10)}.`)
  lines.push('')
  lines.push('| Device | Chip | Memory | Connection | Round trip (ms) | Lends memory |')
  lines.push('|--------|------|--------|------------|-----------------|--------------|')
  for (const d of result.devices) {
    const rtt = d.self ? 'this device' : d.rtt.median === null ? 'n/a' : `${d.rtt.median} (min ${d.rtt.min})`
    const lends = d.self ? 'n/a' : d.stage ? 'yes' : 'no'
    lines.push(`| ${cell(d.name)} | ${cell(d.chip)} | ${d.memory ? gb(d.memory) + ' GB' : 'n/a'} | ${cell(LINKS[d.link] || null)} | ${rtt} | ${lends} |`)
  }
  lines.push('')
  lines.push('| Setup | Devices | Blocks | Tokens/s | Prompt tokens/s | First token (ms) |')
  lines.push('|-------|---------|--------|----------|-----------------|------------------|')
  for (const r of result.results) {
    const devices = (r.ran?.length ? r.ran : r.devices).join(' + ')
    if (r.error || r.skipped) {
      lines.push(`| ${cell(r.label)} | ${cell(devices)} | n/a | ${cell(r.error ? 'failed: ' + r.error : r.skipped)} | n/a | n/a |`)
      continue
    }
    const blocks = r.layers ? r.layers.join(' + ') : String(m.blocks ?? 'all')
    lines.push(`| ${cell(r.label)} | ${cell(devices)} | ${blocks} | ${cell(r.tokensPerSecond)} | ${cell(r.prompt)} | ${cell(r.firstTokenMs)} |`)
  }
  lines.push('')
  lines.push('Tokens/s is counted on the device that asked, as tokens arrive. Prompt tokens/s is what llama.cpp reported on the device that read the prompt. Round trips are the mesh\'s own pings, one a second, before the runs.')
  return lines.join('\n') + '\n'
}

// The commands.

async function code (opts, log) {
  const node = await openNode(opts, { lend: false, log })
  try {
    let mesh = node.mesh.meshes()[0]
    if (!mesh) mesh = await node.mesh.create('bench')
    log(`${card(node)}, in ${node.dir}`)
    console.log(node.mesh.invite(mesh.id))
  } finally {
    await node.close()
  }
}

async function serve (opts, log) {
  const node = await openNode(opts, { lend: true, log })
  const stop = async () => { await node.close().catch(() => {}); process.exit(0) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const model = await ensureModel(node, opts, log)
  node.mesh.advertise()
  if (typeof opts.join === 'string') await node.mesh.join(opts.join, 'bench')
  if (node.mesh.meshes().length === 0) {
    await node.close()
    throw new Error('Not in a bench mesh: pass --join <code>, the code `node bench/devices.js code` prints on the device that measures')
  }
  log(`${card(node)}, lending, with ${model.name} ${model.quant || ''}`.trim())
  log('waiting for the device that measures; Ctrl-C to stop')
  const seen = new Set()
  node.mesh.on('update', () => {
    for (const p of node.mesh.peers()) {
      if (seen.has(p.id)) continue
      seen.add(p.id)
      log(`  ${p.name || p.id.slice(0, 8)} connected${p.lan ? ' on the LAN' : ''}`)
    }
  })
  await new Promise(() => {})
}

async function measureAll (opts, log) {
  const node = await openNode(opts, { lend: false, log })
  try {
    const model = await ensureModel(node, opts, log)
    node.mesh.advertise()
    if (node.mesh.meshes().length === 0) {
      const made = await node.mesh.create('bench')
      log('This device was in no bench mesh, so it made one. On the other devices:')
      log(`  node bench/devices.js serve --join ${made.code}`)
    }
    log(card(node))

    const expect = Number(opts.expect) > 0 ? Math.floor(Number(opts.expect)) : 0
    const wait = (Number(opts.wait) > 0 ? Number(opts.wait) : expect ? 120 : 30) * 1000
    const ready = () => node.mesh.peers().filter((p) => p.scope === 'private' && p.fresh)
    const until = Date.now() + wait
    const seen = new Set()
    // With --expect, until that many are here; without it, the whole wait.
    const enough = () => expect > 0 && ready().length >= expect
    while (Date.now() < until && !enough()) {
      for (const p of ready()) if (!seen.has(p.id)) { seen.add(p.id); log(`  ${p.name || p.id.slice(0, 8)} is here${p.lan ? ', on the LAN' : ''}`) }
      await sleep(500)
    }
    const peers = ready()
    if (expect && peers.length < expect) log(`  only ${peers.length} of ${expect} devices came; measuring those`)

    const settle = seconds(opts.settle, 20) * 1000
    log(`round trips for ${settle / 1000} s`)
    const samples = await sampleRtts(node.mesh, settle)
    const links = parseLinks(opts.link)
    const self = { id: node.mesh.id, self: true, name: node.name, app: appTag(node.hw.link), chip: node.hw.chip, memory: node.hw.memory, platform: `${process.platform}-${process.arch}`, link: links[node.name] || node.hw.link, lan: null, rtt: null, hasModel: true, delegate: true, stage: false }
    // Only the peers present now, once each.
    const devices = node.mesh.peers().filter((p) => p.scope === 'private' && p.fresh).map((p) => describe(node.mesh, p, model, samples, links))

    const sizes = (typeof opts.sizes === 'string' ? opts.sizes.split(',').map(Number) : [2, 3]).filter((n) => Number.isInteger(n) && n >= 2 && n <= 12)
    const runs = Number(opts.runs) > 0 ? Math.floor(Number(opts.runs)) : 3
    const tokens = Number(opts.tokens) > 0 ? Math.floor(Number(opts.tokens)) : 256
    const plan = node.store.plan(model.id)
    const names = new Map([self, ...devices].map((d) => [d.id, d.name]))
    const focus = focusable(node.mesh)
    const results = []
    const shares = opts.shares === 'auto' ? 'auto' : 'even'
    const list = setups({ self, devices, plan, sizes, ctx: node.ctx, shares, head: headShare(opts.head) })
    for (const i of runOrder(list)) {
      const setup = list[i]
      if (setup.skip) {
        log(`  ${setup.row.label}: ${setup.skip}`)
        results[i] = { ...setup.row, skipped: setup.skip }
        continue
      }
      log(setup.row.label)
      await reset(node)
      focus(setup.focus)
      try {
        results[i] = await measure(node, setup, { model, tokens, runs, names, log })
      } finally {
        focus(null)
      }
    }
    await reset(node)

    const pkg = JSON.parse(await fs.readFile(path.join(here, '..', 'package.json'), 'utf8'))
    const promptTokens = median(results.map((r) => r.promptTokens))
    return {
      date: new Date().toISOString(),
      sdk: pkg.version,
      llama: node.engine.info?.() || null,
      model: { id: model.id, name: model.name, quant: model.quant || null, bytes: model.bytes ?? null, blocks: plan?.blockCount ?? null },
      settings: { ctx: node.ctx, tokens, runs, guesses: !!opts.guesses, loose: !!opts.loose, shares, head: headShare(opts.head) || null, promptTokens },
      devices: [self, ...devices],
      results
    }
  } finally {
    await node.close()
  }
}

if (isMain(import.meta.url)) {
  const [command] = process.argv.slice(2)
  const opts = args(process.argv.slice(3))
  const log = (line) => console.error(line)
  // The llama.cpp engines kill their processes when this one exits; serve
  // closes its node first.
  if (command !== 'serve') {
    process.once('SIGINT', () => process.exit(130))
    process.once('SIGTERM', () => process.exit(143))
  }
  try {
    if (command === 'code') await code(opts, log)
    else if (command === 'serve') await serve(opts, log)
    else if (command === 'run') {
      const result = await measureAll(opts, log)
      const out = typeof opts.out === 'string' ? path.resolve(opts.out) : RESULTS
      log(`wrote ${await writeResult('devices.json', result, out)}`)
      const table = markdown(result)
      await fs.writeFile(path.join(out, 'devices.md'), table)
      log(`wrote ${path.join(out, 'devices.md')}`)
      console.log(table)
    } else {
      console.error('Usage: node bench/devices.js code | serve --join <code> | run [--expect <n>]; see the top of bench/devices.js')
      process.exitCode = 1
    }
  } catch (err) {
    console.error(err?.message ?? err)
    process.exitCode = 1
  }
}
