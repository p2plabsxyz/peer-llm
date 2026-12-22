// A Mesh is one device's place in the Global AI Computer. It finds peers,
// tells them what this device can do, schedules each request onto the
// smallest set of devices that can run it, and runs other devices' requests
// when this one lends its compute.
//
// The network is optional. With `network: false` a Mesh keeps its identity
// and private meshes (create, join, invite, leave) and runs requests on this
// device alone, without opening a single socket; setNetwork(true) connects
// whatever the saved meshes and public settings ask for.

import { EventEmitter } from 'events'
import b4a from 'b4a'
import Hyperswarm from 'hyperswarm'
import { PeerManager } from './peer-manager.js'
import { Router, MeshError, DEFAULTS as ROUTER_DEFAULTS } from './router.js'
import { Pipelines } from './pipeline.js'
import { schedule, MODES, DEFAULT_WEIGHTS, DEFAULT_CONSTRAINTS } from './scheduler.js'
import { DEFAULTS as LAYER_DEFAULTS, projectorNeed } from './layers.js'
import { Reputation, Marks, MARKS, CEILING } from './trust.js'
import { nodeRecord, validateAdvert, ADVERT_PERIOD, ADVERT_TTL, estimateCompute, modelAlias, canRelay } from './capabilities.js'
import { createSecret, createKeyPair, deriveMesh, encodeInvite, decodeInvite, publicTopic, randomBytes, verifyRelay } from './secret.js'
import { cleanString, isKey, cleanWaiting, cleanLendWhy, cleanBusyWhy } from './protocol.js'
import { cleanImageBody, cleanImageModels, cleanImageInfo, cleanProgress, checkPng } from './image.js'
import { cleanChatBody, cleanCompletionBody } from './body.js'
import { MemoryStorage } from './storage.js'
import { assessRequest } from './complexity.js'
import { isAuto, chooseModel } from './routing.js'
import { MeshMemory } from './mesh-memory.js'
import { MeshDHT, RelayServer } from './relay.js'

const GiB = 1024 ** 3

export const DEFAULT_SHARE = Object.freeze({
  // Run requests from private peers on this device.
  enabled: true,
  // Lend memory as a pipeline stage to private peers.
  stage: true,
  // Most memory this device lends, in bytes. 0 lets the device decide.
  memoryLimit: 0
})

export const DEFAULT_PUBLIC = Object.freeze({
  // Join the public mesh at all.
  enabled: false,
  // Run requests from public peers.
  serve: false,
  // Send this device's requests to public peers when private ones cannot.
  use: false,
  // A different public mesh by name, empty for the default one.
  topic: ''
})

// A pipeline is expensive to build (every stage loads its layers), so a built
// one stays up between requests and goes after this long unused.
const PIPELINE_IDLE = 10 * 60_000
// Hyperswarm looks a topic up again only every 10 minutes. Devices that join
// at the same moment, such as two computers starting after a power cut, can
// each look before the other has announced, so a mesh looks again soon after
// it joins.
const LOOK_AGAIN = [3_000, 15_000]
const CAPABILITY_REFRESH = 10_000
// Free memory, free disk and how busy a machine is move a little all the
// time. The other devices hear a move this small with the next advert, which
// goes every ADVERT_PERIOD whatever happened; a larger one, or any other
// change (a GPU gone, a request started or done), they hear at once.
// What plans are made with (the memory a device can use and lends, its free
// disk) may move by DRIFT of itself: well inside STAGE_SLACK, so a part
// planned from the last advert still fits. Free RAM is not planned with
// (what a device can use is), and on a machine in use it moves by the
// second: FREE_DRIFT of all its memory. How busy it is: LOAD_DRIFT.
const DRIFT = 0.02
const FREE_DRIFT = 0.1
const LOAD_DRIFT = 0.1
// How far past what a device lends now a part may be: free memory moves a
// little between an advert and the part's request.
const STAGE_SLACK = 1.05
const MAX_ATTEMPTS = 3
// The most devices a "not lending now" answer names.
const MAX_IDLE = 4
// Strangers' models model "auto" plans at most (_planAuto).
const MAX_STRANGER_MODELS = 64
// When every device that can run a request said it is busy (short of memory,
// or running as many requests as it takes), the request waits this long and
// asks them again, twice as long each time up to BUSY_WAIT_MAX, until its
// time runs out.
const BUSY_WAIT = 2000
const BUSY_WAIT_MAX = 15_000
// A model that is not loaded yet makes a request wait while it loads: past
// this long the caller, here or on the device that asked, hears why.
const LOADING_NOTE = 400
// And again this often while it still loads: a big model, split, can take
// minutes, and each note tells both devices this one has not gone quiet
// (the router stops a request that sends nothing for its idleTimeout).
const LOADING_AGAIN = 15_000
// A pipeline run that fails with one of these leaves llama-server or a stage
// dead: the session goes, so the next request builds a new one.
const DEAD_PIPELINE = new Set(['ERR_STAGE_UNREACHABLE', 'ERR_ENGINE_CRASHED', 'ERR_ENGINE_MISMATCH', 'ERR_ENGINE_START'])
// Failures that are the request's own: another device would fail the same way.
const REQUEST_ERRORS = new Set(['ERR_BAD_REQUEST', 'ERR_TOO_LARGE', 'ERR_CONTEXT'])
// An answer cut off by a device that failed goes on on another device, at
// most this many times.
const MAX_RECOVERIES = 2
// Failures that end an answer wherever it runs, beside the request's own
// (REQUEST_ERRORS): the caller's stop, and an answer longer than was asked
// for. Any other failure part way is the device's: it ran short of memory,
// crashed, closed, went away or stalled, or a stage of its split did, and
// another device carries the answer on.
const ANSWER_ENDS = new Set(['ERR_ABORTED', 'ERR_TOO_LONG'])
// What this device's router says of a device it could not reach at all.
// Such a try does not count against MAX_ATTEMPTS, up to MAX_UNREACHED of
// them in a request, each to a device left out of the tries after it.
const UNREACHED = new Set(['ERR_PEER_GONE', 'ERR_NOT_CONNECTED'])
// What a caller hears while a device that runs its request sends nothing:
// { reason: 'silent', ahead: 0, devices: [{ id, name }] }. The request goes
// on: it waits for the device, or moves to another.
const SILENT = Symbol('silent')
function silentWait (id, name) {
  return { reason: 'silent', ahead: 0, devices: [{ id, name: typeof name === 'string' ? name : '' }] }
}
const MAX_UNREACHED = 6
// A device that fails sits out of plans for a minute, twice as long each
// time it fails again, up to ten minutes. A success ends it.
const COOLDOWN = 60_000
const COOLDOWN_MAX = 10 * 60_000
// Failures of one device this close together are one: every request on a
// connection that dropped fails with it, and so do a run and its pipeline.
const INCIDENT = 5000
// A device that ran a request as a split may say which of its stages failed
// (the error's `peer`), and this device then plans around that one. Its word
// is all there is for it, so one device is believed at most this many times
// a minute; past that, the failure is its own.
const NAMED_PER_MINUTE = 3
const NAMED_WINDOW = 60_000
const MAX_NAMERS = 256
// Speeds measured from other devices, kept for this many device and model
// pairs.
const MAX_OBSERVED = 1024
// A round trip bound no link reaches: planning with it tells whether round
// trips are what keeps a model from running.
const FAR = 1e9
// Peer settings for the public mesh, where strangers are: fewer of them, and
// less chatter.
const PUBLIC_PEERS = Object.freeze({ maxPeers: 32, pingInterval: 15_000, timeout: 60_000 })
// A device whose side never opened a connection this one dialled is dialled
// again at once this many times in a row, a minute apart at most; past that
// Hyperswarm's backoff decides.
const REDIALS = 3
const REDIAL_WINDOW = 60_000
// A device of the person's that names a relay gets this one to look its
// meshes up again at most once in this long, whatever it names
// (_lookThroughRelays).
const RELAY_LOOK_GAP = 2 * 60_000
// The devices the private swarm dialled after a lookup found them: at most
// this many are kept, the one dialled longest ago going first.
const MAX_FOUND = 256
// A device with a smaller swarm key that dialled this one directly has
// KNOCK_WAIT to connect before this one dials it through a relay
// (_knocked). Its dial counts for KNOCK_TTL. At most MAX_KNOCKS are kept,
// the oldest going first.
const KNOCK_WAIT = 5000
const KNOCK_TTL = 10 * 60_000
const MAX_KNOCKS = 64
// The person's devices this one has met in its private meshes, kept so one
// that is not reachable now still shows, as offline. At most this many, the
// one seen longest ago going first; a burst of changes is saved once.
export const MAX_KNOWN_DEVICES = 256
const KNOWN_SAVE_DELAY = 1000
// Meshes this device left, kept to join again without a code: at most this
// many, the newest first.
export const MAX_LEFT_MESHES = 32
// A mesh's name: plain text, at most this many characters.
export const MESH_NAME_MAX = 40
// Characters that print nothing or turn text around: a name holds none.
const NAME_HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g // eslint-disable-line no-control-regex

/**
 * A mesh's name as a device keeps it: plain text, at most MESH_NAME_MAX
 * characters, no control, invisible or direction characters, spaces
 * collapsed. '' for anything else.
 */
export function cleanMeshName (value) {
  if (typeof value !== 'string') return ''
  const plain = value.slice(0, 1000).replace(NAME_HIDDEN, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(plain).slice(0, MESH_NAME_MAX).join('').trim()
}

function noop () {}

function closedError () {
  return new MeshError('This mesh is closed', 'ERR_CLOSED')
}

function cleanPublic (opts) {
  return {
    enabled: opts.enabled === true,
    serve: opts.serve === true,
    use: opts.use === true,
    topic: cleanString(opts.topic, 128)
  }
}

function cleanShare (opts) {
  const out = {
    enabled: opts.enabled !== false,
    stage: opts.stage !== false,
    memoryLimit: Number.isFinite(opts.memoryLimit) && opts.memoryLimit > 0 ? Math.floor(opts.memoryLimit) : 0
  }
  // Why it lends nothing, when the app knows better than 'off' (LEND_WHY).
  const why = cleanLendWhy(opts.why)
  if (why && !out.enabled) out.why = why
  return out
}

const number = (v) => Number.isFinite(v) ? v : 0

function drifted (a, b) {
  const x = number(a)
  const y = number(b)
  return Math.abs(x - y) > DRIFT * Math.max(Math.abs(x), Math.abs(y))
}

// Free memory out of `total`.
function freeDrifted (a, b, total) {
  return total > 0 ? Math.abs(number(a) - number(b)) > FREE_DRIFT * total : drifted(a, b)
}

// A device's capabilities without the numbers that drift.
function steady (caps) {
  return JSON.stringify({
    ...caps,
    memory: { ...caps.memory, free: 0, usable: 0, lend: 0, ram: 0 },
    devices: (caps.devices || []).map((d) => ({ ...d, free: 0 })),
    storage: { ...caps.storage, free: 0 },
    load: { ...caps.load, utilization: 0 }
  })
}

/**
 * Whether what a device can do (an engine's capabilities()) moved since
 * `told`, what its devices last heard, by enough that they should hear now
 * and not with the next advert: anything but a small drift in free memory,
 * free disk or how busy it is (DRIFT, FREE_DRIFT, LOAD_DRIFT).
 */
export function capabilitiesMoved (told, caps) {
  if (!told || !caps) return told !== caps
  if (steady(told) !== steady(caps)) return true
  const a = told.memory || {}
  const b = caps.memory || {}
  if (['usable', 'lend', 'ram'].some((key) => drifted(a[key], b[key]))) return true
  if (freeDrifted(a.free, b.free, number(b.total))) return true
  if ((caps.devices || []).some((d, i) => freeDrifted(told.devices?.[i]?.free, d.free, number(d.memory)))) return true
  if (drifted(told.storage?.free, caps.storage?.free)) return true
  return Math.abs(number(told.load?.utilization) - number(caps.load?.utilization)) > LOAD_DRIFT
}

export class Mesh extends EventEmitter {
  constructor (opts = {}) {
    super()
    this.storage = opts.storage || new MemoryStorage()
    this.name = cleanString(opts.name || '', 64)
    this.app = cleanString(opts.app || 'peer-llm', 64)
    this.engine = opts.engine || null
    // Pictures for the person's own devices: { models(), generate(body,
    // { signal, onProgress }) }, see image().
    this.images = opts.images && typeof opts.images.models === 'function' && typeof opts.images.generate === 'function' ? opts.images : null
    // A picture being made here now: one at a time.
    this._imaging = false
    this.transport = opts.transport || null
    // Optional backend for the generic stage chain (Router.runChain).
    this.stages = opts.stages || null
    this.bootstrap = opts.bootstrap
    this.lanOption = opts.lan ?? false
    this.injectedSwarm = opts.swarm || null
    // Relay for the person's other devices when two of them cannot reach
    // each other directly (lib/relay.js): desktops and laptops only, never
    // a phone, and only with a swarm of this mesh's own. Using another
    // device's relay needs no setting.
    this.relayOpt = opts.relay === true
    // Each relay an advert names -> { swarm, ok }: whether its proof holds
    // for that swarm key (_relayOf).
    this._relayProofs = new WeakMap()
    // The private swarm's relayThrough while a relay of the person's own is
    // named (_armRelays). Hyperswarm forces it only after a direct dial
    // failed.
    this._relayThrough = (force) => force ? (key) => this._relayTo(key) : null
    // Each device of theirs that names a relay, by id -> { at, names }: when
    // its meshes were last looked up because of it, and which devices it
    // named then that it still names (_lookThroughRelays). At most once in
    // _lookGap for each (tests shorten it).
    this._relayLooks = new Map()
    this._lookGap = RELAY_LOOK_GAP
    this._lookTimer = null
    this._lookAt = 0
    // The devices the private swarm dialled after a lookup found them, by
    // the first 16 hex characters of their swarm keys (_dialed): a relay is
    // looked through only for one of these, or for one in _knocks.
    this._found = new Set()
    // Devices with a smaller swarm key that dialled this one directly, by
    // the same 16 hex characters -> when (_knocked).
    this._knocks = new Map()
    // log(line), as the engine's: a line when one of the person's devices
    // is reached another way (directly, on the LAN or through a relay of
    // theirs), and when this device relays between two of them. Devices go
    // by their names in it, never by their keys.
    this.log = typeof opts.log === 'function' ? opts.log : null
    this._paths = new Map() // peer id -> how it is reached, as last logged
    this._relayLog = { on: false, pairs: new Map() } // what this device relays, as last logged
    this.lookAgain = Array.isArray(opts.lookAgain) ? opts.lookAgain.filter((ms) => Number.isFinite(ms) && ms >= 0) : LOOK_AGAIN
    this.networkEnabled = opts.network !== false
    this.share = cleanShare({ ...DEFAULT_SHARE, ...opts.share })
    this.publicOpts = cleanPublic({ ...DEFAULT_PUBLIC, ...opts.public })
    this.schedulerOpts = {
      mode: MODES.includes(opts.scheduler?.mode) ? opts.scheduler.mode : 'auto',
      weights: { ...DEFAULT_WEIGHTS, ...opts.scheduler?.weights },
      constraints: { ...DEFAULT_CONSTRAINTS, ...opts.scheduler?.constraints },
      contextLength: Number.isInteger(opts.scheduler?.contextLength) && opts.scheduler.contextLength >= 512 ? opts.scheduler.contextLength : 8192
    }
    this.reputation = opts.trust instanceof Reputation ? opts.trust : new Reputation()
    this.trustFn = typeof opts.trust === 'function' ? opts.trust : null
    // The person's word on devices: markDevice().
    this._marks = new Marks()
    this.limits = { ...opts.limits }
    this.peerOptions = { ...opts.peerOptions }
    // What this device remembers of chats and work, for the person's other
    // devices to read: off until the app turns it on (lib/mesh-memory.js).
    this._meshMemory = new MeshMemory(this, opts.meshMemory && typeof opts.meshMemory === 'object' ? opts.meshMemory : {})

    this.id = null
    this.keys = null
    this.meshList = [] // [{ id, name, named, secret, topic, tokenKey, joinedAt, ephemeral }]
    // Meshes left, to join again: [{ id, name, named, secret, joinedAt, leftAt }],
    // the newest first. Their secrets are kept as the joined ones' are.
    this.leftList = []
    this.private = null // { swarm, owned, manager, topics, lan, lanOwned, relay }
    this.public = null // { swarm, manager, topic, name }
    this.router = null
    this.pipelines = null
    this.local = null // latest local capabilities
    this._told = null // the capabilities the last advert to every device went with
    this.tps = {} // modelId -> measured tokens per second here
    this.observed = new Map() // peerId:modelId -> ms per token seen from there
    this.cooldowns = new Map() // peerId -> { strikes, until }
    this._named = new Map() // peerId -> when it named a failed stage, see _namedStage
    this._redials = new Map() // swarm key -> { count, at }, see _dialAgain
    // Errors already counted against a device: one failure can reach the
    // mesh from the run and from its pipeline.
    this._counted = new WeakSet()
    this.sessions = new Map() // modelId -> pipeline session
    // Sessions being let go: a stage serves one head at a time, so a new
    // session waits for these.
    this._drops = new Set()
    this._releases = new Map() // model:key -> { now, stopping }: llama-server stopping
    this._oninstance = (event) => this._instanceChanged(event)
    // A GPU llama.cpp could not start on: what this device offers changed.
    this._ondevices = () => {
      this._refreshCapabilities().then((changed) => changed && this._broadcastSoon(), (err) => this.emit('warning', err))
    }
    this.closed = false
    this.opening = null
    this._closing = null
    // Network changes run one after another, each bringing what is running
    // in line with the settings at that moment.
    this._networkTask = Promise.resolve()
    this._measured = new Set()
    this._timers = []
    this._updateTimer = null
    this._broadcastTimer = null
    // id -> { id, name, app, meshes: Set of mesh ids, seenAt }, see devices().
    this.known = new Map()
    this._knownTimer = null
    this._knownWrite = Promise.resolve()
  }

  ready () {
    if (!this.opening) this.opening = this._open()
    return this.opening
  }

  async _open () {
    if (this.closed) throw closedError()
    const saved = await this.storage.get('identity')
    const seeds = saved && /^[0-9a-f]{64}$/.test(saved.private || '') && /^[0-9a-f]{64}$/.test(saved.public || '')
      ? saved
      : { private: b4a.toString(randomBytes(32), 'hex'), public: b4a.toString(randomBytes(32), 'hex') }
    if (seeds !== saved) await this.storage.put('identity', { private: seeds.private, public: seeds.public })
    this.keys = {
      private: createKeyPair(b4a.from(seeds.private, 'hex')),
      public: createKeyPair(b4a.from(seeds.public, 'hex'))
    }
    this.id = b4a.toString(this.keys.private.publicKey, 'hex')

    const meshes = await this.storage.get('meshes')
    for (const m of Array.isArray(meshes) ? meshes : []) {
      if (typeof m?.secret === 'string' && /^[0-9a-f]{64}$/.test(m.secret)) {
        // Saved before names were shared: a name it had, it chose.
        this._addMesh(b4a.from(m.secret, 'hex'), m.name, m.joinedAt, typeof m.named === 'boolean' ? m.named : !!m.name)
      }
    }
    const left = await this.storage.get('left')
    for (const m of Array.isArray(left) ? left.slice(0, MAX_LEFT_MESHES) : []) {
      if (typeof m?.secret !== 'string' || !/^[0-9a-f]{64}$/.test(m.secret)) continue
      const secret = b4a.from(m.secret, 'hex')
      const id = deriveMesh(secret).id
      if (this.meshList.some((x) => x.id === id) || this.leftList.some((x) => x.id === id)) continue
      this.leftList.push({
        id,
        name: cleanMeshName(m.name),
        named: m.named === true,
        secret,
        joinedAt: Number.isSafeInteger(m.joinedAt) && m.joinedAt > 0 ? m.joinedAt : 0,
        leftAt: Number.isSafeInteger(m.leftAt) && m.leftAt > 0 ? m.leftAt : 0
      })
    }
    this.reputation.load(await this.storage.get('reputation'))
    this._marks.load(await this.storage.get('marks'))
    this._loadKnown(await this.storage.get('devices'))

    this.router = new Router({
      id: this.id,
      ...this.limits,
      concurrency: () => this._concurrency(),
      // A device without an engine runs nothing for others.
      executor: this.engine || this.images ? (req, ctx) => this._serve(req, ctx) : null,
      stages: this.stages,
      servePublic: this.publicOpts.serve
    })
    this.router.on('warning', (err) => this.emit('warning', err))
    this.pipelines = new Pipelines({
      send: (peerId, type, json, raw, conn) => this.router.send(peerId, type, json, raw, conn),
      peer: (id) => this.router.peer(id),
      probe: (conn, gone) => this.router.probe(conn, gone),
      silent: (id) => this._silent().has(id),
      engine: this.engine,
      transport: this.transport,
      // With memory measured now, not at the last advert, a graphics
      // card's included.
      canStage: async (peer, { budget }) => {
        await this._refreshCapabilities({ fresh: true }).catch((err) => this.emit('warning', err))
        return this._canStage(budget) && !(await this._pressed())
      },
      // Only for a pipeline that failed: llama-server cannot finish its
      // work, so it is killed at once.
      stopHead: (model, session) => this._release(model, session, { now: true }),
      // A model pulled from the Hub: a stage fetches its part from there.
      source: (model) => this.engine?.store?.source?.(model) ?? null
    })
    this.pipelines.on('warning', (err) => this.emit('warning', err))
    // A part lent, or let go: what this device lends changed. Read once its
    // server stopped, so the memory it held counts as free, and told now, not
    // at the next refresh: a head planning meanwhile would leave it out.
    const lent = () => {
      Promise.resolve(this.pipelines.stopping).then(() => this.closed ? false : this._refreshCapabilities({ fresh: true }))
        .then((changed) => changed && !this.closed && this._broadcastSoon(), (err) => this.emit('warning', err))
    }
    this.pipelines.on('stage-start', lent)
    this.pipelines.on('stage-stop', lent)
    this.pipelines.on('session-failed', (sessionId, err) => {
      // A stage that went away, crashed or stopped lending.
      if (isKey(err?.peer)) this._cool(err.peer, err)
      for (const [model, s] of this.sessions) if (s.session === sessionId) this._dropSession(model, err)
    })
    if (typeof this.engine?.on === 'function') {
      this.engine.on('instance', this._oninstance)
      this.engine.on('devices', this._ondevices)
    }

    await this._refreshCapabilities().catch((err) => this.emit('warning', err))
    if (this.closed) return

    const advertTimer = setInterval(() => this._broadcast(), ADVERT_PERIOD)
    const capsTimer = setInterval(() => {
      this._refreshCapabilities({ recheck: true }).then((changed) => changed && this._broadcastSoon(), (err) => this.emit('warning', err))
    }, CAPABILITY_REFRESH)
    const idleTimer = setInterval(() => this._reapSessions(), 30_000)
    for (const t of [advertTimer, capsTimer, idleTimer]) { t.unref?.(); this._timers.push(t) }

    await this._syncNetwork()
  }

  // named: the name was chosen on this device, not learned from another.
  _addMesh (secret, name = '', joinedAt = Date.now(), named = !!cleanMeshName(name)) {
    const derived = deriveMesh(secret)
    const known = this.meshList.find((m) => m.id === derived.id)
    if (known) return known
    const clean = cleanMeshName(name)
    const mesh = {
      id: derived.id,
      name: clean,
      named: named && !!clean,
      secret,
      topic: derived.topic,
      tokenKey: derived.tokenKey,
      joinedAt: Number.isFinite(joinedAt) ? joinedAt : Date.now(),
      ephemeral: false
    }
    this.meshList.push(mesh)
    return mesh
  }

  async _saveMeshes () {
    // Meshes joined with a secret the app supplies are not stored.
    const saved = this.meshList.filter((m) => !m.ephemeral)
    await this.storage.put('meshes', saved.map((m) => ({ secret: b4a.toString(m.secret, 'hex'), name: m.name, named: m.named, joinedAt: m.joinedAt })))
  }

  async _saveLeft () {
    await this.storage.put('left', this.leftList.map((m) => ({ secret: b4a.toString(m.secret, 'hex'), name: m.name, named: m.named, joinedAt: m.joinedAt, leftAt: m.leftAt })))
  }

  // The name a device of this mesh told this one, taken while it has none of
  // its own: the creator's, as a rule. One chosen here is never replaced.
  _heardName (id, name) {
    const mesh = this.meshList.find((m) => m.id === id)
    const clean = cleanMeshName(name)
    if (!mesh || mesh.named || mesh.name || !clean) return
    mesh.name = clean
    if (!mesh.ephemeral) this._saveMeshes().catch((err) => this.emit('warning', err))
    this._update()
  }

  // Network.

  _managerOptions (scope) {
    return {
      scope,
      app: this.app,
      // As the other device will read it (validateAdvert): every text cut
      // to its length and every list to its size, whatever the engine or a
      // model file says of itself, so an advert always fits its frame. And
      // nothing a stranger may not see leaves in a public one.
      advert: () => validateAdvert(this._advert(scope), { scope }),
      ...(scope === 'public' ? PUBLIC_PEERS : null),
      ...this.peerOptions
    }
  }

  _syncNetwork () {
    const run = () => this._applyNetwork()
    this._networkTask = this._networkTask.then(run, run)
    return this._networkTask
  }

  async _applyNetwork () {
    if (this.closed || !this.keys) return
    const on = this.networkEnabled
    try {
      if (on && this.meshList.length > 0) {
        await this._startPrivate()
        if (!this.closed) await this._syncTopics()
      } else {
        await this._stopPrivate()
      }
    } catch (err) {
      this.emit('warning', err)
    }
    try {
      const wantPublic = on && this.publicOpts.enabled && !this.closed
      if (this.public && (!wantPublic || this.public.name !== this.publicOpts.topic)) await this._stopPublic()
      if (wantPublic) await this._startPublic()
    } catch (err) {
      this.emit('warning', err)
    }
    this._update()
  }

  async _startPrivate () {
    if (this.private || this.closed) return
    const manager = new PeerManager({
      ...this._managerOptions('private'),
      keyPair: this.keys.private,
      meshes: () => this.meshList,
      // Whether this device shares its mesh memory goes only to the devices
      // that may read it, and its relay to the devices it would relay for.
      advertFor: (peer, advert) => this._relayFor(peer, this._meshMemory.advertFor(peer, advert) || advert),
      relayOf: (socket) => this.private?.swarm.dht?.relayOf?.(socket) || null,
      // The name this device has for a mesh, chosen here or learned from
      // another device of it, goes to the devices of the same mesh, inside
      // its encrypted connections, and to no others. A learned one goes on
      // too: the device that named a mesh may forget it and join again with
      // the code, or be away when the next one joins, and the mesh would
      // have one name here and none there.
      meshName: (id) => this.meshList.find((m) => m.id === id)?.name || ''
    })
    manager.on('mesh-name', (peer, id, name) => this._heardName(id, name))
    const owned = !this.injectedSwarm
    const swarm = this.injectedSwarm || this._privateSwarm()
    const p = { swarm, owned, manager, topics: new Map(), lookups: new Map(), lan: null, lanOwned: false, handlers: [], relay: null }
    p.on = (emitter, event, fn) => { emitter.on(event, fn); p.handlers.push([emitter, event, fn]) }
    // The mesh closes the sockets of its own swarm and LAN. Ones it was
    // given may carry other protocols, unless their owner says
    // (closeSockets: true) they carry nothing else.
    const closeSwarm = owned || swarm.closeSockets === true
    p.on(swarm, 'connection', (socket) => {
      manager.attach(socket, { lan: false, closeSocket: closeSwarm })
      // A direct one ends the dialling through a relay (_directAgain).
      this._update()
    })
    this.private = p
    // Only this mesh's own swarm is told whom to dial.
    this._wire(manager, owned ? swarm : null)
    this._syncRelay()
    if (!this.lanOption) return
    try {
      const { lan, owned: lanOwned } = await this._createLAN()
      if (this.private !== p || this.closed) {
        if (lanOwned) await lan.destroy().catch(noop)
        return
      }
      p.lan = lan
      p.lanOwned = lanOwned
      const closeLan = lanOwned || lan.closeSockets === true
      p.on(lan, 'connection', (socket) => manager.attach(socket, { lan: true, closeSocket: closeLan }))
      p.on(lan, 'warning', (err) => this.emit('warning', err))
    } catch (err) {
      this.emit('warning', err)
    }
  }

  // The private swarm. Its DHT node takes the swarm's key, so a device's
  // relay knows it by the key its mesh connection proved. A dial goes
  // direct; once the hole punch failed, Hyperswarm dials again with
  // relayThrough forced, and only then is a relay of the person's own
  // named (_relayTo). relayThrough is set only while one is named
  // (_armRelays). Its firewall turns no one away: it notes who dials this
  // device (_knocked).
  _privateSwarm () {
    const keyPair = createKeyPair()
    let swarm = null
    const dht = this._dht({ bootstrap: this.bootstrap, keyPair }, {
      allow: (key) => this._ownRelay(key),
      onchange: () => this._update(),
      ondial: (key, socket, relayed) => this._dialed(swarm, key, socket, relayed)
    })
    // Hyperswarm calls it with the handshake of a dial that comes in, and
    // with none for one it makes. One that threw would turn the dial away.
    const firewall = (key, handshake) => {
      try {
        if (handshake) this._knocked(key)
      } catch {}
      return false
    }
    swarm = this._swarm({ keyPair, dht, firewall })
    return swarm
  }

  // A Hyperswarm, made here so tests can shorten its backoff.
  _swarm (opts) {
    return new Hyperswarm(opts)
  }

  // hooks: see MeshDHT. Without them no relay is ever let through.
  _dht (opts, hooks) {
    return new MeshDHT(opts, hooks)
  }

  async _createLAN () {
    const opt = this.lanOption
    if (opt && typeof opt === 'object' && typeof opt.join === 'function') return { lan: opt, owned: false }
    const { default: HyperDHTmDNS } = await import('@p2plabs/hyperdht-mdns')
    const lan = new HyperDHTmDNS(opt && typeof opt === 'object' ? opt : {})
    try {
      await lan.ready()
    } catch (err) {
      await lan.destroy().catch(noop)
      // A port in use (PeerSky or another peer-llm on this computer): the
      // LAN DHT's socket could not bind, and dht-rpc then stops before it
      // closes its network watcher, which would keep the process up for
      // good. Closing it twice is fine.
      await lan.dht?.io?.networkInterfaces?.destroy?.()?.catch?.(noop)
      throw err
    }
    return { lan, owned: true }
  }

  // Joined topics follow the mesh list: one per private mesh, on the swarm
  // and on the LAN.
  async _syncTopics () {
    const p = this.private
    if (!p) return
    const want = new Map(this.meshList.map((m) => [b4a.toString(m.topic, 'hex'), m.topic]))
    for (const [key, topic] of want) {
      if (p.topics.has(key)) continue
      const discovery = p.swarm.join(topic, { server: true, client: true })
      p.topics.set(key, discovery)
      this._lookAgain(p, key, discovery)
      try {
        p.lan?.join(topic, { server: true, client: true })
      } catch (err) {
        this.emit('warning', err)
      }
    }
    for (const key of [...p.topics.keys()]) {
      if (want.has(key)) continue
      p.topics.delete(key)
      stopLookups(p, key)
      await leaveTopic(p, b4a.from(key, 'hex'))
    }
  }

  _lookAgain (p, key, discovery) {
    const timers = this.lookAgain.map((ms) => {
      const timer = setTimeout(() => {
        if (this.closed || this.private !== p || p.topics.get(key) !== discovery) return
        discovery.refresh().catch(noop)
      }, ms)
      timer.unref?.()
      return timer
    })
    p.lookups.set(key, timers)
  }

  async _stopPrivate () {
    const p = this.private
    if (!p) return
    this.private = null
    // The next private swarm has a key of its own: a device that dialled
    // this one may have the larger key then (_knocked).
    this._knocks.clear()
    // llama-server stops while the tunnels under it are still up.
    await this._dropSessions()
    // Closed first: a connection that still arrives is turned away (and, from
    // a swarm this mesh owns, closed) instead of finding no listener.
    p.manager.close()
    this.router.removeManager(p.manager)
    const closing = []
    for (const key of p.lookups.keys()) stopLookups(p, key)
    if (p.relay) closing.push(p.relay.close())
    p.relay = null
    if (p.owned) closing.push(p.swarm.destroy())
    if (p.lan && p.lanOwned) closing.push(p.lan.destroy())
    // A swarm or LAN the app passed in stays up; only this mesh's topics go.
    for (const key of p.topics.keys()) {
      const topic = b4a.from(key, 'hex')
      closing.push(leaveTopic({ swarm: p.owned ? null : p.swarm, lan: p.lanOwned ? null : p.lan }, topic))
    }
    await Promise.allSettled(closing)
    for (const [emitter, event, fn] of p.handlers) emitter.off(event, fn)
  }

  async _startPublic () {
    if (this.public || this.closed) return
    const manager = new PeerManager({ ...this._managerOptions('public'), keyPair: this.keys.public })
    // Nothing is relayed on the public mesh: no dial asks for a relay, and
    // one a stranger names is never let through.
    const keyPair = createKeyPair()
    const swarm = this._swarm({ keyPair, dht: this._dht({ bootstrap: this.bootstrap, keyPair }), maxPeers: PUBLIC_PEERS.maxPeers })
    const onconnection = (socket) => manager.attach(socket, { lan: false, closeSocket: true })
    swarm.on('connection', onconnection)
    const name = this.publicOpts.topic
    const topic = publicTopic(name)
    this.public = { swarm, manager, topic, name, discovery: swarm.join(topic, { server: true, client: true }), handlers: [[swarm, 'connection', onconnection]] }
    this._wire(manager, swarm)
  }

  async _stopPublic () {
    const p = this.public
    if (!p) return
    this.public = null
    p.manager.close()
    this.router.removeManager(p.manager)
    // The swarm is this mesh's own: its sockets and DHT node go with it.
    await p.swarm.destroy().catch((err) => this.emit('warning', err))
    for (const [emitter, event, fn] of p.handlers) emitter.off(event, fn)
  }

  // `swarm`: the swarm whose connections the manager gets, when this mesh
  // owns it. LAN connections come from hyperdht-mdns, which dials on its own.
  _wire (manager, swarm = null) {
    this.router.addManager(manager)
    manager.on('frame', (peer, type, json, raw, conn) => this.pipelines.onframe(peer, type, json, raw, conn))
    manager.on('connection-close', (peer, conn) => this.pipelines.onconnectionclose(peer, conn))
    if (swarm) manager.on('unanswered', (conn) => { if (!conn.lan) this._dialAgain(swarm, conn.socket) })
    manager.on('peer-remove', (peer, err) => {
      this._measured.delete(peer.id)
      this.pipelines.onpeergone(peer)
      this._gone(peer, err)
      this._update()
    })
    manager.on('peer-add', (peer) => { this._seen(peer); this._update() })
    manager.on('peer-update', (peer) => { this._seen(peer); this._update() })
    manager.on('warning', (err) => this.emit('warning', err))
    if (manager.scope !== 'private') return
    // Mesh memory is for private peers only: the public manager never gets
    // these listeners, so a stranger's question goes nowhere.
    const memory = this._meshMemory
    manager.on('frame', (peer, type, json, raw, conn) => memory.onframe(peer, type, json, raw, conn))
    manager.on('connection-close', (peer, conn) => memory.onconnectionclose(peer, conn))
    manager.on('peer-remove', (peer) => memory.onpeergone(peer))
    manager.on('peer-update', () => memory.recheck())
    // The devices this one relays to changed: the others hear it now.
    manager.on('peer-remove', () => { if (this.private?.relay?.listening) this._broadcastSoon() })
    // The first round trip to a device goes out in the next advert, so others
    // can plan pipelines through this one without waiting for the periodic
    // one.
    manager.on('measure', (peer) => {
      if (this._measured.has(peer.id)) return
      this._measured.add(peer.id)
      this._broadcastSoon()
    })
  }

  // Hyperswarm dials a device again after a backoff meant for devices that do
  // not answer. One that answered the handshake but dropped the connection
  // before it opened on its side (PeerManager 'unanswered') is dialled again
  // now: joinPeer dials it, and leavePeer right after keeps Hyperswarm from
  // dialling it for good.
  _dialAgain (swarm, socket) {
    const key = socket.remotePublicKey
    if (this.closed || swarm.destroyed || !b4a.isBuffer(key)) return
    const id = b4a.toString(key, 'hex')
    const now = Date.now()
    const last = this._redials.get(id)
    const count = last && now - last.at < REDIAL_WINDOW ? last.count + 1 : 1
    this._redials.set(id, { count, at: now })
    if (count > REDIALS) return
    const dial = () => {
      if (this.closed || swarm.destroyed) return
      swarm.joinPeer(key)
      swarm.leavePeer(key)
    }
    // Until the socket has closed Hyperswarm counts the device as connected,
    // and dials nothing.
    if (socket.destroyed) dial()
    else socket.once('close', dial)
  }

  _update () {
    if (this._updateTimer || this.closed) return
    this._updateTimer = setTimeout(() => {
      this._updateTimer = null
      if (this.closed) return
      this._armRelays()
      this._directAgain()
      this._lookThroughRelays()
      this._logPaths()
      this.emit('update')
    }, 200)
    this._updateTimer.unref?.()
  }

  // Turn every network on or off. Off keeps the meshes and settings, ends
  // pipelines and requests in flight on other devices, and closes every
  // socket this mesh opened.
  async setNetwork (enabled) {
    await this.ready()
    if (this.closed) throw closedError()
    this.networkEnabled = !!enabled
    await this._syncNetwork()
    return this.networkEnabled
  }

  // Relays (lib/relay.js). A device of the person's own relays for two of
  // their devices that cannot reach each other directly, after a direct
  // dial failed. It is a desktop or laptop in a private mesh both share,
  // that reaches both directly. Nothing is relayed for strangers or through
  // them.

  // Whether this device relays now: the app asked it to, its engine says it
  // is a desktop or laptop, not a phone and not yet unknown, and the
  // private swarm is this mesh's own. Checked again whenever the engine
  // says what the device is (_refreshCapabilities).
  _relaying () {
    return this.relayOpt && !this.closed && !!this.private?.owned && canRelay(this.local?.platform)
  }

  _syncRelay () {
    const p = this.private
    if (!p) return
    if (this._relaying()) {
      if (p.relay) return
      const server = new RelayServer(p.swarm.dht, {
        keyPair: createKeyPair(),
        admit: (key) => !!this._swarmPeer(key),
        pairs: (a, b) => this._relayPairs(a, b),
        onchange: () => this._update()
      })
      p.relay = server
      server.listen().then(() => {
        if (p.relay !== server) return server.close()
        this._broadcastSoon()
        this._update()
      }, (err) => {
        if (p.relay === server) p.relay = null
        server.close().catch(noop)
        this.emit('warning', err)
      })
      return
    }
    if (!p.relay) return
    const server = p.relay
    p.relay = null
    server.close().catch((err) => this.emit('warning', err))
    this._broadcastSoon()
    this._update()
  }

  // The private device whose mesh connection comes from this swarm key
  // (hex), directly over the internet swarm.
  _swarmPeer (key) {
    for (const peer of this.private?.manager.peers.values() || []) {
      const conn = swarmConnection(peer)
      const remote = conn?.socket.remotePublicKey
      if (b4a.isBuffer(remote) && b4a.toString(remote, 'hex') === key) return peer
    }
    return null
  }

  // Two devices this one relays for are paired only when they share a
  // mesh: one this device is in too, since it knows their meshes from
  // their proofs.
  _relayPairs (a, b) {
    const one = this._swarmPeer(a)
    const two = this._swarmPeer(b)
    return !!one && !!two && one !== two && [...one.meshes].some((id) => two.meshes.has(id))
  }

  // The relay a private device runs, as its advert names it: only while
  // this device reaches it directly, and only when the relay's key signed
  // the swarm key that direct connection proved (signRelay). A device that
  // names another's key, a swarm key or a stranger's relay, cannot make
  // that proof. null otherwise.
  _relayOf (peer) {
    const relay = peer?.scope === 'private' ? peer.advert?.relay : null
    const remote = relay ? swarmConnection(peer)?.socket.remotePublicKey : null
    if (!b4a.isBuffer(remote)) return null
    const swarm = b4a.toString(remote, 'hex')
    let known = this._relayProofs.get(relay)
    if (known?.swarm !== swarm) {
      // No relay runs under the device's own swarm key.
      known = { swarm, ok: relay.key !== swarm && verifyRelay(b4a.from(relay.key, 'hex'), b4a.from(relay.proof, 'hex'), remote) }
      this._relayProofs.set(relay, known)
    }
    return known.ok ? relay : null
  }

  // The private device that relays under this key (hex).
  _relayOwner (key) {
    if (typeof key !== 'string') return null
    for (const peer of this.private?.manager.peers.values() || []) {
      if (this._relayOf(peer)?.key === key) return peer
    }
    return null
  }

  // A relay socket hyperdht opens goes only to a relay of the person's own
  // that this device reaches directly, and never to a swarm key this device
  // knows: a socket there would read as this device dialling that device
  // again, and its connection to it would be dropped.
  _ownRelay (key) {
    const hex = b4a.isBuffer(key) ? b4a.toString(key, 'hex') : null
    return !!hex && !this._isSwarmKey(hex) && !!this._relayOwner(hex)
  }

  // This device's swarm keys, and those of every device it has a
  // connection with.
  _isSwarmKey (hex) {
    for (const swarm of [this.private?.swarm, this.public?.swarm]) {
      const own = swarm?.keyPair?.publicKey
      if (b4a.isBuffer(own) && b4a.toString(own, 'hex') === hex) return true
    }
    for (const manager of [this.private?.manager, this.public?.manager]) {
      for (const peer of manager?.peers.values() || []) {
        for (const conn of peer.connections) {
          const remote = conn.socket?.remotePublicKey
          if (b4a.isBuffer(remote) && b4a.toString(remote, 'hex') === hex) return true
        }
      }
    }
    return false
  }

  // The relay a dial to `key` goes through once the direct dial failed: one
  // of the person's own that says it reaches that device directly, in a
  // mesh the device was found in, with the lowest round trip from here. A
  // device that names one it does not share is never asked. null when there
  // is none, and the dial goes direct again.
  //
  // Of two devices, only the one with the larger swarm key dials through a
  // relay, the one Hyperswarm expects to dial when both do. Two relayed
  // dials at once can leave neither: each side drops one as a duplicate,
  // and the stream the relay no longer carries stays open on one side for
  // seconds, while the swarm dials nothing.
  _relayTo (key) {
    const p = this.private
    if (!p?.owned || this.closed || !b4a.isBuffer(key)) return null
    if (b4a.compare(p.swarm.keyPair.publicKey, key) < 0) return null
    const hex = b4a.toString(key, 'hex')
    const found = new Set()
    for (const topic of p.swarm.peers.get(hex)?.topics || []) {
      const mesh = this.meshList.find((m) => b4a.equals(m.topic, topic))
      if (mesh) found.add(mesh.id)
    }
    const prefix = hex.slice(0, 16)
    let best = null
    let bestRtt = Infinity
    for (const peer of p.manager.peers.values()) {
      const relay = this._relayOf(peer)
      if (!relay?.reach.includes(prefix) || ![...peer.meshes].some((id) => found.has(id)) || this._isSwarmKey(relay.key)) continue
      const rtt = swarmConnection(peer).rtt ?? Infinity
      if (!best || rtt < bestRtt) {
        best = relay.key
        bestRtt = rtt
      }
    }
    return best ? b4a.from(best, 'hex') : null
  }

  // With relayThrough set, Hyperswarm starts its backoff over after every
  // failed hole punch, to dial again soon through a relay. So it is set
  // only while a device of the person's own names a relay, and devices
  // that cannot reach each other with no relay of theirs are dialled as
  // they would be with no relays at all: a few times, then no more.
  _armRelays () {
    const p = this.private
    if (!p?.owned) return
    let named = false
    for (const peer of p.manager.peers.values()) {
      if (this._relayOf(peer)) {
        named = true
        break
      }
    }
    p.swarm.relayThrough = named ? this._relayThrough : null
  }

  // After a failed hole punch, Hyperswarm dials that device through a
  // relay from then on. Once a connection to it is direct, from either
  // side or moved off the relay, the next dial goes direct first again.
  _directAgain () {
    const p = this.private
    if (!p?.owned) return
    for (const conn of p.swarm.connections) {
      if (p.swarm.dht.relayOf?.(conn)) continue
      const info = p.swarm.peers.get(b4a.toString(conn.remotePublicKey, 'hex'))
      if (info) info.forceRelaying = false
    }
  }

  // A dial the private swarm made. The backoff Hyperswarm started over
  // after a failed hole punch stays so only for a direct dial, when a relay
  // of the person's own reaches the device now. Otherwise the backoff goes
  // on: a phone that reaches neither the other device nor a relay of theirs
  // does not dial it all day. A device a lookup found is noted
  // (_lookThroughRelays).
  _dialed (swarm, key, socket, relayed) {
    const hex = b4a.toString(key, 'hex')
    const info = swarm?.peers.get(hex)
    if (!info) return
    if (info.topics.length > 0) {
      const prefix = hex.slice(0, 16)
      this._found.delete(prefix)
      this._found.add(prefix)
      if (this._found.size > MAX_FOUND) this._found.delete(this._found.values().next().value)
    }
    const attempts = info.attempts
    let opened = false
    socket.once('open', () => { opened = true })
    // After Hyperswarm's error listener, and before its close listener,
    // which counts this attempt and sets the next.
    socket.once('close', () => {
      if (opened || info.attempts === attempts || (!relayed && this._relayTo(key))) return
      info.attempts = attempts
    })
  }

  // A device dialled this one directly, as the private swarm's firewall
  // says. Of two devices only the one with the larger swarm key dials
  // through a relay (_relayTo): two relayed dials at once can leave
  // neither connection up. So the other's dials alone never bring the two
  // back through a relay, and letting it dial through one after a wait
  // could still have both do so at once. Instead this one, the larger,
  // answers: when no connection comes of the dial within KNOCK_WAIT, it
  // looks through a relay that reaches the other (_lookThroughRelays) and
  // dials it, directly and then through the relay. Nothing new goes on
  // the wire.
  _knocked (key) {
    const p = this.private
    if (!p?.owned || this.closed || !b4a.isBuffer(key) || b4a.compare(p.swarm.keyPair.publicKey, key) <= 0) return
    const prefix = b4a.toString(key, 'hex').slice(0, 16)
    this._knocks.delete(prefix)
    this._knocks.set(prefix, Date.now())
    if (this._knocks.size > MAX_KNOCKS) this._knocks.delete(this._knocks.keys().next().value)
    this._lookLater(KNOCK_WAIT)
  }

  // A relay of the person's own that reaches a device this one does not:
  // the meshes of the device that runs it are looked up again, so
  // Hyperswarm dials that device, through the relay once the direct dial
  // fails. Only for news: a device this one dialled that the relay did not
  // name at the last look because of it, or one that dialled this one
  // directly with no connection to show for it (_knocked). And at most once
  // in _lookGap for each device that names a relay, whatever it names. So
  // a relay that names keys at random, or one device over and over, does
  // not have this one look up and dial again and again; nor does one that
  // cannot help.
  _lookThroughRelays () {
    const p = this.private
    if (!p?.owned || this.closed) return
    const now = Date.now()
    const reached = new Set([b4a.toString(p.swarm.keyPair.publicKey, 'hex').slice(0, 16)])
    for (const peer of p.manager.peers.values()) {
      for (const conn of peer.connections) {
        const remote = conn.closed ? null : conn.socket?.remotePublicKey
        if (b4a.isBuffer(remote)) reached.add(b4a.toString(remote, 'hex').slice(0, 16))
      }
    }
    // A dial that came to a connection, or to nothing for long, is done.
    for (const [prefix, at] of this._knocks) if (reached.has(prefix) || now - at > KNOCK_TTL) this._knocks.delete(prefix)
    const relays = new Map()
    for (const peer of p.manager.peers.values()) {
      const relay = this._relayOf(peer)
      if (relay) relays.set(peer.id, { peer, reach: relay.reach })
    }
    // A device it stops naming, its relay turned off or the device gone
    // included, is news again when it names it again. One that names no
    // relay now is forgotten once it holds nothing back, so going and
    // coming back does not cut its turn short.
    for (const [id, look] of this._relayLooks) {
      const reach = relays.get(id)?.reach || []
      for (const prefix of look.names) if (!reach.includes(prefix)) look.names.delete(prefix)
      if (reach.length === 0 && now - look.at >= this._lookGap) this._relayLooks.delete(id)
    }
    let wake = Infinity
    const topics = new Set()
    for (const [id, { peer, reach }] of relays) {
      const look = this._relayLooks.get(id)
      const news = []
      for (const prefix of reach) {
        if (reached.has(prefix)) continue
        const knock = this._knocks.get(prefix)
        if (knock !== undefined && now - knock >= KNOCK_WAIT) news.push(prefix)
        else if (this._found.has(prefix) && !look?.names.has(prefix)) news.push(prefix)
        else if (knock !== undefined) wake = Math.min(wake, knock + KNOCK_WAIT)
      }
      if (news.length === 0) continue
      // Held back until its turn: the news stays news till then.
      if (look && now - look.at < this._lookGap) {
        wake = Math.min(wake, look.at + this._lookGap)
        continue
      }
      this._relayLooks.set(id, { at: now, names: new Set(reach) })
      for (const prefix of news) this._knocks.delete(prefix)
      for (const mid of peer.meshes) {
        const mesh = this.meshList.find((m) => m.id === mid)
        if (mesh) topics.add(b4a.toString(mesh.topic, 'hex'))
      }
    }
    this._lookLater(wake - now)
    for (const key of topics) p.topics.get(key)?.refresh().catch(noop)
  }

  // Runs _lookThroughRelays again in `ms`, for news held back till then.
  _lookLater (ms) {
    if (!Number.isFinite(ms) || this.closed) return
    const at = Date.now() + Math.max(0, ms)
    if (this._lookTimer && this._lookAt <= at) return
    clearTimeout(this._lookTimer)
    this._lookAt = at
    this._lookTimer = setTimeout(() => {
      this._lookTimer = null
      this._update()
    }, Math.max(0, ms))
    this._lookTimer.unref?.()
  }

  // This device's relay goes in its advert only to a device it would take,
  // one it reaches directly over the internet swarm, with the devices it
  // reaches the same way that share a mesh with that one: by the first 16
  // hex characters of their swarm keys, which that device matches against
  // the key it dials.
  _relayFor (peer, advert) {
    if (!advert?.relay) return advert
    const { relay, ...rest } = advert
    if (peer.scope !== 'private' || !swarmConnection(peer)) return rest
    const reach = []
    for (const other of this.private?.manager.peers.values() || []) {
      if (reach.length >= 64) break
      if (other === peer || ![...other.meshes].some((id) => peer.meshes.has(id))) continue
      const remote = swarmConnection(other)?.socket.remotePublicKey
      if (b4a.isBuffer(remote)) reach.push(b4a.toString(remote, 'hex').slice(0, 16))
    }
    return { ...rest, relay: { key: relay.key, proof: relay.proof, reach } }
  }

  // The device a connection to `peer` is relayed through, { id, name }, or
  // null when it is direct.
  _via (peer) {
    const key = peer.scope === 'private' ? peer.connection?.relay : null
    if (!key) return null
    const owner = this._relayOwner(key)
    return { id: owner?.id || null, name: owner?.advert?.name || '' }
  }

  // Logs how each of the person's devices is reached when that changes,
  // and what this device relays: by their names, never their keys.
  _logPaths () {
    if (!this.log) return
    const lines = []
    const paths = new Map()
    for (const peer of this.private?.manager.peers.values() || []) {
      const conn = peer.connection
      // Its name comes with its advert.
      if (!conn || !peer.advert) continue
      const via = this._via(peer)
      const path = via ? `via ${via.id}` : conn.lan ? 'lan' : 'direct'
      paths.set(peer.id, path)
      if (this._paths.get(peer.id) === path) continue
      const name = logName(peer.advert.name)
      lines.push(via ? `${name} is relayed via ${logName(via.name, 'another device')}` : `${name} is reached directly${conn.lan ? ' on the LAN' : ''}`)
    }
    this._paths = paths
    const was = this._relayLog
    const server = this.private?.relay
    const on = !!server?.listening
    if (on && !was.on) lines.push('relay on for your devices that cannot reach each other directly')
    const pairs = new Map()
    for (const [a, b] of on ? server.pairsNow() : []) {
      const id = a < b ? `${a}:${b}` : `${b}:${a}`
      if (pairs.has(id)) continue
      const names = was.pairs.get(id) || [a, b].map((key) => logName(this._swarmPeer(key)?.advert?.name)).join(' and ')
      pairs.set(id, names)
      if (!was.pairs.has(id)) lines.push(`relaying between ${names}`)
    }
    for (const [id, names] of was.pairs) if (!pairs.has(id)) lines.push(`stopped relaying between ${names}`)
    if (!on && was.on) lines.push('relay off')
    this._relayLog = { on, pairs }
    for (const line of lines) {
      try {
        this.log(`mesh: ${line}`)
      } catch {}
    }
  }

  _relayStatus () {
    const server = this.private?.relay
    return {
      on: this.relayOpt,
      serving: !!server?.listening,
      devices: server?.listening ? server.devices : 0,
      connections: server?.listening ? server.links : 0
    }
  }

  // Capabilities.

  // fresh: memory as it is now, measured again where that takes longer.
  // recheck: measured again only where memory other programs held may have
  // come free since (the engine says when).
  // Resolves to whether the other devices should hear of it now (see
  // capabilitiesMoved). this.local is the newest either way: this device
  // plans and answers with it.
  async _refreshCapabilities ({ fresh = false, recheck = false } = {}) {
    if (!this.engine?.capabilities) {
      this.local = this.local || { memory: { total: 0, free: 0, unified: false }, devices: [], load: { utilization: 0, active: 0, queued: 0 } }
      this._syncRelay()
      return capabilitiesMoved(this._told, this.local)
    }
    const caps = await this.engine.capabilities(fresh ? { fresh: true } : recheck ? { recheck: true } : undefined)
    if (!caps || typeof caps !== 'object') return false
    this.local = caps
    // What the device is decides whether it relays.
    this._syncRelay()
    return capabilitiesMoved(this._told, caps)
  }

  // Memory this device's engine can use for models.
  _usable () {
    const caps = this.local || {}
    const v = caps.memory?.usable ?? caps.memory?.free ?? 0
    return Number.isFinite(v) ? Math.max(0, v) : 0
  }

  // The most this device lends, memory and RAM for experts together: the
  // limit the person set, else what the engine says it lends on its own (a
  // machine whose models share the RAM with its apps keeps some for them),
  // else no limit. Its own requests can always use all it has.
  _limit () {
    if (this.share.memoryLimit > 0) return this.share.memoryLimit
    const lend = this.local?.memory?.lend
    return Number.isFinite(lend) ? Math.max(0, lend) : Infinity
  }

  // What this device lends: the memory its devices can use, within the
  // limit.
  budget () {
    return Math.min(this._usable(), this._limit())
  }

  // Whether the limit holds what this device lends below all it has: the
  // person set one, or the device keeps some of its RAM.
  _limited () {
    if (this.share.memoryLimit > 0) return true
    const all = this._usable() + Math.max(0, this.local?.memory?.ram || 0)
    return this._limit() < all
  }

  // RAM for a mixture of experts' experts that this device lends, within
  // what is left of the limit.
  _lentRam () {
    const ram = this.local?.memory?.ram || 0
    const limit = this._limit()
    return Number.isFinite(limit) ? Math.min(ram, Math.max(0, limit - this.budget())) : ram
  }

  _canStage (budget) {
    if (!this.share.enabled || !this.share.stage) return false
    // A part says what it takes; one that does not is held to nothing.
    if (!(Number.isFinite(budget) && budget > 0)) return false
    // More than the whole device has is a plan made from wrong numbers.
    const total = this.local?.memory?.total
    if (budget > 0 && Number.isFinite(total) && total > 0 && budget > total) return false
    // A part larger than what this device lends now: the head planned it
    // from an advert, and since then the person may have lent less, or apps
    // took the RAM of a machine without a GPU. Taking it anyway would push
    // this device into swap.
    return !(budget > 0 && budget > this.budget() * STAGE_SLACK)
  }

  // Whether the system says memory is short now, so a part would push this
  // device into swap. Free memory alone cannot tell on a Mac, which makes
  // room by compressing other apps' memory; its kernel can.
  async _pressed () {
    try {
      const level = await this.engine?.memoryPressure?.()
      return level === 'warn' || level === 'critical'
    } catch (err) {
      this.emit('warning', err)
      return false
    }
  }

  // Models this device runs whole now, loading included.
  _running () {
    try {
      const list = this.engine?.running?.()
      if (!Array.isArray(list)) return new Set()
      return new Set(list.filter((i) => i && i.key === 'local' && (i.state === 'ready' || i.state === 'starting') && isKey(i.model)).map((i) => i.model))
    } catch (err) {
      this.emit('warning', err)
      return new Set()
    }
  }

  _models () {
    try {
      const list = this.engine?.models?.()
      return Array.isArray(list) ? list.filter((m) => m && isKey(m.id)) : []
    } catch (err) {
      this.emit('warning', err)
      return []
    }
  }

  _advert (scope) {
    const caps = this.local || {}
    const engineInfo = this.engine?.info?.() || null
    const models = this._models()
    const running = this._running()
    const lending = this.share.enabled && !!engineInfo
    const ram = lending ? this._lentRam() : 0
    return {
      v: 1,
      name: scope === 'private' ? this.name : '',
      platform: caps.platform || 'unknown',
      app: this.app,
      memory: {
        total: caps.memory?.total || 0,
        free: caps.memory?.free || 0,
        budget: lending ? this.budget() : 0,
        unified: !!caps.memory?.unified,
        // RAM for a mixture of experts' experts, and beside a discrete GPU
        // for a dense model's first blocks, within what is left of the limit
        // the person set.
        ram,
        dense: ram > 0 && !caps.memory?.unified
      },
      devices: (caps.devices || []).slice(0, 8),
      // Speeds measured here, for the person's own devices only: one that
      // changes would tell a stranger which model was just used.
      compute: { score: caps.compute || estimateCompute(caps.devices || []), tps: scope === 'private' ? { ...this.tps } : {} },
      storage: {
        budget: 0,
        // The disk the models are on, for the person's own devices only:
        // free bytes, and GB/s a model file reads at when experts are paged
        // from it. This device never reads a model from disk for strangers.
        free: scope === 'private' ? caps.storage?.free || 0 : 0,
        read: scope === 'private' ? caps.storage?.read || 0 : 0,
        // Which run now goes only to the person's own devices: strangers
        // learn nothing of what is in use here.
        models: models.slice(0, 64).map((m) => advertModel(m, scope === 'private' && running.has(m.id)))
      },
      load: caps.load || { utilization: 0, active: 0, queued: 0 },
      roles: {
        delegate: lending && (scope === 'private' || this.publicOpts.serve),
        stage: scope === 'private' && lending && this.share.stage && !!this.transport
      },
      engine: engineInfo ? { name: 'llama.cpp', build: engineInfo.build, rpc: engineInfo.rpc } : null,
      policy: {
        maxTokens: scope === 'public' ? (this.limits.publicMaxTokens || ROUTER_DEFAULTS.publicMaxTokens) : (this.limits.privateMaxTokens || ROUTER_DEFAULTS.privateMaxTokens),
        maxContext: this.schedulerOpts.contextLength,
        // Strangers together get one request fewer than the most the app
        // set, or than ROUTER_DEFAULTS (see Router.onrequest).
        concurrency: scope === 'public' ? (this.limits.maxConcurrent || ROUTER_DEFAULTS.maxConcurrent) - 1 : this._concurrency()
      },
      links: scope === 'private' && this.private ? this.private.manager.links() : {},
      // Picture models, for the person's own devices only, while it lends.
      ...(scope === 'private' && this.share.enabled ? { images: this._imageModels() } : {}),
      // Why it lends nothing, for the person's own devices only.
      ...(scope === 'private' && !lending ? { share: { why: this.share.enabled ? 'no-engine' : this.share.why || 'off' } } : {}),
      // The relay it runs for the person's own devices, with its proof that
      // it is this device's, and to each the devices it reaches (_relayFor).
      ...(scope === 'private' && this.private?.relay?.listening ? { relay: { key: b4a.toString(this.private.relay.publicKey, 'hex'), proof: b4a.toString(this.private.relay.proof, 'hex') } } : {}),
      ts: Date.now()
    }
  }

  // Requests this device runs for others at once: the most the app set,
  // else as many as a model loaded here runs at once (the engine's
  // concurrency()), and never fewer than ROUTER_DEFAULTS.maxConcurrent.
  _concurrency () {
    const set = this.limits.maxConcurrent
    if (Number.isInteger(set) && set >= 0) return set
    const engine = this.engine?.concurrency?.()
    return Math.max(ROUTER_DEFAULTS.maxConcurrent, Number.isInteger(engine) ? engine : 0)
  }

  _broadcast () {
    if (this.closed) return
    this._told = this.local
    this.private?.manager.broadcastAdvert()
    this.public?.manager.broadcastAdvert()
  }

  _broadcastSoon () {
    if (this.closed) return
    clearTimeout(this._broadcastTimer)
    this._broadcastTimer = setTimeout(() => this._broadcast(), 1000)
    this._broadcastTimer.unref?.()
  }

  // Tell peers about a change now (models added or removed, for one).
  advertise () {
    this._broadcastSoon()
  }

  // Configuration.

  async configure ({ name, share, scheduler, limits, meshMemory, relay } = {}) {
    await this.ready()
    if (typeof name === 'string') this.name = cleanString(name, 64)
    // Relaying turned off closes what it relays now: those devices go on
    // directly, or not at all.
    if (typeof relay === 'boolean' && relay !== this.relayOpt) {
      this.relayOpt = relay
      this._syncRelay()
    }
    if (share && typeof share === 'object') {
      // A reason given goes with the setting it comes with, and goes with it.
      this.share = cleanShare({ ...this.share, ...share, why: share.why })
      // Lending turned off ends what is lent now; runs already going for
      // others finish.
      if (!this.share.enabled || !this.share.stage) this.pipelines.stopStages()
    }
    if (scheduler && typeof scheduler === 'object') {
      if (MODES.includes(scheduler.mode)) this.schedulerOpts.mode = scheduler.mode
      if (scheduler.weights) this.schedulerOpts.weights = { ...this.schedulerOpts.weights, ...scheduler.weights }
      if (scheduler.constraints) this.schedulerOpts.constraints = { ...this.schedulerOpts.constraints, ...scheduler.constraints }
      if (Number.isInteger(scheduler.contextLength) && scheduler.contextLength >= 512) this.schedulerOpts.contextLength = scheduler.contextLength
    }
    if (limits && typeof limits === 'object') {
      this.limits = { ...this.limits, ...limits }
      Object.assign(this.router.opts, limits)
    }
    // Mesh memory on or off, or for other meshes: what may no longer be
    // answered has stopped already, and the devices hear it now, not in a
    // second.
    if (meshMemory && typeof meshMemory === 'object' && this._meshMemory.configure(meshMemory)) this._broadcast()
    this._broadcastSoon()
    this._update()
  }

  /**
   * Ask the other devices of the mesh memory pool, in the meshes this
   * device shares with (lib/mesh-memory.js MeshMemory.ask). Only while this
   * device is in the pool itself; out of it, nothing is sent and it
   * resolves to { items: [], devices: [], reason: 'off' }. Resolves to
   * { items, devices }; each item names the device it came from.
   */
  async askMemory (query = '', opts = {}) {
    await this.ready()
    if (this.closed) throw closedError()
    return this._meshMemory.ask(query, opts)
  }

  // The mesh memory pool as this device has it: { meshes: [{ id, name }],
  // devices: [{ id, name, online, pool, meshes }] }, pool true for a device
  // that says it is in the pool for this one now.
  meshMemoryReaders () {
    return this._meshMemory.readers()
  }

  async setPublic (opts = {}) {
    await this.ready()
    if (this.closed) throw closedError()
    this.publicOpts = cleanPublic({ ...this.publicOpts, ...opts })
    this.router.opts.servePublic = this.publicOpts.serve
    await this._syncNetwork()
    this._broadcastSoon()
    return { ...this.publicOpts }
  }

  // Private meshes.

  async create (name = '') {
    await this.ready()
    if (this.closed) throw closedError()
    const mesh = this._addMesh(createSecret(), name)
    await this._saveMeshes()
    await this._syncNetwork()
    return { id: mesh.id, name: mesh.name, code: encodeInvite(mesh.secret) }
  }

  async join (code, name = '') {
    await this.ready()
    if (this.closed) throw closedError()
    const secret = decodeInvite(code)
    const known = this.meshList.length
    // One left before: joined again, with the name it had here.
    const left = this.leftList.find((m) => m.id === deriveMesh(secret).id)
    const chosen = cleanMeshName(name)
    const mesh = this._addMesh(secret, chosen || left?.name || '', Date.now(), chosen ? true : !!left?.named)
    // Joined again with the code: it is kept from now on.
    if (mesh.ephemeral) mesh.ephemeral = false
    // Devices already connected for another mesh hear about this one.
    if (this.meshList.length !== known) this.private?.manager.announceMeshes()
    await this._saveMeshes()
    if (left) {
      this.leftList = this.leftList.filter((m) => m !== left)
      await this._saveLeft()
    }
    await this._syncNetwork()
    return { id: mesh.id, name: mesh.name }
  }

  // A mesh's name on this device. Another device's name for it stays as it
  // is. A left one can be renamed too.
  async rename (id, name) {
    await this.ready()
    if (this.closed) throw closedError()
    const clean = cleanMeshName(name)
    const mesh = this.meshList.find((m) => m.id === id)
    const left = mesh ? null : this.leftList.find((m) => m.id === id)
    const target = mesh || left
    if (!target) throw new MeshError('No such mesh', 'ERR_NO_MESH')
    target.name = clean
    target.named = !!clean
    if (mesh && !mesh.ephemeral) await this._saveMeshes()
    if (left) await this._saveLeft()
    this._update()
    return { id: target.id, name: target.name }
  }

  // A mesh left on this device, joined again with the secret it kept.
  async rejoin (id) {
    await this.ready()
    if (this.closed) throw closedError()
    const left = this.leftList.find((m) => m.id === id)
    if (!left) throw new MeshError('No such mesh', 'ERR_NO_MESH')
    const mesh = this._addMesh(left.secret, left.name, Date.now(), left.named)
    this.private?.manager.announceMeshes()
    // Saved as joined before it goes from the left ones: its secret is in
    // one of the two whatever happens in between.
    await this._saveMeshes()
    this.leftList = this.leftList.filter((m) => m !== left)
    await this._saveLeft()
    await this._syncNetwork()
    return { id: mesh.id, name: mesh.name }
  }

  // A left mesh and its secret gone for good: joining it again takes a code.
  async forget (id) {
    await this.ready()
    if (this.closed) throw closedError()
    const left = this.leftList.find((m) => m.id === id)
    if (!left) return false
    this.leftList = this.leftList.filter((m) => m !== left)
    await this._saveLeft()
    this._update()
    return true
  }

  // The meshes left, to join again: [{ id, name, joinedAt, leftAt }], the
  // newest first.
  leftMeshes () {
    return this.leftList.map((m) => ({ id: m.id, name: m.name, joinedAt: m.joinedAt, leftAt: m.leftAt }))
  }

  // Join with a secret the app already has, such as one derived from keys a
  // person's devices share. Not saved: the app supplies it on every start.
  async joinSecret (secret, name = '') {
    await this.ready()
    if (this.closed) throw closedError()
    if (!b4a.isBuffer(secret) || secret.byteLength !== 32) throw new TypeError('A mesh secret is 32 bytes')
    const known = this.meshList.some((m) => m.id === deriveMesh(secret).id)
    const mesh = this._addMesh(b4a.from(secret), name)
    if (!known) {
      mesh.ephemeral = true
      this.private?.manager.announceMeshes()
    }
    await this._syncNetwork()
    return { id: mesh.id, name: mesh.name }
  }

  invite (id) {
    const mesh = this.meshList.find((m) => m.id === id)
    if (!mesh) throw new MeshError('No such mesh', 'ERR_NO_MESH')
    return encodeInvite(mesh.secret)
  }

  async leave (id) {
    await this.ready()
    if (this.closed) throw closedError()
    const mesh = this.meshList.find((m) => m.id === id)
    if (!mesh) return false
    // Kept with its secret, to join again without a code (rejoin), unless it
    // is one the app supplies (joinSecret), which it joins again itself.
    if (!mesh.ephemeral) {
      const left = { id: mesh.id, name: mesh.name, named: mesh.named, secret: mesh.secret, joinedAt: mesh.joinedAt, leftAt: Date.now() }
      this.leftList = [left, ...this.leftList.filter((m) => m.id !== id)].slice(0, MAX_LEFT_MESHES)
      await this._saveLeft()
    }
    this.meshList = this.meshList.filter((m) => m !== mesh)
    // The devices it knew only through this mesh are not its to list now.
    this._forgetMesh(id)
    // Its devices read this one's mesh memory no more, from now.
    this._meshMemory.recheck()
    if (this._meshMemory.sharing) this._broadcast()
    // Peers that shared only this mesh go now, once told; the others hear it.
    await this.private?.manager.announceMeshes()
    await this._saveMeshes()
    await this._syncNetwork()
    return true
  }

  // Devices.

  _loadKnown (saved) {
    for (const d of Array.isArray(saved) ? saved.slice(0, MAX_KNOWN_DEVICES) : []) {
      if (!d || typeof d !== 'object' || !isKey(d.id) || d.id === this.id) continue
      const meshes = Array.isArray(d.meshes) ? d.meshes.filter(isKey).slice(0, 64) : []
      if (meshes.length === 0) continue
      this.known.set(d.id, {
        id: d.id,
        name: cleanString(d.name || '', 64),
        app: cleanString(d.app || '', 64),
        meshes: new Set(meshes),
        seenAt: Number.isSafeInteger(d.seenAt) && d.seenAt > 0 ? d.seenAt : 0
      })
    }
  }

  // A device of the person's meshes, as it is now: its name, its app and the
  // meshes it proved it shares with this one.
  _seen (peer) {
    if (peer.scope !== 'private' || !isKey(peer.id) || !(peer.meshes?.size > 0)) return
    // When it last said it lends its memory for splits (_namedStage).
    if (peer.advert?.roles?.stage === true) peer.lentAt = peer.advert.receivedAt
    const had = this.known.get(peer.id)
    const name = cleanString(peer.advert?.name || had?.name || '', 64)
    const app = cleanString(peer.app || had?.app || '', 64)
    const meshes = new Set(peer.meshes)
    if (had && had.name === name && had.app === app && had.meshes.size === meshes.size && [...meshes].every((m) => had.meshes.has(m))) return
    this.known.delete(peer.id)
    this.known.set(peer.id, { id: peer.id, name, app, meshes, seenAt: Date.now() })
    while (this.known.size > MAX_KNOWN_DEVICES) {
      let oldest = null
      for (const d of this.known.values()) if (!this._online(d.id) && (!oldest || d.seenAt < oldest.seenAt)) oldest = d
      if (!oldest) break
      this.known.delete(oldest.id)
    }
    this._saveKnownSoon()
  }

  // Gone from reach: kept as offline, unless it left every mesh it shared
  // with this one, or this one left them.
  _gone (peer, err) {
    if (peer.scope !== 'private') return
    const had = this.known.get(peer.id)
    if (!had) return
    if (err?.code === 'ERR_NO_MESH_IN_COMMON') this.known.delete(peer.id)
    else had.seenAt = Date.now()
    this._saveKnownSoon()
  }

  _forgetMesh (id) {
    let changed = false
    for (const d of [...this.known.values()]) {
      if (!d.meshes.delete(id)) continue
      changed = true
      if (d.meshes.size === 0) this.known.delete(d.id)
    }
    if (changed) this._saveKnownSoon()
  }

  _online (id) {
    return !!this.private?.manager.peers.has(id)
  }

  _saveKnownSoon () {
    if (this._knownTimer || this.closed) return
    this._knownTimer = setTimeout(() => {
      this._knownTimer = null
      this._saveKnown()
    }, KNOWN_SAVE_DELAY)
    this._knownTimer.unref?.()
  }

  _saveKnown () {
    const list = [...this.known.values()].map((d) => ({ id: d.id, name: d.name, app: d.app, meshes: [...d.meshes], seenAt: d.seenAt }))
    this._knownWrite = this._knownWrite.then(() => this.storage.put('devices', list)).catch((err) => this.emit('warning', err))
    return this._knownWrite
  }

  // The person's devices this one has met in the meshes it is in now and
  // cannot reach now: [{ id, name, app, meshes, seenAt }], seenAt the last
  // time it was reachable. The ones it reaches are in peers().
  offline () {
    const joined = new Set(this.meshList.map((m) => m.id))
    const out = []
    for (const d of this.known.values()) {
      if (this._online(d.id)) continue
      const meshes = [...d.meshes].filter((m) => joined.has(m))
      if (meshes.length > 0) out.push({ id: d.id, name: d.name, app: d.app, meshes, seenAt: d.seenAt, mark: this._marks.get(d.id) })
    }
    return out
  }

  /**
   * Take a device of the person's that cannot be reached now off this
   * device's list (offline()), and the mark on it. A device keeps its id
   * when it is renamed, so a rename never needs this; a device that made new
   * keys is a new device, and its old id stays listed until it is forgotten:
   * a computer or phone whose P2P data was reset or that was set up again, or
   * a peer-llm folder deleted. It is listed again if it connects again.
   * Kept on this device only. Resolves to true when it was listed, false for
   * one connected now, which stays.
   */
  async forgetDevice (id) {
    await this.ready()
    if (this.closed) throw closedError()
    if (!isKey(id) || id === this.id) throw new MeshError('Only another device can be forgotten', 'ERR_BAD_REQUEST')
    if (this._online(id) || !this.known.delete(id)) return false
    await this._saveKnown()
    if (this._marks.set(id, null)) await this.storage.put('marks', this._marks.toJSON())
    this._update()
    return true
  }

  meshes () {
    return this.meshList.map((m) => ({ id: m.id, name: m.name, joinedAt: m.joinedAt, linked: !!m.ephemeral }))
  }

  // The person's word on a device.

  /**
   * Mark another device, the person's own or a stranger's, by its node id:
   * 'prefer' picks it first whenever it can run a request about as fast,
   * at most a quarter slower per token (scheduler PREFER), 'never' plans
   * nothing on it, and for a stranger also runs nothing of its here. null,
   * 'auto' (what the apps call it) or 'normal' (what they called it
   * before) clears the mark.
   * Kept on this device only (storage 'marks', at most MAX_MARKS), never
   * sent. Resolves to deviceMarks().
   */
  async markDevice (id, mark) {
    await this.ready()
    if (this.closed) throw closedError()
    const value = mark === 'auto' || mark === 'normal' || mark === undefined ? null : mark
    if (!isKey(id) || id === this.id || id === b4a.toString(this.keys.public.publicKey, 'hex')) throw new MeshError('Only another device can be marked', 'ERR_BAD_REQUEST')
    if (value !== null && !MARKS.includes(value)) throw new MeshError('A mark is prefer, never or auto', 'ERR_BAD_REQUEST')
    if (!this._marks.set(id, value)) return this.deviceMarks()
    await this.storage.put('marks', this._marks.toJSON())
    // A split of this device's that holds layers there lets them go now,
    // unless it is answering.
    if (value === 'never') {
      for (const [model, s] of [...this.sessions]) if (!s.opening && s.active === 0 && s.stages.some((stage) => stage.id === id)) this._dropSession(model)
    }
    this._update()
    return this.deviceMarks()
  }

  // [{ id, mark }], the one set longest ago first.
  deviceMarks () {
    return this._marks.list()
  }

  _never (id) {
    return this._marks.get(id) === 'never'
  }

  // The Resource and Capability Graphs as the scheduler sees them.

  _trust (node) {
    if (this.trustFn) {
      let v = 0
      try { v = this.trustFn(node) } catch {}
      return typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0
    }
    return this.reputation.get(node)
  }

  // lend: the request is another device's, 'private' for one of the
  // person's own and 'public' for a stranger's.
  _selfNode ({ lend = null } = {}) {
    const advert = validateAdvert(this._advert('private'), { scope: 'private' })
    const node = nodeRecord({ id: this.id, scope: 'private', advert, rtt: 0, reliability: 1, trust: 1, self: true })
    const engine = !!this.engine?.info?.()
    if (lend) {
      // Sharing settings are about other devices' requests: this device
      // lends the memory and RAM its adverts say, within the limit the
      // person set, and reads a model from its disk only for their own.
      node.capacity = engine ? this.budget() : 0
      if (!engine) node.ram = 0
      if (lend === 'public') node.read = 0
    } else {
      // It runs its own with all the memory it has, alone or as a pipeline
      // head, and all its RAM for experts, where it has RAM beside its GPU
      // memory.
      node.capacity = engine ? this._usable() : 0
      const ram = this.local?.memory?.ram
      node.ram = engine && Number.isFinite(ram) && ram > 0 ? ram : 0
      node.dense = node.ram > 0
    }
    node.roles = { delegate: engine, stage: node.roles.stage }
    node.head = engine && !!this.transport
    return node
  }

  graph ({ includePublic = this.publicOpts.use, lend = null } = {}) {
    const nodes = [this._selfNode({ lend })]
    const now = Date.now()
    const managers = [this.private?.manager, includePublic ? this.public?.manager : null].filter(Boolean)
    const ids = []
    for (const m of managers) for (const p of m.peers.values()) ids.push(p.id)
    ids.push(this.id)
    for (const manager of managers) {
      for (const peer of manager.peers.values()) {
        if (!peer.advert || now - peer.advert.receivedAt > ADVERT_TTL) continue
        const mark = this._marks.get(peer.id)
        if (mark === 'never') continue
        // The path's round trip, not the average a transfer on the
        // connection (a stage's layers going out) pushes up.
        const base = { id: peer.id, scope: peer.scope, advert: peer.advert, rtt: peer.minRtt ?? Infinity, reliability: peer.reliability }
        const node = nodeRecord({ ...base, trust: 0 }, ids)
        node.trust = this._trust(node)
        node.name = peer.advert.name
        // A split never runs through a relay: a device reached only through
        // another device's relay takes whole-model requests and is never a
        // stage or a head.
        if (peer.connection?.relay) {
          node.relayed = true
          node.head = false
          node.roles = { ...node.roles, stage: false }
        }
        if (mark === 'prefer') {
          node.prefer = true
          // A stranger the person prefers is at the top of the public
          // range, and still a stranger: never past minTrust 1.
          if (peer.scope === 'public') node.trust = Math.max(node.trust, CEILING)
        }
        nodes.push(node)
      }
    }
    return { self: this.id, nodes }
  }

  peers () {
    const out = []
    const now = Date.now()
    for (const manager of [this.private?.manager, this.public?.manager].filter(Boolean)) {
      for (const peer of manager.peers.values()) {
        const cooling = this.cooldowns.get(peer.id)
        out.push({
          id: peer.id,
          scope: peer.scope,
          // The private meshes it shares with this device.
          meshes: peer.scope === 'private' ? [...peer.meshes] : [],
          name: peer.advert?.name || '',
          app: peer.app,
          lan: peer.lan,
          // The device its connection is relayed through, { id, name }, or
          // null when it is direct.
          via: this._via(peer),
          connections: peer.connections.size,
          rtt: peer.rtt,
          reliability: peer.reliability,
          trust: this._trust({ id: peer.id, scope: peer.scope }),
          // The person's word on it (markDevice): 'prefer', 'never' or null.
          mark: this._marks.get(peer.id),
          memory: peer.advert?.memory || null,
          devices: peer.advert?.devices || [],
          models: peer.advert?.storage.models || [],
          load: peer.advert?.load || null,
          roles: peer.advert?.roles || { delegate: false, stage: false },
          engine: peer.advert?.engine || null,
          // Why it lends nothing now, as it says (LEND_WHY), or null.
          why: peer.advert?.share?.why || null,
          // It says it is in the mesh memory pool for this device.
          meshMemory: peer.scope === 'private' && peer.advert?.meshMemory === true,
          fresh: !!peer.advert && now - peer.advert.receivedAt <= ADVERT_TTL,
          // Milliseconds this device sits out of plans after failing.
          cooldown: cooling && cooling.until > now ? cooling.until - now : 0
        })
      }
    }
    return out
  }

  // Every model this device can reach: its own and its peers'. Each has an
  // alias, "family:tag", for apps that name models the way Ollama does: a
  // local model brings the one its store gave it, one that only other
  // devices have gets one from its name.
  models () {
    const byId = new Map()
    for (const m of this._models()) {
      if (byId.has(m.id)) continue
      byId.set(m.id, { ...modelInfo(m), alias: typeof m.alias === 'string' && m.alias ? m.alias : modelAlias(m.name, m.quant), local: true, peers: [] })
    }
    for (const peer of this.peers()) {
      if (peer.scope === 'public' && !this.publicOpts.use) continue
      if (!peer.roles.delegate || !peer.fresh || peer.mark === 'never') continue
      for (const m of peer.models) {
        let entry = byId.get(m.id)
        if (!entry) {
          entry = { ...modelInfo(m), alias: modelAlias(m.name, m.quant), local: false, peers: [] }
          byId.set(m.id, entry)
        }
        entry.peers.push({ id: peer.id, name: peer.name, scope: peer.scope })
      }
    }
    return distinctAliases([...byId.values()])
  }

  // A model by id, alias ("qwen3.5-0.8b:q4_0" in any case, ":latest" or the
  // family alone when that is unambiguous), name, or an id prefix of at least
  // 8 characters. This device's own models win a tie. No ref: this device's
  // first model, else any.
  resolveModel (ref) {
    const all = this.models()
    if (ref === undefined || ref === null || ref === '') return all.find((m) => m.local) || all[0] || null
    let want = ref
    if (typeof ref === 'object') want = ref.id || ref.alias || ref.name
    if (typeof want !== 'string' || !want.trim()) return null
    const exact = want.trim()
    const lower = exact.toLowerCase()
    const bare = lower.endsWith(':latest') ? lower.slice(0, -':latest'.length) : lower
    const single = (list) => {
      if (list.length <= 1) return list[0] || null
      const local = list.filter((m) => m.local)
      return local.length === 1 ? local[0] : null
    }
    return all.find((m) => m.id === lower) ||
      all.find((m) => m.alias === exact) ||
      all.find((m) => m.alias.toLowerCase() === lower || m.alias.toLowerCase() === bare + ':latest') ||
      all.find((m) => m.name === exact) ||
      all.find((m) => typeof m.name === 'string' && m.name.toLowerCase() === lower) ||
      (!bare.includes(':') && single(all.filter((m) => m.alias.toLowerCase().split(':')[0] === bare))) ||
      (lower.length >= 8 && /^[0-9a-f]+$/.test(lower) && single(all.filter((m) => m.id.startsWith(lower)))) ||
      null
  }

  // A layer plan for a model this device only knows from adverts: enough to
  // tell whether a device can hold it, and how much of it a token reads.
  _plan (model) {
    if (model.local && this.engine?.modelPlan) {
      try {
        const plan = this.engine.modelPlan(model.id)
        if (plan) return plan
      } catch (err) {
        this.emit('warning', err)
      }
    }
    const layers = Math.min(4096, Math.max(1, Number.isInteger(model.layers) ? model.layers : 1))
    const bytes = Number.isFinite(model.bytes) && model.bytes > 0 ? model.bytes : 0
    const plan = {
      arch: model.arch || '',
      name: model.name || '',
      quant: model.quant || null,
      blockCount: layers,
      layerBytes: new Array(layers).fill(bytes / layers),
      kvBytesPerToken: new Array(layers).fill((Number.isFinite(model.kv) ? model.kv : 0) / layers),
      inputBytes: 0,
      outputBytes: 0,
      // Its vision projector loads on the device that runs it.
      otherBytes: model.vision === true ? projectorNeed(model.visionBytes) : 0,
      totalBytes: bytes,
      vocabSize: 0,
      complete: false
    }
    // A mixture of experts reads only the experts it routes to: its owner
    // advertises the bytes one token reads, spread here over the blocks.
    if (Number.isFinite(model.active) && model.active > 0 && model.active < bytes) {
      plan.activeLayerBytes = new Array(layers).fill(model.active / layers)
      plan.activeBytes = model.active
    }
    // Its experts, which the device that runs it may keep in RAM or on its
    // disk, from the advert of a device that has it.
    let experts = Number.isFinite(model.expertBytes) ? model.expertBytes : 0
    for (const peer of experts > 0 ? [] : model.peers || []) {
      const advert = (this.private?.manager.peers.get(peer.id) || this.public?.manager.peers.get(peer.id))?.advert
      experts = advert?.storage.models.find((m) => m.id === model.id)?.expertBytes || 0
      if (experts > 0) break
    }
    if (experts > 0 && experts <= bytes) plan.expertLayerBytes = new Array(layers).fill(experts / layers)
    return plan
  }

  // The Execution Graph for a request, without running it.
  // Strangers' devices only when this device and its own meshes cannot run
  // it: a request that the person's devices can run never leaves them. When
  // neither can, the reasons are about the person's own devices, which they
  // can do something about.
  plan (request = {}, opts = {}) {
    // request.local keeps a request on this device: no other one runs it or
    // holds a part of it.
    if (request.local === true && opts.local !== true) opts = { ...opts, local: true }
    return this._ownOnly(this._idle(this._planModel(request, opts), request), request, opts)
  }

  // A request kept to the person's own devices (an agent's turn, or
  // public: false) that none of them can run, with public use on: when a
  // stranger's device could run it, that is why, cause 'own-only', not
  // memory. A cause that names more stays. Auto asks this of its plan as a
  // whole, not of each model it tries (opts.model), and a device serving
  // another one's request (opts.selfHead) never asks it.
  _ownOnly (result, request, opts) {
    if (result.ok || (result.cause && result.cause !== 'memory') || opts.model || opts.local || opts.selfHead) return result
    if (this.publicOpts.use !== true || this._mayUsePublic(request, opts)) return result
    return this._planModel({ ...request, agent: false, public: true }, opts).ok ? { ...result, cause: 'own-only' } : result
  }

  // Whether a request may be planned on strangers' devices: when the request
  // or the settings say so, and never for an agent's turn (request.agent),
  // whose messages hold what its tools read, the person's notes and files.
  _mayUsePublic (request, opts) {
    return !opts.local && request.agent !== true && (request.public ?? this.publicOpts.use) === true
  }

  _planModel (request, opts) {
    if (isAuto(request.model)) return this._planAuto(request, opts)
    // Images need a model that reads them; llama.cpp would only refuse
    // them once the model had loaded.
    const named = hasImages(request) ? opts.model || this.resolveModel(request.model) : null
    if (named && named.vision !== true) {
      return { ok: false, reason: 'no-model', cause: 'no-vision', reasons: [], considered: 0, need: null, model: { id: named.id, name: named.name, alias: named.alias } }
    }
    const own = this._planOn(request, opts, false)
    const usePublic = this._mayUsePublic(request, opts)
    if (own.ok || !usePublic) return own
    const open = this._planOn(request, opts, true)
    return open.ok ? open : own
  }

  // No model to run here or on a device that lends, while one of the
  // person's own devices has it and lends nothing now: "No model to run"
  // would send the person off to download one. The plan names those devices
  // and why they lend nothing (LEND_WHY), cause 'not-lending', and the
  // message says it (planError). Else the devices that have it which the
  // person set to never use, cause 'never-used'. asked: the model the
  // request named.
  _idle (result, request) {
    if (result.ok || result.cause || (result.reason !== 'no-model' && result.reason !== 'unknown-model')) return result
    const ref = isAuto(request.model) ? null : modelRef(request.model)
    if (result.reason === 'unknown-model' && !ref) return result
    const found = { 'not-lending': [], 'never-used': [] }
    const match = {}
    for (const peer of this.peers()) {
      if (peer.scope !== 'private' || !peer.fresh) continue
      const cause = peer.mark === 'never' ? 'never-used' : peer.roles.delegate ? null : 'not-lending'
      if (!cause || found[cause].length >= MAX_IDLE) continue
      const model = peer.models.find((m) => !ref || namesModel(m, ref))
      if (!model) continue
      match[cause] ||= model
      found[cause].push({ id: peer.id, name: peer.name || 'Device ' + peer.id.slice(0, 6), ...(cause === 'not-lending' ? { why: peer.why || null } : {}) })
    }
    const cause = ['not-lending', 'never-used'].find((c) => found[c].length > 0)
    if (!cause) return result
    // A model asked by its id is named by its alias, as /v1/models lists it.
    const asked = !ref ? '' : /^[0-9a-f]{8,64}$/.test(ref) ? modelAlias(match[cause].name, match[cause].quant) : cleanString(typeof request.model === 'object' ? request.model.id || request.model.alias || request.model.name : request.model, 60).trim()
    return { ...result, cause, idle: found[cause], ...(asked && { asked }) }
  }

  // The public settings, whether it is connected, and how many strangers'
  // devices this one is connected to there now (seen) and how many of those
  // lend models (lending): what it can see, not how big the public mesh is.
  publicMesh () {
    const peers = this.public ? [...this.public.manager.peers.values()] : []
    const now = Date.now()
    const lending = peers.filter((p) => p.advert && now - p.advert.receivedAt <= ADVERT_TTL && p.advert.roles.delegate && p.advert.storage.models.length > 0).length
    return { ...this.publicOpts, connected: !!this.public, seen: peers.length, lending }
  }

  // opts.model: the model request.model names, when the caller has it
  // already (_planAuto plans every model it lists).
  _planOn (request, { exclude = [], local = false, selfHead = false, lend = null, model: named = null } = {}, usePublic) {
    const model = named || this.resolveModel(request.model)
    if (!model) return { ok: false, reason: request.model ? 'unknown-model' : 'no-model', reasons: [], considered: 0, need: null }
    const graph = this.graph({ includePublic: usePublic, lend })
    if (local) graph.nodes = graph.nodes.filter((n) => n.self)
    if (exclude.length) graph.nodes = graph.nodes.filter((n) => n.self || !exclude.includes(n.id))
    // This device failed to run it: plan around it.
    if (exclude.includes(this.id)) {
      for (const n of graph.nodes) if (n.self) { n.roles = { delegate: false, stage: false }; n.head = false }
    }
    // Serving another device's request: this device runs it, alone or as the
    // head, so no other device may be picked to run the whole thing.
    if (selfHead) for (const n of graph.nodes) if (!n.self) n.models = []
    for (const node of graph.nodes) {
      const seen = this.observed.get(node.id + ':' + model.id)
      if (seen) node.msPerToken = seen
      else if (node.tps?.[model.id]) node.msPerToken = 1000 / node.tps[model.id]
    }
    // What this device can guess tokens ahead with for the model, from its
    // own store: the scheduler counts its memory when this device runs it.
    const me = graph.nodes.find((n) => n.self)
    const guessers = this._guessers(model.id)
    if (me && guessers) Object.assign(me, guessers)
    const constraints = { ...this.schedulerOpts.constraints, ...request.constraints }
    // Private only unless this device may use the public mesh.
    if (!usePublic) constraints.minTrust = Math.max(constraints.minTrust || 0, 1)
    const mode = MODES.includes(request.mode) ? request.mode : this.schedulerOpts.mode
    const contextLength = Number.isInteger(request.contextLength) && request.contextLength > 0 ? request.contextLength : this.schedulerOpts.contextLength
    const layerPlan = this._plan(model)
    const run = (nodes, bounds = null) => schedule(
      { model: { id: model.id }, mode, contextLength, constraints: bounds ? { ...constraints, ...bounds } : constraints },
      { self: graph.self, nodes },
      layerPlan,
      { weights: this.schedulerOpts.weights }
    )
    // Devices that failed a moment ago sit out while others can run it.
    const cooling = this._cooling()
    const rested = cooling.size > 0 ? graph.nodes.filter((n) => n.self || !cooling.has(n.id)) : graph.nodes
    let result = run(rested)
    let skipped = rested !== graph.nodes
    // A pipeline this device already heads keeps serving: a new one would
    // load every stage's layers again, and a device whose usable memory is
    // its free memory counts the layers it holds now as used. It is also
    // what runs when the scheduler picks a pipeline headed here, whatever
    // stages it would pick.
    // A plan that reads experts from disk is slow, so the pipeline in memory
    // wins over it too, and over a dense model partly in RAM.
    const live = mode !== 'delegate' && !local ? this._livePlan(model.id, exclude) : null
    const partly = !!result.tiers && !result.placement
    if (live && (!result.ok || result.storage || partly || (result.mode === 'pipeline' && result.executor === this.id))) {
      result = { ...live, need: result.need, reasons: result.reasons, considered: result.considered }
    } else if (!result.ok && skipped) {
      result = run(graph.nodes)
      skipped = false
    } else if (result.storage && skipped) {
      // And before reading from disk, a device that failed a moment ago is
      // tried in memory.
      const all = run(graph.nodes)
      if (all.ok && !all.storage) {
        result = all
        skipped = false
      }
    }
    if (skipped) for (const n of graph.nodes) if (cooling.has(n.id)) result.reasons.push({ id: n.id, reason: 'cooldown' })
    // Its size too, which tells a small model (the web search's smallModel):
    // with its name alone, no model was ever small to the apps.
    result.model = { id: model.id, name: model.name, alias: model.alias, ...(model.bytes > 0 ? { bytes: model.bytes } : {}), ...(model.vision === true ? { vision: true } : {}) }
    if (!result.ok) Object.assign(result, this._why(result, graph.nodes, run, mode, constraints))
    if (result.ok) {
      const nodes = new Map(graph.nodes.map((n) => [n.id, n]))
      const name = (id) => {
        const n = nodes.get(id)
        return n?.self ? (this.name || 'This device') : (n?.name || 'Device ' + id.slice(0, 6))
      }
      result.route = {
        mode: result.mode,
        executor: result.executor,
        executorName: name(result.executor),
        local: result.executor === this.id,
        // A stranger's device: apps say so instead of "your devices".
        public: nodes.get(result.executor)?.scope === 'public',
        stages: result.stages.map((s) => ({ id: s.id, name: name(s.id), layers: s.layers })),
        // Which devices run it and the memory each holds for it, as the
        // planner counts it, in device order.
        devices: devicesOf(result, name, this.id, layerPlan)
      }
      // Planned as an agent's turn, on the person's own devices only. The
      // caller checks for this: an app that asks through a bridge of its
      // own hears from the route whether the mark arrived (lib/agent.js).
      if (request.agent === true && !usePublic) result.route.agent = true
      // It reads experts from the disk: apps say it will be slow.
      if (result.storage) result.route.storage = true
      // How this device guesses tokens ahead for it: a model it runs already
      // as it started, a new one as the plan says (result.guess). Other
      // devices decide for themselves, and the answer's end says how theirs
      // went.
      const running = result.executor === this.id ? this._runningGuess(model.id, result) : undefined
      const guesses = running === undefined ? result.guess?.kind : running?.kind
      if (guesses) result.route.guesses = guesses
    }
    return result
  }

  // { guesses, guessAuto } for this device's node in a plan: what the engine
  // can guess ahead with for a model (LlamaEngine.guesses), or null when it
  // cannot say.
  _guessers (modelId) {
    if (typeof this.engine?.guesses !== 'function') return null
    try {
      const guesses = this.engine.guesses(modelId)
      return Array.isArray(guesses) && guesses.length ? { guesses, guessAuto: this.engine.guessing?.auto !== false } : null
    } catch (err) {
      this.emit('warning', err)
      return null
    }
  }

  // How a llama-server that runs a plan here guesses ahead already, as
  // { kind } or null; undefined when none runs it yet, so the plan's own
  // choice stands.
  _runningGuess (modelId, result) {
    const key = result.live ? this.sessions.get(modelId)?.layout?.key : result.mode === 'pipeline' ? null : 'local'
    if (!key) return undefined
    let list = []
    try { list = this.engine?.running?.() || [] } catch {}
    const inst = list.find((i) => i?.model === modelId && i.key === key && (i.state === 'ready' || i.state === 'starting'))
    if (!inst) return undefined
    return typeof inst.guess === 'string' ? { kind: inst.guess } : null
  }

  // The pipeline this device heads for a model, as a plan, while every
  // device in it is still connected. One still opening counts.
  _livePlan (modelId, exclude = []) {
    const s = this.sessions.get(modelId)
    if (!s || s.failed || !this.engine || exclude.includes(this.id)) return null
    const silent = this._silent()
    for (const stage of s.stages) {
      if (stage.head) continue
      if (exclude.includes(stage.id) || !this.router.peer(stage.id) || silent.has(stage.id) || this._never(stage.id)) return null
    }
    return {
      ok: true,
      mode: 'pipeline',
      executor: this.id,
      head: this.id,
      stages: s.stages.map((stage) => ({ ...stage })),
      estimate: { ...s.estimate },
      live: true
    }
  }

  // Why nothing can run a request, for the message a person sees. The
  // scheduler says that no device, or set of devices, can; the graph and
  // its notes say what is missing.
  _why (result, nodes, run, mode, constraints) {
    if (result.reason !== 'not-enough-memory' && result.reason !== 'no-executor') return {}
    const bound = (key) => typeof constraints[key] === 'number' && !Number.isNaN(constraints[key]) ? constraints[key] : DEFAULT_CONSTRAINTS[key]
    // It would run with any round trip: the round trips are why.
    const far = run(nodes, { maxLatencyMs: FAR, maxStageLatencyMs: FAR })
    if (far.ok) {
      const executor = nodes.find((n) => n.id === far.executor)
      if (far.mode === 'pipeline' && far.estimate.latency > bound('maxStageLatencyMs')) return { cause: 'stage-latency', bound: bound('maxStageLatencyMs') }
      if (executor && !executor.self && executor.rtt > bound('maxLatencyMs')) return { cause: 'latency', bound: bound('maxLatencyMs') }
    }
    if (result.reason === 'no-executor') return {}
    // No device with the model can lead a split. That is why when a split
    // was asked for, or when one that could would run it; otherwise a person
    // who never asked for a split hears about memory.
    if (result.reasons.some((r) => r.reason === 'no-head')) {
      const id = result.model?.id
      const heads = nodes.map((n) => (n.engine && n.models?.includes?.(id) ? { ...n, head: true } : n))
      if (mode === 'pipeline' || run(heads).ok) return { cause: 'no-head' }
    }
    // Devices that lend memory to other devices' pipelines.
    const lenders = nodes.filter((n) => !n.self && n.scope === 'private' && n.roles?.stage && n.capacity > LAYER_DEFAULTS.reserve)
    if (mode === 'pipeline' && lenders.length === 0) return { cause: 'no-lenders' }
    // It would run if every device ran the same llama.cpp: the build is why.
    if (result.reasons.some((r) => r.reason === 'engine')) {
      const engine = nodes.find((n) => n.engine)?.engine
      if (engine && run(nodes.map((n) => (n.engine ? { ...n, engine } : n))).ok) return { cause: 'engine' }
    }
    return { cause: 'memory' }
  }

  // A device that just failed sits out of plans for a while, longer each
  // time, unless nothing else can run a request. Busy is not a failure, and
  // an error that is the request's own would happen anywhere.
  _cool (id, err = null) {
    if (!isKey(id) || id === this.id || this.closed) return
    if (err && typeof err === 'object') {
      if (isBusy(err) || REQUEST_ERRORS.has(err.code) || err.code === 'ERR_ABORTED') return
      if (this._counted.has(err)) return
      this._counted.add(err)
    }
    const now = Date.now()
    const last = this.cooldowns.get(id)
    if (last && now - last.at < INCIDENT) return
    // Failures long past are forgotten.
    const strikes = last && now - last.until < COOLDOWN_MAX ? Math.min(last.strikes + 1, 16) : 1
    this.cooldowns.set(id, { strikes, at: now, until: now + Math.min(COOLDOWN_MAX, COOLDOWN * 2 ** (strikes - 1)) })
    this._update()
  }

  _warm (id) {
    if (this.cooldowns.delete(id)) this._update()
  }

  // The device a request went to (`executor`) says a stage of its split
  // failed: `named`. That rests the named device here and leaves the
  // executor in the plans, on its word alone, so the word counts only for a
  // device that can be a stage of its split for this device's request: one
  // of this device's own private peers, in a mesh with the executor, that
  // said it lends its memory for splits in an advert still in date (one
  // that just stopped lending may be why the split failed), or one it met
  // in such a mesh that has gone from here too (a device that lost its
  // power is gone for both). This device cannot see the split itself.
  // Returns the device the failure counts against: the one named; null for
  // one this device never met (nobody rests, and the executor plans around
  // it); or the executor, when what it says cannot be, or it has named
  // NAMED_PER_MINUTE devices in the last minute already.
  _namedStage (executor, named, now = Date.now()) {
    if (named === executor) return executor
    const said = (this._named.get(executor) || []).filter((at) => now - at < NAMED_WINDOW)
    said.push(now)
    this._named.delete(executor)
    this._named.set(executor, said)
    if (this._named.size > MAX_NAMERS) this._named.delete(this._named.keys().next().value)
    if (said.length > NAMED_PER_MINUTE) return executor
    const peers = this.private?.manager.peers
    const peer = peers?.get(named)
    if (!peer) {
      // A stranger is never a stage.
      if (this.public?.manager.peers.has(named)) return executor
      const met = this.known.get(named)
      const asked = peers?.get(executor)
      return met && asked && [...met.meshes].some((id) => asked.meshes.has(id)) ? named : null
    }
    if (!this._sharing(executor).has(named)) return executor
    return peer.lentAt > 0 && now - peer.lentAt <= ADVERT_TTL ? named : executor
  }

  // The devices that sit out of plans while others can run a request: those
  // that failed a moment ago, and those gone silent (_silent).
  _cooling (now = Date.now()) {
    const out = this._silent(now)
    for (const [id, c] of this.cooldowns) if (c.until > now) out.add(id)
    return out
  }

  // Devices whose connections have sent nothing, not even the answer to a
  // ping, for longer than a ping and its answer take (pingInterval +
  // probeTimeout): their power went, or their program froze, with their
  // connections left open. A live device answers every ping whatever its
  // model is doing. They sit out of plans at once, instead of until their
  // connections time out (the peer timeout, 20 s), which is how one device
  // losing power with others used to send an answer from one silent device
  // to the next until its tries ran out.
  _silent (now = Date.now()) {
    const out = new Set()
    const answer = this.router?.opts.probeTimeout > 0 ? this.router.opts.probeTimeout : ROUTER_DEFAULTS.probeTimeout
    for (const p of [this.private, this.public]) {
      const manager = p?.manager
      if (!manager) continue
      const after = (manager.opts?.pingInterval || 5000) + answer
      for (const [id, peer] of manager.peers) {
        let heard = -Infinity
        for (const conn of peer.connections) if (conn.opened && !conn.closed && typeof conn.lastSeen === 'number') heard = Math.max(heard, conn.lastSeen)
        if (heard > -Infinity && now - heard > after) out.add(id)
      }
    }
    return out
  }

  // Run a chat. Yields { delta } events, the first with the route, then
  // returns the final event with finish_reason, usage, timings and route.
  async * chat (request = {}, { signal } = {}) {
    await this.ready()
    const body = request.body || { messages: request.messages }
    return yield * this._run({ ...request, kind: 'chat', body }, signal)
  }

  async * complete (request = {}, { signal } = {}) {
    await this.ready()
    const body = request.body || { prompt: request.prompt }
    return yield * this._run({ ...request, kind: 'completion', body }, signal)
  }

  // Only known fields, within this device's own limits, whoever runs it.
  _cleanBody (kind, body) {
    const maxTokens = this.limits.privateMaxTokens || ROUTER_DEFAULTS.privateMaxTokens
    const limits = { maxTokens, defaultMaxTokens: Math.min(2048, maxTokens) }
    try {
      return kind === 'completion' ? cleanCompletionBody(body, limits) : cleanChatBody(body, limits)
    } catch (err) {
      throw new MeshError(err.message, 'ERR_BAD_REQUEST')
    }
  }

  // A device that fails before the first token is left out and the request
  // planned again. One that fails once the answer has begun hands it to
  // another device, which carries it on from what the caller has; the
  // caller hears of it in a { delta: {}, recovered } event. request.recover
  // false turns that off.
  //
  // A request that waits before its answer starts says so: { delta: {},
  // waiting: { reason, ahead } }, then { delta: {}, waiting: false } once it
  // stops waiting. It waits on the device that runs it while other answers
  // hold the memory its model needs ('memory'), or here when every device
  // that can run it said it is busy ('busy'): then it asks them again after
  // BUSY_WAIT, twice as long each time up to BUSY_WAIT_MAX, until its time
  // runs out.
  async * _run (request, signal) {
    if (this.closed) throw closedError()
    if (signal?.aborted) throw new MeshError('Stopped', 'ERR_ABORTED')
    request = { ...request, body: this._cleanBody(request.kind, request.body) }
    // What the caller has of the answer so far, in the order it came, and
    // the route it was first told.
    const answer = { started: false, route: null, role: false, tools: false, tokens: 0, parts: [] }
    const recovered = []
    const exclude = []
    let lastError = null
    // While the answer moves to another device: the failure that cut it off.
    let broken = null
    // A device failed under it before the answer began.
    let lost = false
    // Tokens of the parts that failed, for the usage at the end.
    let spent = 0
    let attempts = 0
    let unreached = 0
    const begun = Date.now()
    // The longest other devices may spend on the request, all parts together.
    const { defaultTimeout, maxTimeout, memoryWait, silentAfter } = this.router.opts
    const limit = Math.min(request.timeout > 0 ? request.timeout : defaultTimeout, maxTimeout)
    // Devices that said they were busy, with their name and why when they
    // said: they are asked again once no other device can run it.
    const busy = new Map()
    // Since when every device that can run it has been short of memory.
    let short = 0
    let pause = BUSY_WAIT
    // It waited somewhere: later tries get only what is left of `limit`.
    let waited = false
    // The caller was told it waits, and not yet that it waits no more.
    let told = false
    // The device the last try lost, to name when another try follows.
    let gone = null
    for (;;) {
      if (attempts++ >= MAX_ATTEMPTS) throw broken?.error || lastError || new MeshError('No device could run it', 'ERR_NO_ROUTE')
      const left = Math.round(limit - (Date.now() - begun))
      // Out of time after a failure: nothing more is tried.
      if (left <= 0 && (broken || lastError)) throw broken?.error || lastError
      // An answer goes on with the model it began with, as the run mode
      // says, else wherever the devices left can run it (_carryOnPlan), as
      // does one whose device failed before it began.
      let plan = this.plan(broken ? { ...request, model: { id: broken.model } } : request, { exclude })
      if (!plan.ok && (broken || lost)) plan = this._carryOnPlan(request, broken?.model, exclude) || plan
      if (!plan.ok) {
        // Every device that can run it is busy just now: wait, then ask
        // them again. An answer that has begun waits too, without a word:
        // the caller has its text, and hears only that it moved.
        if (isBusy(lastError) && busy.size > 0 && left > pause) {
          const said = [...busy.entries()].map(([id, b]) => ({ id, ...b }))
          const whys = new Set(said.map((d) => d.why))
          const why = whys.size === 1 ? said[0].why : null
          // Short of memory on every device that can run it: other apps hold
          // that memory, which seldom frees up soon. After memoryWait the
          // request ends with that, instead of holding its caller for the
          // whole of its time.
          let nap = pause
          if (why === 'memory' && memoryWait > 0) {
            short ||= Date.now()
            const rest = short + memoryWait - Date.now()
            if (rest <= 0) throw broken ? broken.error : new MeshError(`${listNames(said.map((d) => d.name))} ${said.length === 1 ? 'is' : 'are'} short of memory: close some apps there, or pick a smaller model`, 'ERR_BUSY', { why: 'memory' })
            nap = Math.min(pause, rest)
          } else {
            short = 0
          }
          if (!answer.started) {
            told = true
            yield { delta: {}, waiting: { reason: 'busy', ahead: 0, ...(why ? { why } : {}), devices: said.slice(0, 8).map((d) => ({ id: d.id, name: d.name, ...(d.why ? { why: d.why } : {}) })) } }
          }
          await sleepFor(nap, signal)
          if (this.closed) throw closedError()
          for (let i = exclude.length - 1; i >= 0; i--) if (busy.has(exclude[i])) exclude.splice(i, 1)
          busy.clear()
          pause = Math.min(BUSY_WAIT_MAX, pause * 2)
          waited = true
          attempts = 0
          continue
        }
        if (broken) throw broken.error
        if (lastError) throw lastError
        throw new MeshError(planError(plan), 'ERR_NO_ROUTE', { plan })
      }
      // The last try lost its device and this one follows: the caller hears
      // that the device is not answering and that more is tried, until words
      // come again. With nothing left to try, the error above said it all.
      if (gone) {
        const from = gone
        gone = null
        if (!told) {
          told = true
          yield { delta: {}, waiting: silentWait(from.id, from.name) }
          if (this.closed) throw closedError()
        }
      }
      const body = broken ? carryOn(request, answer) : request.body
      // Tokens of the answer this part's prompt carries.
      const carried = body === request.body ? 0 : answer.tokens
      const timeout = broken || waited ? Math.max(1, left) : request.timeout
      const local = plan.executor === this.id
      // Here, waiting for room on this device ends with the request's time.
      let events = local
        ? this._local({ ...request, body }, plan, signal, false, Math.max(1, left))
        : this.router.remote(plan.executor, { kind: request.kind, model: { id: plan.model.id }, body, timeout }, { signal })
      // A model not loaded here yet takes a while to start, and a split
      // being built more so, while its devices load their layers: the
      // caller hears that, as it does when another device loads one for
      // it, with no device named, since it is this one.
      if (local && !this._ready(plan)) events = noteSlowStart(events, LOADING_NOTE, { waiting: { reason: 'busy', ahead: 0, why: 'loading' } })
      // A device that carries the answer on says again who speaks. It goes
      // on from what the caller has (llama.cpp's assistant prefill), so all
      // it says is new, even when it begins the way the answer did ("1"
      // after "1" in "11").
      const resumed = !!broken
      // Whether the run under this one is over, by its end or by throwing,
      // and whether anything at all came from it.
      let closed = false
      let heard = false
      const next = () => events.next().then((step) => {
        heard = true
        return step
      }, (err) => {
        closed = true
        throw err
      })
      let tokens = 0
      // When this part's first token came: another device's speed counts
      // from there, as this one's own does (llama.cpp's timings), without
      // the wait for its turn, its model to load or the prompt.
      let firstAt = 0
      // The step being waited for, kept while the caller is told of a wait.
      let pending = null
      try {
        for (;;) {
          // A close ends the run here too, whatever is still queued.
          if (this.closed) throw closedError()
          if (!pending) {
            pending = next()
            pending.catch(noop)
          }
          // Another device was writing the answer and has gone quiet: the
          // caller hears it once, while this goes on waiting for the device
          // and, when it is gone, moves the answer.
          if (!local && answer.started && !told && silentAfter > 0) {
            let timer = null
            const quiet = new Promise((resolve) => {
              timer = setTimeout(resolve, silentAfter, SILENT)
              timer.unref?.()
            })
            let first
            try {
              first = await Promise.race([pending, quiet])
            } finally {
              clearTimeout(timer)
            }
            if (first === SILENT) {
              told = true
              yield { delta: {}, waiting: silentWait(plan.executor, plan.route.executorName) }
              continue
            }
          }
          const { value, done } = await pending
          pending = null
          if (this.closed) throw closedError()
          if (done) {
            closed = true
            if (!local) {
              this.reputation.record(plan.executor, 'success')
              this._warm(plan.executor)
              const after = (value?.usage?.completion_tokens || tokens) - 1
              const ms = after > 0 && firstAt > 0 ? (Date.now() - firstAt) / after : 0
              if (Number.isFinite(ms) && ms > 0) this._observe(plan.executor + ':' + plan.model.id, ms)
            }
            if (told) {
              told = false
              yield { delta: {}, waiting: false }
            }
            if (!answer.started) yield { delta: {}, route: plan.route }
            // One that had nothing more to say still took it on.
            if (broken) yield this._recovered(broken, plan, recovered)
            return lastEvent(value, plan.route, recovered, { spent, tokens, carried, first: answer.route })
          }
          if (value?.waiting !== undefined && !value.delta) {
            const waiting = cleanWaiting(value.waiting)
            if (waiting) waited = true
            if (waiting === undefined || (waiting === false && !told)) continue
            told = !!waiting
            // On another device: which one, and why when it says.
            yield { delta: {}, waiting: waiting && !local ? { ...waiting, devices: [{ id: plan.executor, name: plan.route.executorName, ...(waiting.why ? { why: waiting.why } : {}) }] } : waiting }
            if (this.closed) throw closedError()
            continue
          }
          if (!value?.delta) continue
          if (hasToken(value.delta) && tokens++ === 0) firstAt = Date.now()
          // The caller knows who speaks already.
          const delta = resumed && answer.role ? withoutRole(value.delta) : value.delta
          if (resumed && Object.keys(delta).length === 0) continue
          if (told) {
            told = false
            yield { delta: {}, waiting: false }
          }
          if (!answer.started) {
            answer.started = true
            answer.route = plan.route
            yield { delta: {}, route: plan.route }
            if (this.closed) throw closedError()
          }
          // The first new text from the device that took the answer on.
          if (broken) {
            yield this._recovered(broken, plan, recovered)
            broken = null
            if (this.closed) throw closedError()
          }
          note(answer, delta)
          yield { delta }
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'ERR_ABORTED' || this.closed) throw err
        // The request's own error ends it. When it was carrying an answer on
        // (its context full on that device, say), the caller hears of the
        // failure that cut the answer off instead.
        if (REQUEST_ERRORS.has(err?.code)) throw broken ? broken.error : err
        // A device that failed: the stage that went away, or the executor. A
        // pipeline here that stalled names neither, and is built again. This
        // device's own pipeline knows its stages; another device's word for
        // a stage of its split counts only as far as _namedStage takes it.
        const stalled = local && plan.mode === 'pipeline' && err?.stall === true
        const named = isKey(err?.peer) && err.peer !== this.id ? (local ? err.peer : this._namedStage(plan.executor, err.peer)) : undefined
        const failed = named !== undefined ? named : stalled ? null : plan.executor
        // Busy is not a failure.
        if (failed && failed !== this.id && !isBusy(err)) {
          this.reputation.record(failed, 'failure')
          this._cool(failed, err)
        }
        // A device that said it is busy is asked again once no other one can
        // run it, before the answer begins and while it moves.
        if (failed && isBusy(err) && (!answer.started || broken)) busy.set(failed, { name: this._nameOf(failed, plan.route), why: cleanBusyWhy(err.why) })
        spent += tokens
        if (answer.started && !broken) {
          // Tokens went out: another device carries the answer on, or it
          // ends here.
          if (recovered.length >= MAX_RECOVERIES || !recoverable(request, answer, err, Date.now() - begun < limit)) throw err
          const from = failed || plan.executor
          broken = { error: err, model: plan.model.id, from, fromName: this._nameOf(from, plan.route), afterTokens: answer.tokens, code: err.code }
          // The move gets tries and waits of its own.
          attempts = 0
          lastError = null
          pause = BUSY_WAIT
          short = 0
        } else {
          lastError = err
          if (failed && !isBusy(err)) lost = true
        }
        if (failed) exclude.push(failed)
        // A try that never reached its device (gone silent, or not connected
        // any more) does not use up the request's tries: the device is left
        // out now, so the next try goes elsewhere, and the request's time
        // and MAX_UNREACHED still bound them. Nor does a split here that a
        // stage refused or left before the answer began: once no device is
        // left to split it with, it runs on one that holds the model
        // (_carryOnPlan), as it would with one such stage.
        if (!local && !heard && !isKey(err?.peer) && UNREACHED.has(err?.code) && unreached++ < MAX_UNREACHED) attempts--
        else if (local && plan.mode === 'pipeline' && !answer.started && named && !isBusy(err) && unreached++ < MAX_UNREACHED) attempts--
        this.emit('reroute', { from: failed || plan.executor, error: err })
        // A device that went silent or away: when another try follows, the
        // caller hears which one it was (below, once that try is planned).
        if (!local && silentAfter > 0 && (UNREACHED.has(err?.code) || err?.stall === true)) {
          const from = failed || plan.executor
          gone = { id: from, name: this._nameOf(from, plan.route) }
        }
      } finally {
        // The caller stopped reading: stop the run, here or on the other
        // device.
        if (!closed) await events.return().catch(noop)
      }
    }
  }

  // Where an answer goes on when a device failed under it and no device can
  // run it as the request plans it. The run mode (one device, or split) is
  // how the mesh plans an answer while its devices hold: once one fails, the
  // answer goes on as the devices left can run it, on one device or split,
  // so a split that lost its only other device goes on on one that holds
  // the whole model, before its first words or after them. `model`: the
  // model an answer that has begun goes on with. With model 'auto' the mesh
  // picked that model, so when no device can run it now, the mesh picks
  // again, as it does before an answer begins, in the run mode and then in
  // any. null when nothing can.
  _carryOnPlan (request, model, exclude) {
    const mode = MODES.includes(request.mode) ? request.mode : this.schedulerOpts.mode
    const tries = []
    if (model && mode !== 'auto') tries.push({ ...request, model: { id: model }, mode: 'auto' })
    if (model && isAuto(request.model)) tries.push(request)
    if ((!model || isAuto(request.model)) && mode !== 'auto') tries.push({ ...request, mode: 'auto' })
    for (const next of tries) {
      const plan = this.plan(next, { exclude })
      if (plan.ok) return plan
    }
    return null
  }

  // The event that says the answer moved to another device, kept for the
  // route at the end.
  _recovered (broken, plan, recovered) {
    const info = { from: broken.from, fromName: broken.fromName, to: plan.executor, toName: plan.route.executorName, afterTokens: broken.afterTokens, code: broken.code }
    // With model 'auto', the model it went on with when no device could
    // run the one it began with.
    if (plan.model.id !== broken.model) info.model = { id: plan.model.id, name: plan.model.name, alias: plan.model.alias }
    recovered.push(info)
    return { delta: {}, recovered: { ...info } }
  }

  // A device's name as the route gives it, else as its advert does.
  _nameOf (id, route) {
    if (id === this.id) return this.name || 'This device'
    const named = route?.stages?.find((s) => s.id === id)?.name
    return named || this.router.peer(id)?.advert?.name || 'Device ' + id.slice(0, 6)
  }

  // Run on this device: alone, or as the head of a pipeline.
  // `lend`: the request is another device's, so llama-server, if it starts
  // for it, keeps within the memory the person lends. `timeout` (ms): the
  // longest it waits for room here.
  async * _local (request, plan, signal, lend = false, timeout = 0) {
    if (!this.engine) throw new MeshError('This device has no engine', 'ERR_NO_ENGINE')
    let session = null
    if (plan.mode === 'pipeline') {
      try {
        session = await this._session(plan)
      } catch (err) {
        // A stage that refused, was not ready in time or went away while the
        // pipeline was built. Here too for a request from another device,
        // which only hears that this one failed.
        if (isKey(err?.peer)) this._cool(err.peer, err)
        throw err
      }
      // A pipeline built before keeps its stages: for another device's
      // request, only one whose stages all share a mesh with it.
      if (request.stagesFrom && session.stages.some((s) => !s.head && !request.stagesFrom.has(s.id))) throw new MeshError('A device that holds part of this model is busy', 'ERR_BUSY', { why: 'slots' })
    }
    // A run has a stop of its own: the caller's, its pipeline failing (so
    // the caller hears at once instead of when llama-server has been
    // stopped), or the run stalling.
    const run = new AbortController()
    const onstop = () => run.abort(signal.reason)
    if (signal?.aborted) run.abort(signal.reason)
    else signal?.addEventListener('abort', onstop, { once: true })
    if (session) {
      session.active++
      session.runs.add(run)
    }
    const started = Date.now()
    // The run's pace, and a watch on each stage's connection while it runs:
    // a stage whose power went answers nothing, not even a ping, and
    // llama-server here would wait on it until its connection timed out.
    // One that goes silent ends the pipeline at once, as one that went away
    // does, and the answer moves.
    const pace = { last: 0, ms: null }
    const watches = (session?.peers || []).map((id) => this.router.probe(this.router.peer(id)?.connection, () => this.pipelines.lose(session.session, id), () => pace.ms))
    try {
      const options = { signal: run.signal, layout: session?.layout || null }
      if (timeout > 0) options.timeout = timeout
      if (lend && this._limited()) options.budget = { memory: this.budget(), ram: this._lentRam() }
      // A new llama-server guesses ahead as the plan counted its memory for,
      // or not at all. A pipeline built before was planned then: one that
      // starts again under it decides from this device's memory.
      if (typeof this.engine.guesses === 'function' && !plan.live) options.guess = plan.guess ? { kind: plan.guess.kind, ngram: plan.guess.ngram !== false, ...(plan.guess.id ? { id: plan.guess.id } : {}) } : null
      // A stranger's request stops none of this device's models to load its
      // own: it is busy instead.
      if (lend === 'public') options.evict = false
      const events = untilDone(this.engine.run(plan.model.id, { kind: request.kind, body: request.body }, options))
      const final = yield * watchStall(session ? paced(events, pace) : events, run, this.router?.opts.stallTimeout ?? ROUTER_DEFAULTS.stallTimeout)
      const n = final?.usage?.completion_tokens
      const tps = final?.timings?.predicted_per_second || (n ? n / ((Date.now() - started) / 1000) : 0)
      if (tps > 0 && !session) this.tps[plan.model.id] = this.tps[plan.model.id] ? this.tps[plan.model.id] * 0.7 + tps * 0.3 : tps
      // Every stage did its part.
      if (session) for (const id of session.peers) this._warm(id)
      return final
    } catch (err) {
      if (!session || signal?.aborted) throw err
      // A stage that went away or ended its part says more than llama.cpp
      // stopping under it, and so does the failure that stopped this run.
      if (session.error?.peer || (run.signal.aborted && session.error)) throw session.error
      // llama.cpp names the endpoint it could not reach: that stage's device.
      if (err && typeof err === 'object' && !err.peer && typeof err.endpoint === 'string') {
        const i = session.layout.rpc.indexOf(err.endpoint)
        if (i >= 0) err.peer = session.peers[i]
      }
      // Here too for a request from another device, which plans its next
      // try there.
      if (isKey(err?.peer)) this._cool(err.peer, err)
      // A stalled pipeline has llama-server waiting on a stage that will not
      // answer, or stuck itself: it goes too.
      if ((DEAD_PIPELINE.has(err?.code) || err?.stall === true) && this.sessions.get(plan.model.id) === session) this._dropSession(plan.model.id, err)
      throw err
    } finally {
      for (const w of watches) clearInterval(w)
      signal?.removeEventListener('abort', onstop)
      if (session) {
        session.active--
        session.lastUsed = Date.now()
        session.runs.delete(run)
      }
    }
  }

  // The pipeline for a model, built once and shared by the requests that use
  // it.
  async _session (plan) {
    const modelId = plan.model.id
    for (;;) {
      const current = this.sessions.get(modelId)
      if (!current) break
      if (current.opening) {
        await current.opening.catch(noop)
        continue
      }
      // Keep a pipeline that still has all its devices, even when a new plan
      // would differ: rebuilding means every stage loads its layers again.
      // One whose stage failed was dropped already.
      const silent = this._silent()
      if (!current.failed && current.stages.every((s) => s.head || (this.router.peer(s.id) && !silent.has(s.id) && !this._never(s.id)))) {
        current.lastUsed = Date.now()
        return current
      }
      this._dropSession(modelId)
      break
    }
    // A stage serves one head at a time: sessions being let go are released
    // before this one asks for stages.
    if (this._drops.size > 0) await Promise.all([...this._drops])
    if (this.closed) throw closedError()
    if (this.sessions.has(modelId)) return this._session(plan)
    const entry = { session: null, stages: plan.stages, estimate: plan.estimate || null, peers: [], layout: null, close: null, lastUsed: Date.now(), active: 0, failed: false, error: null, opening: null, abort: new AbortController(), runs: new Set() }
    entry.opening = this.pipelines.open(modelId, plan.stages, { signal: entry.abort.signal })
    this.sessions.set(modelId, entry)
    let opened
    try {
      opened = await entry.opening
    } catch (err) {
      if (this.sessions.get(modelId) !== entry) throw entry.error || new MeshError('The pipeline was closed', 'ERR_CLOSED')
      this.sessions.delete(modelId)
      throw err
    } finally {
      entry.opening = null
    }
    entry.session = opened.session
    entry.peers = opened.peers
    entry.close = opened.close
    entry.layout = { key: opened.session, rpc: opened.endpoints, split: opened.split, head: opened.head }
    // Dropped while it opened (the network went off, the mesh closed).
    if (this.sessions.get(modelId) !== entry) {
      opened.close()
      throw entry.error || new MeshError('The pipeline was closed', 'ERR_CLOSED')
    }
    this.emit('pipeline', { model: plan.model, stages: plan.stages })
    return entry
  }

  // llama-server stops before the tunnels under it close: cut them first and
  // it aborts, and macOS keeps a crash report for every abort. A pipeline
  // still being built gives up, and is let go once its stages are released.
  _dropSession (modelId, err = null) {
    const s = this.sessions.get(modelId)
    if (!s) return Promise.resolve()
    this.sessions.delete(modelId)
    s.failed = true
    if (err && !s.error) s.error = err
    const opening = s.opening
    if (opening) s.abort.abort()
    // Runs on a pipeline that failed end now with its error, while
    // llama-server is still being stopped before the tunnels close.
    if (err) for (const run of s.runs) run.abort(err)
    const done = (async () => {
      if (opening) await opening.catch(noop)
      const key = s.layout?.key
      if (key) await this._release(modelId, key, { now: !!err })
      try {
        s.close?.()
      } catch (err) {
        this.emit('warning', err)
      }
    })()
    this._drops.add(done)
    done.then(() => this._drops.delete(done))
    return done
  }

  // Stops llama-server for a pipeline. The engine forgets an instance as it
  // starts stopping, so a second call would not wait: both get this stop.
  _release (modelId, key, { now = false } = {}) {
    const id = modelId + ':' + key
    const current = this._releases.get(id)
    if (current) {
      // A stop under way may still wait for SIGTERM: cut it short.
      if (now && !current.now) {
        current.now = true
        Promise.resolve(this.engine?.release?.(modelId, key, { now })).catch((err) => this.emit('warning', err))
      }
      return current.stopping
    }
    const entry = { now, stopping: null }
    entry.stopping = Promise.resolve()
      .then(() => this.engine?.release?.(modelId, key, { now }))
      .catch((err) => this.emit('warning', err))
      .finally(() => this._releases.delete(id))
    this._releases.set(id, entry)
    return entry.stopping
  }

  _dropSessions (err = null) {
    return Promise.all([...this.sessions.keys()].map((model) => this._dropSession(model, err)))
  }

  // llama-server for a pipeline stopped on its own: the session under it is
  // no use, and the next request builds a new one.
  _instanceChanged (event) {
    // A model loaded or let go here: the person's other devices hear it
    // soon, so they send it here instead of loading it somewhere again.
    if (event?.key === 'local' && ['ready', 'stopped', 'crashed'].includes(event.state)) this._broadcastSoon()
    if (event?.state !== 'crashed' || typeof event.key !== 'string' || event.key === 'local') return
    const s = this.sessions.get(event.model)
    if (s?.layout?.key !== event.key) return
    this._dropSession(event.model, new MeshError('llama.cpp stopped while it ran the pipeline', 'ERR_ENGINE_CRASHED'))
  }

  _reapSessions () {
    const now = Date.now()
    for (const [model, s] of [...this.sessions]) {
      if (!s.opening && s.active === 0 && now - s.lastUsed > PIPELINE_IDLE) this._dropSession(model)
    }
    // Cooldowns whose failures are forgotten.
    for (const [id, c] of [...this.cooldowns]) if (now - c.until >= COOLDOWN_MAX) this.cooldowns.delete(id)
    for (const [id, r] of [...this._redials]) if (now - r.at >= REDIAL_WINDOW) this._redials.delete(id)
    for (const [id, said] of [...this._named]) if (!said.some((at) => now - at < NAMED_WINDOW)) this._named.delete(id)
  }

  _observe (key, ms) {
    this.observed.delete(key)
    this.observed.set(key, ms)
    if (this.observed.size > MAX_OBSERVED) this.observed.delete(this.observed.keys().next().value)
  }

  // The private peers that share a mesh with `id` (as this device knows from
  // what each proved to it), `id` included.
  _sharing (id) {
    const peers = this.private?.manager.peers
    const asker = peers?.get(id)
    const out = new Set([id])
    if (!asker) return out
    for (const p of peers.values()) if ([...p.meshes].some((m) => asker.meshes.has(m))) out.add(p.id)
    return out
  }

  // A request another device sent here.
  async * _serve (request, { signal, peer }) {
    if (request.kind === 'image') return yield * this._serveImage(request, { signal, peer })
    const isPublic = peer.scope === 'public'
    // A stranger the person set to never use gets nothing here, and hears
    // only what it would with serving off.
    if (isPublic && this._never(peer.id)) throw new MeshError('This device does not run models for the public mesh', 'ERR_NOT_SERVING')
    if (!this.share.enabled) throw new MeshError('This device is not lending its compute', 'ERR_NOT_SERVING')
    const model = this._models().find((m) => m.id === request.model.id)
    if (!model) throw new MeshError('This device does not have that model', 'ERR_NO_MODEL')
    // Public requests only ever run on this device alone. Private ones may use
    // this device's own private peers as stages, but never go further, and
    // only those that share a mesh with the device that asked: a device in
    // two meshes never hands one mesh's prompts to the other's devices.
    const sharing = isPublic ? null : this._sharing(peer.id)
    const outside = isPublic ? [] : [...(this.private?.manager.peers.keys() ?? [])].filter((id) => !sharing.has(id))
    // A model about to load here is planned with memory as it is now: a
    // graphics card another program held at the last look may be free.
    if (!this._running().has(model.id)) {
      const moved = await this._refreshCapabilities({ fresh: true }).catch((err) => { this.emit('warning', err); return false })
      if (moved) this._broadcastSoon()
      if (signal?.aborted) throw new MeshError('Stopped', 'ERR_ABORTED')
    }
    const plan = this.plan({ model: { id: model.id }, public: false, mode: isPublic ? 'delegate' : undefined }, { local: isPublic, selfHead: true, lend: isPublic ? 'public' : 'private', exclude: outside })
    if (!plan.ok) throw new MeshError(planError(plan), 'ERR_NO_ROUTE')
    if (plan.executor !== this.id) throw new MeshError('This device cannot hold that model now', 'ERR_NO_ROUTE')
    // Loading a model for another device while the system says memory is
    // short would push this one into swap. One that runs here already
    // needs no more. Busy, so the device that asked tries another, and asks
    // here again a little later when no other one can run it. Short memory
    // here may last a long while (other apps hold it), so the request does
    // not wait here for it.
    // The person's other devices hear why; a stranger only that it is busy.
    if (!this._running().has(model.id) && await this._pressed()) {
      throw isPublic ? new MeshError('This device is busy', 'ERR_BUSY') : new MeshError('Memory is short on the device that has this model', 'ERR_BUSY', { why: 'memory' })
    }
    let final
    try {
      // Room taken by other answers here comes free when they end: the
      // request waits here for it, as long as it may run, and the device
      // that asked hears it waits. A model that is not loaded yet takes a
      // while to start: the person's device that asked hears that too.
      let events = this._local(sharing ? { ...request, stagesFrom: sharing } : request, plan, signal, isPublic ? 'public' : true, request.timeout)
      if (!this._loaded(model.id) && !isPublic) events = noteSlowStart(events, LOADING_NOTE, { waiting: { reason: 'busy', ahead: 0, why: 'loading' } })
      final = yield * events
    } catch (err) {
      // A stage busy with another head makes this device busy for the
      // request, so the device that asked does not count it as a failure.
      if (isBusy(err) && err.code !== 'ERR_BUSY') throw new MeshError('A device that holds part of this model is busy', 'ERR_BUSY', { why: 'slots' })
      throw err
    }
    // The person's own device that asked hears how the split went: the
    // layers each device ran, by name. A stranger's request never splits.
    const devices = isPublic ? null : servedDevices(plan.route)
    return { done: true, ...final, route: { mode: plan.mode, stages: plan.stages.length, ...(devices ? { devices } : {}) } }
  }

  // Whether a model is loaded on this device and ready to answer: alone, or
  // for the pipeline whose layout has that key.
  _loaded (modelId, key = 'local') {
    return (this.engine?.running?.() || []).some((i) => i?.model === modelId && i.key === key && i.state === 'ready')
  }

  // Whether a plan here runs on a model loaded already: alone, or as the
  // head of the very split it plans (_livePlan).
  _ready (plan) {
    if (plan.mode !== 'pipeline') return this._loaded(plan.model.id)
    const key = plan.live === true ? this.sessions.get(plan.model.id)?.layout?.key : null
    return !!key && this._loaded(plan.model.id, key)
  }

  status () {
    return {
      id: this.id,
      name: this.name,
      network: this.networkEnabled,
      connected: { private: !!this.private, lan: !!this.private?.lan, public: !!this.public },
      meshes: this.meshes(),
      public: this.publicMesh(),
      marks: this.deviceMarks(),
      share: { ...this.share, budget: this.budget() },
      scheduler: {
        mode: this.schedulerOpts.mode,
        weights: { ...this.schedulerOpts.weights },
        constraints: { ...this.schedulerOpts.constraints },
        contextLength: this.schedulerOpts.contextLength
      },
      engine: this.engine?.info?.() || null,
      local: this.local,
      peers: this.peers(),
      offline: this.offline(),
      left: this.leftMeshes(),
      models: this.models().map((m) => ({ id: m.id, name: m.name, alias: m.alias, bytes: m.bytes, active: m.active, layers: m.layers, quant: m.quant, local: m.local, peers: m.peers, ...(m.vision ? { vision: true, visionBytes: m.visionBytes } : {}) })),
      pipelines: [...this.sessions.entries()].filter(([, s]) => s.session).map(([model, s]) => ({ model, stages: s.stages, active: s.active })),
      images: this.imageModels(),
      meshMemory: this._meshMemory.status(),
      relay: this._relayStatus()
    }
  }

  // Pictures.

  // This device's picture models, as its images hook lists them.
  _imageModels () {
    if (!this.images) return []
    try {
      return cleanImageModels(this.images.models())
    } catch (err) {
      this.emit('warning', err)
      return []
    }
  }

  // The picture models this device and the person's other devices make
  // pictures with: [{ id, name, local, peers: [{ id, name }] }]. Strangers'
  // devices never count.
  imageModels () {
    const byId = new Map()
    for (const m of this._imageModels()) byId.set(m.id, { ...m, local: true, peers: [] })
    for (const p of this._imagePeers()) {
      for (const m of p.advert.images) {
        if (!byId.has(m.id)) byId.set(m.id, { ...m, local: false, peers: [] })
        byId.get(m.id).peers.push({ id: p.id, name: p.advert.name || 'Device ' + p.id.slice(0, 6) })
      }
    }
    return [...byId.values()]
  }

  // The person's own devices that say they make pictures now.
  _imagePeers () {
    const now = Date.now()
    const out = []
    for (const p of this.private?.manager.peers.values() || []) {
      if (p.scope !== 'private' || !p.advert || now - p.advert.receivedAt > ADVERT_TTL || this._never(p.id)) continue
      if (Array.isArray(p.advert.images) && p.advert.images.length > 0) out.push(p)
    }
    return out
  }

  // Where to make a picture with `model` (any when null): this device when
  // it can, else the nearest of the person's own devices that can, those
  // that failed a moment ago last and those the person prefers first.
  _imageTarget (model, exclude = []) {
    const has = (list) => list.some((m) => !model || m.id === model)
    if (this.images && !exclude.includes(this.id) && has(this._imageModels())) return { id: this.id, self: true, name: this.name || 'This device' }
    const cooling = this._cooling()
    const later = (p) => this._marks.get(p.id) === 'prefer' ? 0 : 1
    const peers = this._imagePeers().filter((p) => !exclude.includes(p.id) && has(p.advert.images))
    peers.sort((a, b) => (cooling.has(a.id) - cooling.has(b.id)) || (later(a) - later(b)) || ((a.minRtt ?? Infinity) - (b.minRtt ?? Infinity)) || (a.id < b.id ? -1 : 1))
    const p = peers[0]
    return p ? { id: p.id, self: false, name: p.advert.name || 'Device ' + p.id.slice(0, 6) } : null
  }

  /**
   * Make a picture on this device or another of the person's own devices,
   * never a stranger's. request: { prompt, negativePrompt?, width?, height?,
   * steps?, seed?, model?, timeout? } (or those in request.body). Yields
   * { route } when a device starts on it, { progress: { phase, step, steps,
   * ... } } as it goes, and { waiting } while every device that can make it
   * is busy; returns { png, mime, width, height, seed, steps, model, ms,
   * bytes, route }, the PNG checked.
   */
  async * image (request = {}, { signal } = {}) {
    await this.ready()
    if (this.closed) throw closedError()
    if (signal?.aborted) throw new MeshError('Stopped', 'ERR_ABORTED')
    let body
    try {
      body = cleanImageBody(request.body ?? request)
    } catch (err) {
      throw new MeshError(err.message, 'ERR_BAD_REQUEST')
    }
    const { defaultTimeout, maxTimeout } = this.router.opts
    const limit = Math.min(request.timeout > 0 ? request.timeout : defaultTimeout, maxTimeout)
    const begun = Date.now()
    const exclude = []
    const busy = new Set()
    let pause = BUSY_WAIT
    let lastError = null
    let told = false
    let attempts = 0
    for (;;) {
      const left = Math.round(limit - (Date.now() - begun))
      if (left <= 0 && lastError) throw lastError
      const target = attempts < MAX_ATTEMPTS ? this._imageTarget(body.model || null, exclude) : null
      if (!target) {
        // Every device that makes it is busy just now: wait, then ask again.
        if (isBusy(lastError) && busy.size > 0 && left > pause) {
          told = true
          yield { waiting: { reason: 'busy', ahead: 0 } }
          await sleepFor(pause, signal)
          if (this.closed) throw closedError()
          for (let i = exclude.length - 1; i >= 0; i--) if (busy.has(exclude[i])) exclude.splice(i, 1)
          busy.clear()
          pause = Math.min(BUSY_WAIT_MAX, pause * 2)
          attempts = 0
          continue
        }
        if (lastError) throw lastError
        throw new MeshError(body.model ? 'None of your devices has that picture model' : 'None of your devices can make pictures', 'ERR_NO_ROUTE', { plan: { ok: false, reason: 'no-model', cause: 'no-images' } })
      }
      attempts++
      const route = { mode: 'image', executor: target.id, executorName: target.name, local: target.self }
      const events = target.self
        ? this._makeImage(body, signal, left)
        : this.router.remote(target.id, { kind: 'image', body, timeout: Math.max(1, left) }, { signal })
      let started = false
      let closed = false
      try {
        for (;;) {
          if (this.closed) throw closedError()
          let step
          try {
            step = await events.next()
          } catch (err) {
            closed = true
            throw err
          }
          if (this.closed) throw closedError()
          if (step.done || step.value?.done) {
            closed = step.done
            if (told) yield { waiting: false }
            if (!started) yield { route }
            if (!target.self) this._warm(target.id)
            const final = step.value || {}
            return { png: final.png, ...cleanImageInfo(final.image), route }
          }
          const waiting = cleanWaiting(step.value?.waiting)
          if (waiting !== undefined) {
            if (waiting === false && !told) continue
            told = !!waiting
            yield { waiting }
            continue
          }
          const progress = cleanProgress(step.value?.progress)
          if (!progress) continue
          if (told) {
            told = false
            yield { waiting: false }
          }
          if (!started) {
            started = true
            yield { route }
          }
          yield { progress }
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'ERR_ABORTED' || this.closed) throw err
        // The request's own: any device would refuse it the same way.
        if (err?.code === 'ERR_BAD_REQUEST' || err?.code === 'ERR_BAD_PROMPT') throw err
        // Once a picture has begun, a failure ends it: nothing is half made.
        if (started) throw err
        if (!target.self && !isBusy(err)) {
          this.reputation.record(target.id, 'failure')
          this._cool(target.id, err)
        }
        if (isBusy(err)) busy.add(target.id)
        exclude.push(target.id)
        lastError = err
      } finally {
        if (!closed) await events.return?.().catch(noop)
      }
    }
  }

  // A picture another of the person's devices asked for.
  async * _serveImage (request, { signal, peer }) {
    if (peer?.scope !== 'private') throw new MeshError('Pictures are made only for your own devices', 'ERR_NOT_SERVING')
    if (!this.share.enabled || !this.images) throw new MeshError('This device does not make pictures for others', 'ERR_NOT_SERVING')
    return yield * this._makeImage(request.body, signal, request.timeout)
  }

  // Make a picture here with the images hook, one at a time: yields
  // { progress } and returns { done: true, image, png }.
  async * _makeImage (body, signal, timeout = 0) {
    const models = this._imageModels()
    if (models.length === 0) throw new MeshError('This device has no picture model', 'ERR_NO_MODEL')
    if (body.model && !models.some((m) => m.id === body.model)) throw new MeshError('This device does not have that picture model', 'ERR_NO_MODEL')
    if (this._imaging) throw new MeshError('This device is making another picture', 'ERR_BUSY')
    if (signal?.aborted) throw new MeshError('Stopped', 'ERR_ABORTED')
    this._imaging = true
    // A stop of its own: the caller's, or the caller leaving early.
    const controller = new AbortController()
    const onstop = () => controller.abort(signal.reason)
    signal?.addEventListener('abort', onstop, { once: true })
    const queue = []
    let wake = null
    let settled = false
    let result
    let failure = null
    let info = {}
    const started = Date.now()
    const onProgress = (p) => {
      const progress = cleanProgress(p)
      if (!progress || settled) return
      if (progress.phase === 'start') info = progress
      // Only the latest is kept until it is read.
      if (queue.length > 0) queue[queue.length - 1] = { progress }
      else queue.push({ progress })
      wake?.()
    }
    const job = Promise.resolve().then(() => this.images.generate({ ...body }, { signal: controller.signal, onProgress, timeout }))
    job.then((value) => { result = value }, (err) => { failure = err }).finally(() => {
      settled = true
      this._imaging = false
      wake?.()
    })
    try {
      for (;;) {
        while (queue.length > 0) yield queue.shift()
        if (settled) break
        await new Promise((resolve) => { wake = resolve })
        wake = null
      }
      if (failure) {
        const code = typeof failure.code === 'string' && /^ERR_[A-Z_]{1,40}$/.test(failure.code) ? failure.code : 'ERR_ENGINE'
        throw new MeshError(failure.message || 'The picture could not be made', code)
      }
      const out = result instanceof Uint8Array ? { png: result } : result || {}
      let checked
      try {
        checked = checkPng(out.png)
      } catch (err) {
        throw new MeshError(err.message, 'ERR_BAD_OUTPUT')
      }
      const image = cleanImageInfo({ seed: info.seed, steps: info.steps, ...out, png: undefined, width: checked.width, height: checked.height, bytes: checked.png.byteLength, ms: Date.now() - started, model: out.model || body.model })
      return { done: true, image, png: checked.png }
    } finally {
      signal?.removeEventListener('abort', onstop)
      if (!settled) controller.abort(new MeshError('Stopped', 'ERR_ABORTED'))
    }
  }

  // Safe to call more than once and at any time, before ready() included.
  close () {
    if (!this._closing) this._closing = this._close()
    return this._closing
  }

  async _close () {
    this.closed = true
    this._meshMemory.close()
    await this.opening?.catch(noop)
    // After the open: it starts these.
    for (const t of this._timers) clearInterval(t)
    this._timers = []
    await this._networkTask.catch(noop)
    // llama-server first, then the tunnels under it.
    await this._dropSessions()
    const stages = this.pipelines?.destroy()
    await Promise.allSettled([this._stopPrivate(), this._stopPublic()])
    this.router?.close()
    await stages
    this.engine?.off?.('instance', this._oninstance)
    this.engine?.off?.('devices', this._ondevices)
    clearTimeout(this._broadcastTimer)
    clearTimeout(this._updateTimer)
    clearTimeout(this._lookTimer)
    if (this._knownTimer) {
      clearTimeout(this._knownTimer)
      this._knownTimer = null
      await this._saveKnown()
    }
    await this._knownWrite
    if (this.keys) await this.storage.put('reputation', this.reputation.toJSON()).catch(noop)
  }

  // Model 'auto': the smallest model that is up to the request, among those
  // that can run it now (lib/routing.js). As in plan(), the person's own
  // devices come first: a stranger's model only when none of theirs can
  // run the request, not even a smaller one. And a device that failed a
  // moment ago sits out while any model can run the request without it,
  // not only while another device has the same model. The route says what
  // was picked and why, in choice.
  _planAuto (request, opts = {}) {
    const prompt = request.body ? request.body.prompt : request.prompt
    const kind = request.kind || (typeof prompt === 'string' ? 'completion' : 'chat')
    const body = request.body || (kind === 'completion' ? { prompt } : { messages: request.messages })
    const assessment = assessRequest({ kind, body })
    const contextLength = Number.isInteger(request.contextLength) && request.contextLength > 0 ? request.contextLength : this.schedulerOpts.contextLength
    // The person's own devices' models first. Strangers' wait for a second
    // pass, at most MAX_STRANGER_MODELS of them, those most strangers have
    // first: each is planned on its own, and an advert costs a stranger
    // nothing.
    const ownModels = []
    const theirs = []
    for (const m of this.models()) (m.local || m.peers.some((p) => p.scope === 'private') ? ownModels : theirs).push(m)
    theirs.sort((a, b) => b.peers.length - a.peers.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const openModels = ownModels.concat(theirs.slice(0, MAX_STRANGER_MODELS))
    const exclude = Array.isArray(opts.exclude) ? opts.exclude : []
    const cooling = [...this._cooling()].filter((id) => !exclude.includes(id))
    const usePublic = this._mayUsePublic(request, opts)
    let choice = null
    let refusal = null
    for (const open of usePublic ? [false, true] : [false]) {
      for (const out of cooling.length ? [[...exclude, ...cooling], exclude] : [exclude]) {
        const planFor = (m) => this.plan({ ...request, model: m.id, public: open }, { ...opts, exclude: out, model: m })
        const c = chooseModel(open ? openModels : ownModels, assessment, planFor, { self: this.id, contextLength })
        // A refusal is about the person's own devices, all of them.
        if (!open) refusal = c
        if (c.ok) {
          choice = c
          break
        }
      }
      if (choice) break
    }
    const why = { level: assessment.level, reasons: assessment.reasons }
    if (choice) {
      const plan = choice.plan
      // The pick as pages hear it: which model, not its size.
      const { bytes, ...picked } = plan.model
      plan.choice = { model: picked, tier: choice.tier, ...why }
      if (plan.route) plan.route.choice = plan.choice
      return plan
    }
    // The refusal of the model that came nearest says what is missing.
    const plan = refusal.plan ? { ...refusal.plan } : { ok: false, reason: refusal.reason || 'no-model', reasons: [], considered: 0, need: null }
    if (refusal.cause) plan.cause = refusal.cause
    plan.choice = { model: null, tier: null, ...why }
    return plan
  }
}

// A device's name for a log line.
function logName (name, none = 'a device without a name') {
  return typeof name === 'string' && name ? name : none
}

// A device's connection over the internet swarm that no relay carries:
// the one a relay knows it by and relays over. The lowest round trip of
// those.
function swarmConnection (peer) {
  let best = null
  for (const conn of peer.connections) {
    if (conn.closed || !conn.opened || conn.lan || conn.relay) continue
    if (!best || (conn.rtt ?? Infinity) < (best.rtt ?? Infinity)) best = conn
  }
  return best
}

function stopLookups (p, key) {
  for (const timer of p.lookups.get(key) || []) clearTimeout(timer)
  p.lookups.delete(key)
}

async function leaveTopic ({ swarm, lan }, topic) {
  if (swarm) await swarm.leave(topic).catch(noop)
  if (lan) {
    try {
      await lan.leave(topic)
    } catch {}
  }
}

function modelInfo (m) {
  const out = { id: m.id, name: typeof m.name === 'string' ? m.name : '', bytes: m.bytes, layers: m.layers, arch: m.arch, quant: m.quant, ctx: m.ctx, kv: m.kv }
  if (Number.isFinite(m.active) && m.active > 0) out.active = m.active
  // Its size in parameters, which model 'auto' sorts by, and the bytes of
  // its experts.
  if (Number.isSafeInteger(m.params) && m.params > 0) out.params = m.params
  if (Number.isFinite(m.expertBytes) && m.expertBytes > 0) out.expertBytes = m.expertBytes
  // It reads images, with a vision projector of this many bytes.
  if (m.vision === true) {
    out.vision = true
    if (Number.isFinite(m.visionBytes) && m.visionBytes > 0) out.visionBytes = m.visionBytes
  }
  return out
}

// What a model's owner tells peers about it. running: it is loaded here now.
function advertModel (m, running = false) {
  const out = { id: m.id, name: m.name, bytes: m.bytes, layers: m.layers, arch: m.arch, quant: m.quant, ctx: m.ctx, kv: m.kv }
  if (running) out.running = true
  // Bytes one generated token reads: all of a dense model, the routed
  // experts' share of a mixture of experts.
  if (Number.isFinite(m.active) && m.active > 0) out.active = Math.round(m.active)
  // Its size in parameters, and the bytes of its experts.
  if (Number.isSafeInteger(m.params) && m.params > 0) out.params = m.params
  if (Number.isFinite(m.expertBytes) && m.expertBytes > 0) out.expertBytes = Math.round(m.expertBytes)
  // It reads images, and the bytes of its vision projector, which loads
  // with it.
  if (m.vision === true) {
    out.vision = true
    if (Number.isFinite(m.visionBytes) && m.visionBytes > 0) out.visionBytes = Math.round(m.visionBytes)
  }
  return out
}

// Engines and executors end a run with { done: true, ... }, returned or
// yielded. Yields the other events and returns that one; a caller that stops
// early closes the source.
async function * untilDone (source) {
  const it = typeof source?.next === 'function' ? source : source[Symbol.asyncIterator]()
  let closed = false
  try {
    for (;;) {
      const { value, done } = await it.next()
      if (done) {
        closed = true
        return value || null
      }
      if (value?.done) return value
      yield value
    }
  } catch (err) {
    closed = true
    throw err
  } finally {
    if (!closed) await it.return?.()
  }
}

// What a chat returns: how it ended, and the route it took. When another
// device ran it, `served` says how it did (alone or as a pipeline head).
function finalEvent (final, route) {
  const { done, route: served, ...rest } = final || {}
  const out = { finish_reason: 'stop', ...rest, route }
  if (served && served.mode) out.route = { ...route, served }
  return out
}

// The same for an answer that moved: the route of the device that finished
// it with the moves (and why the model was picked, from the first route),
// and usage as if it had not moved. The completion tokens are every part's
// (spent: the parts that failed, tokens: this one's as counted here), and
// the prompt tokens the last part's less the answer its prompt carried,
// which those count already.
function lastEvent (final, route, recovered, { spent, tokens, carried, first }) {
  const out = finalEvent(final, route)
  if (recovered.length === 0) return out
  out.route = { ...out.route, recovered: recovered.map((r) => ({ ...r })) }
  if (first?.choice && !out.route.choice) out.route.choice = first.choice
  const usage = out.usage || {}
  const prompt = Number.isSafeInteger(usage.prompt_tokens) ? Math.max(0, usage.prompt_tokens - carried) : 0
  const completion = spent + (Number.isSafeInteger(usage.completion_tokens) ? usage.completion_tokens : tokens)
  out.usage = { ...usage, prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  return out
}

// A delta with part of the answer in it, not the role alone.
function hasToken (delta) {
  return !!delta && (!!delta.content || !!delta.reasoning_content || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0))
}

function withoutRole (delta) {
  if (!('role' in delta)) return delta
  const { role, ...rest } = delta
  return rest
}

// Keeps what the caller has been given of an answer.
function note (answer, delta) {
  if (delta.role) answer.role = true
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) answer.tools = true
  for (const field of ['reasoning_content', 'content']) {
    const text = delta[field]
    if (typeof text !== 'string' || !text) continue
    const last = answer.parts.at(-1)
    if (last?.field === field) last.text += text
    else answer.parts.push({ field, text })
  }
  if (hasToken(delta)) answer.tokens++
}

function textOf (answer, field) {
  return answer.parts.filter((p) => p.field === field).map((p) => p.text).join('')
}

// Whether another device may carry an answer on after this failure: any
// failure of a device, as before an answer begins, while the request has
// time left and before any tool call went out. A timeout with time left is
// the device's own: a stall, or a shorter limit of its own.
function recoverable (request, answer, err, inTime) {
  if (request.recover === false || answer.tools || !inTime) return false
  // A grammar starts again from its beginning, and what follows would not
  // fit the text before it.
  if (request.body.response_format && textOf(answer, 'content')) return false
  return !REQUEST_ERRORS.has(err?.code) && !ANSWER_ENDS.has(err?.code)
}

// The request for a device that carries an answer on. A chat ends with what
// the assistant has said so far, which llama.cpp continues (its assistant
// prefill): the text, or the reasoning while no text has come yet, since
// llama.cpp b12063 goes on inside an open reasoning block too. A
// completion's prompt ends with the text so far. max_tokens is what is
// left.
function carryOn (request, answer) {
  const body = request.body
  const content = textOf(answer, 'content')
  const reasoning = request.kind === 'completion' ? '' : textOf(answer, 'reasoning_content')
  if (!content && !reasoning) return body
  const left = Number.isInteger(body.max_tokens) ? Math.max(1, body.max_tokens - answer.tokens) : body.max_tokens
  if (request.kind === 'completion') return { ...body, prompt: body.prompt + content, max_tokens: left }
  const messages = [...body.messages]
  const last = messages.at(-1)
  if (last?.role === 'assistant' && !last.tool_calls) {
    // The request began the answer itself: it goes on from there, in that
    // message, since llama.cpp refuses two assistant messages at the end.
    const merged = { ...last, content: goOn(last.content, content) }
    if (reasoning) merged.reasoning_content = (last.reasoning_content || '') + reasoning
    messages[messages.length - 1] = merged
  } else {
    messages.push(reasoning ? { role: 'assistant', content, reasoning_content: reasoning } : { role: 'assistant', content })
  }
  return { ...body, messages, max_tokens: left }
}

// A message's content with text added at its end. In a list of parts the
// text goes on in the last part: a chat template puts a blank line between
// parts.
function goOn (start, text) {
  if (!Array.isArray(start)) return (typeof start === 'string' ? start : '') + text
  const parts = [...start]
  const end = parts.at(-1)
  if (end?.type === 'text' && typeof end.text === 'string') parts[parts.length - 1] = { ...end, text: end.text + text }
  else parts.push({ type: 'text', text })
  return parts
}

// The events of a run, keeping `pace.ms`: a moving average of the time
// between its words.
async function * paced (source, pace) {
  let closed = false
  try {
    for (;;) {
      const step = await source.next()
      if (step.done) {
        closed = true
        return step.value
      }
      if (hasToken(step.value?.delta)) {
        const now = Date.now()
        if (pace.last) pace.ms = pace.ms === null ? now - pace.last : pace.ms + 0.2 * (now - pace.last - pace.ms)
        pace.last = now
      }
      yield step.value
    }
  } catch (err) {
    closed = true
    throw err
  } finally {
    if (!closed) await source.return?.()
  }
}

const STALLED = Symbol('stalled')

// The events of a run on this device. Once its first token is in, a run
// that gives nothing for `ms` has stalled (llama-server waiting on a stage
// that stopped answering, say): it is stopped through `controller` and ends
// with ERR_TIMEOUT.
async function * watchStall (source, controller, ms) {
  let token = false
  let closed = false
  try {
    for (;;) {
      const pending = source.next()
      const step = token && ms > 0 ? await untilStall(pending, ms) : await pending
      if (step === STALLED) {
        const err = new MeshError('The model stopped answering', 'ERR_TIMEOUT', { stall: true })
        controller.abort(err)
        // The run ends once it sees the stop; nothing here waits for it.
        closed = true
        pending.catch(noop)
        Promise.resolve(source.return?.()).catch(noop)
        throw err
      }
      if (step.done) {
        closed = true
        return step.value
      }
      if (hasToken(step.value?.delta)) token = true
      yield step.value
    }
  } catch (err) {
    closed = true
    throw err
  } finally {
    if (!closed) await source.return?.()
  }
}

// The next step of a run, or STALLED when none comes in `ms`. Node fires a
// timer longer than 2^31 - 1 ms at once, so Infinity means about 24 days.
function untilStall (pending, ms) {
  let timer = null
  const stalled = new Promise((resolve) => { timer = setTimeout(() => resolve(STALLED), Math.min(ms, 2 ** 31 - 1)) })
  return Promise.race([pending, stalled]).finally(() => clearTimeout(timer))
}

// [{ id, name, bytes, self }] for a plan's stages: the bytes each device
// holds for its part, the KV cache and the room it keeps included, and on the
// device that runs a mixture of experts the experts it keeps in RAM too.
// Experts read from the disk are not memory. In a split each also has
// `layers`, the model's blocks it runs, and `modelBytes`, the part of the
// model's weights they are, as the layer plan counts them.
function devicesOf (result, name, self, plan = null) {
  const ram = Number.isFinite(result.tiers?.ram) && result.tiers.ram > 0 ? result.tiers.ram : 0
  const split = result.mode === 'pipeline' && result.stages.length > 1
  return result.stages.map((s, i) => {
    const bytes = (Number.isFinite(s.bytes) && s.bytes > 0 ? s.bytes : 0) + (s.head ? ram : 0)
    const out = { id: s.id, name: name(s.id), bytes: Math.round(bytes), self: s.id === self }
    if (split && Number.isInteger(s.layers) && s.layers >= 0) {
      out.layers = s.layers
      const part = modelPart(plan, s, i === result.stages.length - 1)
      if (part > 0) out.modelBytes = Math.round(part)
    }
    return out
  })
}

// The weights one stage of a split holds: its blocks, the input embedding
// on the head and the output layer on the last stage.
function modelPart (plan, stage, last) {
  const per = Array.isArray(plan?.layerBytes) ? plan.layerBytes : null
  if (!per || !Number.isInteger(stage.start) || !Number.isInteger(stage.end)) return 0
  const size = (v) => (Number.isFinite(v) && v > 0 ? v : 0)
  let bytes = 0
  for (let i = Math.max(0, stage.start); i < Math.min(stage.end, per.length); i++) bytes += size(per[i])
  if (stage.head) bytes += size(plan.inputBytes)
  if (last) bytes += size(plan.outputBytes)
  return bytes
}

// What a split this device heads for another device's request says of its
// devices at the end of the answer: names and numbers only.
function servedDevices (route) {
  const devices = Array.isArray(route?.devices) ? route.devices : []
  if (route?.mode !== 'pipeline' || devices.length < 2) return null
  return devices.map((d) => ({ name: d.name, bytes: d.bytes, ...(Number.isInteger(d.layers) ? { layers: d.layers } : {}), ...(d.modelBytes > 0 ? { modelBytes: d.modelBytes } : {}) }))
}

// "Studio", "Studio and Laptop", "Studio, Laptop and Desk".
function listNames (names) {
  const list = names.map((n) => cleanString(n, 40) || 'A device').slice(0, 3)
  if (names.length > 3) list[2] = `${names.length - 2} more`
  return list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`
}

// The events of `events`, with `note` first when the first of them takes
// longer than `ms` to come: a model loading, say.
async function * noteSlowStart (events, ms, note, again = LOADING_AGAIN) {
  const LATE = Symbol('late')
  const first = events.next()
  first.catch(noop)
  let timer = null
  const after = (wait) => new Promise((resolve) => { timer = setTimeout(resolve, wait, LATE) })
  let passed = false
  try {
    let step = await Promise.race([first, after(ms)])
    clearTimeout(timer)
    while (step === LATE) {
      yield note
      step = again > 0 ? await Promise.race([first, after(again)]) : await first
      clearTimeout(timer)
    }
    if (step.done) return step.value
    yield step.value
    passed = true
    return yield * events
  } finally {
    clearTimeout(timer)
    // Stopped before it passed the rest on: the run under it stops too.
    if (!passed) await events.return?.().catch(noop)
  }
}

// `ms` from now, or at once with ERR_ABORTED when the signal stops it.
function sleepFor (ms, signal) {
  if (signal?.aborted) return Promise.reject(new MeshError('Stopped', 'ERR_ABORTED'))
  return new Promise((resolve, reject) => {
    const onabort = () => {
      clearTimeout(timer)
      reject(new MeshError('Stopped', 'ERR_ABORTED'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onabort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onabort, { once: true })
  })
}

// A device that said it is busy, itself or as a stage.
function isBusy (err) {
  return err?.code === 'ERR_BUSY' || err?.reason === 'ERR_BUSY'
}

// What a person reads when nothing can run a request. Apps that word it
// themselves read plan.reason, and plan.cause for the finer reason.
// Whether a request carries images, as OpenAI parts or Ollama's images.
function hasImages (request) {
  const body = request?.body || { messages: request?.messages }
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages.some((m) => (Array.isArray(m?.content) && m.content.some((p) => p?.type === 'image_url' || p?.type === 'image' || p?.type === 'input_image')) || (Array.isArray(m?.images) && m.images.length > 0))
}

// Two different files can have the same name and quantization on two
// devices, and so the same alias: each gets one of its own, so naming it picks
// that file. This device's own keep theirs (their store keeps them apart);
// the others add the start of their id to one already taken, as the local
// API lists them: those the person's own devices have first, so a
// stranger's file never takes the name of theirs, then in id order.
function distinctAliases (models) {
  const taken = new Set(models.filter((m) => m.local).map((m) => m.alias.toLowerCase()))
  const others = models.filter((m) => !m.local).sort(aliasOrder)
  for (const m of others) {
    const base = m.alias
    let alias = base
    for (let n = 1; taken.has(alias.toLowerCase()); n++) alias = base + (base.includes(':') ? '-' : ':') + m.id.slice(0, 8) + (n > 1 ? '-' + n : '')
    m.alias = alias
    taken.add(alias.toLowerCase())
  }
  return models
}

// Which of two models keeps an alias they share: this device's, then one
// the person's own devices have, then the first by id.
export function aliasOrder (a, b) {
  const rank = (m) => (m.local ? 0 : m.peers?.some((p) => p.scope === 'private') ? 1 : 2)
  return rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

// A model as a request names it: its id, alias or name, in lower case.
function modelRef (model) {
  const ref = model && typeof model === 'object' ? model.id || model.alias || model.name : model
  return typeof ref === 'string' && ref.trim() ? ref.trim().toLowerCase() : null
}

// Whether a model another device lists is the one a request names, the ways
// resolveModel takes a name.
function namesModel (m, ref) {
  if (!m || typeof m.id !== 'string') return false
  const bare = ref.endsWith(':latest') ? ref.slice(0, -':latest'.length) : ref
  const alias = modelAlias(m.name, m.quant).toLowerCase()
  const name = typeof m.name === 'string' ? m.name.toLowerCase() : ''
  return m.id === ref || alias === ref || alias === bare + ':latest' || name === ref ||
    (!bare.includes(':') && (alias.split(':')[0] === bare || name.split(':')[0] === bare)) ||
    (ref.length >= 8 && /^[0-9a-f]+$/.test(ref) && m.id.startsWith(ref))
}

// Why a device lends nothing, as its advert says (LEND_WHY), for a message.
const LEND_REASONS = Object.freeze({
  off: ' (lending is off there)',
  battery: ' (it is on battery)',
  'low-power': ' (it is in Low Power Mode)',
  hot: ' (it is too warm)',
  closed: ' (its app is closed)',
  memory: ' (it is short of memory)',
  'no-engine': ' (it cannot run models)'
})

// The devices that have the model but lend nothing (plan.idle), named, and
// why when they all say the same: "Studio has a model but lends nothing now
// (it is on battery)", or for a model asked by name, "qwen3.5-0.8b:q4_0 is
// on Studio, which lends nothing now (it is on battery)".
function idleError (plan) {
  const idle = Array.isArray(plan.idle) ? plan.idle : []
  const who = devicesNamed(idle)
  const one = idle.length <= 1
  const whys = [...new Set(idle.map((d) => d.why || ''))]
  const why = whys.length === 1 && Object.hasOwn(LEND_REASONS, whys[0]) ? LEND_REASONS[whys[0]] : ''
  if (plan.asked) return `${plan.asked} is on ${who}, which ${one ? 'lends' : 'lend'} nothing now${why}`
  return `${who} ${one ? 'has a model but lends' : 'have models but lend'} nothing now${why}`
}

// The person's devices that have the model but were set to never use
// (plan.idle), named: "Studio has a model, but you set it to never use".
function neverError (plan) {
  const idle = Array.isArray(plan.idle) ? plan.idle : []
  const who = devicesNamed(idle)
  const one = idle.length <= 1
  if (plan.asked) return `${plan.asked} is on ${who}, which you set to never use`
  return `${who} ${one ? 'has a model' : 'have models'}, but you set ${one ? 'it' : 'them'} to never use`
}

// Up to three of the person's devices by name: "Studio", "Studio and Mini".
function devicesNamed (idle) {
  const names = idle.slice(0, 3).map((d) => cleanString(d.name, 40) || 'A device of yours')
  return names.length <= 1 ? names[0] || 'A device of yours' : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

function planError (plan) {
  switch (plan.cause) {
    case 'not-lending': return idleError(plan)
    case 'never-used': return neverError(plan)
    case 'own-only': return 'This stays on your own devices, and none of them can run it now'
    case 'latency': return `The devices that can run this model are too far away: their round trips are over ${plan.bound} ms`
    case 'stage-latency': return `The devices that could share this model are too slow to split it with: their round trips are over ${plan.bound} ms`
    case 'no-lenders': return 'No other device lends memory to split this model with'
    case 'no-head': return 'No device that has this model can split it across devices'
    case 'engine': return 'The devices that lend memory run a different llama.cpp build'
    case 'vision': return 'None of the models on your devices reads images'
    case 'no-vision': return `${cleanString(plan.model?.alias, 80) || 'This model'} does not read images`
  }
  switch (plan.reason) {
    case 'no-model': return 'No model to run: download one or connect a device that has one'
    case 'unknown-model': return 'That model is not on this device or any connected one'
    case 'no-executor': return 'No connected device can run that model alone'
    case 'not-enough-memory': {
      const gb = plan.need ? (plan.need.total / GiB).toFixed(1) : null
      return gb ? `The connected devices do not have the ${gb} GB this model needs` : 'The connected devices do not have enough memory for this model'
    }
    default: return 'No device could run it'
  }
}

export { MeshError, isKey, planError }
