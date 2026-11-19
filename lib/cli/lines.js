// Lines of styled text laid out for a width. A line is
//   { segs, first, rest, hard, rule, table }
// segs: the text, as segments (style.js). first and rest: what starts its
// first row and the rows after it, such as a bullet and the space under it.
// hard: break anywhere, keeping every space (code). rule: a line across.
// table: { header, align, rows }, each cell a list of segments.
// wrap() gives the rows it takes at a width, each a list of segments. The
// layout happens at print time, so a resized terminal lays the same lines
// out again.

import { width, graphemes, charWidth } from './text.js'
import { seg } from './style.js'

function segsWidth (segs) {
  let n = 0
  for (const s of segs) n += width(s.t)
  return n
}

function blank (n) {
  return n > 0 ? [seg(' '.repeat(n))] : []
}

// Adds text to a row, joined to the last segment when the style is the
// same, but never to the first `keep` (a prefix).
function append (row, t, s, keep = 0) {
  if (!t) return
  const last = row.length > keep ? row[row.length - 1] : null
  if (last && last.s === s) last.t += t
  else row.push({ t, s })
}

function trimEnd (row, keep) {
  while (row.length > keep) {
    const last = row[row.length - 1]
    const t = last.t.replace(/ +$/, '')
    if (t) {
      last.t = t
      break
    }
    row.pop()
  }
  return row
}

// The rows a line of text takes at `cols` columns.
function wrapText (line, cols) {
  const first = line.first || []
  const rest = line.rest || blank(segsWidth(first))
  const rows = []
  let prefix = first
  let row = prefix.map((s) => ({ ...s }))
  let used = segsWidth(prefix)
  // At least one column for the text, however narrow.
  const room = () => Math.max(1, cols - segsWidth(prefix))
  const newRow = () => {
    rows.push(line.hard ? row : trimEnd(row, prefix.length))
    prefix = rest
    row = prefix.map((s) => ({ ...s }))
    used = segsWidth(prefix)
  }
  const atStart = () => used === segsWidth(prefix)
  for (const s of line.segs || []) {
    const text = String(s.t)
    if (!text) continue
    const tokens = line.hard ? graphemes(text) : text.match(/\s+|\S+/g) || []
    for (const token of tokens) {
      const w = width(token)
      if (!line.hard && /^\s+$/.test(token)) {
        // Spaces never start a row, and a row never ends with them.
        if (atStart()) continue
        if (used + w > cols) {
          newRow()
          continue
        }
        append(row, token, s.s, prefix.length)
        used += w
        continue
      }
      if (used + w <= cols) {
        append(row, token, s.s, prefix.length)
        used += w
        continue
      }
      if (!atStart() && w <= room()) {
        newRow()
        append(row, token, s.s, prefix.length)
        used += w
        continue
      }
      // Longer than a row: broken where it reaches the edge.
      for (const g of graphemes(token)) {
        const gw = charWidth(g)
        if (used + gw > cols && !atStart()) newRow()
        append(row, g, s.s, prefix.length)
        used += gw
      }
    }
  }
  rows.push(line.hard ? row : trimEnd(row, prefix.length))
  return rows
}

// Cells that do not fit take more rows, inside their column.
function wrapTable (line, cols) {
  const { header = [], align = [], rows = [] } = line.table
  const all = [header, ...rows].filter((r) => r && r.length)
  const n = Math.max(0, ...all.map((r) => r.length))
  if (n === 0) return []
  const prefix = line.first || []
  const indent = segsWidth(prefix)
  // Borders: "│ " before each column and " │" at the end.
  const room = Math.max(n * 3, cols - indent - (n * 3 + 1))
  const natural = []
  for (let c = 0; c < n; c++) natural[c] = Math.max(1, ...all.map((r) => segsWidth(r[c] || [])))
  const widths = natural.slice()
  let total = widths.reduce((a, b) => a + b, 0)
  // Narrow the widest column until it fits.
  while (total > room) {
    let widest = 0
    for (let c = 1; c < n; c++) if (widths[c] > widths[widest]) widest = c
    if (widths[widest] <= 3) break
    widths[widest]--
    total--
  }
  const border = { fg: 'deep' }
  const out = []
  const edge = (l, m, r) => out.push([...prefix, seg(l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r, border)])
  const body = (cells, bold) => {
    const wrapped = []
    for (let c = 0; c < n; c++) {
      const segs = (cells[c] || []).map((s) => bold ? { t: s.t, s: { ...(s.s || {}), b: true } } : s)
      wrapped[c] = wrapText({ segs }, widths[c])
    }
    const height = Math.max(...wrapped.map((w) => w.length))
    for (let r = 0; r < height; r++) {
      const row = [...prefix]
      for (let c = 0; c < n; c++) {
        const cell = wrapped[c][r] || []
        const pad = widths[c] - segsWidth(cell)
        const right = align[c] === 'right' ? pad : align[c] === 'center' ? Math.floor(pad / 2) : 0
        row.push(seg('│ ', border), ...blank(right), ...cell, ...blank(pad - right), seg(' ', null))
      }
      row.push(seg('│', border))
      out.push(row)
    }
  }
  edge('┌', '┬', '┐')
  if (header.length) {
    body(header, true)
    edge('├', '┼', '┤')
  }
  for (const r of rows) body(r, false)
  edge('└', '┴', '┘')
  return out
}

// Segments cut to `cols` columns, with … when they were longer.
export function cut (segs, cols) {
  if (segsWidth(segs) <= cols) return segs
  const out = []
  let used = 0
  for (const s of segs) {
    for (const g of graphemes(s.t)) {
      const w = charWidth(g)
      if (used + w > cols - 1) {
        append(out, '…', s.s)
        return out
      }
      append(out, g, s.s)
      used += w
    }
  }
  return out
}

// A table for a command's output: a dim header, then a row each, in
// columns two spaces apart. When it is too wide the `flex` columns give up
// room first and their cells end in …; a row's `note` goes on its own row
// under it, indented to the second column.
function wrapGrid (line, cols) {
  const { head = [], rows = [], align = [], flex = [] } = line.grid
  const prefix = line.first || []
  const indent = segsWidth(prefix)
  const n = Math.max(head.length, ...rows.map((r) => r.cells.length))
  const widths = []
  for (let c = 0; c < n; c++) widths[c] = Math.max(segsWidth(head[c] ? [seg(head[c])] : []), ...rows.map((r) => segsWidth(r.cells[c] || [])))
  const room = cols - indent - 2 * (n - 1)
  let total = widths.reduce((a, b) => a + b, 0)
  const shrinkable = flex.length ? flex : [n - 1]
  while (total > room) {
    let widest = -1
    for (const c of shrinkable) if (widths[c] > 6 && (widest === -1 || widths[c] > widths[widest])) widest = c
    if (widest === -1) break
    widths[widest]--
    total--
  }
  const out = []
  const render = (cells, style) => {
    const row = [...prefix]
    for (let c = 0; c < n; c++) {
      const cell = cut((cells[c] || []).map((s) => style ? { t: s.t, s: { ...(s.s || {}), ...style } } : s), widths[c])
      const pad = widths[c] - segsWidth(cell)
      if (align[c] === 'right') row.push(...blank(pad), ...cell)
      else row.push(...cell, ...(c < n - 1 ? blank(pad) : []))
      if (c < n - 1) row.push(seg('  '))
    }
    out.push(trimEnd(row, prefix.length))
  }
  if (head.length) render(head.map((h) => [seg(h)]), { d: true })
  for (const r of rows) {
    render(r.cells, null)
    if (r.note?.length) {
      const under = indent + (n > 1 ? widths[0] + 2 : 0)
      for (const noteRow of wrapText({ segs: r.note }, cols - under)) out.push([...blank(under), ...noteRow])
    }
  }
  return out
}

export function wrap (line, cols) {
  if (line.grid) return wrapGrid(line, cols)
  if (line.table) return wrapTable(line, cols)
  if (line.rule) {
    const prefix = line.first || []
    return [[...prefix, seg('─'.repeat(Math.max(1, Math.min(cols - segsWidth(prefix), 80))), line.rule === true ? { fg: 'deep' } : line.rule)]]
  }
  return wrapText(line, cols)
}

// The same line with `indent` (segments) before its first row and `under`
// (spaces as wide, unless given) before the rows after it.
export function indented (line, indent, under = blank(segsWidth(indent || []))) {
  if (!indent?.length) return line
  return {
    ...line,
    first: [...indent, ...(line.first || [])],
    rest: [...under, ...(line.rest || (line.first ? blank(segsWidth(line.first)) : []))]
  }
}

export { segsWidth }
