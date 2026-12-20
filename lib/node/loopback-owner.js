// On Linux, whether a connection to a local port comes from this process or
// one it started, read from /proc/<pid>/net/tcp and /proc/<pid>/fd.
// Elsewhere there is nothing to read, so nothing is checked.

import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const ESTABLISHED = '01'
const SCAN_AT_ONCE = 32

/**
 * The rows of /proc/<pid>/net/tcp. Addresses are hex in the machine's byte order.
 * @param {string} text
 * @param {'LE'|'BE'} [endianness]
 * @returns {{ local: string, remote: string, state: string, uid: number, inode: number }[]} local and remote as 'a.b.c.d:port'
 */
export function parseTcpTable (text, endianness = os.endianness()) {
  return String(text ?? '').split('\n').slice(1).map((line) => parseRow(line, endianness)).filter(Boolean)
}

function parseRow (line, endianness) {
  const f = line.trim().split(/\s+/)
  if (f.length < 10) return null
  const local = address(f[1], endianness)
  const remote = address(f[2], endianness)
  if (!local || !remote) return null
  const uid = Number(f[7])
  const inode = Number(f[9])
  if (!/^\d+$/.test(f[7]) || !/^\d+$/.test(f[9]) || !Number.isSafeInteger(uid) || !Number.isSafeInteger(inode)) return null
  return { local, remote, state: f[3], uid, inode }
}

function address (field, endianness) {
  const m = /^([0-9A-Fa-f]{8}):([0-9A-Fa-f]{4})$/.exec(field || '')
  if (!m) return null
  const bytes = m[1].match(/../g).map((b) => parseInt(b, 16))
  if (endianness === 'LE') bytes.reverse()
  return `${bytes.join('.')}:${parseInt(m[2], 16)}`
}

function plain (address) {
  return typeof address === 'string' ? address.replace(/^::ffff:/i, '') : ''
}

// pid -> ppid. The name in /proc/<pid>/stat may hold ')', so fields are read
// after the last one. A few files at a time, so a long process list cannot use
// up this process's open files.
async function parents (proc) {
  const out = new Map()
  let names
  try {
    names = (await fsp.readdir(proc)).filter((n) => /^\d+$/.test(n))
  } catch {
    return out
  }
  for (let i = 0; i < names.length; i += SCAN_AT_ONCE) {
    await Promise.all(names.slice(i, i + SCAN_AT_ONCE).map(async (name) => {
      try {
        const stat = await fsp.readFile(path.join(proc, name, 'stat'), 'utf8')
        const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        const ppid = Number(rest[1])
        if (Number.isSafeInteger(ppid)) out.set(Number(name), ppid)
      } catch {}
    }))
  }
  return out
}

export async function descendants (proc, pid) {
  const children = new Map()
  for (const [child, parent] of await parents(proc)) {
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(child)
  }
  const out = []
  const seen = new Set([pid])
  const queue = [pid]
  while (queue.length) {
    for (const child of children.get(queue.shift()) || []) {
      if (seen.has(child)) continue
      seen.add(child)
      out.push(child)
      queue.push(child)
    }
  }
  return out
}

// The direct children of pid from /proc/<pid>/task/*/children, or [] where
// the kernel has no such file.
async function childrenOf (proc, pid) {
  const out = []
  let tasks
  try {
    tasks = await fsp.readdir(path.join(proc, String(pid), 'task'))
  } catch {
    return out
  }
  for (const task of tasks) {
    try {
      const text = await fsp.readFile(path.join(proc, String(pid), 'task', task, 'children'), 'utf8')
      for (const child of text.split(/\s+/)) if (/^\d+$/.test(child)) out.push(Number(child))
    } catch {}
  }
  return out
}

// true or false, or null when the process's fd folder cannot be read.
export async function holds (proc, pid, inode) {
  const dir = path.join(proc, String(pid), 'fd')
  let fds
  try {
    fds = await fsp.readdir(dir)
  } catch (err) {
    return err?.code === 'ENOENT' ? false : null
  }
  const want = `socket:[${inode}]`
  for (const fd of fds) {
    try {
      if (await fsp.readlink(path.join(dir, fd)) === want) return true
    } catch {}
  }
  return false
}

function hex (address, port, endianness) {
  const bytes = address.split('.').map(Number)
  if (bytes.length !== 4 || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) return null
  if (endianness === 'LE') bytes.reverse()
  const ip = bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('')
  return `${ip}:${port.toString(16).toUpperCase().padStart(4, '0')}`
}

// The row from `from` to `to`, found by its text, so a large table is not
// parsed row by row: the established one, else one that is closing.
function findRow (text, from, to, endianness) {
  const a = hex(from[0], from[1], endianness)
  const b = hex(to[0], to[1], endianness)
  if (!a || !b) return null
  const needle = ` ${a} ${b} `
  let closing = null
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const end = text.indexOf('\n', at)
    const row = parseRow(text.slice(text.lastIndexOf('\n', at) + 1, end === -1 ? text.length : end), endianness)
    if (!row || row.local !== `${from[0]}:${from[1]}` || row.remote !== `${to[0]}:${to[1]}`) continue
    if (row.state !== ESTABLISHED) closing = row
    else if (row.inode > 0) return row
  }
  return closing
}

/**
 * Null where nothing can be checked. check(socket) resolves to { ok: true } or
 * { ok: false, reason, uid?, closed? }, closed when this process or its own
 * end closed it, so there is nothing to report.
 * @param {{ platform?: string, proc?: string, pid?: number, uid?: number, endianness?: 'LE'|'BE' }} [options]
 * @returns {((socket: { localAddress?: string, localPort?: number, remoteAddress?: string, remotePort?: number }) => Promise<{ ok: boolean, reason?: string, uid?: number, closed?: boolean }>) | null}
 */
export function loopbackOwnerCheck ({ platform = process.platform, proc = '/proc', pid = process.pid, uid = process.getuid?.(), endianness = os.endianness() } = {}) {
  if (platform !== 'linux' || !Number.isSafeInteger(uid) || !Number.isSafeInteger(pid)) return null
  const table = path.join(proc, String(pid), 'net', 'tcp')
  if (!existsSync(table)) return null
  return async function check (socket) {
    const here = plain(socket?.localAddress)
    const there = plain(socket?.remoteAddress)
    if (!here || !there || !Number.isInteger(socket.localPort) || !Number.isInteger(socket.remotePort)) return { ok: false, reason: 'it has no address' }
    let text
    try {
      text = await fsp.readFile(table, 'utf8')
    } catch {
      return { ok: false, reason: 'the connection table could not be read' }
    }
    // All four, since another loopback address such as 127.0.0.5 can reuse a source port.
    const row = findRow(text, [there, socket.remotePort], [here, socket.localPort], endianness)
    if (!row) return { ok: false, reason: 'it is not in the connection table' }
    const closed = { ok: false, reason: 'it closed while it was checked', closed: true }
    // A closing row still held by a program is checked like an open one.
    if (row.state !== ESTABLISHED && row.inode === 0) return closed
    const mine = row.state === ESTABLISHED ? { ok: true } : closed
    if (row.uid !== uid) return { ok: false, reason: 'it comes from another account', uid: row.uid }
    const seen = new Set()
    let unreadable = false
    const held = async (p) => {
      if (seen.has(p)) return false
      seen.add(p)
      const result = await holds(proc, p, row.inode)
      if (result === null) unreadable = true
      return result === true
    }
    if (await held(pid)) return mine
    // llama-server is a direct child; the whole process list only if it is not.
    for (const child of await childrenOf(proc, pid)) {
      if (await held(child)) return mine
    }
    for (const child of await descendants(proc, pid)) {
      if (await held(child)) return mine
    }
    return { ok: false, reason: unreadable ? 'it could not be checked' : 'it comes from a program this one did not start' }
  }
}
