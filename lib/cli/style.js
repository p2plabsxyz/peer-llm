// Colors for the interactive mode: PeerSky's blues, or the colors of one of
// PeerSky's browser themes, in true color where the terminal shows it, the
// nearest of 256 colors where it does not, and the plain 16 otherwise.
// NO_COLOR keeps every color out; bold, dim and the like stay, since they
// are not colors.
//
// Text is styled as segments, [{ t: 'text', s: { fg, bg, b, d, i, u, x } }],
// so it can be wrapped and cut without breaking a color code in two. fg and
// bg are a color name from COLORS or '#rrggbb'. b bold, d dim, i italic,
// u underline, x crossed out.

// The Dark theme's colors, the ones the chat has always had. body and edge
// are the bird's; line is for the lines across, borders and the bar beside
// code. ink, paper and bar are what a light theme paints: its text, its
// background and the header's bar. Dark paints none of them, so the
// terminal's own stay.
export const COLORS = Object.freeze({
  sky: '#34acff',
  blue: '#1595ed',
  deep: '#2778bf',
  white: '#ffffff',
  green: '#3fb950',
  yellow: '#d29922',
  red: '#f85149',
  grey: '#8b949e',
  beak: '#c8a77a',
  wing: '#1f5f99',
  pupil: '#101418',
  body: '#34acff',
  edge: '#1595ed',
  line: '#2778bf',
  ink: null,
  paper: null,
  bar: null
})

// The 16-color stand-ins: [foreground, background] codes.
const BASIC = Object.freeze({
  sky: [94, 104],
  blue: [34, 44],
  deep: [34, 44],
  white: [97, 107],
  green: [32, 42],
  yellow: [33, 43],
  red: [31, 41],
  grey: [90, 100],
  beak: [33, 43],
  wing: [34, 44],
  pupil: [30, 40],
  body: [94, 104],
  edge: [34, 44],
  line: [34, 44],
  ink: [null, null],
  paper: [null, null],
  bar: [null, null]
})

// On a light background: green, amber and red as dark as text needs on
// each light theme's own background and bar, and a darker grey.
const ON_LIGHT = { green: '#116329', yellow: '#7d4e00', red: '#b42318', grey: '#525a63' }

// One hue in the 16 colors: the plain one for text and lines, the bright
// one for the bird.
function hue (code) {
  const plain = [code, code + 10]
  return { sky: plain, blue: plain, deep: plain, line: plain, wing: plain, edge: plain, body: [code + 60, code + 70] }
}

// shade: the background a light theme paints, in words.
function theme (name, label, shade, colors = {}, basic = {}) {
  const light = !!shade
  return Object.freeze({
    name,
    label,
    light,
    shade,
    colors: Object.freeze({ ...COLORS, ...(light ? ON_LIGHT : {}), ...colors }),
    basic: Object.freeze({ ...BASIC, ...basic })
  })
}

// PeerSky's browser themes, in the order its settings list them (the
// peersky-browser repo, src/pages/theme/themes.css), without Transparent:
// in a terminal it looked the same as Dark. Dark keeps the terminal's own
// background. A light theme paints the browser's own: its background and
// text color, its navigation bar behind the header and its border color for
// the lines, so Light is white in any terminal. The bird takes each theme's
// two highlights; the text, a shade of them that reads on that background.
export const THEMES = Object.freeze([
  theme('light', 'Light', 'white', { sky: '#2563eb', blue: '#1d4ed8', deep: '#1d4ed8', body: '#3b82f6', edge: '#1d4ed8', wing: '#1e40af', ink: '#000000', paper: '#ffffff', bar: '#f3f4f6', line: '#d1d5db' }, hue(34)),
  theme('dark', 'Dark', null),
  theme('green', 'Green', 'light green', { sky: '#13703a', blue: '#166534', deep: '#16a34a', body: '#22c55e', edge: '#16a34a', wing: '#166534', ink: '#1b5e1f', paper: '#e8f5e8', bar: '#dcfce7', line: '#a7eabf' }, hue(32)),
  theme('cyan', 'Cyan', 'light cyan', { sky: '#00707a', blue: '#006064', deep: '#0097a7', body: '#00acc1', edge: '#0097a7', wing: '#006064', ink: '#006064', paper: '#e0f7fa', bar: '#b7fef5', line: '#81dbdd' }, hue(36)),
  theme('yellow', 'Yellow', 'light yellow', { sky: '#a14a07', blue: '#92400e', deep: '#d97706', body: '#f59e0b', edge: '#d97706', wing: '#92400e', ink: '#451a03', paper: '#fffbeb', bar: '#fef3c7', line: '#e3d9af' }, hue(33)),
  theme('violet', 'Violet', 'light violet', { sky: '#7c3aed', blue: '#6b21a8', deep: '#7c3aed', body: '#8b5cf6', edge: '#7c3aed', wing: '#581c87', ink: '#581c87', paper: '#faf5ff', bar: '#f3e8ff', line: '#e9d5ff' }, hue(35))
])

export const DEFAULT_THEME = 'dark'

// A theme by its name, in any case, or null.
export function findTheme (name) {
  if (typeof name !== 'string' || name.length > 40) return null
  const key = name.trim().toLowerCase()
  return THEMES.find((t) => t.name === key) || null
}

// How many colors the terminal shows: 0 (none), 16, 256 or 16777216.
// FORCE_COLOR 0 or false turns them off and 1, 2 or 3 picks 16, 256 or true
// color, the way Node reads it; NO_COLOR turns them off.
export function colorDepth (stream, env = process.env) {
  const force = env.FORCE_COLOR
  if (force !== undefined) {
    if (force === '0' || force === 'false') return 0
    if (force === '1') return 16
    if (force === '2') return 256
    if (force === '3') return 16777216
  }
  if (env.NO_COLOR) return 0
  if (force === undefined && (!stream?.isTTY || env.TERM === 'dumb')) return 0
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM || '')) return 16777216
  if (['iTerm.app', 'WezTerm', 'vscode', 'ghostty', 'Hyper', 'Tabby', 'rio'].includes(env.TERM_PROGRAM)) return 16777216
  if (/kitty|direct|alacritty|foot|ghostty/.test(env.TERM || '')) return 16777216
  if (env.WT_SESSION) return 16777216
  if (/256/.test(env.TERM || '') || env.TERM_PROGRAM === 'Apple_Terminal') return 256
  return 16
}

function rgb (hex) {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

const LEVELS = [0, 95, 135, 175, 215, 255]

function nearestLevel (v) {
  let best = 0
  for (let i = 1; i < LEVELS.length; i++) if (Math.abs(LEVELS[i] - v) < Math.abs(LEVELS[best] - v)) best = i
  return best
}

// The xterm 256-color index nearest to a color: the 6x6x6 cube or the grey
// ramp, whichever is closer.
export function to256 (hex) {
  const [r, g, b] = rgb(hex)
  const ci = [nearestLevel(r), nearestLevel(g), nearestLevel(b)]
  const cube = 16 + 36 * ci[0] + 6 * ci[1] + ci[2]
  const cubeDist = (LEVELS[ci[0]] - r) ** 2 + (LEVELS[ci[1]] - g) ** 2 + (LEVELS[ci[2]] - b) ** 2
  const avg = (r + g + b) / 3
  const gi = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)))
  const grey = 8 + gi * 10
  const greyDist = (grey - r) ** 2 + (grey - g) ** 2 + (grey - b) ** 2
  return greyDist < cubeDist ? 232 + gi : cube
}

function colorCode (color, depth, background, palette) {
  if (!color || depth === 0) return null
  const hex = color.startsWith('#') ? color : Object.hasOwn(palette.colors, color) ? palette.colors[color] : null
  if (!hex) return null
  if (depth >= 16777216) return `${background ? 48 : 38};2;${rgb(hex).join(';')}`
  if (depth >= 256) return `${background ? 48 : 38};5;${to256(hex)}`
  const basic = Object.hasOwn(palette.basic, color) ? palette.basic[color] : (background ? [0, 47] : [37, 47])
  const code = basic[background ? 1 : 0]
  return code ? String(code) : null
}

// How segments are drawn in a terminal of `depth` colors, in a theme from
// THEMES by its name (Dark for a name it does not know).
//
// A theme with a paper paints every cell. Each row starts from fill(): its
// ink on its paper, or on another background such as the bar, so a row
// erased after it is that color across. Each segment then sets its whole
// style, from a reset, and dim text is the theme's grey: how dim looks on
// a background the terminal did not pick is up to the terminal. In 16
// colors nothing is painted: each terminal has its own shade of each of
// them, and on white some would not read.
export function makeTheme (depth = 0, name = DEFAULT_THEME) {
  const palette = findTheme(name) || findTheme(DEFAULT_THEME)
  const painted = depth >= 256 && !!palette.colors.paper
  const cache = new Map()
  // The codes that start a style, '' for none. `under`: the background of
  // the row, for a painted theme.
  const open = (s, under = null) => {
    if (!s && !painted) return ''
    const st = s || {}
    const key = `${st.fg}|${st.bg}|${st.b ? 1 : 0}${st.d ? 1 : 0}${st.i ? 1 : 0}${st.u ? 1 : 0}${st.x ? 1 : 0}|${painted ? under : ''}`
    let code = cache.get(key)
    if (code === undefined) {
      const parts = painted ? ['0'] : []
      if (st.b) parts.push('1')
      if (st.d && !painted) parts.push('2')
      if (st.i) parts.push('3')
      if (st.u) parts.push('4')
      if (st.x) parts.push('9')
      const fg = colorCode(st.fg || (painted ? (st.d ? 'grey' : 'ink') : null), depth, false, palette)
      const bg = colorCode(st.bg || (painted ? under || 'paper' : null), depth, true, palette)
      if (fg) parts.push(fg)
      if (bg) parts.push(bg)
      code = parts.length ? `\x1b[${parts.join(';')}m` : ''
      cache.set(key, code)
    }
    return code
  }
  return {
    depth,
    name: palette.name,
    palette,
    painted,
    open,
    // The codes a row starts from, so a row erased after them takes the
    // theme's paper (or `under`, a color name) across: '' when the theme
    // paints nothing.
    fill (under = null) {
      return painted ? open(null, under) : ''
    },
    // A row of segments as text with its codes, on `under`.
    ansi (segs, under = null) {
      let out = ''
      if (!painted) {
        for (const seg of segs) {
          if (!seg.t) continue
          const code = open(seg.s)
          out += code ? code + seg.t + '\x1b[0m' : seg.t
        }
        return out
      }
      let last = ''
      for (const seg of segs) {
        if (!seg.t) continue
        const code = open(seg.s, under)
        out += (code === last ? '' : code) + seg.t
        last = code
      }
      return out ? out + '\x1b[0m' : ''
    }
  }
}

// A segment.
export function seg (t, s = null) {
  return { t: String(t), s }
}

// Styles used across the screen.
export const S = Object.freeze({
  brand: { fg: 'sky', b: true },
  sky: { fg: 'sky' },
  blue: { fg: 'blue' },
  deep: { fg: 'deep' },
  dim: { d: true },
  bold: { b: true },
  good: { fg: 'green' },
  warn: { fg: 'yellow' },
  bad: { fg: 'red' },
  muted: { fg: 'grey' },
  code: { fg: 'sky' },
  link: { u: true },
  you: { fg: 'blue', b: true }
})
