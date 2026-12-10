// The chat's own help: questions about peer-llm are answered from
// lib/cli/help.md, the chat's commands and the docs that ship with the
// package, and the help names only commands and options there are.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { COMMANDS } from '../lib/cli/commands.js'
import { helpFor, searchHelp, loadHelpIndex, buildIndex, commandsSection, HELP_SOURCES, DOCS_INTRO } from '../lib/cli/help.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (file) => fs.readFileSync(ROOT + file, 'utf8')

test('questions about peer-llm get its help: commands, meshes, lending, memory, models, privacy', async () => {
  for (const [q, section] of [
    ['what commands are there?', /Commands/],
    ['what commands can i use', /Commands/],
    ['how do i create a mesh', /Meshes: create a mesh and add a device/],
    ['how do i add my phone to the mesh', /Meshes: create a mesh and add a device/],
    ['how much memory do i lend', /Lending/],
    ["why can't this device run this model?", /Models: why this device cannot run a model/],
    ['how do i download a model from hugging face', /Models: find and download a model/],
    ['is my data private?', /Privacy|data folder/i],
    ['what does /recall do', /recall/],
    ['what is --lan-port for', /lan-port/],
    ['how do i turn on web search', /Web search: search the web/],
    ['what is peer-llm', /About peer-llm/]
  ]) {
    const help = await helpFor(q)
    assert.ok(help.startsWith(DOCS_INTRO), q)
    assert.match(help, section, q)
  }
})

test('everything else gets none: the web, writing, other apps, everyday questions', async () => {
  for (const q of [
    'who is dana whitlock', 'how does photosynthesis work', 'write a haiku about snow', 'how do i install python',
    'what is the weather in paris', 'how do i make a group in peerchat', 'what is the capital of france', 'translate good morning to french',
    'what is 17 times 23', 'hi', 'can you help me plan a trip', 'which laptop should i buy', 'how far is the moon'
  ]) assert.equal(await helpFor(q), '', q)
})

test('a follow-up to a question about peer-llm gets its help too', async () => {
  const index = await loadHelpIndex()
  assert.equal(searchHelp(index, 'and how do i leave it?').length, 0)
  assert.ok(searchHelp(index, 'and how do i leave it?', { context: 'how do i join a mesh?' }).some((p) => /leave/i.test(p.text)))
})

test('the help fits the room it is given, and none goes where there is no room', async () => {
  const index = await loadHelpIndex()
  const picks = searchHelp(index, 'how do i create a mesh', { maxBytes: 1200 })
  assert.ok(picks.length >= 1)
  assert.ok(Buffer.byteLength(picks.map((p) => p.text).join('\n\n')) <= 1200)
  assert.deepEqual(searchHelp(index, 'how do i create a mesh', { maxBytes: 500 }), [])
  assert.deepEqual(searchHelp(buildIndex([]), 'how do i create a mesh'), [])
})

test('the chat\'s commands, as commands.js has them, are a section of the help', async () => {
  const text = commandsSection()
  for (const c of COMMANDS.filter((c) => !c.hidden)) assert.ok(text.includes(`/${c.name}`), c.name)
  assert.ok(!text.includes('/quit'))
})

// What the help says must be what the chat has: every command it names is
// one, and every command there is is in it and in docs/cli.md.
test('help.md and docs/cli.md name only the commands and options there are, and every command', () => {
  const help = read('lib/cli/help.md')
  const docs = read('docs/cli.md')
  const names = new Set(COMMANDS.map((c) => c.name))
  for (const m of help.matchAll(/`\/([a-z][a-z-]*)/g)) assert.ok(names.has(m[1]), `help.md names /${m[1]}`)
  for (const c of COMMANDS.filter((c) => !c.hidden && c.name !== 'quit')) {
    assert.ok(help.includes(`/${c.name}`) || c.name === 'help', `help.md lacks /${c.name}`)
    assert.ok(docs.includes(`/${c.name}`), `docs/cli.md lacks /${c.name}`)
  }
  const bin = read('bin/peer-llm.js')
  // Its options, as parseArgs is given them: name: { or 'name': {.
  const options = new Set([...bin.matchAll(/^\s+'?([a-z][a-z-]*)'?: \{ type: '(?:string|boolean)'/gm)].map((m) => m[1]))
  assert.ok(options.has('lan-port') && options.has('dir'))
  for (const m of help.matchAll(/`--([a-z][a-z-]*)/g)) assert.ok(options.has(m[1]), `help.md names --${m[1]}, which bin/peer-llm.js does not read`)
  for (const m of help.matchAll(/`peer-llm ([a-z]+)/g)) assert.match(bin, new RegExp(`case '${m[1]}'`), `help.md names peer-llm ${m[1]}`)
})

// npm, as `npm test` ran it (it says where its script is), else the one on
// the PATH. On Windows that one is a batch file, which only a shell runs.
function npm (args, options) {
  const cli = process.env.npm_execpath
  if (cli && /\.[cm]?js$/.test(cli)) return execFileSync(process.execPath, [cli, ...args], options)
  return execFileSync('npm', args, { ...options, shell: process.platform === 'win32' })
}

// The help is read from the installed package: it must be in it.
test('every doc the help reads ships in the npm package', () => {
  const out = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const files = new Set(JSON.parse(out)[0].files.map((f) => f.path))
  for (const source of HELP_SOURCES) assert.ok(files.has(source.file), `${source.file} is not in the package`)
})

// A picture is named by its path in the repository. GitHub shows it on every
// branch, private or public, and npmjs.com reads the same path from the
// repository package.json names. A full raw.githubusercontent.com address
// shows nothing while the repository is private, nor on a branch before the
// pictures reach the default one.
test('the README\'s and the docs\' pictures are files of the repository, named by their path', () => {
  assert.equal(JSON.parse(read('package.json')).repository.url, 'git+https://github.com/p2plabsxyz/peer-llm.git')
  const files = ['README.md', ...fs.readdirSync(ROOT + 'docs').filter((f) => f.endsWith('.md')).map((f) => 'docs/' + f)]
  let count = 0
  for (const file of files) {
    const text = read(file)
    const sources = [...text.matchAll(/<img\s[^>]*\bsrc="([^"]*)"/g), ...text.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)].map((m) => m[1])
    for (const src of sources) {
      count++
      assert.doesNotMatch(src, /^([a-z][a-z0-9+.-]*:|\/)/i, `${file}: ${src} is not a path in the repository`)
      const target = path.posix.join(path.posix.dirname(file), src)
      assert.ok(fs.existsSync(ROOT + target), `${file}: ${target} is not in the repository`)
    }
  }
  assert.ok(count >= 5, `${count} pictures`)
})
