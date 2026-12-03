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

// The environment of every program this package starts (llama-server, the
// RPC server, tar, ps): this process's own, less what holds a person's
// secrets. An app or a shell often runs with tokens and keys in its
// environment, and a program that parses model files and other devices'
// bytes is no place for them. Everything else goes along: a GPU's driver,
// a BLAS or an OpenMP library is set up with variables nobody can list in
// full (DRI_PRIME, __NV_PRIME_RENDER_OFFLOAD, VK_ICD_FILENAMES and many
// more), and leaving one out would cost someone their GPU without a word.
// Names are told apart whatever their case, as Windows does.
//
// Out by a part of the name, parts being what "_" sets apart: MY_API_KEY,
// DB_PASSWORD, NVIDIA_API_KEY, SSH_AUTH_SOCK. The longer words also where a
// part only ends with one (PGPASSWORD, AUTHTOKEN).
const ENV_SECRET_PARTS = new Set(['KEY', 'AUTH', 'OAUTH', 'PASS', 'PASSPHRASE', 'COOKIE', 'SECRETS'])
const ENV_SECRET_ENDS = /(?:PASSWORD|PASSWD|TOKEN|SECRET|APIKEY|CREDENTIALS?)$/
// Out by family: what cloud, code hosting and AI services, package managers,
// containers and key agents read. None of it is for llama.cpp. LLAMA_ is
// llama.cpp's own way to take options, which only the engine may give it.
const ENV_FAMILIES = [
  'LLAMA_', 'AWS_', 'AZURE_', 'GCP_', 'GCLOUD_', 'GH_', 'GITHUB_', 'GITLAB_', 'NPM_', 'HF_', 'HUGGING_FACE_', 'HUGGINGFACE_',
  'OPENAI_', 'ANTHROPIC_', 'MISTRAL_', 'COHERE_', 'GROQ_', 'OPENROUTER_', 'STRIPE_', 'TWILIO_', 'SLACK_', 'DOCKER_', 'KUBE',
  'GPG_', 'ELECTRON_'
]
const ENV_NAMES = new Set(['NODE_OPTIONS', 'NETRC', 'PGPASSFILE', 'MYSQL_PWD', 'DATABASE_URL', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'PEER_LLM_PASS_ENV'])
// A proxy, which may hold a login: no program started here downloads.
const ENV_PROXY = /(^|_)PROXY$/
// An address with a login in it (postgres://me:secret@host), under any name.
const URL_WITH_LOGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s@]*:[^/?#\s@]+@/i
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_()]*$/

function envSecret (name, value) {
  if (ENV_NAMES.has(name) || ENV_PROXY.test(name)) return true
  if (ENV_FAMILIES.some((family) => name.startsWith(family))) return true
  if (name.split('_').some((part) => ENV_SECRET_PARTS.has(part) || ENV_SECRET_ENDS.test(part))) return true
  return URL_WITH_LOGIN.test(value)
}

/**
 * `base` (this process's environment) as a program started from here gets
 * it: all of it but the variables that hold, or may hold, a secret (see
 * above). One of those goes along anyway when it is named: in `pass`
 * (names), or in the PEER_LLM_PASS_ENV variable of `base`, names with commas
 * or spaces between them. Never a LLAMA_ one.
 * @param {object} [base]
 * @param {{ pass?: string[] }} [options]
 * @returns {object}
 */
export function cleanEnv (base = process.env, { pass = [] } = {}) {
  const named = [...(Array.isArray(pass) ? pass : []), ...String(base?.PEER_LLM_PASS_ENV ?? '').split(/[\s,]+/)]
  const wanted = new Set(named.filter((name) => typeof name === 'string' && ENV_NAME.test(name)).map((name) => name.toUpperCase()))
  const env = {}
  for (const [key, value] of Object.entries(base || {})) {
    if (value === undefined || value === null) continue
    const name = key.toUpperCase()
    if (name.startsWith('LLAMA_')) continue
    if (wanted.has(name) || !envSecret(name, String(value))) env[key] = String(value)
  }
  return env
}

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
export function listDevices (server, { env = cleanEnv(), refresh = false, timeout = 60_000, retry = 60_000 } = {}) {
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
      exec('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 2000, windowsHide: true, env: cleanEnv() }, (err, stdout) => {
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

// What the processors' time went to so far, from os.cpus(): busy and in
// all, in milliseconds.
function cpuTimes (cpus) {
  let busy = 0
  let total = 0
  for (const { times } of cpus || []) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq
    if (!Number.isFinite(all)) continue
    total += all
    busy += all - times.idle
  }
  return { busy, total }
}

// The share of the time between two of those that the processors were busy.
export function busyBetween (before, after) {
  const total = after.total - before.total
  return total > 0 ? Math.min(1, Math.max(0, (after.busy - before.busy) / total)) : 0
}

let lastTimes = null

// How busy this machine is, 0 to 1: the last minute's load average over
// its processors. Windows keeps no load average (Node says 0 there), so
// there it is the share of time the processors were busy since the last
// time this was asked (since the machine started, the first time), taken
// again at most once a second.
export function cpuLoad ({ platform = process.platform, cpus = os.cpus, loadavg = os.loadavg, now = Date.now() } = {}) {
  if (platform === 'win32') {
    const age = lastTimes ? now - lastTimes.at : -1
    if (age >= 0 && age < 1000) return lastTimes.load
    const times = cpuTimes(cpus())
    const load = busyBetween(lastTimes?.times || { busy: 0, total: 0 }, times)
    lastTimes = { at: now, times, load }
    return load
  }
  const count = typeof os.availableParallelism === 'function' ? os.availableParallelism() : cpus().length
  const load = loadavg()[0]
  if (!(count > 0) || !Number.isFinite(load)) return 0
  return Math.min(1, Math.max(0, load / count))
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
  load = cpuLoad({ platform }),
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
