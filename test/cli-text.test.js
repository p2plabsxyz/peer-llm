// What the interactive mode prints from others: escape sequences and control
// characters out, widths right, and markdown laid out for a terminal.

import test from 'node:test'
import assert from 'node:assert/strict'
import { safe, oneLine, width, truncate, padEnd, padStart, bytes, count, lendsText } from '../lib/cli/text.js'
import { performance } from 'node:perf_hooks'
import { render, MarkdownStream, inline, MAX_LINE } from '../lib/cli/markdown.js'
import { slowdown } from './helpers/timing.js'
import { wrap, indented } from '../lib/cli/lines.js'
import { seg, colorDepth, to256, makeTheme, THEMES, findTheme, COLORS } from '../lib/cli/style.js'
import { bird, smallBird, BIRD_WIDTH, BIRD_HEIGHT, SMALL_BIRD_WIDTH } from '../lib/cli/bird.js'
import { statsRow, spread, fitRow, devicesView, welcomeView, settingsView } from '../lib/cli/views.js'

// Anything a terminal would act on.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/ // eslint-disable-line no-control-regex

test('safe() takes out every escape sequence and control character', () => {
  const hostile = [
    'clip\x1b]52;c;cm0gLXJmIH4=\x07board', // clipboard write, BEL
    'clip\x1b]52;c;cm0gLXJmIH4=\x1b\\board', // clipboard write, ST
    'title\x1b]0;pwned\x07!', // window title
    'title\x1b]2;pwned\x1b\\!',
    'link\x1b]8;;https://evil.example/\x1b\\here\x1b]8;;\x1b\\',
    'move\x1b[2J\x1b[H\x1b[10;10Hcursor',
    'color\x1b[31;1mred\x1b[0m',
    'dcs\x1bP+q544e\x1b\\ query',
    'apc\x1b_hidden\x1b\\ text',
    'c1\u009b2Jcsi',
    'c1\u009d0;title\u009c osc',
    'keypad\x1b=\x1b>mode',
    'bell\x07\x07!',
    'back\b\b\bspace',
    'cr\roverwrite',
    'lone escape \x1b',
    'unfinished \x1b]52;c;aGVsbG8='
  ]
  for (const text of hostile) {
    const out = safe(text)
    assert.ok(!CONTROL.test(out.replace(/\n/g, '')), `${JSON.stringify(text)} gave ${JSON.stringify(out)}`)
    assert.ok(!out.includes('\x1b'), JSON.stringify(out))
  }
  assert.equal(safe('clip\x1b]52;c;cm0gLXJmIH4=\x07board'), 'clipboard')
  assert.equal(safe('title\x1b]0;pwned\x07!'), 'title!')
  assert.equal(safe('link\x1b]8;;https://evil.example/\x1b\\here\x1b]8;;\x1b\\'), 'linkhere')
  assert.equal(safe('move\x1b[2J\x1b[H\x1b[10;10Hcursor'), 'movecursor')
  assert.equal(safe('c1\u009b2Jcsi'), 'c1csi')
  assert.equal(safe('unfinished \x1b]52;c;aGVsbG8='), 'unfinished ')
  // Lines and tabs stay, as text.
  assert.equal(safe('a\r\nb\tc'), 'a\nb    c')
  // Text that reads in another order than it is written.
  assert.equal(safe('user\u202egnp.exe'), 'usergnp.exe')
  assert.equal(safe(null), '')
  assert.equal(safe(42), '42')
})

test('oneLine() is safe() on one line, cut', () => {
  assert.equal(oneLine('Laptop\n\x1b]0;x\x07 two'), 'Laptop two')
  assert.equal(oneLine('a'.repeat(10), 5), 'aaaa…')
})

test('widths count wide characters twice and marks not at all', () => {
  assert.equal(width('hello'), 5)
  assert.equal(width('日本語'), 6)
  assert.equal(width('e\u0301'), 1)
  assert.equal(width('👍'), 2)
  assert.equal(width('\x1b[1mbold\x1b[0m'), 4)
  assert.equal(truncate('日本語です', 5), '日本…')
  assert.equal(padEnd('ab', 4), 'ab  ')
  assert.equal(padStart('ab', 4), '  ab')
  assert.equal(bytes(563036064), '537 MB')
  assert.equal(bytes(24.6 * 1024 ** 3), '25 GB')
  assert.equal(bytes(1.5 * 1024 ** 3), '1.5 GB')
  assert.equal(count(1234567), '1.2M')
})

test('colors: true color, 256, 16 or none, and NO_COLOR', () => {
  const tty = { isTTY: true }
  assert.equal(colorDepth(tty, { COLORTERM: 'truecolor' }), 16777216)
  assert.equal(colorDepth(tty, { TERM_PROGRAM: 'iTerm.app' }), 16777216)
  assert.equal(colorDepth(tty, { TERM: 'xterm-256color' }), 256)
  assert.equal(colorDepth(tty, { TERM: 'xterm' }), 16)
  assert.equal(colorDepth(tty, { TERM: 'xterm-256color', NO_COLOR: '1' }), 0)
  assert.equal(colorDepth({ isTTY: false }, {}), 0)
  assert.equal(colorDepth(tty, { FORCE_COLOR: '0', COLORTERM: 'truecolor' }), 0)
  // PeerSky's blues, as near as 256 colors come.
  assert.equal(to256('#34acff'), 75)
  assert.equal(to256('#1595ed'), 33)
  assert.equal(to256('#2778bf'), 31)
  assert.equal(makeTheme(16777216).ansi([seg('x', { fg: 'sky' })]), '\x1b[38;2;52;172;255mx\x1b[0m')
  assert.equal(makeTheme(256).ansi([seg('x', { fg: 'sky' })]), '\x1b[38;5;75mx\x1b[0m')
  // No colors, but bold stays.
  assert.equal(makeTheme(0).ansi([seg('x', { fg: 'sky', b: true })]), '\x1b[1mx\x1b[0m')
})

test('themes: PeerSky\'s browser themes by name, Dark for anything else', () => {
  // As the browser's settings list them, but Transparent, which in a
  // terminal was Dark.
  assert.deepEqual(THEMES.map((t) => t.label), ['Light', 'Dark', 'Green', 'Cyan', 'Yellow', 'Violet'])
  assert.deepEqual(THEMES.map((t) => t.name), ['light', 'dark', 'green', 'cyan', 'yellow', 'violet'])
  assert.equal(findTheme('Green').name, 'green')
  assert.equal(findTheme(' VIOLET ').name, 'violet')
  for (const bad of ['transparent', 'Transparent', 'blue', '', 'dark mode', '__proto__', 'constructor', 'x'.repeat(100), 42, null, undefined, {}, ['dark']]) assert.equal(findTheme(bad), null, String(bad))
  // Dark is the colors the chat has always had, and the default; a name
  // it does not know, Transparent too, is Dark.
  assert.equal(makeTheme(16777216).name, 'dark')
  assert.equal(makeTheme(16777216, 'neon').name, 'dark')
  assert.equal(makeTheme(16777216, 'transparent').name, 'dark')
  assert.deepEqual({ ...findTheme('dark').colors }, { ...COLORS })
  assert.equal(COLORS.sky, '#34acff')
  // Every theme has every color the chat draws with.
  for (const t of THEMES) assert.deepEqual(Object.keys(t.colors).sort(), Object.keys(COLORS).sort(), t.name)
  // Dark paints nothing; every other theme paints the browser's background.
  for (const t of THEMES) assert.equal(!!t.colors.paper, t.name !== 'dark', t.name)
  assert.deepEqual([findTheme('light').colors.paper, findTheme('light').colors.ink], ['#ffffff', '#000000'])
})

// How far a color is from grey: 0 for a grey, 255 for a pure hue.
function chroma (hex) {
  const n = parseInt(hex.slice(1), 16)
  const c = [n >> 16, (n >> 8) & 255, n & 255]
  return Math.max(...c) - Math.min(...c)
}

// The color of a 256-color index, as xterm draws it.
function from256 (i) {
  if (i >= 232) {
    const v = 8 + (i - 232) * 10
    return '#' + [v, v, v].map((x) => x.toString(16).padStart(2, '0')).join('')
  }
  const lv = [0, 95, 135, 175, 215, 255]
  const k = i - 16
  return '#' + [lv[Math.floor(k / 36)], lv[Math.floor(k / 6) % 6], lv[k % 6]].map((x) => x.toString(16).padStart(2, '0')).join('')
}

test('Light is white: white paper, black text, a light grey bar and grey lines, in true color and in 256', () => {
  const light = findTheme('light')
  // Everything but the highlights is grey, as near white as the browser's.
  for (const name of ['paper', 'bar', 'line', 'ink', 'grey']) assert.ok(chroma(light.colors[name]) <= 20, `${name} ${light.colors[name]} is not grey`)
  assert.equal(light.colors.paper, '#ffffff')
  assert.ok(contrast(light.colors.bar, '#ffffff') < 1.15, 'the bar is near white')
  // In 256 colors they stay grey and white, never a blue.
  for (const name of ['paper', 'bar', 'line', 'ink', 'grey']) {
    const shown = from256(to256(light.colors[name]))
    assert.ok(chroma(shown) <= 20, `${name} shows as ${shown} in 256 colors`)
  }
  assert.equal(to256(light.colors.paper), 231)
  // Each row starts from black on white, or black on the bar.
  assert.equal(makeTheme(16777216, 'light').fill(), '\x1b[0;38;2;0;0;0;48;2;255;255;255m')
  assert.equal(makeTheme(16777216, 'light').fill('bar'), '\x1b[0;38;2;0;0;0;48;2;243;244;246m')
  assert.equal(makeTheme(256, 'light').fill(), '\x1b[0;38;5;16;48;5;231m')
  // Plain text is black on white; the brand is the browser's blue on it.
  const x = (depth, segs, under) => makeTheme(depth, 'light').ansi(segs, under)
  assert.equal(x(16777216, [seg('a'), seg('b', { fg: 'sky', b: true })]), '\x1b[0;38;2;0;0;0;48;2;255;255;255ma\x1b[0;1;38;2;37;99;235;48;2;255;255;255mb\x1b[0m')
  // On the bar, the bar's grey under every piece.
  assert.match(x(16777216, [seg('a'), seg('b', { fg: 'sky' })], 'bar'), /^\x1b\[0;38;2;0;0;0;48;2;243;244;246ma\x1b\[0;38;2;37;99;235;48;2;243;244;246mb\x1b\[0m$/) // eslint-disable-line no-control-regex
  // Dim text is the theme's grey, not a dimmed black a terminal may draw
  // its own way.
  assert.equal(x(16777216, [seg('d', { d: true })]), '\x1b[0;38;2;82;90;99;48;2;255;255;255md\x1b[0m')
  // Lines across are grey, not blue.
  assert.match(x(16777216, [seg('─', { fg: 'line' })]), /38;2;209;213;219/)
  assert.match(x(256, [seg('─', { fg: 'line' })]), /38;5;188;48;5;231/)
  // In 16 colors, or none, nothing is painted: the 16 are each terminal's
  // own, and some would not read on white.
  for (const depth of [16, 0]) assert.equal(makeTheme(depth, 'light').fill(), '')
  assert.equal(x(16, [seg('a'), seg('b', { fg: 'sky', b: true }), seg('─', { fg: 'line' })]), 'a\x1b[1;34mb\x1b[0m\x1b[34m─\x1b[0m')
  assert.equal(x(0, [seg('a'), seg('b', { fg: 'sky', b: true })]), 'a\x1b[1mb\x1b[0m')
})

test('Dark paints nothing: rows as they always were', () => {
  const dark = makeTheme(16777216, 'dark')
  assert.equal(dark.fill(), '')
  assert.equal(dark.fill('bar'), '')
  assert.equal(dark.ansi([seg('a'), seg('b', { fg: 'sky' }), seg('c', { d: true })], 'bar'), 'a\x1b[38;2;52;172;255mb\x1b[0m\x1b[2mc\x1b[0m')
  // Its lines are the deep blue they were.
  assert.equal(dark.ansi([seg('─', { fg: 'line' })]), '\x1b[38;2;39;120;191m─\x1b[0m')
  assert.equal(makeTheme(16, 'dark').ansi([seg('─', { fg: 'line' })]), '\x1b[34m─\x1b[0m')
})

test('each theme in true color, in 256 colors, in 16, and in none', () => {
  const x = (depth, name, s) => makeTheme(depth, name).ansi([seg('x', s)])
  // The brand in each theme's own color, on its own background.
  assert.equal(x(16777216, 'green', { fg: 'sky', b: true }), '\x1b[0;1;38;2;19;112;58;48;2;232;245;232mx\x1b[0m')
  assert.equal(x(16777216, 'violet', { fg: 'sky' }), '\x1b[0;38;2;124;58;237;48;2;250;245;255mx\x1b[0m')
  assert.equal(x(16777216, 'dark', { fg: 'sky' }), '\x1b[38;2;52;172;255mx\x1b[0m')
  // 256 colors: the nearest one.
  assert.equal(x(256, 'cyan', { fg: 'sky' }), `\x1b[0;38;5;${to256('#00707a')};48;5;${to256('#e0f7fa')}mx\x1b[0m`)
  assert.equal(x(256, 'dark', { fg: 'sky' }), '\x1b[38;5;75mx\x1b[0m')
  assert.notEqual(to256('#00707a'), 75)
  // 16 colors: the theme's hue, plain for text and lines and bright for the
  // bird.
  const sixteen = { light: 34, dark: 94, green: 32, cyan: 36, yellow: 33, violet: 35 }
  for (const [name, code] of Object.entries(sixteen)) assert.equal(x(16, name, { fg: 'sky' }), `\x1b[${code}mx\x1b[0m`, name)
  assert.equal(x(16, 'green', { fg: 'line' }), '\x1b[32mx\x1b[0m')
  assert.equal(x(16, 'green', { fg: 'body' }), '\x1b[92mx\x1b[0m')
  assert.equal(x(16, 'green', { fg: 'white', bg: 'deep' }), '\x1b[97;42mx\x1b[0m')
  // No colors in any theme, but bold stays.
  for (const t of THEMES) assert.equal(x(0, t.name, { fg: 'sky', bg: 'deep', b: true }), '\x1b[1mx\x1b[0m')
  // The bird in each theme's highlights.
  const bird16m = (name) => makeTheme(16777216, name).ansi(bird(16777216).flat())
  assert.match(bird16m('dark'), /38;2;52;172;255/)
  assert.match(bird16m('green'), /38;2;34;197;94/)
  assert.doesNotMatch(bird16m('green'), /52;172;255/)
  assert.match(bird16m('yellow'), /2;245;158;11/)
})

// WCAG contrast of two colors.
function contrast (a, b) {
  const lum = (hex) => {
    const n = parseInt(hex.slice(1), 16)
    const [r, g, bl] = [n >> 16, (n >> 8) & 255, n & 255].map((v) => {
      v /= 255
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

test('text reads on what each theme paints: its background and its bar, or a dark terminal for Dark', () => {
  for (const t of THEMES) {
    const backs = t.colors.paper ? [t.colors.paper, t.colors.bar] : ['#000000']
    for (const back of backs) {
      for (const name of ['sky', 'blue', 'green', 'yellow', 'red', 'grey', ...(t.colors.ink ? ['ink'] : [])]) {
        const ratio = contrast(t.colors[name], back)
        assert.ok(ratio >= 4.5, `${t.name} ${name} ${t.colors[name]} on ${back}: ${ratio.toFixed(2)}`)
      }
    }
    // The lines show, and the bar is a light one.
    if (t.colors.paper) {
      assert.ok(contrast(t.colors.line, t.colors.paper) >= 1.2, `${t.name}: its lines on its background`)
      assert.ok(contrast(t.colors.bar, '#ffffff') < 1.5, `${t.name}: its bar is light`)
    }
    // White on the chips, as the browser puts white on its highlights.
    assert.ok(contrast('#ffffff', t.colors.deep) >= 3, `${t.name}: white on ${t.colors.deep}`)
  }
})

test('the bird fits its box at every color depth', () => {
  for (const depth of [0, 16, 256, 16777216]) {
    const rows = bird(depth)
    assert.equal(rows.length, BIRD_HEIGHT)
    for (const row of rows) assert.equal(width(row.map((s) => s.t).join('')), BIRD_WIDTH)
  }
})

test('the small bird: one row, in the theme\'s bird colors, and none without colors', () => {
  for (const depth of [16, 256, 16777216]) {
    const row = smallBird(depth)
    assert.equal(width(row.map((s) => s.t).join('')), SMALL_BIRD_WIDTH)
    assert.ok(row.every((s) => /^[▀▄█ ]$/.test(s.t)), 'half blocks only')
  }
  assert.equal(SMALL_BIRD_WIDTH, 6)
  // Its colors are the big bird's: body, edge, wing, eye and beak.
  const names = new Set(smallBird(16777216).flatMap((s) => [s.s?.fg, s.s?.bg]).filter(Boolean))
  assert.deepEqual([...names].sort(), ['beak', 'body', 'edge', 'pupil', 'white', 'wing'])
  assert.match(makeTheme(16777216, 'green').ansi(smallBird(16777216)), /38;2;34;197;94/)
  assert.match(makeTheme(16777216, 'dark').ansi(smallBird(16777216)), /38;2;52;172;255/)
  // Without colors its shape is a smudge, so it is left out.
  assert.deepEqual(smallBird(0), [])
})

test('the stats row: the small bird when it has room, the first thing left out when not', () => {
  const plain = (row) => row.map((s) => s.t).join('')
  const left = [seg(' '), seg('peer-llm'), seg('  '), seg('Studio')]
  const right = [seg('Home · 2 devices online'), seg(' ')]
  const small = smallBird(16777216)
  // Room: the bird, then the name, and the right part where it was.
  let row = statsRow(left, right, 100, small)
  assert.match(plain(row), /^ [▀▄█ ]{6} peer-llm {2}Studio +Home · 2 devices online $/)
  assert.equal(width(plain(row)), 100)
  // One column short for the bird: no bird, and nothing else moves.
  const need = width(plain(left)) + width(plain(right)) + 2
  for (const cols of [need, need + SMALL_BIRD_WIDTH]) {
    row = statsRow(left, right, cols, small)
    assert.equal(plain(row), plain(spread(left, right, cols)), String(cols))
    assert.match(plain(row), /Home · 2 devices online $/)
  }
  assert.match(plain(statsRow(left, right, need + SMALL_BIRD_WIDTH + 1, small)), /^ [▀▄█ ]{6} peer-llm.*online $/)
  // Never a second row: never wider than the terminal.
  for (let cols = 10; cols <= 120; cols++) assert.ok(width(plain(statsRow(left, right, cols, small))) <= cols, String(cols))
  // No bird given: as before.
  assert.equal(plain(statsRow(left, right, 100)), plain(spread(left, right, 100)))

  // One row: what runs now follows and is cut as it grows; the bird keeps
  // room for a short one, so it stays as the answer goes on.
  const stats = [seg(' peer-llm'), seg(' · 1 device · '), seg('lends 8.0 GB'), seg(' · ')]
  const idle = [seg('○ ready')]
  const busy = [seg('● qwen3.5-0.8b:q4_k_m on Studio 1.6 GB · 61.2 tok/s · 300 tokens')]
  for (let cols = 30; cols <= 90; cols++) {
    const a = plain(statsRow(stats, [], cols, small, idle))
    const b = plain(statsRow(stats, [], cols, small, busy))
    assert.equal(/^ [▀▄█ ]{6} peer-llm/.test(a), /^ [▀▄█ ]{6} peer-llm/.test(b), `the bird came and went at ${cols}`)
    assert.ok(width(a) <= cols && width(b) <= cols, String(cols))
    // Where there is no room for it, the row is what it was.
    if (!/^ [▀▄█ ]{6}/.test(a)) assert.equal(a, plain(fitRow([...stats, ...idle], cols)))
  }
  assert.match(plain(statsRow(stats, [], 60, small, busy)), /^ [▀▄█ ]{6} peer-llm · 1 device · lends 8\.0 GB · ● qwen.*…$/)
  assert.doesNotMatch(plain(statsRow(stats, [], 50, small, idle)), /[▀▄█]/)
})

const text = (rows) => rows.map((r) => r.map((s) => s.t).join(''))

test('markdown: emphasis, code, links with their address, lists and tables', () => {
  const segs = inline('a **bold** and *it* and `code` and [site](https://example.com) and snake_case_name')
  assert.equal(segs.map((s) => s.t).join(''), 'a bold and it and code and site (https://example.com) and snake_case_name')
  assert.equal(segs.find((s) => s.t === 'bold').s.b, true)
  assert.equal(segs.find((s) => s.t === 'it').s.i, true)
  assert.equal(segs.find((s) => s.t === 'code').s.fg, 'sky')
  assert.equal(segs.find((s) => s.t === 'site').s.u, true)
  // Bold and italic at once, with no stars left over.
  assert.deepEqual(inline('a ***both*** b'), [{ t: 'a ', s: null }, { t: 'both', s: { b: true, i: true } }, { t: ' b', s: null }])
  assert.equal(text([inline('**bold *it* more** and ***')])[0], 'bold it more and ***')

  const lines = render('# Title\n\n- one\n- two that is long enough to wrap\n\n| A | B |\n|---|--:|\n| x | 10 |\n\n```js\nlet a = 1\n```')
  const rows = lines.flatMap((l) => wrap(l, 24))
  const shown = text(rows)
  assert.equal(shown[0], 'Title')
  assert.ok(shown.includes('• one'))
  assert.ok(shown.includes('• two that is long'))
  assert.ok(shown.includes('  enough to wrap'))
  assert.ok(shown.includes('┌───┬────┐'))
  assert.ok(shown.includes('│ x │ 10 │'))
  assert.ok(shown.includes('│ let a = 1'))
})

test('a streamed answer: finished lines once, the line being written again', () => {
  const md = new MarkdownStream()
  md.push('Hello **wor')
  let r = md.take()
  assert.equal(r.done.length, 0)
  assert.equal(text(r.pending.flatMap((l) => wrap(l, 80)))[0], 'Hello **wor')
  md.push('ld**\nsecond')
  r = md.take()
  assert.equal(text(r.done.flatMap((l) => wrap(l, 80)))[0], 'Hello world')
  assert.equal(text(r.pending.flatMap((l) => wrap(l, 80)))[0], 'second')
  r = md.take(true)
  assert.equal(text(r.done.flatMap((l) => wrap(l, 80)))[0], 'second')

  // An escape sequence split between two pieces is still taken out whole.
  const hostile = new MarkdownStream()
  hostile.push('copy \x1b]5')
  hostile.take()
  hostile.push('2;c;cm0gLXJmIH4=\x07this\n')
  const out = hostile.take(true)
  assert.deepEqual(text(out.done.flatMap((l) => wrap(l, 80))), ['copy this'])
})

test('a line that never ends is read in pieces, and no answer makes the chat slow to draw', () => {
  // A long paragraph on one line is all there, cut at spaces.
  const words = Array.from({ length: 3000 }, (_, i) => 'word' + i).join(' ')
  const lines = render(words)
  assert.ok(lines.length >= 3)
  for (const l of lines) assert.ok(l.segs.map((s) => s.t).join('').length <= MAX_LINE)
  assert.equal(lines.map((l) => l.segs.map((s) => s.t).join('')).join(' '), words)
  // Marks still read in a long line.
  const long = render(`${'a '.repeat(3000)}**bold** and \`code\` ${'b '.repeat(3000)}`)
  assert.ok(long.some((l) => l.segs.some((s) => s.t === 'bold' && s.s.b)))
  assert.ok(long.some((l) => l.segs.some((s) => s.t === 'code' && s.s.fg === 'sky')))

  // As it streams: what came is finished in pieces, and the part drawn
  // again with each piece stays short, with no line break at all.
  const md = new MarkdownStream()
  let shown = ''
  for (let i = 0; i < 40; i++) {
    md.push(`w${i} `.repeat(200))
    const r = md.take()
    shown += r.done.map((l) => l.segs.map((s) => s.t).join('')).join('')
    assert.ok(r.pending.map((l) => l.segs.map((s) => s.t).join('')).join('').length <= MAX_LINE)
  }
  shown += md.take(true).done.map((l) => l.segs.map((s) => s.t).join('')).join('')
  assert.equal(shown.replace(/ /g, ''), Array.from({ length: 40 }, (_, i) => `w${i}`.repeat(200)).join(''))
  // A character of two code units is never cut in half.
  for (const l of render('😀'.repeat(5000))) assert.doesNotMatch(l.segs.map((s) => s.t).join(''), /^[\udc00-\udfff]|[\ud800-\udbff]$/)

  // What a model stuck on one mark, or another device, may send: megabytes
  // of it on one line, or as rows of one table. Each of these was read again
  // for every mark in it, and again with every piece that came.
  const hostile = ['[', '![', '`', '```', '[a](', '<http://', '**x ', '__x ', '*x ', '_x ', '~~x ', '# a' + ' '.repeat(40), '``` ', '|  ', '| [', '| [ |\n', '- [\n', ' ', '\t', '# ', '\\', '\x1b[']
  for (const mark of hostile) {
    const stream = new MarkdownStream()
    const piece = mark.repeat(Math.ceil(65536 / mark.length))
    const limit = 400 * slowdown()
    for (let i = 0; i < 8; i++) {
      stream.push(piece)
      const started = performance.now()
      stream.take()
      const ms = performance.now() - started
      assert.ok(ms < limit, `${JSON.stringify(mark)}: a draw took ${Math.round(ms)} ms`)
    }
    stream.take(true)
  }
  // An open table holds only so much before it is drawn and another starts.
  const table = new MarkdownStream()
  table.push('| a | b |\n|---|---|\n' + '| one | two |\n'.repeat(8000))
  const drawn = table.take()
  assert.ok(drawn.done.filter((l) => l.table).length >= 2)
  assert.ok(drawn.pending.every((l) => !l.table || l.table.rows.length < 3000))
})

test('oneLine() joins lines as before, however long the blanks', () => {
  const before = (value) => safe(value).replace(/\s*\n\s*/g, ' ').trim()
  const texts = ['', ' ', '\n', 'a', ' a \n b ', 'a\n\n\nb', 'a \r\n\t b\r c', '\n a  b \n', 'a\u00a0\n\u00a0b', 'a\n \n \nb\n', '  a  \n  \n  b  c  \n', 'x\x1b[31m\ny']
  const parts = ['a', ' ', '\n', '\t', '\r', 'b ', ' \n ', '\u00a0', '\u2028']
  let seed = 11
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648)
  for (let i = 0; i < 2000; i++) {
    let text = ''
    for (let n = 1 + next() % 12; n > 0; n--) text += parts[next() % parts.length]
    texts.push(text)
  }
  for (const text of texts) assert.equal(oneLine(text, 1e6), before(text), JSON.stringify(text))
  for (const blank of [' ', '\t', ' \t']) {
    const started = performance.now()
    assert.equal(oneLine(`a${blank.repeat(400000)}b`, 20), 'a' + ' '.repeat(18) + '…')
    assert.ok(performance.now() - started < 500 * slowdown())
  }
})

test('lines wrap at the width, under their prefix', () => {
  const line = indented({ segs: [seg('one two three four five six')] }, [seg('● ')])
  assert.deepEqual(text(wrap(line, 12)), ['● one two', '  three four', '  five six'])
  // A word longer than the row is broken at the edge.
  assert.deepEqual(text(wrap({ segs: [seg('abcdefghij')] }, 4)), ['abcd', 'efgh', 'ij'])
})

test('a device that lends with no memory to spare says lending, never 0 B', () => {
  const GiB = 1024 ** 3
  assert.equal(lendsText(24 * GiB), 'lends 24 GB')
  assert.equal(lendsText(0), 'lending')
  const text = (rows) => JSON.stringify(rows)
  const peer = { id: 'ab'.repeat(32), scope: 'private', name: 'Laptop', lan: true, rtt: 2, memory: { budget: 0 }, roles: { delegate: true, stage: false }, models: [] }
  const devices = text(devicesView({ name: 'Studio', lends: 0, lending: true, here: 'no models' }, [peer]))
  assert.ok(devices.includes('"lending"'), devices)
  assert.ok(!devices.includes('0 B'), devices)
  const welcome = text(welcomeView({ version: '1.0.0', name: 'Studio', lends: 0, lending: true, models: 1, meshes: [], api: null, depth: 1, cols: 120, tip: '' }))
  assert.ok(welcome.includes('"lending"') && !welcome.includes('0 B'), welcome)
  const settings = text(settingsView({ lend: true }, { lends: 0 }))
  assert.ok(!settings.includes('0 B'), settings)
})
