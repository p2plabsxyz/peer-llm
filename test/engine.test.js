import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import {
  LlamaEngine, serverArgs, stageArgs, checkLayout, checkPlacement, childEnv, SSEParser, probeRpc, sweepStale, commandPath, freePort,
  reservation, collect as collectLines, pruneRpcCache, RPC_CACHE, RECHECK, engineError, chooseSlots, SLOTS
} from '../lib/node/llama/engine.js'
import { usableMemory, lendMemory, listDevices, cleanEnv } from '../lib/node/system.js'
import { estimateCompute } from '../lib/capabilities.js'
import { placeExperts, projectorNeed, PICTURE_TOKENS, reserveFor, DEFAULTS as LAYER_DEFAULTS } from '../lib/layers.js'
import { MAX_DELTA_TEXT } from '../lib/think.js'
import { hidePaths } from '../lib/protocol.js'
import { LLAMA_BUILD, LLAMA_RPC, ASSETS, systemTool, ensureLlama } from '../lib/node/llama/binaries.js'
import { tempDir, fakeLlama, scenario, modelId, fakeStore, readRecords, until, alive, collect, sleep } from './helpers/engine-fixture.js'
import { HINTS, readyHints } from '../lib/node/llama/hints.js'
import { buildModel } from './helpers/fake-hf.js'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const posix = process.platform !== 'win32'
const fakeSkip = posix ? false : 'the fake llama.cpp programs are shell scripts'

const chat = (content, extra = {}) => ({ kind: 'chat', body: { messages: [{ role: 'user', content }], ...extra } })

// Command lines.

test('serverArgs: a model alone on this device', () => {
  const args = serverArgs({ model: '/m.gguf', port: 4321, keyFile: '/k', alias: 'qwen', contextLength: 8192, parallel: 2, idleSleepSeconds: 300 })
  assert.deepEqual(args, [
    '-m', '/m.gguf', '--host', '127.0.0.1', '--port', '4321', '--api-key-file', '/k', '--alias', 'qwen',
    '--no-webui', '--offline', '-c', '8192', '-np', '2', '--kv-unified', '--jinja', '--fit', 'on', '--sleep-idle-seconds', '300'
  ])
  assert.ok(!args.includes('-v') && !args.includes('-lv') && !args.includes('--log-prompts-dir') && !args.includes('--rpc'))
  assert.ok(!serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', idleSleepSeconds: 0 }).includes('--sleep-idle-seconds'))
})

test('serverArgs: a GPU head goes last and keeps the output layer', () => {
  const layout = { key: 'k', rpc: ['127.0.0.1:2001', '127.0.0.1:2002'], split: [8, 8, 8], head: 2 }
  const args = serverArgs({ model: '/m.gguf', port: 4321, keyFile: '/k', alias: 'qwen', layout, gpu: 'MTL0', blockCount: 24 })
  const tail = args.slice(args.indexOf('--jinja') + 1)
  assert.deepEqual(tail, [
    '--rpc', '127.0.0.1:2001,127.0.0.1:2002',
    '--device', 'RPC0,RPC1,MTL0',
    // The output layer counts as one more on the last device.
    '-ts', '8,8,9',
    '-ngl', 'all',
    '--fit', 'off', '--cache-ram', '0', '--ctx-checkpoints', '0', '--no-cache-idle-slots'
  ])
  assert.ok(!args.includes('--sleep-idle-seconds'))
  assert.throws(() => serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', layout, gpu: null, blockCount: 24 }), { code: 'ERR_BAD_LAYOUT' })
})

test('serverArgs: a vision projector loads with the model, and stays on a pipeline head', () => {
  const base = { model: '/m.gguf', port: 4321, keyFile: '/k', alias: 'qwen', mmproj: '/p.gguf' }
  const alone = serverArgs(base)
  assert.deepEqual(alone.slice(alone.indexOf('--jinja') + 1, alone.indexOf('--jinja') + 3), ['--mmproj', '/p.gguf'])
  assert.ok(!alone.includes('--mmproj-device') && !alone.includes('--no-mmproj-offload'))
  // A GPU head keeps it on its GPU, not on the first --device, a stage.
  const gpuHead = serverArgs({ ...base, layout: { key: 'k', rpc: ['127.0.0.1:2001'], split: [8, 16], head: 1 }, gpu: 'MTL0', blockCount: 24 })
  assert.deepEqual(gpuHead.slice(gpuHead.indexOf('--mmproj'), gpuHead.indexOf('--mmproj') + 4), ['--mmproj', '/p.gguf', '--mmproj-device', 'MTL0'])
  // A CPU head keeps it in its own memory.
  const cpuHead = serverArgs({ ...base, layout: { key: 'k', rpc: ['127.0.0.1:2001'], split: [8, 16], head: 0 }, blockCount: 24 })
  assert.deepEqual(cpuHead.slice(cpuHead.indexOf('--mmproj'), cpuHead.indexOf('--mmproj') + 3), ['--mmproj', '/p.gguf', '--no-mmproj-offload'])
  // A model without one reads text only.
  assert.ok(!serverArgs({ ...base, mmproj: null }).includes('--mmproj'))
  // A big picture is drawn smaller to fit, alone or on a pipeline head: a
  // Mac screenshot at its size took half of an 8,192 context.
  for (const args of [alone, gpuHead, cpuHead]) assert.equal(args[args.indexOf('--image-max-tokens') + 1], String(PICTURE_TOKENS))
  assert.equal(PICTURE_TOKENS, 2048)
  assert.ok(!serverArgs({ ...base, mmproj: null }).includes('--image-max-tokens'))
})

test('serverArgs: a model alone names its devices only when it is given them', () => {
  const base = { model: '/m.gguf', port: 4321, keyFile: '/k', alias: 'qwen', mmproj: '/p.gguf', guess: { kind: 'draft', draft: '/d.gguf' } }
  const after = (args, name) => args[args.indexOf(name) + 1]
  // As always when every GPU works: llama.cpp picks.
  const left = serverArgs(base)
  for (const name of ['--device', '-devd', '--mmproj-device', '--no-mmproj-offload']) assert.ok(!left.includes(name), name)
  // None it may use: the model, its draft and its projector stay off them.
  const none = serverArgs({ ...base, devices: [] })
  assert.equal(after(none, '--device'), 'none')
  assert.equal(after(none, '-devd'), 'none')
  assert.ok(none.includes('--no-mmproj-offload') && !none.includes('--mmproj-device'))
  const some = serverArgs({ ...base, devices: ['Vulkan1', 'CUDA0'] })
  assert.equal(after(some, '--device'), 'Vulkan1,CUDA0')
  assert.equal(after(some, '-devd'), 'Vulkan1,CUDA0')
  assert.equal(after(some, '--mmproj-device'), 'Vulkan1')
  // Only llama.cpp's device names go on the command line.
  assert.equal(after(serverArgs({ ...base, devices: ['Vulkan1', '--rpc', 'a b'] }), '--device'), 'Vulkan1')
  // A pipeline head names its devices itself.
  const head = serverArgs({ ...base, guess: null, layout: { key: 'k', rpc: ['127.0.0.1:2001'], split: [8, 16], head: 1 }, gpu: 'MTL0', blockCount: 24, devices: [] })
  assert.equal(after(head, '--device'), 'RPC0,MTL0')
  assert.equal(after(head, '--mmproj-device'), 'MTL0')
})

test('serverArgs: a CPU head goes first and keeps the first blocks', () => {
  const layout = { key: 'k', rpc: ['127.0.0.1:2001', '127.0.0.1:2002'], split: [4, 12, 8], head: 0 }
  const args = serverArgs({ model: '/m.gguf', port: 4321, keyFile: '/k', alias: 'qwen', layout, blockCount: 24 })
  const tail = args.slice(args.indexOf('--jinja') + 1)
  assert.deepEqual(tail, [
    '--rpc', '127.0.0.1:2001,127.0.0.1:2002',
    '--device', 'RPC0,RPC1',
    // -ngl counts the output layer too, and it goes to the last stage: 20
    // blocks and the output offloaded, the first 4 blocks stay here.
    '-ts', '12,9',
    '-ngl', '21',
    '--fit', 'off', '--cache-ram', '0', '--ctx-checkpoints', '0', '--no-cache-idle-slots'
  ])
  // A head that keeps no block offloads everything.
  const none = serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', layout: { ...layout, split: [0, 12, 12] }, blockCount: 24 })
  assert.deepEqual(none.slice(none.indexOf('-ts'), none.indexOf('-ts') + 4), ['-ts', '12,13', '-ngl', '25'])
})

test('serverArgs: -lv only when asked, and never past 4', () => {
  const base = { model: 'm', port: 1, keyFile: 'k', alias: 'a' }
  const lv = (args) => args.includes('-lv') ? args[args.indexOf('-lv') + 1] : null
  assert.equal(lv(serverArgs(base)), null)
  assert.equal(lv(serverArgs({ ...base, verbosity: 4 })), '4')
  // Below 3 the "listening on" line the engine waits for is not printed.
  assert.equal(lv(serverArgs({ ...base, verbosity: 2 })), '3')
  assert.equal(lv(serverArgs({ ...base, verbosity: 0 })), '3')
  // 5 and up is llama.cpp's debug level.
  assert.equal(lv(serverArgs({ ...base, verbosity: 9 })), '4')
  assert.equal(lv(serverArgs({ ...base, verbosity: -1 })), null)
  const args = serverArgs({ ...base, verbosity: 4 })
  assert.ok(args.indexOf('-lv') < args.indexOf('--jinja'))
})

test('checkLayout refuses layouts llama.cpp cannot run', () => {
  const ok = { key: 'k', rpc: ['127.0.0.1:2001'], split: [10, 14], head: 1 }
  assert.deepEqual(checkLayout(ok, 24), { rpc: ok.rpc, split: ok.split, head: 1 })
  const bad = [
    null,
    { ...ok, rpc: [] },
    { ...ok, rpc: ['10.0.0.2:2001'] },
    { ...ok, rpc: ['127.0.0.1:0'] },
    { ...ok, rpc: ['127.0.0.1:99999'] },
    { ...ok, split: [24] },
    { ...ok, split: [10, -1] },
    { ...ok, split: [10, 1.5] },
    { ...ok, rpc: ['127.0.0.1:1', '127.0.0.1:2'], split: [8, 8, 8], head: 1 },
    // One stage twice: llama-server would wait on the second connection.
    { ...ok, rpc: ['127.0.0.1:2001', '127.0.0.1:2001'], split: [8, 8, 8], head: 2 },
    { ...ok, rpc: ['127.0.0.1:2001', '127.0.0.1:02001'], split: [8, 8, 8], head: 2 }
  ]
  for (const layout of bad) assert.throws(() => checkLayout(layout, null), { code: 'ERR_BAD_LAYOUT' }, JSON.stringify(layout))
  assert.throws(() => checkLayout(ok, 25), { code: 'ERR_BAD_LAYOUT' })
})

// Mixture-of-experts placement. The flags and their values are the ones
// b12063 takes, checked against the real llama-server with the dense test
// model, which ignores --n-cpu-moe, --cpu-moe and -ot patterns that match
// nothing, and refuses --moe-cache-mib.

test('serverArgs: experts placed by the scheduler go to CPU memory, every other layer to the GPU', () => {
  const base = { model: '/m.gguf', port: 1, keyFile: '/k', alias: 'a', blockCount: 48, moe: true, idleSleepSeconds: 0 }
  const tail = (args) => args.slice(args.indexOf('--jinja') + 1)
  // The experts of the first 34 blocks in RAM, read in once.
  assert.deepEqual(tail(serverArgs({ ...base, placement: { cpuMoe: 34, loadMode: 'none' } })), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', '34', '--load-mode', 'none'])
  // All of them, with a GPU cache of some. llama.cpp turns the cache off for
  // experts it has repacked.
  assert.deepEqual(tail(serverArgs({ ...base, placement: { cpuMoe: 'all', moeCacheMiB: 512, loadMode: 'none' } })), ['-ngl', 'all', '--fit', 'off', '--cpu-moe', '--moe-cache-mib', '512', '--load-mode', 'none', '--no-repack'])
  // Pages of the file on disk: mapped, and not repacked into memory.
  assert.deepEqual(tail(serverArgs({ ...base, placement: { cpuMoe: 22, loadMode: 'mmap', repack: false } })), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', '22', '--load-mode', 'mmap', '--no-repack'])
  // A placement that changes nothing leaves llama.cpp to fit the model.
  for (const placement of [null, undefined, {}, { cpuMoe: 0 }, { repack: true }]) assert.deepEqual(tail(serverArgs({ ...base, placement })), ['--fit', 'on'], JSON.stringify(placement))
  assert.ok(serverArgs({ ...base, idleSleepSeconds: 300, placement: { cpuMoe: 2 } }).includes('--sleep-idle-seconds'))
  assert.throws(() => serverArgs({ ...base, moe: false, placement: { cpuMoe: 2, moeCacheMiB: 64 } }), { code: 'ERR_BAD_LAYOUT' })
})

test('serverArgs: a pipeline head names its own blocks for the experts it keeps in CPU memory', () => {
  const layout = { key: 'k', rpc: ['127.0.0.1:2001'], split: [14, 34], head: 1, placement: { cpuMoe: 3, loadMode: 'mmap', repack: false } }
  const args = serverArgs({ model: '/m.gguf', port: 1, keyFile: '/k', alias: 'a', layout, gpu: 'MTL0', blockCount: 48, moe: true })
  const tail = args.slice(args.indexOf('--no-cache-idle-slots') + 1)
  // --n-cpu-moe counts from block 0, which is another device's here.
  assert.deepEqual(tail, ['-ot', '^blk\\.(14|15|16)\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU', '--load-mode', 'mmap', '--no-repack'])
  assert.ok(!args.includes('--n-cpu-moe') && !args.includes('--cpu-moe'))
  // The pattern takes those blocks' experts and nothing else.
  const re = new RegExp(tail[1].split('=')[0])
  for (const name of ['blk.14.ffn_up_exps.weight', 'blk.15.ffn_gate_up_exps.weight', 'blk.16.ffn_down_chexps.weight', 'blk.16.ffn_down_exps.bias']) assert.ok(re.test(name), name)
  for (const name of ['blk.13.ffn_up_exps.weight', 'blk.17.ffn_up_exps.weight', 'blk.140.ffn_up_exps.weight', 'blk.14.ffn_up_shexp.weight', 'blk.14.attn_q.weight', 'blk.14.ffn_gate_inp.weight']) assert.ok(!re.test(name), name)
  // 'all': every block it runs.
  const all = serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', layout: { ...layout, split: [46, 2], placement: { cpuMoe: 'all' } }, gpu: 'MTL0', blockCount: 48, moe: true })
  assert.equal(all[all.indexOf('-ot') + 1], '^blk\\.(46|47)\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU')
  // A CPU head's blocks are in CPU memory already; its file stays mapped.
  const cpu = serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', layout: { ...layout, split: [34, 14], head: 0 }, blockCount: 48, moe: true })
  assert.ok(!cpu.includes('-ot') && !cpu.includes('--n-cpu-moe'))
  assert.deepEqual(cpu.slice(cpu.indexOf('--no-cache-idle-slots') + 1), ['--load-mode', 'mmap', '--no-repack'])
  // Without a placement the command line is the one it always was.
  const plain = serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', layout: { key: 'k', rpc: layout.rpc, split: [14, 34], head: 1 }, gpu: 'MTL0', blockCount: 48 })
  assert.equal(plain.at(-1), '--no-cache-idle-slots')
})

test('checkPlacement refuses what llama-server would exit on', () => {
  // A cache keeps the experts unpacked: llama.cpp keeps none of repacked ones.
  assert.deepEqual(checkPlacement({ cpuMoe: 'all', moeCacheMiB: 64, loadMode: 'none', other: 1 }, { moe: true }), { cpuMoe: 'all', moeCacheMiB: 64, loadMode: 'none', repack: false })
  assert.deepEqual(checkPlacement({ cpuMoe: 3, loadMode: 'mmap', repack: false }, { moe: true, blocks: 3 }), { cpuMoe: 3, loadMode: 'mmap', repack: false })
  // b12063 exits on a cache that cannot hold one more expert than a token
  // uses: 9 of 3 MiB here, and a MiB for how it rounds.
  assert.deepEqual(checkPlacement({ cpuMoe: 2, moeCacheMiB: 28 }, { moe: true, minCache: 27 * MiB }), { cpuMoe: 2, moeCacheMiB: 28, repack: false })
  assert.throws(() => checkPlacement({ cpuMoe: 2, moeCacheMiB: 27 }, { moe: true, minCache: 27 * MiB }), { code: 'ERR_BAD_LAYOUT' })
  assert.throws(() => checkPlacement({ cpuMoe: 2, moeCacheMiB: 64, repack: true }, { moe: true }), { code: 'ERR_BAD_LAYOUT' })
  for (const v of [null, undefined, {}, { cpuMoe: 0, moeCacheMiB: 0, repack: true }]) assert.equal(checkPlacement(v), null, JSON.stringify(v))
  const bad = [
    [[]], ['all'], [{ cpuMoe: -1 }], [{ cpuMoe: 1.5 }], [{ cpuMoe: 'some' }], [{ cpuMoe: 4097 }],
    [{ cpuMoe: 25 }, { blocks: 24 }],
    [{ cpuMoe: 2, moeCacheMiB: -1 }], [{ cpuMoe: 2, moeCacheMiB: 1.5 }], [{ cpuMoe: 2, moeCacheMiB: 2 ** 21 }],
    // llama-server: "MoE cache requires a MoE model".
    [{ cpuMoe: 2, moeCacheMiB: 64 }, { moe: false }],
    // Nothing in CPU memory to cache.
    [{ moeCacheMiB: 64 }, { moe: true }],
    // A pipeline would split the cache over its stages.
    [{ cpuMoe: 2, moeCacheMiB: 64 }, { moe: true, pipeline: true }],
    [{ loadMode: 'bogus' }], [{ loadMode: 'dio' }], [{ repack: 'no' }]
  ]
  for (const [placement, opts] of bad) assert.throws(() => checkPlacement(placement, opts), { code: 'ERR_BAD_LAYOUT' }, JSON.stringify(placement))
  // In a layout, against the blocks this device runs.
  const layout = { key: 'k', rpc: ['127.0.0.1:2001'], split: [10, 14], head: 1 }
  assert.deepEqual(checkLayout({ ...layout, placement: { cpuMoe: 14 } }, 24), { rpc: layout.rpc, split: layout.split, head: 1, placement: { cpuMoe: 14 } })
  assert.deepEqual(checkLayout({ ...layout, placement: {} }, 24), { rpc: layout.rpc, split: layout.split, head: 1 })
  assert.throws(() => checkLayout({ ...layout, placement: { cpuMoe: 15 } }, 24), { code: 'ERR_BAD_LAYOUT' })
  assert.throws(() => checkLayout({ ...layout, placement: { cpuMoe: 2, moeCacheMiB: 64 } }, 24, { moe: true }), { code: 'ERR_BAD_LAYOUT' })
})

test('stageArgs binds loopback with the cache and one device', () => {
  assert.deepEqual(stageArgs({ port: 2001, device: 'MTL0' }), ['-H', '127.0.0.1', '-p', '2001', '-c', '-d', 'MTL0'])
  assert.deepEqual(stageArgs({ port: 2001 }), ['-H', '127.0.0.1', '-p', '2001', '-c'])
})

test('hidePaths keeps file names and drops the folders', () => {
  const cases = [
    ["0.00.061.787 E srv    load_model: failed to load model, '/Users/me/Library/Application Support/PeerSky/models/x y.gguf'", "0.00.061.787 E srv    load_model: failed to load model, 'x y.gguf'"],
    ['E llama_model_load: error loading model: llama_model_loader: failed to load model from /Users/me/models/x.gguf', 'E llama_model_load: error loading model: llama_model_loader: failed to load model from x.gguf'],
    ['/Users/runner/work/llama.cpp/ggml/src/ggml-rpc/ggml-rpc.cpp:688: GGML_ASSERT(status) failed', 'ggml-rpc.cpp:688: GGML_ASSERT(status) failed'],
    ['llama-server: spawn /opt/llama/llama-server EACCES', 'llama-server: spawn llama-server EACCES'],
    ['failed to open C:\\Users\\me\\models\\x.gguf (path="C:\\Users\\me\\My Models\\x.gguf")', 'failed to open x.gguf (path="x.gguf")'],
    // Addresses, URLs and routes are not folders.
    ['Failed to connect to 127.0.0.1:50052', 'Failed to connect to 127.0.0.1:50052'],
    ['listening on http://127.0.0.1:8080 | POST /health 503', 'listening on http://127.0.0.1:8080 | POST /health 503'],
    ["couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 9931", "couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 9931"],
    // Folders with spaces in them, quoted or not: nothing of them stays.
    ['llama_model_loader: loaded meta data with 30 key-value pairs and 291 tensors from C:\\Users\\Jane Doe\\.peer-llm\\models\\ab12\\Qwen.gguf (version GGUF V3 (latest))', 'llama_model_loader: loaded meta data with 30 key-value pairs and 291 tensors from Qwen.gguf (version GGUF V3 (latest))'],
    ['error loading model: failed to open /Users/jane/Library/Application Support/PeerSky/ai-mesh/models/ab12/Qwen.gguf: No such file', 'error loading model: failed to open Qwen.gguf: No such file'],
    ["gguf_init_from_file: failed to open GGUF file '/home/jane doe/x.gguf'", "gguf_init_from_file: failed to open GGUF file 'x.gguf'"],
    ['failed to open \\\\server\\Jane Doe\\x.gguf | E srv load_model: failed', 'failed to open x.gguf | E srv load_model: failed']
  ]
  for (const [line, want] of cases) assert.equal(hidePaths(line), want)
})

test('childEnv drops llama.cpp option variables and sets LLAMA_CACHE', () => {
  const env = childEnv('/cache', { PATH: '/bin', LLAMA_ARG_HOST: '0.0.0.0', llama_arg_port: '80', LLAMA_API_KEY: 'x', LLAMA_CACHE: '/elsewhere', GGML_METAL_X: '1' })
  assert.deepEqual(env, { PATH: '/bin', GGML_METAL_X: '1', LLAMA_CACHE: '/cache' })
  // Not even when named: the engine's own command line is the only way in.
  assert.deepEqual(childEnv('/cache', { PATH: '/bin', LLAMA_ARG_HOST: '0.0.0.0' }, { pass: ['LLAMA_ARG_HOST'] }), { PATH: '/bin', LLAMA_CACHE: '/cache' })
  assert.deepEqual(childEnv('/cache', { PATH: '/bin', LLAMA_ARG_HOST: '0.0.0.0', PEER_LLM_PASS_ENV: 'LLAMA_ARG_HOST' }), { PATH: '/bin', LLAMA_CACHE: '/cache' })
})

test('a program started from here gets the environment without its secrets', () => {
  // What a person's shell or an app may hold.
  const secrets = {
    HF_TOKEN: 'hf_secret',
    HF_HOME: '/home/me/.cache/hf',
    HUGGING_FACE_HUB_TOKEN: 'hf_secret',
    AWS_ACCESS_KEY_ID: 'AKIA',
    AWS_SECRET_ACCESS_KEY: 'aws',
    AWS_SESSION_TOKEN: 'aws',
    AWS_PROFILE: 'work',
    AZURE_CLIENT_SECRET: 'az',
    GCP_PROJECT: 'p',
    GCLOUD_PROJECT: 'p',
    GH_TOKEN: 'gh',
    GITHUB_TOKEN: 'gh',
    GITLAB_CI: '1',
    NPM_TOKEN: 'npm',
    npm_config_userconfig: '/home/me/.npmrc',
    OPENAI_API_KEY: 'sk',
    OPENAI_BASE_URL: 'https://example.com/v1',
    ANTHROPIC_API_KEY: 'sk',
    MISTRAL_API_KEY: 'k',
    COHERE_API_KEY: 'k',
    GROQ_API_KEY: 'k',
    OPENROUTER_API_KEY: 'k',
    STRIPE_SECRET_KEY: 'sk_live',
    TWILIO_ACCOUNT_SID: 'AC',
    SLACK_WEBHOOK_URL: 'https://hooks.example.com/x',
    DOCKER_HOST: 'tcp://10.0.0.2:2376',
    KUBECONFIG: '/home/me/.kube/config',
    KUBERNETES_SERVICE_HOST: '10.0.0.1',
    SSH_AUTH_SOCK: '/tmp/agent',
    SSH_AGENT_PID: '123',
    GPG_AGENT_INFO: '/tmp/gpg',
    NETRC: '/home/me/.netrc',
    PGPASSWORD: 'p',
    PGPASSFILE: '/home/me/.pgpass',
    DATABASE_URL: 'postgres://db/x',
    // By a part of the name, whatever the rest says.
    MY_APP_SECRET: 's',
    DB_PASSWORD: 'p',
    DB_PASSWD: 'p',
    SERVICE_CREDENTIALS: '/home/me/key.json',
    SOME_CREDENTIAL: 'c',
    BASIC_AUTH: 'me:pw',
    SESSION_COOKIE: 'c',
    SIGNING_KEY: 'k',
    my_api_key: 'k',
    NGROK_AUTHTOKEN: 't',
    MYSQL_PWD: 'p',
    OAUTH_CLIENTSECRET: 's',
    // Under the name of a GPU's maker too.
    NVIDIA_API_KEY: 'nvapi',
    CUDA_AUTH_TOKEN: 't',
    // An address with a login in it, under any name.
    REDIS_URL: 'redis://me:pw@cache:6379',
    SOME_SERVICE: 'https://user:secret@example.com/path',
    // A proxy is for downloads, and no program started here downloads.
    HTTP_PROXY: 'http://proxy:3128',
    HTTPS_PROXY: 'http://user:pw@proxy:3128',
    https_proxy: 'http://proxy:3128',
    ALL_PROXY: 'socks5://proxy',
    NO_PROXY: 'localhost',
    // Options of the runtime this runs in.
    NODE_OPTIONS: '--inspect',
    ELECTRON_RUN_AS_NODE: '1',
    PEER_LLM_PASS_ENV: '',
    // llama.cpp's own options, which only the engine gives it.
    LLAMA_ARG_HOST: '0.0.0.0',
    llama_arg_port: '80'
  }
  // What the loader, llama.cpp, a GPU's driver and its libraries read, and
  // anything else that is nobody's secret: nobody can list it in full.
  const rest = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/me',
    USER: 'me',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    DYLD_LIBRARY_PATH: '/opt/lib',
    LD_LIBRARY_PATH: '/opt/lib',
    LD_PRELOAD: '/opt/lib/libfoo.so',
    XDG_DATA_DIRS: '/usr/share',
    XDG_RUNTIME_DIR: '/run/user/1000',
    XDG_SESSION_TYPE: 'wayland',
    CUDA_VISIBLE_DEVICES: '0',
    NVIDIA_VISIBLE_DEVICES: 'all',
    __NV_PRIME_RENDER_OFFLOAD: '1',
    __GLX_VENDOR_LIBRARY_NAME: 'nvidia',
    DRI_PRIME: '1',
    VK_ICD_FILENAMES: '/usr/share/vulkan/icd.d/nvidia_icd.json',
    VK_DRIVER_FILES: '/x.json',
    MESA_VK_DEVICE_SELECT: '10de:1234',
    HSA_OVERRIDE_GFX_VERSION: '10.3.0',
    ROCM_PATH: '/opt/rocm',
    HIP_VISIBLE_DEVICES: '0',
    ONEAPI_ROOT: '/opt/intel/oneapi',
    SYCL_DEVICE_FILTER: 'level_zero:gpu',
    OMP_NUM_THREADS: '8',
    KMP_AFFINITY: 'compact',
    MKL_NUM_THREADS: '8',
    OPENBLAS_NUM_THREADS: '8',
    GGML_VK_VISIBLE_DEVICES: '0',
    GGML_METAL_NO_RESIDENCY: '1',
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    XAUTHORITY: '/run/user/1000/.Xauthority',
    __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0',
    SOME_DRIVER_FLAG: '1',
    KEYBOARD_LAYOUT: 'us',
    PWD: '/home/me',
    OLDPWD: '/',
    HOTKEY: 'f1',
    AUTHOR: 'me',
    HOMEPAGE: 'https://example.com/a:b@c',
    Path: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    NoDefaultCurrentDirectoryInExePath: '1'
  }
  assert.deepEqual(cleanEnv({ ...secrets, ...rest }), rest)
  for (const name of Object.keys(secrets)) assert.deepEqual(cleanEnv({ [name]: secrets[name], PATH: '/bin' }), { PATH: '/bin' }, name)
  // In whatever case a name comes.
  assert.deepEqual(cleanEnv({ Hf_Token: 'x', github_token: 'y', Aws_Profile: 'z', PATH: '/bin' }), { PATH: '/bin' })
  // One of them goes along when it is named: by the caller, or in
  // PEER_LLM_PASS_ENV.
  assert.deepEqual(cleanEnv({ PATH: '/bin', HF_HOME: '/hf', HF_TOKEN: 'x' }, { pass: ['HF_HOME'] }), { PATH: '/bin', HF_HOME: '/hf' })
  assert.deepEqual(cleanEnv({ PATH: '/bin', HTTPS_PROXY: 'http://proxy', docker_host: 'unix:///x', HF_TOKEN: 'x', PEER_LLM_PASS_ENV: 'HTTPS_PROXY, DOCKER_HOST' }), { PATH: '/bin', HTTPS_PROXY: 'http://proxy', docker_host: 'unix:///x' })
  // Never one of llama.cpp's own options.
  assert.deepEqual(cleanEnv({ PATH: '/bin', LLAMA_ARG_HOST: '0.0.0.0', PEER_LLM_PASS_ENV: 'LLAMA_ARG_HOST' }, { pass: ['LLAMA_ARG_HOST'] }), { PATH: '/bin' })
  // Names that are no names are not taken for one.
  assert.deepEqual(cleanEnv({ PATH: '/bin', HF_TOKEN: 'x' }, { pass: ['HF TOKEN', '*', '', null, 7] }), { PATH: '/bin' })
  assert.deepEqual(cleanEnv({}), {})
  assert.deepEqual(cleanEnv(null), {})
  // The engine's programs get the same, with their cache folder.
  assert.deepEqual(childEnv('/cache', { ...secrets, PATH: '/bin', CUDA_VISIBLE_DEVICES: '0', DRI_PRIME: '1' }), { PATH: '/bin', CUDA_VISIBLE_DEVICES: '0', DRI_PRIME: '1', LLAMA_CACHE: '/cache' })
})

test('output lines keep their order, and an endless line is cut', async () => {
  const lines = []
  const stream = new PassThrough()
  collectLines(stream, { push: (line) => lines.push(line) })
  // One read: two lines, then the start of one longer than 4096 characters.
  stream.write('first\r\nsecond\n' + 'x'.repeat(5000))
  stream.end('\nlast')
  await new Promise((resolve) => stream.once('end', resolve))
  assert.deepEqual(lines.map((l) => l.length > 20 ? `x${l.length}` : l), ['first', 'second', 'x4096', 'last'])
})

// SSE.

test('SSEParser handles split writes, CRLF, comments and [DONE]', () => {
  const stream = ': ping\r\n\r\n:\n\ndata: {"a":1}\n\ndata: {"b":\ndata: 2}\r\n\r\nevent: error\ndata: {"message":"x"}\n\nerror: {"message":"y"}\n\ndata:[DONE]\n\n'
  const expected = [
    { event: 'message', data: '{"a":1}' },
    { event: 'message', data: '{"b":\n2}' },
    { event: 'error', data: '{"message":"x"}' },
    { event: 'error', data: '{"message":"y"}' },
    { event: 'message', data: '[DONE]' }
  ]
  for (const size of [1, 2, 3, 7, 1000]) {
    const parser = new SSEParser()
    const events = []
    for (let i = 0; i < stream.length; i += size) events.push(...parser.push(stream.slice(i, i + size)))
    events.push(...parser.end())
    assert.deepEqual(events, expected, `pieces of ${size}`)
  }
  // A last event without its blank line still comes out at the end.
  const parser = new SSEParser()
  assert.deepEqual(parser.push('data: tail'), [])
  assert.deepEqual(parser.end(), [{ event: 'message', data: 'tail' }])
  // Lone \r ends a line too.
  assert.deepEqual(new SSEParser().push('data: x\r\rdata: y\r\r\n'), [{ event: 'message', data: 'x' }, { event: 'message', data: 'y' }])
})

// RPC probe.

// A TCP server that runs onsocket for each connection. close() also drops
// the connections: one that never reads would hold the server open.
function fakeRpcPort (onsocket) {
  return new Promise((resolve) => {
    const sockets = new Set()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => {})
      onsocket(socket)
    })
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => new Promise((resolve) => {
        server.close(resolve)
        for (const socket of sockets) socket.destroy()
      })
    }))
  })
}

test('probeRpc reads the version and tells other programs apart', async (t) => {
  const reply = Buffer.alloc(36)
  reply.writeBigUInt64LE(28n, 0)
  reply.set([8, 0, 3], 8)
  const hellos = []
  const good = await fakeRpcPort((socket) => {
    let got = Buffer.alloc(0)
    socket.on('data', (d) => {
      got = Buffer.concat([got, d])
      if (got.length < 33) return
      hellos.push(got)
      // Answer in two pieces.
      socket.write(reply.subarray(0, 5))
      setTimeout(() => socket.write(reply.subarray(5)), 10)
    })
  })
  const http = await fakeRpcPort((socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'))
  const silent = await fakeRpcPort(() => {})
  const hangup = await fakeRpcPort((socket) => socket.destroy())
  const closed = await freePort()
  t.after(() => Promise.all([good.close(), http.close(), silent.close(), hangup.close()]))

  assert.deepEqual(await probeRpc(good.port), { major: 8, minor: 0, patch: 3 })
  assert.deepEqual(await probeRpc(`127.0.0.1:${good.port}`), { major: 8, minor: 0, patch: 3 })
  // HELLO: command 14, a u64 size of 24, then 24 zero bytes.
  assert.equal(hellos.length, 2)
  assert.deepEqual(hellos[0], Buffer.concat([Buffer.from([14, 24, 0, 0, 0, 0, 0, 0, 0]), Buffer.alloc(24)]))
  await assert.rejects(probeRpc(http.port), { code: 'ERR_RPC_PROTOCOL' })
  await assert.rejects(probeRpc(silent.port, { timeout: 200 }), { code: 'ERR_RPC_TIMEOUT' })
  await assert.rejects(probeRpc(hangup.port), { code: 'ERR_RPC_UNREACHABLE' })
  await assert.rejects(probeRpc(closed), { code: 'ERR_RPC_UNREACHABLE' })
  await assert.rejects(probeRpc('10.1.2.3:50052'), { code: 'ERR_BAD_LAYOUT' })
  await assert.rejects(probeRpc(0), { code: 'ERR_BAD_LAYOUT' })
})

// Left-behind processes.

function sleeper () {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  return child
}

async function deadPid () {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((resolve) => child.once('exit', resolve))
  return child.pid
}

test('sweepStale stops only our programs, and only for owners that are gone', async (t) => {
  const { dir, cleanup } = await tempDir('sweep')
  const ours = sleeper()
  const other = sleeper()
  const kept = sleeper()
  t.after(async () => {
    for (const c of [ours, other, kept]) try { c.kill('SIGKILL') } catch {}
    await cleanup()
  })
  const owner = await deadPid()
  const bin = path.join(dir, 'llama-server')
  await fs.writeFile(path.join(dir, `${owner}-abcd1234.json`), JSON.stringify({ owner, children: [{ pid: ours.pid, bin }, { pid: other.pid, bin }] }))
  await fs.writeFile(path.join(dir, `${owner}-abcd1234-1.key`), 'secret\n')
  // A live owner (this process) keeps its files and children.
  await fs.writeFile(path.join(dir, `${process.pid}-feed0001.json`), JSON.stringify({ owner: process.pid, children: [{ pid: kept.pid, bin }] }))
  await fs.writeFile(path.join(dir, 'unrelated.json'), '{}')

  const commandOf = async (pid) => (pid === ours.pid ? bin : '/usr/bin/something-else')
  const killed = await sweepStale(dir, [bin], { commandOf })
  assert.deepEqual(killed, [ours.pid])
  await until(() => !alive(ours.pid))
  assert.ok(alive(other.pid), 'a reused pid running something else is left alone')
  assert.ok(alive(kept.pid))
  assert.deepEqual((await fs.readdir(dir)).sort(), [`${process.pid}-feed0001.json`, 'unrelated.json'])
  assert.deepEqual(await sweepStale(path.join(dir, 'missing'), [bin]), [])
})

test('the llama.cpp download is unpacked beside its folder, not in the system temp folder', async (t) => {
  // The system temp folder is often another disk (a tmpfs /tmp), where the
  // unpacked build could not be renamed into place.
  const tmp = await tempDir('download')
  t.after(tmp.cleanup)
  const dir = path.join(tmp.dir, 'cache', 'llama')
  await fs.mkdir(dir, { recursive: true })
  // A download a killed program left an hour ago goes; one going now stays.
  const old = path.join(dir, '.download-old')
  const going = path.join(dir, '.download-going')
  await fs.mkdir(old)
  await fs.mkdir(going)
  const hours = new Date(Date.now() - 2 * 3600_000)
  await fs.utimes(old, hours, hours)
  const before = new Set(await fs.readdir(os.tmpdir()))
  const fetch = globalThis.fetch
  t.after(() => { globalThis.fetch = fetch })
  let seen = null
  globalThis.fetch = async (url) => {
    seen = { url: String(url), here: (await fs.readdir(dir)).filter((n) => n.startsWith('.download-') && n !== '.download-going'), temp: (await fs.readdir(os.tmpdir())).filter((n) => !before.has(n) && n.startsWith('peer-llm-llama-')) }
    return new Response('not the archive')
  }
  await assert.rejects(ensureLlama({ dir, platform: 'darwin', arch: 'arm64' }), /does not match its checksum/)
  assert.match(seen.url, /^https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/b\d+\/llama-b\d+-bin-macos-arm64\.tar\.gz$/)
  assert.equal(seen.here.length, 1, 'the download went into a folder beside the build')
  assert.deepEqual(seen.temp, [])
  // A failed one leaves nothing.
  assert.deepEqual((await fs.readdir(dir)).sort(), ['.download-going'])
})

test('with the build in place, what a cut-off download left still goes', async (t) => {
  const tmp = await tempDir('download-found')
  t.after(tmp.cleanup)
  const dir = path.join(tmp.dir, 'cache', 'llama')
  const build = path.join(dir, `b${LLAMA_BUILD}`)
  await fs.mkdir(build, { recursive: true })
  for (const name of ['llama-server', 'ggml-rpc-server']) await fs.writeFile(path.join(build, name), '')
  // As a download whose temporary folder could not be deleted at the time
  // leaves it (Windows, with a virus scanner reading the archive).
  const old = path.join(dir, '.download-old')
  const going = path.join(dir, '.download-going')
  await fs.mkdir(old)
  await fs.mkdir(going)
  const hours = new Date(Date.now() - 2 * 3600_000)
  await fs.utimes(old, hours, hours)
  const found = await ensureLlama({ dir, platform: 'darwin', arch: 'arm64' })
  assert.equal(found.dir, build)
  assert.deepEqual((await fs.readdir(dir)).sort(), ['.download-going', `b${LLAMA_BUILD}`])
})

test('a llama.cpp download longer than the build is known to be stops there', async (t) => {
  const tmp = await tempDir('download-long')
  t.after(tmp.cleanup)
  const dir = path.join(tmp.dir, 'cache', 'llama')
  const fetch = globalThis.fetch
  t.after(() => { globalThis.fetch = fetch })
  const { size } = ASSETS['darwin-arm64']
  // It says so up front: nothing is read at all.
  let pulled = 0
  const endless = () => new ReadableStream({ pull (controller) { pulled += 1024 * 1024; controller.enqueue(new Uint8Array(1024 * 1024)) } }, { highWaterMark: 1 })
  globalThis.fetch = async () => new Response(endless(), { headers: { 'content-length': String(size + 1) } })
  await assert.rejects(ensureLlama({ dir, platform: 'darwin', arch: 'arm64' }), /larger than the build/)
  assert.ok(pulled <= 4 * 1024 * 1024, `read ${pulled} bytes`)
  // It does not say, and never ends: it is cut off just past the size the
  // build has, not when the disk is full.
  pulled = 0
  globalThis.fetch = async () => new Response(endless())
  await assert.rejects(ensureLlama({ dir, platform: 'darwin', arch: 'arm64' }), /larger than the build/)
  assert.ok(pulled > size && pulled <= size + 16 * 1024 * 1024, `read ${pulled} bytes of ${size}`)
  // Nothing of it stays.
  assert.deepEqual(await fs.readdir(dir), [])
})

test('on Windows, tar and PowerShell are the system\'s, named in full', () => {
  const win = (env) => ({ platform: 'win32', env })
  assert.equal(systemTool('tar', win({ SystemRoot: 'C:\\WINDOWS' })), 'C:\\WINDOWS\\System32\\tar.exe')
  assert.equal(systemTool('powershell', win({ SystemRoot: 'D:\\Win' })), 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(systemTool('tar', win({ windir: 'E:\\Windows' })), 'E:\\Windows\\System32\\tar.exe')
  // Unset, or not a full path of its own: the usual place.
  for (const env of [{}, { SystemRoot: '' }, { SystemRoot: 'Windows' }, { SystemRoot: '.\\' }, { SystemRoot: 'C:\\Windows\\..\\Users\\me' }, { SystemRoot: '\\\\server\\share' }, { SystemRoot: 'C:\\a"b' }]) {
    assert.equal(systemTool('tar', win(env)), 'C:\\Windows\\System32\\tar.exe', JSON.stringify(env))
    assert.equal(systemTool('powershell', win(env)), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  }
  // Elsewhere, the name as it is.
  assert.equal(systemTool('tar', { platform: 'darwin', env: { SystemRoot: 'C:\\WINDOWS' } }), 'tar')
  assert.equal(systemTool('tar', { platform: 'linux' }), 'tar')
})

test('commandPath names the program a process runs', { skip: process.platform === 'win32' ? 'uses PowerShell there' : false }, async (t) => {
  const child = sleeper()
  t.after(() => child.kill('SIGKILL'))
  await until(() => child.pid)
  const command = await until(() => commandPath(child.pid))
  assert.equal(await fs.realpath(command), await fs.realpath(process.execPath))
  assert.equal(await commandPath(await deadPid()), null)
})

// The engine with the fake llama.cpp.

async function setup (t, { models = null, storeDir, Engine = LlamaEngine, ...opts } = {}) {
  const { dir, cleanup } = await tempDir('engine')
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const cacheDir = path.join(dir, 'cache')
  const list = models || [{ id: modelId('a'), path: await scenario(dir, 'a', {}) }]
  // RAM free as on a 32 GB machine at rest: a placement worked out in a test
  // and the one the engine works out a moment later see the same memory. And
  // no memory pressure, whatever the machine running the tests is under.
  const engine = new Engine({ binDir, cacheDir, store: fakeStore(list, { dir: storeDir }), contextLength: 4096, parallel: 2, freeMemory: () => 24 * GiB, pressure: () => 'normal', ...opts })
  const events = []
  engine.on('instance', (e) => events.push(e))
  t.after(async () => {
    await engine.close()
    await cleanup()
  })
  return { engine, dir, binDir, cacheDir, events }
}

// Set an environment variable while fn runs (undefined: unset it): the
// engine copies the environment for its children when it is made.
async function withEnv (name, value, fn) {
  const before = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return await fn()
  } finally {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  }
}

test('ready, info, capabilities, models', { skip: fakeSkip }, async (t) => {
  const { engine } = await setup(t)
  assert.equal(engine.info(), null)
  await engine.ready()
  assert.deepEqual(engine.info(), { name: 'llama.cpp', build: LLAMA_BUILD, rpc: LLAMA_RPC })
  const caps = await engine.capabilities()
  assert.equal(caps.platform, `${process.platform}-${process.arch}`)
  assert.deepEqual(caps.devices[0], { kind: 'gpu', api: 'metal', name: 'Apple M5', memory: 25559 * MiB, free: 25558 * MiB })
  assert.equal(caps.devices.at(-1).kind, 'cpu')
  assert.equal(caps.compute, estimateCompute(caps.devices))
  const unified = process.platform === 'darwin' && process.arch === 'arm64'
  assert.equal(caps.memory.unified, unified)
  assert.equal(caps.memory.usable, usableMemory({ unified, gpu: caps.devices[0], free: caps.memory.free }))
  assert.equal(caps.memory.lend, lendMemory({ unified, gpu: caps.devices[0], free: caps.memory.free, total: caps.memory.total }))
  // Asked before a part of a split is taken: the kernel's level on macOS.
  assert.ok(['normal', 'warn', 'critical', null].includes(await engine.memoryPressure()))
  assert.deepEqual(caps.load, { utilization: caps.load.utilization, active: 0, queued: 0 })
  assert.equal(engine.models().length, 1)
  assert.equal(engine.models()[0].id, modelId('a'))
  assert.equal(engine.modelPlan(modelId('a')).blockCount, 24)
  assert.equal(engine.modelPlan(modelId('f')), null)
  // The device list is kept; refresh asks again.
  assert.equal(await listDevices(engine.bins.server), await listDevices(engine.bins.server))
  const again = await engine.capabilities({ refresh: true })
  assert.deepEqual(again.devices[0], caps.devices[0])
})

test('models() passes on what the mesh advertises and nothing else', async (t) => {
  const store = fakeStore([
    { id: modelId('a'), name: 'Qwen3.5-0.8B-Q4_0', alias: 'qwen3.5-0.8b:q4_0', path: '/models/a.gguf', bytes: 563036064, active: 461373440 },
    { id: modelId('b'), path: '/models/b.gguf' }
  ])
  const engine = new LlamaEngine({ cacheDir: '/nonexistent/never-made', store })
  assert.deepEqual(engine.models(), [
    { id: modelId('a'), name: 'Qwen3.5-0.8B-Q4_0', alias: 'qwen3.5-0.8b:q4_0', bytes: 563036064, layers: 24, arch: 'fake', quant: 'Q4_0', ctx: 4096, kv: 1024, active: 461373440, params: 1000 },
    { id: modelId('b'), name: 'Fake bbbb', alias: '', bytes: 1000, layers: 24, arch: 'fake', quant: 'Q4_0', ctx: 4096, kv: 1024, params: 1000 }
  ])
  // The store's parameter count goes out as params, and only as a count a
  // model could have; a mixture of experts says how many bytes its experts are.
  const counted = (m) => new LlamaEngine({ cacheDir: '/x', store: { list: () => [{ id: modelId('c'), ...m }] } }).models()[0]
  for (const parameters of [0, -1, 1.5, 2 ** 51, '1000', null]) assert.equal(Object.hasOwn(counted({ parameters }), 'params'), false, String(parameters))
  assert.equal(counted({ parameters: 30_532_122_624 }).params, 30_532_122_624)
  assert.equal(counted({ parameters: 5, expertBytes: 900 }).expertBytes, 900)
  assert.ok(!JSON.stringify(engine.models()).includes('/models/'), 'no file paths')
  assert.deepEqual(new LlamaEngine({ cacheDir: '/x' }).models(), [])
  assert.deepEqual(new LlamaEngine({ cacheDir: '/x', store: { list: () => [null, { name: 'no id' }] } }).models(), [])
  assert.throws(() => new LlamaEngine({}), TypeError)
})

test('a model with a vision projector says it reads images, counts its memory and loads it', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-vision')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const projector = path.join(dir, 'mmproj-F16.gguf')
  await fs.writeFile(projector, 'x')
  const models = [
    { id: modelId('a'), path: await scenario(dir, 'a', {}), mmproj: { path: projector, bytes: 600 * MiB } },
    { id: modelId('b'), path: await scenario(dir, 'b', {}) }
  ]
  const { engine, cacheDir } = await setup(t, { models })
  const [seeing, plain] = engine.models()
  assert.equal(seeing.vision, true)
  assert.equal(seeing.visionBytes, 600 * MiB)
  assert.equal(plain.vision, undefined)
  assert.equal(plain.visionBytes, undefined)
  assert.ok(!JSON.stringify(engine.models()).includes(dir), 'no file paths')
  // Its memory counts with what the device that runs it holds besides the
  // blocks.
  assert.equal(engine.modelPlan(modelId('a')).otherBytes, projectorNeed(600 * MiB))
  assert.equal(engine.modelPlan(modelId('b')).otherBytes, undefined)

  await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(spawned.argv[spawned.argv.indexOf('--mmproj') + 1], projector)
  await engine.release(modelId('a'), 'local', { now: true })
  await collect(engine.run(modelId('b'), chat('hello', { max_tokens: 5 })))
  let records = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.ok(!records.at(-1).argv.includes('--mmproj'))
  // A projector downloaded for it while it runs: the next request starts it
  // again with the projector.
  await collect(engine.run(modelId('b'), chat('hello', { max_tokens: 5 })))
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, records.length, 'running as it was')
  models[1].mmproj = { path: projector, bytes: 600 * MiB }
  await collect(engine.run(modelId('b'), chat('hello', { max_tokens: 5 })))
  records = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(records.at(-1).argv[records.at(-1).argv.indexOf('--mmproj') + 1], projector)
})

test('a chat streams deltas and returns the totals', { skip: fakeSkip }, async (t) => {
  const before = process.env.LLAMA_ARG_HOST
  process.env.LLAMA_ARG_HOST = '0.0.0.0'
  t.after(() => { if (before === undefined) delete process.env.LLAMA_ARG_HOST; else process.env.LLAMA_ARG_HOST = before })
  const { engine, cacheDir, events } = await setup(t)

  const { deltas, final } = await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  assert.deepEqual(deltas, [{ content: 'Hel' }, { content: 'lo' }, { content: '!' }])
  assert.equal(final.done, true)
  assert.equal(final.finish_reason, 'stop')
  assert.deepEqual(final.usage, { completion_tokens: 3, prompt_tokens: 11, total_tokens: 14, prompt_tokens_details: { cached_tokens: 0 } })
  assert.equal(final.timings.predicted_n, 3)

  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  const argv = spawned.argv
  const arg = (name) => argv[argv.indexOf(name) + 1]
  assert.equal(arg('--host'), '127.0.0.1')
  assert.equal(arg('-c'), '4096')
  assert.equal(arg('-np'), '2')
  assert.equal(arg('--alias'), 'Fake-aaaa')
  assert.ok(arg('--api-key-file').startsWith(path.join(cacheDir, 'run') + path.sep))
  assert.equal(spawned.keyMode, 0o600)
  assert.equal(spawned.cache, cacheDir)
  assert.deepEqual(spawned.llamaVars, ['LLAMA_CACHE'])

  const [request] = await readRecords(cacheDir, 'fake-requests.jsonl')
  assert.equal(request.url, '/v1/chat/completions')
  assert.deepEqual(request.body, { messages: [{ role: 'user', content: 'hello' }], max_tokens: 5, stream: true, stream_options: { include_usage: true } })

  assert.deepEqual(events.map((e) => e.state), ['starting', 'ready'])
  const [running] = engine.running()
  assert.equal(running.state, 'ready')
  assert.equal(running.active, 0)

  // The key file goes when the instance stops.
  await engine.release(modelId('a'), 'local')
  await assert.rejects(fs.access(arg('--api-key-file')))
  assert.equal(alive(running.pid), false)
  assert.deepEqual(events.map((e) => e.state), ['starting', 'ready', 'stopped'])
  assert.ok(engine.logs(modelId('a')).some((line) => line.includes('listening on')))
  // Releasing what is not running is fine.
  await engine.release(modelId('a'), 'nothing')
})

// "### 🌌 The Menu" cut to 5 characters ends in half of the emoji, and
// llama-server refused the whole request for it.
test('half of a character cut off before the engine goes as U+FFFD, and the run goes on', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const cut = '### \u{1F30C} The Menu'.slice(0, 5)
  assert.equal(cut.isWellFormed(), false)
  const { final } = await collect(engine.run(modelId('a'), chat(cut, { max_tokens: 5 })))
  assert.equal(final.done, true)
  const [request] = await readRecords(cacheDir, 'fake-requests.jsonl')
  assert.equal(request.body.messages[0].content, '### \uFFFD')
})

test('the API key keeps other programs out', { skip: fakeSkip }, async (t) => {
  const { engine } = await setup(t)
  await collect(engine.run(modelId('a'), chat('hello')))
  const [{ port }] = engine.running()
  const status = (headers) => new Promise((resolve, reject) => {
    const req = net.connect({ host: '127.0.0.1', port }, () => {
      req.end(`POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n${headers}\r\n{}`)
    })
    let text = ''
    req.on('data', (d) => { text += d })
    req.on('end', () => resolve(Number(text.split(' ')[1])))
    req.on('error', reject)
  })
  assert.equal(await status(''), 401)
  assert.equal(await status('Authorization: Bearer nope\r\n'), 401)
})

// A model whose template opens the thinking block in the prompt (DeepSeek
// R1) writes no opening tag. When its thinking comes as answer text, the
// engine holds it until its closing tag and sends it in its own field.
const joined = (deltas) => {
  const out = []
  for (const delta of deltas) {
    for (const field of ['reasoning_content', 'content']) {
      if (typeof delta[field] !== 'string') continue
      if (out.at(-1)?.[0] === field) out.at(-1)[1] += delta[field]
      else out.push([field, delta[field]])
    }
  }
  return out
}

test('thinking that comes as answer text goes to its own field: a template that opens the block', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('engine-think')
  t.after(cleanup)
  const models = [
    // Its prompt ends with the block open, as DeepSeek R1's does.
    { id: modelId('a'), path: await scenario(dir, 'a', { prompt: '<｜begin▁of▁sentence｜><｜User｜>Hi<｜Assistant｜><think>\n' }) },
    // A model that does not think first.
    { id: modelId('b'), path: await scenario(dir, 'b', { prompt: '<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n' }) },
    // A llama-server that cannot say what its prompt looks like.
    { id: modelId('c'), path: await scenario(dir, 'c', {}) }
  ]
  const { engine, cacheDir } = await setup(t, { models })

  // No opening tag, the closing one cut in two: thinking, then the answer.
  const first = await collect(engine.run(modelId('a'), chat('unopened please', { chat_template_kwargs: { enable_thinking: false } })))
  assert.deepEqual(first.deltas, [{}, { reasoning_content: 'Let me look.\n', content: 'Done' }, { content: '.' }])
  // An answer with no thinking at all is held, then given whole. The
  // caller hears at once that the run goes on (a delta with no words).
  const plain = await collect(engine.run(modelId('a'), chat('hello', { chat_template_kwargs: { enable_thinking: false } })))
  assert.deepEqual(plain.deltas, [{}, { content: 'Hello!' }])
  // Cut off at the length limit before any closing tag, it was still
  // thinking: a model whose prompt opens the block thinks first.
  const cut = await collect(engine.run(modelId('a'), chat('length please', { chat_template_kwargs: { enable_thinking: false } })))
  assert.deepEqual(joined(cut.deltas), [['reasoning_content', 'Hello!']])
  assert.equal(cut.final.finish_reason, 'length')
  // A long thought that was held goes out in pieces another device takes
  // whole (a delta past 64 KiB of text is cut on the way), nothing lost.
  const long = await collect(engine.run(modelId('a'), chat('pondered please')))
  assert.deepEqual(joined(long.deltas), [['reasoning_content', 'Hm. '.repeat(10000) + '\n'], ['content', 'Done']])
  assert.ok(long.deltas.length > 3)
  assert.ok(long.deltas.every((delta) => (delta.reasoning_content || '').length <= MAX_DELTA_TEXT && (delta.content || '').length <= MAX_DELTA_TEXT))
  // Thinking llama.cpp sent in its field streams as before.
  const thought = await collect(engine.run(modelId('a'), chat('think first', { chat_template_kwargs: { enable_thinking: false } })))
  assert.deepEqual(thought.deltas, [{ reasoning_content: 'Let me ' }, { reasoning_content: 'think.' }, { content: 'Done' }])
  // The prompt was asked for once for these three, with their setting,
  // and again for a chat that sets thinking another way.
  await collect(engine.run(modelId('a'), chat('hello')))
  const asked = (await readRecords(cacheDir, 'fake-templates.jsonl')).map((r) => r.body)
  assert.deepEqual(asked, [
    { messages: [{ role: 'user', content: 'Hi' }], chat_template_kwargs: { enable_thinking: false } },
    { messages: [{ role: 'user', content: 'Hi' }] }
  ])
  // Nothing of the person's chat went with it.
  assert.doesNotMatch(JSON.stringify(asked), /unopened|hello/)

  // A model that does not think first: nothing is held, and a closing tag
  // that comes after its first words stays in the text.
  const other = await collect(engine.run(modelId('b'), chat('unopened please')))
  assert.deepEqual(other.deltas.slice(0, 2), [{ content: 'Let me ' }, { content: 'look.' }])
  assert.deepEqual(joined(other.deltas), [['content', 'Let me look.\n</think>\n\nDone.']])
  assert.deepEqual((await collect(engine.run(modelId('b'), chat('hello')))).deltas, [{ content: 'Hel' }, { content: 'lo' }, { content: '!' }])
  // The same with a llama-server that has no /apply-template.
  assert.deepEqual(joined((await collect(engine.run(modelId('c'), chat('unopened please')))).deltas), [['content', 'Let me look.\n</think>\n\nDone.']])

  // Thinking between its tags goes to its field with any model.
  for (const id of ['a', 'b', 'c']) {
    assert.deepEqual(joined((await collect(engine.run(modelId(id), chat('tagged please')))).deltas), [['reasoning_content', 'Let me look.'], ['content', 'Done']], id)
  }
  // A completion is text as it is.
  assert.deepEqual(joined((await collect(engine.run(modelId('a'), { kind: 'completion', body: { prompt: 'unopened' } }))).deltas), [['content', 'Let me look.\n</think>\n\nDone.']])
})

test('a held answer keeps saying it is running, so no one takes it for stalled', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('engine-think-held')
  t.after(cleanup)
  const models = [{ id: modelId('a'), path: await scenario(dir, 'a', { prompt: '<｜User｜>Hi<｜Assistant｜><think>\n' }) }]
  const { engine } = await setup(t, { models, holdPing: 300 })
  // A hundred pieces over ten seconds, none of them a thinking tag.
  const times = []
  const deltas = []
  const started = Date.now()
  for await (const event of engine.run(modelId('a'), chat('slow please'))) {
    times.push(Date.now() - started)
    deltas.push(event.delta)
    if (deltas.length === 5) break
  }
  // Wordless deltas, about every 300 ms, while the text is held.
  assert.deepEqual(deltas, [{}, {}, {}, {}, {}])
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 250 && times[i] - times[i - 1] < 1500, String(times))
})

test('an answer carried on inside its thinking keeps the rest of it apart too', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('engine-think-on')
  t.after(cleanup)
  const models = [{ id: modelId('a'), path: await scenario(dir, 'a', { prompt: '<｜User｜>Hi<｜Assistant｜><think>\n' }) }]
  const { engine, cacheDir } = await setup(t, { models })
  // The chat ends with the assistant's thinking so far: what comes next is
  // still thinking, until its closing tag.
  const messages = [{ role: 'user', content: 'unopened please' }, { role: 'assistant', content: '', reasoning_content: 'First,' }]
  const on = await collect(engine.run(modelId('a'), { kind: 'chat', body: { messages } }))
  assert.deepEqual(joined(on.deltas), [['reasoning_content', 'Let me look.\n'], ['content', 'Done.']])
  // And with words of the answer already there, the rest is the answer.
  const said = [{ role: 'user', content: 'count please' }, { role: 'assistant', content: '1, 2,' }]
  assert.deepEqual((await collect(engine.run(modelId('a'), { kind: 'chat', body: { messages: said } }))).deltas, [{ content: ' 3,' }, { content: ' 4,' }, { content: ' 5,' }, { content: ' 6.' }])
  // Neither asked llama-server for its prompt.
  assert.deepEqual(await readRecords(cacheDir, 'fake-templates.jsonl'), [])
})

test('completions, reasoning, tool calls and finish reasons', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const completion = await collect(engine.run(modelId('a'), { kind: 'completion', body: { prompt: 'Once upon' } }))
  assert.deepEqual(completion.deltas, [{ content: 'Hel' }, { content: 'lo' }, { content: '!' }])
  assert.equal(completion.final.usage.completion_tokens, 3)
  assert.equal((await readRecords(cacheDir, 'fake-requests.jsonl'))[0].url, '/v1/completions')

  const think = await collect(engine.run(modelId('a'), chat('think first')))
  assert.deepEqual(think.deltas, [{ reasoning_content: 'Let me ' }, { reasoning_content: 'think.' }, { content: 'Done' }])

  const tools = await collect(engine.run(modelId('a'), chat('use tools')))
  assert.equal(tools.deltas.length, 1)
  assert.equal(tools.deltas[0].tool_calls[0].function.name, 'get_time')
  assert.equal(tools.final.finish_reason, 'tool_calls')

  const length = await collect(engine.run(modelId('a'), chat('length please')))
  assert.equal(length.final.finish_reason, 'length')

  const messy = await collect(engine.run(modelId('a'), chat('messy framing')))
  assert.deepEqual(messy.deltas, [{ content: 'Hel' }, { content: 'lo' }, { content: '!' }])
  assert.equal(messy.final.usage.total_tokens, 14)
  // All of it ran on one instance.
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 1)
})

test('errors: context size, server errors, errors mid-stream', { skip: fakeSkip }, async (t) => {
  const { engine } = await setup(t)
  await assert.rejects(collect(engine.run(modelId('a'), chat('too-long'))), (err) => {
    assert.equal(err.code, 'ERR_CONTEXT')
    assert.equal(err.message, 'request (9010 tokens) exceeds the available context size (8192 tokens), try increasing it')
    assert.equal(err.status, 400)
    assert.equal(err.promptTokens, 9010)
    assert.equal(err.contextLength, 8192)
    return true
  })
  await assert.rejects(collect(engine.run(modelId('a'), chat('server-error'))), { code: 'ERR_ENGINE', message: 'No user query found in messages.', status: 500 })

  const seen = []
  await assert.rejects(async () => {
    for await (const event of engine.run(modelId('a'), chat('mid-error'))) seen.push(event.delta)
  }, { code: 'ERR_ENGINE', message: 'boom mid-stream' })
  assert.deepEqual(seen, [{ content: 'Hel' }], 'the role-only first chunk is not passed on')
  await assert.rejects(collect(engine.run(modelId('a'), chat('event-error'))), { code: 'ERR_ENGINE', message: 'boom as an error line' })

  // A stream that just stops, with llama-server still up, is not a crash.
  await assert.rejects(collect(engine.run(modelId('a'), chat('eof'))), { code: 'ERR_ENGINE' })
  assert.equal(engine.running()[0].state, 'ready')
  const ok = await collect(engine.run(modelId('a'), chat('hello')))
  assert.equal(ok.final.finish_reason, 'stop')
})

test('abort and early return stop llama-server generating', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const controller = new AbortController()
  const run = engine.run(modelId('a'), chat('slow'), { signal: controller.signal })
  assert.deepEqual((await run.next()).value, { delta: { content: 't0 ' } })
  const caps = await engine.capabilities()
  assert.equal(caps.load.active, 1)
  controller.abort()
  await assert.rejects(run.next(), { code: 'ERR_ABORTED' })
  await until(async () => (await readRecords(cacheDir, 'fake-events.jsonl')).length === 1)

  // A reason with a code is passed through.
  const timeout = new AbortController()
  const timed = engine.run(modelId('a'), chat('slow'), { signal: timeout.signal })
  await timed.next()
  timeout.abort(Object.assign(new Error('No token in time'), { code: 'ERR_TIMEOUT' }))
  await assert.rejects(timed.next(), { code: 'ERR_TIMEOUT' })

  // Stopping to read ends the request too.
  const early = engine.run(modelId('a'), chat('slow'))
  assert.deepEqual((await early.next()).value, { delta: { content: 't0 ' } })
  assert.deepEqual(await early.return(), { done: true, value: undefined })
  await until(async () => (await readRecords(cacheDir, 'fake-events.jsonl')).length === 3)
  assert.equal((await engine.capabilities()).load.active, 0)

  // Aborted before it starts.
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { signal: AbortSignal.abort() })), { code: 'ERR_ABORTED' })
  assert.equal(engine.running()[0].state, 'ready')
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 1)
})

test('a run that may stop no model gets busy instead of unloading one', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-evict')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [
    { id: modelId('a'), path: await scenario(dir, 'a', {}) },
    { id: modelId('b'), path: await scenario(dir, 'b', {}) }
  ]
  // One model at a time, so b only loads in a's place.
  const { engine } = await setup(t, { models, maxLoaded: 1 })
  await collect(engine.run(modelId('a'), chat('hello')))
  const a = engine.running()[0]
  await assert.rejects(collect(engine.run(modelId('b'), chat('hello'), { evict: false })), { code: 'ERR_BUSY' })
  assert.deepEqual(engine.running().map((i) => [i.model, i.pid]), [[a.model, a.pid]])
  // The model it has still answers such a run, and any other run may load b.
  assert.equal((await collect(engine.run(modelId('a'), chat('hello'), { evict: false }))).final.done, true)
  await collect(engine.run(modelId('b'), chat('hello')))
  assert.deepEqual(engine.running().map((i) => i.model), [modelId('b')])
})

const text = (deltas) => deltas.map((d) => d.content || '').join('')
const quick = { every: 50, cancelled: 400, silent: 60_000 }

test('a llama-server that stops working is stopped once a run on it is stopped, and a run that waited goes on on a new one', { skip: fakeSkip }, async (t) => {
  const lines = []
  const { engine, cacheDir } = await setup(t, { watchdog: quick, log: (line) => lines.push(line) })
  // A first run, which shows how fast this model is here.
  await collect(engine.run(modelId('a'), chat('paced hello')))
  const first = engine.running()[0].pid
  const stop = new AbortController()
  // Small answers, so both fit in the context at once.
  const frozen = collect(engine.run(modelId('a'), chat('freeze', { max_tokens: 5 }), { signal: stop.signal })).catch((err) => err)
  await until(async () => (await readRecords(cacheDir, 'fake-requests.jsonl')).length === 2)
  // Sent while it is stuck: it gets nothing from that one.
  const waited = collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  await until(async () => (await readRecords(cacheDir, 'fake-requests.jsonl')).length === 3)
  await sleep(200)
  assert.equal(engine.running()[0].pid, first)
  const stopped = Date.now()
  stop.abort()
  assert.equal((await frozen).code, 'ERR_ABORTED')
  const { deltas } = await waited
  assert.equal(text(deltas), 'Hello!')
  // Once the stopped run had `cancelled` ms to finish its step.
  assert.ok(Date.now() - stopped >= quick.cancelled)
  assert.notEqual(engine.running()[0].pid, first)
  await until(() => !alive(first))
  assert.ok(lines.some((line) => /no sign of work for \d+ s; stopping it/.test(line)))
  assert.ok((await readRecords(cacheDir, 'fake-slots.jsonl')).length >= 1)
})

test('a run that goes quiet is stopped after the silent time, and goes on once more at most', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, { watchdog: { every: 50, cancelled: 400, silent: 600 } })
  await collect(engine.run(modelId('a'), chat('paced hello')))
  const started = Date.now()
  await assert.rejects(collect(engine.run(modelId('a'), chat('freeze'))), { code: 'ERR_ENGINE_CRASHED', message: /stopped working on answers/ })
  assert.ok(Date.now() - started >= 1200)
  // Two servers, each stopped.
  const pids = (await readRecords(cacheDir, 'fake-server.jsonl')).map((r) => r.pid)
  assert.equal(pids.length, 2)
  for (const pid of pids) await until(() => !alive(pid))
})

test('a slow step, or a quiet stream while /slots answers, is never taken for a stuck server', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-slow')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  // A slow model: a step of it takes 1.5 s.
  const models = [{ id: modelId('a'), path: await scenario(dir, 'a', { pauseMs: 1500 }) }]
  const { engine, cacheDir } = await setup(t, { models, watchdog: { every: 50, cancelled: 200, silent: 400 } })
  // Its first run: no speed is known yet, and one step holds the loop 1.5 s.
  // Then it is known to be slow.
  const { deltas } = await collect(engine.run(modelId('a'), chat('pause, then hello')))
  assert.equal(text(deltas), 'Hello!')
  const pid = engine.running()[0].pid
  // Stopped in the middle of a slow step.
  const stop = new AbortController()
  const paused = collect(engine.run(modelId('a'), chat('pause'), { signal: stop.signal })).catch((err) => err)
  await sleep(100)
  stop.abort()
  assert.equal((await paused).code, 'ERR_ABORTED')
  // A stream that says nothing while the loop goes on.
  const hang = new AbortController()
  const hung = collect(engine.run(modelId('a'), chat('hang'), { signal: hang.signal })).catch((err) => err)
  await sleep(2000)
  hang.abort()
  await hung
  await sleep(500)
  assert.equal(engine.running()[0].pid, pid)
  assert.equal(alive(pid), true)
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 1)
  assert.ok((await readRecords(cacheDir, 'fake-slots.jsonl')).length >= 1)
})

test('a request reserves its prompt and its answer of the shared context', () => {
  assert.equal(reservation('chat', { messages: [{ role: 'user', content: 'x'.repeat(300) }], max_tokens: 200 }, 8192), 300)
  // No max_tokens: the whole context.
  assert.equal(reservation('chat', { messages: [{ role: 'user', content: 'hi' }] }, 8192), 8192)
  // Pictures, tools and earlier turns count; never more than the context.
  const picture = { role: 'user', content: [{ type: 'text', text: 'abc' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }
  assert.equal(reservation('chat', { messages: [picture], max_tokens: 10 }, 8192), 1 + PICTURE_TOKENS + 10)
  // 60 characters of turns and 21 of tools: 27 tokens, and one to write.
  assert.equal(reservation('chat', { messages: [{ role: 'assistant', content: 'a'.repeat(30), reasoning_content: 'b'.repeat(30) }], tools: [{ type: 'function' }], max_tokens: 1 }, 8192), 28)
  assert.equal(reservation('completion', { prompt: 'x'.repeat(30), max_tokens: 5 }, 8192), 15)
  assert.equal(reservation('chat', { messages: [{ role: 'user', content: 'x'.repeat(90000) }], max_tokens: 100 }, 8192), 8192)
  assert.equal(reservation('chat', {}, 8192), 8192)
})

test('requests that fit the shared context together run together; one that does not waits its turn', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const sent = async () => (await readRecords(cacheDir, 'fake-requests.jsonl')).length
  // Two short answers fit the 4096 tokens together.
  const a = engine.run(modelId('a'), chat('slow', { max_tokens: 500 }))
  const b = engine.run(modelId('a'), chat('slow', { max_tokens: 500 }))
  assert.deepEqual((await a.next()).value, { delta: { content: 't0 ' } })
  assert.deepEqual((await b.next()).value, { delta: { content: 't0 ' } })
  assert.equal((await engine.capabilities()).load.active, 2)

  // One with no limit may need all of it: it waits, unsent, and is counted
  // as waiting.
  const big = engine.run(modelId('a'), chat('hello'))
  const bigDone = collect(big)
  await sleep(300)
  assert.equal(await sent(), 2)
  assert.equal((await engine.capabilities()).load.queued, 1)
  // Later small ones queue behind it rather than pass it.
  const small = engine.run(modelId('a'), chat('hello', { max_tokens: 10 }))
  const smallDone = collect(small)
  await sleep(100)
  assert.equal(await sent(), 2)

  // A waiting request can be stopped, and leaves the line.
  const stopped = new AbortController()
  const gone = collect(engine.run(modelId('a'), chat('hello', { max_tokens: 10 }), { signal: stopped.signal }))
  stopped.abort()
  await assert.rejects(gone, { code: 'ERR_ABORTED' })

  // The running ones end: the big one goes, then the small one after it.
  await a.return()
  await b.return()
  const { deltas } = await bigDone
  assert.equal(deltas.map((d) => d.content).join(''), 'Hello!')
  await smallDone
  assert.equal(await sent(), 4)
  const caps = await engine.capabilities()
  assert.equal(caps.load.active, 0)
  assert.equal(caps.load.queued, 0)
})

test('a run for a model that answers all it can at once waits its turn and says so', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, { parallel: 1 })
  const sent = async () => (await readRecords(cacheDir, 'fake-requests.jsonl')).length
  // Short enough that the context holds them all: only the one slot is taken.
  const first = engine.run(modelId('a'), chat('slow', { max_tokens: 50 }))
  assert.deepEqual((await first.next()).value, { delta: { content: 't0 ' } })
  const second = engine.run(modelId('a'), chat('slow', { max_tokens: 50 }))
  assert.deepEqual((await second.next()).value, { waiting: { reason: 'busy', ahead: 0 } })
  const third = engine.run(modelId('a'), chat('hello', { max_tokens: 50 }))
  assert.deepEqual((await third.next()).value, { waiting: { reason: 'busy', ahead: 1 } })
  // Held here, not sent to llama-server to wait there unseen.
  assert.equal(await sent(), 1)
  assert.equal((await engine.capabilities()).load.queued, 2)

  // The first ends: the second's turn, and the third is next.
  await first.return()
  assert.deepEqual((await second.next()).value, { waiting: false })
  assert.deepEqual((await second.next()).value, { delta: { content: 't0 ' } })
  assert.deepEqual((await third.next()).value, { waiting: { reason: 'busy', ahead: 0 } })
  await second.return()
  const rest = await collect(third)
  assert.deepEqual(rest.waits, [false])
  assert.equal(rest.deltas.map((d) => d.content).join(''), 'Hello!')
  assert.equal(await sent(), 3)
})

// How many at once: from the memory free when a model loads.

test('chooseSlots: as many requests at once as half the memory left holds, from 2 to 8', () => {
  const C = 8192
  // A 1 GiB model with 32 KiB of cache a token and 50 MiB of state a
  // request: each slot past the least adds half a context, 128 MiB of
  // cache, and its state.
  const small = (slots, context) => GiB + context * 32 * 1024 + slots * 50 * MiB
  const step = 178 * MiB
  const least = { slots: 2, context: C, extra: 0 }
  // Plenty of room: the most, sharing four contexts.
  assert.deepEqual(chooseSlots({ contextLength: C, room: 24 * GiB, need: small }), { slots: 8, context: 4 * C, extra: 6 * step })
  assert.deepEqual(SLOTS, { least: 2, most: 8 })
  // Half of what is left beside the model holds three more: five.
  assert.deepEqual(chooseSlots({ contextLength: C, room: small(2, C) + 2 * 3 * step + MiB, need: small }), { slots: 5, context: 5 * C / 2, extra: 3 * step })
  // No room past the model, or less than it needs: the least, as before.
  assert.deepEqual(chooseSlots({ contextLength: C, room: small(2, C), need: small }), least)
  assert.deepEqual(chooseSlots({ contextLength: C, room: GiB, need: small }), least)
  assert.deepEqual(chooseSlots({ contextLength: C, room: NaN, need: small }), least)
  // A 40 GiB model, 320 KiB a token, 42.5 GiB with the least and 1.25 GiB
  // a slot more: with 44 GiB, the least; with 48, half of the 5.5 GiB left
  // holds two more.
  const big = (slots, context) => 40 * GiB + context * 320 * 1024
  assert.deepEqual(chooseSlots({ contextLength: C, room: 44 * GiB, need: big }), least)
  assert.deepEqual(chooseSlots({ contextLength: C, room: 48 * GiB, need: big }), { slots: 4, context: 2 * C, extra: 2.5 * GiB })
  // Memory short: the least, whatever the room.
  for (const pressure of ['warn', 'critical']) assert.deepEqual(chooseSlots({ contextLength: C, room: 24 * GiB, need: small, pressure }), least)
  // Never past the most.
  assert.equal(chooseSlots({ contextLength: C, room: Infinity, need: small }).slots, 8)
  assert.equal(chooseSlots({ contextLength: C, room: Infinity, need: small, most: 4 }).slots, 4)
})

test('a model alone runs as many requests at once as memory holds, and they start together', { skip: fakeSkip }, async (t) => {
  // 1 GiB of weights, 32 KiB of cache a token, 50 MiB of state a request:
  // small beside the 24 GiB free.
  const plan = { blockCount: 8, layerBytes: new Array(8).fill(GiB / 8), kvBytesPerToken: new Array(8).fill(4096), totalBytes: GiB, stateBytes: 50 * MiB }
  const models = await threeModels(t, { plan })
  const logs = []
  const { engine, cacheDir } = await setup(t, { models, parallel: undefined, log: (line) => logs.push(line) })
  const sent = async () => (await readRecords(cacheDir, 'fake-requests.jsonl')).length
  // Four answers of 2048 tokens: more than the 4096 tokens two slots share.
  const runs = [1, 2, 3, 4].map(() => engine.run(modelId('a'), chat('slow', { max_tokens: 2048 })))
  for (const run of runs) assert.deepEqual((await run.next()).value, { delta: { content: 't0 ' } })
  assert.equal(await sent(), 4)
  assert.equal((await engine.capabilities()).load.active, 4)
  const argv = (await readRecords(cacheDir, 'fake-server.jsonl'))[0].argv
  assert.equal(argv[argv.indexOf('-np') + 1], '8')
  assert.equal(argv[argv.indexOf('-c') + 1], String(4 * 4096))
  assert.deepEqual(engine.running().map((r) => r.slots), [8])
  assert.equal(engine.concurrency(), 8)
  assert.ok(logs.some((line) => /, 8 requests at once/.test(line)))
  for (const run of runs) await run.return()
})

test('little memory free, memory short, or slots set: as before', { skip: fakeSkip }, async (t) => {
  const plan = { blockCount: 8, layerBytes: new Array(8).fill(GiB / 8), kvBytesPerToken: new Array(8).fill(4096), totalBytes: GiB, stateBytes: 50 * MiB }
  const started = async (opts) => {
    const { engine, cacheDir } = await setup(t, { models: await threeModels(t, { plan }), parallel: undefined, ...opts })
    await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 10 })))
    const argv = (await readRecords(cacheDir, 'fake-server.jsonl'))[0].argv
    return { slots: argv[argv.indexOf('-np') + 1], context: argv[argv.indexOf('-c') + 1], concurrency: engine.concurrency() }
  }
  const least = { slots: '2', context: '4096', concurrency: 2 }
  // 3 GiB free: the model and the 2 GiB the machine keeps, nothing more.
  assert.deepEqual(await started({ freeMemory: () => 3 * GiB }), least)
  for (const level of ['warn', 'critical']) assert.deepEqual(await started({ pressure: () => level }), least)
  // Set by the app: as set, sharing the context as always.
  assert.deepEqual(await started({ parallel: 3 }), { slots: '3', context: '4096', concurrency: 3 })
  assert.deepEqual(await started({ parallel: 1 }), { slots: '1', context: '4096', concurrency: 2 })
})

test('a start with more requests at once than memory takes starts again with the least', { skip: fakeSkip }, async (t) => {
  const plan = { blockCount: 8, layerBytes: new Array(8).fill(GiB / 8), kvBytesPerToken: new Array(8).fill(4096), totalBytes: GiB }
  const { dir } = await tempDir('engine-slots')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [{ id: modelId('a'), path: await scenario(dir, 'a', { maxSlots: 4 }), plan }]
  const { engine, cacheDir, events } = await setup(t, { models, parallel: undefined })
  const { final } = await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 10 })))
  assert.equal(final.finish_reason, 'stop')
  const starts = (await readRecords(cacheDir, 'fake-server.jsonl')).map((r) => r.argv[r.argv.indexOf('-np') + 1] + '/' + r.argv[r.argv.indexOf('-c') + 1])
  assert.deepEqual(starts, ['8/16384', '2/4096'])
  assert.deepEqual(engine.running().map((r) => r.slots), [2])
  assert.ok(engine.logs(modelId('a')).includes('-- trying again with fewer requests at once --'))
  assert.equal(events.filter((e) => e.state === 'crashed').length, 0)
})

test('a crash mid-stream is reported and the next run starts again', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, events } = await setup(t)
  const seen = []
  await assert.rejects(async () => {
    for await (const event of engine.run(modelId('a'), chat('crash now'))) seen.push(event.delta)
  }, (err) => {
    assert.equal(err.code, 'ERR_ENGINE_CRASHED')
    return true
  })
  assert.deepEqual(seen, [{ content: 'Hel' }])
  const crashed = events.find((e) => e.state === 'crashed')
  assert.match(crashed.error, /exit code 134/)
  assert.deepEqual(engine.running(), [])
  assert.ok(engine.logs(modelId('a')).length > 0, 'the log of a crashed instance stays readable')

  const ok = await collect(engine.run(modelId('a'), chat('hello')))
  assert.equal(ok.final.finish_reason, 'stop')
  const spawns = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(spawns.length, 2)
  assert.notEqual(spawns[0].pid, spawns[1].pid)
})

test('a start that fails is reported at once', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-fail')
  const models = [{ id: modelId('b'), path: await scenario(dir, 'b model', { failStart: 'tensor data is not within the file bounds' }) }]
  const { engine, events } = await setup(t, { models })
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const started = Date.now()
  await assert.rejects(collect(engine.run(modelId('b'), chat('hello'))), (err) => {
    assert.equal(err.code, 'ERR_ENGINE_START')
    assert.match(err.message, /failed to load model, 'b model\.gguf'/)
    // The error can go to another device: no folder of this one in it.
    assert.ok(!err.message.includes(dir), err.message)
    assert.ok(!err.message.includes(path.sep + 'b model'), err.message)
    return true
  })
  // The full lines stay readable here.
  assert.ok(engine.logs(modelId('b')).some((line) => line.includes(dir)))
  assert.ok(Date.now() - started < 5000)
  assert.deepEqual(events.map((e) => e.state), ['starting', 'crashed'])
  assert.deepEqual(engine.running(), [])
  await assert.rejects(collect(engine.run(modelId('f'), chat('hello'))), { code: 'ERR_NO_MODEL' })
  // Nothing is left in the run folder: no key, no pidfile.
  assert.deepEqual(await fs.readdir(path.join(engine.cacheDir, 'run')), [])
})

test('a port taken before llama-server binds it gets another', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-port')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [{ id: modelId('c'), path: await scenario(dir, 'c', { bindFailOnce: path.join(dir, 'taken') }) }]
  const { engine, cacheDir, events } = await setup(t, { models })
  const ok = await collect(engine.run(modelId('c'), chat('hello')))
  assert.equal(ok.final.finish_reason, 'stop')
  const spawns = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(spawns.length, 2)
  const port = (s) => s.argv[s.argv.indexOf('--port') + 1]
  assert.notEqual(port(spawns[0]), port(spawns[1]))
  assert.deepEqual(events.map((e) => e.state), ['starting', 'ready'])
})

// Deleted in PeerSky's Settings, a model's llama-server kept running, and
// the deleted files kept their gigabytes until the app quit.
test('a model removed from the store stops running, and no other does', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-forget')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = ['a', 'b'].map((c) => ({ id: modelId(c), name: 'Model ' + c }))
  for (const m of models) m.path = await scenario(dir, m.id.slice(0, 1), {})
  const { engine, events } = await setup(t, { models })
  await collect(engine.run(modelId('a'), chat('hello')))
  await collect(engine.run(modelId('b'), chat('hello')))
  const pidA = engine.running().find((r) => r.model === modelId('a')).pid
  await engine.forget(modelId('a'))
  assert.equal(alive(pidA), false)
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('b')])
  assert.deepEqual(events.filter((e) => e.state === 'stopped').map((e) => e.model), [modelId('a')])
  // A model that does not run, or no model at all, changes nothing.
  await engine.forget(modelId('c'))
  await engine.forget('')
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('b')])
})

test('at most maxLoaded models stay loaded, least recently used goes first', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-lru')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = ['a', 'b', 'c'].map((c) => ({ id: modelId(c), name: 'Model ' + c }))
  for (const m of models) m.path = await scenario(dir, m.id.slice(0, 1), {})
  const { engine, events } = await setup(t, { models, maxLoaded: 2 })

  await collect(engine.run(modelId('a'), chat('hello')))
  await collect(engine.run(modelId('b'), chat('hello')))
  await collect(engine.run(modelId('a'), chat('hello')))
  const pidB = engine.running().find((r) => r.model === modelId('b')).pid
  await collect(engine.run(modelId('c'), chat('hello')))
  assert.deepEqual(engine.running().map((r) => r.model).sort(), [modelId('a'), modelId('c')])
  assert.equal(alive(pidB), false, 'b was stopped before c loaded')
  assert.deepEqual(events.filter((e) => e.state === 'stopped').map((e) => e.model), [modelId('b')])

  // A model that is answering is not stopped for another one: the other
  // waits until one of them is done.
  const slow = engine.run(modelId('a'), chat('slow'))
  await slow.next()
  const slow2 = engine.run(modelId('c'), chat('slow'))
  await slow2.next()
  const waiting = collect(engine.run(modelId('b'), chat('hello')))
  await sleep(300)
  assert.deepEqual(engine.running().map((r) => r.model).sort(), [modelId('a'), modelId('c')])
  await slow.return()
  const { deltas, waits } = await waiting
  assert.equal(deltas.map((d) => d.content).join(''), 'Hello!')
  assert.deepEqual(waits, [{ reason: 'memory', ahead: 0 }, false])
  await slow2.return()
  assert.deepEqual(engine.running().map((r) => r.model).sort(), [modelId('b'), modelId('c')])
})

// Models a, b and c, each a scenario file.
async function threeModels (t, extra = {}) {
  const { dir } = await tempDir('engine-room')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = ['a', 'b', 'c'].map((c) => ({ id: modelId(c), name: 'Model ' + c, ...extra }))
  for (const m of models) m.path = await scenario(dir, m.id.slice(0, 1), {})
  return models
}

test('a run for another model waits for room, says so, then answers; runs in line go in turn', { skip: fakeSkip }, async (t) => {
  const models = await threeModels(t)
  const { engine, cacheDir } = await setup(t, { models, maxLoaded: 1 })
  // Short enough to share a's context with the run for a below.
  const slow = engine.run(modelId('a'), chat('slow', { max_tokens: 500 }))
  assert.deepEqual((await slow.next()).value, { delta: { content: 't0 ' } })
  const pidA = engine.running()[0].pid

  // b needs the memory a holds while a answers.
  const b = engine.run(modelId('b'), chat('hello'))
  assert.deepEqual((await b.next()).value, { waiting: { reason: 'memory', ahead: 0 } })
  const caps = await engine.capabilities()
  assert.equal(caps.load.queued, 1)
  // c comes after it.
  const c = engine.run(modelId('c'), chat('hello'))
  assert.deepEqual((await c.next()).value, { waiting: { reason: 'memory', ahead: 1 } })

  // A run for the model that is loaded needs no room, and does not wait
  // behind them: they wait for a, and a for nothing.
  const more = await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 10 })))
  assert.equal(more.deltas.map((d) => d.content).join(''), 'Hello!')
  assert.deepEqual(more.waits, [])

  // a ends: b loads in its place and answers, c moves up.
  const cDone = collect(c)
  await slow.return()
  const bDone = await collect(b)
  assert.deepEqual(bDone.waits, [false])
  assert.equal(bDone.deltas.map((d) => d.content).join(''), 'Hello!')
  assert.equal(alive(pidA), false, 'a was stopped for b')
  const cEnd = await cDone
  assert.deepEqual(cEnd.waits, [{ reason: 'memory', ahead: 0 }, false])
  assert.equal(cEnd.final.finish_reason, 'stop')
  // One model at a time, in the order they came.
  const starts = (await readRecords(cacheDir, 'fake-server.jsonl')).map((r) => path.basename(r.argv[r.argv.indexOf('-m') + 1]))
  assert.deepEqual(starts, ['a.gguf', 'b.gguf', 'c.gguf'])
  assert.equal((await engine.capabilities()).load.queued, 0)
})

test('a run waiting for room can be stopped, and gives up at its timeout', { skip: fakeSkip }, async (t) => {
  const models = await threeModels(t)
  const { engine, cacheDir } = await setup(t, { models, maxLoaded: 1 })
  const slow = engine.run(modelId('a'), chat('slow'))
  await slow.next()

  const stop = new AbortController()
  const stopped = engine.run(modelId('b'), chat('hello'), { signal: stop.signal })
  assert.deepEqual((await stopped.next()).value, { waiting: { reason: 'memory', ahead: 0 } })
  const next = stopped.next()
  stop.abort()
  await assert.rejects(next, { code: 'ERR_ABORTED' })
  assert.equal((await engine.capabilities()).load.queued, 0)

  const started = Date.now()
  await assert.rejects(collect(engine.run(modelId('b'), chat('hello'), { timeout: 400 })), (err) => {
    assert.equal(err.code, 'ERR_TIMEOUT')
    assert.match(err.message, /no room/)
    return true
  })
  assert.ok(Date.now() - started < 2000, `gave up after ${Date.now() - started} ms`)
  assert.equal((await engine.capabilities()).load.queued, 0)
  // a went on answering the whole time, and b never loaded.
  assert.ok((await slow.next()).value.delta.content)
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('a')])
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 1)
  await slow.return()
  // The line is empty: b loads at once now.
  const done = await collect(engine.run(modelId('b'), chat('hello')))
  assert.deepEqual(done.waits, [])
})

test('a model loads beside one that answers only while memory clearly holds it', { skip: fakeSkip }, async (t) => {
  // About 8.4 GiB each at this context, of the 23 to 25 GiB the fake GPU
  // offers: two fit together, three do not.
  const plan = { blockCount: 8, layerBytes: new Array(8).fill(GiB), totalBytes: 8 * GiB }
  const models = await threeModels(t, { plan })
  let free = 24 * GiB
  let level = 'normal'
  const { engine } = await setup(t, { models, freeMemory: () => free, pressure: () => level })
  const a = engine.run(modelId('a'), chat('slow'))
  await a.next()

  // The system says memory is short: b waits.
  level = 'warn'
  const short = new AbortController()
  const b1 = engine.run(modelId('b'), chat('hello'), { signal: short.signal })
  assert.deepEqual((await b1.next()).value, { waiting: { reason: 'memory', ahead: 0 } })
  short.abort()
  await assert.rejects(b1.next(), { code: 'ERR_ABORTED' })

  // Too little RAM free for b and 2 GiB to spare: it waits.
  level = 'normal'
  free = 9 * GiB
  const low = new AbortController()
  const b2 = engine.run(modelId('b'), chat('hello'), { signal: low.signal })
  assert.deepEqual((await b2.next()).value, { waiting: { reason: 'memory', ahead: 0 } })
  low.abort()
  await assert.rejects(b2.next(), { code: 'ERR_ABORTED' })
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('a')])

  // With room it loads beside a at once, without waiting.
  free = 24 * GiB
  const b = engine.run(modelId('b'), chat('slow'))
  assert.deepEqual((await b.next()).value, { delta: { content: 't0 ' } })
  assert.deepEqual(engine.running().map((r) => r.model).sort(), [modelId('a'), modelId('b')])

  // A third would not fit beside them: it waits for one to end, which then
  // makes way for it.
  const c = collect(engine.run(modelId('c'), chat('hello')))
  await sleep(300)
  assert.equal(engine.running().length, 2)
  await a.return()
  const { waits, final } = await c
  assert.deepEqual(waits, [{ reason: 'memory', ahead: 0 }, false])
  assert.equal(final.finish_reason, 'stop')
  assert.deepEqual(engine.running().map((r) => r.model).sort(), [modelId('b'), modelId('c')])
  await b.return()
})

test('nothing loads beside a pipeline this device lends memory to', { skip: fakeSkip }, async (t) => {
  const models = await threeModels(t)
  const { engine } = await setup(t, { models, pressure: () => 'normal' })
  const a = engine.run(modelId('a'), chat('slow'))
  await a.next()
  const stage = await engine.startStage()
  const b = collect(engine.run(modelId('b'), chat('hello')))
  await sleep(300)
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('a')])
  // The stage goes: b may load beside a now.
  await stage.stop()
  const { waits } = await b
  assert.deepEqual(waits, [{ reason: 'memory', ahead: 0 }, false])
  assert.deepEqual(engine.running().map((r) => r.model).sort(), [modelId('a'), modelId('b')])
  await a.return()
})

test('runs that arrive together share one start', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const results = await Promise.all([1, 2, 3].map(() => collect(engine.run(modelId('a'), chat('hello')))))
  for (const r of results) assert.equal(r.final.finish_reason, 'stop')
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 1)
})

test('release with now kills llama-server at once, and cuts a SIGTERM wait short', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-now')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [{ id: modelId('e'), path: await scenario(dir, 'e', { ignoreTerm: true }) }]
  const { engine } = await setup(t, { models })
  await collect(engine.run(modelId('e'), chat('hello')))
  const [{ pid }] = engine.running()
  let started = Date.now()
  await engine.release(modelId('e'), 'local', { now: true })
  assert.ok(Date.now() - started < 1000, `stopped after ${Date.now() - started} ms`)
  assert.equal(alive(pid), false)

  // A stop that waits on SIGTERM ends as soon as it is asked again with now.
  await collect(engine.run(modelId('e'), chat('hello')))
  const [{ pid: again }] = engine.running()
  started = Date.now()
  const graceful = engine.release(modelId('e'), 'local')
  await engine.release(modelId('e'), 'local', { now: true })
  await graceful
  assert.ok(Date.now() - started < 1000, `stopped after ${Date.now() - started} ms`)
  assert.equal(alive(again), false)
})

test('close stops every process, with SIGKILL for one that ignores SIGTERM', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-close')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [{ id: modelId('d'), path: await scenario(dir, 'd', { ignoreTerm: true }) }]
  const { engine } = await setup(t, { models })
  await collect(engine.run(modelId('d'), chat('hello')))
  const stage = await engine.startStage()
  const [{ pid }] = engine.running()
  const pidfile = (await fs.readdir(path.join(engine.cacheDir, 'run'))).find((n) => n.endsWith('.json'))
  const recorded = JSON.parse(await fs.readFile(path.join(engine.cacheDir, 'run', pidfile), 'utf8'))
  assert.equal(recorded.owner, process.pid)
  assert.equal(recorded.children.length, 2)
  const started = Date.now()
  await engine.close()
  assert.ok(Date.now() - started >= 1900, 'waited for SIGTERM first')
  assert.equal(alive(pid), false)
  await assert.rejects(probeRpc(stage.port, { timeout: 500 }))
  assert.deepEqual(await fs.readdir(path.join(engine.cacheDir, 'run')), [])
  await assert.rejects(collect(engine.run(modelId('d'), chat('hello'))), { code: 'ERR_CLOSED' })
  await assert.rejects(engine.startStage(), { code: 'ERR_CLOSED' })
  await assert.rejects(engine.ready(), { code: 'ERR_CLOSED' })
})

test('startStage lends memory through one RPC server at a time', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const stages = []
  engine.on('stage', (e) => stages.push(e.state))
  const stage = await engine.startStage({ budget: 1024 })
  const [spawned] = await readRecords(cacheDir, 'fake-rpc.jsonl')
  assert.deepEqual(spawned.argv, ['-H', '127.0.0.1', '-p', String(stage.port), '-c', '-d', 'MTL0'])
  assert.equal(spawned.cache, cacheDir)
  assert.deepEqual(await engine.probeRpc(stage.port), { major: 8, minor: 0, patch: 1 })
  assert.deepEqual(await engine.probeRpc(`127.0.0.1:${stage.port}`), { major: 8, minor: 0, patch: 1 })
  await assert.rejects(engine.startStage(), { code: 'ERR_BUSY' })
  assert.ok(stage.logs().some((line) => line.includes('Starting RPC server')))
  await stage.stop()
  await assert.rejects(probeRpc(stage.port, { timeout: 500 }))
  const next = await engine.startStage()
  assert.notEqual(next.port, undefined)
  await next.stop()
  // Stopping twice is fine.
  await next.stop()
  assert.deepEqual(stages, ['ready', 'stopped', 'ready', 'stopped'])
})

// The weights a head sends a stage, which llama.cpp's RPC server keeps as
// files named by their hash and never deletes.

// Files in a cache folder, `ago` seconds old: [name, bytes, ago].
async function tensors (dir, list) {
  await fs.mkdir(dir, { recursive: true })
  for (const [name, bytes, ago] of list) {
    const file = path.join(dir, name)
    await fs.writeFile(file, Buffer.alloc(bytes))
    const at = new Date(Date.now() - ago * 1000)
    await fs.utimes(file, at, at)
  }
}

const hash = (n) => n.toString(16).padStart(16, '0')

test('pruneRpcCache keeps the tensors used last, within a size and with room left on the disk', async (t) => {
  const { dir, cleanup } = await tempDir('rpc-cache')
  t.after(cleanup)
  const cache = path.join(dir, 'rpc')
  const roomy = async () => 100 * GiB
  // A folder that is not there yet is nothing to do.
  assert.deepEqual(await pruneRpcCache(cache, { free: roomy }), { files: 0, bytes: 0, removed: 0, freed: 0 })
  // Left to itself it keeps two large parts' worth, with room on the disk.
  assert.deepEqual(RPC_CACHE, { maxBytes: 32 * GiB, minFree: 2 * GiB, every: 15_000 })

  await tensors(cache, [[hash(1), 400, 50], [hash(2), 300, 40], [hash(3), 200, 30], [hash(4), 100, 20], [hash(5), 50, 10]])
  // Not the RPC server's: a note someone left, a folder, a name like one of
  // its files that is a link. None is counted and none goes.
  await fs.writeFile(path.join(cache, 'README.txt'), 'x'.repeat(5000))
  await fs.mkdir(path.join(cache, hash(99)))
  await fs.symlink(path.join(cache, 'README.txt'), path.join(cache, hash(98)))
  // Within the size: all stay.
  assert.deepEqual(await pruneRpcCache(cache, { maxBytes: 1050, minFree: 0, free: roomy }), { files: 5, bytes: 1050, removed: 0, freed: 0 })
  // Over it: the ones used longest ago go, and everything older than the
  // first that does not fit, so what stays is what was used last.
  assert.deepEqual(await pruneRpcCache(cache, { maxBytes: 400, minFree: 0, free: roomy }), { files: 3, bytes: 350, removed: 2, freed: 700 })
  assert.deepEqual((await fs.readdir(cache)).sort(), [hash(3), hash(4), hash(5), hash(98), hash(99), 'README.txt'].sort())
  // One read since counts as used then, however old the file.
  const now = new Date()
  await fs.utimes(path.join(cache, hash(3)), now, new Date(Date.now() - 30_000))
  assert.deepEqual(await pruneRpcCache(cache, { maxBytes: 250, minFree: 0, free: roomy }), { files: 2, bytes: 250, removed: 1, freed: 100 })
  assert.ok((await fs.readdir(cache)).includes(hash(3)))
  // A disk short of room: the oldest go until it has it, all of them if it
  // takes that. A disk that cannot be asked (0) costs nothing.
  assert.deepEqual(await pruneRpcCache(cache, { maxBytes: 1000, minFree: 500, free: async () => 0 }), { files: 2, bytes: 250, removed: 0, freed: 0 })
  assert.deepEqual(await pruneRpcCache(cache, { maxBytes: 1000, minFree: 500, free: async () => 460 }), { files: 1, bytes: 200, removed: 1, freed: 50 })
  assert.deepEqual(await pruneRpcCache(cache, { maxBytes: 1000, minFree: 500, free: async () => 10 }), { files: 0, bytes: 0, removed: 1, freed: 200 })
  assert.deepEqual((await fs.readdir(cache)).sort(), [hash(98), hash(99), 'README.txt'].sort())
  assert.equal((await fs.readFile(path.join(cache, 'README.txt'), 'utf8')).length, 5000)
})

test('a device that lends memory keeps what heads send it within bounds, while one sends too', { skip: fakeSkip }, async (t) => {
  const lines = []
  const { engine, cacheDir } = await setup(t, { rpcCache: { maxBytes: 1000, minFree: 0, every: 40 }, log: (line) => lines.push(line) })
  const cache = path.join(cacheDir, 'rpc')
  // Left by earlier heads: more than this device keeps.
  await tensors(cache, [[hash(1), 600, 300], [hash(2), 600, 200], [hash(3), 300, 100]])
  const stage = await engine.startStage({ budget: 500 })
  // Before the RPC server took its first byte, the oldest went.
  assert.deepEqual((await fs.readdir(cache)).sort(), [hash(2), hash(3)])
  assert.ok(lines.some((line) => /let go of 1 tensor\(s\) another device had sent/.test(line)))
  // A head that keeps sending new tensors, as only one that means harm
  // does: the folder never grows past what is kept for long.
  for (let i = 10; i < 30; i++) {
    await tensors(cache, [[hash(i), 400, 0]])
    await sleep(15)
  }
  await until(async () => (await fs.readdir(cache)).length <= 2)
  const left = await fs.readdir(cache)
  assert.ok(left.includes(hash(29)), 'the last one sent stays')
  await stage.stop()
  // A part larger than the most kept keeps all of its own for its next load.
  await tensors(cache, [[hash(40), 900, 0], [hash(41), 900, 0], [hash(42), 900, 0]])
  const big = await engine.startStage({ budget: 2700 })
  assert.deepEqual((await fs.readdir(cache)).sort(), [hash(40), hash(41), hash(42)])
  await big.stop()
  await sleep(100)
  assert.deepEqual((await fs.readdir(cache)).sort(), [hash(40), hash(41), hash(42)])
  // Until a smaller part comes: then only the most kept stays.
  const small = await engine.startStage({ budget: 100 })
  assert.equal((await fs.readdir(cache)).length, 1)
  await small.stop()
})

test('rpcCache: false keeps every tensor, as before', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, { rpcCache: false })
  const cache = path.join(cacheDir, 'rpc')
  await tensors(cache, [[hash(1), 600, 300], [hash(2), 600, 200]])
  const stage = await engine.startStage({ budget: 1 })
  await stage.stop()
  assert.deepEqual((await fs.readdir(cache)).sort(), [hash(1), hash(2)])
})

test('a stage that crashes frees the slot', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  const stages = []
  engine.on('stage', (e) => stages.push(e))
  await engine.startStage()
  const [{ pid }] = await readRecords(cacheDir, 'fake-rpc.jsonl')
  process.kill(pid, 'SIGKILL')
  await until(() => stages.some((e) => e.state === 'crashed'))
  assert.match(stages.find((e) => e.state === 'crashed').error, /SIGKILL/)
  const again = await engine.startStage()
  await again.stop()
})

test('a stage speaking another RPC version is refused', { skip: fakeSkip }, async (t) => {
  const { engine } = await withEnv('FAKE_RPC_VERSION', '9.0.0', () => setup(t))
  await assert.rejects(engine.startStage(), { code: 'ERR_ENGINE_MISMATCH' })
  assert.equal(engine.stage, null)
})

test('a stage without a GPU names the CPU, so it is one device', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', 'Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n', () => setup(t))
  const stage = await engine.startStage({ budget: 1024 })
  const [spawned] = await readRecords(cacheDir, 'fake-rpc.jsonl')
  assert.deepEqual(spawned.argv, ['-H', '127.0.0.1', '-p', String(stage.port), '-c', '-d', 'CPU'])
  await stage.stop()
})

// GPUs llama.cpp lists but cannot start on. A Raspberry Pi's V3D is known
// up front ("Shared memory size too small for matrix multiplication");
// others are found when a start fails.
const PI = 'Available devices:\n  Vulkan0: V3D 7.1.10.2 (4096 MiB, 4096 MiB free)\n'
const RADEON = '  Vulkan1: AMD Radeon RX 7600 (8176 MiB, 8000 MiB free)\n'
const CARD = 'Available devices:\n  Vulkan0: AMD Radeon RX 7600 (8176 MiB, 8000 MiB free)\n'
const TWO = CARD + '  Vulkan1: Intel(R) Arc(TM) A770 Graphics (16032 MiB, 16000 MiB free)\n'
// Windows keeps no empty variable, so Vulkan is never hidden there.
const HIDES = process.platform !== 'win32'

// An engine on the fake llama.cpp with these devices listed and this
// GGML_VK_VISIBLE_DEVICES (undefined: none), its log and its 'devices'
// events.
async function gpuSetup (t, devices, { own, env = {}, models } = {}) {
  const logs = []
  let made = () => setup(t, { log: (line) => logs.push(line), ...(models ? { models } : {}) })
  for (const [name, value] of Object.entries({ ...env, FAKE_DEVICES: devices, GGML_VK_VISIBLE_DEVICES: own })) {
    const inner = made
    made = () => withEnv(name, value, inner)
  }
  const out = await made()
  const changed = []
  out.engine.on('devices', () => changed.push(Date.now()))
  await out.engine.ready()
  return { ...out, logs, changed }
}
const kinds = async (engine) => (await engine.capabilities()).devices.map((d) => d.kind + (d.api && d.kind !== 'cpu' ? ':' + d.api : ''))
const flag = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)

test('a GPU llama.cpp is known not to start on is left out up front', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, logs } = await gpuSetup(t, PI)
  assert.deepEqual(logs.filter((line) => line.includes('V3D')), ['llama.cpp: leaving out V3D 7.1.10.2, which it cannot run models on'])
  assert.deepEqual(await kinds(engine), ['cpu'])
  // A model on its own names no device, and nothing else sees Vulkan.
  await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  const [server] = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(flag(server.argv, '--device'), 'none')
  assert.equal(server.vulkan, HIDES ? '' : null)
  await engine.release(modelId('a'), 'local', { now: true })
  const stage = await engine.startStage({ budget: 1024 })
  const [rpc] = await readRecords(cacheDir, 'fake-rpc.jsonl')
  assert.deepEqual(rpc.argv, ['-H', '127.0.0.1', '-p', String(stage.port), '-c', '-d', 'CPU'])
  assert.equal(rpc.vulkan, HIDES ? '' : null)
  await stage.stop()
  // A fresh list, which no longer shows it, changes nothing and says nothing.
  assert.deepEqual((await engine.capabilities({ refresh: true })).devices.map((d) => d.kind), ['cpu'])
  assert.equal(logs.filter((line) => line.includes('V3D')).length, 1)
})

test('a GGML_VK_VISIBLE_DEVICES the caller set stands; starts still name their devices', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await gpuSetup(t, PI, { own: '0' })
  await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  const [server] = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(flag(server.argv, '--device'), 'none')
  assert.equal(server.vulkan, '0')
})

test('with every GPU usable, command lines stay as they were', { skip: fakeSkip }, async (t) => {
  const plain = await gpuSetup(t, CARD)
  await collect(plain.engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  const [server] = await readRecords(plain.cacheDir, 'fake-server.jsonl')
  assert.equal(flag(server.argv, '--device'), null)
  assert.equal(server.vulkan, null)
  assert.equal(plain.logs.filter((line) => /leaving out| instead$/.test(line)).length, 0)
  // Beside a V3D (a Pi with a graphics card), starts name the card and
  // nothing is hidden: the card is Vulkan too.
  const both = await gpuSetup(t, PI + RADEON)
  await collect(both.engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  const [mixed] = await readRecords(both.cacheDir, 'fake-server.jsonl')
  assert.equal(flag(mixed.argv, '--device'), 'Vulkan1')
  assert.equal(mixed.vulkan, null)
  await both.engine.release(modelId('a'), 'local', { now: true })
  const stage = await both.engine.startStage({ budget: 1024 })
  const [rpc] = await readRecords(both.cacheDir, 'fake-rpc.jsonl')
  assert.deepEqual(rpc.argv.slice(-2), ['-d', 'Vulkan1'])
  await stage.stop()
})

test('a stage on a GPU llama.cpp cannot start on starts on the next one, then the CPU', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, logs, changed } = await gpuSetup(t, TWO, { env: { FAKE_RPC_FAIL: 'Vulkan0' } })
  assert.deepEqual(await kinds(engine), ['gpu:vulkan', 'gpu:vulkan', 'cpu'])
  const stage = await engine.startStage({ budget: 1024 })
  const tries = await readRecords(cacheDir, 'fake-rpc.jsonl')
  assert.deepEqual(tries.map((r) => r.argv.at(-1)), ['Vulkan0', 'Vulkan1'])
  assert.ok(logs.includes('llama.cpp: AMD Radeon RX 7600 could not start (ggml_vulkan: Error: Shared memory size too small for matrix multiplication.); using Intel(R) Arc(TM) A770 Graphics instead'))
  assert.equal(changed.length, 1)
  // The device stops offering it, and the next stage does not try it again.
  const [left] = (await engine.capabilities()).devices
  assert.equal(left.name, 'Intel(R) Arc(TM) A770 Graphics')
  assert.deepEqual(await kinds(engine), ['gpu:vulkan', 'cpu'])
  await stage.stop()
  const next = await engine.startStage({ budget: 1024 })
  assert.equal((await readRecords(cacheDir, 'fake-rpc.jsonl')).at(-1).argv.at(-1), 'Vulkan1')
  await next.stop()
})

test('a stage on the only GPU, which llama.cpp cannot start on, lends from the CPU', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, logs } = await gpuSetup(t, CARD, { env: { FAKE_RPC_FAIL: 'Vulkan0' } })
  const stage = await engine.startStage({ budget: 1024 })
  const tries = await readRecords(cacheDir, 'fake-rpc.jsonl')
  assert.deepEqual(tries.map((r) => r.argv.at(-1)), ['Vulkan0', 'CPU'])
  // Every Vulkan device failed: hidden as well, where that works.
  assert.equal(tries[1].vulkan, HIDES ? '' : null)
  assert.ok(logs.includes('llama.cpp: AMD Radeon RX 7600 could not start (ggml_vulkan: Error: Shared memory size too small for matrix multiplication.); using the CPU instead'))
  assert.deepEqual(await kinds(engine), ['cpu'])
  await stage.stop()
})

test('a model alone on a GPU llama.cpp cannot start on runs without it', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-gpufail')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [{ id: modelId('a'), path: await scenario(dir, 'a', { gpuFail: 'Vulkan0' }) }]
  const { engine, cacheDir, logs, changed } = await gpuSetup(t, CARD, { models })
  const { deltas } = await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  assert.ok(deltas.length > 0, 'it answered')
  const tries = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.deepEqual(tries.map((r) => flag(r.argv, '--device')), [null, 'none'])
  assert.ok(logs.includes('llama.cpp: AMD Radeon RX 7600 could not start (ggml_vulkan: Error: Shared memory size too small for matrix multiplication.); using the CPU instead'))
  assert.equal(changed.length, 1)
  assert.deepEqual(await kinds(engine), ['cpu'])
})

test('a start that ran out of memory or has a bad model file is not the GPU\'s fault', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-notgpu')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = [
    { id: modelId('a'), path: await scenario(dir, 'a', { gpuOom: 'Vulkan0' }) },
    { id: modelId('b'), path: await scenario(dir, 'b', { failStart: 'invalid magic characters: \'abcd\', expected \'GGUF\'' }) }
  ]
  const { engine, cacheDir, logs, changed } = await gpuSetup(t, CARD, { models })
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 }))))
  await assert.rejects(collect(engine.run(modelId('b'), chat('hello', { max_tokens: 5 }))))
  assert.ok((await readRecords(cacheDir, 'fake-server.jsonl')).every((r) => flag(r.argv, '--device') === null))
  // llama-server's own failure is logged as always; no GPU gave way.
  assert.equal(logs.filter((line) => / instead$/.test(line)).length, 0)
  assert.equal(changed.length, 0)
  assert.deepEqual(await kinds(engine), ['gpu:vulkan', 'cpu'])
})

test('a device list that crashes in Vulkan is asked again without Vulkan', { skip: process.platform === 'win32' ? 'Vulkan is not hidden on Windows' : fakeSkip }, async (t) => {
  const { engine, cacheDir, logs } = await gpuSetup(t, CARD, { env: { FAKE_DEVICES_CRASH: '1' } })
  assert.ok(logs.includes('llama.cpp: its Vulkan driver stopped it while it listed its GPUs; it lists them again without Vulkan'))
  assert.deepEqual(await kinds(engine), ['cpu'])
  await collect(engine.run(modelId('a'), chat('hello', { max_tokens: 5 })))
  const [server] = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(server.vulkan, '')
})

test('close() while a stage server is starting leaves none behind', { skip: fakeSkip }, async (t) => {
  const { engine } = await setup(t)
  await engine.ready()
  // close() lands while the stage's port is being picked.
  const devices = engine._devices.bind(engine)
  let closing = null
  engine._devices = () => devices().then((list) => {
    process.nextTick(() => { closing = engine.close() })
    return list
  })
  const spawn = engine._spawn.bind(engine)
  let late = 0
  engine._spawn = (...args) => {
    if (engine.closed) late++
    return spawn(...args)
  }
  await assert.rejects(engine.startStage(), { code: 'ERR_CLOSED' })
  assert.ok(closing, 'close() came during the start')
  await closing
  assert.equal(late, 0, 'no ggml-rpc-server started after close()')
  assert.equal(engine.children.size, 0)
})

// Two engines that each lend one stage, for a head to use.
async function twoStages (t) {
  const s1 = await setup(t, { models: [] })
  const s2 = await setup(t, { models: [] })
  const a = await s1.engine.startStage()
  const b = await s2.engine.startStage()
  return { s1, s2, a, b, rpc: [`127.0.0.1:${a.port}`, `127.0.0.1:${b.port}`] }
}

test('a pipeline head checks its stages, then runs with the layout', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, events } = await setup(t, { speculative: false })
  const { a, b, rpc } = await twoStages(t)
  const layout = { key: 'session-1', rpc, split: [8, 8, 8], head: 2 }

  const { deltas, final } = await collect(engine.run(modelId('a'), chat('hello'), { layout }))
  assert.deepEqual(deltas.map((d) => d.content).join(''), 'Hello!')
  assert.equal(final.finish_reason, 'stop')
  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  const tail = spawned.argv.slice(spawned.argv.indexOf('--jinja') + 1)
  assert.deepEqual(tail, ['--rpc', layout.rpc.join(','), '--device', 'RPC0,RPC1,MTL0', '-ts', '8,8,9', '-ngl', 'all', '--fit', 'off', '--cache-ram', '0', '--ctx-checkpoints', '0', '--no-cache-idle-slots'])
  // Each stage was asked for its version, then llama-server connected.
  for (const stage of [a, b]) assert.ok(stage.logs().filter((l) => l === 'Accepted client connection').length >= 2)

  // The same session reuses the instance; a local run is another instance.
  await collect(engine.run(modelId('a'), chat('hello'), { layout }))
  await collect(engine.run(modelId('a'), chat('hello')))
  assert.deepEqual(engine.running().map((r) => r.key).sort(), ['local', 'session-1'])

  // Same key, other stages: a new pipeline. The old head lets go of the
  // stages first, or they would not answer the new one.
  const moved = { ...layout, rpc: [layout.rpc[1], layout.rpc[0]] }
  await collect(engine.run(modelId('a'), chat('hello'), { layout: moved }))
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 3)

  await engine.release(modelId('a'), 'session-1')
  assert.deepEqual(engine.running().map((r) => r.key), ['local'])
  assert.ok(events.some((e) => e.key === 'session-1' && e.state === 'stopped'))
})

test('a pipeline head whose llama.cpp reads weight hashes gets them, made once in the background', { skip: fakeSkip }, async (t) => {
  const logs = []
  const { engine, cacheDir, binDir, dir } = await setup(t, { speculative: false, log: (line) => logs.push(line) })
  await fs.writeFile(path.join(binDir, 'libggml-rpc.so'), `rpc code that reads ${HINTS.env}`)
  const weights = path.join(dir, 'weights.gguf')
  await fs.writeFile(weights, buildModel({ blocks: 2, experts: 4 }))
  engine.store.files = (id) => (id === modelId('a') ? [weights] : null)
  const { rpc } = await twoStages(t)
  const layout = { key: 'session-h1', rpc, split: [8, 8, 8], head: 2 }
  // None yet: this head hashes as it loads, and they are made meanwhile.
  await collect(engine.run(modelId('a'), chat('hello'), { layout }))
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl'))[0].hashes, null)
  await until(() => engine.hashing.size === 0)
  const ready = await readyHints([weights], path.join(cacheDir, 'hashes'))
  assert.ok(ready)
  assert.ok(logs.some((l) => /hashed the weights of .* for splits/.test(l)), logs.join('\n'))
  // The next head reads them, and says so.
  await engine.release(modelId('a'), 'session-h1')
  await collect(engine.run(modelId('a'), chat('hello'), { layout: { ...layout, key: 'session-h2' } }))
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).at(-1).hashes, ready)
  assert.ok(logs.some((l) => /as a pipeline head over 2 stage\(s\), weight hashes known/.test(l)))
  // A model that runs alone sends nothing to stages.
  await collect(engine.run(modelId('a'), chat('hello')))
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).at(-1).hashes, null)
})

test('at start, a model too big for the largest graphics card has its weight hashes made ahead', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('engine-ahead')
  t.after(cleanup)
  const big = { id: modelId('b'), path: await scenario(dir, 'b', {}), bytes: 40 * GiB }
  const small = { id: modelId('c'), path: await scenario(dir, 'c', {}), bytes: GiB }
  const card = 'Available devices:\n  CUDA0: NVIDIA GeForce RTX 4090 (24564 MiB, 24000 MiB free)\n'
  const { engine, binDir, cacheDir } = await withEnv('FAKE_DEVICES', card, () => setup(t, { models: [big, small] }))
  await fs.writeFile(path.join(binDir, 'libggml-rpc.so'), HINTS.env)
  const weights = { [big.id]: path.join(dir, 'big.gguf'), [small.id]: path.join(dir, 'small.gguf') }
  for (const file of Object.values(weights)) await fs.writeFile(file, buildModel({ blocks: 2, experts: 4 }))
  engine.store.files = (id) => [weights[id]]
  await engine.ready()
  const hashes = path.join(cacheDir, 'hashes')
  assert.ok(await until(async () => engine.hashing.size === 0 && await readyHints([weights[big.id]], hashes)))
  // One that fits the card runs alone: none for it.
  assert.equal(await readyHints([weights[small.id]], hashes), null)
})

test('a llama.cpp that does not read weight hashes is given none, and none are made', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, dir } = await setup(t, { speculative: false })
  const weights = path.join(dir, 'weights.gguf')
  await fs.writeFile(weights, buildModel({ blocks: 2, experts: 4 }))
  engine.store.files = () => [weights]
  const { rpc } = await twoStages(t)
  await collect(engine.run(modelId('a'), chat('hello'), { layout: { key: 'session-h3', rpc, split: [8, 8, 8], head: 2 } }))
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl'))[0].hashes, null)
  assert.equal(engine.hashing.size, 0)
  await assert.rejects(fs.stat(path.join(cacheDir, 'hashes')), { code: 'ENOENT' })
})

test('a stage that goes away fails the next pipeline run cleanly, and new stages work', { skip: fakeSkip }, async (t) => {
  const { engine, events } = await setup(t)
  const { s1, b, rpc } = await twoStages(t)
  const layout = { key: 'session-4', rpc, split: [8, 8, 8], head: 2 }
  await collect(engine.run(modelId('a'), chat('hello'), { layout }))

  const [{ pid }] = await readRecords(s1.cacheDir, 'fake-rpc.jsonl')
  process.kill(pid, 'SIGKILL')
  await until(() => s1.engine.stage === null)
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout })), (err) => {
    assert.equal(err.code, 'ERR_ENGINE_CRASHED')
    assert.match(err.message, /send failed/)
    return true
  })
  assert.ok(events.some((e) => e.key === 'session-4' && e.state === 'crashed'))
  assert.deepEqual(engine.running(), [])
  // The same stages again: the dead one is found before llama-server starts.
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout })), { code: 'ERR_STAGE_UNREACHABLE' })

  const a2 = await s1.engine.startStage()
  const fresh = { ...layout, rpc: [`127.0.0.1:${a2.port}`, `127.0.0.1:${b.port}`] }
  const { deltas, final } = await collect(engine.run(modelId('a'), chat('hello'), { layout: fresh }))
  assert.equal(deltas.map((d) => d.content).join(''), 'Hello!')
  assert.equal(final.finish_reason, 'stop')
})

test('a stage serving another head is reported, not waited on forever', { skip: fakeSkip }, async (t) => {
  const first = await setup(t)
  const second = await setup(t, { probeTimeout: 300 })
  const { rpc } = await twoStages(t)
  const layout = { key: 'session-5', rpc, split: [8, 8, 8], head: 2 }
  await collect(first.engine.run(modelId('a'), chat('hello'), { layout }))

  const started = Date.now()
  await assert.rejects(collect(second.engine.run(modelId('a'), chat('hello'), { layout })), (err) => {
    assert.equal(err.code, 'ERR_STAGE_UNREACHABLE')
    assert.match(err.message, /did not answer/)
    return true
  })
  assert.ok(Date.now() - started < 3000)
  assert.deepEqual(await readRecords(second.cacheDir, 'fake-server.jsonl'), [])

  // Once the first head lets go, the stages serve the second.
  await first.engine.release(modelId('a'), 'session-5')
  const { final } = await collect(second.engine.run(modelId('a'), chat('hello'), { layout }))
  assert.equal(final.finish_reason, 'stop')
})

test('a release while the head waits on its stages ends the run at once', { skip: fakeSkip }, async (t) => {
  const holder = await setup(t)
  const { engine, cacheDir, events } = await setup(t, { probeTimeout: 5000 })
  const { rpc } = await twoStages(t)
  const layout = { key: 'session-8', rpc, split: [8, 8, 8], head: 2 }
  // Another head holds the stages, so this one's HELLO waits in line.
  await collect(holder.engine.run(modelId('a'), chat('hello'), { layout: { ...layout, key: 'other' } }))
  await engine.ready()
  const run = collect(engine.run(modelId('a'), chat('hello'), { layout }))
  // The instance is there and its probes are out.
  await until(() => engine.running().length === 1)
  await sleep(200)
  const started = Date.now()
  await engine.release(modelId('a'), layout.key)
  // Stopped, not a stage that failed to answer.
  await assert.rejects(run, { code: 'ERR_CLOSED' })
  assert.ok(Date.now() - started < 1000, 'the run did not wait for the probe to time out')
  assert.deepEqual(events.map((e) => e.state), ['starting', 'stopped'])
  assert.deepEqual(await readRecords(cacheDir, 'fake-server.jsonl'), [])
})

test('a run for a model that is not here leaves the loaded one alone', { skip: fakeSkip }, async (t) => {
  const { engine, events } = await setup(t, { maxLoaded: 1 })
  await collect(engine.run(modelId('a'), chat('hello')))
  const [{ pid }] = engine.running()
  await assert.rejects(collect(engine.run(modelId('f'), chat('hello'))), { code: 'ERR_NO_MODEL' })
  await assert.rejects(collect(engine.run(modelId('f'), chat('hello'), { layout: { key: 'session-9', rpc: ['127.0.0.1:2001'], split: [12, 12], head: 1 } })), { code: 'ERR_NO_MODEL' })
  assert.ok(alive(pid), 'the loaded model was not stopped for it')
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('a')])
  assert.deepEqual(events.map((e) => e.state), ['starting', 'ready'])
})

test('a pipeline stage that does not answer fails before llama-server starts', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir, events } = await setup(t)
  const s1 = await setup(t, { models: [] })
  const a = await s1.engine.startStage()
  const gone = await freePort()
  const layout = { key: 'session-2', rpc: [`127.0.0.1:${a.port}`, `127.0.0.1:${gone}`], split: [8, 8, 8], head: 2 }
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout })), (err) => {
    assert.equal(err.code, 'ERR_STAGE_UNREACHABLE')
    assert.match(err.message, /stage 2/)
    return true
  })
  assert.deepEqual(await readRecords(cacheDir, 'fake-server.jsonl'), [])
  assert.deepEqual(events.map((e) => e.state), ['starting', 'crashed'])
  // A layout that does not cover the model is refused the same way.
  const short = { key: 'session-3', rpc: [`127.0.0.1:${a.port}`], split: [8, 8], head: 1 }
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout: short })), { code: 'ERR_BAD_LAYOUT' })
  // One that is malformed never becomes an instance.
  const seen = events.length
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout: { ...short, key: '' } })), { code: 'ERR_BAD_LAYOUT' })
  // 'local' is the key of the instance that runs here alone.
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout: { ...short, key: 'local', split: [12, 12] } })), { code: 'ERR_BAD_LAYOUT' })
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout: { ...short, rpc: ['10.0.0.1:2001'], split: [12, 12] } })), { code: 'ERR_BAD_LAYOUT' })
  assert.equal(events.length, seen)
})

test('a stage on another RPC version is refused before llama-server starts', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t)
  // A stage of another build: its engine checks its own server too, so this
  // one is started by hand.
  const { dir, cleanup } = await tempDir('engine-old-stage')
  t.after(cleanup)
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const port = await freePort()
  const child = spawn(path.join(binDir, 'ggml-rpc-server'), ['-H', '127.0.0.1', '-p', String(port)], { stdio: 'ignore', env: { ...process.env, LLAMA_CACHE: dir, FAKE_RPC_VERSION: '8.1.0' } })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  await until(() => probeRpc(port, { timeout: 500 }).catch(() => null))
  const layout = { key: 'session-6', rpc: [`127.0.0.1:${port}`], split: [12, 12], head: 1 }
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout })), (err) => {
    assert.equal(err.code, 'ERR_ENGINE_MISMATCH')
    assert.match(err.message, /8\.1\.0/)
    return true
  })
  assert.deepEqual(await readRecords(cacheDir, 'fake-server.jsonl'), [])
})

test('a head without a GPU goes first, with the first blocks on its CPU', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', 'Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n', () => setup(t, { speculative: false }))
  const { rpc } = await twoStages(t)
  const caps = await engine.capabilities()
  assert.deepEqual(caps.devices.map((d) => d.kind), ['cpu'])

  // Last in the pipeline needs a GPU to keep the output layer on.
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'), { layout: { key: 'gpu-last', rpc, split: [8, 8, 8], head: 2 } })), { code: 'ERR_BAD_LAYOUT' })
  const { final } = await collect(engine.run(modelId('a'), chat('hello'), { layout: { key: 'cpu-first', rpc, split: [6, 10, 8], head: 0 } }))
  assert.equal(final.finish_reason, 'stop')
  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  const tail = spawned.argv.slice(spawned.argv.indexOf('--jinja') + 1)
  assert.deepEqual(tail, ['--rpc', rpc.join(','), '--device', 'RPC0,RPC1', '-ts', '10,9', '-ngl', '19', '--fit', 'off', '--cache-ram', '0', '--ctx-checkpoints', '0', '--no-cache-idle-slots'])
})

test('verbosity reaches llama-server as -lv', { skip: fakeSkip }, async (t) => {
  const { engine, cacheDir } = await setup(t, { verbosity: 4 })
  await collect(engine.run(modelId('a'), chat('hello')))
  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(spawned.argv[spawned.argv.indexOf('-lv') + 1], '4')
})

// A mixture of experts larger than any machine these tests run on: 64
// blocks of 16 GiB of experts and 16 MiB of the rest, a token reading 1 of
// 64 experts. Only numbers: the fake llama-server never reads a weight.
function hugeMoe (blocks = 64) {
  const experts = 16 * GiB
  const dense = 16 * MiB
  return {
    blockCount: blocks,
    layerBytes: new Array(blocks).fill(dense + experts),
    expertLayerBytes: new Array(blocks).fill(experts),
    activeLayerBytes: new Array(blocks).fill(dense + experts / 64),
    kvBytesPerToken: new Array(blocks).fill(256),
    inputBytes: 64 * MiB,
    outputBytes: 64 * MiB,
    otherBytes: 0,
    vocabSize: 1000,
    totalBytes: blocks * (dense + experts) + 128 * MiB,
    experts: { count: 64, used: 1 }
  }
}

async function moeModels (dir, behaviour = {}) {
  const plan = hugeMoe()
  return [
    { id: modelId('e'), path: await scenario(dir, 'e', { moe: true, ...behaviour }), plan, bytes: plan.totalBytes, blockCount: 64, expertBytes: 64 * 16 * GiB },
    { id: modelId('d'), path: await scenario(dir, 'd', {}) }
  ]
}

test('memory as it is now lists a graphics card again, but not Metal, whose share does not move', { skip: fakeSkip }, async (t) => {
  const card = (free) => `Available devices:\n  CUDA0: NVIDIA GeForce RTX 4070 (12282 MiB, ${free} MiB free)\n`
  const { engine } = await withEnv('FAKE_DEVICES', card(11000), () => setup(t))
  await engine.ready()
  assert.equal((await engine.capabilities()).devices[0].free, 11000 * MiB)
  // A game takes most of the card's memory.
  engine.env.FAKE_DEVICES = card(1500)
  assert.equal((await engine.capabilities()).devices[0].free, 11000 * MiB, 'the first answer is kept')
  assert.equal((await engine.capabilities({ fresh: true })).devices[0].free, 1500 * MiB)
  // And kept from then on, so adverts say so too.
  assert.equal((await engine.capabilities()).devices[0].free, 1500 * MiB)
  // A burst of asks lists the devices once: within 5 seconds the last
  // answer stands.
  engine.env.FAKE_DEVICES = card(9000)
  assert.equal((await engine.capabilities({ fresh: true })).devices[0].free, 1500 * MiB)
  engine.listedAt -= 5000
  assert.equal((await engine.capabilities({ fresh: true })).devices[0].free, 9000 * MiB)

  const mac = await withEnv('FAKE_DEVICES', 'Available devices:\n  MTL0: Apple M5 (25559 MiB, 25558 MiB free)\n', () => setup(t))
  await mac.engine.ready()
  mac.engine.env.FAKE_DEVICES = 'Available devices:\n  MTL0: Apple M5 (25559 MiB, 100 MiB free)\n'
  assert.equal((await mac.engine.capabilities({ fresh: true })).devices[0].free, 25558 * MiB)
})

test('a graphics card that showed memory in use is looked at again while nothing runs here, less often while nothing moves', { skip: fakeSkip }, async (t) => {
  const card = (free) => `Available devices:\n  CUDA0: NVIDIA RTX PRO 6000 Blackwell (97340 MiB, ${free} MiB free)\n`
  // A llama-server killed just before this app started still held its
  // memory when the card was first listed.
  const { engine } = await withEnv('FAKE_DEVICES', card(4300), () => setup(t))
  await engine.ready()
  assert.equal((await engine.capabilities()).devices[0].free, 4300 * MiB)
  engine.env.FAKE_DEVICES = card(96781)
  assert.equal((await engine.capabilities()).devices[0].free, 4300 * MiB, 'the first answer is kept')
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 96781 * MiB, 'and looked at again')
  assert.equal(engine.recheckWait, RECHECK.first)
  // Mostly free now: a game that takes the card is for fresh to see.
  engine.env.FAKE_DEVICES = card(2000)
  engine.listedAt -= RECHECK.most
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 96781 * MiB)
  assert.equal((await engine.capabilities({ fresh: true })).devices[0].free, 2000 * MiB)
  // Held: looked at again after RECHECK.first, then twice as long while
  // nothing moves.
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 2000 * MiB)
  engine.env.FAKE_DEVICES = card(2100)
  engine.listedAt -= RECHECK.first
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 2100 * MiB)
  assert.equal(engine.recheckWait, 2 * RECHECK.first)
  engine.env.FAKE_DEVICES = card(60000)
  engine.listedAt -= RECHECK.first
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 2100 * MiB)
  engine.listedAt -= RECHECK.first
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 60000 * MiB)
  assert.equal(engine.recheckWait, RECHECK.first)
  // Never while a model of its own holds memory there, or is let go.
  engine.env.FAKE_DEVICES = card(96000)
  const leaving = { model: 'x', finished: false }
  engine.stopping.add(leaving)
  engine.listedAt -= RECHECK.most
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 60000 * MiB)
  engine.stopping.delete(leaving)
  assert.equal((await engine.capabilities({ recheck: true })).devices[0].free, 96000 * MiB)
  // Nor Metal, whose share does not move.
  const mac = await withEnv('FAKE_DEVICES', 'Available devices:\n  MTL0: Apple M5 (25559 MiB, 100 MiB free)\n', () => setup(t))
  await mac.engine.ready()
  mac.engine.env.FAKE_DEVICES = 'Available devices:\n  MTL0: Apple M5 (25559 MiB, 25558 MiB free)\n'
  assert.equal((await mac.engine.capabilities({ recheck: true })).devices[0].free, 100 * MiB)
})

const SMALL_GPU = 'Available devices:\n  MTL0: Apple M5 (4096 MiB, 4096 MiB free)\n'
const after = (args, flag) => args.slice(args.indexOf(flag) + 1)

test('experts that do not fit stay pages of the model file, and the disk speed is learned', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-moe')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = await moeModels(dir, { timings: { predicted_n: 64, predicted_per_second: 2 } })
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', SMALL_GPU, () => setup(t, { models, idleSleepSeconds: 0, storeDir: dir, speculative: false }))
  await engine.ready()
  const caps = await engine.capabilities()
  assert.ok(caps.storage.free > 0, 'the free space of the disk the models are on')
  assert.equal(engine.readSpeed, null)
  // What the scheduler works out for this device: the disk holds what its
  // GPU memory and RAM cannot.
  const placed = placeExperts(models[0].plan, { contextLength: 4096, fast: caps.memory.usable, ram: caps.memory.ram, storage: true, gpu: true, cache: !caps.memory.unified })
  assert.equal(placed.ok, true)
  assert.ok(placed.bytes.storage > 0)
  assert.equal(placed.placement.loadMode, 'mmap')
  assert.equal(placed.placement.repack, false)

  const { final } = await collect(engine.run(modelId('e'), chat('hello')))
  assert.equal(final.finish_reason, 'stop')
  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  const want = serverArgs({ model: 'm', port: 1, keyFile: 'k', alias: 'a', blockCount: 64, moe: true, idleSleepSeconds: 0, placement: placed.placement })
  assert.deepEqual(after(spawned.argv, '--jinja'), after(want, '--jinja'))
  assert.ok(spawned.argv.includes('--no-repack'))

  // Tokens came at 2 a second while each read 16 GiB from disk: 500 ms a
  // token, less what the GPU part takes (the M5's 153 GB/s) and RAM's part.
  const rest = placed.active.fast / (caps.compute * 1e6) + placed.active.ram / (40 * 1e6)
  const seen = placed.active.storage / ((500 - rest) * 1e6)
  assert.ok(Math.abs(engine.readSpeed - seen) < 1e-9 * seen, `${engine.readSpeed} against ${seen}`)
  assert.equal((await engine.capabilities()).storage.read, engine.readSpeed)
  const first = engine.readSpeed
  await collect(engine.run(modelId('e'), chat('hello')))
  assert.ok(Math.abs(engine.readSpeed - first) < 1e-9, 'the same speed again moves nothing')
  // Twice as fast next time: the speed moves 30% of the way there.
  await fs.writeFile(models[0].path, JSON.stringify({ moe: true, timings: { predicted_n: 64, predicted_per_second: 4 } }))
  await engine.release(modelId('e'), 'local')
  await collect(engine.run(modelId('e'), chat('hello')))
  const faster = placed.active.storage / ((250 - rest) * 1e6)
  assert.ok(Math.abs(engine.readSpeed - (0.7 * first + 0.3 * faster)) < 1e-9 * faster, String(engine.readSpeed))

  // A dense model next to it starts as it always did.
  await collect(engine.run(modelId('d'), chat('hello')))
  const dense = (await readRecords(cacheDir, 'fake-server.jsonl')).at(-1)
  assert.deepEqual(after(dense.argv, '--jinja'), ['--fit', 'on'])
})

test('experts placed here that do not fit after all: llama.cpp fits the model itself, once', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-moe-oom')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = await moeModels(dir, { oomWhenPlaced: true })
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', SMALL_GPU, () => setup(t, { models, idleSleepSeconds: 0, storeDir: dir, speculative: false }))
  const { final } = await collect(engine.run(modelId('e'), chat('hello')))
  assert.equal(final.finish_reason, 'stop')
  const spawns = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(spawns.length, 2)
  assert.deepEqual(after(spawns[0].argv, '--jinja').slice(0, 4), ['-ngl', 'all', '--fit', 'off'])
  assert.deepEqual(after(spawns[1].argv, '--jinja'), ['--fit', 'on'])
  // Nothing was read from disk as placed, so there is no speed to learn.
  assert.equal(engine.readSpeed, null)
  // Started again, llama.cpp fits it at once: no minute of loading first
  // into memory that runs out.
  await engine.release(modelId('e'), 'local', { now: true })
  await collect(engine.run(modelId('e'), chat('hello')))
  const again = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(again.length, 3)
  assert.deepEqual(after(again[2].argv, '--jinja'), ['--fit', 'on'])
  // A placement the caller gives is not second-guessed: it fails as it is.
  const err = await collect(engine.run(modelId('e'), chat('hello'), { placement: { cpuMoe: 10, loadMode: 'none' } })).then(() => null, (e) => e)
  assert.equal(err?.code, 'ERR_ENGINE_START')
  assert.match(err.message, /out of memory|unable to allocate/)
  assert.equal((await readRecords(cacheDir, 'fake-server.jsonl')).length, 4)
})

test('out of memory with n-gram lookup is the placement\'s doing: llama.cpp fits the model, and it keeps guessing', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-moe-oom-ngram')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = await moeModels(dir, { oomWhenPlaced: true })
  const logs = []
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', SMALL_GPU, () => setup(t, { models, idleSleepSeconds: 0, storeDir: dir, log: (line) => logs.push(line) }))
  const { final } = await collect(engine.run(modelId('e'), chat('hello')))
  assert.equal(final.finish_reason, 'stop')
  const spawns = await readRecords(cacheDir, 'fake-server.jsonl')
  assert.equal(spawns.length, 2)
  assert.ok(spawns[0].argv.includes('ngram-simple'), spawns[0].argv.join(' '))
  const second = after(spawns[1].argv, '--jinja')
  assert.equal(second[second.indexOf('--fit') + 1], 'on', second.join(' '))
  assert.ok(!second.includes('--n-cpu-moe') && second.includes('ngram-simple'), second.join(' '))
  assert.ok(!logs.some((l) => /did not start with/.test(l)), logs.join('\n'))
})

test('for another device, a new llama-server keeps its experts within the memory lent; one running is shared', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-moe-budget')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = await moeModels(dir)
  const dense = placeExperts(models[0].plan, { contextLength: 4096, fast: 0, storage: true }).missing
  // A Mac with room for the whole model, beside the 4 GiB a machine this
  // size keeps for llama.cpp's buffers.
  class Roomy extends LlamaEngine {
    async capabilities (opts) {
      const caps = await super.capabilities(opts)
      return { ...caps, memory: { ...caps.memory, usable: dense + 64 * 16 * GiB + 6 * GiB, ram: 0, unified: true } }
    }
  }
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', SMALL_GPU, () => setup(t, { models, idleSleepSeconds: 0, Engine: Roomy, speculative: false }))
  const spawns = () => readRecords(cacheDir, 'fake-server.jsonl')
  // Lent room for the experts of half the blocks: the others stay pages of
  // the file.
  await collect(engine.run(modelId('e'), chat('hello'), { budget: { memory: dense + 32 * 16 * GiB + GiB, ram: 0 } }))
  const lent = after((await spawns())[0].argv, '--jinja')
  assert.deepEqual(lent.slice(0, 4), ['-ngl', 'all', '--fit', 'off'])
  const moved = Number(lent[lent.indexOf('--n-cpu-moe') + 1])
  assert.ok(moved >= 32 && moved <= 34, lent.join(' '))
  assert.ok(lent.includes('--no-repack'))
  // This device's own request shares it as it runs.
  await collect(engine.run(modelId('e'), chat('hello')))
  assert.equal((await spawns()).length, 1)
  // Started for this device, all of it fits, and llama.cpp fits it as before.
  await engine.release(modelId('e'), 'local', { now: true })
  await collect(engine.run(modelId('e'), chat('hello')))
  assert.deepEqual(after((await spawns())[1].argv, '--jinja'), ['--fit', 'on'])
})

test('beside a discrete GPU the engine gives llama-server a cache it starts with, or none', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-moe-cache')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  // Its experts are 256 MiB each and a token uses one: the fake, like
  // b12063, exits on a cache that cannot hold two.
  const models = await moeModels(dir, { moeCacheMin: 512 })
  const dense = placeExperts(models[0].plan, { contextLength: 4096, fast: 0, storage: true }).missing
  // GPU memory for the dense parts, the experts of `blocks` blocks and
  // `left` MiB more, and RAM for every other block's experts.
  const run = async (blocks, left) => {
    class Discrete extends LlamaEngine {
      async capabilities (opts) {
        const caps = await super.capabilities(opts)
        return { ...caps, memory: { ...caps.memory, usable: dense + blocks * 16 * GiB + left * MiB, ram: 2048 * GiB, unified: false } }
      }
    }
    const { engine, cacheDir } = await withEnv('FAKE_DEVICES', SMALL_GPU, () => setup(t, { models, idleSleepSeconds: 0, Engine: Discrete, speculative: false }))
    const { final } = await collect(engine.run(modelId('e'), chat('hello')))
    assert.equal(final.finish_reason, 'stop')
    const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
    return after(spawned.argv, '--jinja')
  }
  // A GPU this size keeps 4 GiB for llama.cpp's buffers, not the 384 MiB
  // `dense` counts: `more` MiB more.
  assert.equal(reserveFor(dense + 63 * 16 * GiB), 4096 * MiB)
  const more = (4096 * MiB - LAYER_DEFAULTS.reserve) / MiB
  // The first block's experts in RAM and 700 MiB left: 444 MiB once a
  // margin stays free, less than twice the 512 MiB it needs, so no cache.
  assert.deepEqual(await run(63, more + 700), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', '1', '--load-mode', 'none'])
  // 1500 MiB left: a cache of 1244 MiB, of experts it does not repack.
  assert.deepEqual(await run(63, more + 1500), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', '1', '--moe-cache-mib', '1244', '--load-mode', 'none', '--no-repack'])
  // The experts of 62 blocks in RAM: a token reads 15.5 GiB of them, which
  // 1244 MiB cannot hold, so no cache either.
  assert.deepEqual(await run(2, 1500), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', '62', '--load-mode', 'none'])
})

test('a placement given with a run is used as given; another one starts llama-server again', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-place')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const models = await moeModels(dir)
  const { engine, cacheDir } = await setup(t, { models, idleSleepSeconds: 0, speculative: false })
  const spawns = () => readRecords(cacheDir, 'fake-server.jsonl')
  const ram = { cpuMoe: 10, loadMode: 'none' }
  await collect(engine.run(modelId('e'), chat('hello'), { placement: ram }))
  // Left out: whatever runs now. The same one again: no restart either.
  await collect(engine.run(modelId('e'), chat('hello')))
  await collect(engine.run(modelId('e'), chat('hello'), { placement: { ...ram } }))
  assert.equal((await spawns()).length, 1)
  assert.deepEqual(after((await spawns())[0].argv, '--jinja'), ['-ngl', 'all', '--fit', 'off', '--n-cpu-moe', '10', '--load-mode', 'none'])

  await collect(engine.run(modelId('e'), chat('hello'), { placement: { cpuMoe: 'all', moeCacheMiB: 1024, loadMode: 'mmap', repack: false } }))
  assert.equal((await spawns()).length, 2)
  assert.deepEqual(after((await spawns())[1].argv, '--jinja'), ['-ngl', 'all', '--fit', 'off', '--cpu-moe', '--moe-cache-mib', '1024', '--load-mode', 'mmap', '--no-repack'])
  // Its experts are 256 MiB each and a token uses one: llama-server would
  // exit on a cache that cannot hold two.
  await assert.rejects(collect(engine.run(modelId('e'), chat('hello'), { placement: { cpuMoe: 'all', moeCacheMiB: 512, loadMode: 'mmap', repack: false } })), { code: 'ERR_BAD_LAYOUT' })
  assert.equal((await spawns()).length, 2)
  // null: no placement at all, so llama.cpp fits it.
  await collect(engine.run(modelId('e'), chat('hello'), { placement: null }))
  assert.deepEqual(after((await spawns())[2].argv, '--jinja'), ['--fit', 'on'])

  // A bad one fails before anything starts or stops.
  await assert.rejects(collect(engine.run(modelId('e'), chat('hello'), { placement: { cpuMoe: -1 } })), { code: 'ERR_BAD_LAYOUT' })
  await assert.rejects(collect(engine.run(modelId('e'), chat('hello'), { placement: { loadMode: 'fast' } })), { code: 'ERR_BAD_LAYOUT' })
  // A dense model has no experts to cache: llama-server would exit.
  await assert.rejects(collect(engine.run(modelId('d'), chat('hello'), { placement: { cpuMoe: 2, moeCacheMiB: 64 } })), { code: 'ERR_BAD_LAYOUT' })
  assert.equal((await spawns()).length, 3)
  assert.deepEqual(engine.running().map((r) => r.model), [modelId('e')])

  // Nor does it start one on a machine with no GPU to keep a cache on.
  const cpu = await withEnv('FAKE_DEVICES', 'Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n', () => setup(t, { models, idleSleepSeconds: 0 }))
  await assert.rejects(collect(cpu.engine.run(modelId('e'), chat('hello'), { placement: { cpuMoe: 'all', moeCacheMiB: 1024, repack: false } })), { code: 'ERR_BAD_LAYOUT' })
  assert.deepEqual(await readRecords(cpu.cacheDir, 'fake-server.jsonl'), [])
})

test('a pipeline head keeps the experts of its own blocks in CPU memory, and the stages are not told', { skip: fakeSkip }, async (t) => {
  const { dir } = await tempDir('engine-moe-head')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  // Slow enough tokens that a run alone would learn the disk's speed.
  const models = await moeModels(dir, { timings: { predicted_n: 64, predicted_per_second: 2 } })
  const { engine, cacheDir } = await withEnv('FAKE_DEVICES', SMALL_GPU, () => setup(t, { models }))
  const { s1, rpc } = await twoStages(t)
  const layout = { key: 'moe-1', rpc, split: [4, 4, 56], head: 2 }
  const { final } = await collect(engine.run(modelId('e'), chat('hello'), { layout }))
  assert.equal(final.finish_reason, 'stop')
  const [spawned] = await readRecords(cacheDir, 'fake-server.jsonl')
  // None of its 56 blocks' experts fit in 4 GiB: all of them, by name,
  // from block 8 on, as pages of the file. No cache: it would be split over
  // the stages.
  const blocks = Array.from({ length: 56 }, (_, i) => 8 + i).join('|')
  assert.deepEqual(after(spawned.argv, '--no-cache-idle-slots'), ['-ot', `^blk\\.(${blocks})\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU`, '--load-mode', 'mmap', '--no-repack'])
  assert.ok(!spawned.argv.includes('--moe-cache-mib'))
  const [stage] = await readRecords(s1.cacheDir, 'fake-rpc.jsonl')
  assert.ok(!stage.argv.some((a) => /moe|load-mode|repack|^-ot$/.test(a)), stage.argv.join(' '))
  // A pipeline's tokens also wait on the network: no disk speed from them.
  assert.equal(engine.readSpeed, null)
  await engine.release(modelId('e'), 'moe-1')

  // With 40 GiB the experts of its last two blocks fit: the first 54 of its
  // own, blocks 8 to 61, go to CPU memory.
  // A machine whose GPU can take 40 GiB has that much RAM free too.
  const big = await withEnv('FAKE_DEVICES', 'Available devices:\n  MTL0: Apple M5 (40960 MiB, 40960 MiB free)\n', () => setup(t, { models, freeMemory: () => 48 * GiB }))
  await collect(big.engine.run(modelId('e'), chat('hello'), { layout: { ...layout, key: 'moe-2' } }))
  const [two] = await readRecords(big.cacheDir, 'fake-server.jsonl')
  const some = Array.from({ length: 54 }, (_, i) => 8 + i).join('|')
  assert.equal(two.argv[two.argv.indexOf('-ot') + 1], `^blk\\.(${some})\\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU`)
})

test('ready() stops processes a crashed run left behind', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('engine-sweep')
  t.after(cleanup)
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const cacheDir = path.join(dir, 'cache')
  await fs.mkdir(path.join(cacheDir, 'run'), { recursive: true })
  // A real left-behind fake rpc-server, recorded by an owner that is gone.
  const port = await freePort()
  const child = spawn(path.join(binDir, 'ggml-rpc-server'), ['-H', '127.0.0.1', '-p', String(port)], { stdio: 'ignore', env: { ...process.env, LLAMA_CACHE: cacheDir } })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  await until(() => probeRpc(port, { timeout: 500 }).catch(() => null))
  const owner = await deadPid()
  await fs.writeFile(path.join(cacheDir, 'run', `${owner}-0badc0de.json`), JSON.stringify({ owner, children: [{ pid: child.pid, bin: path.join(binDir, 'ggml-rpc-server') }] }))
  await fs.writeFile(path.join(cacheDir, 'run', `${owner}-0badc0de-1.key`), 'old key\n')

  const engine = new LlamaEngine({ binDir, cacheDir, store: fakeStore([]) })
  t.after(() => engine.close())
  await engine.ready()
  // The fake runs as node, so the program check only passes where the
  // wrapper script itself is what ps reports. Either way the files go.
  const command = await commandPath(child.pid)
  if (command && (await fs.realpath(command)) === (await fs.realpath(path.join(binDir, 'ggml-rpc-server')))) {
    assert.deepEqual(engine.swept, [child.pid])
  } else {
    assert.deepEqual(engine.swept, [], 'a process running another program is never killed')
  }
  assert.deepEqual(await fs.readdir(path.join(cacheDir, 'run')), [])
})

test('ready() without llama.cpp says so, and can be tried again', async (t) => {
  const { dir, cleanup } = await tempDir('engine-missing')
  t.after(cleanup)
  const engine = new LlamaEngine({ binDir: path.join(dir, 'nothing-here'), cacheDir: path.join(dir, 'cache'), store: fakeStore([]) })
  t.after(() => engine.close())
  await assert.rejects(engine.ready(), { code: 'ERR_NO_ENGINE' })
  assert.equal(engine.info(), null)
  await assert.rejects(collect(engine.run(modelId('a'), chat('hello'))), { code: 'ERR_NO_ENGINE' })
  // Unpacked later: the next call finds it.
  if (posix) {
    await fakeLlama(path.join(dir, 'nothing-here'))
    await engine.ready()
    assert.equal(engine.info().build, LLAMA_BUILD)
  }
})

test('an engine error says the first line, short, never the request it quotes', () => {
  const quoted = 'You write the document the user asks for.\\n\\nThe user\'s recent activity: my dog is called Biscuit'
  const parse = engineError({ code: 500, type: 'server_error', message: `[json.exception.parse_error.101] parse error at line 1, column 1694: syntax error while parsing value - invalid string: surrogate U+D800..U+DBFF must be followed by U+DC00..U+DFFF; last read: '"${quoted}` }, 500)
  assert.equal(parse.code, 'ERR_ENGINE')
  assert.equal(parse.status, 500)
  assert.match(parse.message, /^\[json\.exception\.parse_error\.101\] parse error at line 1/)
  assert.doesNotMatch(parse.message, /Biscuit|last read|You write/)
  assert.ok(parse.message.length <= 300)
  const long = engineError('x'.repeat(5000))
  assert.equal(long.message.length, 300)
  assert.ok(long.message.endsWith('...'))
  assert.equal(engineError('first line\nsecond line').message, 'first line')
  // Too much to read keeps its words: they say how many tokens fit.
  const context = engineError({ type: 'exceed_context_size_error', message: 'request (9000 tokens) exceeds the available context size (8192 tokens)', n_prompt_tokens: 9000, n_ctx: 8192 }, 400)
  assert.equal(context.code, 'ERR_CONTEXT')
  assert.equal(context.message, 'request (9000 tokens) exceeds the available context size (8192 tokens)')
})
