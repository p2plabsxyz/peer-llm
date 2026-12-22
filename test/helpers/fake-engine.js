// A stand-in for the llama.cpp engine with the interface the Mesh calls:
// scripted tokens instead of a model, and a TCP server that transforms bytes
// instead of an RPC server for pipeline stages. Like the real one it emits
// 'instance' and 'stage' events when llama-server or an RPC server dies.

import net from 'node:net'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

export const MiB = 1024 ** 2
export const GiB = 1024 ** 3

// A model with its layer plan, as the model store and gguf.modelPlan give
// them. Ids are sha256 hex like the real ones. `active` makes it a mixture
// of experts: the bytes one generated token reads.
export function fakeModel ({
  name = 'Fake-1B',
  quant = 'Q4_0',
  alias,
  layers = 8,
  layerBytes = 64 * MiB,
  inputBytes = 32 * MiB,
  outputBytes = 32 * MiB,
  vocabSize = 1000,
  kv = 4096,
  active = null
} = {}) {
  const id = createHash('sha256').update(`${name}/${quant}/${layers}/${layerBytes}/${active}`).digest('hex')
  const totalBytes = layers * layerBytes + inputBytes + outputBytes
  const activeLayer = active ? (active - outputBytes) / layers : layerBytes
  const plan = {
    arch: 'llama',
    name,
    quant,
    parameters: 0,
    contextLength: 8192,
    embeddingLength: 1024,
    vocabSize,
    blockCount: layers,
    layerBytes: new Array(layers).fill(layerBytes),
    activeLayerBytes: new Array(layers).fill(activeLayer),
    activeBytes: activeLayer * layers + outputBytes,
    experts: active ? { count: 8, used: 2 } : null,
    inputBytes,
    outputBytes,
    otherBytes: 0,
    totalBytes,
    kvBytesPerToken: new Array(layers).fill(kv / layers),
    complete: true,
    splitCount: 1,
    chatTemplate: true
  }
  const model = { id, name, bytes: totalBytes, layers, arch: 'llama', quant, ctx: 8192, kv, active: plan.activeBytes, plan }
  if (alias) model.alias = alias
  return model
}

function engineError (code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function aborted () {
  return engineError('ERR_ABORTED', 'Stopped')
}

function wait (ms, signal) {
  if (signal?.aborted) return Promise.reject(aborted())
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms)
    function done () {
      signal?.removeEventListener('abort', onabort)
      resolve()
    }
    function onabort () {
      clearTimeout(timer)
      reject(aborted())
    }
    signal?.addEventListener('abort', onabort, { once: true })
  })
}

// Until `promise` settles or the signal stops it, with no timer left behind.
function until (promise, signal) {
  if (signal?.aborted) return Promise.reject(aborted())
  return new Promise((resolve, reject) => {
    const onabort = () => reject(aborted())
    signal?.addEventListener('abort', onabort, { once: true })
    promise.then(() => {
      signal?.removeEventListener('abort', onabort)
      resolve()
    })
  })
}

export class FakeEngine extends EventEmitter {
  constructor ({
    models = [],
    memory = 4 * GiB,
    gpu = true,
    // false: a discrete GPU, with its own memory.
    unified = true,
    compute = 100,
    // How busy the device says it is, 0..1.
    utilization = 0,
    // Text tokens, or whole deltas such as { reasoning_content } or
    // { tool_calls }.
    tokens = ['Hello', ',', ' world'],
    delay = 0,
    // { code, message, endpoint, times }: fail before the first token, the
    // next `times` runs (default all).
    refuse = null,
    // Fail after this many tokens, with this code.
    failAfter = null,
    failCode = 'ERR_ENGINE',
    // Carry on an answer as llama.cpp's assistant prefill does: a chat that
    // ends with the assistant's message, or a completion whose prompt ends
    // with the start of the answer, gets the tokens that follow. A message
    // with reasoning and no text yet goes on inside the reasoning, as
    // b12063 does. Without it every run starts from the first token, as a
    // server without prefill would.
    prefill = false,
    // Wait after this many tokens until proceed() (or a stop).
    pauseAfter = null,
    // Stages answer every byte XOR this key.
    stageKey = 0x5a,
    // A stage waits this long before it reads anything, and this long after
    // every read: a slow reader, for flow control.
    stageDelay = 0,
    stageReadDelay = 0,
    // startStage() fails with this message.
    stageError = null,
    // startStage() resolves this long after its server listens, as the real
    // one waits for ggml-rpc-server to answer.
    stageStartDelay = 0,
    // release() takes this long, as stopping llama-server does.
    releaseDelay = 0,
    // Usable memory is free memory, less what running stages hold: a
    // machine without a GPU, where loaded layers use the free memory.
    liveFree = false,
    // RAM free now, when other apps took some of `memory`.
    free = null,
    // What it lends when the person sets no limit, as LlamaEngine says on
    // a machine whose models share the RAM with its apps.
    lend = null,
    // RAM for a mixture of experts' experts beyond `memory`.
    ram = null,
    // memoryPressure()'s answer: 'normal', 'warn', 'critical' or null.
    pressure = null,
    // Models loaded and running here now, whole.
    loaded = [],
    // Before its first token a run says it waits for room, as LlamaEngine
    // does: { waiting } for each of these, `waitDelay` ms apart, then
    // { waiting: false }.
    waits = [],
    waitDelay = 50,
    // A model not in `loaded` takes this long to load before its first
    // event, as llama-server starting does; then it is loaded.
    loadDelay = 0,
    build = 12063,
    rpc = '8.0.1',
    // What it guesses tokens ahead with, as LlamaEngine.guesses lists it:
    // [{ kind, bytes, tokenBytes }], or null for an engine that cannot say.
    // A run told to guess ends saying it guessed `guessed` tokens and kept
    // `kept`.
    guesses = null,
    guessed = 8,
    kept = 6
  } = {}) {
    super()
    this.list = models
    this.memory = memory
    this.gpu = gpu
    this.unified = unified
    this.compute = compute
    this.utilization = utilization
    this.tokens = tokens
    this.delay = delay
    this.refuse = refuse
    this.failAfter = failAfter
    this.failCode = failCode
    this.prefill = prefill
    this.pauseAfter = pauseAfter
    this.stageKey = stageKey
    this.stageDelay = stageDelay
    this.stageReadDelay = stageReadDelay
    this.stageError = stageError
    this.stageStartDelay = stageStartDelay
    this.releaseDelay = releaseDelay
    this.liveFree = liveFree
    this.free = free
    this.lend = lend
    this.ram = ram
    this.pressure = pressure
    this.loaded = loaded
    this.waits = waits
    this.waitDelay = waitDelay
    this.loadDelay = loadDelay
    this.build = build
    this.rpc = rpc
    // Only an engine that guesses says what it guesses with.
    if (Array.isArray(guesses)) {
      this.guessList = guesses
      this.guessing = { on: true, auto: true }
      this.guessed = guessed
      this.kept = kept
      this.guesses = (modelId) => this.list.some((m) => m.id === modelId) ? this.guessList.map((c) => ({ ...c })) : []
    }
    this.calls = []
    this.stages = []
    this.released = []
    this.gate = null
  }

  info () {
    return { name: 'llama.cpp', build: this.build, rpc: this.rpc }
  }

  async capabilities (opts) {
    this.asked = [...(this.asked || []), opts || {}]
    let free = Number.isFinite(this.free) ? this.free : this.memory
    if (this.liveFree) for (const stage of this.stages) if (!stage.stopped) free -= stage.budget
    free = Math.max(0, free)
    const device = this.gpu
      ? { kind: 'gpu', api: 'metal', name: 'Fake GPU', memory: this.memory, free }
      : { kind: 'cpu', api: 'cpu', name: 'Fake CPU', memory: this.memory, free }
    return {
      platform: 'test-fake',
      memory: { total: this.memory, free, usable: free, ...(Number.isFinite(this.lend) ? { lend: this.lend } : {}), ...(Number.isFinite(this.ram) ? { ram: this.ram } : {}), unified: this.unified },
      devices: [device],
      compute: this.compute,
      load: { utilization: this.utilization, active: 0, queued: 0 }
    }
  }

  models () {
    return this.list.map(({ plan, ...m }) => ({ ...m }))
  }

  async memoryPressure () {
    return this.pressure
  }

  // The instances running now, as LlamaEngine lists them.
  running () {
    return this.loaded.map((model) => ({ model, key: 'local', state: 'ready', port: null, pid: null, active: 0 }))
  }

  modelPlan (id) {
    return this.list.find((m) => m.id === id)?.plan || null
  }

  // Lets runs waiting at pauseAfter go on.
  proceed () {
    const gate = this.gate
    this.gate = null
    gate?.open()
  }

  async * run (modelId, { kind = 'chat', body } = {}, { signal, layout = null, budget, timeout, evict, guess } = {}) {
    // release() of its pipeline ends a run, as stopping llama-server does.
    const unload = new AbortController()
    const call = { modelId, kind, body, layout, budget, timeout, evict, guess, tokens: 0, resumed: 0, aborted: false, done: false, closed: false, unloaded: false, unload }
    this.calls.push(call)
    const onabort = () => {
      call.aborted = true
      this.emit('abort', call)
    }
    if (signal?.aborted) onabort()
    else signal?.addEventListener('abort', onabort, { once: true })
    this.emit('run', call)
    const stop = signal ? AbortSignal.any([signal, unload.signal]) : unload.signal
    try {
      if (this.loadDelay > 0 && !this.loaded.includes(modelId)) {
        await wait(this.loadDelay, stop)
        this.loaded = [...this.loaded, modelId]
      }
      if (this.waits.length) {
        for (const waiting of this.waits) {
          yield { waiting: { ...waiting } }
          await wait(this.waitDelay, stop)
        }
        yield { waiting: false }
      }
      yield * this._tokens(call, modelId, layout, stop)
      call.done = true
      // Returned, not yielded, as the engine contract says.
      return {
        done: true,
        finish_reason: 'stop',
        // A prefilled answer is part of the prompt, as in llama.cpp.
        usage: { prompt_tokens: 3 + call.resumed, completion_tokens: call.tokens },
        timings: { predicted_n: call.tokens, predicted_ms: call.tokens * 10, predicted_per_second: 100 },
        ...(guess && this.guessList ? { guesses: { kind: guess.kind, drafted: this.guessed, accepted: this.kept } } : {})
      }
    } catch (err) {
      // What the real engine says when llama-server is stopped under a run.
      if (call.unloaded && !signal?.aborted) throw engineError('ERR_CLOSED', 'The model was unloaded')
      throw err
    } finally {
      call.closed = true
      signal?.removeEventListener('abort', onabort)
      this.emit('run-end', call)
    }
  }

  // Scripted tokens: a refusal, a pause, a failure part way, or all of them.
  async * _tokens (call, modelId, layout, signal) {
    if (!this.list.some((m) => m.id === modelId)) throw engineError('ERR_NO_MODEL', 'No such model here')
    if (this.refuse) {
      const refuse = this.refuse
      if (Number.isInteger(refuse.times) && --refuse.times <= 0) this.refuse = null
      const err = engineError(refuse.code || 'ERR_FAILED', refuse.message || 'Refused')
      if (refuse.endpoint) err.endpoint = refuse.endpoint
      // llama-server died: the real engine says so for the instance too.
      if (err.code === 'ERR_ENGINE_CRASHED' && layout) this.crashInstance(modelId, layout.key, err.message)
      throw err
    }
    yield { delta: { role: 'assistant' } }
    const script = this.tokens.map((token) => (typeof token === 'string' ? { content: token } : token))
    call.resumed = this._resumeAt(call.kind, call.body, script)
    for (let i = call.resumed; i < script.length; i++) {
      if (this.pauseAfter !== null && call.tokens === this.pauseAfter) {
        if (!this.gate) {
          let open
          const promise = new Promise((resolve) => { open = resolve })
          this.gate = { promise, open }
        }
        this.emit('paused', call)
        await until(this.gate.promise, signal)
      }
      if (this.delay) await wait(this.delay, signal)
      if (signal.aborted) throw aborted()
      if (this.failAfter !== null && call.tokens >= this.failAfter) throw engineError(this.failCode, 'The engine stopped')
      yield { delta: { ...script[i] } }
      call.tokens++
    }
  }

  // Where an answer goes on with prefill: after the longest start of the
  // scripted text that a completion's prompt, or a chat's last assistant
  // message (its text parts joined), ends with.
  _resumeAt (kind, body, script) {
    if (!this.prefill) return 0
    let start = ''
    let field = 'content'
    if (kind === 'completion') {
      start = typeof body?.prompt === 'string' ? body.prompt : ''
    } else {
      const last = body?.messages?.at(-1)
      if (last?.role !== 'assistant') return 0
      start = Array.isArray(last.content) ? last.content.map((p) => (p?.type === 'text' ? p.text : '')).join('') : last.content
      if (!start && typeof last.reasoning_content === 'string') {
        start = last.reasoning_content
        field = 'reasoning_content'
      }
    }
    if (typeof start !== 'string' || !start) return 0
    let text = ''
    let at = 0
    for (let i = 0; i < script.length; i++) {
      if (!script[i][field]) continue
      text += script[i][field]
      if (start.endsWith(text)) at = i + 1
    }
    return at
  }

  // Resolves once "llama-server" stopped, like the real one, and a run on
  // that pipeline ends as llama-server goes.
  release (modelId, key) {
    const entry = { modelId, key, done: false }
    this.released.push(entry)
    this.emit('release', entry)
    return new Promise((resolve) => setTimeout(() => {
      entry.done = true
      for (const call of this.calls) {
        if (call.closed || call.modelId !== modelId || call.layout?.key !== key) continue
        call.unloaded = true
        call.unload.abort()
      }
      this.emit('released', entry)
      resolve()
    }, this.releaseDelay))
  }

  crashInstance (modelId, key, error = 'llama-server stopped (SIGABRT)') {
    this.emit('instance', { model: modelId, key, state: 'crashed', error })
  }

  // The RPC server of a stage dies on its own.
  crashStage (stage = this.stages.at(-1)) {
    stage.stop()
    this.emit('stage', { port: stage.port, state: 'crashed', error: 'ggml-rpc-server stopped (SIGKILL)' })
  }

  // A TCP server on loopback that answers every byte XOR stageKey.
  async startStage ({ budget = 0 } = {}) {
    if (this.stageError) throw engineError('ERR_STAGE', this.stageError)
    const sockets = new Set()
    const stage = { budget, port: 0, connections: 0, bytes: 0, stopped: false, stop: null }
    const server = net.createServer((socket) => {
      stage.connections++
      sockets.add(socket)
      socket.setNoDelay(true)
      socket.on('error', () => {})
      socket.on('close', () => sockets.delete(socket))
      if (this.stageDelay) {
        socket.pause()
        setTimeout(() => socket.resume(), this.stageDelay)
      }
      socket.on('data', (data) => {
        stage.bytes += data.byteLength
        const out = Buffer.allocUnsafe(data.byteLength)
        for (let i = 0; i < data.byteLength; i++) out[i] = data[i] ^ this.stageKey
        const more = socket.write(out)
        if (!more || this.stageReadDelay) {
          socket.pause()
          const resume = () => setTimeout(() => socket.resume(), this.stageReadDelay)
          if (more) resume()
          else socket.once('drain', resume)
        }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    stage.port = server.address().port
    let closed = null
    // Resolves once the port is closed, as the real one does once the
    // process exited.
    stage.stop = () => {
      if (!closed) {
        stage.stopped = true
        closed = new Promise((resolve) => server.close(() => resolve()))
        for (const socket of sockets) socket.destroy()
        this.emit('stage-stop', stage)
      }
      return closed
    }
    this.stages.push(stage)
    this.emit('stage-listen', stage)
    if (this.stageStartDelay) await wait(this.stageStartDelay)
    this.emit('stage-start', stage)
    return stage
  }

  async close () {
    this.proceed()
    await Promise.all(this.stages.map((stage) => stage.stop()))
  }
}
