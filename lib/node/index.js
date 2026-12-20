// Everything a Node app needs to run a full mesh node: the llama.cpp engine,
// the model store, the local HTTP API, file storage and TCP tunnels.

import path from 'node:path'
import fs from 'node:fs/promises'
import { Mesh } from '../mesh.js'
import { LlamaEngine } from './llama/engine.js'
import { ensureLlama, findLlama, LLAMA_BUILD, LLAMA_RPC, ASSETS } from './llama/binaries.js'
import { ModelStore, listUnfinished, discardUnfinished } from './models/store.js'
import { HFClient, groupFiles, pickProjector } from './models/hf.js'
import { FileStorage } from './storage.js'
import { tcpTransport, makeTcpTransport, logRefusals } from './tunnel.js'
import { cleanEnv } from './system.js'
import { createServer as createHttpServer } from './http.js'
import { projectorNeed } from '../layers.js'

export {
  LlamaEngine,
  ModelStore,
  listUnfinished,
  discardUnfinished,
  HFClient,
  groupFiles,
  pickProjector,
  projectorNeed,
  FileStorage,
  tcpTransport,
  makeTcpTransport,
  cleanEnv,
  createHttpServer,
  ensureLlama,
  findLlama,
  LLAMA_BUILD,
  LLAMA_RPC,
  ASSETS
}

export const DEFAULT_PORT = 11435

// A ready node in one call.
//
// dir:      where keys, models and caches live
// storage:  optional storage adapter for keys and meshes (default: files in dir)
// llama:    { binDir, contextLength, parallel, maxLoaded, watchdog, speculative, rpcCache,
//           passEnv } (binDir null downloads the pinned build; speculative: guessing
//           tokens ahead, on by default, see lib/guesses.js; rpcCache: how much is kept
//           of the weights other devices sent, see RPC_CACHE in llama/engine.js;
//           passEnv: names of environment variables llama.cpp gets though they
//           read like a secret's, see cleanEnv in system.js)
// http:     { port, origins, apiKey } or false for no local API
// log:      log(line), for the engine, the model store, the local API and the
//           mesh (how the person's devices are reached, and what it relays)
// Everything else goes to the Mesh: name, app, lan, bootstrap, share, public,
// scheduler, trust, limits, relay. A node relays for the person's other
// devices when relay is left out or true: Node runs on desktops and laptops.
export async function createNodeMesh ({ dir, storage = null, llama = {}, http = {}, hf = {}, log = null, ...meshOptions } = {}) {
  if (!dir) throw new TypeError('createNodeMesh needs a dir')
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })

  const hfClient = new HFClient(hf)
  const store = new ModelStore({ dir: path.join(dir, 'models'), hf: hfClient, log })
  await store.ready()

  const engine = new LlamaEngine({
    binDir: llama.binDir ?? null,
    cacheDir: path.join(dir, 'cache'),
    store,
    contextLength: llama.contextLength,
    parallel: llama.parallel,
    maxLoaded: llama.maxLoaded,
    watchdog: llama.watchdog,
    ...(llama.rpcCache !== undefined ? { rpcCache: llama.rpcCache } : {}),
    ...(llama.passEnv !== undefined ? { passEnv: llama.passEnv } : {}),
    ...(llama.speculative !== undefined ? { speculative: llama.speculative } : {}),
    log
  })

  const mesh = new Mesh({
    storage: storage || new FileStorage(path.join(dir, 'state')),
    engine,
    transport: typeof log === 'function' ? makeTcpTransport({ onRefused: logRefusals(log) }) : tcpTransport,
    ...meshOptions,
    // Left out, it relays. Only true turns it on otherwise.
    relay: meshOptions.relay === undefined || meshOptions.relay === true,
    ...(typeof log === 'function' ? { log } : {})
  })

  const node = { mesh, engine, store, hf: hfClient, server: null }
  try {
    await engine.ready()
    await mesh.ready()
    followStore(store, { engine, mesh })
    if (http !== false) {
      node.server = await createHttpServer(mesh, {
        port: http.port ?? DEFAULT_PORT,
        origins: http.origins,
        apiKey: http.apiKey,
        contextLength: llama.contextLength,
        log
      })
    }
  } catch (err) {
    await closeNode(node)
    throw err
  }
  node.close = () => closeNode(node)
  return node
}

// The mesh and the engine follow the store: a model added or removed is
// advertised straight away, and a removed one stops running, so its deleted
// files no longer take disk space (an open file keeps its space).
export function followStore (store, { engine, mesh }) {
  const changed = () => mesh._broadcastSoon?.()
  store.on('added', changed)
  store.on('removed', (entry) => {
    changed()
    if (typeof entry?.id === 'string') Promise.resolve(engine.forget?.(entry.id)).catch(() => {})
  })
}

async function closeNode (node) {
  await node.server?.close().catch(() => {})
  await node.mesh?.close().catch(() => {})
  await node.engine?.close().catch(() => {})
}
