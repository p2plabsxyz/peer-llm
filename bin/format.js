// What the peer-llm command prints besides its plain messages: colors, sizes,
// and the list of peers `serve` shows. Nothing here writes anything.

import { modelAlias } from '../lib/capabilities.js'
import { oneLine, lendsText } from '../lib/cli/text.js'

const GiB = 1024 ** 3

// Whether output to `stream` gets colors. FORCE_COLOR set to 1, 2, 3, true or
// nothing turns them on even into a pipe or a file, and any other value, such
// as 0 or false, turns them off. Without it, NO_COLOR with any value but an
// empty one turns them off. Otherwise a terminal gets them, but not a dumb
// one. FORCE_COLOR comes first because Node reads them that way: with both
// set, it warns on start that NO_COLOR is ignored.
export function useColor (stream, env = process.env) {
  if (env.FORCE_COLOR !== undefined) return ['', '1', '2', '3', 'true'].includes(env.FORCE_COLOR)
  if (env.NO_COLOR) return false
  return !!stream?.isTTY && env.TERM !== 'dumb'
}

const STYLES = {
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  cyan: [36, 39],
  bold: [1, 22],
  dim: [2, 22]
}

// A function per style that wraps text in its ANSI codes, or gives the text
// back as it is when `on` is false. A style inside another one, such as a
// command in an error, gives the outer one back where it ends.
export function palette (on) {
  const c = { on: !!on }
  for (const [name, [open, close]] of Object.entries(STYLES)) {
    const start = `\x1b[${open}m`
    const end = `\x1b[${close}m`
    c[name] = c.on ? (text) => start + String(text).replaceAll(end, end + start) + end : (text) => String(text)
  }
  // Commands in backticks, such as `peer-llm serve`, stand out.
  c.hint = (text) => c.on ? String(text).replace(/`[^`\n]+`/g, (cmd) => c.cyan(cmd)) : String(text)
  return c
}

// GB of 1024³ bytes, with one decimal under 10 GB.
export function gb (bytes) {
  return (bytes / GiB).toFixed(bytes >= 10 * GiB ? 0 : 1) + ' GB'
}

// MB under a GB.
export function size (bytes) {
  return bytes >= GiB ? gb(bytes) : Math.max(1, Math.round(bytes / 1024 ** 2)) + ' MB'
}

// A peer by its name, or by the start of its id when it has none.
export function peerName (peer) {
  return oneLine(peer.name) || String(peer.id || '').slice(0, 8)
}

// Bytes a peer lends, or null when it lends nothing. A peer lends when it
// runs requests for others or lends memory for split models. It may lend
// with no memory to spare (0): it then runs requests with its own models.
export function lent (peer) {
  if (!peer.memory || !(peer.roles?.delegate || peer.roles?.stage)) return null
  return Number.isFinite(peer.memory.budget) ? peer.memory.budget : 0
}

// A round trip in whole milliseconds, or '' before one is measured.
export function latency (rtt) {
  return Number.isFinite(rtt) && rtt >= 0 ? `${Math.max(1, Math.round(rtt))} ms` : ''
}

// The first few models by the alias people type, then how many more.
export function modelList (models, max = 3) {
  const names = (Array.isArray(models) ? models : []).map((m) => modelAlias(m.name, m.quant))
  if (names.length === 0) return 'no models'
  if (names.length <= max) return names.join(', ')
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`
}

// Names longer than this push their own line out instead of every line.
const NAME_WIDTH = 24

function pad (text, width) {
  return ' '.repeat(Math.max(0, width - text.length))
}

// How a peer is reached: on the LAN, directly over the internet, or relayed
// through another of the person's devices, named by its name, never its key.
export function peerWhere (peer) {
  if (peer.lan) return 'LAN'
  if (peer.via) return `relayed via ${oneLine(peer.via.name, 40) || 'another device'}`
  return 'internet'
}

// One line per peer, in columns: name, LAN, internet or the device it is
// relayed through, what it lends, its round trip when there is one, and its
// models.
export function peerLines (peers, c = palette(false)) {
  const rows = peers.map((p) => {
    const bytes = lent(p)
    const lending = !p.memory
      ? { text: 'not known yet', paint: c.dim }
      : bytes === null ? { text: 'not lending', paint: c.red } : { text: lendsText(bytes, gb), paint: c.green }
    return { name: peerName(p), where: peerWhere(p), lending, rtt: latency(p.rtt), models: modelList(p.models) }
  })
  const widest = (pick, max = Infinity) => Math.min(max, Math.max(0, ...rows.map((r) => pick(r).length)))
  const name = widest((r) => r.name, NAME_WIDTH)
  const where = widest((r) => r.where)
  const lending = widest((r) => r.lending.text)
  const rtt = widest((r) => r.rtt)
  return rows.map((r) => {
    const cells = [
      c.bold(r.name) + pad(r.name, name),
      c.dim(r.where) + pad(r.where, where),
      r.lending.paint(r.lending.text) + pad(r.lending.text, lending)
    ]
    if (rtt > 0) cells.push(pad(r.rtt, rtt) + c.dim(r.rtt))
    cells.push(r.models === 'no models' ? c.dim(r.models) : r.models)
    return '  ' + cells.join('  ')
  })
}

// This device and the private peers that lend, with the memory they bring:
// "3 devices, 112 GB together". self.budget is the memory this device has for
// models. Public peers are strangers and do not count.
export function summary (peers, self = {}) {
  let n = 1
  let bytes = Number.isFinite(self.budget) ? self.budget : 0
  for (const p of peers) {
    const b = p.scope === 'public' ? null : lent(p)
    if (b === null) continue
    n++
    bytes += b
  }
  return `${n} ${n === 1 ? 'device' : 'devices'}, ${gb(bytes)}${n > 1 ? ' together' : ''}`
}

// The public mesh in one line: how many strangers, and what they lend.
export function publicLine (peers, c = palette(false)) {
  let n = 0
  let bytes = 0
  for (const p of peers) {
    const b = lent(p)
    if (b === null) continue
    n++
    bytes += b
  }
  const lending = n ? c.green(`${n} lending ${gb(bytes)}`) : c.red('none lending')
  return `${c.dim('public mesh:')} ${peers.length} ${peers.length === 1 ? 'device' : 'devices'}, ${lending}`
}

function byName (a, b) {
  return peerName(a).localeCompare(peerName(b)) || String(a.id).localeCompare(String(b.id))
}

// What serve prints when its peers change: "peers: none", or a line for each
// of your devices by name, one for the public mesh, and the total.
export function peerList (peers, self = {}, c = palette(false)) {
  const own = peers.filter((p) => p.scope !== 'public').sort(byName)
  const strangers = peers.filter((p) => p.scope === 'public')
  if (own.length === 0 && strangers.length === 0) return `${c.bold('peers:')} none`
  const lines = [c.bold('peers:'), ...peerLines(own, c)]
  if (strangers.length) lines.push('  ' + publicLine(strangers, c))
  if (own.length) lines.push('  ' + c.bold(summary(own, self)))
  return lines.join('\n')
}

// How far a reading may move before the list shows the new one.
export const STEADY = Object.freeze({
  rtt: Object.freeze({ ratio: 0.5, min: 3 }),
  memory: Object.freeze({ ratio: 0.1, min: GiB / 2 })
})

// The reading to show: the one shown before while a new one stays within
// `ratio` of it, or within `min`. Round trips and free memory move a little
// with every advert, and that alone should not print the list again. With no
// new reading the one shown stays.
export function steady (shown, value, { ratio = 0, min = 0 } = {}) {
  if (!Number.isFinite(value)) return Number.isFinite(shown) ? shown : null
  if (!Number.isFinite(shown)) return value
  return Math.abs(value - shown) <= Math.max(min, Math.abs(shown) * ratio) ? shown : value
}

// Peers with their round trip and lent memory held steady against the
// readings shown before (`shown`: peer id to { rtt, budget }). Returns the
// peers to print and the readings to keep for the next time.
export function steadyPeers (peers, shown = new Map()) {
  const next = new Map()
  const out = peers.map((p) => {
    const before = shown.get(p.id) || {}
    const now = { rtt: steady(before.rtt, p.rtt, STEADY.rtt), budget: steady(before.budget, p.memory?.budget, STEADY.memory) }
    next.set(p.id, now)
    return { ...p, rtt: now.rtt, memory: p.memory ? { ...p.memory, budget: now.budget ?? 0 } : null }
  })
  return { peers: out, shown: next }
}

// Whether to print a message now: the same one at most once in `every` ms.
// What was printed is kept only that long, and never more than `max` of
// them, the oldest going first: serve runs for months, and warnings that
// each read a little differently (an address, a count) would otherwise be
// kept for as long as it runs.
export function oncePer (every = 60_000, max = 256, now = () => Date.now()) {
  const said = new Map() // message -> when, oldest first
  const fresh = (message) => {
    const at = now()
    const last = said.get(message)
    if (last !== undefined && at - last < every) return false
    said.delete(message)
    said.set(message, at)
    for (const [key, when] of said) {
      if (said.size <= max && at - when < every) break
      said.delete(key)
    }
    return true
  }
  // How many it keeps now.
  Object.defineProperty(fresh, 'kept', { get: () => said.size })
  return fresh
}
