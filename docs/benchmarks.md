# Benchmarks

**Measured on rented GPUs: DeepSeek V4 Flash (284B) split across two
machines at about 40 tokens a second, encrypted end to end. We killed a
machine mid-answer 7 times, and every answer finished.** The run is in
[Measured on rented GPUs](#measured-on-rented-gpus), and its logs in
[bench/results/gpu-2026-12-19](../bench/results/gpu-2026-12-19).

The scripts in `bench/` measure the mesh. Each writes JSON to
`bench/results/`, and `bench/figures.js` turns the results into SVG charts
in `bench/results/figures/`.

```sh
npm run bench                  # everything, then the figures
npm run bench -- --quick       # small sizes, to see that it all runs
node bench/run.js --only scheduler,messages
```

`bench/run.js` runs the five benchmarks in turn: `scheduler`, `capacity`,
`routing`, `messages` and `llama`. `--only` picks some of them. Three more
run only when `--only` names them: `real` and `sim`, which take an hour or
more, and `quality`, which tests the models it is given. A quick run
writes to `peer-llm-bench-quick` in the system's temporary folder unless
`--out <dir>` names another, so it never replaces the results in the repo. A
benchmark that fails is reported and the others still run; the exit code is
1 if any failed. The figures are drawn from every result in the results
folder, so one benchmark can be run again on its own. The run ends with a
summary of one line per result, and how long it all took. On an Apple M5 the
full run takes about eight and a half minutes, seven and a half of them in
`llama`, and guessing ahead about 43 minutes more when its models are given.

| Benchmark | What it measures | Needs | Results |
| --- | --- | --- | --- |
| `scheduler` | Time to plan one request, and the devices in the plan, on made-up networks of 10 to 100,000 peers | Nothing | `scheduler.json` |
| `capacity` | How many devices of 16 to 512 GB each model needs, and for a mixture of experts how many when the head may read experts from its SSD | The internet (Hugging Face) | `capacity.json` |
| `routing` | How model `auto` rates labelled prompts, how long that takes, and what it saves on a made-up mesh | Nothing | `routing.json` |
| `messages` | Frames per request as a mesh grows from 2 to 32 devices | Nothing (a local DHT testnet on UDP port 29100) | `messages.json` |
| `llama` | Throughput, latency, failure and recovery with real llama.cpp, and guessing tokens ahead | `PEER_LLM_LLAMA_DIR` and `PEER_LLM_TEST_MODEL`; skipped without them. Guessing ahead needs `PEER_LLM_TEST_MTP_MODEL` too, and `PEER_LLM_TEST_DRAFT_MODEL` for a draft | `throughput.json`, `latency.json`, `failure.json`, `speculative.json` |
| `real` (only with `--only real`) | Real llama.cpp at different distances, a model no single device holds split over several, and answers whose device is killed part way | `PEER_LLM_LLAMA_DIR`, and `PEER_LLM_TEST_MODEL`, `PEER_LLM_SPLIT_MODEL` or `PEER_LLM_LARGE_MODEL` for its sections (a local DHT testnet on UDP port 29600) | `real-distances`, `real-split`, `real-large` and `real-recovery`, each `.json` and `.md` |
| `quality` (only with `--only quality`) | How well models answer as PeerSky's apps ask them: plain questions in thirteen languages, web search, pictures, edits to a note and memory in a chat, each question 3 times, graded by code checks and a judge model | `PEER_LLM_LLAMA_DIR` and `PEER_LLM_QUALITY_MODELS` (`PEER_LLM_QUALITY_JUDGE` picks the judge), and the internet for the web questions | `quality.json` and `quality.md` |
| `sim` | Meshes of 10 to 100 emulated devices of thirteen kinds on peer-llm's own code: what they can run, distance, many requests at once, failures, frames per request. Only with `--only sim` | Nothing (a local DHT testnet on UDP port 29650) | `sim-*.json` and `sim-*.md` |

A quick run plans networks of up to 10,000 peers, reads three models (one of
them a mixture of experts), rates each routing prompt 20 times, grows the
mesh to 8 devices and runs `llama` once with short answers and one failure
of each kind.

## Contents

- [Measured on rented GPUs](#measured-on-rented-gpus)
- [scheduler](#scheduler)
- [capacity](#capacity)
- [routing](#routing)
- [messages](#messages)
- [llama](#llama)
- [real](#real)
- [devices](#devices)
- [sim](#sim)
- [quality](#quality)
- [figures](#figures)
- [Reading the numbers](#reading-the-numbers)

## Measured on rented GPUs

Measured, not emulated. DeepSeek V4 Flash 0731 (284B, 4-bit UD-Q4_K_XL,
155 GB) split across two RTX PRO 6000 GPUs (96 GB each) on two hosts in
Texas, 3 ms apart, every block on a GPU. A MacBook that ran no model asked,
58 to 85 ms from each. Rented on vast.ai, 19 December 2026, llama.cpp
b12063 with `scripts/rpc-hash-hints.patch` in its RPC backend. Temperature
0, 256 tokens an answer, guessing ahead with the model's DSpark guesser, 3
tokens a pass.

| Prompt | Answers | Time to first token | Tokens a second |
|---|---|---|---|
| 25 tokens | 38 | 0.62 to 0.99 s, median 0.69 | 26.0 to 42.0, median 39.8 |
| 1,048 tokens | 27 | 4.53 to 16.35 s, median 5.21 | 25.7 to 46.1, median 42.9 |

- Guessing off, the same split: 26.7 to 28.2 tokens a second, about 4
  times the head alone with the experts of 17 blocks in its system RAM,
  which guessed nothing either: 6.7 to 7.1.
- Two requests at the same moment: 29.1 to 32.1 tokens a second each, 56.2
  together (3,072 tokens in 54.7 s, from the two questions to the last token).
- Sampled at temperature 0.7: medians of 37.6 and 42.0.
- 5 guesses a pass, back to back with 3 on the same machines: median 33.4
  against 39.7 on the short prompt, 38.5 against 44.3 on the long one.
- The same settings gave 36 to 42 on the short prompt in sets half an hour
  apart, with the same guesses kept.

The stage was killed part way through an answer 7 times (SIGKILL, no
goodbye), once with two answers streaming. All 8 answers finished, all 512
tokens: the head took the model over alone, and the answer went on 47.8 to
176.4 s after the kill, then at about 7 tokens a second, alone until the
model is loaded again. In the first three kills the head's first start ran
out of memory. Once a placement kept more room for llama.cpp's compute
buffers, the last four went on 47.8 to 58.5 s after the kill.

A warm load of the split, to the first token, went from 452 s to 33 to 38 s.
The head hashes the model's tensors once ahead of time (752 tensors, 144 GiB,
in 62 s), llama.cpp's RPC backend sends them by those hashes, and a stage
fetches what it lacks from the model's source.

Lampas measured 76.4 tokens a second on three of these GPUs in one country,
with a first token in 0.72 s at 1,024 tokens, medians over 120 prompts (59
for the first token) at temperature 1.0: faster than this run on both. Its
post measures one request at a time and plans to replace a machine that goes
offline; this run measured two answers at once, and answers through a
machine killed mid-answer.

What still holds it back:

- The split reads a prompt at about 230 tokens a second.
- On a mixture of experts each guessed token reads experts of its own, so
  checking one adds about a third of a token's pass: 36 ms for one token,
  68 to 74 ms with 3 guesses.
- A split keeps no prompt cache between turns.
- A stage more than 25 ms from the head is not used.

The first runs, 18 December, on two hosts in Czechia, wrote at 9.4 to 12.2
tokens a second, with guessing drafting nothing and the head's experts in
system RAM.

`scripts/gpu-test.sh` sets up a machine the way these were: Node.js,
peer-llm and llama.cpp's CUDA build, each checked against its SHA-256, and
`build` for the patched RPC backend. The run above cost $12.16 on vast.ai,
and all three runs $29.02.

The logs of the run above are in
[bench/results/gpu-2026-12-19](../bench/results/gpu-2026-12-19): every
answer's numbers, the head's log after four of the seven kills, and what
each machine cost, with addresses and keys taken out.

## scheduler

`bench/scheduler.js` runs `schedule()` on seeded random networks, so every
run plans on the same ones: 10, 30, 100 and so on up to 100,000 peers, 70%
of them private, with 8 to 64 GB each (three quarters of it lent), compute
from 40 to 400 GB/s, round trips of 1 to 121 ms, and the requester and 2%
of the others holding the model. Every peer has full trust, so the numbers
show the search, not the trust filter. The model is a 70B-class plan of 80
blocks of 0.5 GiB. Each size is planned as `delegate` and as `pipeline`; a
row has `{ size, mode, ms, ok, graph, tokensPerSecond }`, where `ms` is the
median time after a warmup and `graph` is the number of devices in the
plan. Run on its own, the script prints the rows, one per line, and a
summary line on stderr.

## capacity

`bench/capacity.js` reads the GGUF headers of twelve models on Hugging Face,
from Qwen3.5 0.8B to Kimi K3, which it reads at 1 and at 4 bits, with Range
requests that fetch the headers only, never the weights. Seven of them are
mixtures of experts: Qwen3.5 35B-A3B, gpt-oss 120B, Qwen3.5 122B-A10B,
Qwen3.5 397B-A17B, DeepSeek V3.1 and the two Kimi K3 files. For each model
it computes the memory it needs at an 8K context and how many devices of
16, 32, 64, 128 and 512 GB would hold it, each lending three quarters of its
memory, with the same byte-aware layer assignment the scheduler uses. A
count is `null` when no number of such devices up to 256 can, for instance
when one block is larger than what a device lends.

A mixture of experts also gets `experts` (experts per block and per token,
their bytes, and what a token reads of the whole model) and `ssd`, the same
devices with a 2 TB SSD read at 2 GB/s, the speed the engine assumes of a
disk it has not measured yet:

- `ssd.devices`: how many devices it takes when the head may read the
  experts it cannot hold from its copy of the file;
- `ssd.one`: one device alone, as the scheduler plans it with the disk
  allowed: whether it can, whether it reads from the disk, its estimated
  tokens per second, the GiB left on disk and the GB a token reads from it;
- `ssd.memory`: the scheduler's estimate for the plan in memory over the
  devices `devices` counts, `null` past the 14 devices one pipeline can
  have.

The speeds are the scheduler's estimates for devices with the memory
bandwidth of the Apple chip sold with that much memory, 2 ms apart, not
measurements. Run on its own, the script prints the rows as JSON and a
summary line on stderr.

## routing

`bench/routing.js` runs no model. It has 107 prompts in 14 languages, 51 of
them in English, from a greeting to a proof, each labelled with the level a
written rubric in the file gives it (28, 27, 27 and 25 at levels 1 to 4).
The labels were written before `assessRequest()` was run on them and were
not changed to match it. It counts how often the assessment gives the
labelled level, how far it misses when it does not (`agreement`, with a
confusion matrix), and how long one assessment and one whole choice take
(`timing`).

Then it plays model `auto` on a made-up mesh: a 16 GB laptop that asks, a
desktop with a 24 GB GPU, and Macs with 64 and 128 GB, holding models of
1.7B, 8B, 32B and 70B parameters, one per tier. For every prompt it picks
the model the way the mesh does (`chooseModel` over `schedule()` plans) and
compares the scheduler's estimated ms per token and the memory of the
chosen model with always running the largest model, and with what `auto`
would pick if every prompt got its label (`routing`, also by level).

```sh
node bench/routing.js [--repeat 200]
```

## messages

`bench/messages.js` puts N meshes in one process in one private mesh on a
local DHT testnet. One holds a model on an engine that streams K tokens as
fast as it can, another asks, and the rest hold nothing. It counts every
frame any of them sends during one request, at the protomux message, so no
path is missed; pings, pongs and adverts are left out.

- **selective**: `mesh.chat({ mode: 'delegate' })`. The request goes to the
  one device the scheduler picked.
- **broadcast**: the same request sent to every peer through the same
  router. The device with the model answers and the others refuse.

```sh
node bench/messages.js [--quick] [--sizes 2,4,8,16,32] [--tokens 64] [--repeat 3] [--port 29100] [--out <dir>]
```

A row has `{ peers, selective, broadcast, tokens, selectiveBytes,
broadcastBytes, selectiveByType, broadcastByType, runs, stable }`; the
counts are medians, and `stable` says every run gave the same count.

## llama

`bench/llama.js` runs three meshes in one process on a local DHT testnet,
each with its own `LlamaEngine` and cache folder. Device A holds the model;
B and C lend memory. All three share this machine's GPU, so a split shows
what splitting costs, not what pooling memory gains. To make the scheduler
split, the script limits the memory each device reports to just what an even
split needs. It also lifts the scheduler's latency limits: on one event loop
a ping waits behind the other devices' work, and the round trips it measures
say more about the benchmark than about the link.

```sh
PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> PEER_LLM_TEST_MODEL=<model.gguf> \
  node bench/llama.js [--quick] [--only throughput,latency,failure,speculative] [--runs 3] \
  [--tokens 256] [--rtts 0,1,2,5,10,20,50] [--guess-rtts 0,5,10,20] \
  [--guesses default,draft] [--failures 3] [--port 29200] [--out <dir>]
```

- **throughput** (`throughput.json`): generation and prompt tokens per
  second on one device, then split over 2 and 3 devices, once straight over
  llama.cpp's own TCP and once through peer-llm tunnels, with the same layer
  split. `configs` has each setup's tokens per second, prompt tokens per
  second and first token, and `overhead` what the tunnels cost over
  llama.cpp's TCP for 2 and 3 devices, in tokens per second, ms per token
  and percent.
- **latency** (`latency.json`): tokens per second at the requester as a
  round trip is added between two devices, by delaying their frames: the
  tunnel frames of a 2-device pipeline, and the REQUEST, CHUNK and RESULT
  frames of a delegated request. Pings are not delayed.
- **failure** (`failure.json`): a 2-device pipeline broken after 24 tokens,
  `--failures` times in each of two ways: the stage's RPC server killed, and
  the stage's device leaving the mesh (it comes back as a new device before
  the next run). These requests have recovery off (`recover: false`). A
  third device lends too, so the next request has somewhere to go. Each run
  has the time until the requester sees the error, the error, and `next`:
  the request asked right after it, as the mesh plans it, with its first
  token, the devices it ran on and whether it left the broken device out
  (`avoided`). When it did not, `withoutDevice` is the same request with
  that device left out by the script. Every run starts with no pipeline up
  and no device sitting out of plans. `summary` has the medians, and
  `summary.*.next.avoidedByMesh` counts the runs where the mesh left the
  device out by itself.
- **recovery** (the `recovery` block of `failure.json`): an answer that
  counts from 1 to 60 on one line, broken once it has said "20,", in four
  ways: the executor of a delegated request dies (its llama-server killed
  and its mesh closed, so its connections drop at once) with the model
  loaded on the other device that has it (`executorDies`) or loaded nowhere
  (`executorDiesCold`), and the stage of a 2-device pipeline fails, its RPC
  server killed (`stageCrash`) or its device leaving (`deviceLeaves`). Each
  way runs `--failures` times with recovery on and as many with it off. With
  it on, a run has, from the break, when the requester heard
  (`heardMs`, its `reroute` event), when the answer moved (`movedMs`, the
  `recovered` event), the next token of the same answer (`nextTokenMs`) and
  when the answer had said 21 (`pastMs`). With it off, a run has the time to
  the error and `next`, the count asked again right away, with its first
  token and its `pastMs` from the break too. `complete` says the joined
  answer has every number from 1 to 60 once, in order. `baseline` is an
  uninterrupted count, and `summary` has the medians and counts.
- <a id="speculative"></a>**speculative** (`speculative.json`): guessing
  tokens ahead, on `PEER_LLM_TEST_MTP_MODEL`, a model with multi-token
  prediction blocks, with `PEER_LLM_TEST_DRAFT_MODEL`, a smaller model of
  the same family, beside it on device A. Three settings: guesses off
  (`off`), the default (`default`: the model's own prediction blocks, with
  n-gram lookup first on A alone and without it split, since the model has
  recurrent blocks) and the smaller model as a draft (`draft`, a list in
  `speculative`, since the default never uses a draft for a model with
  recurrent blocks). Five prompts (prose, an
  explanation, code, a list of primes and a rewrite of a function), each
  answered with 128 tokens at most, temperature 0 and thinking off, first
  on A alone, then split over A and B through peer-llm tunnels with a
  round trip of 0, 5, 10 and 20 ms added between them, as in latency, and
  last with the same split straight over llama.cpp's own TCP, through a
  proxy in front of B's stage that holds each chunk for half the round trip
  each way (`tcp`). Both devices get room for the largest guesser beyond an
  even split, so the split is the same with guesses and without. For each
  setting, `alone` and each point of `split` and `tcp` have
  `tokensPerSecond` (tokens after each
  answer's first over the time they took, all five prompts together, at
  the requester; the median of `--runs` rounds after a warmup),
  `serverTokensPerSecond` (llama-server's own), `drafted` and `accepted`
  (guesses made and kept, all rounds together) and `kept`, and `same`: for
  each prompt, whether the answer is word for word the one with guesses
  off on the same devices. A setting whose first round ran at under a
  third of the speed with guesses off at that point stops after it, and
  its `rounds` has the one. `--guesses` runs some of the settings (guesses
  off always runs), and `load` has the machine's load averages when the
  section started and ended.

Every throughput and latency request asks the model to keep counting, which
does not end before `max_tokens`, with thinking off, temperature 0, a
4096-token context and a new prefix each time, so no prompt cache is
reused. The recovery count has no prefix of its own: one threw Qwen3.5 0.8B
off its count, and the device that takes an answer on has run another
prompt since anyway. Numbers are medians of `--runs` runs after a warmup.
Answers are 256 tokens for throughput and 128 for latency; `--tokens` sets
both. A quick run uses 1 run, 64 and 48 tokens, round trips of 0, 5 and
20 ms and one failure of each kind. Ctrl-C stops every llama.cpp process
the script started and deletes its temporary folder. Run on its own, the
script prints one summary line for each section.

## real

`bench/real.js` answers three questions with real llama.cpp: how fast a
model runs between devices at different distances, whether a model that no
single device holds runs split over several, and what happens to an answer
when its device is killed part way. The setup is that of `llama`: meshes in
one process on a local DHT testnet, each with its own `LlamaEngine` and
cache folder, all sharing this machine's GPU, so a split shows what
splitting and distance cost, never a speedup from pooling memory. Guessing
ahead is off everywhere.

A distance is a delay on every frame two devices send each other, pings and
adverts included (`delayLinks` in `bench/net.js`), so the mesh measures the
round trip and the scheduler plans with what it measured, as on a slower
link. For llama.cpp's own TCP the same split runs through a proxy in front
of each stage that holds each chunk for half the round trip each way.

```sh
PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> PEER_LLM_TEST_MODEL=<small gguf> \
PEER_LLM_SPLIT_MODEL=<gguf> PEER_LLM_LARGE_MODEL=<gguf> \
  node bench/real.js [--only distances,split,large,recovery] [--runs 3] [--tokens 128] \
  [--rtts 0,10,15,20,80,150] [--split-rtts 0,10] [--trials 10] [--off-trials 5] \
  [--recovery-rtt 10] [--count 100] [--break-at 40] [--large-devices 4] \
  [--large-memory 6] [--port 29600] [--out <dir>]
node bench/run.js --only real    # the same with its defaults; --quick for a short check
```

- **distances** (`real-distances.json`, `PEER_LLM_TEST_MODEL`): at each
  round trip, the model delegated to another device (C, which has none,
  asks A), and split over two and over three devices, through peer-llm
  tunnels and over llama.cpp's own TCP, 128 tokens after a prompt of about
  950, medians of 3 runs after a warmup. These runs lift the scheduler's
  latency bounds (`LOOSE`), so the far ones run at all. `defaults` says what
  the bounds the scheduler ships with (250 ms to a device that runs the
  model alone, 25 ms to a stage) plan for a new request from the same mesh:
  when one other device holds the model (`oneHolds`), when two devices
  together do (`twoHold`) and when only all three do (`noneHolds`). `seen`
  is the round trip each device measured, as the scheduler takes it, and
  `hopMs` what each device past the first adds to a token: (ms per token of
  the split - ms per token of A alone) / (devices - 1), with A alone, no
  mesh, in `local`. `mixed` is one more set of plans with A and B 10 ms
  apart and C 80 ms from both.
- **split** (`real-split.json`, `PEER_LLM_SPLIT_MODEL`): three devices,
  each capped just enough for a third of the model as in `llama`, so it
  fits on none of them and on all three together, planned with the shipped
  bounds; what each device plans when asked to run it alone, what model
  `auto` plans, and tokens per second split at each of `--split-rtts`,
  against the model on A alone with room for it.
- **large** (`real-large.json`, `PEER_LLM_LARGE_MODEL`): `--large-devices`
  devices that each lend `--large-memory` GB, 6 by default, as 8 GB devices
  lending three quarters, so the model fits on none alone; the same
  measurements, with A alone last and only if memory pressure stayed normal
  through the split. It starts only while memory pressure is normal and no
  other llama.cpp process on the machine holds over 1 GiB.
- **recovery** (`real-recovery.json`, `PEER_LLM_TEST_MODEL`): with every
  frame between devices delayed for a round trip of `--recovery-rtt` ms, an
  answer counts from 1 to 100 and is killed once it has said "40,",
  `--trials` times with recovery on and `--off-trials` times with it off, in
  six ways. For a delegated answer (C asks; A and B both have the model):
  the executor's llama-server killed, its device staying
  (`executorServer`), or the whole device killed, its llama-server killed
  and its mesh closed (`executorDevice`), each with the model loaded on the
  other device that has it, or loaded nowhere (`...Cold`). For a split over
  two of A, B and C: the stage's rpc-server killed (`stageServer`), or the
  whole stage device (`stageDevice`); a split always builds a new pipeline,
  so its new stage loads its blocks. A run has, in ms: `gapMs`, from the
  last token before the kill to the first token from the device that took
  the answer on; `stallMs`, the longest wait between two tokens of the
  answer; `nextTokenMs` and `pastMs` from the kill; `tokensPerSecond` over
  the whole answer, the kill included; and `complete`, every number once
  and in order, none lost and none said twice. With recovery off it has the
  error and `again`, the count asked again right away. `baseline` is the
  same count unbroken, and `summary` has the medians and counts.

The round trips are given in milliseconds. 10 ms is the home Wi-Fi of
`bench/results/home`, whose pings were 7.5 to 10 ms; at 15 ms a fit of the
measured home splits gives the 21.5 ms per hop measured on that Wi-Fi;
20, 80 and 150 ms stand for devices in one city, far apart and on other
continents, with no claim about what such links measure. Every section
writes a short `.md` beside its `.json`, with the date, the machine, the
load averages at the start and end, and the highest memory pressure seen.
A watchdog reads memory pressure every second and at critical (level 4 on
macOS) kills every llama.cpp process the run started and ends it.

`bench/results/real-*.json` and `.md` are the runs on an Apple M5 with 32 GB
on 27 November 2026, with PeerSky and other apps open, load averages 2 to 3.4
and memory pressure normal unless said:

- Distances, Qwen3.5 0.8B Q4_K_M: delegated, the model ran at 159 to 165
  tokens/s at every round trip from 0 to 150 ms, against 165 on A alone; only
  its first token grew, from 222 to 476 ms. Split, each device past the
  first added about one round trip and 6 ms to every token: 16 ms at a
  10 ms round trip, 23 at 15, 29 at 20, 92 at 80 and 164 at 150. Over two
  devices that is 128, 45, 34, 28, 10 and 5.9 tokens/s at 0, 10, 15, 20, 80
  and 150 ms, and over three 111, 26, 20, 16, 5.5 and 3.1. From 10 ms on,
  llama.cpp's own TCP through the same delay ran within 6% of the tunnels.
  At 15 ms a hop cost the 21.5 ms measured over the home Wi-Fi, whose ping
  was 10 ms. With its shipped bounds the scheduler delegated at every
  distance, split up to 20 ms, and planned no split at 80 and 150 ms
  (`stage-latency`); with A and B 10 ms apart and C 80 ms away it split over
  A and B and left C out. Its estimate counts three round trips per token
  for each stage where about one was measured, so it expects splits to be
  slower than they are.
- Split, Qwen3.5 4B Q6_K, which needs 4.73 GiB at this context: with A
  capped at 2.84 GiB and B and C at 1.40, none of them could run it alone,
  and model `auto` split it 11 + 10 + 11 over all three. It ran at 27.9
  tokens/s with no delay, 14.6 at 10 ms and 10.8 at 20 ms, against 29.1 on
  A alone with room for it.
- Recovery, at 10 ms: 60 of 60 answers were carried on, each with every
  number from 1 to 100 once and in order. A delegated answer went on after
  92 ms (median) when its executor's llama-server was killed and 95 ms when
  the whole device was, with the model loaded on the other device, and
  after 458 and 398 ms when it had to load there first; asked again after
  the error instead, the count was past the kill point after 1.1 to 1.5 s.
  A split went on after 4.05 s, the time to build a new pipeline whose new
  stage loads its blocks, against 7.8 s asked again. Over the whole answer,
  the kill included, delegated counts ran at 122 to 150 tokens/s against 160
  unbroken, and split ones at 28.4 and 28.6 against 38.5.

## devices

`bench/devices.js` measures a mesh of real devices, not processes on one
machine. Each device runs a bench node in its own folder,
`~/.peer-llm-bench` unless `--dir` names another, so a person's own
peer-llm and PeerSky data are not used. The device that measures creates
the mesh and prints its code; every other computer serves with it; a phone
joins the same code in PeerSky.

```sh
node bench/devices.js code                    # on the device that measures
node bench/devices.js serve --join <code>     # on every other computer
node bench/devices.js run --expect 2          # on the device that measures
```

`run` waits for the devices, samples the round trip to each one for 20
seconds from the mesh's own pings (one a second on bench nodes), then runs
the same request as `llama` (256 tokens after a prompt of about 950, a
4096-token context, guessing ahead off) on this device alone, delegated to
each other device that has the model, and split over two and three
devices with this device as the head, wherever enough devices lend memory.
For a split, each device's share is set as in `llama`, just enough that the
model needs all of them, and only the devices of that setup are planned
with. Numbers are medians of `--runs` runs after a warmup. A setup that
cannot run says why: a device without the model, too few devices that
lend, or a stage that refuses because its memory is short now.

It writes `devices.json` and `devices.md` to `bench/results` (or `--out`)
and prints the markdown: one table of devices (name, chip, memory, how it is
connected, the round trip) and one of setups (devices, blocks each holds,
tokens/s at this device, llama.cpp's prompt tokens/s, first token). A serve
node says whether it is on Wi-Fi or Ethernet in its app name; for a device
that does not (a phone), `--link "<name>=wifi"` says it. The model is the
Qwen3.5 0.8B file PeerSky's phone app uses (`unsloth/Qwen3.5-0.8B-GGUF`,
Q4_K_M), downloaded on the first run, so a phone can take part;
`--model <repo>:<quant>` or `--model-file <gguf>` picks another, the same
on every device. The pinned llama.cpp build is downloaded into the bench
folder unless `--llama` names one. Bench nodes use LAN discovery on port
49803 and the internet DHT; `--bootstrap none` keeps them on the LAN.

A model that only several devices together can hold, such as a 70B on a
32 GB laptop and two 8 GB devices, needs two more flags. A machine whose
models share the RAM with its apps keeps 6 GiB of it, so an 8 GB device
lends about 2 GB; `serve --memory <GB>` lets it lend more. And the even
parts above would ask each device for a third of the model; `run --shares
auto` lets the mesh size each part from what each device lends, as it does
outside the bench, so the device with the most memory holds the most
blocks. Only the device that measures needs the model file; the others
receive their blocks from it.

```sh
node bench/devices.js serve --join <code> --memory 5 --bootstrap none
node bench/devices.js run --expect 2 --model bartowski/Llama-3.3-70B-Instruct-GGUF:IQ2_M --shares auto --sizes 3 --tokens 128 --bootstrap none
```

On a laptop that could hold the whole model but needs its memory for its
own apps, `run --head <GB>` holds the device that measures to that much of
a split, as a device lending that much would, and runs only the splits: the
model is never loaded whole on that device, and the other devices are not
asked to run it alone.

```sh
node bench/devices.js run --expect 2 --model-file <70B gguf> --shares auto --head 18 --sizes 2,3 --tokens 128 --bootstrap none
```

`bench/results/home` holds the runs on one home network. `devices.json` and `devices.md` are a short check: one
run of 8 tokens after a warmup, so its generation speeds are rough, while
its prompt speeds, first tokens and round trips hold. `deepseek-70b-alone.json`
and `.md` are DeepSeek R1 Distill Llama 70B (UD-IQ2_XXS) on the 32 GB
MacBook alone, run with llama-server directly and the arguments the engine
gives a model on its own device (an 8192-token context, one slot, no
guessing ahead): two runs of 128 tokens after a warmup while other heavy
work ran on the machine, and the same run on the quiet machine, which its
watchdog stopped while the model loaded, when memory pressure reached
critical. They record where llama.cpp put its layers, the memory and load
before and during, and the layer manager's plan from the file's header.
Dates in the markdown are local (Pacific); the JSON keeps UTC times.

## sim

`bench/sim` runs meshes of many devices on one machine with peer-llm's own
code: `Mesh`, the scheduler, the router, adverts, pipeline tunnels and
recovery are the real ones, on a local DHT testnet, and every device runs
the real `LlamaEngine`. What is emulated is the device under it:

- Each device has a type (`bench/sim/devices.js`): phones, Macs, Windows
  and Linux machines with and without a GPU, a Raspberry Pi. Its engine
  describes it with peer-llm's own rules (`describeSystem`: what llama.cpp
  can use, the 6 GiB a machine whose models share its RAM keeps, a discrete
  GPU's free memory); a phone follows the phone app's rules and never takes
  part in a split. Every device runs two requests of a model at once, the
  least a real one runs, as all of them did when `bench/results` was made,
  so a run today gives what those results give.
- Its llama-server and ggml-rpc-server are stand-ins (`fake-server.js`,
  `fake-rpc.js`) with the command line, health checks, SSE chunks and HELLO
  of the real ones, as the test fakes in `test/helpers` have. They take the
  time the device would: loading reads its part off its disk, a part that
  does not fit its memory fails, and every step of the model passes through
  the devices of a split in order, the activations sent over the real
  tunnels to each stage, which answers after the time its blocks take.
  Answers are `w1 w2 w3 ...`, so a lost or repeated word shows.
- Every frame a device sends waits as on its link (`links.js`): one Wi-Fi,
  one city, one continent or the world, by where each device is, at the
  link's rate, in order.

Speeds are measured, fitted or modeled, and the results say which. A
token takes `t0 + bytes read / (efficiency x bandwidth)`. `t0`, a fixed
cost a token, comes from the M5 measured on two models (Qwen3.5 0.8B on the
home network, Qwen3.5 4B in `real-split.json`). The three devices of
`bench/results/home` keep the efficiency their own measurements give; every
other type gets the bandwidth of its spec sheet times the mean efficiency
of the measured devices of its class (GPU: the M5 and the M1; CPU: the Pi).
The two measured splits fit the cost of a Wi-Fi hop, the link's share of a
prompt, and how much slower a CPU runs a part of a split, for an answer and
for a prompt; the hop's fixed part and its 1.19 round trips a token come
from real llama.cpp on one machine (`throughput.json`, `latency.json`).

`sim-devices` checks the emulation twice: the home results again on
emulated devices (the numbers it was fitted on), and the one-machine splits
of real llama.cpp in `real-distances.json` and `real-split.json` (tokens/s
and first token at each round trip), which no fit used.

A mixture of experts keeps its experts where the SDK places them on the
head: GPU memory, then the RAM it lends for experts, then pages of the file
on disk (`lib/layers.js placeExperts`). The stand-in llama-server reads the
engine's flags for it (`--n-cpu-moe`, `-ot`, `--load-mode mmap`,
`--moe-cache-mib`) and takes the time a token's experts take at each tier:
the CPU's speed for RAM, the SDK's first guess of the disk's for pages.

```sh
node bench/run.js --only sim                      # every scenario
node bench/sim/index.js --only capacity,failures  # some
node bench/sim/index.js --quick                   # small sizes
```

| Result | What it runs |
| --- | --- |
| `sim-devices` | The device table, the fit and its error, the home results on emulated devices, and real llama.cpp's one-machine splits again |
| `sim-home` | The home mesh of the measured devices (MacBook Air M5, Mac mini M1, Raspberry Pi 5, iPhone) on its measured Wi-Fi, emulated: the DeepSeek 70B 2-bit split the iPhone gets as the MacBook lends 13 GiB or 18 GiB |
| `sim-giant` | Kimi K2 (1.03 trillion parameters) and Kimi K3 (2.78 trillion), 1-bit and 4-bit, from real headers: on 100 and 200 ordinary devices, and on 50 with a few large ones on one Wi-Fi, a city and the world, with the 70B models beside them |
| `sim-capacity` | On meshes of ordinary devices (10 to 100) and one of every kind (100): every model's plan from an iPhone, the largest model no single device holds, and 70B answers run (4-bit and 2-bit) and a 405B where it fits |
| `sim-distance` | The same 70B request on one Wi-Fi, across a city, a continent and the world, with and without a Mac Studio that holds it: what the scheduler picks, and delegated and split runs |
| `sim-load` | A third of the devices asking one request after another (model `auto`, prompts from `bench/routing.js`), meshes of 10 to 100: tokens/s in all and per request |
| `sim-failures` | 1, 5, 10 and 25% of the devices lose their power while 70B answers run: answers finished intact, the gap, what reloads would cost |
| `sim-cost` | Frames and bytes of one delegated answer and one split answer as the mesh grows |

The results in `bench/results` are from every scenario: `capacity` and
`distance` on meshes of 50 and 16, `giant` up to 200 devices, `load` and
`cost` from 10 to 100 and 200, and `failures` twice, five runs a row on 50
devices: `sim-failures-before` on peer-llm before 828082a (an answer whose
head device dies is planned again elsewhere) and `sim-failures` after it.
A device keeps 64 peers at most, so in meshes past 65 each sees part of
the others.

Model plans are in `bench/sim/plans.json`: Qwen3.5 0.8B and DeepSeek R1
Distill Llama 70B from their real headers on this machine, Kimi K2 and K3
from the headers of every file of theirs on Hugging Face (`--hf`: HTTP
Range requests, a few MB a file, never the weights), the others from the
totals of their real headers in `capacity.json` (`node bench/sim/models.js`
rewrites it). The other mixtures of experts are planned in `sim-capacity`,
never run. Devices are taken to
have held their parts of a model before, so a part loads from the device's
disk; one it never had would come over the network, which the results
report and do not wait for. One process hosts about twelve devices.

## quality

`bench/quality` asks models what people ask PeerSky's AI, the way its apps
ask, and grades the answers: 48 questions, each asked 3 times of each model
on real llama.cpp. Run before a release, or after a change of model, quant
or settings, it shows whether the answers got better or worse.

```sh
PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> \
PEER_LLM_QUALITY_MODELS=<gguf>:<gguf> [PEER_LLM_QUALITY_JUDGE=<gguf>] \
  node bench/quality/index.js [--quick] [--runs 3] \
  [--areas plain,web,pictures,edits,memory] [--out <dir>]
node bench/run.js --only quality    # the same with its defaults; --quick asks one question of each area once
```

`PEER_LLM_QUALITY_MODELS` takes one or more GGUF files, separated by `:`
(`;` on Windows). The questions are in `bench/quality/questions.js` and the
checks in `bench/quality/checks.js`:

- **Plain questions** (17): facts asked in thirteen languages, Marathi and
  Hindi among them, and "What is photosynthesis?" followed by "explain in
  marathi". Code checks the answer's language and script, the fact where a
  word or number shows it, and that it does not loop; the judge says
  whether the fact is there and nothing it says is false.
- **Web search** (6): the SDK's own `webSearch` with its real fetch path,
  public addresses only, as AI Chat searches with the globe on. Each
  question is searched once, at least three seconds after the last search,
  with queries the first model writes, and every run on every model answers
  from the same pages. Code checks that the answer cites a source, and only
  sources whose text it got; the judge says whether every fact in it is in
  those pages. One question has no answer on the web: the judge says
  whether the answer says so.
- **Pictures** (7): shapes, colors, counts and a number, drawn as PNGs when
  the run starts, so the right answer is known and code checks it. Only for
  a model with a vision projector, which a model gets when its folder holds
  exactly one `mmproj` file and no other model.
- **Edits** (13): P2PMD's edits as 1.1.1 sends them
  (`bench/quality/edits.js`), at temperature 0.6 with no presence penalty,
  as an edit writes the note's own words again. P2PMD works out which
  part of the note an ask is about, and the model writes only that part
  again: a new title for a note with none (2 questions), the title alone
  (2), a section or the lines of a selection (3), and, when the ask does
  not say which part, the whole note, the fallback (6, up to 4096 tokens).
  Each question names the part 1.1.1 picks for its ask and gets the apps'
  own prompts. Code puts the answer into the note as P2PMD does and
  compares the note, line by line, with the notes that would be right:
  only the asked part may change. A new title must be a few words about
  the note, with no date in it. `quality.md` shows the edits by path too.
- **Memory in a chat** (5): a fact said early in a chat and asked for two
  turns later. Code checks the fact; the judge, that the answer gives it.

Every request goes through the SDK's request filter (`cleanChatBody`) with
the apps' settings: an 8192-token context, thinking off, temperature 0.7
and up to 2048 tokens for a chat, today's date as both apps add it,
and for Qwen3.5 the sampling both apps fill in where a request names none
(top_p 0.8, top_k 20, min_p 0, presence penalty 1.5; an edit names 0).
Run i asks with seed i. The judge (the largest model given, or
`PEER_LLM_QUALITY_JUDGE`) gets one yes-or-no question at a time at
temperature 0. The results record the models' names and quants, the
llama.cpp build, the date and the settings, never a path.

`bench/results/quality.md` is a run of Qwen3.5 0.8B and 4B with the 4B
judging. On an Apple M5 it took 28 minutes: 3.7 for the 0.8B's answers,
21.9 for the 4B's and 2.7 for grading.

How to read it:

- A cell counts the runs that passed out of the runs made. A run passes
  when every code check passes and the judge says yes to every point.
- The judge is a small model, and grading its own answers it can be
  generous. Code checks carry most of the weight: a run that fails one
  never reaches the judge. A judge reply other than yes or no counts as
  no, and `quality.md` lists it.
- Not run is not failed: a model with no projector skips the pictures, and
  a web question whose search found nothing that day is not run.
- Web answers depend on that day's search and pages, so they move between
  runs more than the rest.
- Three runs a question show whether a model gets an answer right every
  time, most times or seldom; they are not a precise rate.
- The edit check is stricter than P2PMD, which also drops chatter around
  the part, keeps only what was added when the ask was only to add, and
  keeps the end of a part an answer stopped short of. A `markdown` code
  fence around an answer comes off, as in P2PMD.

promptfoo can run the same questions, for its table and web view:
`bench/quality/promptfooconfig.js` hands it the answers and grades from the
same code. It is not a dependency:

```sh
PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 \
PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> PEER_LLM_QUALITY_MODELS=<gguf> \
  npx promptfoo@0.128.0 eval -c bench/quality/promptfooconfig.js \
  --repeat 3 --max-concurrency 1 --no-cache --no-share [--filter-pattern '^edits-']
```

## figures

```sh
node bench/figures.js [--results <dir>] [--out <dir>]
```

| Figure | From |
| --- | --- |
| `bench-capacity.svg` | `capacity.json` |
| `bench-scheduler-time.svg`, `bench-scheduler-graph.svg` | `scheduler.json` |
| `bench-messages.svg` | `messages.json` |
| `bench-throughput.svg`, `bench-prompt.svg` | `throughput.json` |
| `bench-latency.svg` | `latency.json` |
| `bench-distances.svg` | `real-distances.json` |
| `bench-recovery.svg` | `failure.json` (its `recovery` block) |
| `bench-routing.svg`, `bench-routing-speed.svg`, `bench-routing-memory.svg` | `routing.json` |
| `bench-sim-load.svg`, `bench-sim-70b.svg`, `bench-sim-giant.svg`, `bench-sim-failures.svg` | `sim-load.json`, `sim-capacity.json`, `sim-giant.json`, `sim-failures.json` |

Each figure is drawn only when its results are there. `bench/plot.js` draws
the charts: black and white, told apart by marker, dash and shade, so they
print.

## Reading the numbers

- Every device in `llama` is a process on one machine. The numbers say what
  the mesh and the tunnels cost on top of llama.cpp, not how fast a real
  network of devices would be.
- Added latency is simulated with timers, which are never exact;
  `latency.json` keeps both the round trip asked for and the one frames
  really got.
- `scheduler`, `capacity` and `routing` are pure computation over plans.
  They run no model, and the speeds in `capacity` and `routing` are the
  scheduler's estimates.
- A recovery from a failed stage includes building a new pipeline, which is
  most of its time.
- The `llama` results say when and where they were made: the date, the
  platform, the GPU, the llama.cpp build and the model.
- `devices` is the one benchmark across separate machines. Its round
  trips come from the mesh's pings, which count whole milliseconds.
- `sim` is an emulation: the code that plans, routes, splits and recovers
  is real, the devices are not. Its speeds hold only as far as the device
  model does; types no one measured are modeled from their bandwidth, and a
  small model on a fast GPU is likely faster in the emulation than on the
  device. The link classes past one Wi-Fi are modeled from published round
  trips.
- In `speculative`, head and stage share one GPU, so a split's round trips
  are the delay added and little else: a real network adds its own, and
  guesses save more there.
- `real` delays pings too, so its plans use the round trips the mesh
  measured; `latency` leaves pings alone and plans as if the link were
  fast. A delay made with timers has no jitter and loses no packets, which
  a real link does.

The 27B (Qwen3.8 27B UD-Q4_K_M, 16.6 GB) fit on no device capped at 6 GB; model auto split it 19+18+18+10 blocks over four, at 4.55 tokens/s, 4.13 with 10 ms between devices (real-large).
