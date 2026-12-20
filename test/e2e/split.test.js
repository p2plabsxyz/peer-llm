// A real split through the mesh's tunnels. Needs PEER_LLM_LLAMA_DIR (an
// unpacked b12063 release) and PEER_LLM_TEST_MODEL (a small chat GGUF).
// On Linux, llama-server must pass the local port check.

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { LlamaEngine } from '../../lib/node/llama/engine.js'
import { ModelStore } from '../../lib/node/models/store.js'
import { makeTcpTransport } from '../../lib/node/tunnel.js'
import { loopbackOwnerCheck } from '../../lib/node/loopback-owner.js'
import { Mesh } from '../../lib/mesh.js'
import { MemoryStorage } from '../../lib/storage.js'
import { tempDir, collect } from '../helpers/engine-fixture.js'
import { testnet, link } from '../helpers/net.js'

const binDir = process.env.PEER_LLM_LLAMA_DIR
const modelFile = process.env.PEER_LLM_TEST_MODEL
const skip = !(binDir && modelFile) && 'set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MODEL to run against llama.cpp'

const ASK = { role: 'user', content: 'Count from 1 to 20. Write the numbers separated by commas, on one line, and nothing else.' }
// Thinking off, and the same answer every time.
const BODY = { messages: [ASK], max_tokens: 120, temperature: 0, chat_template_kwargs: { enable_thinking: false } }
const TWENTY = Array.from({ length: 20 }, (_, i) => i + 1)

const closers = []
after(async () => {
  for (const close of closers.reverse()) await close().catch(() => {})
})

function text (run) {
  return run.deltas.map((d) => d?.content || '').join('')
}

test('a split through the tunnels answers as the model does alone, and its ports close nothing', { skip, timeout: 300_000 }, async () => {
  const { dir, cleanup } = await tempDir('e2e-split')
  closers.push(cleanup)
  const net = await testnet(23910)
  closers.push(() => net.destroy())
  const store = new ModelStore({ dir: path.join(dir, 'models') })
  closers.push(() => store.close())
  const entry = await store.importFile(modelFile)

  const owner = loopbackOwnerCheck()
  const checked = []
  const refused = []
  const transport = makeTcpTransport({
    check: owner && (async (socket) => {
      const result = await owner(socket)
      checked.push(result)
      return result
    }),
    onRefused: (r) => refused.push(r)
  })
  assert.equal(transport.checks, Boolean(owner))
  if (process.platform === 'linux') assert.ok(owner, 'this Linux has /proc to read')
  const device = async (name, scheduler, share) => {
    const engine = new LlamaEngine({ binDir, store, cacheDir: path.join(dir, name), contextLength: 4096, parallel: 1 })
    closers.push(() => engine.close())
    await engine.ready()
    const mesh = new Mesh({ storage: new MemoryStorage(), bootstrap: net.bootstrap, name, engine, transport, ...(scheduler ? { scheduler } : {}), ...(share ? { share } : {}) })
    closers.push(() => mesh.close())
    await mesh.ready()
    return mesh
  }
  const head = await device('Head', { mode: 'pipeline', constraints: { maxStageLatencyMs: 60_000 } })
  // A small machine with no GPU lends nothing unless the person sets how much.
  const stage = await device('Stage', null, { memoryLimit: 2 * 1024 ** 3 })
  await link([head, stage])

  const alone = await collect(head.engine.run(entry.id, { kind: 'chat', body: BODY }))
  assert.deepEqual(text(alone).match(/\d+/g).map(Number), TWENTY, text(alone))

  const pipelines = []
  head.on('pipeline', (p) => pipelines.push(p))
  const split = await collect(head.chat({ model: entry.id, body: BODY }))
  assert.equal(split.final.route.mode, 'pipeline', JSON.stringify(split.final.route))
  assert.deepEqual(split.final.route.stages.map((s) => s.id).sort(), [head.id, stage.id].sort())
  assert.ok(split.final.route.stages.every((s) => s.layers > 0), JSON.stringify(split.final.route.stages))
  assert.equal(pipelines.length, 1)
  assert.equal(text(split), text(alone), 'the same answer, split or not')
  assert.deepEqual(refused, [], 'llama-server\'s connections were taken')
  if (owner) {
    // The head's probe of the stage, then llama-server.
    assert.ok(checked.length >= 2, `the check saw llama-server connect: ${checked.length}`)
    assert.ok(checked.every((r) => r.ok === true), JSON.stringify(checked))
  }
})
