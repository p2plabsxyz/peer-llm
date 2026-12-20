// Most tests read a made-up /proc; the last ones need Linux.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { parseTcpTable, descendants, holds, loopbackOwnerCheck } from '../lib/node/loopback-owner.js'
import { makeTcpTransport, tcpTransport } from '../lib/node/tunnel.js'

const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'

function hex (address, port) {
  const ip = address.split('.').map((b) => Number(b).toString(16).toUpperCase().padStart(2, '0')).reverse().join('')
  return `${ip}:${port.toString(16).toUpperCase().padStart(4, '0')}`
}

function row ({ from, to, uid = 1000, inode, state = '01', sl = 0 }) {
  return `   ${sl}: ${hex(...from)} ${hex(...to)} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 20 4 30 10 -1`
}

// procs: pid -> { ppid, name, sockets: [inode], children: [pid] }
async function fakeProc (t, { pid = 100, rows = [], procs = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loopback-owner-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  for (const [id, p] of Object.entries({ [pid]: { ppid: 1, name: 'node' }, ...procs })) {
    await fs.mkdir(path.join(dir, String(id), 'fd'), { recursive: true })
    await fs.writeFile(path.join(dir, String(id), 'stat'), `${id} (${p.name || 'proc'}) S ${p.ppid} ${id} ${id} 0 -1 4194560 100 0 0 0 1 0 0 0 20 0 1 0`)
    let fd = 3
    for (const inode of p.sockets || []) await fs.symlink(`socket:[${inode}]`, path.join(dir, String(id), 'fd', String(fd++)))
    await fs.symlink('/dev/null', path.join(dir, String(id), 'fd', '0'))
    if (p.children) {
      await fs.mkdir(path.join(dir, String(id), 'task', String(id)), { recursive: true })
      await fs.writeFile(path.join(dir, String(id), 'task', String(id), 'children'), p.children.map((c) => `${c} `).join(''))
    }
  }
  await fs.mkdir(path.join(dir, String(pid), 'net'), { recursive: true })
  await fs.writeFile(path.join(dir, String(pid), 'net', 'tcp'), [HEADER, ...rows].join('\n') + '\n')
  return dir
}

function checker (proc) {
  return loopbackOwnerCheck({ platform: 'linux', proc, pid: 100, uid: 1000, endianness: 'LE' })
}

const LISTEN = ['127.0.0.1', 35000]
const FROM = ['127.0.0.1', 40000]
const SOCKET = { localAddress: '127.0.0.1', localPort: 35000, remoteAddress: '127.0.0.1', remotePort: 40000 }
const SERVER_END = { from: LISTEN, to: FROM, inode: 999 }

test('the connection table: every IPv4 row, in either byte order', () => {
  const text = [
    HEADER,
    row({ from: FROM, to: LISTEN, uid: 1000, inode: 12345 }),
    row({ from: ['10.0.2.15', 22], to: ['10.0.2.2', 50000], uid: 0, inode: 77, state: '01' }),
    '   9: garbage',
    '   3: 0100007F:9C40 0100007F:88B8 01 00000000:00000000 00:00000000 00000000  -1        0 5 1 0',
    ''
  ].join('\n')
  assert.deepEqual(parseTcpTable(text, 'LE'), [
    { local: '127.0.0.1:40000', remote: '127.0.0.1:35000', state: '01', uid: 1000, inode: 12345 },
    { local: '10.0.2.15:22', remote: '10.0.2.2:50000', state: '01', uid: 0, inode: 77 }
  ])
  // On a big-endian machine the same bytes read the other way round.
  assert.equal(parseTcpTable([HEADER, '   0: 7F000001:9C40 7F000001:88B8 01 0:0 0:0 0 1000 0 6 1 0'].join('\n'), 'BE')[0].local, '127.0.0.1:40000')
  assert.deepEqual(parseTcpTable(''), [])
  assert.deepEqual(parseTcpTable(null), [])
})

test('nothing is checked off Linux, or with no /proc to read', async (t) => {
  const proc = await fakeProc(t)
  assert.equal(loopbackOwnerCheck({ platform: 'darwin', proc, pid: 100, uid: 1000 }), null)
  assert.equal(loopbackOwnerCheck({ platform: 'win32', proc, pid: 100, uid: 1000 }), null)
  assert.equal(loopbackOwnerCheck({ platform: 'linux', proc: path.join(proc, 'none'), pid: 100, uid: 1000 }), null)
  assert.equal(loopbackOwnerCheck({ platform: 'linux', proc, pid: 100, uid: null }), null, 'no account number to compare with')
  assert.equal(typeof checker(proc), 'function')
})

test('a connection this process holds is taken', async (t) => {
  const proc = await fakeProc(t, { rows: [row(SERVER_END), row({ from: FROM, to: LISTEN, inode: 501 })], procs: { 100: { ppid: 1, name: 'node', sockets: [999, 501] } } })
  assert.deepEqual(await checker(proc)(SOCKET), { ok: true })
  // Node may give the IPv6 form of an IPv4 address.
  assert.deepEqual(await checker(proc)({ ...SOCKET, localAddress: '::ffff:127.0.0.1', remoteAddress: '::ffff:127.0.0.1' }), { ok: true })
})

test('a connection from a child or a grandchild is taken: llama-server is a child', async (t) => {
  const proc = await fakeProc(t, {
    rows: [row(SERVER_END), row({ from: FROM, to: LISTEN, inode: 502 }), row({ from: ['127.0.0.1', 40100], to: LISTEN, inode: 503 })],
    procs: {
      100: { ppid: 1, name: 'node', sockets: [999] },
      200: { ppid: 100, name: 'llama-server', sockets: [502] },
      201: { ppid: 100, name: 'sh' },
      300: { ppid: 201, name: 'helper', sockets: [503] }
    }
  })
  assert.deepEqual(await checker(proc)(SOCKET), { ok: true })
  assert.deepEqual(await checker(proc)({ ...SOCKET, remotePort: 40100 }), { ok: true })
  assert.deepEqual((await descendants(proc, 100)).sort(), [200, 201, 300])
  assert.equal(await holds(proc, 200, 502), true)
  assert.equal(await holds(proc, 200, 503), false)
  assert.equal(await holds(proc, 4242, 502), false, 'a process that is gone holds nothing')
})

test('a connection from another account is closed, whoever holds it', async (t) => {
  const proc = await fakeProc(t, {
    rows: [row(SERVER_END), row({ from: FROM, to: LISTEN, uid: 1001, inode: 504 })],
    procs: { 100: { ppid: 1, name: 'node', sockets: [999] }, 200: { ppid: 100, name: 'llama-server', sockets: [504] } }
  })
  assert.deepEqual(await checker(proc)(SOCKET), { ok: false, reason: 'it comes from another account', uid: 1001 })
})

test('another loopback address with the same port as llama-server\'s connection is told apart', async (t) => {
  // Another account binds 127.0.0.5 to llama-server's source port.
  const proc = await fakeProc(t, {
    rows: [
      row(SERVER_END),
      row({ from: FROM, to: LISTEN, inode: 510 }),
      row({ from: LISTEN, to: ['127.0.0.5', 40000], inode: 998 }),
      row({ from: ['127.0.0.5', 40000], to: LISTEN, uid: 1001, inode: 511 })
    ],
    procs: { 100: { ppid: 1, name: 'node', sockets: [999, 998] }, 200: { ppid: 100, name: 'llama-server', sockets: [510] } }
  })
  assert.deepEqual(await checker(proc)(SOCKET), { ok: true }, 'llama-server\'s own')
  assert.deepEqual(await checker(proc)({ ...SOCKET, remoteAddress: '127.0.0.5' }), { ok: false, reason: 'it comes from another account', uid: 1001 })
})

test('a connection from a program of the same account that this one did not start is closed', async (t) => {
  const proc = await fakeProc(t, {
    rows: [row(SERVER_END), row({ from: FROM, to: LISTEN, inode: 505 })],
    procs: {
      100: { ppid: 1, name: 'node', sockets: [999] },
      200: { ppid: 100, name: 'llama-server' },
      // Its name holds a bracket and words that look like fields.
      400: { ppid: 1, name: 'x) S 100 (y', sockets: [505] },
      401: { ppid: 400, name: 'z' }
    }
  })
  assert.deepEqual(await checker(proc)(SOCKET), { ok: false, reason: 'it comes from a program this one did not start' })
  assert.deepEqual(await descendants(proc, 100), [200])
})

test('a connection that is not in the table, or closed by its own end, is closed', async (t) => {
  const proc = await fakeProc(t, {
    rows: [
      row(SERVER_END),
      // Closed: the kernel keeps the row with no inode.
      row({ from: FROM, to: LISTEN, state: '06', uid: 0, inode: 0 }),
      // Another connection to the same port.
      row({ from: ['127.0.0.1', 40001], to: LISTEN, inode: 506 })
    ],
    procs: { 100: { ppid: 1, name: 'node', sockets: [999, 506] } }
  })
  const check = checker(proc)
  assert.deepEqual(await check(SOCKET), { ok: false, reason: 'it closed while it was checked', closed: true })
  assert.deepEqual(await check({ ...SOCKET, remotePort: 40002 }), { ok: false, reason: 'it is not in the connection table' })
  assert.deepEqual(await check({ ...SOCKET, localPort: 35001, remotePort: 40001 }), { ok: false, reason: 'it is not in the connection table' }, 'the same client port to another listener')
  assert.deepEqual(await check({}), { ok: false, reason: 'it has no address' })
  assert.deepEqual(await check(null), { ok: false, reason: 'it has no address' })
  assert.deepEqual(await check({ ...SOCKET, remoteAddress: undefined }), { ok: false, reason: 'it has no address' })
})

test('a half-closed connection still held by a program is checked like an open one', async (t) => {
  // FIN_WAIT2 ('05') with its socket still open: another account, a program
  // of this account this one did not start, this process's own, and an
  // established row with no inode, which no open connection has.
  const proc = await fakeProc(t, {
    rows: [
      row(SERVER_END),
      row({ from: FROM, to: LISTEN, state: '05', uid: 1001, inode: 777 }),
      row({ from: ['127.0.0.1', 40001], to: LISTEN, state: '05', inode: 778 }),
      row({ from: ['127.0.0.1', 40002], to: LISTEN, state: '05', inode: 779 }),
      row({ from: ['127.0.0.1', 40003], to: LISTEN, inode: 0 })
    ],
    procs: { 100: { ppid: 1, name: 'node', sockets: [999, 779] }, 300: { ppid: 1, name: 'other', sockets: [778] } }
  })
  const check = checker(proc)
  assert.deepEqual(await check(SOCKET), { ok: false, reason: 'it comes from another account', uid: 1001 })
  assert.deepEqual(await check({ ...SOCKET, remotePort: 40001 }), { ok: false, reason: 'it comes from a program this one did not start' })
  assert.deepEqual(await check({ ...SOCKET, remotePort: 40002 }), { ok: false, reason: 'it closed while it was checked', closed: true })
  assert.deepEqual(await check({ ...SOCKET, remotePort: 40003 }), { ok: false, reason: 'it is not in the connection table' })
})

test('a table that cannot be read once checks began closes the connection', async (t) => {
  const proc = await fakeProc(t, { rows: [row({ from: FROM, to: LISTEN, inode: 507 })], procs: { 100: { ppid: 1, sockets: [507] } } })
  const check = checker(proc)
  await fs.rm(path.join(proc, '100', 'net', 'tcp'))
  assert.deepEqual(await check(SOCKET), { ok: false, reason: 'the connection table could not be read' })
})

test('a direct child is found without reading the whole process list', async (t) => {
  const proc = await fakeProc(t, {
    rows: [row(SERVER_END), row({ from: FROM, to: LISTEN, inode: 600 })],
    procs: { 100: { ppid: 1, sockets: [999], children: [200] }, 200: { ppid: 100, name: 'llama-server', sockets: [600] } }
  })
  // With no stat file, the child cannot be found by a scan.
  await fs.rm(path.join(proc, '200', 'stat'))
  assert.deepEqual(await checker(proc)(SOCKET), { ok: true })
})

test('a process whose open files cannot be read is reported as not checked', { skip: process.platform === 'win32' ? 'a folder\'s mode does not stop reading it on Windows' : process.getuid?.() === 0 && 'root reads every folder' }, async (t) => {
  const proc = await fakeProc(t, {
    rows: [row(SERVER_END), row({ from: FROM, to: LISTEN, inode: 601 })],
    procs: { 100: { ppid: 1, sockets: [999] }, 200: { ppid: 100, name: 'llama-server', sockets: [601] } }
  })
  await fs.chmod(path.join(proc, '200', 'fd'), 0o000)
  try {
    assert.equal(await holds(proc, 200, 601), null)
    assert.deepEqual(await checker(proc)(SOCKET), { ok: false, reason: 'it could not be checked' })
  } finally {
    await fs.chmod(path.join(proc, '200', 'fd'), 0o755)
  }
})

test('a long process list and a large connection table are read whole', async (t) => {
  const procs = { 100: { ppid: 1, sockets: [999] } }
  for (let i = 0; i < 600; i++) procs[1000 + i] = { ppid: 1 }
  procs[5000] = { ppid: 100, name: 'llama-server', sockets: [602] }
  const rows = [row(SERVER_END)]
  for (let i = 0; i < 20000; i++) rows.push(row({ from: ['127.0.0.1', 20000 + (i % 40000)], to: ['127.0.0.2', 1000 + (i % 30000)], uid: 2000, inode: 10000 + i, sl: i }))
  rows.push(row({ from: FROM, to: LISTEN, inode: 602 }))
  const proc = await fakeProc(t, { rows, procs })
  assert.deepEqual(await checker(proc)(SOCKET), { ok: true })
})

test('a loop in the parents table ends', async (t) => {
  const proc = await fakeProc(t, { procs: { 100: { ppid: 300 }, 200: { ppid: 100 }, 300: { ppid: 200 } } })
  assert.deepEqual((await descendants(proc, 100)).sort(), [200, 300])
})

const linux = process.platform === 'linux' && (await fs.access(`/proc/${process.pid}/net/tcp`).then(() => true, () => false))
const onLinux = linux ? {} : { skip: 'Linux with /proc only' }

// Prints its pid and parent pid, connects, says hello.
const CLIENT_CODE = `
const net = require('node:net')
const [port, wait] = process.argv.slice(1).map(Number)
console.log(process.pid)
setTimeout(() => {
  console.log(require('node:fs').readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[1])
  const s = net.connect({ host: '127.0.0.1', port }, () => s.write('hello'))
  s.on('data', (d) => console.log('got ' + d))
  s.on('close', () => { console.log('closed'); process.exit(0) })
  s.on('error', () => {})
}, wait)
`

function lines (child) {
  const out = []
  child.stdout.on('data', (d) => out.push(...d.toString().split('\n').filter(Boolean)))
  return out
}

async function until (fn, what, ms = 10_000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function watched (t) {
  const taken = []
  const refused = []
  const transport = makeTcpTransport({ onRefused: (r) => refused.push(r) })
  const listener = await transport.listen((socket) => {
    taken.push(socket)
    socket.on('data', () => socket.write('ok'))
  })
  t.after(() => listener.close())
  return { transport, listener, taken, refused }
}

test('Linux: the transport checks, and takes this process\'s own connection', onLinux, async (t) => {
  assert.equal(tcpTransport.checks, true)
  const { listener, taken, refused } = await watched(t)
  const socket = net.connect({ host: '127.0.0.1', port: listener.port })
  t.after(() => socket.destroy())
  socket.write('hello')
  const answer = await new Promise((resolve) => socket.once('data', (d) => resolve(d.toString())))
  assert.equal(answer, 'ok')
  assert.equal(taken.length, 1)
  assert.deepEqual(refused, [])
})

test('Linux: a child process is taken, as llama-server is', onLinux, async (t) => {
  const { listener, taken, refused } = await watched(t)
  const child = spawn(process.execPath, ['-e', CLIENT_CODE, String(listener.port), '0'], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const out = lines(child)
  await until(() => out.includes('got ok'), 'the child to get an answer')
  assert.equal(taken.length, 1)
  assert.deepEqual(refused, [])
})

test('Linux: a program of this account that this one did not start is closed', onLinux, async (t) => {
  const { listener, taken, refused } = await watched(t)
  // Orphaned to init: same account, no longer this process's descendant.
  const sh = spawn('/bin/sh', ['-c', `"${process.execPath}" -e "$0" "$1" 500 &`, CLIENT_CODE, String(listener.port)], { stdio: ['ignore', 'pipe', 'inherit'] })
  const out = lines(sh)
  await until(() => out.length >= 2, 'the program to connect')
  const [pid, ppid] = out.map(Number)
  t.after(() => { try { process.kill(pid) } catch {} })
  if (ppid === process.pid) return t.skip('this process takes in orphans here (it runs as init or a subreaper)')
  await until(() => out.includes('closed'), 'the program to be closed')
  assert.ok(!out.includes('got ok'), 'it got no answer')
  assert.equal(taken.length, 0)
  assert.deepEqual(refused, [{ reason: 'it comes from a program this one did not start', uid: null, port: listener.port }])
})

test('Linux: a connection that sends and closes while it is checked is closed unreported', onLinux, async (t) => {
  const owner = loopbackOwnerCheck()
  const results = []
  const refused = []
  const transport = makeTcpTransport({
    check: async (socket) => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const result = await owner(socket)
      results.push(result)
      return result
    },
    onRefused: (r) => refused.push(r)
  })
  const listener = await transport.listen(() => assert.fail('a closed connection was taken'))
  t.after(() => listener.close())
  const socket = net.connect({ host: '127.0.0.1', port: listener.port }, () => socket.end('hello'))
  socket.on('error', () => {})
  await until(() => results.length === 1, 'the check')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(results[0].closed, true, JSON.stringify(results[0]))
  assert.deepEqual(refused, [])
})

test('Linux: another account that half-closes while it is checked is still reported', linux && process.getuid() === 0 ? {} : { skip: 'Linux, run as root, only' }, async (t) => {
  const owner = loopbackOwnerCheck()
  const refused = []
  const transport = makeTcpTransport({
    check: async (socket) => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      return owner(socket)
    },
    onRefused: (r) => refused.push(r)
  })
  const listener = await transport.listen(() => assert.fail('another account was taken'))
  t.after(() => listener.close())
  const code = `
const s = require('node:net').connect({ host: '127.0.0.1', port: Number(process.argv[1]) }, () => { s.end('hello'); console.log('ended') })
s.on('close', () => { console.log('closed'); process.exit(0) })
s.on('error', () => {})
`
  const child = spawn(process.execPath, ['-e', code, String(listener.port)], { stdio: ['ignore', 'pipe', 'inherit'], uid: 65534, gid: 65534 })
  t.after(() => child.kill())
  const out = lines(child)
  await until(() => out.includes('closed'), 'the other account to be closed')
  assert.deepEqual(refused, [{ reason: 'it comes from another account', uid: 65534, port: listener.port }])
})

test('Linux: another account is closed', linux && process.getuid() === 0 ? {} : { skip: 'Linux, run as root, only' }, async (t) => {
  const { listener, taken, refused } = await watched(t)
  const child = spawn(process.execPath, ['-e', CLIENT_CODE, String(listener.port), '0'], { stdio: ['ignore', 'pipe', 'inherit'], uid: 65534, gid: 65534 })
  t.after(() => child.kill())
  const out = lines(child)
  await until(() => out.includes('closed'), 'the other account to be closed')
  assert.ok(!out.includes('got ok'), 'it got no answer')
  assert.equal(taken.length, 0)
  assert.deepEqual(refused, [{ reason: 'it comes from another account', uid: 65534, port: listener.port }])
})
