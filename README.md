<h1 align="center">ai-mesh</h1>

<p align="center">Pool your devices into one AI computer.</p>

ai-mesh runs large language models across the computers you already own. Each
device says what it can do, and every request is scheduled onto the smallest
set of devices that can run it: one machine when it can hold the model, or
several when the model is too big for any one of them. Devices find each other
over [Hyperswarm](https://github.com/holepunchto/hyperswarm) on the internet,
and over [hyperdht-mdns](https://github.com/p2plabsxyz/hyperdht-mdns) on the
local network when LAN discovery is on (the CLI turns it on), so a home mesh
keeps working with the internet down.

Models run on [llama.cpp](https://github.com/ggml-org/llama.cpp). A model that
does not fit on one device is split by layers with llama.cpp's RPC backend,
tunnelled over the mesh's encrypted connections. A node on Node.js also serves
an OpenAI- and Ollama-compatible API on `http://127.0.0.1:11435`, so VS Code,
Continue, Open WebUI or any app that talks to Ollama can use the whole mesh.

ai-mesh is the prototype of the paper
[A Peer-to-Peer Global AI Computer](paper/paper.md). It is built into
[PeerSky](https://github.com/p2plabsxyz/peersky-browser), and it runs on its
own on any computer with Node.js 20 or later: macOS, Linux or Windows, on x64
or arm64.

## Quick start

```sh
npx @p2plabs/ai-mesh models pull ggml-org/Qwen3.5-0.8B-GGUF Q4_0
npx @p2plabs/ai-mesh create "Home"
npx @p2plabs/ai-mesh serve
```

`create` prints a code. On every other device:

```sh
npx @p2plabs/ai-mesh join <code>
npx @p2plabs/ai-mesh serve
```

Then point any OpenAI or Ollama client at the local API of any of them:

```sh
curl http://127.0.0.1:11435/v1/chat/completions \
  -d '{"messages":[{"role":"user","content":"Hello"}]}'
```

The first `serve` downloads the pinned llama.cpp build for the platform
(12 to 38 MB) and checks it against its SHA-256. Models come from Hugging
Face and are checked against the SHA-256 the Hub lists for each file. Every
command and option is in [docs/cli.md](docs/cli.md).

## How a request runs

1. **Discovery.** Devices of a private mesh share a 32-byte secret. The swarm
   topic and the membership proofs are derived from it, so only devices with
   the code find and accept each other. On the local network, discovery goes
   through mDNS and a LAN-only DHT; nothing about the mesh is in the mDNS
   records.
2. **Capabilities.** Every device advertises its memory, accelerators, the
   models it holds, how busy it is and what it lends. Every device measures
   round trips and delivery to its peers.
3. **Scheduling.** The scheduler (Algorithm 1 in the paper) filters devices on
   latency and trust, ranks them, and grows the smallest Execution Graph that
   has the memory and compute the request needs, minimising
   `compute + λ·communication − α·reliability − β·trust`. With model `auto`
   the mesh also picks the model: the smallest one that is up to the
   request, judged from its text.
4. **Execution.** One device runs the whole model when it can (*delegate*).
   Otherwise a device that holds the model file becomes the head of a
   *pipeline*: it runs `llama-server`, the others run llama.cpp's RPC server,
   and each holds a contiguous range of layers sized by the bytes it can lend.
   A pipeline stays up between requests, and later requests for its model
   use it again rather than load its layers anew. A mixture of experts that
   does not fit keeps some of its experts in RAM, or reads them from the
   model file on disk when nothing in memory can run it.
5. **Streaming.** Tokens stream back to the requester. Requests can be
   cancelled; a device that fails before the first token is left out and the
   request goes to the next best plan. One that fails part way hands the
   answer to another device, which carries it on from where it stopped. A
   device that failed sits out of plans for a minute, longer if it fails
   again.

## Use it from code

```js
import { createNodeMesh } from '@p2plabs/ai-mesh/node'

const node = await createNodeMesh({ dir: './mesh-data', name: 'Studio' })
if (node.store.list().length === 0) {
  await node.store.add({ repo: 'ggml-org/Qwen3.5-0.8B-GGUF', quant: 'Q4_0' })
}

let route = null
for await (const event of node.mesh.chat({ messages: [{ role: 'user', content: 'Name three colours.' }] })) {
  if (event.route) route = event.route
  process.stdout.write(event.delta.content || '')
}
console.log(`\n(${route.mode} on ${route.executorName})`)
await node.close()
```

Pass `model: 'auto'` to let the mesh pick the model for each request. The
core (`@p2plabs/ai-mesh`) has no Node-only dependencies and runs in
[Bare](https://github.com/holepunchto/bare), which is how PeerSky's phone app
joins a mesh. `@p2plabs/ai-mesh/node` adds the llama.cpp engine, the model
store, the local API, file storage and TCP tunnels. The whole API is in
[docs/sdk.md](docs/sdk.md).

| Module | Role |
| --- | --- |
| `lib/mesh.js` | The `Mesh` that ties the others together |
| `lib/peer-manager.js` | Resource Graph: connections, hello, adverts, liveness |
| `lib/capabilities.js` | Capability Graph: advert validation, compute estimates |
| `lib/scheduler.js` | Execution Graph construction and cost (Algorithm 1) |
| `lib/layers.js` | Byte-aware layer assignment, and where a mixture of experts keeps its experts |
| `lib/complexity.js`, `lib/routing.js` | Model `auto`: how hard a request looks, and the model that runs it |
| `lib/router.js` | Delegated requests and the stage chain for partial backends |
| `lib/pipeline.js` | llama.cpp RPC sessions and tunnels |
| `lib/gguf.js` | GGUF header reader and layer plans |
| `lib/protocol.js`, `lib/secret.js` | Frames, keys, invite codes, membership proofs |
| `lib/body.js` | The fields a request may carry to another device |
| `lib/trust.js` | Reputation of public peers |
| `lib/storage.js` | In-memory storage for keys and meshes |
| `lib/node/` | llama.cpp engine, model store, local API, file storage, tunnels |
| `bin/ai-mesh.js` | The command line |

## Docs

| Doc | What is in it |
| --- | --- |
| [docs/cli.md](docs/cli.md) | Every command and option |
| [docs/sdk.md](docs/sdk.md) | `createNodeMesh`, `Mesh`, requests, events, failures mid-answer, model `auto`, models bigger than memory, engines |
| [docs/local-api.md](docs/local-api.md) | The OpenAI and Ollama API, and how editors and apps use it |
| [docs/protocol.md](docs/protocol.md) | What nodes say to each other, for other implementations |
| [docs/security.md](docs/security.md) | What is protected and what is not |
| [docs/benchmarks.md](docs/benchmarks.md) | What `bench/` measures and how to run it |
| [CHANGELOG.md](CHANGELOG.md) | Releases |

## Security

- **Private meshes** are closed groups. The code is the secret: whoever has it
  can join, and every member is trusted fully. Each connection proves
  membership with a token bound to that connection's Noise handshake, so a
  proof cannot be replayed or reflected, and each device signs its node key
  into the same handshake.
- **Splitting a model** runs llama.cpp's RPC server, which trusts whoever
  drives it. It listens on loopback only, is reached over the mesh only
  through the encrypted tunnel, and only for peers of a private mesh. Public
  peers can never use a device's memory this way.
- **The public mesh** is off by default. A request sent to it is read by the
  stranger's device that runs it, and nothing proves the answer was computed
  honestly (paper Section 13.4). Public requests to this device run on this
  device alone, with smaller limits.
- **Requests** from other devices pass an allowlist of OpenAI fields with size
  limits: no file paths, server options or URLs reach llama.cpp.
- **The local API** listens on loopback only, checks the `Host` header against
  DNS rebinding and refuses browser origins that are not local. An API key
  can be required.
- **llama.cpp's own server** listens on a random loopback port behind a random
  API key read from a file, so web pages and other users cannot use it
  directly.

The details, and what is not protected, are in
[docs/security.md](docs/security.md).

## Limits

- The head of a pipeline needs the whole model file on disk. The other
  devices receive their layers from it, and keep the large tensors on disk by
  content hash for the next load.
- When the device running an answer fails, another one carries it on, at
  most twice. The new device reads the whole answer so far first, and when
  a pipeline lost a stage, a new pipeline is built, which takes seconds. An
  answer that sent a tool call, or one under a grammar whose text has
  begun, ends with the error instead.
- Model `auto` rates requests with a fixed heuristic, no model. On the
  benchmark's 107 held-out prompts in 14 languages it gives the labelled
  level to 85% and is within one level for 99%, but it still rates low
  more often than high (12 against 4), so a hard request can land on a
  model one size too small.
- A mixture of experts read from disk runs at the disk's speed, under a
  token a second for the largest ones as the scheduler estimates it. Two
  real mixtures of experts, Granite 3.1 1B-A400M and OLMoE 1B-7B, have run
  through it with the right answers, but their files fit in memory, so the
  disk's real speed is still an estimate.
- Every device in a split runs the same llama.cpp RPC protocol, so ai-mesh pins
  one llama.cpp build (b12063).
- Splitting is for fast links. Every generated token waits on round trips
  between the head and each of its stages, so by default the scheduler only
  splits across devices within a 25 ms round trip of the head.
- Phones join as clients in this version: they use the mesh's models and do
  not run models themselves yet.
- Embeddings are not served yet.

## Tests and benchmarks

```sh
npm test               # unit and integration tests on a local DHT testnet
npm run test:e2e       # with a real llama.cpp build and model (see below)
npm run lint           # standard
npm run bench          # writes bench/results and paper/figures
```

The tests that need llama.cpp are skipped unless `AI_MESH_LLAMA_DIR` names an
unpacked b12063 release and `AI_MESH_TEST_MODEL` a small chat model in GGUF,
and the ones for a mixture of experts unless `AI_MESH_TEST_MOE_MODEL` names
one (they run with Granite 3.1 1B-A400M Q4_K_M, 0.8 GB, and OLMoE 1B-7B
Q4_K_M, 4.2 GB). The ones that read real headers from Hugging Face run with
`AI_MESH_LIVE_HF=1`. The benchmarks are described in
[docs/benchmarks.md](docs/benchmarks.md).

## License

MIT
