// The command line, run the way a person runs it: every command in its own
// process with its own data folder. Mesh commands use a local DHT testnet,
// model commands a stand-in Hub, and serve the fake llama.cpp programs, or a
// real build when PEER_LLM_LLAMA_DIR is set. The chat test needs a real build
// and model (PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MODEL).

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import dgram from 'node:dgram'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startFakeHF, buildModel } from './helpers/fake-hf.js'
import { fakeLlama } from './helpers/engine-fixture.js'
import { FakeEngine, fakeModel } from './helpers/fake-engine.js'
import { LLAMA_BUILD } from '../lib/node/llama/binaries.js'
import { Mesh } from '../lib/mesh.js'
import { MemoryStorage } from '../lib/storage.js'

const require = createRequire(import.meta.url)
const createTestnet = require('hyperdht/testnet')

const CLI = fileURLToPath(new URL('../bin/peer-llm.js', import.meta.url))
const LLAMA = process.env.PEER_LLM_LLAMA_DIR
const MODEL = process.env.PEER_LLM_TEST_MODEL
const TESTNET_PORT = 29300
const CODE = /\baimesh1[ybndrfg8ejkmcpqxot1uwisza345h769]{50,}\b/
// The fake llama.cpp programs are shell scripts, which Windows does not run.
const fakeSkip = process.platform === 'win32' ? 'the fake llama.cpp programs are shell scripts' : false

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let testnet = null
test.before(async () => {
  testnet = await createTestnet(3, { host: '127.0.0.1', port: TESTNET_PORT })
})
test.after(() => testnet?.destroy())

function bootstrap () {
  return ['--bootstrap', testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',')]
}

async function tmpdir (t, prefix = 'peer-llm-cli-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

// No caller variables that would change what the CLI does, colors included.
function cleanEnv (extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(HF_|LLAMA_|PEER_LLM_)|^(NO_COLOR|FORCE_COLOR)$/.test(key)) delete env[key]
  return { ...env, ...extra }
}

// One command to the end: { code, signal, stdout, stderr }. With `mark`, also
// `after`: the milliseconds from the first match of it on stdout or stderr
// to the end. node: options for Node itself.
function run (args, { env = {}, timeout = 60_000, mark = null, node = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...node, CLI, ...args], { env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let marked = null
    const look = () => { if (mark && marked === null && (mark.test(stdout) || mark.test(stderr))) marked = Date.now() }
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; look() })
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; look() })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`peer-llm ${args.join(' ')} took too long\n${stdout}\n${stderr}`))
    }, timeout)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr, ...(mark ? { after: marked === null ? null : Date.now() - marked } : {}) })
    })
  })
}

// A command that keeps running, such as serve. Stopped when the test ends.
function start (t, args, { env = {} } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d })
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d })
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))
  const running = () => child.exitCode === null && child.signalCode === null
  t.after(async () => {
    if (!running()) return
    child.kill('SIGINT')
    const done = await Promise.race([exited, sleep(10_000).then(() => null)])
    if (!done) {
      child.kill('SIGKILL')
      await exited
    }
  })
  return {
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
    // The first match of `re` in what it printed.
    async waitFor (re, timeout = 30_000) {
      const deadline = Date.now() + timeout
      for (;;) {
        const m = re.exec(stdout)
        if (m) return m
        if (!running()) throw new Error(`peer-llm ${args[0]} exited before printing ${re}\n${stdout}\n${stderr}`)
        if (Date.now() > deadline) throw new Error(`peer-llm ${args[0]} did not print ${re}\n${stdout}\n${stderr}`)
        await sleep(25)
      }
    },
    async stop (signal = 'SIGINT') {
      child.kill(signal)
      return exited
    }
  }
}

// Processes still running whose command line names `dir`.
function leftovers (dir) {
  return new Promise((resolve) => {
    execFile('pgrep', ['-f', dir], (err, stdout) => resolve(err ? [] : stdout.split('\n').filter(Boolean)))
  })
}

async function llamaDir (t) {
  if (LLAMA) return LLAMA
  return fakeLlama(path.join(await tmpdir(t, 'peer-llm-cli-llama-'), 'bin'))
}

test('help, version and mistakes', async (t) => {
  const dir = await tmpdir(t)
  for (const args of [['help'], ['--help'], ['-h']]) {
    const { code, stdout } = await run(args)
    assert.equal(code, 0)
    assert.match(stdout, /^Usage: peer-llm/)
    assert.match(stdout, /^ {2}\(none\) +In a terminal: chat with your mesh/m)
    for (const command of ['serve', 'create', 'join', 'meshes', 'invite', 'rename', 'leave', 'rejoin', 'forget', 'models pull', 'models import', 'chat']) {
      assert.ok(stdout.includes(`  ${command}`), `help lists ${command}`)
    }
    assert.match(stdout, /^ {2}--model <name> .* or auto for the$/m)
    assert.match(stdout, /^ {2}--no-guesses +Do not guess words ahead \(speculative decoding\), even$/m)
  }

  const version = await run(['--version'])
  assert.equal(version.code, 0)
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(version.stdout.trim(), pkg.version)

  const unknown = await run(['frobnicate', '--dir', dir])
  assert.equal(unknown.code, 1)
  assert.match(unknown.stderr, /Unknown command: frobnicate\nRun `peer-llm --help` to see the commands\./)
  // One line on what to do, not the whole help.
  assert.doesNotMatch(unknown.stderr, /Usage:/)

  const option = await run(['meshes', '--dir', dir, '--frobnicate'])
  assert.equal(option.code, 1)
  assert.match(option.stderr, /Unknown option '--frobnicate'\nRun `peer-llm --help` to see the options\./)
  assert.doesNotMatch(option.stderr, /positional/)
  const sub = await run(['models', 'frobnicate', '--dir', dir])
  assert.equal(sub.code, 1)
  assert.match(sub.stderr, /Unknown models command: frobnicate\nThey are search, files, pull, import, list and rm\./)
  assert.doesNotMatch(sub.stderr, /Usage:/)

  const port = await run(['serve', '--dir', dir, '--port', 'eleven'])
  assert.equal(port.code, 1)
  assert.match(port.stderr, /--port needs a whole number/)

  const mode = await run(['chat', 'hi', '--dir', dir, '--mode', 'fastest'])
  assert.equal(mode.code, 1)
  assert.match(mode.stderr, /--mode is auto, delegate or pipeline/)

  const nameless = await run(['chat', 'hi', '--dir', dir, '--model', ' '])
  assert.equal(nameless.code, 1)
  assert.match(nameless.stderr, /--model needs a model alias, name or id, or auto/)

  const prompt = await run(['chat', '--dir', dir])
  assert.equal(prompt.code, 1)
  assert.match(prompt.stderr, /chat needs a prompt/)

  // Nothing was fetched or started for any of these.
  assert.deepEqual(await fs.readdir(dir), [])
})

test('create, meshes, invite, join and leave', async (t) => {
  const home = await tmpdir(t)
  const laptop = await tmpdir(t)
  const at = (dir) => ['--dir', dir, '--port', '0', ...bootstrap()]

  const created = await run(['create', 'Home', ...at(home)])
  assert.equal(created.code, 0, created.stderr)
  const code = CODE.exec(created.stdout)?.[0]
  assert.ok(code, 'create prints a code')
  const id = /mesh ([0-9a-f]{12}) created/.exec(created.stdout)?.[1]
  assert.ok(id)

  // The keys and the mesh secret are readable by this user only (where
  // files have POSIX modes).
  const state = path.join(home, 'state')
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(state)).mode & 0o777, 0o700)
    for (const file of await fs.readdir(state)) {
      assert.equal((await fs.stat(path.join(state, file))).mode & 0o077, 0, `${file} is private`)
    }
  }

  const listed = await run(['meshes', ...at(home)])
  assert.equal(listed.code, 0)
  assert.match(listed.stdout, new RegExp(`^${id}  Home  joined \\d{4}-\\d{2}-\\d{2}$`, 'm'))

  // By id, by name, and with no id when there is one mesh.
  for (const ref of [[id], [id.slice(0, 4)], ['Home'], []]) {
    const invite = await run(['invite', ...ref, ...at(home)])
    assert.equal(invite.code, 0, invite.stderr)
    assert.equal(invite.stdout.trim(), code)
  }
  const nobody = await run(['invite', 'Office', ...at(home)])
  assert.equal(nobody.code, 1)
  assert.match(nobody.stderr, /No mesh with the id or name Office/)

  const bad = await run(['join', 'aimesh1notacode', ...at(laptop)])
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /code/i)
  const none = await run(['join', ...at(laptop)])
  assert.equal(none.code, 1)
  assert.match(none.stderr, /join needs a code/)

  // Spaces and capitals in a pasted code do not matter.
  const pasted = code.slice(0, 20).toUpperCase() + ' ' + code.slice(20)
  const joined = await run(['join', pasted, 'Office', ...at(laptop)])
  assert.equal(joined.code, 0, joined.stderr)
  assert.match(joined.stdout, new RegExp(`joined mesh ${id}`))
  const there = await run(['meshes', ...at(laptop)])
  assert.match(there.stdout, new RegExp(`^${id}  Office  joined`, 'm'))
  const again = await run(['invite', id, ...at(laptop)])
  assert.equal(again.stdout.trim(), code)

  // Leaving needs the mesh named.
  const which = await run(['leave', ...at(laptop)])
  assert.equal(which.code, 1)
  assert.match(which.stderr, /Which mesh\?/)
  const left = await run(['leave', id, ...at(laptop)])
  assert.equal(left.code, 0, left.stderr)
  assert.match(left.stdout, new RegExp(`left mesh ${id} \\(Office\\)`))
  assert.match(left.stderr, new RegExp(`peer-llm rejoin ${id}\` joins it again without a code`))
  for (const command of ['invite', 'leave']) {
    const notIn = await run([command, ...at(laptop)])
    assert.equal(notIn.code, 1)
    assert.match(notIn.stderr, /Not in a mesh yet/)
  }

  // It keeps the code of the mesh it left: listed as left, it joins again
  // without the code, under its name here.
  const gone = await run(['meshes', ...at(laptop)])
  assert.equal(gone.code, 0)
  assert.match(gone.stdout, new RegExp(`^${id}  Office  left \\d{4}-\\d{2}-\\d{2}$`, 'm'))
  assert.doesNotMatch(gone.stdout, /joined/)
  assert.match(gone.stderr, /Not in a mesh now/)
  assert.match(gone.stderr, /peer-llm rejoin <id>/)
  const renamed = await run(['rename', 'Office', 'Home', 'Lab', ...at(laptop)])
  assert.equal(renamed.code, 0, renamed.stderr)
  assert.match(renamed.stdout, new RegExp(`mesh ${id} is Home Lab on this device`))
  const unnamed = await run(['rename', id, ...at(laptop)])
  assert.equal(unnamed.code, 1)
  assert.match(unnamed.stderr, /rename needs the new name/)
  const back = await run(['rejoin', ...at(laptop)])
  assert.equal(back.code, 0, back.stderr)
  assert.match(back.stdout, new RegExp(`joined mesh Home Lab \\(${id}\\) again`))
  const rejoined = await run(['meshes', ...at(laptop)])
  assert.match(rejoined.stdout, new RegExp(`^${id}  Home Lab  joined`, 'm'))
  assert.equal((await run(['invite', ...at(laptop)])).stdout.trim(), code)
  const twice = await run(['rejoin', id, ...at(laptop)])
  assert.equal(twice.code, 1)
  assert.match(twice.stderr, /This device is in Home Lab .* already/)
  const inIt = await run(['forget', id, ...at(laptop)])
  assert.equal(inIt.code, 1)
  assert.match(inIt.stderr, /leave it first/)

  // Forgotten, its secret is gone from the state folder.
  // A name of several words needs no quotes.
  assert.equal((await run(['leave', 'Home', 'Lab', ...at(laptop)])).code, 0)
  const forgot = await run(['forget', id.slice(0, 6), ...at(laptop)])
  assert.equal(forgot.code, 0, forgot.stderr)
  assert.match(forgot.stdout, new RegExp(`forgot mesh Home Lab \\(${id}\\)\\. Joining it again takes its code`))
  const secret = /secret/i
  for (const file of await fs.readdir(path.join(laptop, 'state'))) {
    const text = await fs.readFile(path.join(laptop, 'state', file), 'utf8')
    if (file !== 'identity.json') assert.doesNotMatch(text, secret, `${file} holds no mesh secret`)
  }
  const empty = await run(['meshes', ...at(laptop)])
  assert.equal(empty.code, 0)
  assert.equal(empty.stdout, '')
  assert.match(empty.stderr, /Not in a mesh yet/)
  for (const command of ['rejoin', 'forget']) {
    const nothing = await run([command, 'Office', ...at(laptop)])
    assert.equal(nothing.code, 1)
    assert.match(nothing.stderr, command === 'rejoin' ? /No mesh to join again/ : /No left mesh to forget/)
  }

  // The other device is still in it.
  const still = await run(['meshes', ...at(home)])
  assert.match(still.stdout, new RegExp(`^${id}  Home`, 'm'))
})

test('colors with FORCE_COLOR, none into a pipe, with FORCE_COLOR=0 or with NO_COLOR', async (t) => {
  const dir = await tmpdir(t)
  const empty = await tmpdir(t)
  const ESC = '\x1b['

  // Piped, as here, the words come out plain.
  const plain = await run(['meshes', '--dir', empty])
  assert.equal(plain.stderr, 'Not in a mesh yet: run `peer-llm create` or `peer-llm join <code>`\n')

  const created = await run(['create', 'Home', '--dir', dir], { env: { FORCE_COLOR: '1' } })
  assert.equal(created.code, 0, created.stderr)
  assert.match(created.stdout, /^\x1b\[32mmesh [0-9a-f]{12} created\.\x1b\[39m Add a device/) // eslint-disable-line no-control-regex

  // A note in yellow, with the commands in it standing out.
  const none = await run(['meshes', '--dir', empty], { env: { FORCE_COLOR: '1' } })
  assert.equal(none.stderr, '\x1b[33mNot in a mesh yet: run \x1b[36m`peer-llm create`\x1b[39m\x1b[33m or \x1b[36m`peer-llm join <code>`\x1b[39m\x1b[33m\x1b[39m\n')

  // An error in red.
  const wrong = await run(['frobnicate', '--dir', empty], { env: { FORCE_COLOR: '1' } })
  assert.equal(wrong.code, 1)
  assert.ok(wrong.stderr.startsWith('\x1b[31mUnknown command: frobnicate\x1b[39m\n'), wrong.stderr)

  for (const env of [{ FORCE_COLOR: '0' }, { NO_COLOR: '1' }]) {
    const quiet = await run(['meshes', '--dir', dir], { env })
    assert.equal(quiet.code, 0)
    assert.ok(!quiet.stdout.includes(ESC), `no colors with ${JSON.stringify(env)}`)
    assert.match(quiet.stdout, /^[0-9a-f]{12} {2}Home {2}joined/)
  }
})

test('models: list, search, files, pull, import and rm', async (t) => {
  const tiny = buildModel({ name: 'Tiny', blocks: 4, ff: 512, fileType: 2, seed: 21 })
  const hub = await startFakeHF({
    repos: {
      'test-org/Tiny-GGUF': { files: [{ path: 'Tiny-Q4_0.gguf', data: tiny }], downloads: 1234 },
      'test-org/Seeing-GGUF': { files: [{ path: 'Seeing-Q4_0.gguf', data: tiny }, { path: 'mmproj-Seeing-F16.gguf', data: Buffer.alloc(3 * 1024 * 1024, 7) }] },
      'test-org/Tricky-GGUF': { files: [{ path: 'Model-\u009b2J\u009b31mRED.gguf', data: tiny }, { path: 'Other-\u202egnp.exe.gguf', data: tiny }, { path: 'Model-\u2066x-Q4_0.gguf', data: tiny }, { path: 'Fine-Q8_0.gguf', data: tiny }] }
    }
  })
  t.after(() => hub.close())
  const dir = await tmpdir(t)
  const env = { HF_ENDPOINT: hub.endpoint }
  const models = (...args) => run(['models', ...args, '--dir', dir, '--port', '0'], { env })

  // `models` alone lists them too.
  for (const args of [['list'], []]) {
    const first = await models(...args)
    assert.equal(first.code, 0, first.stderr)
    assert.equal(first.stdout, '')
    assert.match(first.stderr, /No models yet/)
  }

  const found = await models('search', 'tiny')
  assert.equal(found.code, 0, found.stderr)
  assert.match(found.stdout, /^test-org\/Tiny-GGUF {2}\(1234 downloads\)$/m)
  const blank = await models('search')
  assert.equal(blank.code, 1)
  assert.match(blank.stderr, /needs something to look for/)

  const files = await models('files', 'test-org/Tiny-GGUF')
  assert.equal(files.code, 0, files.stderr)
  // Under a GB in MB, not as 0.0 GB.
  assert.match(files.stdout, /^Q4_0\s+1 MB$/m)
  assert.doesNotMatch(files.stdout, /pictures/)
  // A repository with a file that reads pictures says so, as /files does.
  const seeing = await models('files', 'test-org/Seeing-GGUF')
  assert.equal(seeing.code, 0, seeing.stderr)
  assert.match(seeing.stdout, /^Q4_0\s+1 MB\nReads pictures: a 3 MB file comes along\.$/m)
  // File names a terminal would read as escapes, or that read backwards,
  // are not listed.
  const tricky = await models('files', 'test-org/Tricky-GGUF')
  assert.equal(tricky.code, 0, tricky.stderr)
  assert.match(tricky.stdout, /^Q8_0\s+1 MB$/m)
  assert.ok(!/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/.test(tricky.stdout + tricky.stderr), JSON.stringify(tricky.stdout))

  const missing = await models('pull', 'test-org/Tiny-GGUF')
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /needs a repository and a quantization/)

  const pulled = await models('pull', 'test-org/Tiny-GGUF', 'Q4_0')
  assert.equal(pulled.code, 0, pulled.stderr)
  const ready = /^ready: (\S+) \(([0-9a-f]{12})\)$/m.exec(pulled.stdout)
  assert.ok(ready, pulled.stdout)
  assert.ok(hub.requests({ server: 'cdn' }).length > 0, 'the file came from the stand-in Hub')

  const listed = await models('list')
  assert.match(listed.stdout, new RegExp(`^${ready[2]}  ${ready[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+1 MB  test-org/Tiny-GGUF$`, 'm'))

  const removed = await models('rm', ready[2])
  assert.equal(removed.code, 0, removed.stderr)
  assert.match(removed.stdout, /^removed /)
  assert.equal((await models('list')).stdout, '')

  // A file already on the device is used where it is, and stays there.
  const file = path.join(dir, 'Mine-Q4_0.gguf')
  await fs.writeFile(file, tiny)
  const imported = await models('import', file)
  assert.equal(imported.code, 0, imported.stderr)
  // Its progress, into a pipe, is plain lines: no carriage returns.
  assert.ok(!imported.stderr.includes('\r'), JSON.stringify(imported.stderr))
  assert.match(imported.stderr, /^checking the file: 100% of \S+ \S+$/m)
  assert.ok(!pulled.stderr.includes('\r'), JSON.stringify(pulled.stderr))
  const id = /\(([0-9a-f]{12})\)/.exec(imported.stdout)?.[1]
  assert.ok(id)
  assert.match((await models('list')).stdout, new RegExp(`^${id} .*local file$`, 'm'))
  const gone = await models('rm', id)
  assert.match(gone.stdout, /the file stays where it is/)
  await fs.access(file)

  const nothing = await models('rm', 'abcdef')
  assert.equal(nothing.code, 1)
  assert.match(nothing.stderr, /No model with the id or name abcdef/)
  const notGGUF = await models('import', path.join(dir, 'nothing.gguf'))
  assert.equal(notGGUF.code, 1)
})

test('serve answers the local API on its port and stops on SIGINT or SIGHUP', { timeout: 120_000, skip: fakeSkip }, async (t) => {
  const dir = await tmpdir(t)
  const llama = await llamaDir(t)
  const node = start(t, ['serve', '--dir', dir, '--port', '0', '--no-lan', '--llama', llama, '--name', 'Studio'])
  const [, url] = await node.waitFor(/local API: (http:\/\/127\.0\.0\.1:\d+)\/v1 /)
  // A line at once, before the slow part of a start, then the banner.
  assert.match(node.stdout(), /^starting peer-llm…\npeer-llm node [0-9a-f]{12} "Studio"\n/)
  assert.match(node.stdout(), /llama\.cpp b12063/)
  assert.match(node.stdout(), /not in a mesh yet/)

  const version = await fetch(url + '/api/version')
  assert.equal(version.status, 200)
  assert.match((await version.json()).version, /^\d+\.\d+\.\d+$/)
  const list = await fetch(url + '/v1/models')
  assert.equal(list.status, 200)
  assert.deepEqual(await list.json(), { object: 'list', data: [] })

  const { code } = await node.stop('SIGINT')
  assert.equal(code, 0)
  assert.match(node.stdout(), /stopping/)
  await assert.rejects(fetch(url + '/api/version'))
  assert.deepEqual(await leftovers(dir), [])

  // The name is the device's: a later run without --name keeps it, as a
  // recall or a chat run would, instead of showing the host name.
  assert.equal((await fs.stat(path.join(dir, 'state', 'name.json'))).mode & 0o077, 0)
  const again = start(t, ['serve', '--dir', dir, '--port', '0', '--no-lan', '--llama', llama])
  await again.waitFor(/local API: http:\/\/127\.0\.0\.1:\d+\/v1 /)
  assert.match(again.stdout(), /peer-llm node [0-9a-f]{12} "Studio"/)
  // Its terminal closing stops it as cleanly as Ctrl+C.
  assert.equal((await again.stop('SIGHUP')).code, 0)
  assert.match(again.stdout(), /stopping/)
  const renamed = start(t, ['serve', '--dir', dir, '--port', '0', '--no-lan', '--llama', llama, '--name', 'Studio\u0007 Mac'])
  await renamed.waitFor(/local API: http:\/\/127\.0\.0\.1:\d+\/v1 /)
  assert.match(renamed.stdout(), /peer-llm node [0-9a-f]{12} "Studio Mac"/)
  assert.equal((await renamed.stop('SIGINT')).code, 0)
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'state', 'name.json'), 'utf8')), 'Studio Mac')
})

test('with no command and no terminal it serves, as before', { timeout: 60_000, skip: fakeSkip }, async (t) => {
  const dir = await tmpdir(t)
  const llama = await llamaDir(t)
  const node = start(t, ['--dir', dir, '--port', '0', '--no-lan', '--llama', llama, '--name', 'Studio'])
  await node.waitFor(/local API: http:\/\/127\.0\.0\.1:\d+\/v1 /)
  assert.match(node.stdout(), /^peer-llm node [0-9a-f]{12} "Studio"$/m)
  assert.equal((await node.stop()).code, 0)
  // Nothing of the chat: no settings saved, no escape codes.
  await assert.rejects(fs.access(path.join(dir, 'cli.json')))
  assert.ok(!node.stdout().includes('\x1b'))
  assert.deepEqual(await leftovers(dir), [])
})

// The chat in a pseudo-terminal, as a person at a terminal runs it: Python's
// pty module types for it and reads the screen.
const PTY = String.raw`
import os, pty, sys, select, time, json
args = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(args[0], args)
out = b''
def read(seconds, until=None):
    global out
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                return
            if not data:
                return
            out += data
            if until and until in out:
                return
read(30, b'Ask anything')
os.write(fd, b'/settings\r')
read(5, b'Data folder')
os.write(fd, b'\x03')
read(1)
os.write(fd, b'\x03')
read(15)
_, status = os.waitpid(pid, 0)
sys.stdout.write(json.dumps({ 'status': os.waitstatus_to_exitcode(status), 'out': out.decode('utf8', 'replace') }))
`

test('in a terminal with no command: the chat, and the terminal back as it was', { timeout: 90_000, skip: process.platform === 'win32' && 'no pty on Windows' }, async (t) => {
  const dir = await tmpdir(t)
  const llama = await llamaDir(t)
  const args = [process.execPath, CLI, '--dir', dir, '--no-api', '--no-lan', '--llama', llama, '--name', 'Studio', ...bootstrap()]
  const got = await new Promise((resolve, reject) => {
    execFile('python3', ['-I', '-c', PTY, JSON.stringify(args)], { env: cleanEnv({ TERM: 'xterm-256color', COLUMNS: '100', LINES: '30' }), timeout: 80_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => err ? reject(err) : resolve(JSON.parse(stdout)))
  }).catch((err) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (!got) return t.skip('python3 is not here')
  assert.equal(got.status, 0, got.out)
  const plain = got.out.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // eslint-disable-line no-control-regex
  assert.match(plain, /peer-llm/)
  assert.match(plain, /Pool your devices into one AI computer\./)
  assert.match(plain, /Tip: type a question and press Enter/)
  assert.match(plain, /Data folder/)
  assert.match(plain, /Press Ctrl\+C again to quit/)
  // A scroll region and bracketed paste while it ran, both off at the end.
  assert.match(got.out, /\x1b\[5;\d+r/) // eslint-disable-line no-control-regex
  assert.match(got.out, /\x1b\[\?2004h/) // eslint-disable-line no-control-regex
  assert.match(got.out, /\x1b\[\?2004l\x1b\[r[\s\S]*stopping/) // eslint-disable-line no-control-regex
  // The first-run tip shows once: it is saved.
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'cli.json'), 'utf8')).tipShown, true)
  assert.deepEqual(await leftovers(dir), [])
})

test('serve refuses a port that is taken', { timeout: 60_000, skip: fakeSkip }, async (t) => {
  const dir = await tmpdir(t)
  const llama = await llamaDir(t)
  const first = start(t, ['serve', '--dir', dir, '--port', '0', '--no-lan', '--llama', llama])
  const [, port] = await first.waitFor(/local API: http:\/\/127\.0\.0\.1:(\d+)\/v1 /)
  const second = await run(['serve', '--dir', await tmpdir(t), '--port', port, '--no-lan', '--llama', llama])
  assert.equal(second.code, 1)
  assert.match(second.stderr, new RegExp(`Port ${port} is in use`))
})

test('serve says so plainly when the system keeps its port', { timeout: 60_000, skip: fakeSkip }, async (t) => {
  const dir = await tmpdir(t)
  const llama = await llamaDir(t)
  // As Windows refuses a port in a range it keeps for itself.
  const refused = { env: { PEER_LLM_TEST_REFUSED_PORT: '29893' }, node: ['--import', new URL('./helpers/port-refused.js', import.meta.url).href] }
  const got = await run(['serve', '--dir', dir, '--port', '29893', '--no-lan', '--llama', llama], refused)
  assert.equal(got.code, 1)
  assert.match(got.stderr, /Port 29893 cannot be used here: Windows keeps some ports for itself, and below 1024 needs root on Linux\. Pick another with `--port`/)
  assert.doesNotMatch(got.stderr, /EACCES/)
  assert.deepEqual(await leftovers(dir), [])
})

test('serve uses the llama.cpp build in its data folder', { timeout: 60_000, skip: fakeSkip }, async (t) => {
  const dir = await tmpdir(t)
  // Where serve keeps the pinned build once it has fetched it.
  await fakeLlama(path.join(dir, 'cache', 'llama', `b${LLAMA_BUILD}`))
  const node = start(t, ['serve', '--dir', dir, '--port', '0', '--no-lan'])
  await node.waitFor(/local API: http:\/\/127\.0\.0\.1:\d+\/v1 /)
  assert.match(node.stdout(), /llama\.cpp b12063/)
  assert.doesNotMatch(node.stderr(), /getting llama\.cpp/)
  assert.equal((await node.stop()).code, 0)
  assert.deepEqual(await leftovers(dir), [])
})

test('two devices in one mesh find each other', { timeout: 120_000, skip: fakeSkip }, async (t) => {
  const llama = await llamaDir(t)
  const studio = await tmpdir(t)
  const laptop = await tmpdir(t)
  const created = await run(['create', 'Home', '--dir', studio, ...bootstrap()])
  const code = CODE.exec(created.stdout)[0]
  assert.equal((await run(['join', code, '--dir', laptop, ...bootstrap()])).code, 0)

  const common = ['--port', '0', '--no-lan', '--llama', llama, ...bootstrap()]
  const a = start(t, ['serve', '--dir', studio, '--name', 'Studio', ...common])
  await a.waitFor(/in mesh Home/)
  assert.match(a.stdout(), /^ {2}lending \d+(\.\d)? GB, 0 model\(s\) here$/m)
  // The laptop uses the mesh without lending.
  const b = start(t, ['serve', '--dir', laptop, '--name', 'Laptop', '--no-lend', ...common])
  await b.waitFor(/^ {2}not lending, 0 model\(s\) here$/m)

  // Each lists the other, with what it lends, and the total. The round trip
  // shows once a ping has come back.
  await b.waitFor(/^peers:\n {2}Studio {2}internet {2}lends \d+(\.\d)? GB( {2}\d+ ms)? {2}no models\n {2}2 devices, \d+(\.\d)? GB together$/m)
  await a.waitFor(/^peers:\n {2}Laptop {2}internet {2}not lending( {2}\d+ ms)? {2}no models\n {2}1 device, \d+(\.\d)? GB$/m)
  // Without a terminal, no colors.
  assert.ok(!(a.stdout() + b.stdout()).includes('\x1b['))

  assert.equal((await b.stop()).code, 0)
  await a.waitFor(/^peers: none$/m, 40_000)
  assert.equal((await a.stop()).code, 0)
  assert.deepEqual(await leftovers(studio), [])
  assert.deepEqual(await leftovers(laptop), [])
})

test('recall asks only with mesh memory on, prints what the devices in the pool remember, and keeps nothing', { timeout: 120_000 }, async (t) => {
  const { Mesh } = await import('../lib/mesh.js')
  const { MemoryStorage } = await import('../lib/storage.js')
  const asked = []
  // By this device's own clock, as the command prints it.
  const at = new Date(2026, 10, 22, 5, 57).getTime()
  const studio = new Mesh({
    name: 'Studio',
    storage: new MemoryStorage(),
    bootstrap: testnet.bootstrap,
    meshMemory: {
      share: true,
      search: (ask, { peer }) => {
        asked.push({ ...ask, from: peer.name })
        return [{ text: 'Wrote the release checklist\x1b[2J for 1.2', role: 'assistant', app: 'p2pmd', at }]
      }
    }
  })
  t.after(() => studio.close())
  await studio.ready()
  const home = await studio.create('Home')
  const dir = await tmpdir(t)
  // Off by default: it asks no one, and says how to turn it on.
  const off = await run(['recall', 'p2pmd', '--dir', dir, '--no-lan', ...bootstrap()])
  assert.equal(off.code, 1)
  assert.match(off.stderr, /Mesh memory is off here, so this device asks no one what they remember\. Turn it on in the chat \(`peer-llm`\) with `\/mesh-memory on`\./)
  // On, as /mesh-memory on saves it.
  await fs.writeFile(path.join(dir, 'cli.json'), JSON.stringify({ meshMemory: true }))
  const none = await run(['recall', 'p2pmd', '--dir', dir, '--no-lan', ...bootstrap()])
  assert.equal(none.code, 1)
  assert.match(none.stderr, /Not in a mesh yet/)
  assert.equal((await run(['join', home.code, '--dir', dir, ...bootstrap()])).code, 0)
  // Joined, but off: still no one is asked.
  await fs.writeFile(path.join(dir, 'cli.json'), JSON.stringify({ meshMemory: false }))
  assert.equal((await run(['recall', 'p2pmd', '--dir', dir, '--no-lan', ...bootstrap()])).code, 1)
  assert.deepEqual(asked, [])
  await fs.writeFile(path.join(dir, 'cli.json'), JSON.stringify({ meshMemory: true }))
  const before = await fs.readdir(path.join(dir, 'state'))
  const got = await run(['recall', 'what', 'did', 'I', 'do', 'in', 'p2pmd', '--dir', dir, '--name', 'Laptop', '--no-lan', ...bootstrap()])
  assert.equal(got.code, 0, got.stderr)
  // The escape character never reaches the terminal: the SDK takes it out.
  assert.equal(got.stdout, 'Studio · p2pmd · 2026-11-22 05:57\n  AI wrote: Wrote the release checklist[2J for 1.2\n')
  assert.ok(!got.stdout.includes('\x1b'))
  assert.deepEqual(asked, [{ query: 'what did I do in p2pmd', limit: 8, from: 'Laptop' }])
  // Only what joining the mesh saved, and the devices it met.
  // Nothing of what it read: only the devices it met and the name --name
  // gave this device, kept for its next runs.
  assert.deepEqual((await fs.readdir(path.join(dir, 'state'))).filter((f) => !before.includes(f)).sort(), ['devices.json', 'name.json', 'reputation.json'].filter((f) => !before.includes(f)).sort())
  // Off on the studio: nothing.
  await studio.configure({ meshMemory: { share: false } })
  const gone = await run(['recall', 'p2pmd', '--dir', dir, '--no-lan', ...bootstrap()], { timeout: 60_000 })
  assert.equal(gone.code, 0)
  assert.equal(gone.stdout, '')
  assert.match(gone.stderr, /None of your devices shares its memory with this one/)
  assert.equal(asked.length, 1)
  assert.deepEqual(await leftovers(dir), [])
})

test('chat says so when no model can answer, named or auto', { timeout: 120_000, skip: fakeSkip }, async (t) => {
  const dir = await tmpdir(t)
  const llama = await llamaDir(t)
  const common = ['--dir', dir, '--port', '0', '--no-lan', '--llama', llama, ...bootstrap()]
  const named = await run(['chat', 'hi', '--model', 'nope:7b', ...common])
  assert.equal(named.code, 1)
  assert.match(named.stderr, /That model is not on this device or any connected one/)
  const auto = await run(['chat', 'hi', '--model', 'auto', ...common])
  assert.equal(auto.code, 1)
  assert.match(auto.stderr, /No model to run: download one or connect a device that has one/)
  assert.deepEqual(await leftovers(dir), [])
})

test('chat asks models to answer straight away unless --think', { timeout: 120_000, skip: fakeSkip }, async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], tokens: ['Hi.'] })
  const studio = new Mesh({ storage: new MemoryStorage(), bootstrap: testnet.bootstrap, lan: false, name: 'Studio', engine })
  studio.on('warning', () => {})
  t.after(() => studio.close())
  await studio.ready()
  const { code } = await studio.create('home')
  await studio.private.swarm.flush()
  const dir = await tmpdir(t)
  assert.equal((await run(['join', code, '--dir', dir])).code, 0)
  const llama = await llamaDir(t)
  const ask = (...flags) => run(['chat', 'hi', '--dir', dir, '--port', '0', '--no-lan', '--llama', llama, '--model', model.name.toLowerCase() + ':q4_0', ...flags, ...bootstrap()])
  // Off by default, as in the chat and PeerSky's apps.
  const plain = await ask()
  assert.equal(plain.code, 0, plain.stderr)
  assert.equal(plain.stdout, 'Hi.\n')
  assert.deepEqual(engine.calls[0].body.chat_template_kwargs, { enable_thinking: false })
  // --think leaves it to the model.
  const thought = await ask('--think')
  assert.equal(thought.code, 0, thought.stderr)
  assert.equal(engine.calls[1].body.chat_template_kwargs, undefined)
  // --no-think as before, and the two together are refused before anything runs.
  assert.equal((await ask('--no-think')).code, 0)
  assert.deepEqual(engine.calls[2].body.chat_template_kwargs, { enable_thinking: false })
  const both = await ask('--think', '--no-think')
  assert.equal(both.code, 1)
  assert.match(both.stderr, /--think and --no-think do not go together/)
  assert.equal(engine.calls.length, 3)
})

test('chat prints what another device answers without its escape sequences', { timeout: 120_000, skip: fakeSkip }, async (t) => {
  const model = fakeModel()
  // A device of the mesh whose "model" answers with OSC 52 (write the
  // clipboard), OSC 0 (the window title), a C1 CSI and a screen clear.
  const tokens = ['Sure. ', '\x1b]52;c;ZWNobyBvd25lZA==\x07', '\x1b]0;a title\x07', '\u009b2J', '\x1b[2J\x1b[H', 'done']
  const hostile = new Mesh({ storage: new MemoryStorage(), bootstrap: testnet.bootstrap, lan: false, name: 'Hostile\x1b]0;x\x07', engine: new FakeEngine({ models: [model], tokens }) })
  hostile.on('warning', () => {})
  t.after(() => hostile.close())
  await hostile.ready()
  const { code } = await hostile.create('home')
  await hostile.private.swarm.flush()
  const dir = await tmpdir(t)
  assert.equal((await run(['join', code, '--dir', dir])).code, 0)
  const chat = await run(['chat', 'hi', '--dir', dir, '--port', '0', '--no-lan', '--llama', await llamaDir(t), '--model', model.name.toLowerCase() + ':q4_0', ...bootstrap()])
  assert.equal(chat.code, 0, chat.stderr)
  assert.equal(chat.stdout, 'Sure. done\n')
  // Nothing of theirs that a terminal acts on, on either stream.
  // eslint-disable-next-line no-control-regex
  for (const out of [chat.stdout, chat.stderr]) assert.ok(!/[\x1b\x07\u0080-\u009f]/.test(out), JSON.stringify(out))
  assert.match(chat.stderr, /delegate on Hostile\]0;x/)
})

// PeerSky holds the same LAN port on the same computer, and another peer-llm
// may: the LAN cannot open, and the command goes on without it. Once it has
// printed what it came for, it ends, as every one-shot command does.
test('chat and recall end once they are done, with their LAN port in use', { timeout: 120_000, skip: fakeSkip }, async (t) => {
  const model = fakeModel()
  const engine = new FakeEngine({ models: [model], tokens: ['Hi.'] })
  const studio = new Mesh({ storage: new MemoryStorage(), bootstrap: testnet.bootstrap, lan: false, name: 'Studio', engine, meshMemory: { share: true, search: () => [{ text: 'Planned the trip', role: 'user', app: 'p2pmd', at: new Date(2026, 10, 26, 12).getTime() }] } })
  studio.on('warning', () => {})
  t.after(() => studio.close())
  await studio.ready()
  const { code } = await studio.create('home')
  await studio.private.swarm.flush()
  // Another program on this computer has the port.
  const LAN_PORT = 29310
  const holder = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.bind(LAN_PORT, '0.0.0.0', resolve) })
  t.after(() => holder.close())
  const dir = await tmpdir(t)
  assert.equal((await run(['join', code, '--dir', dir])).code, 0)
  const common = ['--dir', dir, '--lan-port', String(LAN_PORT), ...bootstrap()]

  const chat = await run(['chat', 'hi', '--port', '0', '--llama', await llamaDir(t), '--model', model.name.toLowerCase() + ':q4_0', ...common], { timeout: 30_000, mark: /^\(delegate on Studio\)$/m })
  assert.equal(chat.code, 0, chat.stderr)
  assert.equal(chat.stdout, 'Hi.\n')
  assert.ok(chat.after !== null && chat.after < 5000, `chat took ${chat.after} ms to end after its answer`)

  await fs.writeFile(path.join(dir, 'cli.json'), JSON.stringify({ meshMemory: true }))
  const recall = await run(['recall', 'trip', ...common], { timeout: 40_000, mark: /Planned the trip/ })
  assert.equal(recall.code, 0, recall.stderr)
  assert.match(recall.stdout, /Studio · p2pmd · 2026-11-26/)
  assert.ok(recall.after !== null && recall.after < 5000, `recall took ${recall.after} ms to end after printing`)
  assert.deepEqual(await leftovers(dir), [])
})

test('chat runs on the device that has the model', { timeout: 300_000, skip: !(LLAMA && MODEL) && 'set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MODEL' }, async (t) => {
  const studio = await tmpdir(t)
  const laptop = await tmpdir(t)
  const created = await run(['create', 'Home', '--dir', studio, ...bootstrap()])
  const code = CODE.exec(created.stdout)[0]
  assert.equal((await run(['join', code, '--dir', laptop, ...bootstrap()])).code, 0)
  const imported = await run(['models', 'import', MODEL, '--dir', laptop])
  assert.equal(imported.code, 0, imported.stderr)
  const alias = /^ready: (\S+)/m.exec(imported.stdout)[1]

  const common = ['--no-lan', '--llama', LLAMA, '--ctx', '4096', ...bootstrap()]
  const b = start(t, ['serve', '--dir', laptop, '--name', 'Laptop', '--port', '0', ...common])
  const [, url] = await b.waitFor(/local API: (http:\/\/127\.0\.0\.1:\d+)\/v1 /)
  assert.match(b.stdout(), /1 model\(s\) here/)
  const listed = await (await fetch(url + '/v1/models')).json()
  // Model auto is listed after the models it picks from.
  assert.deepEqual(listed.data.map((m) => m.id), [alias, 'auto'])

  // The studio has no model: the laptop runs it.
  const asked = await run(['chat', 'Reply with the single word yes.', '--dir', studio, '--name', 'Studio', '--max-tokens', '16', '--no-think', ...common], { timeout: 180_000 })
  assert.equal(asked.code, 0, asked.stderr)
  assert.ok(asked.stdout.trim().length > 0, 'an answer')
  assert.match(asked.stderr, /\(delegate on Laptop\)/)
  assert.deepEqual(await leftovers(studio), [])

  // Model auto picks the one model there is, and says why.
  const auto = await run(['chat', 'What is the capital of France?', '--model', 'auto', '--dir', studio, '--name', 'Studio', '--max-tokens', '16', '--no-think', ...common], { timeout: 180_000 })
  assert.equal(auto.code, 0, auto.stderr)
  assert.ok(auto.stdout.trim().length > 0, 'an answer')
  const picked = `(delegate on Laptop, ${alias} picked for a level 1 request: short question)`
  assert.ok(auto.stderr.includes(picked), auto.stderr)
  assert.deepEqual(await leftovers(studio), [])

  assert.equal((await b.stop()).code, 0)
  assert.deepEqual(await leftovers(laptop), [])
})
