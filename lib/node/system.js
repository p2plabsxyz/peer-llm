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

// GPUs built into the processor: the memory they report is system RAM, so
// that RAM is not there a second time for experts.
const INTEGRATED = /UHD Graphics|Iris|Intel\(R\) (?:HD )?Graphics|Arc\(TM\) Graphics|\b\d{3}V GPU|Radeon\(TM\) Graphics|Radeon Graphics|Radeon \d{3,4}[MS]\b|Vega \d+ Graphics|Adreno|Mali|PowerVR|Tegra|\bOrin\b|\bGB10\b/i

// "  MTL0: Apple M5 (25559 MiB, 25558 MiB free)" -> { id: 'MTL0', name: 'Apple M5', ... }
const LINE = /^\s*([A-Za-z][\w-]*):\s+(.*\S)\s+\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/

export function parseDevices (text) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = LINE.exec(line)
    if (!m) continue
    const [, id, name, total, free] = m
    const backend = BACKENDS.find(([re]) => re.test(id))
    if (!backend || SOFTWARE.test(name)) continue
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

const probes = new Map() // llama-server path -> { devices: Promise, failed, at }

// The accelerators llama.cpp sees, as parseDevices returns them. A probe that
// fails counts as none: the machine still has its CPU. It is not kept for
// good, though: one slow start or busy driver would hide the GPU until the
// app restarts, so after `retry` ms the next call asks again.
export function listDevices (server, { env = process.env, refresh = false, timeout = 60_000, retry = 60_000 } = {}) {
  if (!server) return Promise.resolve([])
  const kept = probes.get(server)
  if (!refresh && kept && !(kept.failed && Date.now() - kept.at >= retry)) return kept.devices
  const probe = { devices: null, failed: false, at: Date.now() }
  probe.devices = new Promise((resolve) => {
    execFile(server, ['--list-devices'], { env, timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) {
        probe.failed = true
        probe.at = Date.now()
      }
      resolve(err && !stdout ? [] : parseDevices(stdout))
    })
  })
  probes.set(server, probe)
  return probe.devices
}

// The GPU a stage or a pipeline head uses: the first one with room for
// `budget` bytes, else the first one.
export function pickGpu (devices, budget = 0) {
  const gpus = (devices || []).filter((d) => d.kind === 'gpu')
  return gpus.find((d) => !(budget > 0) || d.free >= budget) || gpus[0] || null
}

// Room kept free for everything else on the machine.
function margin (bytes) {
  return Math.min(2 * GiB, bytes * 0.15)
}

// Bytes of model this machine can hold. Unified memory is one pool the GPU
// reports, a discrete GPU holds layers in its own memory only, and without a
// GPU the layers sit in free RAM.
export function usableMemory ({ unified = false, gpu = null, free = 0 } = {}) {
  if (gpu && unified) return Math.max(0, Math.floor(gpu.free - margin(gpu.free)))
  if (gpu) return Math.max(0, Math.floor(gpu.free))
  return Math.max(0, Math.floor(free - margin(free)))
}

export function isIntegrated (gpu) {
  return INTEGRATED.test(gpu?.name || '')
}

// RAM a machine with a discrete GPU can give a mixture of experts' experts,
// which llama.cpp then keeps in CPU memory while the rest is on the GPU. A
// unified pool or a GPU built into the processor already counts that RAM,
// and without a GPU the RAM is where everything goes anyway.
export function ramForExperts ({ unified = false, gpu = null, free = 0 } = {}) {
  if (!gpu || unified || isIntegrated(gpu)) return 0
  return Math.max(0, Math.floor(free - margin(free)))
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
    memory: { total, free, usable: usableMemory({ unified, gpu, free }), unified, ram: ramForExperts({ unified, gpu, free }) },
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
