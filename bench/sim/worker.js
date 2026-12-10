// One process of the emulated mesh: it hosts some of the devices, delays
// every frame they send as their links would, and runs what the
// coordinator (cluster.js) asks of them over IPC: join the mesh, plan, chat,
// count frames, lose power.

import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { PeerManager } from '../../lib/peer-manager.js'
import { TYPES } from '../../lib/protocol.js'
import { createDevice } from './device.js'
import { loadModels } from './models.js'
import { CLASSES, linkClass, pairRtt, LinkLine, Uplink } from './links.js'
import { typeOf } from './devices.js'

const devices = new Map() // name -> device
const byManager = new Map() // PeerManager -> device
let table = {} // id -> { name, place }
// Link settings: the tunnel extra (ms one way) and round trips set for
// named pairs ({ 'A|B': ms }), as the calibration uses them.
let linkSettings = { extra: null, rtts: {} }
const counter = { on: false, frames: 0, bytes: 0, byType: {} }
const lines = { frames: 0, late: 0 }
const SKIP = new Set([TYPES.PING, TYPES.PONG, TYPES.ADVERT])
const lag = monitorEventLoopDelay({ resolution: 2 })
lag.enable()

function noop () {}

function count (frame) {
  if (!counter.on || !frame || frame.byteLength < 1 || SKIP.has(frame[0])) return
  counter.frames++
  counter.bytes += frame.byteLength
  counter.byType[frame[0]] = (counter.byType[frame[0]] || 0) + 1
}

// Every connection a device opens, once the other side has said who it is,
// sends through the line of that link. A device that lost its power takes
// no new connection and says nothing on it.
const addConnection = PeerManager.prototype.addConnection
PeerManager.prototype.addConnection = function (conn, proof) {
  const device = byManager.get(this) || [...devices.values()].find((d) => d.mesh.private?.manager === this)
  if (device) byManager.set(this, device)
  const other = table[proof?.peer?.id]
  if (device && other && conn.message) {
    if (device.dead) return
    const me = table[device.mesh.id]
    const cls = linkClass(me.place, other.place)
    const named = linkSettings.rtts[me.name + '|' + other.name] ?? linkSettings.rtts[other.name + '|' + me.name]
    const rtt = Number.isFinite(named) ? named : pairRtt(device.mesh.id, proof.peer.id, cls)
    const message = conn.message
    const send = message.send
    const line = new LinkLine((frame) => send.call(message, frame), { oneWay: rtt / 2, ...(Number.isFinite(linkSettings.extra) ? { extra: linkSettings.extra } : {}), uplink: device.uplinks?.[cls === 'wifi' ? 'lan' : 'wan'] || null, stats: lines })
    device.lines.add(line)
    message.send = (frame) => {
      count(frame)
      line.push(frame)
      return true
    }
  }
  return addConnection.call(this, conn, proof)
}

const attach = PeerManager.prototype.attach
PeerManager.prototype.attach = function (socket, info) {
  const device = byManager.get(this)
  // No answer at all, as from a device whose power is off.
  if (device?.dead) {
    socket.on?.('error', noop)
    return
  }
  return attach.call(this, socket, info)
}

// The link from a device to a peer, for loading parts of a model.
function linkOf (device, peerId) {
  const me = table[device.mesh.id]
  const other = table[peerId]
  if (!me || !other) return null
  const cls = linkClass(me.place, other.place)
  return { cls, mbps: linkSettings.mbps || CLASSES[cls].mbps }
}

// The power goes: nothing more leaves the device, its connections stay
// open and silent (no close reaches the others, as from a device that is
// off), and its llama.cpp programs die with it.
function powerCut (device) {
  device.dead = true
  for (const line of device.lines) line.kill()
  for (const manager of [device.mesh.private?.manager, device.mesh.public?.manager]) {
    for (const conn of manager?.connections || []) {
      conn.onframe = noop
      conn.ping = noop
      // Its sockets stay open: a reset from the other side must not end
      // this process.
      conn.socket?.on?.('error', noop)
      conn.destroy = () => { conn.closed = true }
    }
    if (manager) manager.closed = true
  }
  const pids = []
  for (const { child } of device.engine.children.values()) {
    if (child?.pid) pids.push(child.pid)
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
  return pids
}

// Plans see only some devices, as bench/devices.js focuses its setups:
// { names, self (this device may run it), caps: { head, stage } bytes }.
function focusable (device) {
  const graph = device.mesh.graph.bind(device.mesh)
  device.mesh.graph = (opts) => {
    const g = graph(opts)
    const focus = device.focus
    if (!focus) return g
    g.nodes = g.nodes.filter((n) => n.self || focus.ids.has(n.id))
    for (const n of g.nodes) {
      if (n.self && !focus.self) {
        n.roles = { delegate: false, stage: false }
        n.head = false
      }
      if (focus.caps) n.capacity = Math.min(n.capacity, n.self ? focus.caps.head : focus.caps.stage)
    }
    return g
  }
}

function summary (device) {
  const peers = device.mesh.peers()
  return {
    name: device.spec.name,
    id: device.mesh.id,
    peers: peers.length,
    fresh: peers.filter((p) => p.fresh && p.memory).length,
    lending: device.mesh.budget(),
    models: device.mesh.models().length
  }
}

// A chat from one device, told to the coordinator as it goes.
async function chat (device, id, request) {
  const t0 = performance.now()
  const out = { id, device: device.spec.name, started: Date.now(), times: [], text: '', route: null, recovered: [], waiting: [], final: null, error: null }
  const tell = (event) => process.send({ event, id, ...event === 'progress' ? { tokens: out.times.length } : {} })
  // When this device gave up on a device and planned again, and why.
  out.reroutes = []
  const onreroute = (e) => out.reroutes.push({ at: Date.now(), code: e?.error?.code || null })
  device.mesh.on('reroute', onreroute)
  try {
    const run = device.mesh.chat(request)
    for (;;) {
      const { value, done } = await run.next()
      if (done) {
        out.final = value ? { finish: value.finish_reason, usage: value.usage, timings: value.timings, route: value.route } : null
        break
      }
      if (value.route && !out.route) out.route = value.route
      if (value.recovered) out.recovered.push({ ...value.recovered, at: performance.now() - t0, tokens: out.times.length })
      if (value.waiting) out.waiting.push({ ...value.waiting, at: performance.now() - t0 })
      const text = value.delta?.content
      if (text) {
        out.times.push(performance.now() - t0)
        out.text += text
        if (out.times.length === 1) tell('first')
        else if (out.times.length % 8 === 0) tell('progress')
      }
    }
  } catch (err) {
    out.error = { code: err.code || null, message: String(err.message).slice(0, 300) }
  }
  device.mesh.off('reroute', onreroute)
  out.ms = performance.now() - t0
  return out
}

async function handle (msg) {
  const { op } = msg
  if (op === 'create') {
    const models = loadModels()
    const files = new Map(Object.entries(msg.modelFiles))
    for (const spec of msg.devices) {
      const type = typeOf(spec.type)
      const held = spec.held.map((k) => models[k])
      const device = await createDevice({ ...spec, type, held }, { root: msg.root, bootstrap: msg.bootstrap, settings: msg.settings, batch: msg.batch, modelFiles: files })
      device.lines = new Set()
      device.dead = false
      device.uplinks = null
      device.engine.linkOf = (peer) => linkOf(device, peer)
      device.focus = null
      focusable(device)
      devices.set(spec.name, device)
    }
    return [...devices.values()].map((d) => ({ name: d.spec.name, id: d.mesh.id }))
  }
  if (op === 'table') {
    table = msg.table
    linkSettings = { extra: null, rtts: {}, mbps: null, ...msg.links }
    // A rate set for the run stands for every class's.
    for (const device of devices.values()) {
      device.uplinks = { lan: new Uplink(linkSettings.mbps || CLASSES.wifi.mbps), wan: new Uplink(linkSettings.mbps || CLASSES.city.mbps) }
    }
    return true
  }
  if (op === 'mesh') {
    const device = devices.get(msg.device)
    const created = await device.mesh.create(msg.name || 'sim')
    await device.mesh.private.swarm.flush()
    return created.code
  }
  if (op === 'join') {
    for (const name of msg.devices) {
      const device = devices.get(name)
      await device.mesh.join(msg.code)
      await device.mesh.private.swarm.flush()
    }
    return true
  }
  if (op === 'status') return [...devices.values()].filter((d) => !d.dead).map(summary)
  if (op === 'sees') {
    const device = devices.get(msg.device)
    return device.mesh.peers().filter((p) => p.fresh && p.memory && p.rtt !== null).map((p) => ({ id: p.id, rtt: p.rtt, lending: p.memory?.budget || 0, models: p.models.map((m) => m.id), roles: p.roles }))
  }
  if (op === 'plan') {
    const device = devices.get(msg.device)
    const plan = device.mesh.plan(msg.request)
    return { ok: plan.ok, reason: plan.reason || null, cause: plan.cause || null, mode: plan.mode || null, executor: plan.executor || null, stages: plan.stages || [], estimate: plan.estimate || null, route: plan.route || null, considered: plan.considered, need: plan.need?.total ?? null, tiers: plan.tiers || null, storage: !!plan.storage, placement: plan.placement || null, reasons: (plan.reasons || []).slice(0, 400).map((r) => r.reason) }
  }
  if (op === 'chat') return chat(devices.get(msg.device), msg.id, msg.request)
  if (op === 'graph') {
    const device = devices.get(msg.device)
    return device.mesh.graph().nodes.map((n) => ({ id: n.id, self: !!n.self, capacity: n.capacity, ram: n.ram, read: n.read, gpu: n.gpu, roles: n.roles, head: n.head, models: n.models.length, rtt: n.rtt, links: Object.keys(n.links || {}).length }))
  }
  if (op === 'inUse') {
    const device = devices.get(msg.device)
    if (device.engine.stage) return 'stage'
    if (device.mesh.sessions.size > 0) return 'head'
    if (device.engine.running().some((i) => i.active > 0)) return 'runs'
    return null
  }
  if (op === 'focus') {
    const device = devices.get(msg.device)
    device.focus = msg.focus ? { ids: new Set(msg.focus.ids), self: msg.focus.self !== false, caps: msg.focus.caps || null } : null
    return true
  }
  if (op === 'kill') {
    const pids = []
    for (const name of msg.devices) {
      const device = devices.get(name)
      if (device && !device.dead) pids.push(...powerCut(device))
    }
    return pids
  }
  if (op === 'frames') {
    if (msg.start) {
      counter.on = true
      counter.frames = counter.bytes = 0
      counter.byType = {}
      return true
    }
    counter.on = false
    return { frames: counter.frames, bytes: counter.bytes, byType: { ...counter.byType } }
  }
  if (op === 'health') {
    const out = { lagP50: lag.percentile(50) / 1e6, lagP99: lag.percentile(99) / 1e6, lagMax: lag.max / 1e6, frames: lines.frames, lateMs: lines.frames ? lines.late / lines.frames : 0, rss: process.memoryUsage().rss }
    if (msg.reset) {
      lag.reset()
      lines.frames = lines.late = 0
    }
    return out
  }
  if (op === 'forget') {
    // What a device learned of others' speeds and failures: a first answer
    // that waited minutes for a model to load counts that wait in the speed
    // it saw, which then sends the next request elsewhere.
    const device = devices.get(msg.device)
    device.mesh.observed.clear()
    device.mesh.cooldowns.clear()
    return true
  }
  if (op === 'release') {
    // Every model loaded on these devices stops, so the next request plans
    // afresh: no pipeline or loaded model kept from before.
    for (const device of devices.values()) {
      if (device.dead) continue
      for (const [model] of device.mesh.sessions) await device.mesh._dropSession(model)
      for (const inst of device.engine.running()) await device.engine.release(inst.model, inst.key).catch(noop)
      device.mesh.observed.clear()
      device.mesh.tps = {}
      device.mesh.cooldowns.clear()
    }
    // A stage lets go once its head has: wait for this process's stages.
    const end = Date.now() + 60_000
    while (Date.now() < end && [...devices.values()].some((d) => !d.dead && d.engine.stage)) await new Promise((resolve) => setTimeout(resolve, 200))
    return true
  }
  if (op === 'close') {
    await Promise.allSettled([...devices.values()].map(async (d) => {
      if (d.dead) {
        // Its sockets were left open; close for good now.
        for (const manager of [d.mesh.private?.manager]) for (const conn of manager?.connections || []) conn.socket?.destroy?.()
      }
      await d.mesh.close().catch(noop)
      await d.engine.close().catch(noop)
    }))
    return true
  }
  throw new Error(`unknown op ${op}`)
}

process.on('message', (msg) => {
  if (!msg || typeof msg.op !== 'string') return
  handle(msg).then(
    (result) => process.send({ reply: msg.seq, result }),
    (err) => process.send({ reply: msg.seq, error: { message: err.message, stack: err.stack } })
  )
})
// The coordinator gone: so is this process, and the engines' programs with
// it (LlamaEngine kills them on exit).
process.on('disconnect', () => process.exit(0))
process.on('unhandledRejection', (err) => process.send?.({ event: 'warning', message: String(err?.stack || err) }))
process.send({ event: 'ready' })
