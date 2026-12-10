// bench/devices.js: how it reads a device's connection, what it measures on
// a mesh, and the tables it writes. The mesh part runs on a local DHT with
// fake engines.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeEngine, fakeModel, GiB } from './helpers/fake-engine.js'
import { testnet, createMesh, link, tcpTransport } from './helpers/net.js'
import {
  defaultInterface, portOf, linkOf, linuxDefault, field, deviceName, appTag, readTag,
  parseLinks, parseBootstrap, choices, seconds, setups, markdown, focusable, measure, lendShare, runOrder, headShare
} from '../bench/devices.js'
import { capacities } from '../bench/llama.js'

const ROUTE = `   route to: default
destination: default
       mask: default
    gateway: 192.0.2.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
`

const PORTS = `
Hardware Port: Ethernet
Device: en0
Ethernet Address: 00:00:5e:00:53:01

Hardware Port: Wi-Fi
Device: en1
Ethernet Address: 00:00:5e:00:53:02

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 00:00:5e:00:53:03
`

test('reads how this device is connected from macOS and Linux', () => {
  assert.equal(defaultInterface(ROUTE), 'en0')
  assert.equal(defaultInterface('route: writing to routing socket: not in table'), null)
  assert.equal(portOf(PORTS, 'en0'), 'Ethernet')
  assert.equal(portOf(PORTS, 'en1'), 'Wi-Fi')
  assert.equal(portOf(PORTS, 'en7'), null)
  assert.equal(portOf(PORTS, null), null)
  assert.equal(linkOf('Wi-Fi'), 'wifi')
  assert.equal(linkOf('AirPort'), 'wifi')
  assert.equal(linkOf('Ethernet'), 'ethernet')
  assert.equal(linkOf('Thunderbolt Ethernet Slot 1'), 'ethernet')
  assert.equal(linkOf('iPhone USB'), 'other')
  assert.equal(linkOf(null), null)
  const proc = 'Iface\tDestination\tGateway \tFlags\nwlan0\t0002000A\t00000000\t0001\nwlan0\t00000000\t0102000A\t0003\n'
  assert.equal(linuxDefault(proc), 'wlan0')
  assert.equal(linuxDefault('Iface\tDestination\n'), null)
})

test('names a device by its model and chip', () => {
  const text = 'Hardware:\n\n    Hardware Overview:\n\n      Model Name: Mac mini\n      Chip: Apple M1\n      Memory: 16 GB\n'
  assert.equal(field(text, 'Model Name'), 'Mac mini')
  assert.equal(field(text, 'Chip'), 'Apple M1')
  assert.equal(field(text, 'Processor Name'), null)
  assert.equal(deviceName({ model: 'Mac mini', chip: 'Apple M1' }), 'Mac mini M1')
  assert.equal(deviceName({ model: 'MacBook Air', chip: 'Apple M5' }), 'MacBook Air M5')
  assert.ok(deviceName({}).length > 0)
})

test('a serve node says how it is connected, and nothing else is read from an app name', () => {
  assert.equal(appTag('wifi'), 'peer-llm-bench/1;link=wifi')
  assert.equal(appTag('ethernet'), 'peer-llm-bench/1;link=ethernet')
  assert.equal(appTag(null), 'peer-llm-bench/1')
  assert.equal(appTag('<script>'), 'peer-llm-bench/1')
  assert.deepEqual(readTag('peer-llm-bench/1;link=ethernet'), { bench: true, link: 'ethernet' })
  assert.deepEqual(readTag('peer-llm-bench/1'), { bench: true, link: null })
  assert.deepEqual(readTag('peer-llm-bench/1;link=fiber'), { bench: false, link: null })
  assert.deepEqual(readTag('PeerSky'), { bench: false, link: null })
  assert.deepEqual(readTag(null), { bench: false, link: null })
})

test('reads its flags', () => {
  assert.deepEqual(parseLinks('iPhone 13 mini=wifi, Mac mini=Ethernet,bad,x=fiber,=wifi'), { 'iPhone 13 mini': 'wifi', 'Mac mini': 'ethernet' })
  assert.deepEqual(parseLinks('Phone=Wi-Fi'), { Phone: 'wifi' })
  assert.deepEqual(parseLinks(undefined), {})
  assert.equal(parseBootstrap(undefined), null)
  assert.deepEqual(parseBootstrap('none'), [])
  assert.deepEqual(parseBootstrap('127.0.0.1:29961,dht.example.com:49737'), [{ host: '127.0.0.1', port: 29961 }, { host: 'dht.example.com', port: 49737 }])
  assert.throws(() => parseBootstrap('127.0.0.1'), /host:port/)
  assert.throws(() => parseBootstrap('a:99999'), /host:port/)
  assert.equal(seconds('0', 20), 0)
  assert.equal(seconds('5', 20), 5)
  assert.equal(seconds(true, 20), 20)
  assert.equal(seconds('-1', 20), 20)
  assert.equal(seconds(undefined, 20), 20)
  assert.deepEqual(choices([1, 2, 3], 2), [[1, 2], [1, 3], [2, 3]])
  assert.deepEqual(choices([1, 2, 3, 4], 2, 2), [[1, 2], [1, 3]])
  assert.deepEqual(choices([1], 2), [])
  assert.deepEqual(choices([1, 2], 0), [[]])
})

function device (id, name, { model = true, delegate = true, stage = true, min = 3 } = {}) {
  return { id: id.repeat(64).slice(0, 64), name, hasModel: model, delegate, stage, why: null, rtt: { median: min + 1, min } }
}

test('plans one setup per device and per split, and says why a setup cannot run', () => {
  const plan = fakeModel({ layers: 8 }).plan
  const self = { id: 'a'.repeat(64), name: 'MacBook Air M5' }
  const mini = device('b', 'Mac mini M1', { min: 2 })
  const phone = device('c', 'iPhone 13 mini', { stage: false, min: 6 })
  const old = device('d', 'Old laptop', { model: false, stage: false })
  const list = setups({ self, devices: [mini, phone, old], plan, sizes: [2, 3], ctx: 4096 })
  const byLabel = Object.fromEntries(list.map((s) => [s.row.label, s]))
  assert.equal(list[0].row.id, 'local')
  assert.equal(list[0].focus.self, true)
  assert.deepEqual([...byLabel['Delegated to Mac mini M1'].focus.ids], [mini.id])
  assert.equal(byLabel['Delegated to Mac mini M1'].focus.self, false)
  assert.ok(byLabel['Delegated to iPhone 13 mini'].focus)
  assert.match(byLabel['Delegated to Old laptop'].skip, /does not have the model/)
  const two = byLabel['Split over 2 devices']
  assert.equal(two.count, 2)
  assert.deepEqual(two.row.devices, ['MacBook Air M5', 'Mac mini M1'])
  assert.deepEqual(two.focus.caps, capacities(plan, 2, 4096))
  // Phones lend no memory to splits, so one lender is not enough for three.
  assert.match(byLabel['Split over 3 devices'].skip, /1 other device lends memory, 2 needed/)
  // They run with the splits before the other devices alone, so a model a
  // device keeps loaded after its own row takes nothing from a split.
  assert.deepEqual(runOrder(list).map((i) => list[i].row.label), [
    'This device alone',
    'Split over 2 devices',
    'Split over 3 devices',
    'Delegated to Mac mini M1',
    'Delegated to iPhone 13 mini',
    'Delegated to Old laptop'
  ])
  assert.equal(runOrder(list).length, list.length)

  // Two lenders: each pair with this device, the nearest first, and one
  // split over all three.
  const studio = device('e', 'Mac Studio', { min: 1 })
  const more = setups({ self, devices: [mini, studio], plan, sizes: [2, 3], ctx: 4096 })
  const splits = more.filter((s) => s.mode === 'pipeline')
  assert.deepEqual(splits.map((s) => s.row.devices.join(' + ')), ['MacBook Air M5 + Mac Studio', 'MacBook Air M5 + Mac mini M1', 'MacBook Air M5 + Mac Studio + Mac mini M1'])
  assert.equal(new Set(splits.map((s) => s.row.id)).size, 3)
})

test('auto shares leave each device its own memory, for a model only all of them hold', () => {
  const plan = fakeModel({ layers: 8 }).plan
  const self = { id: 'a'.repeat(64), name: 'MacBook Air M5' }
  const mini = device('b', 'Mac mini M1', { min: 2 })
  const pi = device('f', 'Raspberry Pi 5', { model: false, min: 4 })
  const list = setups({ self, devices: [mini, pi], plan, sizes: [3], ctx: 4096, shares: 'auto' })
  const three = list.find((s) => s.row.id === 'split-3')
  assert.equal(three.count, 3)
  assert.deepEqual(three.row.devices, ['MacBook Air M5', 'Mac mini M1', 'Raspberry Pi 5'])
  // No caps: the planner sees what each device lends.
  assert.equal(three.focus.caps, null)
  // A device without the model still lends memory to a split.
  assert.match(list.find((s) => s.row.label === 'Delegated to Raspberry Pi 5').skip, /does not have the model/)
  // Even shares stay the default.
  const even = setups({ self, devices: [mini, pi], plan, sizes: [3], ctx: 4096 }).find((s) => s.row.id === 'split-3')
  assert.deepEqual(even.focus.caps, capacities(plan, 3, 4096))
})

test('--head runs only the splits, with this device holding at most that much', () => {
  const plan = fakeModel({ layers: 8 }).plan
  const self = { id: 'a'.repeat(64), name: 'MacBook Air M5' }
  const mini = device('b', 'Mac mini M1', { min: 2 })
  const pi = device('f', 'Raspberry Pi 5', { min: 4 })
  const head = headShare('18')
  assert.equal(head, 18 * 2 ** 30)
  assert.equal(headShare(''), 0)
  assert.equal(headShare('-1'), 0)
  assert.equal(headShare(undefined), 0)
  const list = setups({ self, devices: [mini, pi], plan, sizes: [2, 3], ctx: 4096, shares: 'auto', head })
  // Nothing runs whole on one device: no "this device alone", no delegating.
  assert.ok(list.every((s) => s.mode === 'pipeline'))
  assert.deepEqual(list.map((s) => s.row.devices.join(' + ')), ['MacBook Air M5 + Mac mini M1', 'MacBook Air M5 + Raspberry Pi 5', 'MacBook Air M5 + Mac mini M1 + Raspberry Pi 5'])
  assert.ok(list.every((s) => s.focus.head === head))
  // The graph the planner reads holds this device to it, and leaves the others.
  const mesh = { graph: () => ({ nodes: [{ id: self.id, self: true, capacity: 30 * 2 ** 30 }, { id: mini.id, capacity: 5 * 2 ** 30 }] }) }
  const focus = focusable(mesh)
  focus(list[0].focus)
  const g = mesh.graph()
  assert.equal(g.nodes.find((n) => n.self).capacity, head)
  assert.equal(g.nodes.find((n) => !n.self).capacity, 5 * 2 ** 30)
  // Without --head, as before.
  assert.equal(setups({ self, devices: [mini, pi], plan, sizes: [2], ctx: 4096, shares: 'auto' })[0].row.id, 'local')
})

test('a serve node lends at most --memory GB, and what it can spare without it', () => {
  assert.deepEqual(lendShare(false, '5'), { enabled: false, why: 'off' })
  assert.deepEqual(lendShare(true, undefined), { enabled: true, stage: true, memoryLimit: 0 })
  assert.deepEqual(lendShare(true, '5'), { enabled: true, stage: true, memoryLimit: 5 * GiB })
  assert.deepEqual(lendShare(true, '5.5'), { enabled: true, stage: true, memoryLimit: Math.floor(5.5 * GiB) })
  for (const bad of [true, '', 'lots', '-1', '0', '99999']) assert.equal(lendShare(true, bad).memoryLimit, 0, String(bad))
})

test('writes a table with every device and every setup, failures included', () => {
  const result = {
    date: '2026-11-25T12:00:00.000Z',
    llama: { build: 12063 },
    model: { name: 'Qwen3.5 0.8B', quant: 'Q4_K_M', blocks: 24 },
    settings: { ctx: 4096, tokens: 256, runs: 3, guesses: false, promptTokens: 951 },
    devices: [
      { self: true, name: 'MacBook Air M5', chip: 'Apple M5', memory: 32 * GiB, link: 'wifi', rtt: null },
      { self: false, name: 'Mac mini M1', chip: 'Apple M1', memory: 16 * GiB, link: 'ethernet', stage: true, rtt: { median: 3.5, min: 2 } },
      { self: false, name: 'iPhone | 13 mini', chip: null, memory: 4 * GiB, link: null, stage: false, rtt: { median: null, min: null } }
    ],
    results: [
      { label: 'This device alone', devices: ['MacBook Air M5'], ran: ['MacBook Air M5'], layers: null, tokensPerSecond: 140.2, prompt: 3900, firstTokenMs: 250 },
      { label: 'Split over 2 devices', devices: ['MacBook Air M5', 'Mac mini M1'], ran: ['Mac mini M1', 'MacBook Air M5'], layers: [12, 12], tokensPerSecond: 60.1, prompt: 1500, firstTokenMs: 700 },
      { label: 'Split over 3 devices', devices: ['MacBook Air M5'], skipped: '1 other device lends memory, 2 needed' },
      { label: 'Delegated to iPhone | 13 mini', devices: ['iPhone | 13 mini'], error: 'iPhone | 13 mini: busy' }
    ]
  }
  const md = markdown(result)
  assert.match(md, /^Qwen3\.5 0\.8B Q4_K_M, 256 tokens after a prompt of about 951, medians of 3 runs/)
  assert.match(md, /\| MacBook Air M5 \| Apple M5 \| 32 GB \| Wi-Fi \| this device \| n\/a \|/)
  assert.match(md, /\| Mac mini M1 \| Apple M1 \| 16 GB \| Ethernet \| 3\.5 \(min 2\) \| yes \|/)
  assert.match(md, /\| iPhone \/ 13 mini \| n\/a \| 4 GB \| n\/a \| n\/a \| no \|/)
  assert.match(md, /\| This device alone \| MacBook Air M5 \| 24 \| 140\.2 \| 3900 \| 250 \|/)
  assert.match(md, /\| Split over 2 devices \| Mac mini M1 \+ MacBook Air M5 \| 12 \+ 12 \| 60\.1 \| 1500 \| 700 \|/)
  assert.match(md, /\| Split over 3 devices \| MacBook Air M5 \| n\/a \| 1 other device lends memory, 2 needed \| n\/a \| n\/a \|/)
  assert.match(md, /failed: iPhone \/ 13 mini: busy/)
  // Every row of a table has as many cells as its header.
  for (const table of md.split('\n\n').filter((b) => b.startsWith('|'))) {
    const rows = table.trim().split('\n').filter((r) => !r.startsWith('|-')).map((r) => r.split(' | ').length)
    assert.ok(rows.every((n) => n === rows[0]), table)
  }
})

let net
before(async () => { net = await testnet(27800) })
after(() => net.destroy())

test('narrows what the planner sees to one setup, and measures it on a mesh', async (t) => {
  const model = fakeModel({ layers: 8 })
  // Planned at the context the bench uses, as its nodes do.
  const loose = { contextLength: 4096, constraints: { maxStageLatencyMs: 1000 } }
  const a = await createMesh(t, net.bootstrap, { name: 'A', transport: tcpTransport, scheduler: loose, engine: new FakeEngine({ models: [model], memory: 4 * GiB }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', transport: tcpTransport, engine: new FakeEngine({ models: [model], memory: 4 * GiB, stageKey: 0x11 }) })
  const c = await createMesh(t, net.bootstrap, { name: 'C', transport: tcpTransport, engine: new FakeEngine({ memory: 4 * GiB, stageKey: 0x22 }) })
  t.after(() => Promise.all([a, b, c].map((m) => m.engine.close())))
  await link([a, b, c])

  const focus = focusable(a)
  const plan = (mode) => a.plan({ model: model.id, mode })
  // Left alone, A runs its own model.
  assert.equal(plan('delegate').executor, a.id)

  focus({ ids: new Set([b.id]), self: false })
  assert.equal(plan('delegate').executor, b.id)
  focus({ ids: new Set([c.id]), self: false })
  assert.equal(plan('delegate').ok, false, 'C has no model, and A is out of this setup')
  focus({ ids: new Set(), self: true })
  assert.equal(plan('delegate').executor, a.id)

  // Each device holds a share just large enough that the split needs all
  // of them.
  const two = capacities(model.plan, 2, 4096)
  focus({ ids: new Set([c.id]), self: true, caps: two })
  const p2 = plan('pipeline')
  assert.equal(p2.ok, true)
  assert.deepEqual(p2.stages.map((s) => s.id).sort(), [a.id, c.id].sort())
  const three = capacities(model.plan, 3, 4096)
  focus({ ids: new Set([b.id, c.id]), self: true, caps: three })
  const p3 = plan('pipeline')
  assert.equal(p3.stages.length, 3)
  assert.ok(p3.stages.every((s) => s.layers > 0))
  focus(null)
  assert.equal(plan('delegate').executor, a.id)

  // A setup measured as the bench does: a warmup, then the runs.
  const names = new Map([[a.id, 'A'], [b.id, 'B'], [c.id, 'C']])
  const log = () => {}
  focus({ ids: new Set([b.id]), self: false })
  const delegated = await measure({ mesh: a }, { row: { id: 'delegate-b', label: 'Delegated to B', devices: ['B'] }, mode: 'delegate' }, { model, tokens: 8, runs: 2, names, log })
  assert.equal(delegated.error, undefined)
  assert.deepEqual(delegated.ran, ['B'])
  assert.equal(delegated.runs.length, 2)
  assert.ok(delegated.firstTokenMs >= 0)
  focus({ ids: new Set([b.id, c.id]), self: true, caps: three })
  const split = await measure({ mesh: a }, { row: { id: 'split-3', label: 'Split over 3 devices', devices: ['A', 'B', 'C'] }, mode: 'pipeline', count: 3 }, { model, tokens: 8, runs: 1, names, log })
  assert.equal(split.error, undefined)
  assert.equal(split.layers.length, 3)
  assert.equal(split.layers.reduce((x, y) => x + y, 0), 8)
  // A setup the mesh cannot plan says why, and runs nothing.
  focus({ ids: new Set([c.id]), self: false })
  const none = await measure({ mesh: a }, { row: { id: 'delegate-c', label: 'Delegated to C', devices: ['C'] }, mode: 'delegate' }, { model, tokens: 8, runs: 1, names, log })
  assert.match(none.error, /no-|memory|model/)
  focus(null)
})

test('auto shares let a device that lends more hold more of a split', async (t) => {
  const model = fakeModel({ layers: 8 })
  const loose = { contextLength: 4096, constraints: { maxStageLatencyMs: 1000 } }
  // A cannot hold the model alone and B with A is still short, so the split
  // needs all three; A, with the most memory, should hold the most blocks.
  const a = await createMesh(t, net.bootstrap, { name: 'A', transport: tcpTransport, scheduler: loose, engine: new FakeEngine({ models: [model], memory: 790_000_000 }) })
  const b = await createMesh(t, net.bootstrap, { name: 'B', transport: tcpTransport, engine: new FakeEngine({ memory: 580_000_000, stageKey: 0x33 }) })
  const c = await createMesh(t, net.bootstrap, { name: 'C', transport: tcpTransport, engine: new FakeEngine({ memory: 580_000_000, stageKey: 0x44 }) })
  t.after(() => Promise.all([a, b, c].map((m) => m.engine.close())))
  await link([a, b, c])

  const focus = focusable(a)
  const plan = () => a.plan({ model: model.id, mode: 'pipeline' })
  focus({ ids: new Set([b.id]), self: true, caps: null })
  assert.equal(plan().ok, false, 'A and B together are short')
  focus({ ids: new Set([b.id, c.id]), self: true, caps: null })
  const p = plan()
  assert.equal(p.ok, true)
  assert.equal(p.stages.length, 3)
  const layers = Object.fromEntries(p.stages.map((s) => [s.id, s.layers]))
  assert.ok(layers[a.id] > layers[b.id] && layers[a.id] > layers[c.id], JSON.stringify(p.stages.map((s) => s.layers)))
  // Even shares on these devices cannot run it: B and C lend less than a third.
  focus({ ids: new Set([b.id, c.id]), self: true, caps: capacities(model.plan, 3, 4096) })
  assert.equal(plan().ok, false)

  const names = new Map([[a.id, 'A'], [b.id, 'B'], [c.id, 'C']])
  focus({ ids: new Set([b.id, c.id]), self: true, caps: null })
  const split = await measure({ mesh: a }, { row: { id: 'split-3', label: 'Split over 3 devices', devices: ['A', 'B', 'C'] }, mode: 'pipeline', count: 3 }, { model, tokens: 8, runs: 1, names, log: () => {} })
  assert.equal(split.error, undefined)
  assert.equal(split.layers.reduce((x, y) => x + y, 0), 8)
  focus(null)
})
