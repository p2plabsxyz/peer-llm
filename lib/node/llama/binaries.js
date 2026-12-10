// The llama.cpp build peer-llm runs, pinned so every device in a mesh speaks
// the same RPC protocol. Release archives come from the llama.cpp project on
// GitHub and are checked against the SHA-256 recorded here before use.

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { cleanEnv } from '../system.js'
import { rename, removeAll } from '../files.js'

export const LLAMA_BUILD = 12063
// The RPC server's protocol version for this build; peers must match.
export const LLAMA_RPC = '8.0.1'

const BASE = `https://github.com/ggml-org/llama.cpp/releases/download/b${LLAMA_BUILD}/`

export const ASSETS = Object.freeze({
  'darwin-arm64': { name: 'llama-b12063-bin-macos-arm64.tar.gz', size: 16548497, sha256: '892b2823184bedbba35c7cbc52a368e2d83310631d25ebd950f5a5a48bfa131e' },
  'darwin-x64': { name: 'llama-b12063-bin-macos-x64.tar.gz', size: 12287456, sha256: '17a87c9c64646652ada68cc7fb745114262d46a12499869db39d2960803d43f6' },
  'linux-x64': { name: 'llama-b12063-bin-ubuntu-vulkan-x64.tar.gz', size: 35740852, sha256: 'b94dd25f275edacbdfd2c158421a95210bdf0e6f32e16eadcce5ea18bb8412c5' },
  'linux-x64-cpu': { name: 'llama-b12063-bin-ubuntu-x64.tar.gz', size: 22934753, sha256: 'b57e6b6df9b5af6a6ace2a0648bceda447ad95eca36b1cb2cef4a944b0ab4a76' },
  'linux-arm64': { name: 'llama-b12063-bin-ubuntu-vulkan-arm64.tar.gz', size: 29056175, sha256: '086156000f31cca3912d0ece2b50d50c07647342715ef18aa7493fcd57e33b2e' },
  'linux-arm64-cpu': { name: 'llama-b12063-bin-ubuntu-arm64.tar.gz', size: 18613353, sha256: 'd1d42b3732ce8042d9e54fc22e47842bb5310bba2bd16dc8362cc1b27312a0b3' },
  'win32-x64': { name: 'llama-b12063-bin-win-vulkan-x64.zip', size: 37554348, sha256: '7f2b50e5aa9b84b1fdf2a77790ac899a2a7d21160f8f806eefd6d177fa81bae0' },
  'win32-x64-cpu': { name: 'llama-b12063-bin-win-cpu-x64.zip', size: 24608957, sha256: '4e3766c32a517cdd66ea28f57c862d6b83582ba5d1354f9db585b34f7ad8cf62' },
  'win32-arm64': { name: 'llama-b12063-bin-win-vulkan-arm64.zip', size: 25626860, sha256: '6b219352752e3d98c36e7f4063997b7cea35afa89a41b2c3f55533dcd38883c1' },
  'win32-arm64-cpu': { name: 'llama-b12063-bin-win-cpu-arm64.zip', size: 13098072, sha256: 'f43d15a78ebac6d7ce96cb16a75469c094cfc328684b3889396bac26447749d4' }
})

export function assetKey ({ platform = process.platform, arch = process.arch, variant = '' } = {}) {
  const key = `${platform}-${arch}${variant ? '-' + variant : ''}`
  if (!ASSETS[key]) throw new Error(`No llama.cpp build for ${key}`)
  return key
}

const exe = (name, platform = process.platform) => (platform === 'win32' ? name + '.exe' : name)

// The two programs peer-llm runs, in a folder that holds an unpacked release.
export async function findLlama (dir, { platform = process.platform } = {}) {
  const candidates = [dir]
  // Releases unpack into a folder of their own, one or two levels down.
  for (let depth = 0, level = [dir]; depth < 2; depth++) {
    const next = []
    for (const folder of level) {
      let entries = []
      try { entries = await fs.readdir(folder, { withFileTypes: true }) } catch {}
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) next.push(path.join(folder, entry.name))
      }
    }
    candidates.push(...next)
    level = next
  }
  for (const folder of candidates) {
    const server = path.join(folder, exe('llama-server', platform))
    const rpc = path.join(folder, exe('ggml-rpc-server', platform))
    try {
      await fs.access(server)
      await fs.access(rpc)
      return { dir: folder, server, rpc, build: LLAMA_BUILD, rpcVersion: LLAMA_RPC }
    } catch {}
  }
  return null
}

async function sha256File (file) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

// Windows looks for a program named without a folder in the current folder
// first, so a tar.exe or powershell.exe left there would run in place of the
// system's. There its own ones are named in full, from %SystemRoot% (or
// C:\Windows when that is not a full path); elsewhere the name as it is.
const WINDOWS_TOOLS = Object.freeze({ tar: 'System32\\tar.exe', powershell: 'System32\\WindowsPowerShell\\v1.0\\powershell.exe' })

export function systemTool (name, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return name
  const root = [env.SystemRoot, env.SYSTEMROOT, env.windir].find((v) => typeof v === 'string' && /^[A-Za-z]:\\[\w .()\\-]*$/.test(v) && !v.split('\\').includes('..'))
  return path.win32.join(root || 'C:\\Windows', WINDOWS_TOOLS[name])
}

function run (cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    // tar reads an archive: it needs no secret this process may hold.
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], env: cleanEnv(), ...opts })
    let err = ''
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed: ${err.trim().slice(0, 400)}`))))
  })
}

// size: what the archive is known to be. One that is longer is not it, so
// the download stops there instead of writing until the disk is full, long
// before its checksum would say the same.
async function download (url, file, { onprogress, signal, size = Infinity } = {}) {
  const res = await fetch(url, { redirect: 'follow', signal })
  if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status} ${res.statusText}`)
  const total = Number(res.headers.get('content-length')) || 0
  const tooLong = () => new Error('The llama.cpp download is larger than the build it should be')
  if (total > size) {
    await res.body.cancel().catch(() => {})
    throw tooLong()
  }
  let received = 0
  const body = Readable.fromWeb(res.body)
  body.on('data', (chunk) => {
    received += chunk.length
    if (received > size) return body.destroy(tooLong())
    onprogress?.({ received, total })
  })
  await pipeline(body, createWriteStream(file))
}

const DOWNLOAD = '.download-'
// A download untouched this long was cut off (the program was killed).
const STALE_DOWNLOAD = 60 * 60 * 1000

// What downloads that were cut off left in `dir`. One still going, in
// another program, has touched its folder lately and stays.
async function sweepDownloads (dir) {
  let names = []
  try { names = await fs.readdir(dir) } catch { return }
  for (const name of names) {
    if (!name.startsWith(DOWNLOAD)) continue
    const full = path.join(dir, name)
    const st = await fs.stat(full).catch(() => null)
    if (st && Date.now() - st.mtimeMs > STALE_DOWNLOAD) await removeAll(full).catch(() => {})
  }
}

// Download, verify and unpack the pinned build into `dir` unless it is there.
// Archives that fail the checksum are deleted and never unpacked.
export async function ensureLlama ({ dir, platform = process.platform, arch = process.arch, variant = '', onprogress, signal } = {}) {
  const found = await findLlama(dir, { platform })
  if (found) {
    await sweepDownloads(dir)
    return found
  }
  const key = assetKey({ platform, arch, variant })
  const asset = ASSETS[key]
  await fs.mkdir(dir, { recursive: true })
  await sweepDownloads(dir)
  // Unpacked beside its folder, not in the system's temp folder: that is
  // often another disk (a tmpfs /tmp on Linux, C: when the data is on D:),
  // and a folder cannot be renamed from one disk to another.
  const tmp = await fs.mkdtemp(path.join(dir, DOWNLOAD))
  try {
    const archive = path.join(tmp, asset.name)
    await download(BASE + asset.name, archive, { onprogress, signal, size: asset.size })
    const digest = await sha256File(archive)
    if (digest !== asset.sha256) throw new Error(`The llama.cpp download does not match its checksum (${digest})`)
    const out = path.join(tmp, 'out')
    await fs.mkdir(out)
    // bsdtar unpacks both .tar.gz and .zip; it ships with macOS and Windows 10+.
    await run(systemTool('tar'), ['-xf', archive, '-C', out])
    await prune(out)
    // A release that unpacks into one folder is used from inside it.
    const top = await fs.readdir(out, { withFileTypes: true })
    const root = top.length === 1 && top[0].isDirectory() ? path.join(out, top[0].name) : out
    const staging = path.join(dir, `.b${LLAMA_BUILD}-${process.pid}`)
    await removeAll(staging)
    await rename(root, staging)
    const target = path.join(dir, `b${LLAMA_BUILD}`)
    await removeAll(target)
    await rename(staging, target)
  } finally {
    // Not worth failing a build that is in place for: what stays is swept
    // on a later start.
    await removeAll(tmp).catch(() => {})
  }
  const ready = await findLlama(dir, { platform })
  if (!ready) throw new Error('The llama.cpp archive did not contain llama-server and ggml-rpc-server')
  return ready
}

// Drop the tools peer-llm never runs, which is most of the archive.
const KEEP_EXE = new Set(['llama-server', 'ggml-rpc-server', 'llama-server.exe', 'ggml-rpc-server.exe'])
const TOOL_LIB = /(^|lib)llama-(?!server)[a-z-]+-impl\.(dylib|so|dll)$/

export async function prune (dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true })
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    const name = entry.name
    const full = path.join(entry.parentPath ?? entry.path, name)
    const isLib = /\.(dylib|dll)$/.test(name) || /\.so(\.\d+)*$/.test(name)
    const isText = /^(LICENSE|.*\.(md|txt))$/i.test(name)
    const isMetal = /\.metal$/.test(name)
    if (KEEP_EXE.has(name) || isText || isMetal) continue
    if (isLib && !TOOL_LIB.test(name)) continue
    await fs.rm(full, { force: true })
  }
}
