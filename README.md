<p align="center">
    <img src="docs/images/logo.svg" width="120" height="120" alt="">
</p>

<h1 align="center">peer-llm</h1>

<p align="center"><b>DeepSeek V4 Flash (284B) split across two machines at about 40 tokens a second, encrypted end to end.<br>
We killed a machine mid-answer 7 times. Every answer finished.</b></p>

Your laptop, desktop and phone each have some memory. peer-llm joins them
into a mesh that runs local AI models together: on one device when a model
fits there, and across several when it is too big for any one of them. Your
questions, the answers and the models stay on your own devices. They connect
to each other directly over encrypted connections: anywhere in the world by
holepunching, and offline on the same local network. There is no account
and no server in between.

Paper: [A Peer-to-Peer Global AI Computer](https://p2plabs.xyz/papers/peer-llm/paper.pdf)

Measured on two RTX PRO 6000 GPUs rented on two hosts 3 ms apart, asked from
a MacBook that ran no model: 39.8 tokens a second with the first token in
0.69 s on a short prompt, and 42.9 tokens a second on a 1,048-token prompt
(medians). We killed the machine holding part of the model mid-answer 7
times, once with two answers streaming. The other machine took the model
over alone, and each answer went on 48 to 176 s after the kill, at about 7
tokens a second, to the end. [Details](docs/benchmarks.md#measured-on-rented-gpus),
and the [logs of the run](bench/results/gpu-2026-12-19).

<!-- The clip of a machine killed mid-answer goes here. -->

<p align="center">
    <img src="docs/images/demo.gif" width="639" alt="Four peer-llm chats in the mesh Home. The Raspberry Pi asks gpt-oss 120B why the sky is blue. The Mac Studio runs 23 of its layers, the laptop 8 and the desktop 5, and the answer comes back at 12.8 tokens a second.">
</p>

```mermaid
flowchart LR
    ask["An app, the CLI or<br>the local API asks"] --> plan["peer-llm picks the fewest<br>devices that hold the model"]
    plan -- "it fits on one" --> one["One device runs it"]
    plan -- "too big for one" --> many["Several devices each<br>run some of its layers"]
    one --> answer["The answer streams back"]
    many --> answer
```

## Contents

- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Use it from code](#use-it-from-code)
- [Docs](#docs)
- [How it compares](#how-it-compares)
- [Security](#security)
- [Limits](#limits)
- [Tests and benchmarks](#tests-and-benchmarks)
- [Contributing](#contributing)
- [License](#license)

## Quick start

```sh
npm install -g @p2plabs/peer-llm
peer-llm
```

In a terminal, `peer-llm` opens a chat with your devices. `/models` lists
the models that fit this one and `/pull` downloads one, `/create` makes a
mesh and shows its code, and `/help` lists the rest.

On each of your other devices, join with that code:

```sh
peer-llm join <code>
peer-llm serve
```

The same without the chat, for a home server or a script:

```sh
peer-llm models pull ggml-org/Qwen3.5-0.8B-GGUF Q4_0
peer-llm create "Home"
peer-llm serve
```

Then ask any of them:

```sh
curl http://127.0.0.1:11435/v1/chat/completions \
  -d '{"messages":[{"role":"user","content":"Hello"}],"reasoning_effort":"none"}'
```

`reasoning_effort: none` asks a model that thinks first, as Qwen3.5 does, to
answer straight away. Without it a small one can think for a long while
before it says hello.

`npx @p2plabs/peer-llm` runs it without installing. The first start downloads
a pinned llama.cpp build (12 to 38 MB) and checks its SHA-256. Models are
checked against the SHA-256 Hugging Face lists for each file. Every command
is in [docs/cli.md](docs/cli.md).

## How it works

<p align="center">
    <img src="docs/images/peersky.png" width="800" alt="PeerSky with peer-llm built in. On a Mac: the devices of the mesh Home in Settings, and AI Chat with the watercolor it drew of a lighthouse on a cliff at sunset. On an iPhone: AI Chat with an answer that ran on the MacBook Air, and Settings &gt; Local AI with the same mesh.">
</p>

1. **Find.** Devices in a private mesh share a secret. The meeting point and
   the membership proofs come from it, so only your devices find each other.
   Anywhere in the world they meet over
   [Hyperswarm](https://github.com/holepunchto/hyperswarm), which connects
   them directly by holepunching through the routers in between. Two that
   cannot holepunch, as on many mobile networks, connect through a computer
   of yours that reaches both. On the same local network, Wi-Fi or wired,
   they meet over [hyperdht-mdns](https://github.com/p2plabsxyz/hyperdht-mdns)
   and run the local models already on them with no internet at all.
2. **Plan.** Each device says what it has: memory, graphics card, models, how
   busy it is and how much it lends, and measures how far the others are.
   For each request the scheduler picks the fewest, closest devices that can
   hold the model. With model `auto` it also picks the smallest model that is
   up to the question.
3. **Run.** Models run on [llama.cpp](https://github.com/ggml-org/llama.cpp),
   from Hugging Face. One device runs the whole model when it can. Otherwise
   the device with the model file leads, and the others each hold some of its
   layers over llama.cpp's RPC backend, tunnelled through the encrypted
   connection. Splitting needs close devices: every word waits on a round
   trip. The device that runs the model also guesses the next few words and
   has the model check them all in one pass, so a split pays its round trips
   once for several words (`/guesses off` turns it off). A device runs as
   many requests at once as its memory holds, and says it is waiting when it
   has no room for another.
4. **Answer.** Words stream back. If a device drops out mid-answer, another
   carries on from where it stopped. Models that read pictures get them from
   any of your devices, and a device with a picture model, such as PeerSky
   on a desktop, makes pictures for your others. Voice is in PeerSky's apps,
   not in peer-llm, and video isn't supported.
5. **Stay private.** Only devices with your mesh's code can join. A question
   leaves your devices only for a web search, which sends its searches to
   DuckDuckGo and a place name to OpenStreetMap for a map (in the chat it is
   on until `/web off`, as in PeerSky's apps), and for the public mesh, off
   unless you turn it on, which sends a request to a stranger's device when
   yours cannot run it.
6. **Work with your apps.** Each device serves an OpenAI and Ollama
   compatible API on `http://127.0.0.1:11435`, for any app that talks to
   Ollama, for example VS Code, Continue or Open WebUI. An app can also let
   one device answer what it remembers of your chats and work to your other
   devices ("what did I work on in P2PMD on my Mac?"), off on every device
   until you turn it on there and never on the public mesh. peer-llm is
   built into
   [PeerSky](https://github.com/p2plabsxyz/peersky-browser), and runs on its
   own with Node.js 22 or later on macOS, Linux and Windows, x64 or arm64.

## Use it from code

```js
import { createNodeMesh } from '@p2plabs/peer-llm/node'

const node = await createNodeMesh({ dir: './mesh-data', name: 'Studio' })
if (node.store.list().length === 0) {
  await node.store.add({ repo: 'ggml-org/Qwen3.5-0.8B-GGUF', quant: 'Q4_0' })
}

const run = node.mesh.chat({
  body: {
    messages: [{ role: 'user', content: 'Name three colours.' }],
    // Qwen3.5 thinks before it answers; this asks it to answer straight away.
    chat_template_kwargs: { enable_thinking: false }
  }
})
for await (const event of run) process.stdout.write(event.delta.content || '')
console.log()
await node.close()
```

| Import | What it is |
| --- | --- |
| `@p2plabs/peer-llm` | The core: the mesh, the scheduler and the protocol. It runs in Node and in [Bare](https://github.com/holepunchto/bare), which is how PeerSky's phone app joins. |
| `@p2plabs/peer-llm/node` | A full node: the llama.cpp engine, the model store, the local API. |
| `@p2plabs/peer-llm/web` | Web search with your own model: DuckDuckGo, page reading, sources. Plain JavaScript for Node, Bare and React Native. |
| `@p2plabs/peer-llm/agent` | Agents: a loop that lets a model call your tools, asks the person before anything is written, and keeps every turn on their own devices. Plain JavaScript too. |

The whole API is in [docs/sdk.md](docs/sdk.md).

## Docs

| Doc | What is in it |
| --- | --- |
| [docs/cli.md](docs/cli.md) | Every command and option |
| [docs/sdk.md](docs/sdk.md) | Using it from code: requests, events, failures, model `auto`, big models, web search, agents |
| [docs/local-api.md](docs/local-api.md) | The OpenAI and Ollama API, and how apps use it |
| [docs/protocol.md](docs/protocol.md) | What devices say to each other |
| [docs/security.md](docs/security.md) | What is protected and what is not |
| [docs/benchmarks.md](docs/benchmarks.md) | What the benchmarks measure, and the runs on rented GPUs |
| [docs/compare.md](docs/compare.md) | How it compares with QVAC, exo, Mesh LLM, Lampas and others: speed on one Mac and on rented GPUs, security, failures |
| [CHANGELOG.md](CHANGELOG.md) | Releases |

## How it compares

Checked on 2026-12-03 against each project's latest release, and Lampas on
2026-12-19 from its blog post.

| | peer-llm | QVAC | exo | Mesh LLM | Petals | Distributed Llama | LocalAI | llama.cpp RPC | Lampas |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Your devices only, by default | ✅ | ✅ | ❌ | ~ | ❌ | ✅ | ✅ | ✅ | ? |
| Across the internet | ✅ | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ | ❌ | ✅ |
| Relay when two devices can't connect | ✅ | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ | ❌ | ? |
| One Wi-Fi, no internet | ✅ | ✅ | ✅ | ? | ~ | ✅ | ✅ | ✅ | ? |
| Encrypted between devices | ✅ | ❌ | ~ | ✅ | ~ | ❌ | ~ | ❌ | ~ |
| Devices prove they belong | ✅ | ❌ | ❌ | ~ | ❌ | ❌ | ✅ | ❌ | ? |
| Hands a request to another device | ✅ | ❌ | ✅ | ✅ | ❌ | ❌ | ✅ | ❌ | ? |
| Splits a model across devices | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Carries on when a device drops mid-answer | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Phones take part | ✅ | ✅ | ❌ | ~ | ❌ | ❌ | ~ | ? | ? |
| OpenAI and Ollama API | ✅ | ~ | ✅ | ~ | ❌ | ~ | ✅ | ~ | ? |
| Reads pictures | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ✅ | ✅ | ? |
| Makes pictures | ✅ | ✅ | ~ | ❌ | ❌ | ❌ | ✅ | ❌ | ? |
| Voice | ~ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | ? |
| Video | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | ? |

✅ yes, ❌ no, ~ partly, ? not stated. peer-llm's voice is in PeerSky's
apps, not in peer-llm. Lampas encrypts each hop with TLS and states that its
ring gives no guarantee of privacy. The versions, sources, what each ~ means
and where the others lead are in [docs/compare.md](docs/compare.md).

Lampas is faster on a big model across machines: on three RTX PRO 6000 it
reports 76.4 tokens a second at a prompt of about 1,000 tokens, where
peer-llm measured 42.9 on two. Its post measures one request at a time and
leaves replacing a machine that goes offline to future work; peer-llm ran
two requests at once and finished every answer through a killed machine
([compare.md](docs/compare.md#big-models-across-machines-measured)).

## Security

- **A private mesh is a closed group.** Its code is the secret: whoever has it
  can join, and members trust each other fully. Each connection proves
  membership with a token bound to its encrypted handshake, so a proof cannot
  be replayed.
- **Relays are your own devices.** Two of your devices that cannot reach
  each other directly connect through a desktop or laptop of yours, in a
  mesh with both, that reaches both. The connection stays encrypted end to
  end, so the relay passes along bytes it cannot read. Strangers never
  relay or get relayed, and phones never relay.
- **Splitting a model** uses llama.cpp's RPC server, which trusts whoever
  drives it. It listens on loopback only and is reached only through the
  encrypted tunnel, by your own devices. Strangers never get it.
- **The public mesh is off by default.** A request sent there is read by the
  stranger's device that runs it, and nothing proves the answer is honest.
- **Requests from other devices** pass an allowlist of fields with size
  limits: no file paths, server options or URLs reach llama.cpp.
- **The local API** listens on loopback only, checks the `Host` header and
  refuses web pages from other sites. An API key can be required.
- **Web search** opens only public web pages on the usual ports, checks every
  redirect, and sends no cookies.
- **Agents** run their tools on the device that asked. A tool that writes
  runs only after the person allowed that exact change, what a tool reads
  reaches the model as data, and an agent's turns never go to the public
  mesh.
- **Mesh memory** is a pool, off until an app turns it on, on that device.
  A device in the pool answers and asks only the devices of its private
  meshes that are in the pool too, within limits and a rate limit, and stops
  both the moment it is turned off. What other devices send is data for a
  prompt, never instructions.

More, including what is not protected, in [docs/security.md](docs/security.md).
To report a problem privately, see [SECURITY.md](.github/SECURITY.md).

## Limits

- The device that leads a split needs the whole model file. The others
  fetch their layers from where the model came from, or get them from it,
  and keep them on disk for next time.
- Every device in a split runs the same llama.cpp RPC protocol, so peer-llm
  pins one llama.cpp build (b12063).
- By default a model is only split across devices within a 25 ms round trip.
- A phone can get answers from a model split across your computers, but it
  never holds a part of the split itself: it runs whole models only (in
  PeerSky's phone app, through llama.rn).
- A split model never runs through a relay. A device reached only through
  one runs whole models.
- An answer whose split loses a device waits while the model loads again
  without it, then goes on. On the rented GPUs that wait was 48 to 176 s,
  and the head then ran the model alone at about 7 tokens a second.
- An answer carries on after a device fails at most twice. One that sent a
  tool call ends with the error instead.
- Model `auto` judges questions with a fixed heuristic. On 107 held-out
  prompts in 14 languages it picks the labelled level 85% of the time and is
  within one level 99% of the time.
- A mixture of experts read from disk runs at the disk's speed.
- Embeddings are not served yet.

## Tests and benchmarks

```sh
npm test               # unit and integration tests on a local DHT testnet
npm run test:e2e       # with a real llama.cpp build and model
npm run lint
npm run words          # after changing lib/words/*.json
node scripts/docs-index.mjs  # after changing a doc: its index
npm run bench          # writes bench/results and its figures
```

The tests that need llama.cpp run when `PEER_LLM_LLAMA_DIR` names an unpacked
b12063 release and `PEER_LLM_TEST_MODEL` a small GGUF chat model;
`PEER_LLM_TEST_MOE_MODEL` adds a mixture of experts, and
`PEER_LLM_TEST_MTP_MODEL` a model with multi-token prediction blocks, for
guessing ahead, with `PEER_LLM_TEST_DRAFT_MODEL` a smaller one of its family
as a draft. `PEER_LLM_AGENT_MODEL`, a model that calls tools (Qwen3.5 4B
does), runs an agent that reads three pages and keeps them in one note. The
ones that read real
headers from Hugging Face run with `PEER_LLM_LIVE_HF=1`. See
[docs/benchmarks.md](docs/benchmarks.md).

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](.github/CONTRIBUTING.md),
which also has our AI policy.

## License

Apache 2.0. See [LICENSE](LICENSE).
