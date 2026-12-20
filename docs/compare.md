# How peer-llm compares

Checked on 2026-12-03, and Lampas on 2026-12-19 from its blog post. Each
row names the version it describes, and each cell is true for that version.
Cells marked "tested" were run on one Mac (Apple M5, 32 GB) for this page,
and the big model on two rented GPUs; the others come from each project's
own docs and code, given in the [notes](#notes).

✅ yes · ❌ no · ~ partly (the note says how) · – not offered · ? the sources
do not say

## Contents

- [Across devices](#across-devices)
- [What it does](#what-it-does)
- [Speed on one Mac, measured](#speed-on-one-mac-measured)
- [Big models across machines, measured](#big-models-across-machines-measured)
- [Security, tested](#security-tested)
- [When a device fails mid-answer, tested](#when-a-device-fails-mid-answer-tested)
- [Where others lead](#where-others-lead)
- [Not in the table](#not-in-the-table)
- [Notes](#notes)

## Across devices

| System (version) | Own devices only, by default | Across the internet | Relay | One Wi-Fi, no internet | Encrypted end to end | Devices prove they belong | Hands a request to another device | Splits a model | Carries on mid-answer | Phones take part | Local API (OpenAI / Ollama) | Public sharing, opt-in | Prefer or never use a device | License |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **peer-llm** 1.0.0 | ✅ [P1] | ✅ [P2] | ✅ [P3] | ✅ [P2] | ✅ tested [P4] | ✅ tested [P5] | ✅ tested | ✅ tested [P6] | ✅ tested [P7] | ✅ [P8] | ✅ / ✅ | ✅ [P9] | ✅ [P10] | ✅ Apache-2.0 |
| **QVAC SDK** 0.25.2 | ✅ [Q1] | ❌ [Q2] | ❌ | ✅ [Q2] | ❌ tested [Q3] | ❌ tested [Q3] | ❌ [Q4] | ✅ tested [Q5] | ❌ tested [Q6] | ✅ [Q7] | ~ / ❌ [Q8] | – | ~ [Q9] | ✅ Apache-2.0 |
| **exo** 1.0.71 | ❌ [E1] | ❌ [E2] | ❌ | ✅ [E2] | ~ tested [E3] | ❌ tested [E4] | ✅ tested [E5] | ✅ tested [E6] | ❌ tested [E7] | ❌ [E8] | ✅ / ✅ [E9] | – | ~ [E10] | ✅ Apache-2.0 |
| **Mesh LLM** 0.80.0 | ~ [M1] | ✅ [M2] | ✅ [M2] | ? [M3] | ✅ [M2] | ~ [M4] | ✅ [M5] | ✅ [M5] | ❌ [M6] | ~ [M7] | ✅ / ❌ [M8] | ✅ [M1] | ~ [M9] | ✅ Apache-2.0 |
| **Petals** 2.2.0 | ❌ [T1] | ✅ [T2] | ✅ [T2] | ~ [T3] | ~ [T4] | ❌ [T5] | ❌ [T6] | ✅ [T6] | ✅ [T7] | ❌ | ❌ / ❌ [T8] | ❌ [T1] | ❌ | ✅ MIT |
| **Distributed Llama** 0.17.1 | ✅ [D1] | ❌ [D1] | ❌ | ✅ [D1] | ❌ [D2] | ❌ [D2] | ❌ | ✅ [D3] | ❌ [D4] | ❌ [D5] | ✅ / ❌ [D6] | – | ~ [D1] | ✅ MIT |
| **LocalAI** 5.1.1 (P2P) | ✅ [L1] | ✅ [L2] | ✅ [L2] | ✅ [L3] | ~ [L4] | ✅ [L1] | ✅ [L5] | ✅ [L6] | ❌ [L7] | ~ [L8] | ✅ / ✅ [L9] | – [L10] | ~ [L11] | ✅ MIT |
| **llama.cpp RPC** b12966 | ✅ [R1] | ❌ [R1] | ❌ | ✅ [R1] | ❌ [R2] | ❌ [R2] | ❌ | ✅ [R3] | ❌ [R4] | ? | ✅ / ❌ [R5] | – | ~ [R3] | ✅ MIT |
| **Cake** (main be522af) | ✅ [C1] | ❌ [C1] | ❌ | ✅ [C1] | ❌ [C2] | ~ [C2] | ? | ✅ [C3] | ❌ [C4] | ~ [C5] | ✅ / ❌ [C6] | – | ~ [C1] | ❌ FAIR [C7] |
| **Lampas** (blog post, Dec. 2026) | ? | ✅ [LP4] | ? | ? | ~ [LP2] | ? | ? | ✅ [LP1] | ❌ [LP3] | ? | ? | ? | ? | ✅ Apache-2.0 |

## What it does

| System (version) | Text | Reads pictures | Makes pictures | Speech to text | Text to speech | Video |
| --- | --- | --- | --- | --- | --- | --- |
| **peer-llm** 1.0.0 | ✅ | ✅ [P11] | ✅ [P12] | ~ [P13] | ~ [P13] | ❌ [P14] |
| **QVAC SDK** 0.25.2 | ✅ | ✅ [Q10] | ✅ [Q10] | ✅ [Q10] | ✅ [Q10] | ✅ makes [Q10] |
| **exo** 1.0.71 | ✅ | ✅ [E11] | ~ [E11] | ❌ | ❌ | ❌ |
| **Mesh LLM** 0.80.0 | ✅ | ✅ [M10] | ❌ [M10] | ? [M10] | ❌ [M10] | ❌ |
| **Petals** 2.2.0 | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Distributed Llama** 0.17.1 | ✅ | ❌ [D6] | ❌ | ❌ | ❌ | ❌ |
| **LocalAI** 5.1.1 | ✅ | ✅ [L12] | ✅ [L12] | ✅ [L12] | ✅ [L12] | ✅ makes [L12] |
| **llama.cpp** b12966 (llama-server) | ✅ | ✅ [R6] | ❌ | ✅ [R6] | ✅ [R6] | ✅ reads [R6] |
| **Cake** (main be522af) | ✅ | ? | ✅ [C8] | ❌ [C8] | ✅ [C8] | ❌ |
| **Lampas** (blog post, Dec. 2026) | ✅ | ? | ? | ? | ? | ? |

## Speed on one Mac, measured

peer-llm 1.0.0 (d3c419d, its CLI `serve` on llama.cpp b12063), QVAC SDK
0.25.2 (its llama.cpp fork, in process) and exo 1.0.71 (MLX, run headless
and offline) on one Apple M5 with 32 GB, macOS 26.7.1. peer-llm and QVAC ran
the same GGUF files (Qwen3.5 0.8B Q4_K_M and 4B Q6_K). exo ran
mlx-community's 0.8B 4-bit and 4B 6-bit, whose text weights are close to,
not equal to, the GGUF sizes (424 MB against 533 MB, and 3.42 GB against
3.53 GB).

Medians of 5 runs, long prompt (about 950 tokens) / short prompt (about 41
tokens), 256 tokens out:

| | peer-llm | QVAC | exo |
| --- | --- | --- | --- |
| 0.8B, one device: first token | 243 / 106 ms | 209 / 84 ms | 476 / 299 ms |
| 0.8B, one device: decode | 158 / 155 tok/s | 181 / 175 tok/s | 215 / 218 tok/s |
| 4B, one device: first token | 1043 / 256 ms | 1014 / 192 ms | 1288 / 525 ms |
| 4B, one device: decode | 30.7 / 30.9 tok/s | 32.6 / 32.7 tok/s | 31.4 / 31.8 tok/s |
| 0.8B asked on one process, run by another | adds nothing measurable | no delegation | adds nothing measurable |
| 0.8B split over two processes: first token | 416 / 123 ms | 204 / 99 ms | 624 / 374 ms |
| 0.8B split: decode, and its cost against one device | 127 / 122 tok/s (-20%) | 161 / 152 tok/s (-11%) | 147 / 151 tok/s (-31%) |
| Peak memory, 0.8B / 4B on one device | 1869 / 6269 MB | 1175 / 3979 MB | 2468 / 5835 MB |

- **One device.** peer-llm and QVAC both run llama.cpp and are close. QVAC
  decodes the 0.8B 13 to 14% faster and reaches the first token 20 to 35 ms
  sooner. peer-llm's llama-server settings (8 slots sharing a 16K context,
  its default samplers) were checked against 1 slot, a 4K context and greedy
  sampling on the same binary and model, with no difference beyond the
  noise, so the gap lies in the engine. exo decodes the 0.8B fastest, but
  takes two to three times as long to the first token. On the 4B all three
  decode within 7% of each other: the Mac's memory speed sets the pace.
- **Handing a request to another device.** Through peer-llm's encrypted
  mesh to another process's engine, it cost nothing the runs could measure:
  asked through device A and on device B itself, in turns, the first token
  took 233 against 239 ms (long) and 95 against 101 ms (short), and the
  differences went both ways. exo's was the same. QVAC has had no
  delegation since 0.20.0.
- **Split.** On one Mac a split can only cost, and what it costs is the
  protocol. peer-llm's crosses its encrypted tunnel and loses 20% of decode;
  QVAC's RPC and exo's ring cross in the clear and lose 11% and 31%. A
  split is for a model too big for one device, which two processes on one
  Mac do not show.
- **Memory.** peer-llm keeps room for up to 8 requests at once, so its
  llama-server holds more than QVAC's one 4K context, most of all on the
  4B. The figure is the larger of the peak resident size and the peak
  footprint, since llama.cpp maps its weights from disk and MLX copies them
  into GPU buffers.

How it was measured:

- One system at a time, plugged in, Low Power Mode off. In each round the
  systems took turns, in an order that changed every round, with 10 s
  between systems, 60 s between rounds, and the GPU under 20% busy before
  each run. One warmup of each prompt per system first.
- Each prompt had a new random prefix every run, so no prompt cache was
  reused. Temperature 0, thinking off. peer-llm ran with `--no-guesses`, so
  all three did the same decoding work.
- First token: from sending the request to the first word of the answer.
  Decode: the tokens after the first over the time from the first to the
  last. Memory: sampled every 100 ms over each system's processes.
- peer-llm and exo were timed through their HTTP APIs, streamed. QVAC has no
  API in its SDK, so it was timed around its own calls in process, which
  gives it a few milliseconds on the first token.
- 20 rounds in one window: load average median 1.38 (0.73 to 4.57), memory
  pressure normal, no thermal warning. Other apps ran on the Mac, at 6 to
  27% CPU.
- Two separate machines, two networks and phones were not part of these
  runs.

## Big models across machines, measured

peer-llm on 2026-12-19: DeepSeek V4 Flash 0731 (284B, a mixture of experts;
Unsloth's UD-Q4_K_XL, 155 GB) split over two RTX PRO 6000 (96 GB each),
rented on two hosts in Texas 3 ms apart, and asked from a MacBook 58 to 85
ms away that ran no model. Answers of 256 tokens at temperature 0, with
DSpark guessing 3 tokens a pass. Lampas's numbers are from its post
[LP1], not run here.

| | peer-llm, measured | Lampas, from its post |
| --- | --- | --- |
| GPUs | 2 RTX PRO 6000 on two hosts | 3 RTX PRO 6000 in one country |
| Writing, prompt of about 1,000 tokens | 42.9 tok/s at temperature 0, 42.0 at 0.7 | 76.4 tok/s at temperature 1.0 |
| First token, prompt of about 1,000 tokens | 5.21 s | 0.72 s |
| Short prompt (25 tokens) | 39.8 tok/s, first token 0.69 s | not stated |
| Two requests at once | 56.2 tok/s together, 29.1 to 32.1 each | one request at a time [LP3] |
| A machine killed mid-answer | 7 kills, all 8 answers finished, 48 to 176 s later, then at about 7 tok/s | replacing a machine that goes offline is future work [LP3] |
| Between machines | encrypted end to end, the person's own devices only | TLS on every hop, no guarantee of privacy on the ring [LP2] |

- **Lampas is faster**: nearly twice at writing, and 7 times to the first
  token of a long prompt. It has kernels of its own for the RTX PRO 6000 and
  guesses 5 tokens a pass. peer-llm's split reads a prompt at about 230
  tokens a second and keeps no prompt cache between turns.
- **Medians** over the day's sets: 38 answers on the short prompt and 27 on
  the long. The ranges, guessing off, the kills and what holds the split
  back are in [benchmarks.md](benchmarks.md#measured-on-rented-gpus), and
  every answer's numbers in
  [bench/results/gpu-2026-12-19](../bench/results/gpu-2026-12-19).
- QVAC, exo and the others were not run on these GPUs.

## Security, tested

| Check | peer-llm | QVAC | exo |
| --- | --- | --- | --- |
| Bytes between devices | encrypted: frames that measure as random bytes, with no prompt, answer, model name or JSON key | in the clear: 115 tensor names and the activations | in the clear on the MLX ring: every 2-byte word read as a bfloat16 hidden state |
| A process with no code | turned away by all three devices within 234 ms; it saw no device and no model | got the RPC server's hello | with the cluster's network key (a fixed constant unless one is set) it joined in about 8 s with no approval and then saw every prompt and answer; with another key it stayed out |
| Local API | 127.0.0.1 only; another site's page or Host name gets 403 | none in the SDK | 0.0.0.0, no key, any site (CORS *) |

- **peer-llm.** Two devices of one mesh were joined through a byte proxy,
  with the same encrypted stream ends Hyperswarm gives the mesh (over TCP in
  place of UDX). One ran the 0.8B and the other asked it a prompt with a
  marker that the answer repeated. 2,224 bytes went up and 28,234 down, in
  176 frames whose bodies measure 7.91 and 7.99 bits per byte, as random
  bytes of the same sizes do. None of the marker (as text, UTF-16 and
  base64), the prompt, the model's name, the device names, the mesh's name,
  the JSON keys or the answer's longer words was in either direction. The
  stranger knew the mesh's meeting point on the DHT but not its code.
- **QVAC.** The split's RPC traffic went through the same proxy. QVAC says
  so itself: "The ggml RPC transport has no authentication or encryption".
- **exo.** The ring between two ranks went through the proxy, the API was
  reached on the Mac's LAN address, and a third node joined with the
  cluster's key, and another with a different key.

## When a device fails mid-answer, tested

The device running an answer was killed (SIGKILL, with its engine) part way.

| | What happened |
| --- | --- |
| peer-llm, whole model on another device | killed at token 60: the answer went on from a third device after 63 tokens, with a 3.2 s gap, and finished all 256 |
| QVAC, split | the RPC server killed: the worker aborted (error 50205) and the model had to be loaded again (50209) |
| exo, split | one rank killed: the stream closed at 66 of 256 tokens with no error |
| exo, whole model on another node | the request hung with no error, and the next got 404 "No instance found" until the model was placed again |
| peer-llm, DeepSeek V4 Flash split over two GPUs on two hosts | the stage killed 7 times, once with two answers streaming: all 8 answers finished. The head took the model over alone, and each answer went on 48 to 176 s after the kill, then at about 7 tok/s |
| Lampas | not tested; its post leaves replacing a machine that goes offline to future work [LP3] |

## Where others lead

- **exo** splits a model by its tensors, and over Thunderbolt 5 with RDMA,
  and reports 1.8x on 2 devices and 3.2x on 4 [E6]. On one Mac it decodes
  the 0.8B fastest, though its first token takes two to three times as long.
  peer-llm splits by layers only.
- **QVAC** does more on one device: speech to text, text to speech,
  pictures and video, all in the SDK [Q10]. Its phones can hold part of a
  split [Q7], while peer-llm's phones run whole models only. It decodes the
  same file 13 to 14% faster, holds less memory, and its split loses 11% of
  decode against peer-llm's 20%, as its RPC crosses in the clear and
  peer-llm's crosses an encrypted tunnel.
- **Lampas** serves DeepSeek V4 Flash nearly twice as fast at writing and 7
  times sooner to the first token of a long prompt, on three RTX PRO 6000
  with kernels of its own [LP1], and V4 Pro across 11 GPUs in seven
  countries [LP4].
- **Petals** runs the biggest models across the most machines, a public
  swarm, and like peer-llm carries a generation on when a server drops
  [T7].
- **LocalAI** pairs each machine with a one-time invite that can be revoked
  on its own [L1], relays [L2], and serves every kind of model [L12].
- **Mesh LLM, LocalAI and Petals** relay through servers or peers that are
  not the person's own, so two devices connect with no third device of
  theirs in between [M2] [L2] [T2]. peer-llm relays only through a computer
  of the person's that reaches both [P3].

## Not in the table

- **Parallax** (GradientHQ, v0.1.2, 2025-12-02): pipeline sharding over its
  own P2P library, but no release in a year and no word on encryption,
  phones or failures. github.com/GradientHQ/parallax
- **prima.cpp**: its repository is gone; the work is the paper, arXiv
  2504.08791.

## Notes

peer-llm (github.com/p2plabsxyz/peer-llm, package 1.0.0)
- P1. A private mesh is joined with its code only; the public mesh is off by
  default. README, Security.
- P2. Devices meet over Hyperswarm, which punches through home routers; on
  one Wi-Fi they meet over hyperdht-mdns with no internet. README.
- P3. Only through a computer of the person's own: a desktop or laptop in a
  private mesh with both devices, that reaches both directly, passes along
  bytes it cannot read. Whole-model requests only; a split never runs
  through a relay, and a phone never relays. [sdk.md, Relays](sdk.md#relays)
  and [security.md](security.md#relays).
- P4. Connections are Noise-encrypted ([security.md](security.md),
  [protocol.md](protocol.md)), tested as above. A split's llama.cpp RPC
  listens on 127.0.0.1 only and is reached through the encrypted tunnel:
  tested, the stage's ggml-rpc-server listened on 127.0.0.1 only.
- P5. Each connection proves membership with a token bound to its Noise
  handshake, and a signed HELLO. Tested as above; the repo's membership and
  handshake tests pass.
- P6. A pipeline over llama.cpp's RPC backend, tunnelled through the mesh.
  Tested with two devices: route `pipeline`, 2 stages.
- P7. Tested as above. [sdk.md, When a device fails](sdk.md#when-a-device-fails).
- P8. PeerSky's phone app joins in Bare and runs whole models through
  llama.rn. A phone can get answers from a model split across your
  computers, but never holds a part of the split itself. README, Limits.
- P9. `--public`, `--serve-public`, `--use-public`; off by default.
- P10. `mesh.markDevice(id, 'prefer' | 'never')`. [sdk.md](sdk.md#prefer-and-never-use).
- P11. Models with a vision projector read pictures.
- P12. `mesh.image()` asks for a picture and carries it between the
  person's own devices only ([sdk.md, Pictures](sdk.md#pictures)). The
  picture model runs in the app that plugs one in: PeerSky's desktop runs
  stable-diffusion.cpp. The SDK ships no picture engine.
- P13. Not in the SDK. PeerSky's apps have a voice mode: the desktop uses
  Whisper (whisper.cpp) to hear and sherpa-onnx (Kokoro, Supertonic) to
  speak; the phone uses whisper.rn.
- P14. Videos are not read (lib/cli/attach.js).

QVAC (npm @qvac/sdk 0.25.2, @qvac/ggml-rpc-server 0.12.1, @qvac/inference 0.25.2)
- Q1. Models run on the device; nothing is shared unless an app starts an
  RPC server.
- Q2. A split finds RPC servers on a Hyperswarm topic but accepts only
  private IPv4 endpoints (10/8, 172.16/12, 192.168/16), so it stays on one
  network (@qvac/inference dist/rpc/network.js). Endpoints can also be
  given by hand (`rpc-servers`), which needs no internet.
- Q3. Tested as above. ggml-rpc-server's index.js: "The ggml RPC transport
  has no authentication or encryption".
- Q4. Delegated inference (startQVACProvider over Hyperswarm) is in the SDK
  up to 0.19.1 and gone from 0.20.0 (2026-09-22) on (dist/src/index.d.ts of
  each version).
- Q5. Layer split over llama.cpp RPC (`rpc-servers`, `tensor-split`).
  Tested: 171 MB of weights went to the RPC server.
- Q6. Tested as above.
- Q7. The SDK runs on phones through Expo, and ggml-rpc-server ships Android
  and iOS builds, so a phone can hold part of a split on the same network.
- Q8. Not in the SDK: the separate CLI, @qvac/cli 0.21.0, has
  `qvac serve --openai`. No Ollama API.
- Q9. RPC endpoints, devices and the tensor split are chosen by hand.
- Q10. @qvac/sdk 0.25.2's client API: completion with pictures in the
  message, diffusion, transcribe (Whisper, Parakeet), textToSpeech, and
  video (Wan, LTX-2, MiniMax H3: text to video and picture to video), all
  on the device that loads the model.

exo (github.com/exo-explore/exo, v1.0.71)
- E1. Devices running exo find each other with no setup (README); any exo
  on the same network with the same network key joins, and the default key
  is a fixed constant (rust/networking/src/swarm.rs). Tested as above.
- E2. libp2p over TCP with mDNS discovery and bootstrap addresses; no hole
  punching or relay. Works offline (`--offline`).
- E3. The libp2p link uses Noise, but the MLX ring that carries a split's
  activations is plain TCP. Tested as above, with the open API
  (api/main.py).
- E4. The network key is the only admission; no per-device approval.
- E5. Tested with the model placed on a second node and the API on the
  first. exo's own planner would not place two nodes on one Mac, so the
  placement was posted by hand (POST /instance).
- E6. Pipeline and tensor parallel splits; RDMA over Thunderbolt 5; "up to
  1.8x speedup on 2 devices and 3.2x speedup on 4 devices" (README).
- E7. Tested as above.
- E8. macOS app (MLX); Linux runs on CPU (README). No phones.
- E9. OpenAI chat and Responses routes, a `/v1/messages` route, and Ollama
  routes under /ollama/api (api/main.py).
- E10. The placement API chooses nodes; no prefer or never setting.
- E11. 41 of the 120 bundled model cards read pictures. Picture models
  (FLUX.1, Qwen-Image) ship as cards but are off unless
  EXO_ENABLE_IMAGE_MODELS is set (README).

Mesh LLM (github.com/Mesh-LLM/mesh-llm, v0.80.0, 2026-11-16; meshllm.cloud/docs)
- M1. `--auto` joins a public mesh and `--publish` lists your own; private
  meshes use invite tokens, but an unpublished mesh is "not necessarily
  access-controlled" and the trust policy is off by default (docs, Private
  meshes).
- M2. iroh QUIC: hole punching, and two relays run by the project, which
  cannot read prompts, answers or activations (docs; iroh.computer).
- M3. No LAN discovery or offline mode documented.
- M4. Nodes have iroh keys, but the join token is "not bearer
  authorization"; an allowlist must be set on each node.
- M5. Routes a request to one machine, or splits a model in layer stages
  (README).
- M6. "Once a streamed response has started, it cannot be retried
  elsewhere." (docs, Automatic routing)
- M7. Kotlin and Swift SDKs, whose client mode loads no serving runtime.
- M8. OpenAI-compatible API; no Ollama API.
- M9. `private.nodes`, `topology.stages`, `gpu.assignment`; no prefer or
  never.
- M10. Vision models are served; picture making and text to speech are on
  the roadmap (ROADMAP.md); speech to text is not described.

Petals (github.com/bigscience-workshop/petals, v2.2.0, 2023-09-06; no release since)
- T1. The default swarm is public: your data is processed by other people's
  servers (README).
- T2. libp2p over TCP and QUIC; servers behind NAT use relays (wiki, Launch
  your own swarm).
- T3. A private swarm works with peer addresses given by hand.
- T4. hivemind 1.1.10 starts its p2p daemon with TLS by default, but the
  servers that run the layers see the activations (wiki, Security).
- T5. No secret to join or call a swarm.
- T6. Every request runs through a chain of servers holding layers; no
  whole-request handoff.
- T7. A failed server's span is rerouted and its cache rebuilt within the
  same generation (src/petals/client/inference_session.py).
- T8. Its own Python client and chat app; no OpenAI or Ollama API.

Distributed Llama (github.com/b4rtaz/distributed-llama, v0.17.1, 2026-11-10)
- D1. A root node and workers listed by ip:port; no NAT traversal or relay
  (README).
- D2. Plain TCP; the handshake is a fixed ACK, not an identity
  (src/nn/nn-network.cpp).
- D3. Tensor parallel over 1, 2, 4 ... 2^n nodes.
- D4. A socket error ends the process.
- D5. Linux, macOS and Windows.
- D6. dllama-api serves /v1/chat/completions, text only.

LocalAI (github.com/mudler/LocalAI, v5.1.1, 2026-11-30; its P2P layer was rewritten on 2026-11-22)
- L1. P2P is off by default; each machine pairs with a one-time invite and
  can be revoked alone (localai.io docs, P2P).
- L2. Direct, by hole punching, or through a relay; `--p2p-relay none`
  forbids relays.
- L3. mDNS on the LAN; an invite carries LAN addresses, so it works with no
  internet.
- L4. The docs say relayed traffic is encrypted and peers are pinned by ID,
  but name no cipher.
- L5. Federation sends each request to one instance.
- L6. A model split with llama.cpp RPC workers over P2P.
- L7. "LocalAI does not retry after the first byte of a response is sent."
  (docs, Model failover)
- L8. The Android app pairs and asks; no sign that it serves.
- L9. OpenAI-compatible API and a second chat API format (README); Ollama
  endpoints in core/http/endpoints/ollama.
- L10. The old public "explorer" network went with the token mode.
- L11. Routing policy, drain and revoke; no prefer or never.
- L12. LocalAI as a whole (README). Federation forwards whole requests; a
  split runs llama.cpp only.

Lampas (E. Miahi, S. Siriwardhana, S. Ranaweera and S. Ramasinghe, "Decentralized Serving of 1T+ Models on Consumer Hardware", Pluralis Research Blog, Dec. 2026, pluralis.ai/blog/decentralized-serving-of-1t-models; github.com/PluralisResearch/lampas)
- LP1. DeepSeek V4 Flash on three RTX PRO 6000 GPUs in one country: 76.4
  tokens/s and 0.72 s to the first token at a 1,024-token prompt, medians
  over 120 prompts (59 for the first token) at temperature 1.0, with DSpark
  speculative decoding at 5 tokens a pass and kernels of its own for the
  RTX PRO 6000.
- LP2. Its ring runs over TCP with TLS on every hop, and the post states
  that there is no guarantee of privacy on the ring.
- LP3. The post measures one request at a time, and leaves serving many
  users at once and replacing a machine that goes offline to future work.
- LP4. DeepSeek V4 Pro across 11 GPUs in seven countries in Europe, over
  the public internet, at 17.8 tokens/s.

llama.cpp RPC (github.com/ggml-org/llama.cpp, b12966, 2026-12-03)
- R1. You start rpc-server on hosts you choose and list them; no discovery,
  NAT traversal or relay (tools/rpc/README.md).
- R2. "the functionality is fragile and insecure. Never run the RPC server
  on an open network" (tools/rpc/README.md); no key or encryption in
  ggml-rpc.cpp.
- R3. Layers and KV cache split by memory; `--tensor-split` overrides.
- R4. A crashed server aborts the client (GGML_ABORT).
- R5. llama-server: OpenAI routes; no Ollama routes.
- R6. llama-server: picture, audio and video input (docs/multimodal.md),
  and POST /tts (tools/server/README.md). Not checked through an RPC split.

Cake (github.com/evilsocket/cake, main at be522af, 2026-04-24; no tagged release)
- C1. Workers on the LAN found by mDNS or a topology file; no NAT traversal
  or relay.
- C2. No encryption found; an optional cluster key adds an HMAC-SHA256
  challenge (cake-core).
- C3. Layers in proportion to each device's memory or compute.
- C4. Errors are returned to the caller; no retry (client.rs).
- C5. An iPad worker held 12 of 24 layers (issue #79); Android's role is
  not stated.
- C6. OpenAI-compatible REST API.
- C7. FAIR License v1.0.0: free for non-commercial use; not an OSI license.
- C8. Stable Diffusion and FLUX pictures, VibeVoice speech (README).
