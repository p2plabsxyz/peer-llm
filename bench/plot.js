// Small SVG charts for the paper: black and white, vector, readable at one
// column wide. Series are told apart by marker shape and dash pattern, not
// colour, so they survive a printer.

const FONT = 'Helvetica, Arial, sans-serif'
const MARKERS = ['circle', 'square', 'triangle', 'diamond', 'cross']
const DASHES = ['', '6 4', '2 3', '10 3 2 3', '1 0']
const FILLS = ['#ffffff', '#bfbfbf', '#404040', '#e6e6e6', '#808080']
// Light to dark, for series that have an order (levels 1 to 4, say).
export const RAMP = ['#ffffff', '#bfbfbf', '#808080', '#404040', '#000000']
// Room kept between the legend box and the data, in pixels.
const LEGEND_PAD = 4
// How often the y axis may grow by GROW to make room for the legend.
const GROW = 1.15
const MAX_GROW = 6

function esc (s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

// integer: only whole numbers, for counts.
function niceTicks (min, max, count = 5, { integer = false } = {}) {
  if (min === max) return [min]
  const span = max - min
  const step = Math.pow(10, Math.floor(Math.log10(span / count)))
  const err = (count * step) / span
  const mult = err <= 0.15 ? 10 : err <= 0.35 ? 5 : err <= 0.75 ? 2 : 1
  const s = integer ? Math.max(1, Math.round(step * mult)) : step * mult
  const ticks = []
  for (let v = Math.ceil(min / s) * s; v <= max + s * 1e-9; v += s) ticks.push(+v.toPrecision(12))
  return ticks
}

function logTicks (min, max) {
  const decades = Math.log10(max) - Math.log10(min)
  const steps = decades <= 3.5 ? [1, 2, 5] : [1]
  const ticks = []
  for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) {
    for (const m of steps) ticks.push(m * Math.pow(10, e))
  }
  return ticks.filter((t) => t >= min / 1.0001 && t <= max * 1.0001)
}

// Three significant digits at most, without trailing zeros: 2.5k, not 2.50k.
function fmt (v) {
  if (v === 0) return '0'
  const a = Math.abs(v)
  if (a >= 1e6) return String(+(v / 1e6).toPrecision(3)) + 'M'
  if (a >= 1e3) return String(+(v / 1e3).toPrecision(3)) + 'k'
  return String(+v.toPrecision(3))
}

function marker (shape, x, y, size = 4.5) {
  switch (shape) {
    case 'square': return `<rect x="${x - size}" y="${y - size}" width="${size * 2}" height="${size * 2}" fill="#fff" stroke="#000" stroke-width="1.3"/>`
    case 'triangle': return `<path d="M${x} ${y - size * 1.2} L${x + size * 1.1} ${y + size * 0.8} L${x - size * 1.1} ${y + size * 0.8} Z" fill="#000"/>`
    case 'diamond': return `<path d="M${x} ${y - size * 1.3} L${x + size * 1.1} ${y} L${x} ${y + size * 1.3} L${x - size * 1.1} ${y} Z" fill="#fff" stroke="#000" stroke-width="1.3"/>`
    case 'cross': return `<path d="M${x - size} ${y - size} L${x + size} ${y + size} M${x + size} ${y - size} L${x - size} ${y + size}" stroke="#000" stroke-width="1.6"/>`
    default: return `<circle cx="${x}" cy="${y}" r="${size}" fill="#000"/>`
  }
}

function frame ({ width, height, left, right, top, bottom }) {
  return { width, height, x0: left, x1: width - right, y0: height - bottom, y1: top }
}

function axes (f, { xTicks, yTicks, xPos, yPos, xLabel, yLabel, xFmt = fmt, yFmt = fmt }) {
  let s = ''
  for (const t of yTicks) {
    const y = yPos(t)
    s += `<line x1="${f.x0}" y1="${y}" x2="${f.x1}" y2="${y}" stroke="#d9d9d9" stroke-width="0.8"/>`
    s += `<text x="${f.x0 - 8}" y="${y + 4}" font-size="12" text-anchor="end">${esc(yFmt(t))}</text>`
  }
  for (const t of xTicks) {
    const x = xPos(t)
    s += `<line x1="${x}" y1="${f.y0}" x2="${x}" y2="${f.y0 + 5}" stroke="#000" stroke-width="1"/>`
    s += `<text x="${x}" y="${f.y0 + 20}" font-size="12" text-anchor="middle">${esc(xFmt(t))}</text>`
  }
  s += `<line x1="${f.x0}" y1="${f.y0}" x2="${f.x1}" y2="${f.y0}" stroke="#000" stroke-width="1.2"/>`
  s += `<line x1="${f.x0}" y1="${f.y0}" x2="${f.x0}" y2="${f.y1}" stroke="#000" stroke-width="1.2"/>`
  if (xLabel) s += `<text x="${(f.x0 + f.x1) / 2}" y="${f.height - 10}" font-size="13" text-anchor="middle">${esc(xLabel)}</text>`
  if (yLabel) s += `<text transform="translate(16 ${(f.y0 + f.y1) / 2}) rotate(-90)" font-size="13" text-anchor="middle">${esc(yLabel)}</text>`
  return s
}

function legendWidth (items) {
  return 44 + Math.max(...items.map((i) => String(i.name).length)) * 6.8
}

// The box legend() draws for entries starting at (x, y).
function legendBox (items, x, y) {
  return { x: x - 8, y: y - 14, width: legendWidth(items), height: items.length * 20 + 8 }
}

function legend (items, x, y, kind) {
  // A white box behind the entries keeps them readable over gridlines and data.
  const box = legendBox(items, x, y)
  let s = `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" fill="#fff" fill-opacity="0.92" stroke="#000" stroke-width="0.6"/>`
  items.forEach((item, i) => {
    const yy = y + i * 20
    if (kind === 'line') {
      s += `<line x1="${x}" y1="${yy}" x2="${x + 28}" y2="${yy}" stroke="#000" stroke-width="1.5" stroke-dasharray="${item.dash}"/>`
      s += marker(item.marker, x + 14, yy)
    } else {
      s += `<rect x="${x}" y="${yy - 7}" width="20" height="14" fill="${item.fill}" stroke="#000" stroke-width="1"/>`
    }
    s += `<text x="${x + 36}" y="${yy + 4}" font-size="12">${esc(item.name)}</text>`
  })
  return s
}

function inside (box, x, y, pad) {
  return x >= box.x - pad && x <= box.x + box.width + pad && y >= box.y - pad && y <= box.y + box.height + pad
}

// Whether a polyline (pixel points) or its markers touch the box. Segments
// are walked in steps of 2 px, which is finer than any marker.
function crosses (box, pts) {
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i]
    if (inside(box, x, y, LEGEND_PAD + 6)) return true
    if (i === 0) continue
    const [px, py] = pts[i - 1]
    const steps = Math.ceil(Math.hypot(x - px, y - py) / 2)
    for (let k = 1; k < steps; k++) {
      if (inside(box, px + ((x - px) * k) / steps, py + ((y - py) * k) / steps, LEGEND_PAD)) return true
    }
  }
  return false
}

function overlaps (a, b) {
  return a.x < b.x + b.width + LEGEND_PAD && b.x < a.x + a.width + LEGEND_PAD && a.y < b.y + b.height + LEGEND_PAD && b.y < a.y + a.height + LEGEND_PAD
}

// The corners to try for a legend asked for at `at`: that one, then the
// other one on the same side, then the opposite side.
function corners (at) {
  const [v, h] = String(at).split('-')
  const vert = v === 'bottom' ? 'bottom' : 'top'
  const horiz = h === 'right' ? 'right' : 'left'
  const flipV = vert === 'top' ? 'bottom' : 'top'
  const flipH = horiz === 'left' ? 'right' : 'left'
  return { near: [`${vert}-${horiz}`, `${vert}-${flipH}`], far: [`${flipV}-${horiz}`, `${flipV}-${flipH}`] }
}

// Points that can be drawn: finite, and positive on a log axis.
function drawable (points, logX, logY) {
  return points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && (!logX || x > 0) && (!logY || y > 0))
}

// How far a log axis reaches past its ends: 3% of its span on each side, so
// no marker sits on an axis line.
function logPad (lo, hi) {
  return Math.max(1.06, Math.pow(hi / lo, 0.03))
}

// series: [{ name, points: [[x, y], ...] }]
// The legend goes in the corner `legendAt` names unless data is under it:
// then the other corner on that side, then more room above the data (unless
// yMax is given), then the other side. A log x axis reaches a little past
// its ends, given or not, so two charts with the same xMin and xMax line up;
// a linear one does when xMin is not given. A log y axis reaches a little
// past the points, and past yMin too when a point sits on it.
export function lineChart ({ series, xLabel, yLabel, logX = false, logY = false, width = 700, height = 420, legendAt = 'top-left', yMin, yMax, xMin, xMax, yInteger = false }) {
  const f = frame({ width, height, left: 72, right: 24, top: 20, bottom: 56 })
  series = series.map((s) => ({ ...s, points: drawable(s.points, logX, logY) }))
  const xs = series.flatMap((s) => s.points.map((p) => p[0]))
  const ys = series.flatMap((s) => s.points.map((p) => p[1]))
  if (xs.length === 0) throw new Error('lineChart: no points to draw')
  const [lowX, highX, lowY, highY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  let xmin = xMin ?? lowX
  let xmax = xMax ?? highX
  if (logX) {
    const pad = logPad(xmin, xmax)
    xmin /= pad
    xmax *= pad
  } else if (xMin === undefined && xmax > xmin) {
    const pad = (xmax - xmin) * 0.03
    xmin -= pad
    if (xMax === undefined) xmax += pad
  }
  let ymin = yMin ?? (logY ? lowY : Math.min(0, lowY))
  let top = yMax ?? (logY ? highY : highY * 1.08)
  if (logY) {
    const pad = logPad(lowY, highY)
    ymin = Math.min(ymin, lowY / pad)
    if (yMax === undefined) top = highY * pad
  }
  // Every point at one value still gets an axis to stand on.
  if (!(top > ymin)) top = logY ? ymin * 10 : ymin + 1
  const sx = logX
    ? (v) => f.x0 + ((Math.log10(v) - Math.log10(xmin)) / (Math.log10(xmax) - Math.log10(xmin) || 1)) * (f.x1 - f.x0)
    : (v) => f.x0 + ((v - xmin) / (xmax - xmin || 1)) * (f.x1 - f.x0)
  const scaleY = (ymax) => logY
    ? (v) => f.y0 - ((Math.log10(v) - Math.log10(ymin)) / (Math.log10(ymax) - Math.log10(ymin) || 1)) * (f.y0 - f.y1)
    : (v) => f.y0 - ((v - ymin) / (ymax - ymin || 1)) * (f.y0 - f.y1)

  const items = series.map((s, i) => ({ name: s.name, dash: DASHES[i % DASHES.length], marker: MARKERS[i % MARKERS.length] }))
  const at = (corner) => ({
    x: corner.endsWith('right') ? f.x1 - legendWidth(items) - 8 : f.x0 + 16,
    y: corner.startsWith('bottom') ? f.y0 - 20 * items.length - 6 : f.y1 + 14
  })
  const clear = (corner, sy) => {
    const { x, y } = at(corner)
    const box = legendBox(items, x, y)
    return !series.some((s) => crosses(box, s.points.map(([px, py]) => [sx(px), sy(py)])))
  }
  const { near, far } = corners(legendAt)
  let ymax = top
  let place = null
  for (let grow = 0; !place; grow++) {
    place = near.find((corner) => clear(corner, scaleY(ymax))) || null
    // Room above the data only frees a top corner.
    if (place || yMax !== undefined || near[0].startsWith('bottom') || grow >= MAX_GROW) break
    ymax = logY ? ymax * Math.sqrt(10) : ymax * GROW
  }
  if (!place) {
    ymax = top
    place = far.find((corner) => clear(corner, scaleY(ymax))) || near[0]
  }

  const sy = scaleY(ymax)
  const xTicks = logX ? logTicks(xmin, xmax) : niceTicks(xmin, xmax)
  const yTicks = logY ? logTicks(ymin, ymax) : niceTicks(ymin, ymax, 5, { integer: yInteger })
  let body = axes(f, { xTicks, yTicks, xPos: sx, yPos: sy, xLabel, yLabel })
  series.forEach((s, i) => {
    const pts = s.points.map(([x, y]) => [sx(x), sy(y)])
    body += `<polyline points="${pts.map((p) => p.join(',')).join(' ')}" fill="none" stroke="#000" stroke-width="1.5" stroke-dasharray="${items[i].dash}"/>`
    for (const [x, y] of pts) body += marker(items[i].marker, x, y)
  })
  const { x, y } = at(place)
  body += legend(items, x, y, 'line')
  return svg(width, height, body)
}

// groups: [{ label, values: [n, ...] }], series names in `names`. A value
// that is null (not measured) leaves its bar out. The legend sits top right,
// or top left when bars reach under it, with more room above the bars when
// both would cover one. `fills` colours the series in turn.
export function barChart ({ groups, names, yLabel, xLabel, width = 700, height = 420, yMax, valueLabels = true, fills = FILLS }) {
  const f = frame({ width, height, left: 72, right: 24, top: 20, bottom: 72 })
  const all = groups.flatMap((g) => g.values).filter((v) => Number.isFinite(v))
  if (all.length === 0) throw new Error('barChart: no values to draw')
  const groupWidth = (f.x1 - f.x0) / groups.length
  const barWidth = Math.min(48, (groupWidth * 0.75) / names.length)
  // Each bar in place: [group, value, series index, x].
  const bars = groups.flatMap((g, gi) => {
    // A group without some series centres the bars it has.
    const present = g.values.map((v, si) => [v, si]).filter(([v]) => Number.isFinite(v))
    const gx = f.x0 + groupWidth * gi + (groupWidth - barWidth * present.length) / 2
    return present.map(([v, si], k) => [gi, v, si, gx + k * barWidth])
  })
  const items = names.map((name, i) => ({ name, fill: fills[i % fills.length] }))
  const at = (corner) => ({ x: corner === 'top-left' ? f.x0 + 16 : f.x1 - legendWidth(items) - 4, y: f.y1 + 14 })
  const scale = (ymax) => (v) => f.y0 - (v / ymax) * (f.y0 - f.y1)
  // The bar with its value label above it.
  const clear = (corner, sy) => {
    const { x, y } = at(corner)
    const box = legendBox(items, x, y)
    return !bars.some(([, v, , bx]) => overlaps(box, { x: bx, y: sy(v) - (valueLabels ? 16 : 0), width: barWidth - 2, height: f.y0 - sy(v) + 16 }))
  }
  let ymax = yMax ?? Math.max(...all) * 1.15
  let place = null
  for (let grow = 0; !place; grow++) {
    place = ['top-right', 'top-left'].find((corner) => clear(corner, scale(ymax))) || null
    if (place || yMax !== undefined || grow >= MAX_GROW) break
    ymax *= GROW
  }
  place = place || 'top-right'

  const sy = scale(ymax)
  const yTicks = niceTicks(0, ymax)
  let body = axes(f, { xTicks: [], yTicks, xPos: () => 0, yPos: sy, yLabel, xLabel })
  for (const [, v, si, x] of bars) {
    body += `<rect x="${x}" y="${sy(v)}" width="${barWidth - 2}" height="${f.y0 - sy(v)}" fill="${fills[si % fills.length]}" stroke="#000" stroke-width="1"/>`
    if (valueLabels) body += `<text x="${x + (barWidth - 2) / 2}" y="${sy(v) - 4}" font-size="11" text-anchor="middle">${esc(fmt(v))}</text>`
  }
  groups.forEach((g, gi) => {
    const lines = String(g.label).split('\n')
    lines.forEach((line, li) => {
      body += `<text x="${f.x0 + groupWidth * gi + groupWidth / 2}" y="${f.y0 + 18 + li * 14}" font-size="12" text-anchor="middle">${esc(line)}</text>`
    })
  })
  const { x, y } = at(place)
  body += legend(items, x, y, 'bar')
  return svg(width, height, body)
}

function svg (width, height, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="${FONT}">` +
    `<rect width="${width}" height="${height}" fill="#fff"/>${body}</svg>\n`
}
