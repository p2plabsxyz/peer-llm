// What the interactive mode shows, as lines and rows of segments: the
// header, the welcome, and the tables commands print. Every string from
// another device, Hugging Face or a file name goes through oneLine() here.

import { seg, S, findTheme } from './style.js'
import { oneLine, bytes, count, width, truncate, lendsText } from './text.js'
import { bird, BIRD_WIDTH } from './bird.js'
import { cut } from './lines.js'
import { modelAlias } from '../capabilities.js'

const GiB = 1024 ** 3

// How a model that needs `need` bytes runs here, as the PeerSky desktop
// app says it: with room to spare, it runs, tight (it fits, with little left
// for other apps), partly in the RAM beside a discrete GPU, only split
// across your devices, or too big.
export function fitOf (need, local, mesh, ram = 0) {
  const here = local || 0
  if (need <= here * 0.65) return 'good'
  if (need <= here * 0.9) return 'ok'
  if (need <= here) return 'tight'
  if (need <= here + ram) return 'ram'
  if (need <= (mesh || 0)) return 'mesh'
  return 'too-big'
}

export const FITS = {
  good: { text: 'Runs well here', s: S.good },
  ok: { text: 'Runs here', s: S.sky },
  tight: { text: 'Tight fit here', s: S.warn },
  ram: { text: 'Runs here, partly in RAM', s: S.warn },
  mesh: { text: 'Needs your mesh', s: S.blue },
  'too-big': { text: 'Too big', s: S.bad }
}

// What one quantization needs before its header is read: the weights, a
// margin for the cache, and room to start (as the desktop app counts).
export function fileNeed (b) {
  return b * 1.15 + 512 * 1024 * 1024
}

function fitCell (fit) {
  const f = FITS[fit]
  return f ? [seg(f.text, f.s)] : []
}

export function blankLine () {
  return { segs: [] }
}

// A message line: ok, note, error, or plain.
export function say (text, kind = null) {
  const style = kind === 'ok' ? S.good : kind === 'warn' ? S.warn : kind === 'error' ? S.bad : kind === 'dim' ? S.dim : null
  const mark = kind === 'ok' ? '✓ ' : kind === 'error' ? '✗ ' : kind === 'warn' ? '! ' : ''
  return { first: [seg('  '), seg(mark, style)], rest: [seg('  ' + ' '.repeat(mark.length))], segs: hinted(String(text), style) }
}

// Text with `commands` in backticks shown in the brand color, without the
// backticks.
export function hinted (text, style = null) {
  const out = []
  let rest = text
  for (;;) {
    const m = /`([^`\n]+)`/.exec(rest)
    if (!m) {
      if (rest) out.push(seg(rest, style))
      return out
    }
    if (m.index) out.push(seg(rest.slice(0, m.index), style))
    out.push(seg(m[1], S.sky))
    rest = rest.slice(m.index + m[0].length)
  }
}

function grid (head, rows, { align = [], flex = [] } = {}) {
  return { first: [seg('  ')], grid: { head, rows, align, flex } }
}

// /models: the starter models, largest first, with how each fits here.
export function modelsView (list, { local, ram = 0, pooled }) {
  const rows = list.map((m, i) => ({
    cells: [
      [seg(String(i + 1), S.dim)],
      [seg(oneLine(m.name, 40), S.bold)],
      [seg(m.quant, S.dim)],
      [seg(bytes(m.bytes))],
      [seg(bytes(m.need))],
      fitCell(m.fit),
      m.installed ? [seg('downloaded', S.good)] : []
    ],
    note: [seg(oneLine(m.why, 300) + (m.projector ? ` Reads pictures (${bytes(m.projector)} more).` : ''), S.dim)]
  }))
  return [
    grid(['#', 'Model', 'Type', 'Size', 'Needs', 'Here', ''], rows, { align: ['right', null, null, 'right', 'right'], flex: [1] }),
    blankLine(),
    say(`This device has ${bytes(local)} for models${ram ? ` and ${bytes(ram)} of RAM beside its GPU` : ''}${pooled > local ? `, ${bytes(pooled)} with the devices that lend memory for split models` : ''}. \`/pull <#>\` downloads one.`, 'dim')
  ]
}

export function searchView (results) {
  const rows = results.map((r, i) => ({
    cells: [
      [seg(String(i + 1), S.dim)],
      [seg(oneLine(r.repo, 96), S.bold)],
      [seg(count(r.downloads))],
      r.gated ? [seg('needs a login', S.warn)] : []
    ]
  }))
  return [
    grid(['#', 'Repository', 'Downloads', ''], rows, { align: ['right', null, 'right'], flex: [1] }),
    blankLine(),
    say('`/files <#>` lists one\'s quantizations, with their sizes and how they fit here.', 'dim')
  ]
}

// /files: a repository's quantizations, smallest first.
export function filesView (repo, files, { local, ram = 0, pooled, have = new Set(), extra = 0 }) {
  const projector = files.projector?.bytes || 0
  const rows = files.quants.map((q, i) => {
    const fit = fitOf(fileNeed(q.bytes) + extra, local, pooled, ram)
    const state = q.sha256 && have.has(q.sha256.toLowerCase())
      ? [seg('downloaded', S.good)]
      : q.complete === false ? [seg('parts missing', S.warn)] : []
    return {
      cells: [
        [seg(String(i + 1), S.dim)],
        [seg(oneLine(q.quant || q.name, 40), S.bold)],
        [seg(bytes(q.bytes) + (q.shards > 1 ? ` in ${q.shards} parts` : ''))],
        fitCell(fit),
        state
      ]
    }
  })
  return [
    say(oneLine(repo, 120), null),
    grid(['#', 'Type', 'Size', 'Here', ''], rows, { align: ['right', null, 'right'], flex: [1] }),
    blankLine(),
    say(`${projector ? `Reads pictures: a ${bytes(projector)} file comes along. ` : ''}\`/pull <#>\` downloads one, checked against its SHA-256.`, 'dim')
  ]
}

function lentText (p) {
  if (!p.memory) return { t: 'not known yet', s: S.dim }
  if (!(p.roles?.delegate || p.roles?.stage)) return { t: 'not lending', s: S.bad }
  return { t: lendsText(p.memory.budget || 0), s: S.good }
}

function models (list, max = 3) {
  const names = (Array.isArray(list) ? list : []).map((m) => oneLine(modelAlias(m.name, m.quant), 40))
  if (names.length === 0) return 'no models'
  if (names.length <= max) return names.join(', ')
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`
}

// /devices: this device first, then your devices, then the public mesh's.
export function devicesView ({ name, lends, lending, here }, peers) {
  const self = {
    cells: [
      [seg(oneLine(name, 40), S.bold), seg(' (this device)', S.dim)],
      [seg('here', S.dim)],
      lending ? [seg(lendsText(lends), S.good)] : [seg('not lending', S.bad)],
      [seg('')],
      [seg(here)]
    ]
  }
  const sorted = peers.slice().sort((a, b) => (a.scope === b.scope ? 0 : a.scope === 'public' ? 1 : -1) || String(a.name).localeCompare(String(b.name)))
  const rows = [self, ...sorted.map((p) => {
    const lent = lentText(p)
    const where = p.scope === 'public' ? 'public' : p.lan ? 'LAN' : p.via ? `relayed via ${oneLine(p.via.name, 40) || 'another device'}` : 'internet'
    const cells = [
      [seg(oneLine(p.name || String(p.id).slice(0, 8), 40), S.bold)],
      [seg(where, p.scope === 'public' ? S.warn : S.dim)],
      [seg(lent.t, lent.s)],
      [seg(Number.isFinite(p.rtt) ? `${Math.max(1, Math.round(p.rtt))} ms` : '', S.dim)],
      [seg(models(p.models), p.models?.length ? null : S.dim)]
    ]
    return { cells, note: p.cooldown > 0 ? [seg(`resting for ${Math.ceil(p.cooldown / 1000)} s after a failure`, S.warn)] : null }
  })]
  return [grid(['Device', 'Where', 'Memory', 'Round trip', 'Models'], rows, { align: [null, null, null, 'right'], flex: [4, 0] })]
}

export function meshesView (meshes, left = []) {
  const day = (at) => new Date(at).toLocaleDateString('en-CA')
  const rows = [
    ...meshes.map((m) => ({
      cells: [
        [seg(m.id.slice(0, 12), S.dim)],
        [seg(oneLine(m.name || '(no name)', 60), S.bold)],
        [seg(`joined ${day(m.joinedAt)}`, S.dim)]
      ]
    })),
    // Left, with the code still here for /rejoin.
    ...left.map((m) => ({
      cells: [
        [seg(m.id.slice(0, 12), S.dim)],
        [seg(oneLine(m.name || '(no name)', 60), S.dim)],
        [seg(`left ${day(m.leftAt)}`, S.warn)]
      ]
    }))
  ]
  return [grid(['Id', 'Name', 'Since'], rows, { flex: [1] })]
}

// /model with no name: the models you can chat with.
export function chatModelsView (list, current) {
  const rows = list.map((m) => ({
    cells: [
      [seg(m.id === current || m.alias === current ? '●' : ' ', S.sky)],
      [seg(oneLine(m.alias, 60), S.bold)],
      [seg(bytes(m.bytes || 0))],
      [seg(m.local ? 'here' : oneLine((m.peers || []).map((p) => p.scope === 'public' ? 'public mesh' : p.name).filter(Boolean).slice(0, 2).join(', ') || 'another device', 60), m.local ? S.good : S.dim)],
      m.vision ? [seg('reads pictures', S.sky)] : []
    ]
  }))
  return [grid(['', 'Model', 'Size', 'Where', ''], rows, { align: [null, null, 'right'], flex: [1, 3] })]
}

// /settings: every option, what it is now, and how to change it.
export function settingsView (cfg, { fromFlags = new Set(), api = null, dir = '', lends = 0 }) {
  const on = (v) => v ? 'on' : 'off'
  const flag = (key) => fromFlags.has(key) ? [seg('  from the command line', S.dim)] : []
  const rows = [
    ['Model', cfg.model, '/model <name|auto>', 'model'],
    ['Thinking', on(cfg.think), '/think on|off', 'think'],
    ['Web search', on(cfg.web), '/web on|off', 'web'],
    ['Mesh memory', on(cfg.meshMemory), '/mesh-memory on|off', 'meshMemory'],
    ['Mode', cfg.mode, '/mode auto|delegate|pipeline', 'mode'],
    ['Context', `${cfg.ctx} tokens`, '/ctx <n>', 'ctx'],
    ['Guessing ahead', on(cfg.guesses), '/guesses on|off', 'guesses'],
    ['Lend', cfg.lend ? (lends > 0 ? `on, ${bytes(lends)}` : 'on') : 'off', '/lend on|off', 'lend'],
    ['Memory to lend', cfg.memory > 0 ? `up to ${cfg.memory} GB` : 'what the device can spare', '/memory <GB|auto>', 'memory'],
    ['Split models', on(cfg.stage), '--no-stage', 'stage'],
    ['Public mesh', on(cfg.public), '/public on|off', 'public'],
    ['Use public devices', on(cfg.usePublic), '/use-public on|off', 'usePublic'],
    ['Serve the public', on(cfg.servePublic), '/serve-public on|off', 'servePublic'],
    ['Theme', findTheme(cfg.theme)?.label || 'Dark', '/theme <name>', 'theme'],
    ['Local API', api || 'off', '--port <n>, --no-api', null],
    ['Data folder', dir, '--dir <path>', null]
  ].map(([label, value, how, key]) => ({
    cells: [[seg(label, S.bold)], [seg(oneLine(value, 120)), ...(key ? flag(key) : [])], [seg(how, S.sky)]]
  }))
  return [grid(['Option', 'Now', 'Change it with'], rows, { flex: [1] })]
}

// /theme alone: PeerSky's browser themes, the one in use marked, each with
// its bird's colors and its text color where the terminal shows them, and
// the background it paints (none in 16 colors).
export function themesView (themes, current, depth) {
  const back = (t) => !t.shade ? 'On the terminal\'s own background (the default)' : depth >= 256 ? `On ${t.shade}` : 'For a light terminal'
  const rows = themes.map((t) => ({
    cells: [
      [seg(t.name === current ? '●' : ' ', S.sky)],
      [seg(t.label, S.bold)],
      depth >= 256 ? [seg('██', { fg: t.colors.body }), seg('██', { fg: t.colors.edge }), seg('██', { fg: t.colors.sky })] : [],
      [seg(back(t), S.dim)]
    ]
  }))
  return [grid([], rows, { flex: [3] })]
}

// /help: the commands, in groups.
export function helpView (commands) {
  const rows = []
  for (const group of ['Chat', 'Models', 'Meshes', 'Sharing', 'Options', 'Screen']) {
    const list = commands.filter((c) => c.group === group && !c.hidden)
    if (!list.length) continue
    if (rows.length) rows.push({ cells: [] })
    rows.push({ cells: [[seg(group, S.brand)]] })
    for (const c of list) rows.push({ cells: [[seg('/' + c.name, S.sky), seg(c.args ? ' ' + c.args : '', S.dim)], [seg(c.help)]] })
  }
  const out = [grid([], rows, { flex: [1] }), blankLine()]
  out.push(say('Keys: Enter sends. A new line: Shift+Enter, Alt+Enter, Ctrl+J, or \\ at the end of a line. Up and Down go through what you sent. Tab completes. Esc or Ctrl+C stops an answer; Ctrl+C twice quits. PageUp and PageDown scroll back.', 'dim'))
  out.push(say('Drop a file on this window to attach it: text and code files, or PNG, JPEG and GIF pictures for a model that reads them.', 'dim'))
  return out
}

// The welcome: the bird, and what this device is.
export function welcomeView ({ version, name, lends, lending, models, meshes, api, depth, cols, tip }) {
  // Beside the bird, each line keeps to one row so the bird stays whole.
  const room = cols - 1 - 2 - BIRD_WIDTH - 3
  const tagline = 'Pool your devices into one AI computer.'
  const text = [
    [seg('peer-llm', S.brand), seg(` ${version}`, S.dim)],
    [seg(tagline.length <= room ? tagline : 'Your devices as one AI computer.', S.dim)],
    [seg(oneLine(name, 40), S.bold), seg(' · '), lending ? seg(lendsText(lends), S.good) : seg('not lending', S.bad), seg(` · ${models} ${models === 1 ? 'model' : 'models'} here`)],
    meshes.length
      ? [seg(`in ${meshes.length === 1 ? 'mesh' : 'meshes'} `), seg(oneLine(meshes.map((m) => m.name || m.id.slice(0, 12)).join(', '), 60), S.bold)]
      : room >= 42
        ? [seg('not in a mesh yet: ', S.warn), seg('/create', S.sky), seg(' or ', S.warn), seg('/join <code>', S.sky)]
        : [seg('no mesh yet: ', S.warn), seg('/create', S.sky), seg(' or ', S.warn), seg('/join', S.sky)],
    api ? [seg('local API ', S.dim), seg(api, S.dim)] : []
  ]
  const out = [blankLine()]
  if (cols >= BIRD_WIDTH + 40) {
    const art = bird(depth)
    for (let i = 0; i < Math.max(art.length, text.length); i++) {
      const left = art[i] || [seg(' '.repeat(BIRD_WIDTH))]
      // bird: the screen knows when this has scrolled away.
      out.push({ first: [seg('  '), ...left, seg('   ')], segs: cut(text[i] || [], room), bird: !!art[i] })
    }
  } else {
    for (const t of text) if (t.length) out.push({ first: [seg('  ')], segs: t })
  }
  out.push(blankLine())
  if (tip) {
    out.push(say('Tip: type a question and press Enter. `/help` lists the commands, `/models` suggests models for this device, and dropping a file on this window attaches it.'))
    out.push(blankLine())
  }
  return out
}

// The header's first row: `left` at the start and `right` at the end, and
// `small`, the small bird, before them when the row has room for all of it.
// In a one-row header `tail` (what runs now) follows `left` and is cut as it
// grows: the bird keeps room for a short one, so it does not come and go
// with each answer. The bird is the first to go: on a narrow terminal it is
// left out before any of the stats are cut.
export function statsRow (left, right, cols, small = [], tail = []) {
  const w = (segs) => segs.reduce((n, s) => n + width(s.t), 0)
  const room = cols - w(left) - (right.length ? w(right) + 2 : 0) - (tail.length ? TAIL_ROOM : 0)
  const row = small.length && w(small) + 1 <= room ? [seg(' '), ...small, ...left] : left
  return right.length ? spread(row, right, cols) : fitRow([...row, ...tail], cols)
}

// Columns kept for what runs now beside the small bird.
const TAIL_ROOM = 12

// A row with `left` at the start and `right` at the end of `cols` columns,
// the right part dropped when there is no room.
export function spread (left, right, cols) {
  const lw = left.reduce((n, s) => n + width(s.t), 0)
  const rw = right.reduce((n, s) => n + width(s.t), 0)
  if (lw + rw + 2 > cols) return fitRow(left, cols)
  return [...left, seg(' '.repeat(cols - lw - rw)), ...right]
}

export function fitRow (segs, cols) {
  const out = []
  let used = 0
  for (const s of segs) {
    const w = width(s.t)
    if (used + w <= cols) {
      out.push(s)
      used += w
      continue
    }
    if (cols - used > 1) out.push(seg(truncate(s.t, cols - used), s.s))
    break
  }
  return out
}

// "Studio 0.6 GB, Laptop 3.1 GB": where an answer runs, and the memory each
// device holds for it. A split says the layers each device ran and its part
// of the model: "Studio 40 layers 19 GB, Laptop 40 layers 19 GB", also when
// another device split it (route.served).
export function devicesText (route) {
  if (!route) return []
  const served = route.served?.mode === 'pipeline' && Array.isArray(route.served.devices) && route.served.devices.length > 1 ? route.served.devices : null
  const devices = served || route.devices
  if (Array.isArray(devices) && devices.length) {
    const out = []
    devices.slice(0, 6).forEach((d, i) => {
      if (i) out.push(seg(', ', S.dim))
      out.push(seg(oneLine(d.name || (d.self ? 'this device' : 'a device'), 30), S.bold))
      const layers = Number.isInteger(d.layers) && d.layers >= 0
      if (layers) out.push(seg(` ${d.layers} ${d.layers === 1 ? 'layer' : 'layers'}`, S.dim))
      const size = layers && d.modelBytes > 0 ? d.modelBytes : d.bytes
      if (Number.isFinite(size) && size > 0) out.push(seg(` ${bytes(size)}`, S.dim))
    })
    if (devices.length > 6) out.push(seg(` and ${devices.length - 6} more`, S.dim))
    // A stranger's device saw the prompt: say so wherever the route shows.
    if (route.public) out.push(seg(' on the public mesh', S.warn))
    return out
  }
  const stages = Array.isArray(route.stages) ? route.stages : []
  if (stages.length > 1) {
    const out = []
    stages.slice(0, 6).forEach((s, i) => {
      if (i) out.push(seg(' + ', S.dim))
      out.push(seg(oneLine(s.name, 30), S.bold))
      if (Number.isInteger(s.layers)) out.push(seg(` ${s.layers} layers`, S.dim))
    })
    return out
  }
  return [seg(oneLine(route.executorName || 'a device', 40), S.bold), ...(route.public ? [seg(' on the public mesh', S.warn)] : [])]
}

export { GiB }
