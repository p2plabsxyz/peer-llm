// The interactive mode's input: keys from a terminal, the line editor, and
// files dropped on the window.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { KeyParser } from '../lib/cli/keys.js'
import { pngBytes } from './helpers/pictures.js'
import { Editor } from '../lib/cli/editor.js'
import { parsePaths, looksDropped, allFiles, readAttachment, userMessage, kindOf, MAX_TEXT_FILE } from '../lib/cli/attach.js'
import { cleanSettings, Settings, DEFAULTS } from '../lib/cli/settings.js'
import { pipedText, MAX_PIPED } from '../lib/cli/text.js'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

function keys (...chunks) {
  const out = []
  const p = new KeyParser((k) => out.push(k), { wait: 5 })
  for (const c of chunks) p.push(c)
  p.flush()
  return out.map((k) => k.name === 'text' || k.name === 'paste' ? `${k.name}:${k.text}` : `${k.ctrl ? 'C-' : ''}${k.meta ? 'M-' : ''}${k.shift ? 'S-' : ''}${k.name}`)
}

test('keys: text, controls, arrows and modifiers', () => {
  assert.deepEqual(keys('hi\r'), ['text:hi', 'return'])
  assert.deepEqual(keys('\x1b[A\x1b[B\x1b[1;5C\x1b[1;3D'), ['up', 'down', 'C-right', 'M-left'])
  assert.deepEqual(keys('\x03\x04\x7f\t'), ['C-c', 'C-d', 'backspace', 'tab'])
  assert.deepEqual(keys('\x1b[5~\x1b[6~\x1b[3~'), ['pageup', 'pagedown', 'delete'])
  assert.deepEqual(keys('\x1bOH\x1bOF'), ['home', 'end'])
  // Shift+Enter as kitty, iTerm2 and xterm send it, Alt+Enter and Ctrl+J.
  assert.deepEqual(keys('\x1b[13;2u', '\x1b[27;2;13~', '\x1b\r', '\n'), ['S-return', 'S-return', 'M-return', 'C-enter'])
  // Alt with a letter.
  assert.deepEqual(keys('\x1bb'), ['M-b'])
  // A lone Escape, told apart by the wait.
  assert.deepEqual(keys('\x1b'), ['escape'])
  // A sequence split across two reads.
  assert.deepEqual(keys('\x1b[', '1;5D'), ['C-left'])
  // F1 to F5 from the Linux console (and Windows' on older Node) type
  // nothing, in one read or split.
  assert.deepEqual(keys('\x1b[[A\x1b[[E', '\x1b[', '[C', 'x'), ['f1', 'f5', 'f3', 'text:x'])
  assert.deepEqual(keys('\x1b[[', 'B'), ['f2'])
  // Mouse and focus reports are not keys.
  assert.deepEqual(keys('\x1b[<0;10;5M\x1b[I'), [])
  assert.deepEqual(keys('é日👍'), ['text:é日👍'])
})

test('keys: a bracketed paste comes whole, in pieces too', () => {
  assert.deepEqual(keys('\x1b[200~/Users/me/My\\ File.png\x1b[201~'), ['paste:/Users/me/My\\ File.png'])
  assert.deepEqual(keys('\x1b[200~line one\rline', ' two\x1b[2', '01~x'), ['paste:line one\rline two', 'text:x'])
  // Escape sequences inside a paste are part of it, not keys.
  assert.deepEqual(keys('\x1b[200~a\x1b[Ab\x1b[201~'), ['paste:a\x1b[Ab'])
})

test('editor: editing, words, lines and history', () => {
  const e = new Editor()
  e.insert('hello world')
  e.wordLeft()
  e.insert('big ')
  assert.equal(e.text, 'hello big world')
  e.end()
  e.killWord()
  assert.equal(e.text, 'hello big ')
  e.backspace()
  e.home()
  e.del()
  assert.equal(e.text, 'ello big')
  e.set('')
  e.insert('日本👍')
  e.backspace()
  assert.equal(e.text, '日本')
  e.left()
  e.insert('x')
  assert.equal(e.text, '日x本')

  // A backslash at the end of the line makes a new line.
  e.set('first \\')
  assert.equal(e.enter(), 'newline')
  assert.equal(e.text, 'first \n')
  e.insert('second')
  assert.equal(e.enter(), 'send')
  // Up and down move between the lines before they go through history.
  e.up()
  assert.equal(e.cursor, 'first '.length)

  e.remember('one')
  e.remember('two')
  e.clear()
  e.insert('draft')
  assert.equal(e.up(), true)
  assert.equal(e.text, 'two')
  e.up()
  assert.equal(e.text, 'one')
  assert.equal(e.up(), false)
  e.down()
  e.down()
  assert.equal(e.text, 'draft')
})

test('editor: what is typed, pasted or completed never holds an escape sequence or a control character', () => {
  const e = new Editor()
  // A paste as a page or a chat may have made it: a clipboard write, a
  // window title, a cleared screen, a bell, C1 controls.
  e.insert('hello \x1b]52;c;cm0gLXJmIH4=\x07\x1b]0;pwned\x1b\\world\x1b[2J\x07\u009b31m!\x00\x08')
  assert.equal(e.text, 'hello world!')
  assert.equal(e.cursor, e.text.length)
  // Its own text stays as written: line breaks, tabs, and the marks of
  // right-to-left writing.
  e.clear()
  e.insert('a\tb\r\nc\rd \u200fשלום\u202b x')
  assert.equal(e.text, 'a\tb\nc\nd \u200fשלום\u202b x')
  // A file name completed with Tab is set whole.
  e.set('/import /tmp/evil\x1b]0;x\x07name.gguf ')
  assert.equal(e.text, '/import /tmp/evilname.gguf ')
  assert.equal(e.cursor, e.text.length)
  e.set('abc', 1)
  assert.equal(e.cursor, 1)
})

test('editor: lays itself out for a width, with the cursor', () => {
  const e = new Editor()
  e.insert('abcdefghij')
  const lay = e.layout(9, 2)
  assert.deepEqual(lay.rows, ['abcdef', 'ghij'])
  assert.deepEqual([lay.row, lay.col], [1, 4])
  e.set('ab\ncd', 4)
  const two = e.layout(40, 2)
  assert.deepEqual(two.rows, ['ab', 'cd'])
  assert.deepEqual([two.row, two.col], [1, 1])
})

test('dropped paths: escaped, quoted, several, file:// and ~', () => {
  // As macOS and Linux terminals type them, wherever the tests run.
  const home = '/Users/me'
  const paths = (text) => parsePaths(text, { home, platform: 'darwin' })
  assert.deepEqual(paths('/Users/me/My\\ Photo.png '), ['/Users/me/My Photo.png'])
  assert.deepEqual(paths("'/Users/me/My Photo.png' '/tmp/a b.txt'"), ['/Users/me/My Photo.png', '/tmp/a b.txt'])
  // GNOME Terminal and its kin: single quotes, a ' in the name as '\''.
  assert.deepEqual(paths("'/home/me/it'\\''s.md' "), ["/home/me/it's.md"])
  assert.deepEqual(paths('"/tmp/say \\"hi\\".md"'), ['/tmp/say "hi".md'])
  assert.deepEqual(paths('file:///tmp/a%20b.txt'), ['/tmp/a b.txt'])
  assert.deepEqual(paths('~/notes.md'), ['/Users/me/notes.md'])
  // Not paths: text, relative names, several lines.
  assert.equal(paths('hello world'), null)
  assert.equal(paths('notes.md'), null)
  assert.equal(paths('/a\n/b'), null)
  assert.equal(paths("'/unclosed"), null)
})

test('dropped paths on Windows: drives and shares, "quoted" when they have a space', () => {
  const win = { home: 'C:\\Users\\me', platform: 'win32' }
  assert.deepEqual(parsePaths('C:\\Users\\me\\notes.md', win), ['C:\\Users\\me\\notes.md'])
  // Windows Terminal and the console quote a path that has a space.
  assert.deepEqual(parsePaths('"C:\\Users\\me\\My Photo.png" "D:\\work\\a b.txt"', win), ['C:\\Users\\me\\My Photo.png', 'D:\\work\\a b.txt'])
  // A backslash escapes nothing there, and a ' is part of a name.
  assert.deepEqual(parsePaths('"C:\\$Recycle.Bin\\x y.txt"', win), ['C:\\$Recycle.Bin\\x y.txt'])
  assert.deepEqual(parsePaths("C:\\Users\\O'Brien\\notes.md", win), ["C:\\Users\\O'Brien\\notes.md"])
  assert.deepEqual(parsePaths('\\\\server\\share\\plan.md', win), ['\\\\server\\share\\plan.md'])
  assert.deepEqual(parsePaths('file:///C:/Users/me/a%20b.txt', win), ['C:\\Users\\me\\a b.txt'])
  assert.deepEqual(parsePaths('~\\notes.md', win), ['C:\\Users\\me\\notes.md'])
  // Not paths: relative ones, one on a drive's current folder, text.
  assert.equal(parsePaths('notes.md', win), null)
  assert.equal(parsePaths('C:notes.md', win), null)
  assert.equal(parsePaths('hello world', win), null)
  assert.equal(parsePaths('"C:\\unclosed', win), null)
})

test('text typed in one piece that reads as a path is taken as a drop', () => {
  const win = { platform: 'win32' }
  // What a console that types a drop in as keys gives, on Windows.
  assert.equal(looksDropped('"C:\\Users\\me\\My Photo.png"', win), true)
  assert.equal(looksDropped('C:\\Users\\me\\notes.md', win), true)
  assert.equal(looksDropped('d:/work/notes.md', win), true)
  assert.equal(looksDropped('\\\\server\\share\\plan.md', win), true)
  assert.equal(looksDropped('file:///C:/a.md', win), true)
  assert.equal(looksDropped('C: is full', win), false)
  assert.equal(looksDropped('hello', win), false)
  // Elsewhere.
  for (const platform of ['darwin', 'linux']) {
    assert.equal(looksDropped("'/Users/me/My Photo.png'", { platform }), true)
    assert.equal(looksDropped('~/notes.md', { platform }), true)
    assert.equal(looksDropped('C:\\Users\\me\\notes.md', { platform }), false)
    assert.equal(looksDropped('/help', { platform }), false)
  }
})

test('attachments: text and pictures read, the rest refused with a reason', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-attach-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const note = path.join(dir, 'my notes.md')
  await fs.writeFile(note, '# Plan\nship it\n```js\nx\n```\n')
  const png = path.join(dir, 'dot.png')
  await fs.writeFile(png, pngBytes(2, 2))
  const fake = path.join(dir, 'fake.png')
  await fs.writeFile(fake, 'not a picture')
  const bin = path.join(dir, 'data.txt')
  await fs.writeFile(bin, Buffer.from([0, 1, 2, 3]))
  const big = path.join(dir, 'big.txt')
  await fs.writeFile(big, 'a'.repeat(MAX_TEXT_FILE + 1))
  const webp = path.join(dir, 'cat.webp')
  await fs.writeFile(webp, 'RIFF')
  const pdf = path.join(dir, 'paper.pdf')
  await fs.writeFile(pdf, '%PDF')

  assert.equal(await allFiles([note, png]), true)
  assert.equal(await allFiles([note, dir]), false)
  assert.equal(await allFiles([path.join(dir, 'missing.txt')]), false)

  const text = await readAttachment(note)
  assert.equal(text.kind, 'text')
  assert.equal(text.name, 'my notes.md')
  const picture = await readAttachment(png)
  assert.equal(picture.kind, 'picture')
  assert.equal(picture.mime, 'image/png')

  await assert.rejects(readAttachment(fake), /not a PNG picture/)
  // A PNG by its first bytes only, and one that says it is far larger than
  // a model is given: said as it is attached.
  const cut = path.join(dir, 'cut.png')
  await fs.writeFile(cut, pngBytes(2, 2).subarray(0, 16))
  await assert.rejects(readAttachment(cut), /cut\.png is not a PNG picture that can be read/)
  const huge = path.join(dir, 'huge.png')
  await fs.writeFile(huge, pngBytes(12000, 12000, { whole: false }))
  await assert.rejects(readAttachment(huge), /huge\.png is too big: pictures up to 64 megapixels are read \(it is 144\)/)
  await assert.rejects(readAttachment(bin), /not a text file/)
  await assert.rejects(readAttachment(big), /too big/)
  await assert.rejects(readAttachment(webp), /WEBP pictures are not read: models here read PNG, JPEG and GIF/)
  await assert.rejects(readAttachment(pdf), /PDF files are not read yet/)
  await assert.rejects(readAttachment(dir), /is a folder/)
  assert.deepEqual(kindOf('model.gguf'), { refuse: 'Model files are not read as attachments: /import adds a GGUF model.' })

  // A pipe would wait forever: it is refused at once.
  if (process.platform !== 'win32') {
    const fifo = path.join(dir, 'pipe.txt')
    execFileSync('mkfifo', [fifo])
    await assert.rejects(readAttachment(fifo), /not a regular file/)
  }

  // Text files go inline before the prompt, in a fence longer than any in
  // them; pictures as image parts.
  const plain = userMessage('What next?', [text])
  assert.equal(typeof plain.content, 'string')
  assert.match(plain.content, /^File my notes\.md:\n````md\n# Plan\nship it\n```js\nx\n```\n````\n\nWhat next\?$/)
  const both = userMessage('Describe it', [text, picture])
  assert.equal(both.content[0].type, 'text')
  assert.match(both.content[1].image_url.url, /^data:image\/png;base64,iVBORw0KGgo/)
})

test('settings: only known keys of the right kind, saved privately', async (t) => {
  assert.deepEqual(cleanSettings(null), { ...DEFAULTS })
  const odd = cleanSettings({ model: 42, mode: 'fastest', ctx: 100, memory: -1, web: 'yes', meshMemory: 'on', extra: true, servePublic: true })
  assert.equal(odd.model, 'auto')
  // Mesh memory is off unless it was turned on, and is not the RAM to lend.
  assert.equal(DEFAULTS.meshMemory, false)
  assert.equal(odd.meshMemory, false)
  assert.equal(cleanSettings({ meshMemory: true }).meshMemory, true)
  assert.equal(cleanSettings({ meshMemory: true }).memory, 0)
  assert.equal(odd.mode, 'auto')
  assert.equal(odd.ctx, 8192)
  assert.equal(odd.memory, 0)
  // Web search is on unless it was turned off, as in PeerSky's apps.
  assert.equal(DEFAULTS.web, true)
  assert.equal(odd.web, true)
  assert.equal(cleanSettings({ web: false }).web, false)
  assert.equal(odd.extra, undefined)
  // Serving the public means being on it.
  assert.equal(odd.public, true)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const s = new Settings(dir)
  assert.deepEqual(await s.load(), { ...DEFAULTS })
  await s.save({ web: true, model: 'qwen3.5-0.8b:q4_0' })
  await s.save({ think: false })
  const again = await new Settings(dir).load()
  assert.equal(again.web, true)
  assert.equal(again.think, false)
  assert.equal(again.model, 'qwen3.5-0.8b:q4_0')
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dir, 'cli.json'))).mode & 0o077, 0)
  // Only what was set is written, so a default that changes reaches it.
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'cli.json'), 'utf8')), { web: true, model: 'qwen3.5-0.8b:q4_0', think: false })
})

test('settings: on Windows, a save another program holds the file for still lands', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const real = fs.rename
  let tries = 0
  t.mock.method(fs, 'rename', async (from, to) => {
    if (++tries <= 2) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    return real(from, to)
  })
  const s = new Settings(dir)
  await s.load()
  await s.save({ web: false })
  assert.equal(tries, 3)
  assert.equal((await new Settings(dir).load()).web, false)
  assert.deepEqual(await fs.readdir(dir), ['cli.json'])
})

test('settings: thinking is off unless it was turned on, also in a file from before', async (t) => {
  assert.equal(DEFAULTS.think, false)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-settings-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'cli.json')
  const load = async (data) => {
    await fs.writeFile(file, JSON.stringify(data))
    return new Settings(dir).load()
  }
  assert.equal((await load({})).think, false)
  // Turned on, it stays on.
  assert.equal((await load({ think: true, web: true })).think, true)
  // A file from before held every option, thinking on as the default of
  // then: what was the default goes, what was set stays.
  const before = { model: 'qwen3.5-0.8b:q4_0', think: true, web: false, mode: 'pipeline', ctx: 8192, lend: true, stage: true, memory: 0, public: false, usePublic: false, servePublic: false, tipShown: true, theme: 'violet' }
  const read = await load(before)
  assert.equal(read.think, false)
  assert.deepEqual([read.model, read.mode, read.tipShown, read.theme], ['qwen3.5-0.8b:q4_0', 'pipeline', true, 'violet'])
  const s = new Settings(dir)
  await s.load()
  await s.save({ web: true })
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { model: 'qwen3.5-0.8b:q4_0', web: true, mode: 'pipeline', tipShown: true, theme: 'violet' })
  // One turned off in such a file stays off.
  assert.equal((await load({ ...before, think: false })).think, false)
  // Values of the wrong kind are not kept as set.
  await load({ think: 'yes', ctx: 100, mode: 'fastest', model: ' qwen ' })
  await s.load()
  await s.save({ tipShown: true })
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { model: 'qwen', tipShown: true })
})

// The chat on a home server never searched "who is <name>": web search was
// off unless turned on. It is on now for whoever never chose, and an off
// that was typed stays off.
test('settings: web search is on for whoever never chose, and a /web off that was saved stays off', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-web-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'cli.json')
  // A fresh data folder, and one with other choices only.
  assert.equal((await new Settings(dir).load()).web, true)
  await fs.writeFile(file, JSON.stringify({ model: 'qwen', theme: 'violet', tipShown: true }))
  assert.equal((await new Settings(dir).load()).web, true)
  // /web off, saved: kept off, and still off on the next start.
  const s = new Settings(dir)
  await s.load()
  await s.save({ web: false })
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).web, false)
  assert.equal((await new Settings(dir).load()).web, false)
  // /web on again: kept.
  await s.save({ web: true })
  assert.equal((await new Settings(dir).load()).web, true)
  // A cli.json from the first versions held every option, its off the
  // default of then: it cannot say off was typed, so it goes on.
  await fs.writeFile(file, JSON.stringify({ model: 'auto', think: true, web: false, mode: 'auto', ctx: 8192, lend: true, stage: true, memory: 0, public: false, usePublic: false, servePublic: false, tipShown: true }))
  assert.equal((await new Settings(dir).load()).web, true)
  // One with an option changed from the default of then is still one of
  // those, and the same goes.
  await fs.writeFile(file, JSON.stringify({ model: 'auto', think: false, web: false, mode: 'pipeline', ctx: 8192, lend: true, stage: true, memory: 0, public: false, usePublic: false, servePublic: false, tipShown: true }))
  const old = await new Settings(dir).load()
  assert.deepEqual([old.web, old.mode, old.think], [true, 'pipeline', false])
})

test('settings: guessing ahead is on unless /guesses off saved it off, and an old cli.json keeps it on', async (t) => {
  assert.equal(DEFAULTS.guesses, true)
  assert.equal(cleanSettings({ guesses: false }).guesses, false)
  assert.equal(cleanSettings({ guesses: 'off' }).guesses, true)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-guesses-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  // A cli.json from before it, with every key it had then.
  await fs.writeFile(path.join(dir, 'cli.json'), JSON.stringify({ model: 'auto', think: true, web: false, mode: 'auto', ctx: 8192, lend: true, stage: true, memory: 0, public: false, usePublic: false, servePublic: false, tipShown: true }))
  const s = new Settings(dir)
  assert.equal((await s.load()).guesses, true)
  await s.save({ guesses: false })
  assert.equal((await new Settings(dir).load()).guesses, false)
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'cli.json'), 'utf8')).guesses, false)
})

// `echo "question" | peer-llm chat` said "chat needs a prompt": what is
// piped in is the question when none is on the command line.
test('piped text is a question: read to its end, bounded, and cleaned as a paste is', async () => {
  assert.equal(await pipedText(Readable.from([Buffer.from('Why is the sky blue?\n')])), 'Why is the sky blue?')
  // In pieces, with a character of several bytes split between two of them.
  const text = Buffer.from('Résumé: naïve café\nsecond line\n')
  assert.equal(await pipedText(Readable.from([text.subarray(0, 2), text.subarray(2, 9), text.subarray(9)])), 'Résumé: naïve café\nsecond line')
  // Escape sequences and control characters do not ride along; tabs and line feeds stay.
  assert.equal(await pipedText(Readable.from([Buffer.from('\x1b]0;title\x07a\tb\x1b[31m red\x1b[0m\r\nc\x00\x08d')])), 'a\tb red\ncd')
  // Nothing piped, or only blanks: no question.
  assert.equal(await pipedText(Readable.from([])), '')
  assert.equal(await pipedText(Readable.from([Buffer.from(' \n\t\n')])), '')
  // At most a megabyte is taken, and reading stops there.
  let read = 0
  async function * endless () { for (;;) { read++; yield Buffer.alloc(64 * 1024, 0x61) } }
  const big = await pipedText(endless())
  assert.equal(big.length, MAX_PIPED)
  assert.ok(read <= MAX_PIPED / (64 * 1024) + 1)
  assert.equal((await pipedText(Readable.from([Buffer.from('abcdef')]), 4)), 'abcd')
  // A character cut in two at the limit is dropped, not shown as a mark.
  assert.equal(await pipedText(Readable.from([Buffer.from('aé')]), 2), 'a')
  // A stream that fails gives no question.
  assert.equal(await pipedText(Readable.from((async function * () { throw new Error('gone') })())), '')
})

test('chat takes the piped question only when none is given, and still asks for one when nothing came', async () => {
  const cli = fileURLToPath(new URL('../bin/peer-llm.js', import.meta.url))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-piped-'))
  const run = (args, input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args, '--dir', dir, '--no-api', '--no-lan'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d })
    child.on('close', (code) => resolve({ code, stderr }))
    child.stdin.end(input)
  })
  try {
    // Blanks piped in: no question, as with none at all.
    const none = await run(['chat'], ' \n')
    assert.equal(none.code, 1)
    assert.match(none.stderr, /chat needs a prompt/)
    assert.match(none.stderr, /echo "Why is the sky blue\?" \| peer-llm chat/)
    // A piped question gets past that check: the next thing wrong is the option.
    const piped = await run(['chat', '--mode', 'fastest'], 'Why is the sky blue?\n')
    assert.equal(piped.code, 1)
    assert.doesNotMatch(piped.stderr, /chat needs a prompt/)
    assert.match(piped.stderr, /--mode is auto, delegate or pipeline/)
    // Nothing was fetched or started for either.
    assert.deepEqual(await fs.readdir(dir), [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
