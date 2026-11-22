// The data folder's move from ~/.ai-mesh to ~/.peer-llm, in a home folder
// made for each test, never the real one.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { statSync, renameSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataFolder, folderNote } from '../bin/folder.js'

const CLI = fileURLToPath(new URL('../bin/peer-llm.js', import.meta.url))

async function home (t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-home-')))
  t.after(async () => {
    await fs.chmod(dir, 0o755).catch(() => {})
    await fs.rm(dir, { recursive: true, force: true })
  })
  return dir
}

// A data folder as the old CLI left it: a model file and, unless the CLI
// made it, the mesh state.
async function oldFolder (dir, { state = true } = {}) {
  await fs.mkdir(path.join(dir, 'models', 'abc'), { recursive: true })
  await fs.writeFile(path.join(dir, 'models', 'abc', 'model.gguf'), 'GGUF model bytes')
  if (!state) return
  await fs.mkdir(path.join(dir, 'state'), { recursive: true })
  await fs.writeFile(path.join(dir, 'state', 'meshes.json'), '{"saved":true}')
}

const there = async (file) => fs.lstat(file).then(() => true, () => false)

// One command with HOME (USERPROFILE on Windows) set to `at`.
function run (args, at) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: at, USERPROFILE: at, NO_COLOR: '1' }
    for (const key of Object.keys(env)) if (/^(HF_|LLAMA_|PEER_LLM_|FORCE_COLOR$)/.test(key)) delete env[key]
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d })
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

test('a first start with no folder uses ~/.peer-llm and says nothing', async (t) => {
  const at = await home(t)
  const found = dataFolder({ home: at })
  assert.deepEqual(found, { dir: path.join(at, '.peer-llm') })
  assert.equal(folderNote(found, at), null)
  assert.equal(await there(path.join(at, '.peer-llm')), false)
})

test('the old folder moves in one rename, models and all', async (t) => {
  const at = await home(t)
  const old = path.join(at, '.ai-mesh')
  await oldFolder(old)
  const before = statSync(path.join(old, 'models', 'abc', 'model.gguf'))
  const found = dataFolder({ home: at })
  assert.deepEqual(found, { dir: path.join(at, '.peer-llm'), moved: old })
  assert.equal(await there(old), false)
  // The same file, not a copy of it.
  const after = statSync(path.join(at, '.peer-llm', 'models', 'abc', 'model.gguf'))
  assert.equal(after.ino, before.ino)
  assert.equal(after.dev, before.dev)
  assert.equal(await fs.readFile(path.join(at, '.peer-llm', 'state', 'meshes.json'), 'utf8'), '{"saved":true}')
  assert.deepEqual(folderNote(found, at), { text: `Moved ~${path.sep}.ai-mesh to ~${path.sep}.peer-llm, the data folder's new name.`, kind: 'ok' })
  // The next start finds it there.
  assert.deepEqual(dataFolder({ home: at }), { dir: path.join(at, '.peer-llm') })
})

test('with both folders the new one is used and the old one left alone', async (t) => {
  const at = await home(t)
  await oldFolder(path.join(at, '.ai-mesh'))
  await fs.mkdir(path.join(at, '.peer-llm', 'state'), { recursive: true })
  await fs.writeFile(path.join(at, '.peer-llm', 'state', 'meshes.json'), '{"new":true}')
  let renamed = false
  const found = dataFolder({ home: at, rename: () => { renamed = true } })
  assert.deepEqual(found, { dir: path.join(at, '.peer-llm') })
  assert.equal(renamed, false)
  assert.equal(folderNote(found, at), null)
  assert.equal(await fs.readFile(path.join(at, '.ai-mesh', 'models', 'abc', 'model.gguf'), 'utf8'), 'GGUF model bytes')
  assert.equal(await fs.readFile(path.join(at, '.peer-llm', 'state', 'meshes.json'), 'utf8'), '{"new":true}')
})

test('a move that fails keeps the old folder in use and says why', async (t) => {
  const at = await home(t)
  const old = path.join(at, '.ai-mesh')
  await oldFolder(old)
  const err = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  const found = dataFolder({ home: at, rename: () => { throw err } })
  assert.deepEqual(found, { dir: old, failed: err })
  assert.equal(await there(path.join(at, '.peer-llm')), false)
  assert.equal(await fs.readFile(path.join(old, 'models', 'abc', 'model.gguf'), 'utf8'), 'GGUF model bytes')
  assert.deepEqual(folderNote(found, at), {
    text: `Could not move ~${path.sep}.ai-mesh to ~${path.sep}.peer-llm (EACCES), so ~${path.sep}.ai-mesh is still used.`,
    kind: 'warn'
  })
})

test('a move another start made first is used, not undone', async (t) => {
  const at = await home(t)
  const old = path.join(at, '.ai-mesh')
  await oldFolder(old)
  // The other start wins the rename; this one's fails.
  const found = dataFolder({
    home: at,
    rename: (from, to) => {
      renameSync(from, to)
      throw Object.assign(new Error('no such folder'), { code: 'ENOENT' })
    }
  })
  assert.deepEqual(found, { dir: path.join(at, '.peer-llm') })
  assert.equal(await fs.readFile(path.join(at, '.peer-llm', 'models', 'abc', 'model.gguf'), 'utf8'), 'GGUF model bytes')
})

test('the command moves the old folder on its first start, and says so once', async (t) => {
  const at = await home(t)
  const old = path.join(at, '.ai-mesh')
  const made = await run(['create', 'Home', '--dir', old], at)
  assert.equal(made.code, 0, made.stderr)
  await oldFolder(old, { state: false })
  const before = statSync(path.join(old, 'models', 'abc', 'model.gguf'))

  const first = await run(['meshes'], at)
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /^[0-9a-f]{12} {2}Home {2}joined /m)
  assert.equal(first.stderr, `Moved ~${path.sep}.ai-mesh to ~${path.sep}.peer-llm, the data folder's new name.\n`)
  assert.equal(await there(old), false)
  assert.equal(statSync(path.join(at, '.peer-llm', 'models', 'abc', 'model.gguf')).ino, before.ino)

  const second = await run(['meshes'], at)
  assert.equal(second.code, 0, second.stderr)
  assert.match(second.stdout, /Home/)
  assert.equal(second.stderr, '')
})

test('--dir skips the move', async (t) => {
  const at = await home(t)
  const old = path.join(at, '.ai-mesh')
  await oldFolder(old)
  const elsewhere = path.join(at, 'elsewhere')
  const { code, stderr } = await run(['meshes', '--dir', elsewhere], at)
  assert.equal(code, 0)
  assert.match(stderr, /^Not in a mesh yet/)
  assert.doesNotMatch(stderr, /Moved|Could not move/)
  assert.equal(await there(old), true)
  assert.equal(await there(path.join(at, '.peer-llm')), false)
})

test('help and the version touch no folder', async (t) => {
  const at = await home(t)
  await oldFolder(path.join(at, '.ai-mesh'))
  for (const args of [['--help'], ['help'], ['--version']]) {
    const { code, stderr } = await run(args, at)
    assert.equal(code, 0)
    assert.equal(stderr, '')
  }
  assert.equal(await there(path.join(at, '.ai-mesh')), true)
  assert.equal(await there(path.join(at, '.peer-llm')), false)
})

test('the command keeps using the old folder when it cannot move it', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs a folder that refuses writes' }, async (t) => {
  const at = await home(t)
  const old = path.join(at, '.ai-mesh')
  const made = await run(['create', 'Home', '--dir', old], at)
  assert.equal(made.code, 0, made.stderr)
  // A home folder that takes no new names.
  await fs.chmod(at, 0o555)
  const { code, stdout, stderr } = await run(['meshes'], at)
  assert.equal(code, 0, stderr)
  assert.match(stdout, /Home/)
  assert.equal(stderr, `Could not move ~${path.sep}.ai-mesh to ~${path.sep}.peer-llm (EACCES), so ~${path.sep}.ai-mesh is still used.\n`)
  assert.equal(await there(old), true)
  assert.equal(await there(path.join(at, '.peer-llm')), false)
})
