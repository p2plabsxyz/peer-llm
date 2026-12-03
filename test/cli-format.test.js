// What the command prints besides its plain messages: when it uses colors,
// sizes, and the list of peers serve shows.

import test from 'node:test'
import assert from 'node:assert/strict'
import { useColor, palette, gb, size, peerName, lent, latency, modelList, peerWhere, peerLines, summary, publicLine, peerList, steady, steadyPeers, oncePer } from '../bin/format.js'

const GiB = 1024 ** 3
const tty = { isTTY: true }
const pipe = { isTTY: false }
const on = palette(true)
const off = palette(false)

// eslint-disable-next-line no-control-regex
const strip = (text) => text.replace(/\x1b\[\d+m/g, '')

function peer (over = {}) {
  return {
    id: 'ab'.repeat(32),
    scope: 'private',
    name: 'Laptop',
    lan: true,
    rtt: 2.4,
    memory: { total: 32 * GiB, free: 26 * GiB, budget: 24 * GiB, unified: true, ram: 0 },
    roles: { delegate: true, stage: true },
    models: [{ id: 'cd'.repeat(32), name: 'Qwen3.5-0.8B-Q4_0.gguf', quant: 'Q4_0' }],
    ...over
  }
}

const idle = { memory: { total: 16 * GiB, free: 8 * GiB, budget: 0, unified: true, ram: 0 }, roles: { delegate: false, stage: false } }

function model (name) {
  return { id: name.padEnd(64, '0').slice(0, 64), name: `${name}-Q4_0.gguf`, quant: 'Q4_0' }
}

test('colors only on a terminal', () => {
  assert.equal(useColor(pipe, {}), false)
  assert.equal(useColor(undefined, {}), false)
  assert.equal(useColor(tty, {}), true)
  assert.equal(useColor(tty, { TERM: 'dumb' }), false)

  assert.equal(off.green('ready'), 'ready')
  assert.equal(off.hint('run `peer-llm serve`'), 'run `peer-llm serve`')
  assert.equal(on.green('ready'), '\x1b[32mready\x1b[39m')
  assert.equal(on.red('no'), '\x1b[31mno\x1b[39m')
  assert.equal(on.dim('id'), '\x1b[2mid\x1b[22m')
})

test('NO_COLOR turns colors off', () => {
  assert.equal(useColor(tty, { NO_COLOR: '1' }), false)
  assert.equal(useColor(tty, { NO_COLOR: 'yes' }), false)
  // An empty one does not count.
  assert.equal(useColor(tty, { NO_COLOR: '' }), true)
})

test('FORCE_COLOR turns colors on even into a pipe, and 0 turns them off', () => {
  for (const value of ['1', '2', '3', 'true', '']) assert.equal(useColor(pipe, { FORCE_COLOR: value }), true, `FORCE_COLOR=${value}`)
  for (const value of ['0', 'false', 'no']) assert.equal(useColor(tty, { FORCE_COLOR: value }), false, `FORCE_COLOR=${value}`)
  // It comes before NO_COLOR, the way Node reads them.
  assert.equal(useColor(pipe, { NO_COLOR: '1', FORCE_COLOR: '1' }), true)
  assert.equal(useColor(tty, { NO_COLOR: '1', FORCE_COLOR: '0' }), false)
})

test('a color inside another gives the outer one back', () => {
  assert.equal(on.blue(`a ${on.green('b')} c`), '\x1b[34ma \x1b[32mb\x1b[39m\x1b[34m c\x1b[39m')
  assert.equal(on.bold(`a ${on.dim('b')} c`), '\x1b[1ma \x1b[2mb\x1b[22m\x1b[1m c\x1b[22m')
  // Commands in backticks stand out, and the words stay the same.
  const hinted = on.red(on.hint('Not in a mesh yet: run `peer-llm create` or `peer-llm join <code>`'))
  assert.ok(hinted.includes('\x1b[36m`peer-llm create`\x1b[39m\x1b[31m'), hinted)
  assert.equal(strip(hinted), 'Not in a mesh yet: run `peer-llm create` or `peer-llm join <code>`')
})

test('sizes in GB, and MB under one', () => {
  assert.equal(gb(0), '0.0 GB')
  assert.equal(gb(1.5 * GiB), '1.5 GB')
  assert.equal(gb(24 * GiB), '24 GB')
  assert.equal(gb(112.4 * GiB), '112 GB')
  assert.equal(size(5 * 1024 ** 2), '5 MB')
  assert.equal(size(100), '1 MB')
  assert.equal(size(2 * GiB), '2.0 GB')
})

test('a peer that lends: where it is, what it lends, its round trip and models', () => {
  const p = peer()
  assert.equal(lent(p), 24 * GiB)
  const [line] = peerLines([p])
  assert.equal(line, '  Laptop  LAN  lends 24 GB  2 ms  qwen3.5-0.8b:q4_0')
  const [colored] = peerLines([p], on)
  assert.ok(colored.includes('\x1b[32mlends 24 GB\x1b[39m'), colored)
  assert.equal(strip(colored), line)
  // Over the internet.
  assert.match(peerLines([peer({ lan: false })])[0], /^ {2}Laptop {2}internet {2}lends 24 GB/)
  // Lending memory for split models only still counts.
  assert.equal(lent(peer({ roles: { delegate: false, stage: true } })), 24 * GiB)
})

test('a peer that lends with no memory to spare says lending, never 0.0 GB', () => {
  const p = peer({ memory: { ...peer().memory, budget: 0 } })
  assert.equal(lent(p), 0)
  assert.equal(peerLines([p])[0], '  Laptop  LAN  lending  2 ms  qwen3.5-0.8b:q4_0')
  // One that lends nothing still says so.
  assert.match(peerLines([peer({ roles: { delegate: false, stage: false } })])[0], /not lending/)
})

test('a peer reached through another device names that device, never its key', () => {
  const via = (name) => ({ id: 'cd'.repeat(32), name })
  assert.equal(peerWhere(peer()), 'LAN')
  assert.equal(peerWhere(peer({ lan: false })), 'internet')
  assert.equal(peerWhere(peer({ lan: false, via: via('Studio') })), 'relayed via Studio')
  assert.equal(peerWhere(peer({ lan: false, via: via('') })), 'relayed via another device')
  // A name with escape sequences or lines in it is printed as plain text.
  assert.equal(peerWhere(peer({ lan: false, via: via('Stu\u001b[31mdio\nPC') })), 'relayed via Studio PC')
  assert.equal(peerLines([peer({ lan: false, via: via('Studio') })])[0], '  Laptop  relayed via Studio  lends 24 GB  2 ms  qwen3.5-0.8b:q4_0')
  // The list serve prints shows it too, and again when the path changes.
  const relayed = peerList([peer({ lan: false, via: via('Studio') })])
  const direct = peerList([peer({ lan: false })])
  assert.match(relayed, /relayed via Studio/)
  assert.notEqual(relayed, direct)
  assert.equal(steadyPeers([peer({ lan: false, via: via('Studio') })]).peers[0].via.name, 'Studio')
})

test('a peer that does not lend says so in red', () => {
  const p = peer({ name: 'Phone', ...idle, models: [] })
  assert.equal(lent(p), null)
  const [line] = peerLines([p])
  assert.equal(line, '  Phone  LAN  not lending  2 ms  no models')
  const [colored] = peerLines([p], on)
  assert.ok(colored.includes('\x1b[31mnot lending\x1b[39m'), colored)
  // Before its first advert nothing is known about it.
  assert.match(peerLines([peer({ memory: null, roles: { delegate: false, stage: false } })])[0], /not known yet/)
})

test('a peer with no name shows the start of its id', () => {
  const p = peer({ name: '', id: '1f2e3d4c'.repeat(8) })
  assert.equal(peerName(p), '1f2e3d4c')
  assert.match(peerLines([p])[0], /^ {2}1f2e3d4c {2}LAN /)
})

test('many models: the first three, then how many more', () => {
  const models = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map(model)
  assert.equal(modelList(models), 'alpha:q4_0, beta:q4_0, gamma:q4_0 and 2 more')
  assert.equal(modelList(models.slice(0, 3)), 'alpha:q4_0, beta:q4_0, gamma:q4_0')
  assert.equal(modelList([]), 'no models')
  assert.equal(modelList(undefined), 'no models')
  assert.match(peerLines([peer({ models })])[0], /alpha:q4_0, beta:q4_0, gamma:q4_0 and 2 more$/)
})

test('no round trip yet: no ms, and the columns still line up', () => {
  assert.equal(latency(null), '')
  assert.equal(latency(undefined), '')
  assert.equal(latency(0.3), '1 ms')
  assert.equal(latency(47.6), '48 ms')

  const [line] = peerLines([peer({ rtt: null })])
  assert.equal(line, '  Laptop  LAN  lends 24 GB  qwen3.5-0.8b:q4_0')

  const lines = peerLines([peer({ name: 'Studio', lan: false, rtt: 120 }), peer({ name: 'Mini', rtt: null, ...idle })])
  assert.equal(lines[0], '  Studio  internet  lends 24 GB  120 ms  qwen3.5-0.8b:q4_0')
  assert.equal(lines[1], '  Mini    LAN       not lending          qwen3.5-0.8b:q4_0')
  assert.equal(lines[0].indexOf('qwen'), lines[1].indexOf('qwen'))
})

test('the total counts this device and the peers that lend', () => {
  const peers = [
    peer({ name: 'Laptop' }),
    peer({ name: 'Mini', memory: { ...peer().memory, budget: 40 * GiB } }),
    peer({ name: 'Phone', ...idle }),
    // A stranger on the public mesh is not one of your devices.
    peer({ name: '', scope: 'public', memory: { ...peer().memory, budget: 64 * GiB }, roles: { delegate: true, stage: false } })
  ]
  assert.equal(summary(peers, { budget: 48 * GiB }), '3 devices, 112 GB together')
  assert.equal(summary([peer({ ...idle })], { budget: 8 * GiB }), '1 device, 8.0 GB')
  assert.equal(summary([], {}), '1 device, 0.0 GB')

  assert.equal(publicLine(peers.slice(3)), 'public mesh: 1 device, 1 lending 64 GB')
  assert.equal(publicLine([peer({ scope: 'public', ...idle }), peer({ scope: 'public', ...idle })]), 'public mesh: 2 devices, none lending')
})

test('the list: none, or a line per peer by name and the total', () => {
  assert.equal(peerList([], { budget: 48 * GiB }), 'peers: none')

  const peers = [peer({ name: 'Studio', id: 'cc'.repeat(32), lan: false, rtt: 41 }), peer({ name: 'Phone', id: 'dd'.repeat(32), ...idle, models: [] }), peer()]
  const text = peerList(peers, { budget: 48 * GiB })
  assert.equal(text, [
    'peers:',
    '  Laptop  LAN       lends 24 GB   2 ms  qwen3.5-0.8b:q4_0',
    '  Phone   LAN       not lending   2 ms  no models',
    '  Studio  internet  lends 24 GB  41 ms  qwen3.5-0.8b:q4_0',
    '  3 devices, 96 GB together'
  ].join('\n'))
  // Colored, it reads the same.
  assert.equal(strip(peerList(peers, { budget: 48 * GiB }, on)), text)

  // Public peers get one line, and only private ones get the total.
  const strangers = [peer({ name: '', id: 'ee'.repeat(32), scope: 'public', lan: false })]
  assert.equal(peerList(strangers, { budget: 48 * GiB }), 'peers:\n  public mesh: 1 device, 1 lending 24 GB')
  assert.match(peerList([...peers, ...strangers], { budget: 48 * GiB }), /qwen3\.5-0\.8b:q4_0\n {2}public mesh: 1 device, 1 lending 24 GB\n {2}3 devices, 96 GB together$/)
})

test('small changes in round trip or memory do not change the list', () => {
  assert.equal(steady(null, 2.4, { ratio: 0.5, min: 3 }), 2.4)
  assert.equal(steady(2.4, 4.9, { ratio: 0.5, min: 3 }), 2.4)
  assert.equal(steady(2.4, 9, { ratio: 0.5, min: 3 }), 9)
  assert.equal(steady(40, 55, { ratio: 0.5, min: 3 }), 40)
  assert.equal(steady(40, 70, { ratio: 0.5, min: 3 }), 70)
  // No new reading keeps the one shown.
  assert.equal(steady(40, null), 40)
  assert.equal(steady(null, null), null)

  const self = { budget: 48 * GiB }
  const first = steadyPeers([peer({ rtt: 2.4 })])
  const before = peerList(first.peers, self)

  // A heartbeat later: the round trip and free memory moved a little.
  const wobble = steadyPeers([peer({ rtt: 3.6, memory: { ...peer().memory, budget: 24.6 * GiB } })], first.shown)
  assert.equal(peerList(wobble.peers, self), before)

  // A real change shows.
  const more = { ...peer().memory, budget: 30 * GiB }
  const moved = steadyPeers([peer({ rtt: 3.6, memory: more })], wobble.shown)
  assert.match(peerList(moved.peers, self), /lends 30 GB {2}2 ms/)
  const far = steadyPeers([peer({ rtt: 90, memory: more })], moved.shown)
  assert.match(peerList(far.peers, self), /lends 30 GB {2}90 ms/)

  // Lending turned off shows at once.
  const stopped = steadyPeers([peer({ ...idle })], far.shown)
  assert.match(peerList(stopped.peers, self), /not lending/)

  // A peer that left is forgotten: back again, it shows its new readings.
  const gone = steadyPeers([], stopped.shown)
  assert.equal(gone.shown.size, 0)
  assert.match(peerList(steadyPeers([peer({ rtt: 3.6 })], gone.shown).peers, self), /lends 24 GB {2}4 ms/)
})

test('a warning prints once a minute, and what was printed is not kept for good', () => {
  let time = 1_000_000
  const fresh = oncePer(60_000, 4, () => time)
  assert.equal(fresh('a'), true)
  assert.equal(fresh('a'), false)
  time += 59_999
  assert.equal(fresh('a'), false)
  assert.equal(fresh('b'), true)
  time += 1
  // A minute on, it prints again.
  assert.equal(fresh('a'), true)
  assert.equal(fresh('b'), false)
  // Many that each read a little differently: only the last few are kept,
  // so one of the first prints again, and the newest still do not.
  for (let i = 0; i < 1000; i++) assert.equal(fresh('warning ' + i), true)
  assert.equal(fresh('warning 999'), false)
  assert.equal(fresh('warning 996'), false)
  assert.equal(fresh('warning 3'), true)
  // And what a minute has passed for goes, with nothing new to push it out.
  assert.equal(fresh.kept, 4)
  const timed = oncePer(1000, 1_000_000, () => time)
  for (let i = 0; i < 50_000; i++) {
    time += 10
    timed('warning ' + i)
  }
  assert.equal(timed.kept, 100)
})
