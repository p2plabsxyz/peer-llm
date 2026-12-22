import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAdvert, nodeRecord, estimateCompute, modelAlias, ADVERT_PERIOD, ADVERT_TTL } from '../lib/capabilities.js'

const GiB = 1024 ** 3
const MODEL = 'ab'.repeat(32)
const OTHER = 'cd'.repeat(32)

// An advert as a PeerSky desktop sends it.
function advert (extra = {}) {
  return {
    v: 1,
    name: 'Studio Mac',
    platform: 'darwin-arm64',
    app: 'PeerSky 1.0.1',
    memory: { total: 32 * GiB, free: 20 * GiB, budget: 24 * GiB, unified: true, ram: 0 },
    devices: [
      { kind: 'gpu', api: 'metal', name: 'Apple M5', memory: 25 * GiB, free: 24 * GiB },
      { kind: 'cpu', api: 'cpu', name: 'Apple M5', memory: 32 * GiB, free: 20 * GiB }
    ],
    compute: { score: 153, tps: { [MODEL]: 41.5 } },
    storage: {
      budget: 100 * GiB,
      free: 400 * GiB,
      read: 2,
      models: [{ id: MODEL, name: 'Qwen3.5 0.8B', bytes: 563036064, layers: 24, arch: 'qwen35', quant: 'Q4_0', ctx: 262144, kv: 12288, active: 552074496, params: 752393024 }]
    },
    load: { utilization: 0.25, active: 1, queued: 2 },
    roles: { delegate: true, stage: true },
    engine: { name: 'llama.cpp', build: 12063, rpc: '8.0.1' },
    policy: { maxTokens: 4096, maxContext: 32768, concurrency: 2 },
    links: { '0123456789abcdef': 4.5 },
    ts: 1700000000000,
    ...extra
  }
}

test('a good advert comes back whole and in the same shape', () => {
  const raw = advert()
  const out = validateAdvert(raw)
  assert.deepEqual(out, raw)
  // A copy: nothing the sender holds is kept.
  assert.notEqual(out.memory, raw.memory)
  assert.notEqual(out.storage.models[0], raw.storage.models[0])
  assert.ok(ADVERT_TTL > ADVERT_PERIOD)
})

test('only version 1 objects are adverts', () => {
  for (const raw of [null, undefined, 'advert', 42, [], [advert()], { ...advert(), v: 2 }, { ...advert(), v: '1' }, { name: 'x' }]) {
    assert.equal(validateAdvert(raw), null)
  }
  // The smallest advert: every field gets its empty value.
  assert.deepEqual(validateAdvert({ v: 1 }), {
    v: 1,
    name: '',
    platform: 'unknown',
    app: '',
    memory: { total: 0, free: 0, budget: 0, unified: false, ram: 0 },
    devices: [],
    compute: { score: 0, tps: {} },
    storage: { budget: 0, free: 0, read: 0, models: [] },
    load: { utilization: 0, active: 0, queued: 0 },
    roles: { delegate: false, stage: false },
    engine: null,
    policy: { maxTokens: 0, maxContext: 0, concurrency: 0 },
    links: {},
    ts: 0
  })
})

test('unknown keys are dropped at every level', () => {
  const raw = advert({ extra: 1, script: '<script>' })
  raw.memory.swap = 5
  raw.devices[0].driver = '/usr/lib/x'
  raw.compute.flops = 1e15
  raw.storage.path = '/Users/me/models'
  raw.storage.models[0].path = '/Users/me/models/qwen.gguf'
  raw.storage.models[0].sha = 'x'
  raw.load.pid = 123
  raw.roles.admin = true
  raw.engine.path = '/opt/llama'
  raw.policy.apiKey = 'secret'
  const out = validateAdvert(raw)
  assert.deepEqual(out, advert())
  assert.equal(JSON.stringify(out).includes('/Users/me'), false)
  assert.equal(JSON.stringify(out).includes('secret'), false)
})

test('numbers are bounded and nonsense counts as nothing', () => {
  const bad = [-1, NaN, Infinity, -Infinity, 2 ** 51, '1024', null, true, {}]
  for (const v of bad) {
    const out = validateAdvert(advert({ memory: { total: v, free: v, budget: v, unified: 'yes', ram: v } }))
    assert.deepEqual(out.memory, { total: 0, free: 0, budget: 0, unified: false, ram: 0 }, String(v))
  }
  // Fractions of a byte are dropped, and the budget is never more than the
  // memory there is.
  assert.deepEqual(validateAdvert(advert({ memory: { total: 1000.7, free: 10.2, budget: 5000, unified: true, ram: 5000 } })).memory, { total: 1000, free: 10, budget: 1000, unified: true, ram: 1000 })
  // An unknown total leaves the budget as sent.
  assert.equal(validateAdvert(advert({ memory: { budget: 5000 } })).memory.budget, 5000)

  const load = (v) => validateAdvert(advert({ load: v })).load
  assert.deepEqual(load({ utilization: 1.5, active: -1, queued: 10_001 }), { utilization: 0, active: 0, queued: 0 })
  assert.deepEqual(load({ utilization: 1, active: 10_000, queued: 2.5 }), { utilization: 1, active: 10_000, queued: 0 })
  assert.deepEqual(load('busy'), { utilization: 0, active: 0, queued: 0 })

  const policy = (v) => validateAdvert(advert({ policy: v })).policy
  assert.deepEqual(policy({ maxTokens: 1_000_001, maxContext: -5, concurrency: 1025 }), { maxTokens: 0, maxContext: 0, concurrency: 0 })
  assert.deepEqual(policy({ maxTokens: 1_000_000, maxContext: 16_777_216, concurrency: 1024 }), { maxTokens: 1_000_000, maxContext: 16_777_216, concurrency: 1024 })

  const compute = (v) => validateAdvert(advert({ compute: v })).compute
  assert.equal(compute({ score: 100_001 }).score, 0)
  assert.equal(compute({ score: -3 }).score, 0)
  assert.equal(compute({ score: 100_000 }).score, 100_000)
  assert.equal(validateAdvert(advert({ ts: -1 })).ts, 0)
  assert.equal(validateAdvert(advert({ ts: 'now' })).ts, 0)
})

test('tokens per second only for model ids, and only so many', () => {
  const tps = { [MODEL]: 40, [OTHER]: 100_001, short: 5, [MODEL.toUpperCase()]: 5, ['ef'.repeat(32)]: -1 }
  assert.deepEqual(validateAdvert(advert({ compute: { score: 1, tps } })).compute.tps, { [MODEL]: 40 })
  const many = {}
  for (let i = 0; i < 100; i++) many[i.toString(16).padStart(64, '0')] = i
  assert.equal(Object.keys(validateAdvert(advert({ compute: { tps: many } })).compute.tps).length, 64)
})

test('devices: known kinds only, at most eight, with clean names', () => {
  const devices = [
    { kind: 'gpu', api: 'METAL', name: 'GPU\u0000\u202e1', memory: -1, free: 2 ** 51 },
    { kind: 'tpu', api: 'xla', name: 'x' },
    'gpu',
    null,
    { kind: 'npu', api: 'a'.repeat(17), name: 'n'.repeat(100) },
    ...Array.from({ length: 10 }, () => ({ kind: 'cpu' }))
  ]
  const out = validateAdvert(advert({ devices })).devices
  assert.deepEqual(out[0], { kind: 'gpu', api: 'gpu', name: 'GPU1', memory: 0, free: 0 })
  assert.deepEqual(out[1], { kind: 'npu', api: 'npu', name: 'n'.repeat(64), memory: 0, free: 0 })
  // Only the first eight entries are read, and five of them are devices.
  assert.equal(out.length, 5)
  assert.ok(out.slice(2).every((d) => d.kind === 'cpu' && d.api === 'cpu' && d.name === ''))
  assert.deepEqual(validateAdvert(advert({ devices: 'many' })).devices, [])
})

test('models: hex ids once each, bounded fields, at most 64', () => {
  const models = [
    { id: MODEL, name: 'First', bytes: 100 },
    { id: MODEL, name: 'Again', bytes: 200 },
    { id: 'not-an-id', name: 'Bad' },
    { id: MODEL.toUpperCase(), name: 'Caps' },
    { id: OTHER, name: 'n\u2028'.repeat(100), bytes: -5, layers: 4097, arch: 'Qwen 3', quant: 'q4_0; rm -rf', ctx: 16_777_217, kv: 64 * 1024 * 1024 + 1 },
    'model',
    null
  ]
  const out = validateAdvert(advert({ storage: { budget: -1, models } })).storage
  assert.equal(out.budget, 0)
  assert.deepEqual(out.models.map((m) => m.id), [MODEL, OTHER])
  assert.equal(out.models[0].name, 'First')
  assert.deepEqual(out.models[1], { id: OTHER, name: 'n'.repeat(100), bytes: 0, layers: 0, arch: '', quant: null, ctx: 0, kv: 0 })
  const many = Array.from({ length: 100 }, (_, i) => ({ id: i.toString(16).padStart(64, '0'), bytes: i }))
  assert.equal(validateAdvert(advert({ storage: { models: many } })).storage.models.length, 64)
  assert.deepEqual(validateAdvert(advert({ storage: 'all of them' })).storage, { budget: 0, free: 0, read: 0, models: [] })
})

test('a model may say how many bytes a token reads, as a whole number of bytes', () => {
  const model = (m) => validateAdvert(advert({ storage: { models: [{ id: MODEL, bytes: 1000, ...m }] } })).storage.models[0]
  assert.equal(model({ active: 120 }).active, 120)
  assert.equal(model({ active: 1000 }).active, 1000)
  // Never more than the model itself.
  assert.equal(model({ active: 5000 }).active, 1000)
  for (const active of [0, -1, 1.5, NaN, Infinity, 2 ** 51, '120', null, [120]]) {
    assert.equal(Object.hasOwn(model({ active }), 'active'), false, String(active))
  }
  // A model of unknown size keeps what it says, within the byte bound.
  assert.equal(model({ bytes: 0, active: 2 ** 50 }).active, 2 ** 50)
  // Dense models leave it out.
  assert.equal(Object.hasOwn(model({}), 'active'), false)
})

test('a model may say its size in parameters and the bytes of its experts', () => {
  const model = (m) => validateAdvert(advert({ storage: { models: [{ id: MODEL, bytes: 1000, ...m }] } })).storage.models[0]
  assert.equal(model({ params: 30_532_122_624 }).params, 30_532_122_624)
  assert.equal(model({ expertBytes: 900 }).expertBytes, 900)
  // Experts are never more than the model.
  assert.equal(model({ expertBytes: 5000 }).expertBytes, 1000)
  assert.equal(model({ bytes: 0, expertBytes: 5000 }).expertBytes, 5000)
  for (const v of [0, -1, 1.5, NaN, Infinity, 2 ** 51, '900', null, [900]]) {
    const m = model({ params: v, expertBytes: v })
    assert.equal(Object.hasOwn(m, 'params') || Object.hasOwn(m, 'expertBytes'), false, String(v))
  }
  // Dense models and older devices leave them out.
  assert.deepEqual(Object.keys(model({})).sort(), ['arch', 'bytes', 'ctx', 'id', 'kv', 'layers', 'name', 'quant'])
})

test('RAM for experts and the disk the models are on, bounded', () => {
  const pc = advert({ platform: 'linux-x64', memory: { total: 64 * GiB, free: 60 * GiB, budget: 8 * GiB, unified: false, ram: 54 * GiB }, storage: { free: 900 * GiB, read: 1.5, models: [] } })
  const out = validateAdvert(pc)
  assert.equal(out.memory.ram, 54 * GiB)
  assert.deepEqual({ free: out.storage.free, read: out.storage.read }, { free: 900 * GiB, read: 1.5 })
  // Never more RAM than the device has; a total it does not know keeps it.
  assert.equal(validateAdvert(advert({ memory: { total: 8 * GiB, ram: 9 * GiB } })).memory.ram, 8 * GiB)
  assert.equal(validateAdvert(advert({ memory: { ram: 9 * GiB } })).memory.ram, 9 * GiB)
  // Whether a dense model may use it: only a plain yes counts, and an advert
  // without one is an older device's.
  assert.equal(validateAdvert(advert({ memory: { ram: 9 * GiB, dense: true } })).memory.dense, true)
  for (const v of [false, 1, 'true', null, {}]) assert.equal('dense' in validateAdvert(advert({ memory: { ram: 9 * GiB, dense: v } })).memory, false, String(v))
  const storage = (s) => validateAdvert(advert({ storage: { models: [], ...s } })).storage
  for (const v of [-1, NaN, Infinity, 2 ** 51, '2', null, true, {}]) assert.equal(storage({ free: v }).free, 0, String(v))
  // GB/s, up to a disk no one has.
  for (const v of [-1, NaN, Infinity, 1001, '2', null, true, {}]) assert.equal(storage({ read: v }).read, 0, String(v))
  assert.equal(storage({ read: 1000 }).read, 1000)
  // The scheduler's view: RAM beside the GPU and the disk's speed.
  const node = nodeRecord({ id: OTHER, scope: 'private', advert: out, rtt: 3, reliability: 1, trust: 1 })
  assert.deepEqual({ capacity: node.capacity, ram: node.ram, read: node.read, unified: node.unified }, { capacity: 8 * GiB, ram: 54 * GiB, read: 1.5, unified: false })
  // An older device says neither, and gets no tier it cannot use.
  const old = validateAdvert({ ...advert(), memory: { total: 32 * GiB, free: 20 * GiB, budget: 24 * GiB, unified: true }, storage: { budget: 0, models: [] } })
  const oldNode = nodeRecord({ id: OTHER, scope: 'private', advert: old, rtt: 3, reliability: 1, trust: 1 })
  assert.deepEqual({ ram: oldNode.ram, read: oldNode.read, dense: oldNode.dense }, { ram: 0, read: 0, dense: false })
})

test('a public peer has no name, no links and never lends stages', () => {
  const raw = advert({ name: 'Akhilesh\u2019s laptop' })
  const out = validateAdvert(raw, { scope: 'public' })
  assert.equal(out.name, '')
  assert.deepEqual(out.roles, { delegate: true, stage: false })
  assert.deepEqual(out.links, {})
  // The rest is the same as in a private mesh.
  const priv = validateAdvert(raw, { scope: 'private' })
  assert.equal(priv.name, 'Akhilesh\u2019s laptop')
  assert.deepEqual({ ...out, name: '', roles: null, links: null }, { ...priv, name: '', roles: null, links: null })
  // The default scope is private.
  assert.deepEqual(validateAdvert(raw), priv)
})

test('names lose control and bidi characters and stop at 64 characters', () => {
  assert.equal(validateAdvert(advert({ name: 'Mac\u0000\u001b[2J\u202e' })).name, 'Mac[2J')
  assert.equal(validateAdvert(advert({ name: 'm'.repeat(80) })).name, 'm'.repeat(64))
  assert.equal(validateAdvert(advert({ name: 42 })).name, '')
  assert.equal(validateAdvert(advert({ app: 'a\u2066pp' })).app, 'app')
})

test('roles, engine and platform take only exact values', () => {
  assert.deepEqual(validateAdvert(advert({ roles: { delegate: 'true', stage: 1 } })).roles, { delegate: false, stage: false })
  assert.equal(validateAdvert(advert({ engine: { name: 'ollama', build: 1, rpc: '8.0.1' } })).engine, null)
  for (const build of [0, -1, 1.5, '12063', 2 ** 31]) {
    assert.equal(validateAdvert(advert({ engine: { name: 'llama.cpp', build, rpc: '8.0.1' } })).engine, null, String(build))
  }
  for (const rpc of ['8.0', 'v8.0.1', '8.0.1-beta', 801, '12345.0.0']) {
    assert.deepEqual(validateAdvert(advert({ engine: { name: 'llama.cpp', build: 12063, rpc } })).engine, { name: 'llama.cpp', build: 12063, rpc: null }, String(rpc))
  }
  for (const platform of ['Darwin-arm64', 'darwin arm64', '../x', 'x'.repeat(33), 7]) {
    assert.equal(validateAdvert(advert({ platform })).platform, 'unknown', String(platform))
  }
})

test('links: 16 hex characters and a sane round trip, at most 64', () => {
  const links = { '0123456789abcdef': 3, '0123456789ABCDEF': 3, short: 3, fedcba9876543210: 60_001, aaaaaaaaaaaaaaaa: -1, bbbbbbbbbbbbbbbb: 'x' }
  assert.deepEqual(validateAdvert(advert({ links })).links, { '0123456789abcdef': 3 })
  const many = {}
  for (let i = 0; i < 100; i++) many[i.toString(16).padStart(16, '0')] = i
  assert.equal(Object.keys(validateAdvert(advert({ links: many })).links).length, 64)
})

test('a node record joins the advert with what this device measured', () => {
  const peer = 'ef'.repeat(32)
  const known = ['0123456789abcdef' + '0'.repeat(48), peer]
  const clean = validateAdvert(advert())
  const node = nodeRecord({ id: peer, scope: 'private', advert: clean, rtt: 12, reliability: 0.9, trust: 1 }, known)
  assert.deepEqual(node, {
    id: peer,
    self: false,
    scope: 'private',
    name: 'Studio Mac',
    capacity: 24 * GiB,
    // Unified memory: no RAM beside it. The disk reads at 2 GB/s.
    ram: 0,
    dense: false,
    read: 2,
    unified: true,
    compute: 153,
    utilization: 0.25,
    rtt: 12,
    reliability: 0.9,
    trust: 1,
    models: [MODEL],
    running: [],
    roles: { delegate: true, stage: true },
    engine: { name: 'llama.cpp', build: 12063, rpc: '8.0.1' },
    gpu: true,
    // Links name peers by prefix; the record names them in full.
    links: { [known[0]]: 4.5 },
    tps: { [MODEL]: 41.5 }
  })
  // A link to a peer this device does not know is left out.
  assert.deepEqual(nodeRecord({ id: peer, scope: 'private', advert: clean, rtt: 1, reliability: 1, trust: 1 }, [peer]).links, {})
  // A model running there now counts from the person's own devices only.
  const base = advert()
  const live = validateAdvert({ ...base, storage: { ...base.storage, models: base.storage.models.map((m) => ({ ...m, running: true })) } })
  assert.deepEqual(nodeRecord({ id: peer, scope: 'private', advert: live, rtt: 1, reliability: 1, trust: 1 }, [peer]).running, [MODEL])
  assert.deepEqual(nodeRecord({ id: peer, scope: 'public', advert: live, rtt: 1, reliability: 1, trust: 0 }, [peer]).running, [])
  // This device: no round trip, and it trusts itself.
  const self = nodeRecord({ id: peer, scope: 'private', advert: clean, rtt: 99, reliability: 0.1, trust: 1, self: true })
  assert.equal(self.rtt, 0)
  assert.equal(self.reliability, 1)
  // Without a score, the devices give an estimate.
  const cpuOnly = validateAdvert(advert({ compute: {}, devices: [{ kind: 'cpu', api: 'cpu' }] }))
  const cpu = nodeRecord({ id: peer, scope: 'public', advert: cpuOnly, rtt: 1, reliability: 1, trust: 0.5 })
  assert.equal(cpu.compute, 40)
  assert.equal(cpu.gpu, false)
})

test('compute estimates follow the memory bandwidth class', () => {
  assert.equal(estimateCompute([{ kind: 'gpu', api: 'metal', name: 'Apple M5' }]), 153)
  assert.equal(estimateCompute([{ kind: 'gpu', api: 'metal', name: 'Apple M5 Max' }]), 614)
  assert.equal(estimateCompute([{ kind: 'gpu', api: 'metal', name: 'Apple M1' }]), 68)
  assert.equal(estimateCompute([{ kind: 'gpu', api: 'metal', name: 'Apple M2 Ultra' }]), 800)
  // A chip the table does not know is not taken for an older one.
  assert.equal(estimateCompute([{ kind: 'gpu', api: 'metal', name: 'Apple M10' }]), 100)
  assert.equal(estimateCompute([{ kind: 'gpu', api: 'cuda', name: 'RTX 4090' }]), 300)
  assert.equal(estimateCompute([{ kind: 'npu', api: 'qnn' }]), 60)
  // The fastest device counts, and nothing is a CPU.
  assert.equal(estimateCompute([{ kind: 'cpu', api: 'cpu' }, { kind: 'gpu', api: 'vulkan' }]), 300)
  assert.equal(estimateCompute([]), 40)
  assert.equal(estimateCompute(), 40)
})

test('model aliases are family and tag, the way Ollama names models', () => {
  assert.equal(modelAlias('Qwen3.5-0.8B-Q4_0.gguf'), 'qwen3.5-0.8b:q4_0')
  assert.equal(modelAlias('Qwen3.5 0.8B', 'Q4_0'), 'qwen3.5-0.8b:q4_0')
  assert.equal(modelAlias('unsloth/Kimi-K3-UD-Q1_0-00001-of-00011.gguf'), 'kimi-k3:ud-q1_0')
  assert.equal(modelAlias('gpt-oss-20b-MXFP4.gguf'), 'gpt-oss-20b:mxfp4')
  assert.equal(modelAlias('Kimi-K3'), 'kimi-k3:latest')
  assert.equal(modelAlias('qwen3.5-0.8b:Q4_0'), 'qwen3.5-0.8b:q4_0')
  assert.equal(modelAlias('evil\u202egnp.exe'), 'evilgnp.exe:latest')
  assert.equal(modelAlias(''), 'model:latest')
  assert.equal(modelAlias(null), 'model:latest')
  assert.match(modelAlias('x'.repeat(200) + '-Q8_0'), /^x{64}:q8_0$/)
})

test('validateAdvert: a model that reads images, and its projector\'s bytes within bounds', () => {
  const id = 'c'.repeat(64)
  const advert = (m) => validateAdvert({ v: 1, memory: {}, storage: { models: [{ id, name: 'Eyes', bytes: 1000, layers: 4, ...m }] } })
  const seeing = advert({ vision: true, visionBytes: 600 }).storage.models[0]
  assert.equal(seeing.vision, true)
  assert.equal(seeing.visionBytes, 600)
  // Said any other way, it does not.
  for (const vision of ['yes', 1, 'true', null]) assert.equal(advert({ vision, visionBytes: 600 }).storage.models[0].vision, undefined)
  assert.equal(advert({ vision: 'yes', visionBytes: 600 }).storage.models[0].visionBytes, undefined)
  // Bytes that are no number are left out; a huge one is cut to 8 GiB.
  assert.equal(advert({ vision: true, visionBytes: -1 }).storage.models[0].visionBytes, undefined)
  assert.equal(advert({ vision: true, visionBytes: 'x' }).storage.models[0].visionBytes, undefined)
  assert.equal(advert({ vision: true, visionBytes: 2 ** 50 }).storage.models[0].visionBytes, 8 * 1024 ** 3)
})
