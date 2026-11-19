// Colors for the interactive mode: PeerSky's blues, in true color where the
// terminal shows it, the nearest of 256 colors where it does not, and the
// plain 16 otherwise. NO_COLOR keeps every color out; bold, dim and the like
// stay, since they are not colors.
//
// Text is styled as segments, [{ t: 'text', s: { fg, bg, b, d, i, u, x } }],
// so it can be wrapped and cut without breaking a color code in two. fg and
// bg are a color name from COLORS or '#rrggbb'. b bold, d dim, i italic,
// u underline, x crossed out.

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
  pupil: '#101418'
})

// The 16-color stand-ins: [foreground, background] codes.
const BASIC = {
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
  pupil: [30, 40]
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

function colorCode (color, depth, background) {
  if (!color || depth === 0) return null
  const hex = color.startsWith('#') ? color : COLORS[color]
  if (!hex) return null
  if (depth >= 16777216) return `${background ? 48 : 38};2;${rgb(hex).join(';')}`
  if (depth >= 256) return `${background ? 48 : 38};5;${to256(hex)}`
  const basic = BASIC[color] || (background ? [0, 47] : [37, 47])
  return String(basic[background ? 1 : 0])
}

export function makeTheme (depth = 0) {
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
      const fg = colorCode(s.fg, depth, false)
      const bg = colorCode(s.bg, depth, true)
      if (fg) parts.push(fg)
      if (bg) parts.push(bg)
      code = parts.length ? `\x1b[${parts.join(';')}m` : ''
      cache.set(key, code)
    }
    return code
  }
  return {
    depth,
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
