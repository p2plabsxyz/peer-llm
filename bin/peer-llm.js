#!/usr/bin/env node
// peer-llm from a terminal: chat with your mesh, run a node on a home server,
// manage meshes and models, or ask the mesh something.

import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createNodeMesh, FileStorage, ModelStore, HFClient, DEFAULT_PORT, findLlama, ensureLlama, LLAMA_BUILD, pickProjector } from '../lib/node/index.js'
import { Mesh } from '../lib/mesh.js'
import { useColor, palette, gb, size, peerList, steady, steadyPeers, STEADY, oncePer } from './format.js'
import { memoryLabel, memoryLine, MESH_MEMORY_OFF_RUN } from '../lib/cli/recall.js'
import { dataFolder, folderNote } from './folder.js'
import { safe, oneLine, pipedText } from '../lib/cli/text.js'

const HELP = `Usage: peer-llm [command] [options]

Commands:
  (none)                      In a terminal: chat with your mesh, with /commands for
                              models, meshes and options. Otherwise: serve
  serve                       Join your meshes, lend this device and serve the local API
  create [name]               Create a private mesh and print its code
  join <code> [name]          Join a private mesh with a code from another device
  meshes                      List the meshes this device is in, and the ones it left
  invite [id]                 Print a mesh's code again (no id needed with one mesh)
  rename <id> <name>          What this device calls a mesh
  leave <id>                  Leave a mesh (it keeps the code, for rejoin)
  rejoin <id>                 Join a mesh this device left, without a code
  forget <id>                 Drop a left mesh and its code from this device
  models search <query>       Search Hugging Face for GGUF models
  models files <repo>         List a repository's quantizations and sizes
  models pull <repo> <quant>  Download a model (checked against its SHA-256)
  models import <file>        Use a GGUF file already on this device
  models list                 List this device's models
  models rm <id>              Remove a model (an imported file stays where it is)
  chat <prompt>               Ask the mesh, print the answer and where it ran
                              (no prompt: the text piped in, or in a terminal
                              the chat)
  recall [words]              Print what your other devices remember about this,
                              from those that share their memory with this one
                              (turn it on first: /mesh-memory on in the chat)
  help                        Show this help

Options:
  --dir <path>                Data folder (default ~/.peer-llm)
  --name <name>               How this device shows to your meshes, kept for next time
                              (default: the name it was given last, else the host name)
  --port <n>                  Local API port (default ${DEFAULT_PORT}, 0 for any free port)
  --no-api                    Do not serve the local API
  --lan-port <n>              LAN discovery UDP port (default 49801)
  --no-lan                    Find peers over the internet only
  --no-relay                  Do not relay for your devices that cannot reach each
                              other directly
  --bootstrap <host:port,..>  DHT bootstrap nodes, for a network of your own
  --memory <GB>               Most memory to lend (default: what the device can spare)
  --no-lend                   Use the mesh without running requests for others
  --no-stage                  Do not lend memory for split models
  --public                    Also join the public mesh
  --serve-public              Run requests for public peers (implies --public)
  --use-public                Send requests to public peers when yours cannot (implies --public)
  --mode <m>                  auto, delegate or pipeline (default auto)
  --model <name>              Model for chat: its alias, name or id, or auto for the
                              smallest one up to the prompt (default: this device's first)
  --ctx <n>                   Context length (default 8192)
  --max-tokens <n>            Longest answer for chat
  --think                     Let models that reason think before they answer
                              (off by default)
  --no-think                  Answer straight away, even when the chat has /think on
  --no-guesses                Do not guess words ahead (speculative decoding), even
                              when the chat has /guesses on
  --llama <dir>               A llama.cpp build to use (default: the pinned one, fetched once)
  --verbose                   With serve: print llama.cpp's and the model store's lines
                              too, not only the mesh's
  -v, --version               Print the version
  -h, --help                  Show this help

Environment:
  HF_TOKEN                    Hugging Face token, for gated models
  HF_ENDPOINT                 A Hugging Face mirror
  PEER_LLM_PASS_ENV           Variables llama.cpp gets though they read like a secret's
                              (names with commas between them)
  NO_COLOR                    Print without colors
  FORCE_COLOR                 Print colors into a pipe or a file too (0 turns them off)
`

// Colors for stdout and for stderr, each on only when it goes to a terminal
// (see useColor). Set before anything can fail.
const ink = { out: palette(useColor(process.stdout)), err: palette(useColor(process.stderr)) }

let opts
let positionals
try {
  ({ values: opts, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      name: { type: 'string' },
      port: { type: 'string' },
      'no-api': { type: 'boolean' },
      'lan-port': { type: 'string' },
      'no-lan': { type: 'boolean' },
      'no-relay': { type: 'boolean' },
      bootstrap: { type: 'string' },
      memory: { type: 'string' },
      'no-lend': { type: 'boolean' },
      'no-stage': { type: 'boolean' },
      public: { type: 'boolean' },
      'serve-public': { type: 'boolean' },
      'use-public': { type: 'boolean' },
      mode: { type: 'string' },
      model: { type: 'string' },
      ctx: { type: 'string' },
      'max-tokens': { type: 'string' },
      think: { type: 'boolean' },
      'no-think': { type: 'boolean' },
      'no-guesses': { type: 'boolean' },
      llama: { type: 'string' },
      verbose: { type: 'boolean' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' }
    }
  }))
} catch (err) {
  // Node's own words for an unknown option go on about positionals.
  const message = err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? err.message.replace(/\. To specify a positional argument[\s\S]*$/, '') : err.message
  fail(`${message}\nRun \`peer-llm --help\` to see the options.`)
}

// The data folder: --dir, or ~/.peer-llm, found in main() so help and the
// version touch nothing. folder is what to say about it, once.
let dir = opts.dir ? path.resolve(opts.dir) : null
let folder = null
const GiB = 1024 ** 3

// The error in red, and any advice on the lines after it in the plain color.
// Messages may carry what other devices or the Hub said: no escape sequence
// of theirs reaches the terminal, here or anywhere below.
function fail (message, code = 1) {
  const c = ink.err
  const [first, ...rest] = safe(message).split('\n')
  process.stderr.write([c.red(c.hint(first)), ...rest.map((line) => c.hint(line))].join('\n') + '\n')
  process.exit(code)
}

// Something to know that is not an error, such as an empty list.
function note (message) {
  process.stderr.write(ink.err.yellow(ink.err.hint(safe(message))) + '\n')
}

function number (value, fallback, name, { min = 0, integer = false } = {}) {
  if (value === undefined) return fallback
  const n = Number(value)
  if (value === '' || !Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    fail(`--${name} needs ${integer ? 'a whole number' : 'a number'}${min > 0 ? ` of at least ${min}` : ''}`)
  }
  return n
}

// A percentage on one line of stderr, written again as it grows. Without a
// total, the bytes so far.
function progress (label) {
  // Into a log or a pipe, a line at each quarter instead of one line drawn
  // again and again with carriage returns.
  const terminal = !!process.stderr.isTTY
  let shown = null
  let quarter = -1
  return {
    update: ({ received, total }) => {
      if (!terminal) {
        const now = total > 0 ? Math.min(4, Math.floor((received / total) * 4)) : -1
        if (now <= quarter) return
        quarter = now
        process.stderr.write(`${label}${now * 25}% of ${size(total)}\n`)
        return
      }
      const text = total > 0 ? `${Math.min(100, Math.floor((received / total) * 100))}% of ${size(total)}` : size(received)
      if (text === shown) return
      shown = text
      process.stderr.write(`\r${label}${text}`)
    },
    done: () => { if (terminal && shown !== null) process.stderr.write('\n') }
  }
}

function hostName () {
  return os.hostname().replace(/\.(local|lan|home|localdomain)$/i, '').replace(/[-_]+/g, ' ').trim().slice(0, 64) || 'peer-llm node'
}

// The name this device goes by in its meshes: --name, kept in state/ for the
// next runs, so a `recall` or `chat` run without it does not show the device
// under its host name on the others; else the one kept; else the host name.
function plainName (value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, 64) : '' // eslint-disable-line no-control-regex
}

function deviceName () {
  const file = path.join(dir, 'state', 'name.json')
  let kept = ''
  try {
    kept = plainName(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {}
  const given = plainName(opts.name)
  if (!given) return kept || hostName()
  if (given !== kept) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, JSON.stringify(given) + '\n', { mode: 0o600 })
    } catch {}
  }
  return given
}

function bootstrap () {
  if (opts.bootstrap === undefined) return undefined
  return opts.bootstrap.split(',').map((s) => s.trim()).filter(Boolean).map((node) => {
    const at = node.lastIndexOf(':')
    const host = node.slice(0, at).replace(/^\[|\]$/g, '')
    const port = Number(node.slice(at + 1))
    if (at <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) fail(`--bootstrap takes host:port, not ${node}`)
    return { host, port }
  })
}

function mode () {
  const m = opts.mode || 'auto'
  if (!['auto', 'delegate', 'pipeline'].includes(m)) fail('--mode is auto, delegate or pipeline')
  return m
}

function contextLength () {
  return number(opts.ctx, 8192, 'ctx', { min: 512, integer: true })
}

function hf () {
  return { endpoint: process.env.HF_ENDPOINT || undefined, token: process.env.HF_TOKEN || null }
}

// cfg: the interactive mode's options (its saved settings with the command
// line's on top) instead of the command line alone. memory: what the chat
// keeps of its conversations (lib/cli/memory.js).
function meshOptions (cfg = null, memory = null) {
  const usePublic = cfg ? cfg.usePublic : !!opts['use-public']
  const servePublic = cfg ? cfg.servePublic : !!opts['serve-public']
  return {
    name: deviceName(),
    app: 'peer-llm-cli',
    bootstrap: bootstrap(),
    lan: opts['no-lan'] ? false : { port: number(opts['lan-port'], 49801, 'lan-port', { min: 1, integer: true }) },
    relay: !opts['no-relay'],
    share: cfg
      ? { enabled: cfg.lend, stage: cfg.stage, memoryLimit: cfg.memory * GiB }
      : { enabled: !opts['no-lend'], stage: !opts['no-stage'], memoryLimit: number(opts.memory, 0, 'memory') * GiB },
    public: { enabled: !!((cfg ? cfg.public : opts.public) || usePublic || servePublic), use: usePublic, serve: servePublic },
    scheduler: { mode: cfg ? cfg.mode : mode(), contextLength: cfg ? cfg.ctx : contextLength() },
    // In the mesh memory pool only in the chat, as cli.json says. It answers
    // the pool with what the chat keeps.
    meshMemory: { share: cfg?.meshMemory === true, ...(memory ? { search: memory.search } : {}) }
  }
}

// The llama.cpp build to run: --llama, or the pinned one in the data folder,
// fetched the first time with its progress shown.
async function llamaDir () {
  if (opts.llama) return path.resolve(opts.llama)
  const target = path.join(dir, 'cache', 'llama')
  const found = await findLlama(target)
  if (found) return found.dir
  const bar = progress(`getting llama.cpp b${LLAMA_BUILD}: `)
  let got
  try {
    got = await ensureLlama({ dir: target, onprogress: bar.update })
  } catch (err) {
    bar.done()
    fail(`Could not get llama.cpp: ${err.message}\nTo use a build you have, pass its folder with \`--llama\`.`)
  }
  bar.done()
  return got.dir
}

// soft: a port in use leaves the node without the local API, and says so in
// node.apiNote, instead of stopping.
// onstart: called once the options are checked, before the slow part (a
// first start fetches llama.cpp, and asking the GPU takes a while).
// log: log(line), see createNodeMesh.
async function fullNode ({ api = true, cfg = null, memory = null, soft = false, onstart = null, log = null } = {}) {
  const port = number(opts.port, DEFAULT_PORT, 'port', { integer: true })
  if (port > 65535) fail('--port needs a port number')
  const options = meshOptions(cfg, memory)
  onstart?.()
  const binDir = await llamaDir()
  const start = (http) => createNodeMesh({
    dir,
    // Guessing ahead: on unless --no-guesses or /guesses off says so.
    llama: { binDir, contextLength: cfg ? cfg.ctx : contextLength(), speculative: !opts['no-guesses'] && cfg?.guesses !== false },
    http,
    hf: hf(),
    ...options,
    ...(log ? { log } : {})
  })
  const http = api && !opts['no-api'] ? { port } : false
  try {
    return await start(http)
  } catch (err) {
    // Taken, or one this user may not open: Windows keeps ranges of ports
    // for itself (Hyper-V, WSL), and Linux ports below 1024 for root.
    if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err
    const taken = err.code === 'EADDRINUSE'
    if (!soft) fail(taken ? `Port ${port} is in use, maybe by another peer-llm. Pick another with \`--port\` (0 takes any free one).` : `Port ${port} cannot be used here: Windows keeps some ports for itself, and below 1024 needs root on Linux. Pick another with \`--port\` (0 takes any free one).`)
    const node = await start(false)
    node.apiNote = taken ? `No local API: port ${port} is in use, maybe by another peer-llm or PeerSky. \`--port <n>\` picks another.` : `No local API: port ${port} cannot be used here. \`--port <n>\` picks another.`
    return node
  }
}

// Whether this is a person at a terminal: input and output both are one.
function atTerminal () {
  return !!(process.stdin.isTTY && process.stdout.isTTY)
}

// The chat in the terminal (lib/cli). Its options are the saved ones, with
// those on the command line on top for this run.
async function interactive () {
  const { Settings, cleanSettings } = await import('../lib/cli/settings.js')
  const settings = new Settings(dir)
  const saved = await settings.load()
  const flags = {}
  if (opts.model !== undefined) flags.model = model()
  if (opts.mode !== undefined) flags.mode = mode()
  if (opts.ctx !== undefined) flags.ctx = contextLength()
  if (opts.memory !== undefined) flags.memory = number(opts.memory, 0, 'memory')
  if (opts['no-lend']) flags.lend = false
  if (opts['no-stage']) flags.stage = false
  if (opts.think !== undefined) flags.think = thinking()
  else if (opts['no-think']) flags.think = false
  if (opts['no-guesses']) flags.guesses = false
  if (opts.public) flags.public = true
  if (opts['use-public']) flags.usePublic = true
  if (opts['serve-public']) flags.servePublic = true
  const cfg = cleanSettings({ ...saved, ...flags })
  process.stdout.write(ink.out.blue('starting peer-llm…') + '\n')
  const { ChatMemory } = await import('../lib/cli/memory.js')
  const memory = new ChatMemory(dir)
  memory.enabled = cfg.meshMemory === true
  const node = await fullNode({ cfg, memory, soft: true })
  const { App } = await import('../lib/cli/app.js')
  const app = new App({
    node,
    settings,
    cfg,
    fromFlags: new Set(Object.keys(flags)),
    input: process.stdin,
    output: process.stdout,
    version: version(),
    dir,
    api: node.server ? `${node.server.url}/v1` : null,
    apiNote: node.apiNote || null,
    notes: folder ? [folder] : [],
    maxTokens: number(opts['max-tokens'], null, 'max-tokens', { min: 1, integer: true }),
    memory
  })
  // The terminal is put back however the process ends.
  const restore = () => app.exit()
  process.on('exit', restore)
  let stopping = false
  const stop = () => {
    if (stopping) process.exit(130)
    stopping = true
    app.exit()
  }
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop)
  process.on('SIGINT', stop)
  // Ctrl+Break in a Windows console.
  process.on('SIGBREAK', stop)
  try {
    await app.run()
  } catch (err) {
    app.exit()
    throw err
  }
  process.stdout.write(ink.out.dim('stopping') + '\n')
  try {
    await node.close()
  } finally {
    process.exit(0)
  }
}

// Meshes are kept in the state folder; managing them needs no network.
async function offlineMesh () {
  const mesh = new Mesh({ ...meshOptions(), storage: new FileStorage(path.join(dir, 'state')), network: false, lan: false, public: { enabled: false } })
  await mesh.ready()
  return mesh
}

// A mesh by name or id prefix. A prefix that fits two meshes is refused, so
// `leave` never picks one by guess. list: the meshes to look in, joined
// ones unless said.
function findMesh (mesh, ref, list = mesh.meshes(), { none = 'Not in a mesh yet: run `peer-llm create` or `peer-llm join <code>`', what = 'mesh' } = {}) {
  if (list.length === 0) fail(none)
  if (!ref) fail('Which mesh? Give its id (`peer-llm meshes` lists them).')
  const byName = list.filter((m) => m.name && m.name === ref)
  const matches = byName.length ? byName : list.filter((m) => m.id.startsWith(ref.toLowerCase()))
  if (matches.length === 0) fail(`No ${what} with the id or name ${ref}`)
  if (matches.length > 1) fail(`${ref} fits more than one mesh: give more of the id`)
  return matches[0]
}

// "Home (0ccd38983677)", or the id alone for a mesh with no name.
function meshLabel (m) {
  const name = oneLine(m.name, 60)
  return name ? `${name} (${m.id.slice(0, 12)})` : m.id.slice(0, 12)
}

async function serve () {
  // Said at once: a cold start can take a while before the banner.
  const node = await fullNode({
    onstart: () => console.log(ink.out.blue('starting peer-llm…')),
    // The mesh's lines: how each of your devices is reached, directly or
    // relayed via which one, and what this one relays. llama.cpp's and the
    // model store's stay out of the way unless --verbose.
    log: (line) => { if (opts.verbose || line.startsWith('mesh: ')) console.log(ink.out.dim(oneLine(line, 300))) }
  })
  const { mesh, engine } = node
  let stopping = false
  const stop = async () => {
    // A second Ctrl-C does not wait for a slow close.
    if (stopping) process.exit(130)
    stopping = true
    console.log(ink.out.dim('stopping'))
    try {
      await node.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  // Its terminal closed (on Windows, its console window: then Windows ends
  // the process 10 seconds later whatever it does), and Ctrl+Break there.
  process.on('SIGHUP', stop)
  process.on('SIGBREAK', stop)
  // The mesh's timers do not keep the process up; this does, until a signal.
  setInterval(() => {}, 1 << 30)

  // The banner in blue, with the details that matter less dim. What this
  // device lends is green, red when it lends nothing.
  const c = ink.out
  const caps = mesh.local || {}
  const devices = (caps.devices || []).filter((d) => d.kind !== 'cpu').map((d) => d.name).filter(Boolean)
  const spare = mesh.budget()
  const lending = opts['no-lend'] ? c.red('not lending') : `${c.green(spare > 0 ? `lending ${gb(spare)}` : 'lending')}${opts['no-stage'] ? ' for whole models only' : ''}`
  console.log(c.blue(`${c.bold('peer-llm node')} ${c.dim(mesh.id.slice(0, 12))} "${oneLine(mesh.name)}"`))
  console.log(c.blue(c.dim(`  llama.cpp b${engine.info()?.build}, ${devices.join(', ') || 'CPU only'}`)))
  console.log(c.blue(`  ${lending}, ${engine.models().length} model(s) here`))
  if (node.server) console.log(c.blue(`  local API: ${node.server.url}/v1 ${c.dim('(OpenAI)')} and ${node.server.url} ${c.dim('(Ollama)')}`))
  const meshes = mesh.meshes()
  if (meshes.length === 0) console.log(c.yellow(c.hint('  not in a mesh yet: run `peer-llm create` or `peer-llm join <code>`')))
  else console.log(c.blue(`  in ${meshes.length === 1 ? 'mesh' : 'meshes'} ${meshes.map((m) => oneLine(m.name) || m.id.slice(0, 12)).join(', ')}`))

  // The peers, printed again only when the list reads differently. Round
  // trips and free memory move with every advert, so they are held steady
  // until they really change (STEADY). Nothing is printed while there is no
  // peer at the start.
  let shown = new Map()
  let budget = null
  let last = peerList([], {}, c)
  mesh.on('update', () => {
    const now = steadyPeers(mesh.peers(), shown)
    shown = now.shown
    budget = steady(budget, mesh.budget(), STEADY.memory)
    const text = peerList(now.peers, { budget }, c)
    if (text === last) return
    last = text
    console.log(text)
  })
  mesh.on('pipeline', ({ model, stages }) => console.log(`split ${oneLine(model.alias || model.name) || model.id.slice(0, 8)} across ${stages.length} devices`))
  // The same warning at most once a minute.
  const fresh = oncePer(60_000)
  mesh.on('warning', (err) => {
    const message = oneLine(err?.message || String(err), 500)
    if (fresh(message)) process.stderr.write(ink.err.yellow(`warning: ${message}`) + '\n')
  })
}

async function models (sub = 'list', args) {
  const c = ink.out
  const client = new HFClient(hf())
  if (sub === 'search') {
    if (!args.join(' ').trim()) fail('models search needs something to look for, for example: `peer-llm models search qwen3.5`')
    const results = await client.search(args.join(' '), { limit: 20 })
    for (const r of results) console.log(`${oneLine(r.repo)}  ${c.dim(`(${r.downloads} downloads${r.gated ? ', gated' : ''})`)}`)
    if (results.length === 0) note('No GGUF models found')
    return
  }
  if (sub === 'files') {
    if (!args[0]) fail('models files needs a repository, for example: ggml-org/Qwen3.5-0.8B-GGUF')
    const files = await client.files(args[0])
    for (const q of files.quants) console.log(`${oneLine(q.quant || q.name).padEnd(12)} ${size(q.bytes).padStart(8)}${q.shards > 1 ? `  ${q.shards} files` : ''}${q.complete ? '' : c.yellow('  (incomplete)')}`)
    if (files.quants.length === 0) return note('No GGUF models in that repository')
    // The file that reads pictures comes along with whichever is pulled.
    const projector = pickProjector(files.extras?.mmproj)
    if (projector) console.log(c.dim(`Reads pictures: a ${size(projector.bytes)} file comes along.`))
    return
  }
  if (!['list', 'pull', 'import', 'rm'].includes(sub)) fail(`Unknown models command: ${sub}\nThey are search, files, pull, import, list and rm.`)
  const store = new ModelStore({ dir: path.join(dir, 'models'), hf: client })
  try {
    await store.ready()
    if (sub === 'list') {
      const list = store.list()
      for (const m of list) console.log(`${c.dim(m.id.slice(0, 12))}  ${oneLine(m.alias || m.name).padEnd(28)} ${size(m.bytes).padStart(8)}  ${oneLine(m.repo) || 'local file'}`)
      if (list.length === 0) note('No models yet. Download one with: `peer-llm models pull ggml-org/Qwen3.5-0.8B-GGUF Q4_0`')
      return
    }
    if (sub === 'pull') {
      if (!args[0] || !args[1]) fail('models pull needs a repository and a quantization, for example: ggml-org/Qwen3.5-0.8B-GGUF Q4_0')
      const bar = progress('')
      const entry = await store.add({ repo: args[0], quant: args[1] }, { onprogress: bar.update }).finally(bar.done)
      console.log(c.green(`ready: ${oneLine(entry.alias)} (${entry.id.slice(0, 12)})`))
      return
    }
    if (sub === 'import') {
      if (!args[0]) fail('models import needs a GGUF file')
      // Hashing a large file takes a while.
      const bar = progress('checking the file: ')
      const entry = await store.importFile(args[0], { onprogress: bar.update }).finally(bar.done)
      console.log(c.green(`ready: ${oneLine(entry.alias)} (${entry.id.slice(0, 12)})`))
      return
    }
    // rm, by id prefix or alias.
    const ref = args[0]
    if (!ref) fail('models rm needs a model id (`peer-llm models list` shows them)')
    const matches = store.list().filter((m) => m.alias === ref || m.id.startsWith(ref.toLowerCase()))
    if (matches.length === 0) fail(`No model with the id or name ${ref}`)
    if (matches.length > 1) fail(`${ref} fits more than one model: give more of the id`)
    const [entry] = matches
    await store.remove(entry.id)
    console.log(c.green(`removed ${oneLine(entry.alias || entry.name)}`) + (entry.external ? c.dim(' (the file stays where it is)') : ''))
  } finally {
    await store.close()
  }
}

// Until peers show up, a plan would only see this device. With a model of its
// own it waits for the first peer with an advert, at most 5 s. Without one
// it waits until some device can run the request, at most 20 s: a first
// connection over the DHT can take that long. Then a moment more for the
// others.
function settle (mesh, request, { quiet = 600, signal } = {}) {
  const local = mesh.models().some((m) => m.local)
  return new Promise((resolve) => {
    let timer = null
    const done = () => {
      clearTimeout(timer)
      clearTimeout(cap)
      mesh.off('update', onupdate)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const onupdate = () => {
      const ready = local ? mesh.peers().some((p) => p.memory) : mesh.plan(request).ok
      if (!ready) return
      clearTimeout(timer)
      timer = setTimeout(done, quiet)
    }
    const cap = setTimeout(done, local ? 5000 : 20_000)
    mesh.on('update', onupdate)
    signal?.addEventListener('abort', done)
    onupdate()
  })
}

// The model chat asks for: a name, an id, 'auto', or none for the default.
function model () {
  if (opts.model === undefined) return undefined
  const name = opts.model.trim()
  if (!name) fail('--model needs a model alias, name or id, or auto')
  return name
}

// --think, or --no-think: whether models that reason think first. The two
// together say nothing clear.
function thinking () {
  if (opts.think && opts['no-think']) fail('--think and --no-think do not go together')
  return !!opts.think
}

async function chat (prompt) {
  // No question on the command line, and something piped in: that is the
  // question (`echo "Why is the sky blue?" | peer-llm chat`, `peer-llm chat
  // < question.txt`). Only then is stdin read, so a command with its
  // question never waits on a pipe nobody closes.
  if (!prompt && !process.stdin.isTTY) prompt = await pipedText(process.stdin)
  if (!prompt) fail('chat needs a prompt, for example: `peer-llm chat "Why is the sky blue?"`, or one piped in: `echo "Why is the sky blue?" | peer-llm chat`')
  const maxTokens = number(opts['max-tokens'], undefined, 'max-tokens', { min: 1, integer: true })
  const request = { model: model(), mode: mode(), body: { messages: [{ role: 'user', content: prompt }] } }
  if (maxTokens) request.body.max_tokens = maxTokens
  // Off unless --think, as in the chat and PeerSky's apps: a small model
  // that thinks can spend the whole answer on it.
  if (!thinking()) request.body.chat_template_kwargs = { enable_thinking: false }
  const node = await fullNode({ api: false })
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  try {
    if (node.mesh.meshes().length || opts['use-public']) await settle(node.mesh, request, { signal: controller.signal })
    const run = node.mesh.chat(request, { signal: controller.signal })
    let final = null
    let thinking = false
    for (;;) {
      const { value, done } = await run.next()
      if (done) { final = value; break }
      // The answer goes to stdout, any reasoning to stderr, dim.
      // As another device sent them, less any escape sequence.
      if (value.delta?.reasoning_content) { thinking = true; process.stderr.write(ink.err.dim(safe(value.delta.reasoning_content))) }
      if (value.delta?.content) {
        if (thinking) { thinking = false; process.stderr.write('\n') }
        process.stdout.write(safe(value.delta.content))
      }
    }
    // An answer that ran out while still reasoning ends its line too.
    if (thinking) process.stderr.write('\n')
    process.stdout.write('\n')
    const route = final?.route
    if (route) {
      const devices = route.served?.stages || route.stages?.length || 1
      const where = route.public ? `${route.executorName} on the public mesh` : route.executorName
      // A split names the layers each device ran, and its part of the model.
      const split = splitDevices(route)
      const notes = devices > 1 ? [`${devices} devices${split ? ': ' + split : ''}`] : []
      // Model auto says which model it picked, and why.
      const choice = route.choice
      if (choice?.model) notes.push(`${choice.model.alias || choice.model.name} picked for a level ${choice.level} request: ${choice.reasons.join(', ')}`)
      // An answer another device carried on says where it began.
      for (const moved of route.recovered || []) notes.push(`continued from ${moved.fromName} after ${moved.afterTokens} tokens`)
      process.stderr.write(ink.err.dim(oneLine(`(${route.served?.mode || route.mode} on ${where}${notes.map((n) => ', ' + n).join('')})`, 1000)) + '\n')
    }
  } catch (err) {
    if (!controller.signal.aborted) throw err
    process.exitCode = 130
  } finally {
    await node.close()
  }
}

// What the person's other devices remember. This device runs no model for
// it and lends nothing: while cli.json has mesh memory on, it joins its
// meshes and the pool, waits for the devices that say they are in the pool
// with it (up to 20 s for the first, then a moment for the others), asks
// them, and prints what they send. Nothing is kept. Off, it asks no one.
async function recall (query) {
  const { Settings } = await import('../lib/cli/settings.js')
  const saved = await new Settings(dir).load()
  if (!saved.meshMemory) fail(MESH_MEMORY_OFF_RUN)
  const mesh = new Mesh({ ...meshOptions(), storage: new FileStorage(path.join(dir, 'state')), share: { enabled: false, stage: false }, public: { enabled: false }, meshMemory: { share: true } })
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  try {
    await mesh.ready()
    if (!mesh.meshes().length) fail('Not in a mesh yet: run `peer-llm join <code>` with a code from another device')
    await new Promise((resolve) => {
      let timer = null
      const done = () => {
        clearTimeout(timer)
        clearTimeout(cap)
        mesh.off('update', onupdate)
        controller.signal.removeEventListener('abort', done)
        resolve()
      }
      const onupdate = () => {
        if (!mesh.peers().some((p) => p.meshMemory)) return
        clearTimeout(timer)
        timer = setTimeout(done, 600)
      }
      const cap = setTimeout(done, 20_000)
      mesh.on('update', onupdate)
      controller.signal.addEventListener('abort', done)
      onupdate()
    })
    if (controller.signal.aborted) {
      process.exitCode = 130
      return
    }
    const result = await mesh.askMemory(query, { limit: 8, signal: controller.signal })
    const c = ink.out
    for (const item of result.items) console.log(`${c.dim(memoryLabel(item))}\n  ${memoryLine(item)}`)
    for (const d of result.devices) if (!d.ok) note(`${d.name || 'A device'} did not answer: ${d.message || d.code}`)
    if (!result.devices.length) note('None of your devices shares its memory with this one. In PeerSky, turn on "Share memory with my meshes" on the device that has it.')
    else if (!result.items.length) note(query ? 'Your devices remember nothing about that.' : 'Your devices remember nothing yet.')
  } catch (err) {
    if (!controller.signal.aborted) throw err
    process.exitCode = 130
  } finally {
    await mesh.close()
  }
}

// A one-shot command that joined the network ends once its node is closed
// and what it printed is out. The close lets go of all it started; this is
// for a library that does not, so the command never waits on one for good
// (dht-rpc left its network watcher running when the LAN port was in use).
async function end () {
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream.destroyed) await new Promise((resolve) => stream.write('', () => resolve()))
  }
  process.exit()
}

function version () {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')).version
}

async function main () {
  if (opts.help) return console.log(HELP)
  if (opts.version) return console.log(version())
  const [command, ...args] = positionals
  if (command === 'help') return console.log(HELP)
  if (!dir) {
    const found = dataFolder()
    dir = found.dir
    folder = folderNote(found)
  }
  // The chat says it on its screen, the rest on stderr.
  const chatting = (command === undefined || (command === 'chat' && !args.length)) && atTerminal()
  if (folder && !chatting) {
    process.stderr.write(folder.kind === 'warn' ? ink.err.yellow(ink.err.hint(folder.text)) + '\n' : ink.err.dim(folder.text) + '\n')
  }
  // No command: the chat for a person at a terminal, serve for anything
  // else (a service, a script, a pipe).
  if (command === undefined) return atTerminal() ? interactive() : serve()
  const c = ink.out
  // The mesh invite, leave, rejoin and forget name: several words need no
  // quotes, as for create and join.
  const ref = args.join(' ').trim()
  switch (command) {
    case 'serve': return serve()
    case 'create': {
      const mesh = await offlineMesh()
      const created = await mesh.create(args.join(' '))
      await mesh.close()
      console.log(`${c.green(`mesh ${created.id.slice(0, 12)} created.`)} Add a device with this code:\n\n${c.bold(created.code)}\n\nWhoever has the code can join, so share it only with your own devices.`)
      return
    }
    case 'join': {
      if (!args[0]) fail('join needs a code from `peer-llm create` or `peer-llm invite` on another device')
      const mesh = await offlineMesh()
      const joined = await mesh.join(args[0], args.slice(1).join(' '))
      await mesh.close()
      console.log(c.hint(`${c.green(`joined mesh ${joined.id.slice(0, 12)}.`)} Run \`peer-llm serve\` to connect (restart it if it runs already).`))
      return
    }
    case 'meshes': {
      const mesh = await offlineMesh()
      const list = mesh.meshes()
      const left = mesh.leftMeshes()
      const day = (at) => new Date(at).toLocaleDateString('en-CA')
      for (const m of list) console.log(`${c.dim(m.id.slice(0, 12))}  ${oneLine(m.name) || '(no name)'}  joined ${day(m.joinedAt)}`)
      // The ones it left keep their code here, to join again without it.
      for (const m of left) console.log(`${c.dim(m.id.slice(0, 12))}  ${oneLine(m.name) || '(no name)'}  ${c.dim(`left ${day(m.leftAt)}`)}`)
      if (list.length === 0) note(left.length ? 'Not in a mesh now.' : 'Not in a mesh yet: run `peer-llm create` or `peer-llm join <code>`')
      if (left.length) note('A mesh this device left joins again with `peer-llm rejoin <id>`, without a code. `peer-llm forget <id>` drops its code from this device.')
      await mesh.close()
      return
    }
    case 'rename': {
      const mesh = await offlineMesh()
      const all = [...mesh.meshes(), ...mesh.leftMeshes()]
      const match = findMesh(mesh, args[0], all)
      const name = args.slice(1).join(' ')
      if (!name.trim()) fail('rename needs the new name, for example: `peer-llm rename Home Studio`')
      const renamed = await mesh.rename(match.id, name)
      await mesh.close()
      console.log(c.green(renamed.name ? `mesh ${match.id.slice(0, 12)} is ${oneLine(renamed.name)} on this device` : `mesh ${match.id.slice(0, 12)} has no name now`))
      return
    }
    case 'rejoin': {
      const mesh = await offlineMesh()
      const left = mesh.leftMeshes()
      const joined = ref && mesh.meshes().find((m) => m.name === ref || m.id.startsWith(ref.toLowerCase()))
      if (joined) fail(`This device is in ${meshLabel(joined)} already`)
      // With one left mesh the id may be left out.
      const none = 'No mesh to join again: this device has not left one, or forgot it. Join with a code: `peer-llm join <code>`'
      const match = !ref && left.length === 1 ? left[0] : findMesh(mesh, ref, left, { none, what: 'left mesh' })
      await mesh.rejoin(match.id)
      await mesh.close()
      console.log(c.hint(`${c.green(`joined mesh ${meshLabel(match)} again.`)} Run \`peer-llm serve\` to connect (restart it if it runs already).`))
      return
    }
    case 'forget': {
      const mesh = await offlineMesh()
      const left = mesh.leftMeshes()
      const joined = ref && mesh.meshes().find((m) => m.name === ref || m.id.startsWith(ref.toLowerCase()))
      if (joined) fail(`This device is in ${meshLabel(joined)}: leave it first with \`peer-llm leave ${joined.id.slice(0, 12)}\``)
      const match = findMesh(mesh, ref, left, { none: 'No left mesh to forget', what: 'left mesh' })
      await mesh.forget(match.id)
      await mesh.close()
      console.log(c.green(`forgot mesh ${meshLabel(match)}.`) + ' Joining it again takes its code.')
      return
    }
    case 'invite': {
      const mesh = await offlineMesh()
      // With one mesh the id may be left out.
      const list = mesh.meshes()
      const match = !ref && list.length === 1 ? list[0] : findMesh(mesh, ref)
      console.log(mesh.invite(match.id))
      await mesh.close()
      return
    }
    case 'leave': {
      const mesh = await offlineMesh()
      const match = findMesh(mesh, ref)
      await mesh.leave(match.id)
      await mesh.close()
      console.log(c.green(`left mesh ${match.id.slice(0, 12)}${match.name ? ` (${oneLine(match.name)})` : ''}`))
      // The secret stays here unless it is forgotten.
      note(`\`peer-llm rejoin ${match.id.slice(0, 12)}\` joins it again without a code. \`peer-llm forget ${match.id.slice(0, 12)}\` drops its code from this device.`)
      return
    }
    case 'models': return models(args[0], args.slice(1))
    case 'chat': return !args.length && atTerminal() ? interactive() : chat(args.join(' ')).then(end)
    case 'recall': return recall(args.join(' ')).then(end)
    default: fail(`Unknown command: ${command}\nRun \`peer-llm --help\` to see the commands.`)
  }
}

main().catch((err) => fail(err.message || String(err)))

// "Studio 40 layers 19.8 GB, Laptop 40 layers 19.6 GB" for a split, here or
// on the device that ran it; '' for one device.
function splitDevices (route) {
  const list = route.served?.mode === 'pipeline' && Array.isArray(route.served.devices) ? route.served.devices : route.devices
  if (!Array.isArray(list) || list.length < 2 || !list.some((d) => Number.isInteger(d.layers))) return ''
  return list.slice(0, 16).map((d) => {
    const parts = [d.name || 'a device']
    if (Number.isInteger(d.layers)) parts.push(`${d.layers} ${d.layers === 1 ? 'layer' : 'layers'}`)
    if (d.modelBytes > 0) parts.push(size(d.modelBytes))
    return parts.join(' ')
  }).join(', ')
}
