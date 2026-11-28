// One emulated device: peer-llm's own Mesh and LlamaEngine, with the fake
// llama.cpp programs of bench/sim in place of the real ones, and the memory
// and accelerators of the device's type instead of this machine's.
//
// The engine is LlamaEngine itself. Only what it learns from the machine is
// replaced: capabilities() describes the emulated device with peer-llm's
// own rules (lib/node/system.js describeSystem: what llama.cpp can use, the
// 6 GiB a machine whose models share its RAM keeps, a discrete GPU's free
// memory), from the GPUs the fake llama-server lists. A phone follows the
// phone app's rules instead (devices.js phoneMemory, phonePlan): it runs
// whole models only, never a part of a split, so its mesh has no transport
// and does not lend stages.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Mesh } from '../../lib/mesh.js'
import { MemoryStorage } from '../../lib/storage.js'
import { LlamaEngine } from '../../lib/node/llama/engine.js'
import { describeSystem, parseDevices } from '../../lib/node/system.js'
import { tcpTransport } from '../../lib/node/tunnel.js'
import { MeshError } from '../../lib/router.js'
import { GiB, MiB, freeRam, phoneMemory, phonePlan, readOf } from './devices.js'
import { entryOf } from './models.js'
import { HOP, CLASSES } from './links.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

// The device's numbers as its fake llama.cpp programs read them.
export function deviceFile (type, speed, cpu, { dir, settings, batch }) {
  const gpu = type.gpu
    ? { id: type.gpu.id, name: type.gpu.name, memory: type.gpu.memory * MiB, free: (type.gpu.free ?? type.gpu.memory) * MiB }
    : null
  const listing = 'Available devices:\n' + (gpu ? `  ${gpu.id}: ${gpu.name} (${type.gpu.memory} MiB, ${type.gpu.free ?? type.gpu.memory} MiB free)\n` : '')
  return {
    name: type.label,
    type: type.id,
    dir,
    settings,
    listing,
    gpu,
    unified: type.platform === 'darwin' || !!type.phone,
    // A phone's model gets what the phone app gives it.
    ram: type.phone ? phoneMemory(type).usable : freeRam(type),
    phone: !!type.phone,
    // RAM lent for a mixture of experts' experts beyond the GPU's memory
    // (describeSystem's memory.ram), the CPU's speed on them, and the
    // disk's for experts left as pages of the file.
    ramExperts: type.phone ? 0 : capabilitiesOf(type).memory.ram || 0,
    speed: { decode: speed.decode, t0: speed.t0, prompt: speed.prompt, stage: speed.stage, stagePrompt: speed.stagePrompt, disk: speed.disk, ram: cpu.decode, read: readOf(type), batch },
    cpu: { decode: cpu.decode },
    hop: { fixed: HOP.fixed, roundTrips: HOP.roundTrips }
  }
}

// llama-server and ggml-rpc-server for this device: the fakes, run by this
// Node with the device's file. They exec, so the pid the engine sees is the
// fake's own.
async function programs (dir, deviceJson) {
  const bin = path.join(dir, 'bin')
  await fs.mkdir(bin, { recursive: true })
  const wrap = async (name, script) => {
    const body = `#!/bin/sh\nSIM_DEVICE=${quote(deviceJson)} exec ${quote(process.execPath)} --max-old-space-size=64 ${quote(path.join(here, script))} "$@"\n`
    await fs.writeFile(path.join(bin, name), body, { mode: 0o755 })
  }
  await wrap('llama-server', 'fake-server.js')
  await wrap('ggml-rpc-server', 'fake-rpc.js')
  return bin
}

// The model store interface the engine uses, over the models this device
// holds files of. Each "file" is JSON with the model's plan.
function store (held, files, dir) {
  const entries = held.map((m) => ({ ...entryOf(m), files: [], extras: [] }))
  return {
    dir,
    list: () => entries.map((e) => ({ ...e })),
    get: (id) => entries.find((e) => e.id === id) || null,
    path: (id) => files.get(id) ?? null,
    extraPath: () => null,
    plan: (id) => held.find((m) => m.id === id)?.plan ?? null
  }
}

// What a device of this type tells the mesh, by peer-llm's own rules, as
// its engine's capabilities() does once it runs (no programs needed).
export function capabilitiesOf (type) {
  if (type.phone) {
    const mem = phoneMemory(type)
    return { memory: { total: mem.total, usable: mem.usable, lend: mem.usable }, compute: 30 }
  }
  const gpus = type.gpu ? parseDevices(`  ${type.gpu.id}: ${type.gpu.name} (${type.gpu.memory} MiB, ${type.gpu.free ?? type.gpu.memory} MiB free)`) : []
  return describeSystem({ gpus, platform: type.platform, arch: type.arch, total: type.memory, free: freeRam(type), cpu: type.gpu ? 'CPU' : type.label, load: 0, storage: { free: 4e12, read: readOf(type) } })
}

// Bytes a device of this type lends with no limit set: what it can use,
// within what it keeps for itself (Mesh.budget()).
export function lendOf (type) {
  const m = capabilitiesOf(type).memory
  return Math.min(m.usable, Number.isFinite(m.lend) ? m.lend : Infinity)
}

export class SimEngine extends LlamaEngine {
  constructor ({ type, ...opts }) {
    super(opts)
    this.type = type
    this.mesh = null
    // peerId -> { mbps, cls }: the link to each device, for loading a part.
    this.linkOf = () => null
  }

  // As LlamaEngine's, with the emulated device's memory and platform.
  async capabilities () {
    const gpus = await this._devices()
    let active = 0
    let queued = 0
    for (const inst of this.instances.values()) {
      active += Math.min(inst.streams, this.parallel)
      queued += inst.waiting + Math.max(0, inst.streams - this.parallel)
    }
    queued += this.line.length
    const t = this.type
    return describeSystem({
      gpus,
      active,
      queued,
      platform: t.platform,
      arch: t.arch,
      total: t.memory,
      free: freeRam(t),
      cpu: t.gpu ? 'CPU' : t.label,
      load: 0,
      storage: { free: 4e12, read: readOf(t) }
    })
  }

  async memoryPressure () {
    return 'normal'
  }

  // The link to each stage, for the fake llama-server to load parts by.
  async * run (modelId, request = {}, options = {}) {
    if (options.layout) await this._links(options.layout)
    return yield * super.run(modelId, request, options)
  }

  async _links (layout) {
    const session = [...(this.mesh?.sessions.values() || [])].find((s) => s.layout?.key === layout.key)
    const out = {}
    layout.rpc.forEach((endpoint, i) => {
      const peer = session?.peers?.[i]
      const link = peer ? this.linkOf(peer) : null
      out[endpoint.split(':')[1]] = link || { mbps: CLASSES.wifi.mbps, cls: 'wifi' }
    })
    await fs.writeFile(path.join(this.cacheDir, '..', 'links.json'), JSON.stringify(out))
  }
}

// A phone: the phone app's capabilities and plans, whole models only.
export class SimPhoneEngine extends SimEngine {
  info () {
    // As an iPhone's advert says: llama.rn's llama.cpp, no RPC server.
    return this.bins ? { name: 'llama.cpp', build: 10256, rpc: null } : null
  }

  async capabilities () {
    const mem = phoneMemory(this.type)
    let active = 0
    for (const inst of this.instances.values()) active += inst.streams
    return {
      platform: `${this.type.platform}-${this.type.arch}`,
      memory: { total: mem.total, free: mem.total - mem.budget, usable: mem.usable, lend: mem.usable, unified: true, ram: 0 },
      devices: [{ kind: 'cpu', api: 'cpu', name: 'Phone', memory: mem.total, free: mem.total - mem.budget }],
      compute: 30,
      storage: { free: 0, read: 0 },
      load: { utilization: active > 0 ? 1 : 0, active, queued: 0 }
    }
  }

  modelPlan (id) {
    return phonePlan(super.modelPlan(id))
  }

  async * run (modelId, request = {}, options = {}) {
    if (options.layout) throw new MeshError('This phone does not run split models', 'ERR_BAD_LAYOUT')
    return yield * super.run(modelId, request, options)
  }
}

// Builds one device: its folder, programs, engine and Mesh (not yet in a
// private mesh). spec: { name, type, speed, cpu, held: [model], place }.
export async function createDevice (spec, { root, bootstrap, settings, batch = 0, modelFiles }) {
  const dir = path.join(root, spec.name.replace(/[^a-zA-Z0-9_-]+/g, '-'))
  await fs.mkdir(path.join(dir, 'cache'), { recursive: true })
  const deviceJson = path.join(dir, 'device.json')
  await fs.writeFile(deviceJson, JSON.stringify(deviceFile(spec.type, spec.speed, spec.cpu, { dir, settings, batch })))
  const binDir = await programs(dir, deviceJson)
  const phone = !!spec.type.phone
  const Engine = phone ? SimPhoneEngine : SimEngine
  const engine = new Engine({
    type: spec.type,
    binDir,
    cacheDir: path.join(dir, 'cache'),
    store: store(spec.held, modelFiles, dir),
    speculative: false,
    log: spec.log || null,
    ...(spec.engine || {})
  })
  await engine.ready()
  const mesh = new Mesh({
    storage: new MemoryStorage(),
    bootstrap,
    lan: false,
    name: spec.name,
    engine,
    // A phone never holds a part of a split.
    transport: phone ? null : tcpTransport,
    share: phone ? { stage: false } : {},
    ...(spec.mesh || {})
  })
  engine.mesh = mesh
  await mesh.ready()
  return { dir, engine, mesh, spec }
}

export { GiB }
