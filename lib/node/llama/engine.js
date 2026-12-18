// The llama.cpp engine: llama-server answers chats and completions, alone or
// as the head of a pipeline, and ggml-rpc-server lends this device's memory
// to another device's pipeline.
//
// Every process listens on 127.0.0.1 only. Each llama-server start gets a
// new random API key in a 0600 file, so other programs on this machine cannot
// use it, and nothing here turns on prompt logging (no -v, no
// --log-prompts-dir). A pidfile in the cache folder lets the next start stop
// any child a crash of this process left running.

import { EventEmitter } from 'node:events'
import { spawn, execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { findLlama, ensureLlama, systemTool, LLAMA_BUILD, LLAMA_RPC } from './binaries.js'
import { listDevices, unusableDevices, crashedBackend, describeSystem, pickGpu, diskFree, memoryPressure, cleanEnv } from '../system.js'
import { placeExperts, hasExperts, minExpertCache, projectorNeed, memoryNeed, reserveFor, PICTURE_TOKENS, DEFAULTS as PLAN } from '../../layers.js'
import { guessSetting, chooseGuess, sameVocab, draftNeed, mtpNeed, MTP_ARCHS, NGRAM_BYTES, GUESS_TOKENS, DSPARK_TOKENS } from '../../guesses.js'
import { HINTS, readyHints, makeHints, takesHints } from './hints.js'
import { MeshError } from '../../router.js'
import { fillRpcCache, cleanSource } from './fill.js'
import { hidePaths } from '../../protocol.js'
import { ThinkingStream, opensThinking, deltaPieces } from '../../think.js'

const HOST = '127.0.0.1'
const MiB = 1024 * 1024
const GiB = 1024 * MiB
const LOG_LINES = 400
const MAX_LINE = 4096
// The longest SSE line taken from llama-server before it counts as broken.
const MAX_EVENT = 16 * MiB
const KILL_GRACE = 2000
const PROBE_TIMEOUT = 5000
// How long llama-server may take to write the prompt of a one-line chat.
const TEMPLATE_TIMEOUT = 5000
// While an answer's first text is held, to see whether it is thinking, a
// delta with no words goes out this often: whoever waits on the run (the
// stall watch here, the device that asked) sees it is still running.
const HOLD_PING = 5000
const STAGE_START_TIMEOUT = 60_000
const MIN_START_TIMEOUT = 120_000
// How long a broken stream waits for the process to exit before deciding it
// did not crash. A failed RPC stage takes llama-server down in about 60 ms.
const CRASH_WAIT = 1500
const [RPC_MAJOR, RPC_MINOR] = LLAMA_RPC.split('.').map(Number)
// What --load-mode takes, of what the engine may ask for.
const LOAD_MODES = Object.freeze(['auto', 'none', 'mmap', 'mmap+mlock'])
// A GPU cache of experts no GPU has (1 TiB), and the most blocks a GGUF has.
const MAX_CACHE_MIB = 1024 * 1024
const MAX_BLOCKS = 4096
// Parameter counts past this are no real model's.
const MAX_PARAMS = 2 ** 50
// A disk read speed is learned from runs at least this long, in tokens.
const LEARN_TOKENS = 16
// llama.cpp's words for a buffer that does not fit in GPU memory.
const OUT_OF_MEMORY = /out of memory|failed to allocate|unable to allocate|OutOfDeviceMemory/i
// llama.cpp's words for a GPU it could not start on, as against one that ran
// out of memory: a backend that would not start, or kernels the device
// cannot run. The first group names the device when llama.cpp does.
const GPU_START = /failed to initialize ([A-Za-z][\w-]*) backend|ggml_vulkan: (?:Error|Exception)\b|ggml_metal\w*: error: failed to (?:create|initialize)|ggml_cuda_init: failed|no kernel image is available/i
// GB/s of RAM as llama.cpp's CPU code reads experts, as the scheduler counts.
const RAM_COMPUTE = 40
// Models loaded here at once, at most. Memory decides first (see _beside).
const MAX_LOADED = 3
// RAM left free once a model loads beside others.
const KEEP_FREE = 2 * GiB
// A run that waits for room says so when it starts waiting, when its place in
// line changes, and this often while it waits, which also keeps the request
// of a device that asked from timing out as silent.
const WAIT_PING = 15_000
// A run that gets room within this long never says it waited.
const WAIT_GRACE = 100
// The engine stops a llama-server that stopped working. llama-server answers
// /slots from the loop that runs the model, between two steps of it (a batch
// of prompt, or the next token of each answer), so while it works it sends
// a token or answers /slots at least once a step. One that does neither for
// much longer than its slowest step could take, at the speeds its model has
// shown here, is stuck (a grammar it cannot get through, say): it is
// stopped, and the runs that had no token from it yet go on on a new one.
// `every`: how often a quiet one is looked at; `cancelled`: how long it may
// stay quiet once a run on it was stopped; `silent`: how long it may stay
// quiet while its runs go on. Both are the least: a slow model gets more.
const WATCHDOG = Object.freeze({ every: 2000, cancelled: 15_000, silent: 120_000 })
// Tokens of prompt in one step at most (llama-server's -b), what a chat
// template adds to a request, about, and how many of its slowest steps a
// server may stay quiet for.
const BATCH = 2048
const TEMPLATE_TOKENS = 64
const STEPS = 4
// Tokens a second assumed before a model has shown its own speeds here:
// slow, so a slow device is never taken for a stuck one.
const PROMPT_FLOOR = 5
const TOKEN_FLOOR = 0.5
// Guessing ahead (lib/guesses.js): the most tokens a model guesser proposes
// per pass, the guessers llama-server takes, and how long it may take to say
// in /slots whether it guesses. A draft model reads at most a third of what
// the model it guesses for reads per token.
const MAX_GUESS_TOKENS = 16
// Room a DSpark guesser takes beside its weights: its few blocks' context.
const DSPARK_ROOM = 512 * 1024 * 1024
const GUESSERS = new Set(['mtp', 'draft', 'ngram'])
const SLOTS_TIMEOUT = 5000
const DRAFT_SHARE = 3
// Guesses kept and made per model and guesser, for this many of them.
const MAX_KEPT = 64

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sum (list) {
  return list.reduce((a, b) => a + b, 0)
}

function closedError () {
  return new MeshError('The engine is closed', 'ERR_CLOSED')
}

function stuckError () {
  return new MeshError('llama.cpp stopped working on answers and was stopped', 'ERR_ENGINE_CRASHED')
}

function abortError (signal) {
  const reason = signal?.reason
  if (reason instanceof Error && typeof reason.code === 'string' && reason.code.startsWith('ERR_')) return reason
  return new MeshError('Stopped', 'ERR_ABORTED')
}

// How many requests one llama-server runs at once (its slots), when the
// engine decides: never fewer than `least`, never more than `most`.
export const SLOTS = Object.freeze({ least: 2, most: 8 })

// The slots of a model that runs here alone, and the context they share
// (llama-server's -np and -c). The least share `contextLength`, as they
// always did, and each slot more adds half of it, so every request keeps
// the room it had. One more is taken while what it adds to need(slots,
// context), the bytes the model takes here with them, fits in half of what
// `room` leaves beside the model with the least: the rest stays for other
// models and the person's apps. None more while the system says memory is
// short. Pure, so tests can check it.
export function chooseSlots ({ contextLength, room, need, pressure = null, most = SLOTS.most }) {
  const context = (slots) => Math.floor(contextLength * slots / SLOTS.least)
  let slots = SLOTS.least
  const base = need(slots, contextLength)
  const spare = (room - base) / 2
  if (pressure !== 'warn' && pressure !== 'critical' && spare > 0) {
    while (slots < most && need(slots + 1, context(slots + 1)) - base <= spare) slots++
  }
  return { slots, context: context(slots), extra: slots > SLOTS.least ? need(slots, context(slots)) - base : 0 }
}

// The slots of one llama-server share one context (--kv-unified), so two
// long requests at once could run out of it together and both fail. Each
// request reserves what it may take: its prompt, guessed at a token per three
// characters of text and the most a picture takes (PICTURE_TOKENS, which
// serverArgs holds llama-server to), and its max_tokens, or the whole
// context without one. A request starts when its reservation fits beside
// the ones running; one too big for the context runs alone, and
// llama-server says so.
export function reservation (kind, body, contextLength) {
  const prompt = promptTokens(kind, body)
  const answer = Number.isInteger(body?.max_tokens) && body.max_tokens > 0 ? body.max_tokens : contextLength
  return Math.max(1, Math.min(contextLength, prompt + answer))
}

// The prompt's tokens, guessed as reservation() does.
function promptTokens (kind, body) {
  let chars = 0
  let images = 0
  const add = (value) => { if (typeof value === 'string') chars += value.length }
  if (kind === 'completion') {
    add(body?.prompt)
  } else {
    for (const m of Array.isArray(body?.messages) ? body.messages : []) {
      if (typeof m?.content === 'string') add(m.content)
      else if (Array.isArray(m?.content)) {
        for (const part of m.content) {
          if (part?.type === 'text') add(part.text)
          else if (part?.type === 'image_url') images++
        }
      }
      add(m?.reasoning_content)
      if (Array.isArray(m?.tool_calls)) add(JSON.stringify(m.tool_calls))
    }
    if (Array.isArray(body?.tools)) add(JSON.stringify(body.tools))
  }
  return Math.ceil(chars / 3) + images * PICTURE_TOKENS
}

function abortable (promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onabort = () => reject(abortError(signal))
    signal.addEventListener('abort', onabort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onabort); resolve(value) },
      (err) => { signal.removeEventListener('abort', onabort); reject(err) }
    )
  })
}

// What ends a wait for room: the caller's stop, or `timeout` ms passing, which
// ends it with ERR_TIMEOUT. clear() once the wait is over.
function waitSignal (signal, timeout) {
  if (!(timeout > 0 && Number.isFinite(timeout))) return { signal, clear () {} }
  const controller = new AbortController()
  const onabort = () => controller.abort(signal.reason)
  if (signal?.aborted) onabort()
  else signal?.addEventListener('abort', onabort, { once: true })
  // Node fires a timer longer than 2^31 - 1 ms at once.
  const timer = setTimeout(() => controller.abort(new MeshError('There was no room to run this model in time', 'ERR_TIMEOUT')), Math.min(timeout, 2 ** 31 - 1))
  timer.unref?.()
  return {
    signal: controller.signal,
    clear () {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onabort)
    }
  }
}

// The last lines a process printed, for error messages.
class Ring {
  constructor (max = LOG_LINES) {
    this.max = max
    this.items = []
    // Lines ever pushed, so a retry can look at its own lines only.
    this.count = 0
    this.waiters = new Set()
  }

  push (line) {
    this.items.push(line)
    this.count++
    if (this.items.length > this.max) this.items.shift()
    for (const w of this.waiters) {
      if (!w.re.test(line)) continue
      this.waiters.delete(w)
      w.resolve()
    }
  }

  // { promise, cancel }: the promise resolves when a line that matches `re`
  // comes.
  next (re) {
    const w = { re, resolve: null }
    const promise = new Promise((resolve) => { w.resolve = resolve })
    this.waiters.add(w)
    return { promise, cancel: () => this.waiters.delete(w) }
  }

  lines () {
    return this.items.slice()
  }

  // The lines pushed since `mark` (an earlier count) that are still kept.
  since (mark) {
    return this.items.slice(Math.max(0, this.items.length - (this.count - mark)))
  }

  has (re, mark = 0) {
    return this.since(mark).some((line) => re.test(line))
  }

  // A few lines that say why a process failed, for a person to read. They
  // go into errors that other devices get, so the folders are dropped from
  // the paths in them: llama.cpp names the model file in full.
  reason () {
    const tail = this.items.slice(-60)
    const errors = tail.filter((line) => /error|fail|abort|crash|unable|couldn't|cannot|exception|out of memory|invalid/i.test(line))
    return hidePaths((errors.length ? errors.slice(-3) : tail.slice(-2)).join(' | ')).slice(0, 600)
  }
}

// The GPUs among `used` (devices as listDevices gives them) that a start
// failed on, as its log since `mark` says: the one llama.cpp names, else
// those of the backend that failed. None when it ran out of memory, which
// is no fault of the GPU, or when nothing in it was about a GPU.
export function gpuFailure (ring, mark, used) {
  const lines = ring.since(mark)
  if (!used.length || lines.some((line) => OUT_OF_MEMORY.test(line))) return []
  let api = null
  for (const line of lines) {
    const m = GPU_START.exec(line)
    if (!m) continue
    if (m[1]) {
      const named = used.find((d) => d.id === m[1])
      if (named) return [named]
      continue
    }
    api = /ggml_vulkan/i.test(line) ? 'vulkan' : /ggml_metal/i.test(line) ? 'metal' : 'cuda'
  }
  return api ? used.filter((d) => d.api === api) : []
}

// The line that says why a start failed, short enough for one log line.
function startFailure (ring, mark) {
  const lines = ring.since(mark).map((line) => line.trim()).filter(Boolean)
  const line = lines.find((l) => GPU_START.test(l)) || lines.filter((l) => /error|fail|abort|exception/i.test(l)).at(-1) || lines.at(-1) || 'it stopped at once'
  return hidePaths(line).slice(0, 160)
}

// A child's output as lines in `ring`, each cut at MAX_LINE.
export function collect (stream, ring) {
  let partial = ''
  stream.setEncoding('utf8')
  stream.on('data', (text) => {
    const parts = (partial + text).split(/\r?\n/)
    partial = parts.pop()
    for (const line of parts) if (line) ring.push(line.slice(0, MAX_LINE))
    // After the lines that came before it, so the order stays as printed.
    if (partial.length > MAX_LINE) { ring.push(partial.slice(0, MAX_LINE)); partial = '' }
  })
  stream.on('end', () => { if (partial) ring.push(partial.slice(0, MAX_LINE)) })
  stream.on('error', () => {})
}

// Children of every engine in this process, killed if the process exits
// without closing them. A crash or SIGKILL skips this; the pidfile covers it.
const live = new Set()
let exitHooked = false

function hookExit () {
  if (exitHooked) return
  exitHooked = true
  process.on('exit', () => {
    for (const child of live) {
      try { child.kill('SIGKILL') } catch {}
    }
  })
}

// What llama.cpp's programs get of this process's environment: all of it
// but what holds a person's tokens and keys (cleanEnv), which a program
// that parses model files and other devices' bytes has no use for. `pass`
// names one of those to hand on anyway. llama.cpp reads LLAMA_ARG_* and
// friends from the environment as options, so none of the caller's may
// change what the engine passes on the command line, named in `pass` or
// not.
export function childEnv (cacheDir, base = process.env, { pass = [] } = {}) {
  const env = cleanEnv(base, { pass })
  env.LLAMA_CACHE = cacheDir
  return env
}

const ENDPOINT = /^127\.0\.0\.1:(\d{1,5})$/

function endpointPort (endpoint) {
  const m = ENDPOINT.exec(String(endpoint))
  const port = m ? Number(m[1]) : NaN
  if (!(port >= 1 && port <= 65535)) throw new MeshError(`Not a local endpoint: ${String(endpoint).slice(0, 64)}`, 'ERR_BAD_LAYOUT')
  return port
}

// Where a mixture of experts keeps its experts on this device, as the
// scheduler places them (layers.placeExperts): { cpuMoe: 'all' | N, the
// experts of all or the first N blocks this device runs in CPU memory;
// moeCacheMiB, GPU memory that caches some of those; loadMode, llama.cpp's
// --load-mode; repack: false keeps experts as pages of the file }. Returns
// the clean placement, or null when it changes nothing. Bad values are
// refused here: llama-server would exit on them. moe: whether the model is a
// mixture of experts (false refuses a cache, which llama-server refuses for a
// dense model); blocks: how many blocks this device runs; pipeline: this
// device heads one, where a cache would be split over the stages; minCache:
// the least cache in bytes llama-server starts with for this model
// (layers.minExpertCache), 0 when not known.
export function checkPlacement (placement, { moe = null, blocks = null, pipeline = false, minCache = 0 } = {}) {
  if (placement === undefined || placement === null) return null
  const bad = (message) => new MeshError(message, 'ERR_BAD_LAYOUT')
  if (typeof placement !== 'object' || Array.isArray(placement)) throw bad('A placement is an object')
  const { cpuMoe, moeCacheMiB, loadMode, repack } = placement
  const out = {}
  if (cpuMoe !== undefined) {
    if (cpuMoe !== 'all' && !(Number.isInteger(cpuMoe) && cpuMoe >= 0 && cpuMoe <= MAX_BLOCKS)) throw bad('cpuMoe is "all" or a number of blocks')
    if (Number.isInteger(cpuMoe) && Number.isInteger(blocks) && cpuMoe > blocks) throw bad(`cpuMoe names ${cpuMoe} blocks of the ${blocks} this device runs`)
    if (cpuMoe !== 0) out.cpuMoe = cpuMoe
  }
  if (moeCacheMiB !== undefined) {
    if (!(Number.isInteger(moeCacheMiB) && moeCacheMiB >= 0 && moeCacheMiB <= MAX_CACHE_MIB)) throw bad('moeCacheMiB is a whole number of MiB')
    if (moeCacheMiB > 0) {
      if (moe === false) throw bad('A cache of experts needs a mixture of experts')
      if (pipeline) throw bad('A pipeline head keeps no cache of experts: llama.cpp would split it over the stages')
      if (!out.cpuMoe) throw bad('A cache of experts is for experts kept in CPU memory')
      // One MiB over the least, for how llama.cpp rounds its slots.
      const least = minCache > 0 ? Math.ceil(minCache / MiB) + 1 : 0
      if (moeCacheMiB < least) throw bad(`A cache of experts for this model needs at least ${least} MiB`)
      out.moeCacheMiB = moeCacheMiB
    }
  }
  if (loadMode !== undefined) {
    if (!LOAD_MODES.includes(loadMode)) throw bad(`loadMode is one of ${LOAD_MODES.join(', ')}`)
    out.loadMode = loadMode
  }
  if (repack !== undefined) {
    if (typeof repack !== 'boolean') throw bad('repack is true or false')
    if (!repack) out.repack = false
  }
  // llama.cpp turns its cache off for experts it has repacked.
  if (out.moeCacheMiB) {
    if (repack === true) throw bad('A cache of experts needs repack: false')
    out.repack = false
  }
  return Object.keys(out).length ? out : null
}

// llama.cpp's flags for a placement. `first` is the first block this device
// runs and `blocks` how many; a head that starts at block 0 says it with
// --n-cpu-moe, one that ends the pipeline names its blocks with -ot, which
// llama.cpp matches against the tensor names. `gpu`: the blocks are on a GPU,
// so their experts may move to the CPU; a CPU head's are there already.
function placementArgs (placement, { first = 0, blocks = 0, gpu = true } = {}) {
  if (!placement) return []
  const args = []
  const { cpuMoe } = placement
  const n = cpuMoe === 'all' ? blocks : cpuMoe || 0
  if (gpu && cpuMoe !== undefined) {
    if (first === 0) {
      args.push(...(cpuMoe === 'all' ? ['--cpu-moe'] : ['--n-cpu-moe', String(n)]))
    } else if (n > 0) {
      const list = Array.from({ length: n }, (_, i) => first + i).join('|')
      args.push('-ot', `^blk\\.(${list})\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU`)
    }
  }
  if (placement.moeCacheMiB > 0) args.push('--moe-cache-mib', String(placement.moeCacheMiB))
  if (placement.loadMode) args.push('--load-mode', placement.loadMode)
  if (placement.repack === false) args.push('--no-repack')
  return args
}

// A pipeline layout as the Mesh sends it: { key, rpc: ['127.0.0.1:port' per
// other stage, device order], split: [blocks per stage, device order], head,
// placement? (this device's own blocks, see checkPlacement) }.
export function checkLayout (layout, blockCount = null, { moe = null } = {}) {
  const bad = (message) => new MeshError(message, 'ERR_BAD_LAYOUT')
  if (!layout || typeof layout !== 'object') throw bad('No pipeline layout')
  const { rpc, split, head } = layout
  if (!Array.isArray(rpc) || rpc.length === 0) throw bad('A pipeline needs at least one stage')
  const ports = rpc.map(endpointPort)
  // A stage serves one client at a time: llama-server would wait forever
  // for its second connection to the same one.
  if (new Set(ports).size !== ports.length) throw bad('A pipeline cannot use one stage twice')
  if (!Array.isArray(split) || split.length !== rpc.length + 1) throw bad('The split needs one entry per stage and one for this device')
  if (!split.every((n) => Number.isInteger(n) && n >= 0)) throw bad('The split must be whole layer counts')
  // The scheduler puts a GPU head last and a CPU head first.
  if (head !== 0 && head !== split.length - 1) throw bad('This device must be first or last in the pipeline')
  if (Number.isInteger(blockCount) && sum(split) !== blockCount) throw bad(`The split covers ${sum(split)} of ${blockCount} layers`)
  const placement = checkPlacement(layout.placement, { moe, blocks: split[head], pipeline: true })
  return placement ? { rpc, split, head, placement } : { rpc, split, head }
}

// The llama-server command line for one instance. Pure, so tests can check it.
//
// layout null runs the model on this device alone. Otherwise this device is
// the head of a pipeline: `gpu` is its GPU's llama.cpp name ('MTL0') when it
// sits last, and `blockCount` is the model's layer count. `verbosity` is
// llama.cpp's -lv, for reading where the layers went. It stays between 3 and
// 4: below 3 llama-server stops printing the "listening on" line the engine
// waits for, and 5 is its debug level, which may log what requests carry.
// `placement` says where a mixture of experts keeps its experts when this
// device runs it alone (a layout carries its own), and `moe` whether the
// model is one (see checkPlacement).
// mmproj: the model's vision projector file, so it reads images. guess: how
// it guesses tokens ahead, see guessArgs. devices: for a model on its own,
// the accelerators llama.cpp may use (llama.cpp names, [] for none), given
// only when this device has one llama.cpp cannot start on; null leaves the
// choice to llama.cpp.
export function serverArgs ({ model, port, keyFile, alias, contextLength = 8192, parallel = 2, idleSleepSeconds = 300, layout = null, gpu = null, blockCount = null, verbosity = null, placement = null, moe = null, mmproj = null, guess = null, devices = null }) {
  const args = [
    '-m', model,
    '--host', HOST,
    '--port', String(port),
    '--api-key-file', keyFile,
    '--alias', alias,
    '--no-webui',
    '--offline',
    '-c', String(contextLength),
    '-np', String(parallel),
    // One KV pool the slots share, so one request can use the whole context.
    // Without it each slot gets contextLength / parallel.
    '--kv-unified'
  ]
  if (Number.isInteger(verbosity) && verbosity >= 0) args.push('-lv', String(Math.min(4, Math.max(3, verbosity))))
  args.push('--jinja')
  const named = !layout && Array.isArray(devices) ? devices.filter((d) => typeof d === 'string' && /^[A-Za-z][\w-]*$/.test(d)) : null
  if (mmproj) {
    args.push('--mmproj', mmproj)
    // A pipeline head keeps it to itself: on its GPU when it has one,
    // never on a stage, where its first --device would put it.
    if (layout) args.push(...(gpu ? ['--mmproj-device', gpu] : ['--no-mmproj-offload']))
    // Alone, on a device it may use, never the first GPU it finds.
    else if (named) args.push(...(named.length ? ['--mmproj-device', named[0]] : ['--no-mmproj-offload']))
    // A big picture is drawn smaller to fit, whoever sent it at its size.
    args.push('--image-max-tokens', String(PICTURE_TOKENS))
  }
  args.push(...guessArgs(guess, { pipeline: !!layout, gpu, devices: named }))
  if (!layout) {
    if (named) args.push('--device', named.length ? named.join(',') : 'none')
    const place = checkPlacement(placement, { moe, blocks: blockCount })
    if (place) {
      // Experts placed by the scheduler: every layer on the GPU but the
      // experts it keeps in CPU memory, so --fit has nothing to work out.
      args.push('-ngl', 'all', '--fit', 'off', ...placementArgs(place, { first: 0, blocks: blockCount ?? 0 }))
    } else {
      // Alone, llama.cpp works out how many layers fit on the GPU.
      args.push('--fit', 'on')
    }
    if (idleSleepSeconds > 0) args.push('--sleep-idle-seconds', String(idleSleepSeconds))
    return args
  }

  const { rpc, split, head, placement: own } = checkLayout(layout, blockCount, { moe })
  // With --rpc, llama.cpp names the stages RPC0..RPCn-1 in --rpc order, and
  // -ts follows the --device order.
  const remote = rpc.map((_, i) => 'RPC' + i)
  const others = split.filter((_, i) => i !== head)
  args.push('--rpc', rpc.join(','))
  if (head === split.length - 1) {
    // A GPU head goes last and keeps the output layer, so logits never cross
    // the network. -ngl all offloads the output layer too, which llama.cpp
    // counts as one more layer on the last device: with it in the head's
    // share every device gets exactly its blocks.
    if (!gpu) throw new MeshError('This device has no GPU to end a pipeline with', 'ERR_BAD_LAYOUT')
    args.push('--device', [...remote, gpu].join(','), '-ts', [...others, split[head] + 1].join(','), '-ngl', 'all')
  } else {
    // A CPU head goes first and keeps the first blocks. -ngl N offloads the
    // last N layers, and llama.cpp counts the output layer among them, so
    // the last stage's share is one more: its blocks and the output layer.
    const shares = others.slice()
    shares[shares.length - 1] += 1
    args.push('--device', remote.join(','), '-ts', shares.join(','), '-ngl', String(sum(shares)))
  }
  // Layers are placed exactly, and the prompt cache and checkpoints would
  // read megabytes of state back from the stages on every request.
  args.push('--fit', 'off', '--cache-ram', '0', '--ctx-checkpoints', '0', '--no-cache-idle-slots')
  // This device's own blocks: a GPU head's come last, and their experts may
  // go to its CPU memory; a CPU head's are in CPU memory already.
  const last = head === split.length - 1
  args.push(...placementArgs(own, { first: last ? sum(others) : 0, blocks: split[head], gpu: last }))
  return args
}

// llama-server's flags for guessing tokens ahead (lib/guesses.js), pure:
// guess is { kind: 'mtp' | 'draft' | 'ngram', ngram, draft, tokens }, or
// null for none. n-gram lookup goes first when `ngram` says so, then the
// model's own prediction blocks or a draft model (the `draft` file), which
// propose `tokens` tokens a pass. Every number is bounded here, whoever
// asked. A pipeline head keeps its draft model to itself, on its GPU, else
// on its CPU: by --device llama.cpp would put the draft's layers on the
// stages too, and every guess would cross the network. devices: the ones a
// model alone may use, as serverArgs takes them; the draft keeps to them.
export function guessArgs (guess, { pipeline = false, gpu = null, devices = null } = {}) {
  if (!guess || typeof guess !== 'object') return []
  const model = guess.kind === 'mtp' || guess.kind === 'draft'
  // The model's DSpark guesser: a file of its own, run beside the model as
  // a draft is, without n-gram lookup in front of it.
  const dspark = guess.kind === 'mtp' && guess.spec === 'dspark'
  const types = []
  if (!dspark && (guess.ngram === true || guess.kind === 'ngram')) types.push('ngram-simple')
  if (dspark) {
    if (typeof guess.draft !== 'string' || !guess.draft) throw new MeshError('A DSpark guesser needs its file', 'ERR_BAD_LAYOUT')
    types.push('draft-dspark')
  } else if (guess.kind === 'mtp') {
    types.push('draft-mtp')
  }
  if (guess.kind === 'draft') {
    if (typeof guess.draft !== 'string' || !guess.draft) throw new MeshError('A draft model needs its file', 'ERR_BAD_LAYOUT')
    types.push('draft-simple')
  }
  if (types.length === 0) return []
  const args = ['--spec-type', types.join(',')]
  if (model) {
    const n = Number.isInteger(guess.tokens) ? Math.min(MAX_GUESS_TOKENS, Math.max(1, guess.tokens)) : dspark ? DSPARK_TOKENS : GUESS_TOKENS
    args.push('--spec-draft-n-max', String(n), '--spec-draft-n-min', '0')
  }
  if (guess.kind === 'draft' || dspark) {
    args.push('-md', guess.draft)
    if (pipeline) args.push(...(gpu ? ['-devd', gpu, '-ngld', 'all'] : ['-devd', 'none']))
    else if (Array.isArray(devices)) args.push('-devd', devices.length ? devices.join(',') : 'none')
  }
  return args
}

// The ggml-rpc-server command line for a stage. Pure, like serverArgs.
export function stageArgs ({ port, device = null }) {
  const args = ['-H', HOST, '-p', String(port), '-c']
  // One device per server: the head counts each endpoint as one device.
  // startStage always names one, 'CPU' when it found no GPU.
  if (device) args.push('-d', device)
  return args
}

// Server-sent events, fed text as it arrives. Comments (":", ": ping") are
// skipped and lines may end in \n, \r\n or \r. llama.cpp's "error:" lines
// come out as error events.
export class SSEParser {
  constructor () {
    this.buffer = ''
    this.data = []
    this.event = ''
  }

  push (text) {
    const events = []
    let buf = this.buffer + text
    let pos = 0
    let nl = buf.indexOf('\n')
    let cr = buf.indexOf('\r')
    for (;;) {
      if (nl !== -1 && nl < pos) nl = buf.indexOf('\n', pos)
      if (cr !== -1 && cr < pos) cr = buf.indexOf('\r', pos)
      const end = nl === -1 ? cr : cr === -1 ? nl : Math.min(nl, cr)
      if (end === -1) break
      // A \r at the very end may be half of \r\n.
      if (end === cr && end === buf.length - 1) break
      const line = buf.slice(pos, end)
      pos = end + (end === cr && buf[end + 1] === '\n' ? 2 : 1)
      this.line(line, events)
    }
    buf = buf.slice(pos)
    if (buf.length > MAX_EVENT) throw new MeshError('llama.cpp sent a line that is too long', 'ERR_ENGINE')
    this.buffer = buf
    return events
  }

  end () {
    const events = []
    if (this.buffer) this.line(this.buffer.replace(/\r$/, ''), events)
    this.buffer = ''
    this.line('', events)
    return events
  }

  line (line, events) {
    if (line === '') {
      if (this.data.length) events.push({ event: this.event || 'message', data: this.data.join('\n') })
      this.data = []
      this.event = ''
      return
    }
    if (line[0] === ':') return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value[0] === ' ') value = value.slice(1)
    if (field === 'data') {
      this.data.push(value)
    } else if (field === 'event') {
      this.event = value
    } else if (field === 'error') {
      this.event = 'error'
      this.data.push(value)
    }
  }
}

function chatDelta (delta) {
  if (!delta || typeof delta !== 'object') return null
  const out = {}
  if (typeof delta.content === 'string' && delta.content) out.content = delta.content
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) out.reasoning_content = delta.reasoning_content
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) out.tool_calls = delta.tool_calls
  // The first chunk only says who speaks; nothing to pass on.
  if (Object.keys(out).length === 0) return null
  if (typeof delta.role === 'string') out.role = delta.role
  return out
}

function textDelta (choice) {
  return typeof choice?.text === 'string' && choice.text ? { content: choice.text } : null
}

// The first line of what llama-server says, short, and without the request
// it quotes: a JSON parse error ends with "last read: '…'", the prompt and
// memory that went with it, which the apps then showed as the error.
const MAX_ENGINE_MESSAGE = 300

export function engineError (error, status = null) {
  const message = typeof error?.message === 'string' && error.message
    ? error.message
    : typeof error === 'string' && error ? error : `llama.cpp answered ${status ?? 'with an error'}`
  const extra = status ? { status } : {}
  // Passed through unchanged: the message says how many tokens fit.
  if (error?.type === 'exceed_context_size_error') {
    return new MeshError(message, 'ERR_CONTEXT', { ...extra, promptTokens: error.n_prompt_tokens, contextLength: error.n_ctx })
  }
  const line = message.split(/[;\n]\s*last read:/)[0].split('\n')[0].trim()
  return new MeshError(line.length > MAX_ENGINE_MESSAGE ? line.slice(0, MAX_ENGINE_MESSAGE - 3).trimEnd() + '...' : line, 'ERR_ENGINE', extra)
}

// A request's JSON for llama-server, which refuses half of a character: an
// emoji cut in two by a slice anywhere before here (a memory line, a note
// cut to fit) goes as U+FFFD instead of failing the whole run.
function jsonBody (payload) {
  return JSON.stringify(payload, (key, value) => typeof value === 'string' ? value.toWellFormed() : value)
}

async function readText (res, max) {
  let text = ''
  res.setEncoding('utf8')
  for await (const chunk of res) {
    text += chunk
    if (text.length > max) break
  }
  return text.slice(0, max)
}

async function httpError (res) {
  let text = ''
  try { text = await readText(res, 64 * 1024) } catch {}
  let error = null
  try { error = JSON.parse(text).error } catch {}
  if (!error && text) error = `llama.cpp answered ${res.statusCode}: ${text.slice(0, 200)}`
  return engineError(error, res.statusCode)
}

// A port nothing listens on right now. llama.cpp's RPC server cannot take
// port 0, so both programs get one picked here.
export function freePort () {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, HOST, () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// rpc_cmd HELLO (14) | u64 request size (24) | 24 zero bytes of transport caps.
const HELLO = Buffer.concat([Buffer.from([14]), Buffer.from([24, 0, 0, 0, 0, 0, 0, 0]), Buffer.alloc(24)])
const HELLO_REPLY = 28

// Ask a llama.cpp RPC server for its protocol version. The reply is u64 size
// (28) then major, minor, patch and padding. An RPC server serves one client
// at a time, so this times out against one that is busy.
export function probeRpc (endpoint, { timeout = PROBE_TIMEOUT } = {}) {
  let port
  try {
    port = typeof endpoint === 'number' ? endpoint : endpointPort(endpoint)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MeshError(`Bad port: ${endpoint}`, 'ERR_BAD_LAYOUT')
  } catch (err) {
    return Promise.reject(err)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let got = Buffer.alloc(0)
    const socket = net.connect({ host: HOST, port, noDelay: true })
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new MeshError(`The RPC server on port ${port} did not answer`, 'ERR_RPC_TIMEOUT')), timeout)
    socket.on('connect', () => socket.write(HELLO))
    socket.on('data', (data) => {
      got = Buffer.concat([got, data])
      if (got.length < 8) return
      if (got.readBigUInt64LE(0) !== BigInt(HELLO_REPLY)) return finish(new MeshError(`Port ${port} is not a llama.cpp RPC server`, 'ERR_RPC_PROTOCOL'))
      if (got.length < 8 + HELLO_REPLY) return
      finish(null, { major: got[8], minor: got[9], patch: got[10] })
    })
    socket.on('error', (err) => finish(new MeshError(`Could not reach the RPC server on port ${port} (${err.code || err.message})`, 'ERR_RPC_UNREACHABLE')))
    socket.on('close', () => finish(new MeshError(`The RPC server on port ${port} closed the connection`, 'ERR_RPC_UNREACHABLE')))
  })
}

function isAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function execOut (cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10_000, windowsHide: true, env: cleanEnv() }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null))
  })
}

// The program a process runs, or null when that cannot be told.
export async function commandPath (pid) {
  if (process.platform === 'linux') {
    try {
      return (await fsp.readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '')
    } catch {
      return null
    }
  }
  if (process.platform === 'win32') {
    return execOut(systemTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)}).Path`])
  }
  // macOS prints the full path of the executable here.
  return execOut('ps', ['-o', 'comm=', '-p', String(pid)])
}

async function stopPid (pid) {
  try { process.kill(pid, 'SIGTERM') } catch { return }
  for (let waited = 0; waited < KILL_GRACE; waited += 100) {
    await sleep(100)
    if (!isAlive(pid)) return
  }
  try { process.kill(pid, 'SIGKILL') } catch { return }
  // Gone before the GPUs are listed, so what it held shows as free.
  for (let waited = 0; waited < KILL_GRACE && isAlive(pid); waited += 100) await sleep(100)
}

// A GPU whose free memory other programs take and give back: any but
// Metal's, which reports the share macOS allows.
function othersTake (d) {
  return d.kind === 'gpu' && d.api !== 'metal'
}

// The bytes free on those GPUs together.
function freeOnGpus (devices) {
  let free = 0
  for (const d of devices) if (othersTake(d) && Number.isFinite(d.free)) free += d.free
  return free
}

// What ggml-rpc-server keeps of the weights a head sent it (its -c option):
// every tensor over 10 MiB, as a file in <cacheDir>/rpc named by the 16 hex
// digits of its hash, so the next load of that model sends a hash and not
// the tensor. Nothing in llama.cpp ever deletes one, and a head decides
// what it sends, so the folder is kept within bounds here: at most maxBytes
// of them, and never so many that the disk has less than minFree left. The
// ones read or written longest ago go first. Other files in the folder are
// not ours and stay.
export const RPC_CACHE = Object.freeze({ maxBytes: 32 * GiB, minFree: 2 * GiB, every: 15_000 })
const RPC_CACHE_FILE = /^[0-9a-f]{16}$/

// Resolves to { files, bytes, removed, freed }: what is left, and what went.
// free(dir): bytes free on the disk, for tests.
export async function pruneRpcCache (dir, { maxBytes = RPC_CACHE.maxBytes, minFree = RPC_CACHE.minFree, free = diskFree } = {}) {
  const out = { files: 0, bytes: 0, removed: 0, freed: 0 }
  let names = []
  try { names = await fsp.readdir(dir) } catch { return out }
  const files = []
  for (const name of names) {
    if (!RPC_CACHE_FILE.test(name)) continue
    const file = path.join(dir, name)
    const st = await fsp.lstat(file).catch(() => null)
    if (st?.isFile()) files.push({ file, name, bytes: st.size, used: Math.max(st.atimeMs, st.mtimeMs) })
  }
  // The latest used first, the name deciding between two of one moment.
  files.sort((a, b) => b.used - a.used || (a.name < b.name ? -1 : 1))
  const most = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : RPC_CACHE.maxBytes
  let keep = 0
  let bytes = 0
  while (keep < files.length && bytes + files[keep].bytes <= most) bytes += files[keep++].bytes
  const remove = async (f) => {
    // One the RPC server has open on Windows stays for the next time.
    if (!(await fsp.rm(f.file, { force: true }).then(() => true, () => false))) return false
    out.removed++
    out.freed += f.bytes
    return true
  }
  const kept = files.slice(0, keep)
  for (const f of files.slice(keep)) if (!(await remove(f))) kept.push(f)
  if (minFree > 0 && kept.length > 0) {
    let left = await free(dir)
    // 0 is also what a disk that cannot be asked says: nothing goes for it.
    while (left > 0 && left < minFree && kept.length > 0) {
      const f = kept.pop()
      if (await remove(f)) left += f.bytes
    }
  }
  out.files = kept.length
  out.bytes = kept.reduce((n, f) => n + f.bytes, 0)
  return out
}

async function realpaths (files) {
  const out = new Set()
  for (const file of files) {
    if (typeof file !== 'string' || !file) continue
    out.add(file)
    out.add(await fsp.realpath(file).catch(() => file))
  }
  return out
}

// Stop the llama.cpp processes a run of this app that ended without closing
// its engine left behind, then forget them. Only processes still running one
// of our programs (the ones recorded, or `binaries`) are touched, so a pid the
// system has given to something else is left alone.
export async function sweepStale (dir, binaries = [], { alive = isAlive, commandOf = commandPath, kill = stopPid } = {}) {
  let names = []
  try { names = await fsp.readdir(dir) } catch { return [] }
  const ours = await realpaths(binaries)
  const owners = new Map() // owner pid -> gone
  const killed = []
  for (const name of names) {
    const m = /^(\d+)-[0-9a-f]+(?:-\d+)?\.(json|key|tmp)$/.exec(name)
    if (!m) continue
    const owner = Number(m[1])
    if (!owners.has(owner)) owners.set(owner, owner !== process.pid && !alive(owner))
    if (!owners.get(owner)) continue
    const file = path.join(dir, name)
    if (m[2] === 'json') {
      let record = null
      try { record = JSON.parse(await fsp.readFile(file, 'utf8')) } catch {}
      const children = Array.isArray(record?.children) ? record.children : []
      for (const child of children) {
        const pid = child?.pid
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !alive(pid)) continue
        const allowed = new Set([...ours, ...await realpaths([child.bin])])
        const command = await commandOf(pid).catch(() => null)
        if (!command) continue
        const real = await fsp.realpath(command).catch(() => command)
        if (!allowed.has(command) && !allowed.has(real)) continue
        await kill(pid)
        killed.push(pid)
      }
    }
    await fsp.rm(file, { force: true }).catch(() => {})
  }
  return killed
}

// What the mesh may tell other devices about a model. The store keeps more
// (file paths, where it came from), and none of that leaves this device.
// `active` is the bytes read per generated token, for models that have it,
// and `expertBytes` the bytes of a mixture of experts' experts. The size in
// parameters goes out as `params`.
const MODEL_FIELDS = ['id', 'name', 'alias', 'bytes', 'layers', 'arch', 'quant', 'ctx', 'kv', 'active', 'expertBytes']
// How old a graphics card's free memory may be when memory as it is now is
// asked for.
const FRESH_DEVICES = 5000
// Memory a program held on a graphics card when it was listed may be free
// by now: one killed just before this app started lets its memory go a few
// seconds after, and the first listing, kept, would say the card is full
// for as long as the app runs. While nothing of this engine runs and a card
// other than Metal's showed more than `held` of its memory in use, it is
// listed again (capabilities' recheck) `first` ms after the last listing,
// the wait doubling up to `most` while what is free moves less than
// `moved` bytes.
export const RECHECK = Object.freeze({ first: 15_000, most: 5 * 60_000, held: 0.1, moved: 512 * MiB })

export class LlamaEngine extends EventEmitter {
  // binDir: an unpacked llama.cpp release, or null to download the pinned one
  //   into <cacheDir>/llama
  // cacheDir: where keys, pids and llama.cpp's own cache (LLAMA_CACHE) go
  // store: the model store, { list(), path(id), plan(id) }
  // log(line): optional; gets one short line per event, never a prompt
  // verbosity: optional llama.cpp -lv for the kept log lines, 3 or 4
  // probeTimeout: how long a pipeline stage may take to answer HELLO
  // freeMemory: () => bytes of RAM free, for tests; the machine's own figure
  // when left out.
  // pressure: () => 'normal' | 'warn' | 'critical' | null, for tests; the
  // system's own level when left out.
  // maxLoaded: the most models loaded here at once. A model loads beside
  // others only while memory clearly holds it (see _beside); 1 runs one at a
  // time.
  // watchdog: { every, cancelled, silent } in ms (see WATCHDOG), or false to
  // never stop a llama-server that stopped working.
  // rpcCache: { maxBytes, minFree, every } for the weights other devices
  // sent while this one lent them memory (see RPC_CACHE), or false to keep
  // them all.
  // passEnv: names of environment variables llama.cpp's programs get
  // though they read like a secret's (childEnv); PEER_LLM_PASS_ENV names
  // more.
  // speculative: guessing tokens ahead (lib/guesses.js): true lets this
  // device decide when it pays, false turns it off, and a list of kinds
  // ('mtp', 'draft', 'ngram') uses those whenever they fit. configure()
  // changes it later.
  // holdPing: ms between the wordless deltas of a run whose first text is
  // held (see HOLD_PING), for tests.
  // parallel: how many requests one llama-server runs at once, sharing
  // contextLength as llama-server's slots; left out, the engine decides for
  // each model it loads from its memory then (_slots).
  constructor ({ binDir = null, cacheDir, store = null, contextLength = 8192, parallel = null, idleSleepSeconds = 300, maxLoaded = MAX_LOADED, verbosity = null, probeTimeout = PROBE_TIMEOUT, log = null, freeMemory = null, pressure = null, watchdog = {}, speculative = true, holdPing = HOLD_PING, rpcCache = {}, passEnv = [] } = {}) {
    super()
    this.rpcCache = rpcCache === false ? null : { ...RPC_CACHE }
    for (const key of Object.keys(RPC_CACHE)) {
      if (this.rpcCache && Number.isFinite(rpcCache?.[key]) && rpcCache[key] >= (key === 'every' ? 1 : 0)) this.rpcCache[key] = rpcCache[key]
    }
    // One look at the folder at a time.
    this.pruning = null
    this.holdPing = Number.isFinite(holdPing) && holdPing > 0 ? holdPing : HOLD_PING
    this.guessing = guessSetting(speculative)
    // model:kind:draft of guessers llama-server would not start with, or
    // started without: they are not asked for again.
    this.failedGuesses = new Set()
    // model:kind:draft -> { drafted, accepted }: guesses made and kept here.
    this.kept = new Map()
    this.watchdog = watchdog === false ? null : { ...WATCHDOG }
    for (const key of Object.keys(WATCHDOG)) {
      if (this.watchdog && Number.isFinite(watchdog?.[key]) && watchdog[key] > 0) this.watchdog[key] = watchdog[key]
    }
    this.watchTimer = null
    // Tokens a second each model has shown here, of prompt and of answer.
    this.speeds = new Map()
    this.freeMemory = typeof freeMemory === 'function' ? freeMemory : null
    this.pressure = typeof pressure === 'function' ? pressure : null
    if (typeof cacheDir !== 'string' || !cacheDir) throw new TypeError('LlamaEngine needs a cacheDir')
    this.binDir = binDir
    this.cacheDir = path.resolve(cacheDir)
    this.runDir = path.join(this.cacheDir, 'run')
    this.store = store
    this.contextLength = contextLength
    this.parallel = Number.isInteger(parallel) && parallel >= 1 ? parallel : null
    this.idleSleepSeconds = idleSleepSeconds
    this.maxLoaded = Number.isInteger(maxLoaded) && maxLoaded >= 1 ? maxLoaded : MAX_LOADED
    this.verbosity = Number.isInteger(verbosity) ? verbosity : null
    this.probeTimeout = probeTimeout > 0 ? probeTimeout : PROBE_TIMEOUT
    this.log = typeof log === 'function' ? log : () => {}
    this.id = randomBytes(4).toString('hex')
    this.pidFile = path.join(this.runDir, `${process.pid}-${this.id}.json`)
    this.env = childEnv(this.cacheDir, process.env, { pass: passEnv })
    // GPUs llama.cpp could not start on in this session: id -> { name, api,
    // reason }. No start uses them and capabilities() leave them out.
    this.failedGpus = new Map()
    // Models whose weight hashes are being made (_hashes): model id -> job.
    this.hashing = new Map()
    // Models whose experts did not fit where this device placed them: from
    // then on llama.cpp fits them.
    this.unfit = new Set()
    // GPUs llama.cpp cannot use that the log has named, and whether Vulkan
    // is hidden from llama.cpp (_settle).
    this.noted = new Set()
    this.hidVulkan = false
    // Its own agent: the global one may follow proxy variables
    // (NODE_USE_ENV_PROXY) and send prompts and the key off this machine.
    this.agent = new http.Agent({ keepAlive: false })
    this.bins = null
    this.swept = []
    this.opening = null
    this.closed = false
    this.closing = null
    this.controller = new AbortController()
    this.instances = new Map() // model:key -> instance
    this.stopping = new Set() // instances on their way out
    this.recent = new Map() // model:key -> Ring of an instance that stopped
    this.children = new Map() // pid -> { child, bin }
    this.stage = null
    this.counter = 0
    // Orders uses that fall in the same millisecond, for the least recently
    // used model.
    this.uses = 0
    // Runs waiting for room to load their model, first come first served.
    this.line = []
    this.pumping = null
    this.pumpAgain = false
    // Wakes runs that wait, in this line or an instance's, when it moves,
    // and counts the moves.
    this.movers = new Set()
    this.moves = 0
    // GB/s the disk gave experts at in runs that read them from it, or null
    // before one did: then the guess for the platform stands.
    this.readSpeed = null
  }

  ready () {
    if (this.closed) return Promise.reject(closedError())
    if (!this.opening) {
      this.opening = this._open().catch((err) => {
        // A failed start (offline download, say) can be tried again.
        this.opening = null
        throw err
      })
    }
    return this.opening
  }

  async _open () {
    if (this.closed) throw closedError()
    await fsp.mkdir(this.runDir, { recursive: true, mode: 0o700 })
    const bins = this.binDir
      ? await findLlama(this.binDir)
      : await ensureLlama({ dir: path.join(this.cacheDir, 'llama'), signal: this.controller.signal })
    if (!bins) throw new MeshError(`llama.cpp is not in ${this.binDir}`, 'ERR_NO_ENGINE')
    if (this.closed) throw closedError()
    this.swept = await sweepStale(this.runDir, [bins.server, bins.rpc])
    if (this.swept.length) this.log(`llama.cpp: stopped ${this.swept.length} process(es) left from an earlier run`)
    this.bins = bins
    await this._devices()
    this._hashAhead().catch(() => {})
  }

  // hints: the least size of tensor this device's llama.cpp sends a stage
  // by hash when it knows the hash ahead (hints.js), once it is known to.
  info () {
    if (!this.bins) return null
    return { name: 'llama.cpp', build: this.bins.build ?? LLAMA_BUILD, rpc: this.bins.rpcVersion ?? LLAMA_RPC, ...(this.hintsTaken ? { hints: HINTS.least } : {}) }
  }

  // The accelerators llama.cpp can use here: the list it gives, less the
  // GPUs it could not start on in this session.
  async _devices (refresh = false) {
    if (!this.bins) return []
    const devices = await this._settle(await listDevices(this.bins.server, { env: this.env, refresh }))
    return this.failedGpus.size ? devices.filter((d) => !this.failedGpus.has(d.id)) : devices
  }

  // Acts on what listing said about GPUs llama.cpp cannot use. Each is named
  // in the log once. Starts name the devices they may use (_named), and
  // where every Vulkan device is one it cannot use, an empty
  // GGML_VK_VISIBLE_DEVICES also hides them from everything llama.cpp starts
  // later, listing included. Not over a value the caller set, nor on
  // Windows, where an empty variable is not reliable. A listing that crashed
  // in Vulkan is tried once more with Vulkan hidden, so the machine still
  // runs on its CPU.
  async _settle (devices) {
    const server = this.bins.server
    const hideable = !this.hidVulkan && this.env.GGML_VK_VISIBLE_DEVICES === undefined && process.platform !== 'win32'
    if (hideable && crashedBackend(server) === 'vulkan') {
      this._hideVulkan('its Vulkan driver stopped it while it listed its GPUs')
      devices = await listDevices(server, { env: this.env, refresh: true })
    }
    for (const d of unusableDevices(server)) {
      if (this.noted.has(d.name)) continue
      this.noted.add(d.name)
      this.log(`llama.cpp: leaving out ${d.name}, which it cannot run models on`)
    }
    const bad = [...unusableDevices(server), ...this.failedGpus.values()].filter((d) => d.api === 'vulkan')
    const good = devices.filter((d) => d.api === 'vulkan' && !this.failedGpus.has(d.id))
    if (hideable && !this.hidVulkan && bad.length && !good.length) this._hideVulkan()
    return devices
  }

  _hideVulkan (why = null) {
    this.hidVulkan = true
    this.env = { ...this.env, GGML_VK_VISIBLE_DEVICES: '' }
    if (why) this.log(`llama.cpp: ${why}; it lists them again without Vulkan`)
  }

  // The accelerators a model on its own may use, by llama.cpp name, once
  // this device has a GPU llama.cpp cannot start on: then every start names
  // them ([] for none), so llama.cpp never picks that one by itself. null
  // otherwise, which leaves the command line as it always was.
  _named (devices) {
    if (!this.failedGpus.size && !unusableDevices(this.bins?.server).length) return null
    return devices.map((d) => d.id)
  }

  // GPUs llama.cpp could not start on: no start uses them again in this
  // session, and capabilities() leave them out, so the device offers what it
  // can really run. The mesh hears it at once ('devices').
  _failGpus (gpus, reason) {
    for (const d of gpus) this.failedGpus.set(d.id, { id: d.id, name: d.name, api: d.api, reason })
    this.emit('devices')
  }

  // "llama.cpp: V3D 7.1.10.2 could not start (...); using the CPU instead"
  _gaveWay (gpus, reason, now) {
    const names = gpus.map((d) => d.name).join(', ')
    const instead = now.length ? now.map((d) => d.name).join(', ') : 'the CPU'
    this.log(`llama.cpp: ${names} could not start (${reason}); using ${instead} instead`)
  }

  // refresh: list the GPUs again (slow) instead of using the first answer.
  // fresh: memory as it is now, so a GPU whose free memory other programs
  // can take (any but Metal's, which reports the share macOS allows) is
  // listed again; a game that took a graphics card's memory since the
  // first answer shows.
  // recheck: listed again only when memory other programs held may have
  // come free since (see RECHECK), for a device that tells others what it
  // has every little while.
  async capabilities ({ refresh = false, fresh = false, recheck = false } = {}) {
    // Listing starts every backend, so a burst of requests for parts lists
    // them once.
    const now = Date.now()
    const stale = now - (this.listedAt || 0) >= FRESH_DEVICES
    let again = refresh
    if (!again && stale && (fresh || recheck)) {
      const devices = await this._devices()
      again = fresh ? devices.some(othersTake) : this._recheckDue(devices, now)
    }
    let before = null
    if (again) {
      before = freeOnGpus(await this._devices())
      this.listedAt = Date.now()
    }
    const gpus = await this._devices(again)
    if (again) this._rechecked(before, freeOnGpus(gpus))
    const storage = { free: await diskFree(this.store?.dir), read: this.readSpeed }
    const free = this.freeMemory?.()
    return describeSystem({ gpus, ...this._load(), storage, ...(Number.isFinite(free) ? { free } : {}) })
  }

  // Whether the recheck lists the GPUs again now: nothing of this engine
  // runs or stops (what its own models hold is not another program's), a
  // card showed memory in use at the last listing, and the wait is over.
  _recheckDue (devices, now) {
    if (this.instances.size || this.stopping.size || this.stage) return false
    if (!devices.some((d) => othersTake(d) && d.memory > 0 && d.memory - d.free > d.memory * RECHECK.held)) return false
    return now - (this.listedAt || 0) >= (this.recheckWait || RECHECK.first)
  }

  // After a listing: the next recheck comes sooner when free memory moved,
  // later when it did not.
  _rechecked (before, after) {
    const moved = before === null || Math.abs(after - before) >= RECHECK.moved
    this.recheckWait = moved ? RECHECK.first : Math.min(RECHECK.most, (this.recheckWait || RECHECK.first) * 2)
  }

  // Requests running here, and requests waiting: for a slot, inside
  // llama-server past its slots, or for room to load their model.
  _load () {
    let active = 0
    let queued = this.line.length
    for (const inst of this.instances.values()) {
      active += Math.min(inst.streams, this._slotsOf(inst))
      queued += inst.waiting + Math.max(0, inst.streams - this._slotsOf(inst))
    }
    return { active, queued }
  }

  // How many requests an instance runs at once: as it started with, or
  // before it starts, as set or the least.
  _slotsOf (inst) {
    return inst.slots || this.parallel || SLOTS.least
  }

  // The most requests one model loaded here runs at once now, and never
  // fewer than SLOTS.least: how many this device takes from others at a
  // time, unless the app set that.
  concurrency () {
    let most = SLOTS.least
    for (const inst of this.instances.values()) if (!inst.layout && inst.state === 'ready') most = Math.max(most, this._slotsOf(inst))
    return most
  }

  // How short of memory the system says it is now ('normal', 'warn',
  // 'critical' or null), asked before this device takes a part of a split
  // or loads a model beside others.
  async memoryPressure () {
    return this.pressure ? this.pressure() : memoryPressure()
  }

  models () {
    const list = this.store?.list?.()
    if (!Array.isArray(list)) return []
    return list.filter((m) => typeof m?.id === 'string').map((m) => {
      const out = {}
      for (const key of MODEL_FIELDS) if (m[key] !== undefined) out[key] = m[key]
      const params = m.params ?? m.parameters
      if (Number.isSafeInteger(params) && params > 0 && params <= MAX_PARAMS) out.params = params
      // A vision projector beside it: it reads images, and the projector
      // loads with it.
      const projector = Array.isArray(m.extras) ? m.extras.find((x) => x?.kind === 'mmproj') : null
      if (projector && Number.isSafeInteger(projector.bytes) && projector.bytes > 0) {
        out.vision = true
        out.visionBytes = projector.bytes
      }
      return out
    })
  }

  // The layer plan, with the vision projector's memory among what the
  // device running it holds besides the blocks.
  modelPlan (id) {
    const plan = this.store?.plan?.(id) ?? null
    if (!plan) return null
    const extras = this.store?.get?.(id)?.extras
    const projector = Array.isArray(extras) ? extras.find((x) => x?.kind === 'mmproj') : null
    const need = projectorNeed(projector?.bytes)
    return need > 0 ? { ...plan, otherBytes: (plan.otherBytes || 0) + need } : plan
  }

  // Whether a model is a mixture of experts, or null when its plan is not
  // known.
  _moe (id) {
    const plan = this.modelPlan(id)
    return plan ? !!plan.experts : null
  }

  // Guessing ahead on or off, or which guessers (see the constructor). A
  // model loaded here starts again with the new setting once it has no
  // answer going; one that is answering finishes first. Returns the setting
  // as guessSetting gives it.
  configure ({ speculative } = {}) {
    if (speculative !== undefined) this.guessing = guessSetting(speculative)
    return { ...this.guessing, kinds: [...this.guessing.kinds] }
  }

  _guessKey () {
    const g = this.guessing
    return g.on ? (g.auto ? 'auto' : g.kinds.join(',')) : 'off'
  }

  /**
   * What this device can guess ahead with for a model, from its own store,
   * in the setting's order: [{ kind, bytes, tokenBytes, drafted, accepted,
   * id?, name? }]. bytes is the memory it takes beside the model, tokenBytes
   * what it reads per guess, and drafted and accepted the guesses it made
   * and had kept here before, with a cache for `contextLength` tokens.
   * Empty when guessing is off.
   * - mtp: the model's own prediction blocks, for an architecture llama.cpp
   *   runs them for;
   * - draft: the model on this device that reads the fewest bytes a token,
   *   at most a third of this one's, whose vocabulary is this one's
   *   (sameVocab);
   * - ngram: needs no model.
   */
  guesses (modelId, { contextLength = this.contextLength } = {}) {
    if (!this.guessing.on || typeof modelId !== 'string') return []
    const plan = this.store?.plan?.(modelId) ?? null
    if (!plan) return []
    const out = []
    for (const kind of this.guessing.kinds) {
      if (kind === 'mtp') {
        if (this.failedGuesses.has(`${modelId}:mtp:`)) continue
        if (plan.nextn > 0 && plan.nextnBytes > 0 && MTP_ARCHS.has(plan.arch)) {
          out.push({ kind, bytes: mtpNeed(plan, { contextLength }), tokenBytes: plan.nextnBytes + (plan.outputBytes || 0), ...this._kept(modelId, 'mtp') })
          continue
        }
        // Its DSpark guesser, when it came with one: its weights and a
        // little room for its own context.
        const dspark = this.store?.extraBytes?.(modelId, 'dspark') || 0
        if (dspark > 0) out.push({ kind, spec: 'dspark', bytes: Math.ceil(dspark * 1.05) + DSPARK_ROOM, tokenBytes: dspark, ...this._kept(modelId, 'mtp') })
      } else if (kind === 'draft') {
        const draft = this._draft(modelId, plan, contextLength)
        if (draft) out.push(draft)
      } else if (kind === 'ngram' && !this.failedGuesses.has(`${modelId}:ngram:`)) {
        out.push({ kind, bytes: NGRAM_BYTES, tokenBytes: 0, ...this._kept(modelId, 'ngram') })
      }
    }
    return out
  }

  _draft (modelId, plan, contextLength) {
    const reads = (p) => (Number.isFinite(p?.activeBytes) && p.activeBytes > 0 ? p.activeBytes : Number.isFinite(p?.totalBytes) ? p.totalBytes : 0)
    const target = reads(plan)
    let best = null
    for (const m of this.store?.list?.() || []) {
      if (typeof m?.id !== 'string' || m.id === modelId || this.failedGuesses.has(`${modelId}:draft:${m.id}`)) continue
      const p = this.store.plan?.(m.id)
      if (!p || p.complete === false || !sameVocab(plan.vocab, p.vocab)) continue
      const bytes = reads(p)
      if (!(bytes > 0) || bytes * DRAFT_SHARE > target) continue
      if (best && (bytes > best.tokenBytes || (bytes === best.tokenBytes && m.id > best.id))) continue
      best = { kind: 'draft', id: m.id, name: cleanAlias(m.name || m.id.slice(0, 12)), bytes: draftNeed(p, { contextLength }), tokenBytes: bytes }
    }
    return best ? { ...best, ...this._kept(modelId, 'draft', best.id) } : null
  }

  // The guesses made and kept here for a model with a guesser, recent runs
  // counting most.
  _kept (modelId, kind, draft = '') {
    const k = this.kept.get(`${modelId}:${kind}:${draft}`)
    return k ? { drafted: Math.round(k.drafted), accepted: Math.round(k.accepted) } : { drafted: 0, accepted: 0 }
  }

  _keep (modelId, guess, drafted, accepted) {
    if (!(drafted > 0) || !(accepted >= 0) || accepted > drafted) return
    const key = `${modelId}:${guess.kind}:${guess.id || ''}`
    const old = this.kept.get(key) || { drafted: 0, accepted: 0 }
    this.kept.delete(key)
    this.kept.set(key, { drafted: old.drafted * 0.8 + drafted, accepted: old.accepted * 0.8 + accepted })
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value)
  }

  // How a new llama-server for `inst` guesses ahead: as its plan said
  // (inst.wanted: the mesh counted the memory), not at all (null), or as
  // this device's memory and speed say now when no plan said. Returns
  // { kind, ngram, id?, name?, draft? } or null. The prediction blocks are
  // the model's last, so a pipeline head guesses with them only when it
  // runs the last blocks, on its GPU.
  async _guess (inst, plan, { gpu = null } = {}) {
    if (!this.guessing.on || inst.wanted === null || !plan) return null
    let split = null
    let head = 0
    if (inst.layout) ({ split, head } = checkLayout(inst.layout, plan.blockCount ?? null))
    const last = !inst.layout || (!!gpu && head === split.length - 1)
    const mtpHere = last && (!inst.layout || split[head] >= (plan.nextn || 0))
    const candidates = this.guesses(inst.model).filter((c) => c.kind !== 'mtp' || mtpHere)
    if (candidates.length === 0) return null
    let chosen = null
    if (inst.wanted) {
      const ngram = candidates.some((c) => c.kind === 'ngram') && inst.wanted.ngram !== false
      if (inst.wanted.kind === 'ngram') chosen = ngram ? { kind: 'ngram', ngram: true } : null
      else {
        const c = candidates.find((x) => x.kind === inst.wanted.kind && (x.kind !== 'draft' || x.id === inst.wanted.id))
        chosen = c ? { kind: c.kind, ngram, ...(c.id ? { id: c.id, name: c.name } : {}), ...(c.spec ? { spec: c.spec } : {}) } : (ngram ? { kind: 'ngram', ngram: true } : null)
      }
    } else {
      const caps = await this.capabilities({ fresh: true })
      const fast = inst.budget ? Math.min(caps.memory.usable, inst.budget.memory) : caps.memory.usable
      const start = inst.layout ? sum(split.slice(0, head)) : 0
      const share = inst.layout ? split[head] : plan.blockCount
      const held = inst.placed ? inst.placed.bytes.fast : placeExperts(plan, { start, end: start + share, last, contextLength: this.contextLength, fast: Infinity, gpu: !!gpu || !inst.layout }).bytes.fast
      const gbps = Math.max(1, caps.compute || 1)
      chosen = chooseGuess(candidates, {
        room: fast - held,
        tokenMs: (plan.activeBytes || plan.totalBytes || 0) / (gbps * 1e6),
        msPerByte: 1 / (gbps * 1e6),
        recurrent: !!plan.recurrent,
        pipeline: !!inst.layout,
        auto: this.guessing.auto
      })
    }
    if (chosen?.kind === 'draft') {
      const file = await this.store?.path?.(chosen.id)
      if (!file) return chosen.ngram ? { kind: 'ngram', ngram: true } : null
      chosen.draft = file
    }
    if (chosen?.spec === 'dspark') {
      const file = this.store?.extraPath?.(inst.model, 'dspark')
      if (!file) return chosen.ngram ? { kind: 'ngram', ngram: true } : null
      chosen.draft = file
    }
    return chosen
  }

  // Where this device keeps the experts of the blocks it runs, from its
  // memory now (layers.placeExperts), or null for a dense model and for one
  // that does not fit even so: llama.cpp is then left to try.
  async _place (plan, layout, budget = null) {
    if (!plan || !hasExperts(plan, { contextLength: this.contextLength })) return null
    const caps = await this.capabilities({ fresh: true })
    const fast = budget ? Math.min(caps.memory.usable, budget.memory) : caps.memory.usable
    const ram = budget ? Math.min(caps.memory.ram || 0, budget.ram) : caps.memory.ram
    const n = plan.blockCount
    let gpu = caps.devices.some((d) => d.kind === 'gpu')
    let start = 0
    let end = n
    let last = true
    if (layout) {
      const { split, head } = checkLayout(layout, n)
      // A GPU head runs the last blocks, a CPU head the first, on its CPU.
      if (head === split.length - 1) {
        start = n - split[head]
      } else {
        end = split[head]
        last = false
        gpu = false
      }
    }
    const placed = placeExperts(plan, {
      start,
      end,
      last,
      contextLength: this.contextLength,
      reserve: reserveFor(fast),
      fast,
      ram,
      storage: true,
      gpu,
      cache: !layout && gpu && !caps.memory.unified
    })
    return placed.ok ? { ...placed, compute: caps.compute } : null
  }

  // How fast the disk gave up experts in a run that read them from it: the
  // bytes a token read from disk over the time a token took, less what the
  // rest took as the scheduler counts it. Only runs here alone count; a
  // pipeline's tokens also wait on the network, and guesses kept make a
  // token take less than one pass.
  _learn (inst, final) {
    const placed = inst.placed
    const disk = placed?.active?.storage
    if (inst.layout || inst.guess || !(disk > 0)) return
    if (inst.placement !== undefined && JSON.stringify(inst.placement) !== JSON.stringify(placed.placement)) return
    const tps = final?.timings?.predicted_per_second
    const n = final?.timings?.predicted_n ?? final?.usage?.completion_tokens
    if (!(tps > 0) || !(n >= LEARN_TOKENS)) return
    const ms = 1000 / tps
    const rest = placed.active.fast / (Math.max(1, placed.compute) * 1e6) + placed.active.ram / (RAM_COMPUTE * 1e6)
    const seen = Math.min(1000, Math.max(0.01, disk / (Math.max(ms * 0.1, ms - rest) * 1e6)))
    this.readSpeed = this.readSpeed ? this.readSpeed * 0.7 + seen * 0.3 : seen
    this.log(`llama.cpp: experts came off the disk at ${seen.toFixed(2)} GB/s`)
  }

  // The RPC protocol version a stage speaks, by port or '127.0.0.1:port'.
  probeRpc (endpoint) {
    return probeRpc(endpoint, { timeout: this.probeTimeout })
  }

  // The instances running now, for status pages and tests.
  running () {
    return [...this.instances.values()].map((inst) => ({
      model: inst.model,
      key: inst.key,
      state: inst.state,
      port: inst.port,
      pid: inst.child?.pid ?? null,
      active: inst.streams + inst.waiting,
      // Requests it runs at once, null before it starts.
      slots: inst.slots ?? null,
      // How it guesses ahead: 'mtp', 'draft', 'ngram' or null.
      guess: inst.guess?.kind ?? null
    }))
  }

  // What llama-server printed last for an instance, running or stopped.
  logs (modelId, key = 'local') {
    const id = modelId + ':' + key
    return (this.instances.get(id)?.ring || this.recent.get(id))?.lines() || []
  }

  // Run a chat or completion. Yields { delta } and returns { done: true,
  // finish_reason, usage, timings }. layout null runs on this device alone,
  // a layout makes this device the head of that pipeline. `placement` says
  // where a mixture of experts keeps its experts when it runs here alone (a
  // layout carries its own); left out, the engine places them itself from
  // this device's memory, and a model that fits in it gets no flags at all.
  //
  // A run that has to wait, for room to load its model or for room in the
  // context of one that is loaded, yields { waiting: { reason: 'memory',
  // ahead } } (ahead: runs before it in that line) and, once it stops
  // waiting, { waiting: false }. `timeout` (ms) bounds the wait, which then
  // ends with ERR_TIMEOUT; the run itself is not bounded by it.
  async * run (modelId, request = {}, options = {}) {
    const seen = { inst: null, token: false }
    try {
      return yield * this._run(modelId, request, options, seen)
    } catch (err) {
      // Its llama-server got stuck and was stopped before any token of
      // this run came: once, it goes on on a new one.
      if (!seen.inst?.stuck || seen.token || options?.signal?.aborted || this.closed) throw err
      this.log('llama.cpp: a run that waited on it goes on on a new llama-server')
      return yield * this._run(modelId, request, options, { inst: null, token: false })
    }
  }

  async * _run (modelId, request, { signal = null, layout = null, placement, budget = null, timeout = 0, evict = true, guess } = {}, seen) {
    await abortable(this.ready(), signal)
    if (this.closed) throw closedError()
    const kind = request?.kind === 'completion' ? 'completion' : 'chat'
    const body = request?.body && typeof request.body === 'object' ? request.body : {}
    const wait = waitSignal(signal, timeout)
    let inst = null
    let streaming = false
    let held = 0
    try {
      inst = this._instance(modelId, layout, placement, budget, null, guess)
      if (inst) inst.waiting++
      else inst = yield * this._takeRoom(modelId, placement, budget, wait.signal, evict, guess)
      seen.inst = inst
      await abortable(inst.ready, signal)
      held = yield * this._contextRoom(inst, reservation(kind, body, inst.context), wait.signal)
      wait.clear()
      inst.waiting--
      inst.streams++
      streaming = true
      inst.lastUsed = Date.now()
      inst.used = ++this.uses
      const final = yield * this._stream(inst, kind, body, signal, seen)
      this._learn(inst, final)
      // How the guesses went, from llama-server's own count.
      if (inst.guess) {
        const drafted = tokenCount(final.timings?.draft_n)
        const accepted = Math.min(drafted, tokenCount(final.timings?.draft_n_accepted))
        final.guesses = { kind: inst.guess.kind, drafted, accepted }
        this._keep(inst.model, inst.guess, drafted, accepted)
      }
      return final
    } finally {
      wait.clear()
      if (inst) {
        if (held) this._free(inst, held)
        if (streaming) inst.streams--
        else inst.waiting--
        inst.lastUsed = Date.now()
        inst.used = ++this.uses
      }
      // It may have been what a run in line waits for.
      this._pump()
    }
  }

  // Waits in line for room to load a model, and takes the instance once there
  // is some, counted as waiting on it.
  async * _takeRoom (modelId, placement, budget, signal, evict = true, guess = undefined) {
    const w = { modelId, placement, budget, inst: null, settle: null, evict, guess }
    const place = new Promise((resolve, reject) => { w.settle = { resolve, reject } })
    place.catch(() => {})
    this.line.push(w)
    this._pump()
    let handed = false
    try {
      // Memory may come free for reasons of its own (another app closed):
      // the line is looked at again each time the run says it still waits.
      const inst = yield * this._hold(place, () => this.line.indexOf(w), signal, () => this._pump())
      handed = true
      return inst
    } finally {
      if (!handed) {
        const at = this.line.indexOf(w)
        if (at !== -1) {
          this.line.splice(at, 1)
          this._moved()
        }
        // Room it was given and never used goes to the next one.
        if (w.inst) w.inst.waiting--
        this._pump()
      }
    }
  }

  // Waits until `tokens` of the instance's shared context and one of its
  // slots are free, in the order requests came, and takes them. See
  // reservation(). While every slot answers another request it waits
  // 'busy': llama-server would only hold it, with nothing to say so.
  async * _contextRoom (inst, tokens, signal) {
    inst.reserved ??= 0
    inst.admitted ??= 0
    inst.queue ??= []
    if (signal?.aborted) throw abortError(signal)
    if (inst.queue.length === 0 && this._fits(inst, tokens)) {
      inst.reserved += tokens
      inst.admitted++
      return tokens
    }
    const waiter = { tokens, granted: false, settle: null }
    const place = new Promise((resolve, reject) => { waiter.settle = { resolve, reject } })
    place.catch(() => {})
    inst.queue.push(waiter)
    let handed = false
    try {
      const reason = () => (inst.admitted >= this._slotsOf(inst) ? 'busy' : 'memory')
      yield * this._hold(place, () => inst.queue.indexOf(waiter), signal, null, reason)
      handed = true
      return tokens
    } finally {
      if (!handed) {
        if (waiter.granted) {
          this._free(inst, tokens)
        } else {
          const at = inst.queue.indexOf(waiter)
          if (at !== -1) inst.queue.splice(at, 1)
          // A large request leaving the head of the line can let others in.
          this._admit(inst)
          this._moved()
        }
      }
    }
  }

  // Waits for `place` in a line and returns what it gives, saying so while
  // it waits: { waiting: { reason, ahead } } once past WAIT_GRACE, again
  // when `ahead()` or `reason()` changes and every WAIT_PING ms (each time
  // after calling `tick`), then { waiting: false }.
  async * _hold (place, ahead, signal, tick = null, reason = () => 'memory') {
    const state = { done: false, value: undefined, error: null }
    place.then((value) => { state.done = true; state.value = value }, (err) => { state.done = true; state.error = err })
    let told = null
    let why = null
    let at = 0
    // A line that moved while the caller read the last event is looked at
    // again at once.
    let seen = this.moves
    for (let first = true; ; first = false) {
      await this._nap(place, signal, first ? WAIT_GRACE : this.moves !== seen ? 0 : WAIT_PING)
      seen = this.moves
      if (state.done) break
      if (signal?.aborted) throw abortError(signal)
      const due = Date.now() - at >= WAIT_PING - 50
      if (due && !first) tick?.()
      const n = Math.max(0, ahead())
      const r = reason()
      if (n !== told || r !== why || due) {
        told = n
        why = r
        at = Date.now()
        yield { waiting: { reason: r, ahead: n } }
      }
    }
    if (state.error) throw state.error
    if (told !== null) yield { waiting: false }
    return state.value
  }

  // Resolves when `place` settles, the signal stops, a line moves or `ms`
  // pass, whichever comes first.
  _nap (place, signal, ms) {
    if (signal?.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      let timer = null
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        this.movers.delete(done)
        resolve()
      }
      timer = setTimeout(done, ms)
      signal?.addEventListener('abort', done, { once: true })
      this.movers.add(done)
      place.then(done, done)
    })
  }

  _moved () {
    this.moves++
    for (const wake of [...this.movers]) wake()
  }

  _fits (inst, tokens) {
    if ((inst.admitted || 0) >= this._slotsOf(inst)) return false
    return inst.reserved === 0 || inst.reserved + tokens <= inst.context
  }

  _free (inst, tokens) {
    inst.reserved = Math.max(0, (inst.reserved || 0) - tokens)
    inst.admitted = Math.max(0, (inst.admitted || 0) - 1)
    this._admit(inst)
  }

  _admit (inst) {
    let moved = false
    while (inst.queue?.length && this._fits(inst, inst.queue[0].tokens)) {
      const waiter = inst.queue.shift()
      waiter.granted = true
      inst.reserved += waiter.tokens
      inst.admitted = (inst.admitted || 0) + 1
      waiter.settle.resolve(waiter.tokens)
      moved = true
    }
    if (moved) this._moved()
  }

  // A model removed from the store: every instance of it stops. Its files
  // are deleted, but a process that holds one open keeps its disk space
  // taken, gigabytes of it, until it exits.
  forget (modelId) {
    if (typeof modelId !== 'string' || !modelId) return Promise.resolve()
    const stops = [...this.instances.values()].filter((inst) => inst.model === modelId).map((inst) => this._stop(inst))
    return Promise.allSettled(stops).then(() => {})
  }

  // Stop a pipeline instance (or the local one with key 'local'). now: kill
  // it at once, for a pipeline that already failed: llama-server waits on a
  // stage that will not answer and would only be killed after KILL_GRACE.
  release (modelId, key, { now = false } = {}) {
    const inst = this.instances.get(modelId + ':' + key)
    if (inst) return this._stop(inst, { now })
    // Already stopping: a later `now` still cuts the wait short.
    const stopping = now ? [...this.stopping].find((i) => i.id === modelId + ':' + key) : null
    if (stopping) return this._stop(stopping, { now })
    return Promise.resolve()
  }

  // `budget` ({ memory, ram } in bytes) caps the memory a new instance
  // places experts in: another device's request stays within what the
  // person lends. One already running is shared as it is.
  //
  // A model loaded here already, and a pipeline head, need no room. Neither
  // does a model when nothing else is loaded and no run waits for room. Any
  // other returns null unless `room` (the stops _makeRoom made for it) is
  // given: it waits in line for room.
  //
  // `guess` is how a new instance guesses ahead, as the run's plan said
  // ({ kind, id, ngram }), not at all (null), or as this device decides
  // when it starts (undefined). One running already keeps how it guesses.
  _instance (modelId, layout, placement, budget = null, room = null, guess = undefined) {
    if (typeof modelId !== 'string' || !modelId) throw new MeshError('No model given', 'ERR_NO_MODEL')
    const moe = this._moe(modelId)
    let own
    if (layout) {
      // 'local' names the instance that runs on this device alone.
      if (typeof layout.key !== 'string' || !layout.key || layout.key === 'local') throw new MeshError('A pipeline layout needs a key of its own', 'ERR_BAD_LAYOUT')
      // The shape now; whether it covers the model once the plan is read.
      own = checkLayout(layout, null, { moe }).placement ?? (layout.placement === undefined ? undefined : null)
    } else {
      own = placement === undefined ? undefined : checkPlacement(placement, { moe, minCache: minExpertCache(this.modelPlan(modelId)) })
    }
    const key = layout ? layout.key : 'local'
    const id = modelId + ':' + key
    // A placement left out takes whatever runs now; one given must match.
    const signature = layout
      ? JSON.stringify([layout.rpc, layout.split, layout.head, own === undefined ? 'auto' : own])
      : own === undefined ? null : 'local:' + JSON.stringify(own)
    let inst = this.instances.get(id)
    const evicted = []
    // The same key with other stages is a new pipeline. The old head lets go
    // of its stages first: each one serves a single head at a time.
    if (inst && signature !== null && inst.signature !== signature) {
      evicted.push(this._stop(inst))
      inst = null
    }
    // Its vision projector came after it started: it starts again with it,
    // so it reads images.
    if (inst && !layout && inst.mmproj === false && this.store?.extraPath?.(modelId, 'mmproj')) {
      evicted.push(this._stop(inst))
      inst = null
    }
    // Guessing was turned on or off since it started: it starts again with
    // the setting, once no answer is going on it.
    const guessKey = this._guessKey()
    if (inst && inst.guessKey !== guessKey && inst.streams + inst.waiting === 0) {
      evicted.push(this._stop(inst))
      inst = null
    }
    if (inst) return inst

    // Before a loaded model is stopped to make room for one that is not here.
    if (!this.models().some((m) => m.id === modelId)) throw new MeshError('This device does not have that model', 'ERR_NO_MODEL')
    // A model that takes the place of its own older instance needs no more
    // room than that one had.
    if (!layout && evicted.length === 0) {
      if (room) evicted.push(...room)
      else if (this.line.length > 0 || this._local().length > 0) return null
    }
    // A model still being let go holds its memory until it exits.
    if (!layout) for (const old of this.stopping) if (!old.layout && !old.finished) evicted.push(old.stopped)
    let markStopped
    inst = {
      id,
      model: modelId,
      key,
      layout,
      signature: signature ?? 'local:auto',
      // Where the experts go: as given, or undefined for the engine to say.
      placement: own,
      budget: cleanBudget(budget),
      // What the engine worked out for this device, for learning the disk.
      placed: null,
      // How it guesses ahead: what the run's plan said, the setting it
      // started under, and what it runs with ({ kind, ngram, id?, name? }).
      wanted: cleanWanted(guess),
      guessKey,
      guess: null,
      // Requests it runs at once and the context they share, decided when
      // it starts (_slots), and the bytes slots past the least take.
      slots: null,
      context: this.contextLength,
      extra: 0,
      n: ++this.counter,
      state: 'starting',
      child: null,
      port: null,
      apiKey: null,
      keyFile: null,
      ring: new Ring(),
      exit: null,
      exited: null,
      stopping: false,
      finished: false,
      stopped: new Promise((resolve) => { markStopped = resolve }),
      markStopped,
      waiting: 0,
      streams: 0,
      lastUsed: Date.now(),
      used: ++this.uses,
      // For the watchdog: the streams on it now, when it last showed it
      // works, a run stopped since then, its /slots request, how long it
      // may take to load the model again after it slept, and until when.
      live: new Set(),
      beat: 0,
      cancelled: null,
      probe: null,
      stuck: false,
      idleSince: Date.now(),
      loadMs: MIN_START_TIMEOUT,
      wakeUntil: 0
    }
    this.instances.set(id, inst)
    this.emit('instance', { model: modelId, key, state: 'starting' })
    inst.ready = this._start(inst, evicted)
    // By now any process it started has exited.
    inst.ready.catch((err) => {
      this._finish(inst, inst.stopping ? null : err.message)
      // A stop that came while the key was being written finished first.
      dropKey(inst)
    })
    return inst
  }

  // An instance is over: it stopped, crashed or never started. Runs once.
  _finish (inst, error = null) {
    if (inst.finished) return
    inst.finished = true
    inst.state = error ? 'crashed' : 'stopped'
    if (this.instances.get(inst.id) === inst) this.instances.delete(inst.id)
    inst.probe?.destroy()
    inst.probe = null
    dropKey(inst)
    this._remember(inst)
    if (error) this.log(`llama.cpp: ${error}`)
    this.emit('instance', { model: inst.model, key: inst.key, state: inst.state, ...(error ? { error } : {}) })
    // Runs waiting for room in its context have nothing to wait for now.
    const queue = inst.queue || []
    inst.queue = []
    for (const waiter of queue) waiter.settle.reject(inst.stuck ? stuckError() : error ? new MeshError(`llama.cpp stopped: ${error}`, 'ERR_ENGINE_CRASHED') : new MeshError('The model was unloaded', 'ERR_CLOSED'))
    inst.markStopped()
    // Its memory is free: a run in line may load its model now.
    this._pump()
  }

  // Models loaded here to run alone, starting ones included.
  _local () {
    return [...this.instances.values()].filter((i) => !i.layout)
  }

  // Gives room to the runs in line, first come first served, while there is
  // room for the model of the first one. A run whose model was loaded
  // meanwhile joins it. Returns the pass under way.
  _pump () {
    if (this.closed || this.line.length === 0) return this.pumping || Promise.resolve()
    if (this.pumping) {
      this.pumpAgain = true
      return this.pumping
    }
    this.pumping = this._pumpLine().catch((err) => this.log(`llama.cpp: ${err.message}`)).finally(() => {
      this.pumping = null
      if (this.pumpAgain) {
        this.pumpAgain = false
        this._pump()
      }
    })
    return this.pumping
  }

  async _pumpLine () {
    while (!this.closed && this.line.length > 0) {
      const w = this.line[0]
      let inst
      try {
        inst = this._instance(w.modelId, null, w.placement, w.budget, null, w.guess)
        if (!inst) {
          // Memory is read only when the model might load beside others.
          const facts = this.maxLoaded > 1 && this._local().length > 0 ? await this._facts() : null
          // It left the line while memory was read.
          if (this.line[0] !== w || this.closed) continue
          inst = this._instance(w.modelId, null, w.placement, w.budget, null, w.guess)
          if (!inst) {
            const room = this._makeRoom(w.modelId, facts, w.evict, w.guess)
            // One that may stop no model waits for none either.
            if (!room && !w.evict) throw new MeshError('This device is busy', 'ERR_BUSY')
            if (!room) return
            inst = this._instance(w.modelId, null, w.placement, w.budget, room, w.guess)
          }
        }
      } catch (err) {
        // Its model went, or its placement does not fit the model: the run
        // fails, and the next one in line is looked at.
        this.line.shift()
        w.settle.reject(err)
        this._moved()
        continue
      }
      this.line.shift()
      inst.waiting++
      w.inst = inst
      w.settle.resolve(inst)
      this._moved()
    }
  }

  // Room for another model here: what stops to make it, or null when there
  // is none yet. The new one loads beside the models loaded here when memory
  // clearly holds it (_beside); otherwise the ones that are not answering go,
  // least recently used first, until it does, or until it loads alone. A
  // model that is answering is never stopped for another, and the new one
  // waits for it instead. evict false stops none: there is room beside the
  // others or none. guess: how the new one guesses ahead, as for _instance.
  _makeRoom (modelId, facts, evict = true, guess = undefined) {
    const local = this._local()
    const idle = evict ? local.filter((i) => i.waiting + i.streams === 0).sort((a, b) => a.lastUsed - b.lastUsed || a.used - b.used) : []
    let keep = local
    while (keep.length > 0 && !(keep.length < this.maxLoaded && this._beside(modelId, keep, facts, guess))) {
      const next = idle.shift()
      if (!next) return null
      keep = keep.filter((i) => i !== next)
    }
    return local.filter((i) => !keep.includes(i)).map((i) => this._stop(i))
  }

  // Whether a model may load beside the ones in `keep`, which stay loaded.
  // Only when memory clearly holds it, so this device never swaps or runs
  // out of memory for it. All of these must hold:
  // - no pipeline runs here, as its head or as a stage: what they hold is not
  //   known here;
  // - the memory the planner says each model needs at this context length
  //   (layers.memoryNeed), with what each guesses ahead with (a draft model,
  //   say) and its slots past the least, for the ones loaded, the ones
  //   still being let go and the new one, adds up to no more than the
  //   memory llama.cpp can use here (capabilities().memory.usable);
  // - the RAM free now holds the new one with KEEP_FREE to spare;
  // - the system does not say memory is short.
  _beside (modelId, keep, facts, guess = undefined) {
    if (!facts) return false
    if (this.stage || [...this.instances.values(), ...this.stopping].some((i) => i.layout)) return false
    const model = this._need(modelId)
    if (!model) return false
    const need = model + this._guessBytes(modelId, guess)
    if (!(this._held(keep) + need <= facts.usable)) return false
    if (!(facts.free >= need + KEEP_FREE)) return false
    return facts.pressure !== 'warn' && facts.pressure !== 'critical'
  }

  // Bytes the instances in `keep` and those still being let go hold, as
  // _beside counts them, or NaN when one's need is not known.
  _held (keep) {
    let held = 0
    for (const inst of [...keep, ...[...this.stopping].filter((i) => !i.finished)]) {
      const n = this._need(inst.model)
      if (!n) return NaN
      held += n + (inst.guess?.bytes || 0) + inst.extra
    }
    return held
  }

  // Memory a model takes to guess ahead beside it: what its plan said, or,
  // before it starts, the most its guessers could take. contextLength: the
  // context the guesser keeps a cache for.
  _guessBytes (modelId, guess, contextLength = this.contextLength) {
    if (guess === null) return 0
    const all = this.guesses(modelId, { contextLength })
    const ngram = all.find((c) => c.kind === 'ngram')?.bytes || 0
    if (guess) {
      const c = all.find((x) => x.kind === guess.kind && x.kind !== 'ngram' && (x.kind !== 'draft' || x.id === guess.id))
      return (c ? c.bytes : 0) + (guess.ngram || guess.kind === 'ngram' ? ngram : 0)
    }
    return Math.max(0, ...all.filter((c) => c.kind !== 'ngram').map((c) => c.bytes)) + ngram
  }

  // Bytes a model takes loaded here alone, as the planner counts them, or
  // null when that is not known.
  _need (modelId) {
    const plan = this.modelPlan(modelId)
    if (!plan || !Number.isInteger(plan.blockCount)) return null
    const need = Math.max(memoryNeed(plan, { contextLength: this.contextLength }).total, plan.totalBytes || 0)
    return Number.isFinite(need) && need > 0 ? need : null
  }

  // The slots of a new llama-server, the context they share and the bytes
  // the slots past the least take (see chooseSlots): as the app set them
  // (parallel); the least for a pipeline head, whose stages keep their
  // blocks' cache for the context the plan counted, and for a model with
  // experts out of fast memory, which has no room to spare; else from the
  // memory free now beside the other models here, and within what another
  // device's request may use (budget).
  async _slots (inst, plan, placement, guess) {
    const least = { slots: this.parallel || SLOTS.least, context: this.contextLength, extra: 0 }
    if (this.parallel || inst.layout || placement || !Number.isInteger(plan?.blockCount)) return least
    const facts = await this._facts()
    if (!facts) return least
    const others = this._held(this._local().filter((i) => i !== inst))
    const room = Math.min(facts.usable - others, facts.free - KEEP_FREE, inst.budget?.memory ?? Infinity)
    const need = (slots, context) => Math.max(memoryNeed(plan, { contextLength: context, sequences: Math.max(slots, PLAN.sequences) }).total, plan.totalBytes || 0) +
      this._guessBytes(inst.model, guess, context) + slots * (plan.stateBytes || 0)
    return chooseSlots({ contextLength: this.contextLength, room, need, pressure: facts.pressure })
  }

  // The file of weight hashes a pipeline head's llama-server reads in place
  // of hashing every tensor it sends a stage (hints.js), when its llama.cpp
  // reads one: ready, or null while it is made in the background, on half
  // the cores, for the next start. A stage taking over a part then waits
  // for its own cache, not for the head to hash a model it hashed before.
  async _hashes (modelId, alias) {
    if (!this.bins || this.closed) return null
    if (!(await this._takesHints())) return null
    const files = this.store?.files?.(modelId)
    if (!Array.isArray(files) || files.length === 0) return null
    const dir = path.join(this.cacheDir, 'hashes')
    const ready = await readyHints(files, dir)
    if (ready || this.hashing.has(modelId) || this.closed) return ready
    const cores = Math.max(1, os.availableParallelism?.() ?? os.cpus().length)
    // One model at a time: each takes half the cores and reads all of a
    // model's files.
    const job = (this.hashQueue || Promise.resolve()).then(() => {
      if (this.closed) return
      this.log(`llama.cpp: hashing the weights of ${alias} for splits, in the background`)
      return makeHints({ files, dir, parallel: Math.min(HINTS.parallel, Math.max(1, Math.floor(cores / 2))), signal: this.controller.signal })
        .then((made) => this.log(`llama.cpp: hashed the weights of ${alias} for splits: ${made.tensors} tensors, ${(made.bytes / GiB).toFixed(1)} GiB in ${(made.ms / 1000).toFixed(0)} s`))
    }).catch((err) => {
      if (!this.closed) this.log(`llama.cpp: could not hash the weights of ${alias} (${err.message}); its head hashes them as it loads`)
    }).finally(() => this.hashing.delete(modelId))
    this.hashQueue = job
    this.hashing.set(modelId, job)
    return null
  }

  // At start, the weight hashes of the models too big for this device's
  // largest graphics card, which run here only split or with experts in
  // RAM, so the first split of one does not wait for its head to hash it.
  // Whether this device's llama.cpp reads a file of weight hashes.
  _takesHints () {
    this.takesHashes ??= takesHints(path.dirname(this.bins.server)).then((yes) => {
      this.hintsTaken = yes === true
      return this.hintsTaken
    })
    return this.takesHashes
  }

  async _hashAhead () {
    if (!this.bins || !(await this._takesHints())) return
    const gpus = (await this._devices()).filter((d) => d.kind === 'gpu')
    if (gpus.length === 0) return
    const room = Math.max(...gpus.map((d) => d.memory || 0))
    for (const m of this.models()) {
      if (this.closed) return
      if (m.bytes > room) await this._hashes(m.id, cleanAlias(m.alias || m.name || m.id.slice(0, 16)))
    }
  }

  // Memory as it is now, for _beside, or null when it cannot be told.
  async _facts () {
    try {
      const [caps, pressure] = await Promise.all([this.capabilities({ fresh: true }), this.memoryPressure()])
      const usable = caps?.memory?.usable
      const free = caps?.memory?.free
      if (!Number.isFinite(usable) || !Number.isFinite(free)) return null
      return { usable, free, pressure }
    } catch {
      return null
    }
  }

  async _start (inst, evicted) {
    // A model being unloaded still holds its memory, and a replaced head its
    // stages, until it exits.
    await Promise.allSettled(evicted)
    const check = () => { if (inst.stopping || this.closed) throw new MeshError('Stopped before it was ready', 'ERR_CLOSED') }
    check()
    const entry = this.models().find((m) => m.id === inst.model) || null
    const file = await this.store?.path?.(inst.model)
    if (!file) throw new MeshError('This device does not have that model', 'ERR_NO_MODEL')
    // Its vision projector, so it reads images too.
    const mmproj = entry?.vision ? this.store?.extraPath?.(inst.model, 'mmproj') || null : null
    inst.mmproj = !!mmproj
    const plan = this.modelPlan(inst.model)
    const blockCount = Number.isInteger(plan?.blockCount) ? plan.blockCount : null
    // Asked before every start: the GPUs llama.cpp cannot use are known by
    // then, and a model alone names the devices it may use (_named).
    let devices = await this._devices()
    check()
    let named = inst.layout ? null : this._named(devices)
    let gpu = null
    if (inst.layout) {
      const { rpc, head, split } = checkLayout(inst.layout, blockCount)
      if (head === split.length - 1) {
        gpu = pickGpu(devices)?.id ?? null
        if (!gpu) throw new MeshError('This device has no GPU to end a pipeline with', 'ERR_BAD_LAYOUT')
      }
      // llama-server aborts at once on a stage it cannot reach, and hangs on
      // one that is busy, so each one is asked first. A stop meanwhile ends
      // the wait, and a stage that had not answered yet is not blamed for it.
      const probes = Promise.all(rpc.map((endpoint, i) => this._checkStage(endpoint, i)))
      await Promise.race([probes, inst.stopped]).catch((err) => { check(); throw err })
      check()
    }
    // Where a mixture of experts keeps its experts: as the caller said, or as
    // this device's memory allows now. Flags only for what leaves fast memory.
    inst.placed = await this._place(plan, inst.layout, inst.budget).catch(() => null)
    check()
    // One that did not fit here before is fitted by llama.cpp at once: each
    // start that runs out of memory loads for a minute or more first.
    if (inst.placement === undefined && !inst.layout && inst.placed?.placement && this.unfit.has(inst.model)) inst.placed = null
    let placement = inst.placement === undefined ? inst.placed?.placement ?? null : inst.placement
    // llama-server exits on a cache of experts without a GPU to keep it on.
    if (placement?.moeCacheMiB > 0 && !(await this._devices()).some((d) => d.kind === 'gpu')) throw new MeshError('A cache of experts needs a GPU', 'ERR_BAD_LAYOUT')
    if (placement) this.log(`llama.cpp: experts ${describePlacement(placement)}`)
    const bytes = entry?.bytes || plan?.totalBytes || 0
    // Loading reads the file, and a pipeline also sends layers to the stages.
    const timeout = Math.max(MIN_START_TIMEOUT, Math.ceil(bytes / ((inst.layout ? 10 : 50) * MiB)) * 1000)
    inst.loadMs = timeout
    const alias = cleanAlias(entry?.alias || entry?.name || inst.model.slice(0, 16))
    // How it guesses tokens ahead, if at all.
    let guess = await this._guess(inst, plan, { gpu }).catch((err) => {
      this.log(`llama.cpp: no guessing ahead for ${alias}: ${err.message}`)
      return null
    })
    check()
    // How many requests it runs at once, from the memory free now.
    Object.assign(inst, await this._slots(inst, plan, placement, guess).catch(() => ({})))
    check()
    // A head sends its stages weights by hashes made ahead (hints.js).
    inst.hashes = inst.layout ? await this._hashes(inst.model, alias).catch(() => null) : null
    check()
    // The guesser it could not start with, after which it starts without.
    let unguessed = null

    let refit = false
    // Whether it starts again without a GPU llama.cpp could not start on.
    let regpu = false
    for (let attempt = 1; ; attempt++) {
      const port = await freePort()
      check()
      inst.port = port
      inst.apiKey = randomBytes(32).toString('hex')
      inst.keyFile = path.join(this.runDir, `${process.pid}-${this.id}-${inst.n}.key`)
      await fsp.rm(inst.keyFile, { force: true })
      await fsp.writeFile(inst.keyFile, inst.apiKey + '\n', { mode: 0o600, flag: 'wx' })
      check()
      const args = serverArgs({
        model: file,
        port,
        keyFile: inst.keyFile,
        alias,
        contextLength: inst.context,
        parallel: this._slotsOf(inst),
        idleSleepSeconds: this.idleSleepSeconds,
        layout: inst.layout ? { ...inst.layout, placement } : null,
        placement: inst.layout ? null : placement,
        moe: this._moe(inst.model),
        gpu,
        blockCount,
        verbosity: this.verbosity,
        mmproj,
        guess,
        devices: named
      })
      this.log(`llama.cpp: starting ${alias}${inst.layout ? ` as a pipeline head over ${inst.layout.rpc.length} stage(s)` : ''}${inst.hashes ? ', weight hashes known' : ''}${inst.slots > SLOTS.least ? `, ${inst.slots} requests at once` : ''}${guess ? `, guessing ahead with ${describeGuess(guess)}` : ''} on port ${port}`)
      const started = Date.now()
      const mark = inst.ring.count
      this._spawnServer(inst, args)
      try {
        await this._waitHealthy(inst, timeout)
        check()
      } catch (err) {
        await this._kill(inst.child)
        // Someone took the port between picking it and binding it.
        if (!inst.stopping && !this.closed && attempt < 3 && inst.ring.has(/couldn't bind|address already in use/i, mark)) {
          inst.ring.push('-- trying another port --')
          continue
        }
        // llama.cpp could not start on a GPU (a backend that would not
        // start, not one out of memory): once, it starts without it, and the
        // device stops offering it. Experts placed for that GPU are placed
        // again by llama.cpp; a placement the caller gave stands.
        if (!inst.stopping && !this.closed && !inst.layout && !regpu) {
          const gpus = gpuFailure(inst.ring, mark, named ? devices.filter((d) => named.includes(d.id)) : devices)
          if (gpus.length) {
            regpu = true
            const reason = startFailure(inst.ring, mark)
            this._failGpus(gpus, reason)
            devices = await this._devices()
            check()
            named = this._named(devices)
            if (inst.placement === undefined) {
              placement = null
              inst.placed = null
            }
            this._gaveWay(gpus, reason, devices)
            inst.ring.push('-- trying again without that GPU --')
            continue
          }
        }
        // It ran out of memory with more slots than the least: once, it
        // starts again with the least, before anything else is blamed.
        if (!inst.stopping && !this.closed && !this.parallel && inst.slots > SLOTS.least && inst.ring.has(OUT_OF_MEMORY, mark)) {
          this.log(`llama.cpp: ${alias} had no memory for ${inst.slots} requests at once; it starts with ${SLOTS.least}`)
          Object.assign(inst, { slots: SLOTS.least, context: this.contextLength, extra: 0 })
          inst.ring.push('-- trying again with fewer requests at once --')
          continue
        }
        // It would not start with its guesser (a draft model that does not
        // fit, say): once, it starts without, and that guesser is not tried
        // for this model again unless that start fails too. N-gram lookup
        // takes no memory of its own: out of memory with it is the
        // placement's doing, and refitting comes first.
        const placementOom = placement && !inst.layout && inst.placement === undefined && !refit && inst.ring.has(OUT_OF_MEMORY, mark)
        if (!inst.stopping && !this.closed && guess && !unguessed && !(guess.kind === 'ngram' && placementOom)) {
          unguessed = guess
          guess = null
          inst.ring.push('-- trying again without guessing ahead --')
          this.log(`llama.cpp: ${alias} did not start with ${describeGuess(unguessed)}; it starts without guessing ahead`)
          continue
        }
        // The experts did not fit where this device placed them: its GPU had
        // less free than when it was measured. Once, llama.cpp then fits the
        // model itself. A placement the caller gave stands.
        if (!inst.stopping && !this.closed && !refit && placement && !inst.layout && inst.placement === undefined && inst.ring.has(OUT_OF_MEMORY, mark)) {
          refit = true
          placement = null
          inst.placed = null
          this.unfit.add(inst.model)
          inst.ring.push('-- trying again with llama.cpp fitting the model --')
          this.log('llama.cpp: the experts did not fit where they were placed; llama.cpp fits the model instead')
          continue
        }
        throw err
      }
      if (unguessed) this._failedGuess(inst.model, unguessed)
      // llama-server ends a start whose guesser it cannot make; one that
      // started says in /slots whether it guesses.
      if (guess && await this._guessing(inst) === false) {
        this.log(`llama.cpp: ${alias} started without ${describeGuess(guess)}`)
        this._failedGuess(inst.model, guess)
        if (guess.ngram && guess.kind !== 'ngram') this._failedGuess(inst.model, { kind: 'ngram' })
        guess = null
      }
      check()
      inst.guess = guess ? { kind: guess.kind, ngram: !!guess.ngram, bytes: this._guessBytes(inst.model, guess), ...(guess.id ? { id: guess.id, name: guess.name } : {}) } : null
      inst.state = 'ready'
      inst.idleSince = Date.now()
      this.log(`llama.cpp: ${alias} ready in ${((Date.now() - started) / 1000).toFixed(1)} s`)
      this.emit('instance', { model: inst.model, key: inst.key, state: 'ready' })
      return
    }
  }

  // Whether a llama-server that just started guesses ahead, as /slots says
  // of its slots: true, false, or null when it does not say (an older build,
  // or no answer in time), which leaves the guess as asked.
  _guessing (inst) {
    return new Promise((resolve) => {
      const req = http.get({ host: HOST, port: inst.port, path: '/slots', agent: false, timeout: SLOTS_TIMEOUT, headers: { Authorization: 'Bearer ' + inst.apiKey } }, async (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          return resolve(null)
        }
        let slots = null
        try { slots = JSON.parse(await readText(res, 64 * 1024)) } catch {}
        const said = Array.isArray(slots) ? slots.filter((s) => typeof s?.speculative === 'boolean') : []
        resolve(said.length ? said.some((s) => s.speculative) : null)
      })
      req.on('timeout', () => req.destroy())
      req.on('error', () => resolve(null))
    })
  }

  // A guesser llama-server would not start or run with, for this model.
  _failedGuess (modelId, guess) {
    if (guess.kind === 'mtp' || guess.kind === 'draft') this.failedGuesses.add(`${modelId}:${guess.kind}:${guess.kind === 'draft' ? guess.id || '' : ''}`)
    else if (guess.kind === 'ngram') this.failedGuesses.add(`${modelId}:ngram:`)
  }

  async _checkStage (endpoint, i) {
    let version
    try {
      version = await probeRpc(endpoint, { timeout: this.probeTimeout })
    } catch (err) {
      throw new MeshError(`Pipeline stage ${i + 1} did not answer: ${err.message}`, 'ERR_STAGE_UNREACHABLE', { endpoint })
    }
    if (version.major !== RPC_MAJOR || version.minor !== RPC_MINOR) {
      throw new MeshError(`Pipeline stage ${i + 1} speaks llama.cpp RPC ${version.major}.${version.minor}.${version.patch}, this device ${LLAMA_RPC}`, 'ERR_ENGINE_MISMATCH', { endpoint })
    }
  }

  _spawn (bin, args, ring, env = this.env) {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const exited = new Promise((resolve) => {
      let done = false
      const finish = (exit) => { if (!done) { done = true; resolve(exit) } }
      child.once('exit', (code, signal) => finish({ code, signal }))
      // A program that cannot start never exits.
      child.once('error', (err) => {
        ring.push(`${path.basename(bin)}: ${err.message}`)
        if (child.pid === undefined) finish({ code: null, signal: null, error: err })
      })
    })
    if (child.stdout) collect(child.stdout, ring)
    if (child.stderr) collect(child.stderr, ring)
    if (child.pid) {
      live.add(child)
      hookExit()
      this.children.set(child.pid, { child, bin })
      this._savePids()
    }
    exited.then(() => {
      live.delete(child)
      if (child.pid && this.children.get(child.pid)?.child === child) {
        this.children.delete(child.pid)
        this._savePids()
      }
    })
    child.exitedPromise = exited
    return { child, exited }
  }

  _spawnServer (inst, args) {
    // A pipeline head reads the weight hashes made for it (hints.js).
    const env = inst.hashes ? { ...this.env, [HINTS.env]: inst.hashes } : this.env
    const { child, exited } = this._spawn(this.bins.server, args, inst.ring, env)
    inst.child = child
    inst.exit = null
    inst.exited = exited
    exited.then((exit) => this._onServerExit(inst, child, exit))
  }

  _onServerExit (inst, child, exit) {
    if (inst.child !== child) return
    inst.exit = exit
    // While starting, _start decides: another port, or a failed start.
    if (inst.state === 'starting' && !inst.stopping) return
    const reason = inst.ring.reason()
    this._finish(inst, inst.stopping ? null : `llama-server stopped (${exit.signal || 'exit code ' + exit.code})${reason ? ': ' + reason : ''}`)
  }

  _remember (inst) {
    this.recent.delete(inst.id)
    this.recent.set(inst.id, inst.ring)
    if (this.recent.size > 16) this.recent.delete(this.recent.keys().next().value)
  }

  // Ready once /health says 200 and this child printed that it listens on
  // the port, so a stranger that grabbed the port first is never taken for it.
  async _waitHealthy (inst, timeout) {
    const deadline = Date.now() + timeout
    const listening = new RegExp(`listening on http://127\\.0\\.0\\.1:${inst.port}\\b`)
    // llama-server prints that line once the model is in, and /health says
    // 200 a few ms later: the line wakes the wait, so a model that loads in
    // 380 ms is ready then, not at the next poll.
    const line = inst.ring.next(listening)
    let seen = false
    line.promise.then(() => { seen = true })
    let healthySince = 0
    let delay = 50
    try {
      for (;;) {
        if (inst.stopping || this.closed) throw new MeshError('Stopped before it was ready', 'ERR_CLOSED')
        if (inst.exit) {
          const reason = inst.ring.reason()
          throw new MeshError(`llama-server could not start${reason ? ': ' + reason : ''}`, 'ERR_ENGINE_START')
        }
        const status = await this._health(inst.port)
        if (status === 200 && !inst.exit) {
          healthySince = healthySince || Date.now()
          // A build that words the line differently still gets in after 3 s.
          if (inst.ring.has(listening) || Date.now() - healthySince > 3000) return
        } else {
          healthySince = 0
        }
        if (Date.now() > deadline) throw new MeshError('llama.cpp took too long to load the model', 'ERR_TIMEOUT')
        const before = seen
        await Promise.race(seen ? [sleep(delay), inst.exited] : [sleep(delay), inst.exited, line.promise])
        delay = seen && !before ? 10 : Math.min(500, delay * 2)
      }
    } finally {
      line.cancel()
    }
  }

  _health (port) {
    return new Promise((resolve) => {
      const req = http.get({ host: HOST, port, path: '/health', agent: false, timeout: 2000 }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on('timeout', () => req.destroy())
      req.on('error', () => resolve(0))
    })
  }

  _post (inst, route, payload, signal) {
    return new Promise((resolve, reject) => {
      const data = jsonBody(payload)
      const req = http.request({
        host: HOST,
        port: inst.port,
        path: route,
        method: 'POST',
        agent: this.agent,
        signal: signal || undefined,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          Accept: 'text/event-stream',
          Authorization: 'Bearer ' + inst.apiKey
        }
      }, resolve)
      req.once('error', reject)
      req.end(data)
    })
  }

  async * _stream (inst, kind, body, signal, seen = null) {
    if (inst.exit || inst.stopping) throw await this._failure(inst, null, signal)
    const route = kind === 'completion' ? '/v1/completions' : '/v1/chat/completions'
    const payload = { ...body, stream: true, stream_options: { include_usage: true } }
    // For the watchdog. `answered`: llama-server finished with it, by its
    // end or an error of its own; otherwise it was stopped from here.
    const live = this._track(inst, kind, body)
    let answered = false
    try {
      // A chat's thinking goes out in its own field, whichever way the
      // model wrote it (lib/think.js).
      const thinking = kind === 'chat' ? new ThinkingStream({ open: await this._opensThinking(inst, body, signal) }) : null
      return yield * this._read(inst, kind, route, payload, signal, seen, live, () => { answered = true }, thinking)
    } finally {
      this._untrack(inst, live, answered)
    }
  }

  // Whether the prompt of this chat ends by opening a thinking block, which
  // the model fills before it answers (DeepSeek R1's template ends with
  // "<think>"). llama-server says: it writes the prompt of a one-line chat
  // with the chat's own template settings (/apply-template), once for each
  // way a chat sets thinking. A chat that ends with the assistant's own
  // message goes on from it, inside its thinking while it has no text yet.
  async _opensThinking (inst, body, signal) {
    const last = Array.isArray(body?.messages) ? body.messages.at(-1) : null
    if (last?.role === 'assistant') {
      const said = typeof last.content === 'string' ? last.content.trim() : Array.isArray(last.content) && last.content.length > 0
      return !said && typeof last.reasoning_content === 'string' && last.reasoning_content.length > 0
    }
    const settings = {}
    if (body?.chat_template_kwargs && typeof body.chat_template_kwargs === 'object') settings.chat_template_kwargs = body.chat_template_kwargs
    if (typeof body?.reasoning_effort === 'string') settings.reasoning_effort = body.reasoning_effort
    const key = JSON.stringify(settings)
    inst.opens ||= new Map()
    if (inst.opens.has(key)) return inst.opens.get(key)
    try {
      const reply = await this._json(inst, '/apply-template', { messages: [{ role: 'user', content: 'Hi' }], ...settings }, signal, TEMPLATE_TIMEOUT)
      // A llama-server with no such route keeps its thinking as it sends it.
      const open = reply.status === 200 && opensThinking(reply.body?.prompt)
      inst.opens.set(key, open)
      return open
    } catch {
      // Not kept: the next chat asks again.
      return false
    }
  }

  // One small JSON request to a llama-server: { status, body }.
  _json (inst, route, payload, signal, timeout) {
    return new Promise((resolve, reject) => {
      const data = jsonBody(payload)
      const req = http.request({
        host: HOST,
        port: inst.port,
        path: route,
        method: 'POST',
        agent: false,
        timeout,
        signal: signal || undefined,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + inst.apiKey }
      }, (res) => {
        readText(res, 256 * 1024).then((text) => {
          let body = null
          try { body = JSON.parse(text) } catch {}
          resolve({ status: res.statusCode, body })
        }, reject)
      })
      req.on('timeout', () => req.destroy(new Error('Timed out')))
      req.once('error', reject)
      req.end(data)
    })
  }

  async * _read (inst, kind, route, payload, signal, seen, live, answered, thinking = null) {
    let res
    try {
      res = await this._post(inst, route, payload, signal)
    } catch (err) {
      throw await this._failure(inst, err, signal)
    }
    if (res.statusCode !== 200) {
      answered()
      throw await httpError(res)
    }

    const parser = new SSEParser()
    const decoder = new TextDecoder()
    // When the caller last heard of this run, while its text is held.
    let told = 0
    let finish = null
    let usage
    let timings
    let done = false
    let failure = null
    try {
      for await (const chunk of res) {
        const events = parser.push(decoder.decode(chunk, { stream: true }))
        if (events.length) {
          inst.beat = Date.now()
          live.data = true
          live.first ||= inst.beat
          live.last = inst.beat
          live.events += events.length
        }
        for (const event of events) {
          if (event.data === '[DONE]') { done = true; break }
          let json
          try { json = JSON.parse(event.data) } catch { continue }
          if (event.event === 'error' || (json && json.error)) {
            failure = engineError(json?.error ?? json)
            break
          }
          if (json.usage) usage = json.usage
          if (json.timings) timings = json.timings
          for (const choice of Array.isArray(json.choices) ? json.choices : []) {
            if (choice?.finish_reason) finish = choice.finish_reason
            const said = kind === 'completion' ? textDelta(choice) : chatDelta(choice?.delta)
            // Nothing more once stopped, even what is already here.
            if (signal?.aborted) throw abortError(signal)
            // Text that may be thinking is held until it is known. The
            // caller hears now and then that the run goes on meanwhile.
            const delta = thinking && said ? thinking.push(said) : said
            if (delta) {
              if (seen) seen.token = true
              told = Date.now()
              // Text that was held goes out in pieces another device takes.
              for (const piece of thinking ? deltaPieces(delta) : [delta]) yield { delta: piece }
            } else if (said && Date.now() - told >= this.holdPing) {
              told = Date.now()
              yield { delta: {} }
            }
          }
        }
        if (done || failure) break
      }
    } catch (err) {
      if (err instanceof MeshError && err.code === 'ERR_ENGINE') throw err
      throw await this._failure(inst, err, signal)
    } finally {
      // Closing the connection early makes llama-server stop generating.
      res.destroy()
    }
    if (done || finish || failure) answered()
    if (failure) throw failure
    if (!done && !finish) throw await this._failure(inst, null, signal)
    // What was held of an answer that is now over.
    const held = thinking?.end(finish || 'stop')
    if (held && !signal?.aborted) {
      if (seen) seen.token = true
      for (const piece of deltaPieces(held)) yield { delta: piece }
    }
    return { done: true, finish_reason: finish || 'stop', usage, timings }
  }

  // A stream begins: what it may make llama-server work on in one step.
  _track (inst, kind, body) {
    const now = Date.now()
    // sent, first, last: when it went out, and its first and last events.
    const live = { prompt: promptTokens(kind, body) + TEMPLATE_TOKENS, data: false, sent: now, first: 0, last: 0, events: 0 }
    if (inst.live.size === 0 && !inst.cancelled) {
      // Quiet while it had nothing to do says nothing.
      inst.beat = now
      // It may have slept, and loads the model again first.
      if (this.idleSleepSeconds > 0 && now - inst.idleSince >= this.idleSleepSeconds * 1000) inst.wakeUntil = now + inst.loadMs
    }
    inst.live.add(live)
    this._watch()
    return live
  }

  // A stream is over. One stopped from here (the caller stopped, its time
  // ran out) leaves llama-server to drop it within a step.
  _untrack (inst, live, answered) {
    inst.live.delete(live)
    this._measure(inst, live)
    const now = Date.now()
    if (answered) {
      inst.beat = now
    } else if (!inst.exit && !inst.stopping && inst.state === 'ready') {
      inst.cancelled = { at: inst.cancelled?.at ?? now, prompt: (inst.cancelled?.prompt || 0) + (live.data ? 0 : live.prompt) }
      this._watch()
    }
    if (inst.live.size === 0) inst.idleSince = now
  }

  // Tokens a second this model showed here in a stream, stopped or not: its
  // prompt, as the watchdog guesses it, over the wait for the first event,
  // and the events after that over their time.
  _measure (inst, live) {
    if (inst.layout || !live.first) return
    const mix = (old, v) => old ? old * 0.7 + v * 0.3 : v
    const speed = { ...this.speeds.get(inst.model) }
    speed.prompt = mix(speed.prompt, live.prompt / (Math.max(1, live.first - live.sent) / 1000))
    if (live.events >= 3 && live.last > live.first) speed.tokens = mix(speed.tokens, (live.events - 1) / ((live.last - live.first) / 1000))
    this.speeds.set(inst.model, speed)
    if (this.speeds.size > 64) this.speeds.delete(this.speeds.keys().next().value)
  }

  _watch () {
    if (!this.watchdog || this.watchTimer || this.closed) return
    this.watchTimer = setInterval(() => this._look(), this.watchdog.every)
    this.watchTimer.unref?.()
  }

  // Each llama-server that has work or a run stopped on it, and has been
  // quiet a while: asked /slots, or stopped when it is stuck.
  _look () {
    const now = Date.now()
    let watching = false
    for (const inst of [...this.instances.values()]) {
      if (inst.layout || inst.state !== 'ready' || inst.stopping || inst.exit) continue
      if (inst.live.size === 0 && !inst.cancelled) continue
      watching = true
      const quiet = now - inst.beat
      if (quiet < this.watchdog.every) continue
      if (this._stuck(inst, now)) {
        inst.stuck = true
        this.log(`llama.cpp: llama-server showed no sign of work for ${Math.round(quiet / 1000)} s; stopping it`)
        this._stop(inst, { now: true })
        continue
      }
      if (!inst.probe) this._probe(inst)
    }
    if (!watching) {
      clearInterval(this.watchTimer)
      this.watchTimer = null
    }
  }

  // Whether llama-server has been quiet past its slowest step, STEPS times
  // over: a batch of the prompts it may still be reading, and a token of
  // each answer, at the speeds this model showed here (or slow ones).
  _stuck (inst, now) {
    let prompt = inst.cancelled?.prompt || 0
    let answers = 0
    for (const live of inst.live) {
      if (live.data) answers++
      else prompt += live.prompt
    }
    const speed = this.speeds.get(inst.model) || {}
    const step = Math.min(BATCH, prompt) / (speed.prompt || PROMPT_FLOOR) + Math.max(1, answers) / (speed.tokens || TOKEN_FLOOR)
    const slowest = STEPS * step * 1000 + (inst.beat < inst.wakeUntil ? inst.loadMs : 0)
    const quiet = now - inst.beat
    if (quiet > Math.max(this.watchdog.silent, slowest)) return true
    // A run stopped and nothing since: it may only finish its step.
    return !!inst.cancelled && inst.beat < inst.cancelled.at && now - inst.cancelled.at > this.watchdog.cancelled && quiet > slowest
  }

  // llama-server answers /slots between two steps, so an answer says it
  // works. One at a time: each one waits on that loop.
  _probe (inst) {
    const req = http.get({ host: HOST, port: inst.port, path: '/slots', agent: false, headers: { Authorization: 'Bearer ' + inst.apiKey } }, (res) => {
      res.resume()
      if (inst.probe === req) inst.probe = null
      // Anything but 200 comes from its HTTP threads, which says nothing of
      // the loop.
      if (res.statusCode !== 200) return
      inst.beat = Date.now()
      inst.cancelled = null
    })
    req.on('error', () => { if (inst.probe === req) inst.probe = null })
    inst.probe = req
  }

  // Why a stream broke: stopped by the caller, the process died, or neither.
  async _failure (inst, err, signal) {
    if (signal?.aborted) return abortError(signal)
    if (inst.stuck) return stuckError()
    const exited = inst.exit || (inst.exited && await Promise.race([inst.exited.then(() => true), sleep(CRASH_WAIT).then(() => false)]))
    if (exited) {
      if (inst.stopping) return new MeshError('The model was unloaded', 'ERR_CLOSED')
      const reason = inst.ring.reason()
      return new MeshError(`llama.cpp stopped while answering${reason ? ': ' + reason : ''}`, 'ERR_ENGINE_CRASHED')
    }
    return new MeshError(`The answer from llama.cpp broke off${err?.message ? ': ' + err.message : ''}`, 'ERR_ENGINE')
  }

  _stop (inst, { now = false } = {}) {
    if (inst.stopping) {
      if (now && inst.child && !inst.exit) this._kill(inst.child, { now })
      return inst.stopped
    }
    inst.stopping = true
    this.stopping.add(inst)
    inst.stopped.finally(() => this.stopping.delete(inst)).catch(() => {})
    if (this.instances.get(inst.id) === inst) this.instances.delete(inst.id)
    // The exit handler finishes a running process; _start gives up on its
    // own when it sees `stopping`.
    if (inst.child && !inst.exit) this._kill(inst.child, { now })
    else this._finish(inst)
    return inst.stopped
  }

  // SIGTERM, then SIGKILL if it is still there after 2 s. now: SIGKILL at
  // once. Neither leaves a crash report, which only an abort does.
  async _kill (child, { now = false } = {}) {
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.exitedPromise) return child?.exitedPromise
    if (now) {
      try { child.kill('SIGKILL') } catch {}
      return child.exitedPromise
    }
    try { child.kill('SIGTERM') } catch {}
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, KILL_GRACE)
    await child.exitedPromise
    clearTimeout(timer)
  }

  _savePids () {
    try {
      if (this.children.size === 0) {
        fs.rmSync(this.pidFile, { force: true })
        return
      }
      const children = [...this.children.values()].map(({ child, bin }) => ({ pid: child.pid, bin }))
      const tmp = this.pidFile.replace(/\.json$/, '.tmp')
      fs.writeFileSync(tmp, JSON.stringify({ owner: process.pid, children }), { mode: 0o600 })
      fs.renameSync(tmp, this.pidFile)
    } catch (err) {
      this.log(`llama.cpp: could not save the pidfile (${err.message})`)
    }
  }

  // Lend this device's memory: start ggml-rpc-server for one pipeline head.
  // Resolves to { port, stop(), logs() } once it answers.
  async startStage ({ budget = 0 } = {}) {
    await this.ready()
    if (this.closed) throw closedError()
    // llama.cpp's RPC server serves one head at a time.
    if (this.stage) throw new MeshError('This device already lends its memory to a pipeline', 'ERR_BUSY')
    const stage = { state: 'starting', port: null, child: null, exit: null, stopping: false, stopped: null, ring: new Ring(), budget: Number.isFinite(budget) && budget > 0 ? budget : 0, cacheTimer: null }
    this.stage = stage
    try {
      // Room for what this head sends, before it sends it.
      await this._pruneRpcCache(stage.budget)
      // Without -d, ggml-rpc-server takes every accelerator it finds, even
      // ones the device list missed: several devices behind one endpoint
      // shift the head's RPC numbering, and layers would land somewhere
      // other than the memory this device offered.
      let gpu = pickGpu(await this._devices(), budget)
      let regpu = false
      const check = () => { if (stage.stopping || this.closed) throw new MeshError('Stopped before it was ready', 'ERR_CLOSED') }
      for (let attempt = 1; ; attempt++) {
        check()
        const device = gpu?.id ?? 'CPU'
        const port = await freePort()
        // A close() while the port was picked would never see a server
        // started now.
        check()
        stage.port = port
        const mark = stage.ring.count
        const { child, exited } = this._spawn(this.bins.rpc, stageArgs({ port, device }), stage.ring)
        stage.child = child
        stage.exit = null
        exited.then((exit) => this._onStageExit(stage, child, exit))
        try {
          await this._waitStage(stage, mark)
          break
        } catch (err) {
          await this._kill(child)
          // Someone took the port between picking it and binding it.
          if (!stage.stopping && !this.closed && attempt < 3 && stage.ring.has(/Failed to create server socket/, mark)) continue
          // ggml-rpc-server takes no memory before it is ready, so one that
          // stopped by then on a GPU could not start on it: once, it starts
          // on the next GPU or the CPU, and the device stops offering it.
          if (!stage.stopping && !this.closed && gpu && !regpu && err.code === 'ERR_ENGINE_START' && !stage.ring.has(/Failed to create (?:server socket|cache directory)/, mark)) {
            regpu = true
            const reason = startFailure(stage.ring, mark)
            const failed = gpu
            this._failGpus([failed], reason)
            gpu = pickGpu(await this._devices(), budget)
            this._gaveWay([failed], reason, gpu ? [gpu] : [])
            stage.ring.push('-- trying again without that GPU --')
            continue
          }
          throw err
        }
      }
      stage.state = 'ready'
      // While a head drives it, the folder is looked at again and again: a
      // head can send tensors for as long as it likes.
      if (this.rpcCache) {
        stage.cacheTimer = setInterval(() => this._pruneRpcCache(stage.budget), this.rpcCache.every)
        stage.cacheTimer.unref?.()
      }
      this.log(`llama.cpp: lending memory on port ${stage.port} (${gpu?.id ?? 'CPU'})`)
      this.emit('stage', { port: stage.port, state: 'ready' })
      return { port: stage.port, stop: () => this._stopStage(stage), logs: () => stage.ring.lines() }
    } catch (err) {
      if (this.stage === stage) this.stage = null
      throw err
    }
  }

  // Ready once it answers HELLO with our protocol version and is still
  // running a moment after printing its transport line, which it does just
  // before it binds: a stranger that took the port first is never mistaken
  // for it, because ours exits when the bind fails.
  async _waitStage (stage, mark) {
    const started = Date.now()
    const deadline = started + STAGE_START_TIMEOUT
    for (;;) {
      if (stage.stopping || this.closed) throw new MeshError('Stopped before it was ready', 'ERR_CLOSED')
      if (stage.exit) {
        const reason = stage.ring.reason()
        throw new MeshError(`ggml-rpc-server could not start${reason ? ': ' + reason : ''}`, 'ERR_ENGINE_START')
      }
      let version = null
      // A build that words the line differently is still asked after 10 s.
      if (stage.ring.has(/transport\s*:/, mark) || Date.now() - started > 10_000) {
        version = await probeRpc(stage.port, { timeout: 1000 }).catch(() => null)
      }
      if (version) {
        if (version.major !== RPC_MAJOR || version.minor !== RPC_MINOR) {
          throw new MeshError(`Port ${stage.port} answers with llama.cpp RPC ${version.major}.${version.minor}.${version.patch}, not ${LLAMA_RPC}`, 'ERR_ENGINE_MISMATCH')
        }
        await Promise.race([sleep(100), stage.child.exitedPromise])
        if (!stage.exit) return
        continue
      }
      if (Date.now() > deadline) throw new MeshError('ggml-rpc-server took too long to start', 'ERR_TIMEOUT')
      await Promise.race([sleep(50), stage.child.exitedPromise])
    }
  }

  // Before its head loads: fetches this stage's part of the model from where
  // the model came from into the RPC cache (llama/fill.js), so the head sends
  // hashes, not tensors. Never throws: what it could not fetch, the head
  // sends. Resolves to what fillRpcCache did, or null.
  async fillStage ({ source, budget = 0, signal = null } = {}) {
    const clean = cleanSource(source)
    const hf = this.store?.hf
    if (!clean || !hf || !this.rpcCache || signal?.aborted) return null
    const dir = path.join(this.cacheDir, 'rpc')
    const started = Date.now()
    try {
      // Room on the disk for the part, beside what must stay free.
      const free = await diskFree(this.cacheDir).catch(() => null)
      const limit = Math.max(0, Math.min(budget > 0 ? budget * 1.1 : Infinity, Number.isFinite(free) ? free - this.rpcCache.minFree : Infinity))
      const done = await fillRpcCache({ hf, dir, source: clean, limit, signal, log: (line) => this.log(`llama.cpp: ${line}`) })
      const secs = (Date.now() - started) / 1000
      this.log(`llama.cpp: fetched ${done.fetched} of ${done.tensors} tensor(s) of blocks ${clean.start}-${clean.end - 1} (${(done.bytes / GiB).toFixed(1)} GB in ${secs.toFixed(0)} s), ${done.kept} here already${done.failed ? `, ${done.failed} left for the head to send` : ''}`)
      return done
    } catch (err) {
      if (!signal?.aborted) this.log(`llama.cpp: did not fetch the part itself (${hidePaths(String(err?.message || err)).slice(0, 300)}); the head sends it`)
      return null
    }
  }

  // The weights other devices sent, kept within bounds (pruneRpcCache). A
  // part larger than the most kept still keeps all of its own: budget is
  // the memory the part was lent. Never throws.
  _pruneRpcCache (budget = 0) {
    if (!this.rpcCache) return Promise.resolve(null)
    if (this.pruning) return this.pruning
    const { maxBytes, minFree } = this.rpcCache
    this.pruning = pruneRpcCache(path.join(this.cacheDir, 'rpc'), { maxBytes: Math.max(maxBytes, budget), minFree })
      .then((done) => {
        if (done.removed > 0) this.log(`llama.cpp: let go of ${done.removed} tensor(s) another device had sent (${(done.freed / GiB).toFixed(1)} GB); ${(done.bytes / GiB).toFixed(1)} GB of them stay`)
        return done
      }, (err) => {
        this.log(`llama.cpp: could not look at the tensors other devices sent (${err.message})`)
        return null
      })
      .finally(() => { this.pruning = null })
    return this.pruning
  }

  _onStageExit (stage, child, exit) {
    if (stage.child !== child) return
    stage.exit = exit
    clearInterval(stage.cacheTimer)
    stage.cacheTimer = null
    // What its last head left, now that nothing writes there.
    if (stage.state !== 'starting' && !this.closed) this._pruneRpcCache(stage.budget)
    if (stage.state === 'starting' && !stage.stopping) return
    if (this.stage === stage) this.stage = null
    const state = stage.stopping ? 'stopped' : 'crashed'
    stage.state = state
    let error
    if (state === 'crashed') {
      error = `ggml-rpc-server stopped (${exit.signal || 'exit code ' + exit.code})${stage.ring.reason() ? ': ' + stage.ring.reason() : ''}`
      this.log(`llama.cpp: ${error}`)
    }
    this.emit('stage', { port: stage.port, state, ...(error ? { error } : {}) })
    // Memory it lent is free: a run in line may load its model beside others.
    this._pump()
  }

  _stopStage (stage) {
    if (!stage.stopped) {
      stage.stopping = true
      clearInterval(stage.cacheTimer)
      stage.cacheTimer = null
      if (this.stage === stage) this.stage = null
      stage.stopped = this._kill(stage.child).then(() => {})
    }
    return stage.stopped
  }

  // Stop every llama.cpp process this engine started.
  close () {
    if (this.closing) return this.closing
    this.closed = true
    this.controller.abort()
    clearInterval(this.watchTimer)
    this.watchTimer = null
    // Runs waiting for room get none.
    for (const w of this.line.splice(0)) w.settle.reject(closedError())
    this.closing = (async () => {
      const stops = [...this.instances.values()].map((inst) => this._stop(inst))
      if (this.stage) stops.push(this._stopStage(this.stage))
      await Promise.allSettled(stops)
      await Promise.allSettled([...this.children.values()].map(({ child }) => this._kill(child)))
      this.agent.destroy()
      this._savePids()
    })()
    return this.closing
  }
}

// A guess for the log, in words.
function describeGuess (guess) {
  const what = guess.kind === 'mtp' ? (guess.spec === 'dspark' ? 'its DSpark guesser' : 'its own prediction blocks') : guess.kind === 'draft' ? `the draft model ${guess.name || 'on this device'}` : 'n-gram lookup'
  return guess.ngram && guess.kind !== 'ngram' ? `n-gram lookup and ${what}` : what
}

// How a run's plan says a new llama-server guesses ahead: undefined when no
// plan says (the engine decides), null for not at all, or { kind, id?, ngram }.
function cleanWanted (guess) {
  if (guess === undefined) return undefined
  if (!guess || typeof guess !== 'object' || !GUESSERS.has(guess.kind)) return null
  const out = { kind: guess.kind, ngram: guess.ngram === true || guess.kind === 'ngram' }
  if (guess.kind === 'draft') {
    if (typeof guess.id !== 'string' || !/^[0-9a-f]{64}$/.test(guess.id)) return null
    out.id = guess.id
  }
  return out
}

// A count llama-server gives, or 0.
function tokenCount (v) {
  return Number.isSafeInteger(v) && v > 0 ? v : 0
}

function dropKey (inst) {
  try { if (inst.keyFile) fs.rmSync(inst.keyFile, { force: true }) } catch {}
}

// { memory, ram } in bytes, or null: a cap that is no number caps nothing.
function cleanBudget (budget) {
  if (!budget || typeof budget !== 'object') return null
  const bytes = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : Infinity)
  const out = { memory: bytes(budget.memory), ram: bytes(budget.ram) }
  return out.memory === Infinity && out.ram === Infinity ? null : out
}

// A placement for the log, in words.
function describePlacement (p) {
  const parts = []
  if (p.cpuMoe) parts.push(p.cpuMoe === 'all' ? 'of every block in CPU memory' : p.cpuMoe === 1 ? 'of the first block in CPU memory' : `of the first ${p.cpuMoe} blocks in CPU memory`)
  if (p.moeCacheMiB) parts.push(`a ${p.moeCacheMiB} MiB GPU cache of them`)
  // Experts read into RAM are not repacked when they have a cache either.
  if (p.repack === false && p.loadMode !== 'none') parts.push('read from the model file on disk')
  return parts.join(', ') || `loaded with --load-mode ${p.loadMode}`
}

function cleanAlias (name) {
  // llama-server splits --alias on commas.
  const alias = String(name).replace(/[^\w.:/+-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return alias || 'model'
}
