// What the interactive mode prints from others: escape sequences and control
// characters out, widths right, and markdown laid out for a terminal.

import test from 'node:test'
import assert from 'node:assert/strict'
import { safe, oneLine, width, truncate, padEnd, padStart, bytes, count } from '../lib/cli/text.js'
import { render, MarkdownStream, inline } from '../lib/cli/markdown.js'
import { wrap, indented } from '../lib/cli/lines.js'
import { seg, colorDepth, to256, makeTheme, THEMES, findTheme, COLORS } from '../lib/cli/style.js'
import { bird, BIRD_WIDTH, BIRD_HEIGHT } from '../lib/cli/bird.js'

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
  // As the browser's settings list them.
  assert.deepEqual(THEMES.map((t) => t.label), ['Transparent', 'Light', 'Dark', 'Green', 'Cyan', 'Yellow', 'Violet'])
  assert.deepEqual(THEMES.map((t) => t.name), ['transparent', 'light', 'dark', 'green', 'cyan', 'yellow', 'violet'])
  assert.equal(findTheme('Green').name, 'green')
  assert.equal(findTheme(' VIOLET ').name, 'violet')
  for (const bad of ['blue', '', 'dark mode', '__proto__', 'constructor', 'x'.repeat(100), 42, null, undefined, {}, ['dark']]) assert.equal(findTheme(bad), null, String(bad))
  // Dark is the colors the chat has always had, and the default; a name
  // it does not know is Dark too.
  assert.equal(makeTheme(16777216).name, 'dark')
  assert.equal(makeTheme(16777216, 'neon').name, 'dark')
  assert.deepEqual({ ...findTheme('dark').colors }, { ...COLORS })
  assert.equal(COLORS.sky, '#34acff')
  // Transparent is Dark: no theme paints a background in a terminal.
  assert.deepEqual(findTheme('transparent').colors, findTheme('dark').colors)
  assert.deepEqual(findTheme('transparent').basic, findTheme('dark').basic)
  // Every theme has every color the chat draws with.
  for (const t of THEMES) assert.deepEqual(Object.keys(t.colors).sort(), Object.keys(COLORS).sort(), t.name)
})

test('each theme in true color, in 256 colors, in 16, and in none', () => {
  const x = (depth, name, s) => makeTheme(depth, name).ansi([seg('x', s)])
  // The brand in each theme's own color.
  assert.equal(x(16777216, 'green', { fg: 'sky', b: true }), '\x1b[1;38;2;21;128;61mx\x1b[0m')
  assert.equal(x(16777216, 'violet', { fg: 'sky' }), '\x1b[38;2;124;58;237mx\x1b[0m')
  assert.equal(x(16777216, 'dark', { fg: 'sky' }), '\x1b[38;2;52;172;255mx\x1b[0m')
  // 256 colors: the nearest one.
  assert.equal(x(256, 'cyan', { fg: 'sky' }), `\x1b[38;5;${to256('#00838f')}mx\x1b[0m`)
  assert.equal(x(256, 'dark', { fg: 'sky' }), '\x1b[38;5;75mx\x1b[0m')
  assert.notEqual(to256('#00838f'), 75)
  // 16 colors: the theme's hue, plain for text and bright for the bird.
  const sixteen = { transparent: 94, light: 34, dark: 94, green: 32, cyan: 36, yellow: 33, violet: 35 }
  for (const [name, code] of Object.entries(sixteen)) assert.equal(x(16, name, { fg: 'sky' }), `\x1b[${code}mx\x1b[0m`, name)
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

test('text reads on the background each theme is for: light ones on white, dark ones on black', () => {
  for (const t of THEMES) {
    const back = t.light ? '#ffffff' : '#000000'
    for (const name of ['sky', 'blue', 'green', 'yellow', 'red', 'grey']) {
      const ratio = contrast(t.colors[name], back)
      assert.ok(ratio >= 4.5, `${t.name} ${name} ${t.colors[name]} on ${back}: ${ratio.toFixed(2)}`)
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

const text = (rows) => rows.map((r) => r.map((s) => s.t).join(''))

test('markdown: emphasis, code, links with their address, lists and tables', () => {
  const segs = inline('a **bold** and *it* and `code` and [site](https://example.com) and snake_case_name')
  assert.equal(segs.map((s) => s.t).join(''), 'a bold and it and code and site (https://example.com) and snake_case_name')
  assert.equal(segs.find((s) => s.t === 'bold').s.b, true)
  assert.equal(segs.find((s) => s.t === 'it').s.i, true)
  assert.equal(segs.find((s) => s.t === 'code').s.fg, 'sky')
  assert.equal(segs.find((s) => s.t === 'site').s.u, true)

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

test('lines wrap at the width, under their prefix', () => {
  const line = indented({ segs: [seg('one two three four five six')] }, [seg('● ')])
  assert.deepEqual(text(wrap(line, 12)), ['● one two', '  three four', '  five six'])
  // A word longer than the row is broken at the edge.
  assert.deepEqual(text(wrap({ segs: [seg('abcdefghij')] }, 4)), ['abcd', 'efgh', 'ij'])
})
