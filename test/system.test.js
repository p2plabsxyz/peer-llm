import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseDevices, describeSystem, usableMemory, restMemory, pickGpu, listDevices, probeSystem, ramForExperts, isIntegrated, readSpeed, diskFree } from '../lib/node/system.js'
import { estimateCompute } from '../lib/capabilities.js'
import { tempDir, fakeLlama } from './helpers/engine-fixture.js'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const fakeSkip = process.platform === 'win32' ? 'the fake llama-server is a shell script' : false

test('parseDevices keeps accelerators and skips CPU, BLAS, RPC and software drivers', () => {
  const out = parseDevices([
    'Available devices:',
    '  MTL0: Apple M5 (25559 MiB, 25558 MiB free)',
    '  BLAS: Accelerate (0 MiB, 0 MiB free)',
    '  CUDA0: NVIDIA GeForce RTX 4090 (Laptop GPU) (24080 MiB, 23000 MiB free)',
    '  Vulkan0: llvmpipe (LLVM 15.0.7, 256 bits) (32000 MiB, 32000 MiB free)',
    '  Vulkan1: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)',
    '  RPC0: 127.0.0.1:51052 (25559 MiB, 25558 MiB free)',
    '  CPU: Apple M5 (32768 MiB, 32768 MiB free)',
    '  CANN0: Ascend 910B (65536 MiB, 60000 MiB free)',
    'garbage line',
    '  ROCm0: gfx1100 (oops)'
  ].join('\n'))
  assert.deepEqual(out.map((d) => [d.id, d.kind, d.api, d.name]), [
    ['MTL0', 'gpu', 'metal', 'Apple M5'],
    ['CUDA0', 'gpu', 'cuda', 'NVIDIA GeForce RTX 4090 (Laptop GPU)'],
    ['Vulkan1', 'gpu', 'vulkan', 'AMD Radeon RX 7900 XTX'],
    ['CANN0', 'npu', 'cann', 'Ascend 910B']
  ])
  assert.equal(out[0].memory, 25559 * MiB)
  assert.equal(out[0].free, 25558 * MiB)
  assert.deepEqual(parseDevices(''), [])
  assert.deepEqual(parseDevices(null), [])
  // Windows line endings, and a driver that says more is free than there is.
  assert.deepEqual(parseDevices('  Vulkan0: Intel(R) Arc(TM) A770 Graphics (16032 MiB, 99999 MiB free)\r\n'), [
    { id: 'Vulkan0', kind: 'gpu', api: 'vulkan', name: 'Intel(R) Arc(TM) A770 Graphics', memory: 16032 * MiB, free: 16032 * MiB }
  ])
})

test('usable memory: unified pool, discrete GPU, CPU only', () => {
  const gpu = { kind: 'gpu', api: 'metal', name: 'Apple M5', memory: 25559 * MiB, free: 25558 * MiB }
  // Unified: the GPU's share less min(2 GiB, 15%), with 28 GiB of RAM free.
  assert.equal(usableMemory({ unified: true, gpu, free: 28 * GiB }), Math.floor(25558 * MiB - 2 * GiB))
  // With other apps using the RAM, only what is free: the GPU's share alone
  // would promise memory the machine does not have.
  assert.equal(usableMemory({ unified: true, gpu, free: 10 * GiB }), Math.floor(10 * GiB - 1.5 * GiB))
  // What it holds when not busy: the GPU's share, whatever is free now.
  assert.equal(restMemory({ unified: true, gpu, free: 10 * GiB }), Math.floor(25558 * MiB - 2 * GiB))
  assert.equal(restMemory({ unified: false, gpu: { ...gpu, api: 'cuda', free: 20 * GiB }, free: 60 * GiB }), 20 * GiB)
  assert.equal(restMemory({ free: 10 * GiB }), Math.floor(10 * GiB * 0.85))
  // An 8 GB Mac with 3.5 GiB free keeps at least 1 GiB for itself.
  assert.equal(usableMemory({ unified: true, gpu: { ...gpu, free: 5.3 * GiB }, free: 3.5 * GiB }), Math.floor(2.5 * GiB))
  const small = { ...gpu, free: 8 * GiB }
  // Free RAM not known: the GPU's share.
  assert.equal(usableMemory({ unified: true, gpu: small, free: 0 }), Math.floor(8 * GiB * 0.85))
  // Discrete: that GPU's memory, nothing from RAM.
  assert.equal(usableMemory({ unified: false, gpu: { ...gpu, api: 'cuda', free: 20 * GiB }, free: 60 * GiB }), 20 * GiB)
  // CPU only: free RAM less the margin, at least 1 GiB.
  assert.equal(usableMemory({ free: 4 * GiB }), 3 * GiB)
  assert.equal(usableMemory({ free: 10 * GiB }), Math.floor(10 * GiB * 0.85))
  assert.equal(usableMemory({ free: 0.5 * GiB }), 0)
  assert.equal(usableMemory({ free: 0 }), 0)
  assert.equal(usableMemory(), 0)
  assert.equal(pickGpu([{ kind: 'gpu', free: 1 }, { kind: 'gpu', free: 10 }], 5).free, 10)
  assert.equal(pickGpu([{ kind: 'gpu', free: 1 }, { kind: 'gpu', free: 2 }], 5).free, 1, 'none has room: the first one')
  assert.equal(pickGpu([{ kind: 'gpu', free: 1 }, { kind: 'npu', free: 10 }], 5).free, 1)
  assert.equal(pickGpu([{ kind: 'npu', free: 10 }]), null)
  assert.equal(pickGpu(null), null)
})

test('describeSystem gives the capabilities shape', () => {
  const gpus = [{ id: 'MTL0', kind: 'gpu', api: 'metal', name: 'Apple M5', memory: 25559 * MiB, free: 25558 * MiB }]
  const mac = describeSystem({ gpus, active: 1, queued: 2, platform: 'darwin', arch: 'arm64', total: 32 * GiB, free: 12 * GiB, cpu: 'Apple M5', load: 0.25 })
  assert.deepEqual(mac, {
    platform: 'darwin-arm64',
    // One pool: no RAM beside it for experts.
    // 12 GiB free of 32: the pool is what is free, not the GPU's 25 GiB share.
    // Not busy, the share is what a model can count on.
    memory: { total: 32 * GiB, free: 12 * GiB, usable: Math.floor(12 * GiB * 0.85), rest: Math.floor(25558 * MiB - 2 * GiB), unified: true, ram: 0 },
    devices: [
      { kind: 'gpu', api: 'metal', name: 'Apple M5', memory: 25559 * MiB, free: 25558 * MiB },
      { kind: 'cpu', api: 'cpu', name: 'Apple M5', memory: 32 * GiB, free: 12 * GiB }
    ],
    compute: 153,
    // The disk: nothing known free, and the first guess at its speed.
    storage: { free: 0, read: 2 },
    load: { utilization: 0.25, active: 1, queued: 2 }
  })
  assert.equal(mac.compute, estimateCompute(mac.devices))
  const box = describeSystem({ platform: 'linux', arch: 'x64', total: 16 * GiB, free: 8 * GiB, cpu: 'Ryzen', load: 3 })
  assert.equal(box.memory.unified, false)
  assert.equal(box.memory.usable, Math.floor(8 * GiB * 0.85))
  assert.equal(box.compute, 40)
  // More runnable work than cores is still a full machine.
  assert.equal(box.load.utilization, 1)
  assert.equal(describeSystem({ load: NaN }).load.utilization, 0)
  // An Intel Mac with an AMD GPU does not share memory with it.
  assert.equal(describeSystem({ platform: 'darwin', arch: 'x64', gpus: [{ ...gpus[0], name: 'AMD Radeon Pro 5500M' }] }).memory.unified, false)
  const now = describeSystem()
  assert.equal(now.platform, `${process.platform}-${process.arch}`)
  assert.ok(now.memory.total > 0 && now.memory.free > 0 && now.memory.free <= now.memory.total)
  assert.ok(now.load.utilization >= 0 && now.load.utilization <= 1)
  assert.deepEqual(now.devices.map((d) => d.kind), ['cpu'])
})

test('listDevices asks llama-server once, until a refresh', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('system')
  t.after(cleanup)
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const server = path.join(binDir, 'llama-server')
  const env = (devices) => ({ ...process.env, LLAMA_CACHE: dir, FAKE_DEVICES: devices })
  const first = await listDevices(server, { env: env('  CUDA0: NVIDIA RTX A2000 (6144 MiB, 6000 MiB free)\n') })
  assert.deepEqual(first, [{ id: 'CUDA0', kind: 'gpu', api: 'cuda', name: 'NVIDIA RTX A2000', memory: 6144 * MiB, free: 6000 * MiB }])
  // Kept: the slow probe runs once.
  assert.equal(await listDevices(server, { env: env('') }), first)
  const fresh = await listDevices(server, { env: env('  Vulkan0: AMD Radeon 780M (8192 MiB, 8000 MiB free)\n'), refresh: true })
  assert.deepEqual(fresh.map((d) => d.id), ['Vulkan0'])
  assert.equal(await listDevices(server), fresh)
  // A program that cannot run leaves the CPU.
  assert.deepEqual(await listDevices(path.join(dir, 'missing-llama-server')), [])
  assert.deepEqual(await listDevices(null), [])
})

test('a device probe that failed is asked again later, one that worked is kept', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('system-retry')
  t.after(cleanup)
  // Fails the first time (a backend that would not start), then works.
  const server = path.join(dir, 'llama-server')
  await fs.writeFile(server, [
    '#!/bin/sh',
    'if [ -f "$0.ran" ]; then printf \'Available devices:\\n  MTL0: Apple M5 (25559 MiB, 25558 MiB free)\\n\'; exit 0; fi',
    ': > "$0.ran"',
    'echo "ggml_metal_init: error: could not start" >&2',
    'exit 1',
    ''
  ].join('\n'), { mode: 0o755 })
  assert.deepEqual(await listDevices(server), [])
  // Not again at once: a failing program is not run on every call.
  assert.deepEqual(await listDevices(server), [])
  assert.deepEqual((await listDevices(server, { retry: 0 })).map((d) => d.id), ['MTL0'])
  const kept = await listDevices(server, { retry: 0 })
  assert.equal(await listDevices(server), kept)
})

test('probeSystem describes this machine', { skip: fakeSkip }, async (t) => {
  const { dir, cleanup } = await tempDir('system-probe')
  t.after(cleanup)
  const binDir = await fakeLlama(path.join(dir, 'bin'))
  const caps = await probeSystem({ server: path.join(binDir, 'llama-server'), env: { ...process.env, LLAMA_CACHE: dir }, active: 2, queued: 1 })
  assert.equal(caps.platform, `${process.platform}-${process.arch}`)
  assert.deepEqual(caps.devices.map((d) => [d.kind, d.api]), [['gpu', 'metal'], ['cpu', 'cpu']])
  assert.equal(caps.load.active, 2)
  assert.equal(caps.load.queued, 1)
  const bare = await probeSystem()
  assert.deepEqual(bare.devices.map((d) => d.kind), ['cpu'])
  assert.equal(bare.memory.usable, usableMemory({ free: bare.memory.free }))
})

test('RAM for experts: beside a GPU with memory of its own, and past the GPU share of a unified pool', () => {
  const free = 60 * GiB
  const rtx = { kind: 'gpu', api: 'cuda', name: 'NVIDIA GeForce RTX 4060', memory: 8 * GiB, free: 7.5 * GiB }
  // A discrete GPU: free RAM less the margin kept for everything else.
  assert.equal(ramForExperts({ unified: false, gpu: rtx, free }), Math.floor(free - 2 * GiB))
  assert.equal(ramForExperts({ unified: false, gpu: rtx, free: 4 * GiB }), 3 * GiB)
  // A 32 GB Mac: macOS lets the GPU use 25 GiB; with 28 GiB free, the 3 GiB
  // past that share less the margin hold experts, so a model a little larger
  // than the GPU share runs here in memory.
  const m5 = { kind: 'gpu', api: 'metal', name: 'Apple M5', memory: 25 * GiB, free: 25 * GiB }
  assert.equal(ramForExperts({ unified: true, gpu: m5, free: 28 * GiB }), Math.floor(28 * GiB - 2 * GiB - (25 * GiB - 2 * GiB)))
  // Busy: no RAM past the GPU share is free, and the pool itself is smaller.
  assert.equal(ramForExperts({ unified: true, gpu: m5, free: 13 * GiB }), 0)
  assert.equal(ramForExperts({ unified: true, gpu: m5, free: 0 }), 0)
  // A GPU in the processor, or no GPU: the RAM is counted already.
  assert.equal(ramForExperts({ unified: false, gpu: { ...rtx, api: 'vulkan', name: 'AMD Radeon 780M Graphics' }, free }), 0)
  assert.equal(ramForExperts({ unified: false, gpu: null, free }), 0)
  assert.equal(ramForExperts(), 0)
  for (const name of ['Intel(R) UHD Graphics 770', 'Intel(R) Iris(R) Xe Graphics', 'Intel(R) Graphics', 'Intel(R) HD Graphics 620', 'Intel(R) Arc(TM) Graphics', 'Intel(R) Arc(TM) 140V GPU (16GB)', 'AMD Radeon(TM) Graphics', 'AMD Radeon 780M', 'AMD Radeon 8060S Graphics', 'AMD Radeon Vega 8 Graphics', 'Qualcomm(R) Adreno(TM) X1-85 GPU', 'Mali-G720', 'Orin', 'NVIDIA GB10']) {
    assert.equal(isIntegrated({ name }), true, name)
  }
  for (const name of ['NVIDIA GeForce RTX 4090', 'AMD Radeon RX 7900 XTX', 'AMD Radeon Pro 5500M', 'Intel(R) Arc(TM) A770 Graphics', 'AMD Radeon RX Vega 64', 'Tesla T4', '']) {
    assert.equal(isIntegrated({ name }), false, name)
  }
  assert.equal(isIntegrated(null), false)
  // In the capabilities of a PC with a discrete GPU.
  const pc = describeSystem({ gpus: [{ id: 'CUDA0', ...rtx }], platform: 'linux', arch: 'x64', total: 64 * GiB, free, cpu: 'Ryzen 7', load: 0 })
  assert.equal(pc.memory.unified, false)
  assert.equal(pc.memory.usable, 7.5 * GiB)
  assert.equal(pc.memory.ram, Math.floor(free - 2 * GiB))
  assert.equal(describeSystem({ platform: 'linux', arch: 'x64', total: 64 * GiB, free }).memory.ram, 0)
})

test('the disk: a first guess at its speed per platform, then what runs measured', async (t) => {
  assert.equal(readSpeed({ platform: 'darwin', arch: 'arm64' }), 2)
  assert.equal(readSpeed({ platform: 'darwin', arch: 'x64' }), 1)
  assert.equal(readSpeed({ platform: 'linux', arch: 'x64' }), 1)
  assert.equal(readSpeed({ platform: 'win32', arch: 'x64' }), 1)
  assert.equal(readSpeed({ platform: 'freebsd', arch: 'x64' }), 0.5)
  assert.ok(readSpeed() > 0)
  const box = (storage) => describeSystem({ platform: 'linux', arch: 'x64', total: GiB, free: GiB, storage }).storage
  assert.deepEqual(box(), { free: 0, read: 1 })
  assert.deepEqual(box({ free: 512.9 * GiB, read: 3.25 }), { free: Math.floor(512.9 * GiB), read: 3.25 })
  for (const v of [0, -1, NaN, '3', null]) assert.deepEqual(box({ free: v, read: v }), { free: 0, read: 1 }, String(v))
  // Free bytes from the file system, and nothing when it cannot be asked.
  const { dir, cleanup } = await tempDir('system-disk')
  t.after(cleanup)
  assert.ok(await diskFree(dir) > 0)
  assert.equal(await diskFree(dir, async () => ({ bavail: 10, bsize: 4096 })), 40960)
  assert.equal(await diskFree(dir, async () => ({ bavail: 10, frsize: 512, bsize: 4096 })), 5120)
  assert.equal(await diskFree(dir, async () => { throw new Error('EPERM') }), 0)
  assert.equal(await diskFree(path.join(dir, 'missing')), 0)
  assert.equal(await diskFree(null), 0)
  // probeSystem asks for the disk the models are on.
  assert.ok((await probeSystem({ dir })).storage.free > 0)
  assert.equal((await probeSystem()).storage.free, 0)
})
