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
// are the bird's.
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
  edge: '#1595ed'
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
  edge: [34, 44]
})

// On a light background: green, amber and red as dark as text needs, and a
// darker grey. The red is the browser's own.
const ON_LIGHT = { green: '#1a7f37', yellow: '#9a6700', red: '#c62828', grey: '#57606a' }

// One hue in the 16 colors: the plain one for text, the bright one for the
// bird.
function hue (code) {
  const plain = [code, code + 10]
  return { sky: plain, blue: plain, deep: plain, wing: plain, edge: plain, body: [code + 60, code + 70] }
}

function theme (name, label, light, colors = {}, basic = {}) {
  return Object.freeze({
    name,
    label,
    light,
    colors: Object.freeze({ ...COLORS, ...(light ? ON_LIGHT : {}), ...colors }),
    basic: Object.freeze({ ...BASIC, ...basic })
  })
}

// PeerSky's browser themes, in the order its settings list them (the
// peersky-browser repo, src/pages/theme/themes.css). The bird takes each
// theme's two highlights; the text, a shade of them that reads on that
// theme's light background. No theme paints a background: the terminal's
// own stays, so the light ones are for a light terminal. Transparent is
// Dark with no background of its own, which in a terminal is Dark.
export const THEMES = Object.freeze([
  theme('transparent', 'Transparent', false),
  theme('light', 'Light', true, { sky: '#2563eb', blue: '#1d4ed8', deep: '#1d4ed8', body: '#3b82f6', edge: '#1d4ed8', wing: '#1e40af' }, hue(34)),
  theme('dark', 'Dark', false),
  theme('green', 'Green', true, { sky: '#15803d', blue: '#166534', deep: '#16a34a', body: '#22c55e', edge: '#16a34a', wing: '#166534' }, hue(32)),
  theme('cyan', 'Cyan', true, { sky: '#00838f', blue: '#006064', deep: '#0097a7', body: '#00acc1', edge: '#0097a7', wing: '#006064' }, hue(36)),
  theme('yellow', 'Yellow', true, { sky: '#b45309', blue: '#92400e', deep: '#d97706', body: '#f59e0b', edge: '#d97706', wing: '#92400e' }, hue(33)),
  theme('violet', 'Violet', true, { sky: '#7c3aed', blue: '#6b21a8', deep: '#7c3aed', body: '#8b5cf6', edge: '#7c3aed', wing: '#581c87' }, hue(35))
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
  return String(basic[background ? 1 : 0])
}

// How segments are drawn in a terminal of `depth` colors, in a theme from
// THEMES by its name (Dark for a name it does not know).
export function makeTheme (depth = 0, name = DEFAULT_THEME) {
  const palette = findTheme(name) || findTheme(DEFAULT_THEME)
  const cache = new Map()
  // The codes that start a style, '' for none.
  const open = (s) => {
    if (!s) return ''
    const key = `${s.fg}|${s.bg}|${s.b ? 1 : 0}${s.d ? 1 : 0}${s.i ? 1 : 0}${s.u ? 1 : 0}${s.x ? 1 : 0}`
    let code = cache.get(key)
    if (code === undefined) {
      const parts = []
      if (s.b) parts.push('1')
      if (s.d) parts.push('2')
      if (s.i) parts.push('3')
      if (s.u) parts.push('4')
      if (s.x) parts.push('9')
      const fg = colorCode(s.fg, depth, false, palette)
      const bg = colorCode(s.bg, depth, true, palette)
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
    open,
    // A line of segments as text with its codes.
    ansi (segs) {
      let out = ''
      for (const seg of segs) {
        if (!seg.t) continue
        const code = open(seg.s)
        out += code ? code + seg.t + '\x1b[0m' : seg.t
      }
      return out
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
