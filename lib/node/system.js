// What this machine can offer the mesh: memory, accelerators and how busy it
// is. The numbers feed capabilities(), which the Mesh turns into its advert.
//
// GPUs come from `llama-server --list-devices`, so they are the devices
// llama.cpp will really use. That takes seconds (it starts every backend),
// so the answer is kept until someone asks for a fresh one.

import os from 'node:os'
import fsp from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { estimateCompute } from '../capabilities.js'

const MiB = 1024 * 1024
const GiB = 1024 * MiB

// llama.cpp device names by backend. CPU, BLAS and RPC entries are not
// accelerators of this machine, and an unknown name is left out rather than
// guessed at.
const BACKENDS = [
  [/^MTL\d+$/, 'gpu', 'metal'],
  [/^CUDA\d+$/, 'gpu', 'cuda'],
  [/^Vulkan\d+$/, 'gpu', 'vulkan'],
  [/^ROCm\d+$/, 'gpu', 'rocm'],
  [/^SYCL\d+$/, 'gpu', 'sycl'],
  [/^(GPUOpenCL\d*|OpenCL\d+)$/, 'gpu', 'opencl'],
  [/^MUSA\d+$/, 'gpu', 'musa'],
  [/^CANN\d+$/, 'npu', 'cann'],
  [/^HTP\d+$/, 'npu', 'hexagon']
]

// Vulkan drivers that draw on the CPU; they would only slow llama.cpp down.
const SOFTWARE = /llvmpipe|lavapipe|swiftshader|softpipe/i

// GPUs llama.cpp lists but cannot start on: it aborts the moment it does.
// The ones known here are left out up front, so the machine runs on what it
// has left without a failed start first; any other is found when a start
// fails (LlamaEngine). Listing one is harmless.
const UNUSABLE = [
  // The Raspberry Pi's V3D: too little shared memory for ggml-vulkan's
  // matrix shaders.
  /^V3D\b/i
]

// GPUs built into the processor: the memory they report is system RAM, so
// that RAM is not there a second time for experts.
const INTEGRATED = /UHD Graphics|Iris|Intel\(R\) (?:HD )?Graphics|Arc\(TM\) Graphics|\b\d{3}V GPU|Radeon\(TM\) Graphics|Radeon Graphics|Radeon \d{3,4}[MS]\b|Vega \d+ Graphics|Adreno|Mali|PowerVR|Tegra|\bOrin\b|\bGB10\b/i

// "  MTL0: Apple M5 (25559 MiB, 25558 MiB free)" -> { id: 'MTL0', name: 'Apple M5', ... }
const LINE = /^\s*([A-Za-z][\w-]*):\s+(.*\S)\s+\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/

// skipped: an array that gets the GPUs left out because llama.cpp cannot
// run models on them, as { id, api, name }.
export function parseDevices (text, skipped = null) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = LINE.exec(line)
    if (!m) continue
    const [, id, name, total, free] = m
    const backend = BACKENDS.find(([re]) => re.test(id))
    if (!backend || SOFTWARE.test(name)) continue
    if (UNUSABLE.some((re) => re.test(name))) {
      skipped?.push({ id, api: backend[2], name: name.slice(0, 64) })
      continue
    }
    const memory = Number(total) * MiB
    out.push({
      id,
      kind: backend[1],
      api: backend[2],
      name: name.slice(0, 64),
      memory,
      free: Math.min(memory, Number(free) * MiB)
    })
  }
  return out
}

const probes = new Map() // llama-server path -> { devices: Promise, failed, crashed, at }
const unusable = new Map() // llama-server path -> GPUs it listed but cannot use

// The accelerators llama.cpp sees, as parseDevices returns them. A probe that
// fails counts as none: the machine still has its CPU. It is not kept for
// good, though: one slow start or busy driver would hide the GPU until the
// app restarts, so after `retry` ms the next call asks again.
export function listDevices (server, { env = process.env, refresh = false, timeout = 60_000, retry = 60_000 } = {}) {
  if (!server) return Promise.resolve([])
  const kept = probes.get(server)
  if (!refresh && kept && !(kept.failed && Date.now() - kept.at >= retry)) return kept.devices
  const probe = { devices: null, failed: false, crashed: null, at: Date.now() }
  probe.devices = new Promise((resolve) => {
    execFile(server, ['--list-devices'], { env, timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        probe.failed = true
        probe.at = Date.now()
        // Listing starts every backend, and a GPU driver can take the
        // program down with it: it ended on a signal or on Vulkan's error.
        // Not a listing that ran out of time, which a working GPU's can.
        const out = `${stdout}\n${stderr}`
        if (!err.killed && /ggml_vulkan/i.test(out) && (err.signal || /ggml_vulkan: (?:Error|Exception)|terminate called/i.test(out))) probe.crashed = 'vulkan'
      }
      const skipped = []
      const devices = err && !stdout ? [] : parseDevices(stdout, skipped)
      // Kept for good: once the engine hides them from llama.cpp, later
      // probes no longer list them.
      if (skipped.length) unusable.set(server, skipped)
      resolve(devices)
    })
  })
  probes.set(server, probe)
  return probe.devices
}

// The GPUs a probe of `server` found that llama.cpp cannot run models on,
// which listDevices leaves out, as { id, api, name }.
export function unusableDevices (server) {
  return unusable.get(server) || []
}

// The backend the last probe of `server` failed in ('vulkan'), or null.
export function crashedBackend (server) {
  return probes.get(server)?.crashed ?? null
}

// The GPU a stage or a pipeline head uses: the first one with room for
// `budget` bytes, else the first one.
export function pickGpu (devices, budget = 0) {
  const gpus = (devices || []).filter((d) => d.kind === 'gpu')
  return gpus.find((d) => !(budget > 0) || d.free >= budget) || gpus[0] || null
}

// Room kept free for everything else on the machine: 15%, at least 1 GiB so
// a small machine keeps room for its own apps, and at most 2 GiB.
function margin (bytes) {
  return Math.min(2 * GiB, Math.max(GiB, bytes * 0.15))
}

// Bytes of model this machine can hold. On unified memory, the GPU's share
// llama.cpp reports, less the margin: a model loaded there takes RAM other
// apps hold now, and macOS frees it by compressing them or writing them out,
// so what is free at the moment says little. A discrete GPU holds layers in
// its own memory only, and without a GPU the layers sit in free RAM.
export function usableMemory ({ unified = false, gpu = null, free = 0 } = {}) {
  if (gpu && unified) return Math.max(0, Math.floor(gpu.free - margin(gpu.free)))
  if (gpu) return Math.max(0, Math.floor(gpu.free))
  return Math.max(0, Math.floor(free - margin(free)))
}

// RAM a machine keeps for itself and its apps when it decides on its own
// what to lend, where models share the RAM with them.
export const KEEP = 6 * GiB

// Bytes this machine lends other devices in all, for models and for a
// mixture of experts' experts, when the person sets no limit: all it can
// hold, but where models and apps share the RAM (unified memory, a GPU
// built into the processor, no GPU), no more than leaves KEEP of the RAM to
// the machine. On a large machine that changes nothing; an 8 GB one keeps
// room for itself instead of lending most of its RAM. Beside a discrete GPU,
// all of it. total 0 is not known.
export function lendMemory ({ unified = false, gpu = null, free = 0, total = 0 } = {}) {
  const all = usableMemory({ unified, gpu, free }) + ramForExperts({ unified, gpu, free })
  if ((gpu && !unified && !isIntegrated(gpu)) || !(total > 0)) return all
  return Math.max(0, Math.min(all, Math.floor(total - KEEP)))
}

export function isIntegrated (gpu) {
  return INTEGRATED.test(gpu?.name || '')
}

// RAM a machine can give a mixture of experts' experts, which llama.cpp then
// keeps in CPU memory while the rest is on the GPU. Beside a discrete GPU:
// the free RAM. In a unified pool: the free RAM past the GPU's share, which
// macOS caps below the whole RAM, so a model a little larger than that share
// still runs in memory. A GPU built into another processor reports system
// RAM as its own, and without a GPU the RAM is where everything goes anyway.
export function ramForExperts ({ unified = false, gpu = null, free = 0 } = {}) {
  if (!gpu || isIntegrated(gpu)) return 0
  if (unified) {
    if (!(free > 0)) return 0
    return Math.max(0, Math.floor(free - margin(free) - usableMemory({ unified, gpu, free })))
  }
  return Math.max(0, Math.floor(free - margin(free)))
}

const PRESSURE = new Map([['1', 'normal'], ['2', 'warn'], ['4', 'critical']])
const LEVELS = ['normal', 'warn', 'critical']

// The level free memory tells: short below the margin a machine keeps for
// its apps (1 to 2 GiB), very short below half of it.
export function pressureByFree (free, total) {
  if (!(total > 0) || !Number.isFinite(free) || free < 0) return null
  const room = margin(total)
  return free < room / 2 ? 'critical' : free < room ? 'warn' : 'normal'
}

// Linux's pressure stall information for memory, /proc/pressure/memory:
// the share, in percent, of the last 10 seconds that some task, or all of
// them, waited for memory. null when the text is not that.
export function parseStall (text) {
  const out = {}
  for (const line of String(text ?? '').split('\n')) {
    const m = /^(some|full)\s.*?\bavg10=(\d+(?:\.\d+)?)/.exec(line.trim())
    if (m) out[m[1]] = Number(m[2])
  }
  return Number.isFinite(out.some) ? { some: out.some, full: Number.isFinite(out.full) ? out.full : 0 } : null
}

// The level stalls tell: tasks waiting for memory a tenth of the time is
// short, every task waiting that long is very short.
export function pressureByStall (stall) {
  if (!stall) return null
  return stall.full >= 10 ? 'critical' : stall.some >= 10 ? 'warn' : 'normal'
}

function worst (...levels) {
  const known = levels.filter((l) => LEVELS.includes(l))
  return known.length ? known.reduce((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a)) : null
}

function sysctlLevel (exec) {
  return new Promise((resolve) => {
    try {
      exec('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 2000, windowsHide: true }, (err, stdout) => {
        resolve(err ? null : PRESSURE.get(String(stdout ?? '').trim()) ?? null)
      })
    } catch {
      resolve(null)
    }
  })
}

async function stallLevel (read) {
  try {
    return pressureByStall(parseStall(await read('/proc/pressure/memory', 'utf8')))
  } catch {
    return null
  }
}

// How short of memory the system says it is now: 'normal', 'warn' or
// 'critical', or null where that cannot be told. On macOS, the kernel's own
// level, which counts what it can compress and write out, as free memory
// does not. On Linux, the worse of how long tasks wait for memory and how
// much is free, which counts the file cache it can drop. On Windows and
// elsewhere, how much is free, which counts its standby list.
export async function memoryPressure ({ platform = process.platform, exec = execFile, read = fsp.readFile, free = freeMemory, total = totalMemory } = {}) {
  if (platform === 'darwin') return sysctlLevel(exec)
  const byFree = pressureByFree(free(), total())
  if (platform === 'linux') return worst(await stallLevel(read), byFree)
  return byFree
}

// GB/s a model file reads at when llama.cpp pages experts in from it, as a
// first guess per platform until runs measure it. Well below what the disk
// does in one long read: a token reads experts from all over the file.
export function readSpeed ({ platform = process.platform, arch = process.arch } = {}) {
  if (platform === 'darwin') return arch === 'arm64' ? 2 : 1
  if (platform === 'linux' || platform === 'win32') return 1
  return 0.5
}

// Bytes free on the disk that holds `dir`, or 0 when that cannot be told.
export async function diskFree (dir, statfs = (p) => fsp.statfs(p)) {
  if (typeof dir !== 'string' || !dir) return 0
  try {
    const st = await statfs(dir)
    const free = Number(st.bavail) * Number(st.frsize || st.bsize)
    return Number.isFinite(free) && free > 0 ? Math.floor(free) : 0
  } catch {
    return 0
  }
}

function totalMemory () {
  const total = os.totalmem()
  // A container limit is the real total when there is one.
  const limit = typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0
  return limit > 0 && limit < total ? limit : total
}

function freeMemory () {
  // Node's figure counts memory the OS hands back on demand (file cache),
  // which os.freemem() leaves out on macOS.
  const available = typeof process.availableMemory === 'function' ? process.availableMemory() : 0
  return available > 0 ? Math.min(available, totalMemory()) : os.freemem()
}

function utilization () {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
  const load = os.loadavg()[0]
  if (!(cpus > 0) || !Number.isFinite(load)) return 0
  return Math.min(1, Math.max(0, load / cpus))
}

function cpuName () {
  const model = os.cpus()[0]?.model
  return typeof model === 'string' && model.trim() ? model.trim().slice(0, 64) : 'CPU'
}

// The capabilities() shape the Mesh advertises. Every input can be given, so
// tests can describe any machine. storage: { free, read } for the disk the
// models are on, read in GB/s as measured, else the guess for the platform.
export function describeSystem ({
  gpus = [],
  active = 0,
  queued = 0,
  platform = process.platform,
  arch = process.arch,
  total = totalMemory(),
  free = freeMemory(),
  cpu = cpuName(),
  load = utilization(),
  storage = {}
} = {}) {
  const unified = platform === 'darwin' && arch === 'arm64'
  const devices = gpus.map(({ kind, api, name, memory, free }) => ({ kind, api, name, memory, free }))
  devices.push({ kind: 'cpu', api: 'cpu', name: cpu, memory: total, free })
  const gpu = pickGpu(gpus)
  const read = Number.isFinite(storage?.read) && storage.read > 0 ? storage.read : readSpeed({ platform, arch })
  return {
    platform: `${platform}-${arch}`,
    memory: { total, free, usable: usableMemory({ unified, gpu, free }), lend: lendMemory({ unified, gpu, free, total }), unified, ram: ramForExperts({ unified, gpu, free }) },
    devices,
    compute: estimateCompute(devices),
    storage: { free: Number.isFinite(storage?.free) && storage.free > 0 ? Math.floor(storage.free) : 0, read },
    load: { utilization: Number.isFinite(load) ? Math.min(1, Math.max(0, load)) : 0, active, queued }
  }
}

// Probe this machine. `server` is the llama-server path, or null before
// llama.cpp is installed (then only the CPU is listed). `dir` is where the
// models are, for the free space of its disk.
export async function probeSystem ({ server = null, env, refresh = false, active = 0, queued = 0, dir = null } = {}) {
  const gpus = await listDevices(server, { env, refresh })
  return describeSystem({ gpus, active, queued, storage: { free: await diskFree(dir) } })
}
