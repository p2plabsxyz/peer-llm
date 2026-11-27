# Benchmarks

The scripts in `bench/` measure what the paper's evaluation reports. Each
writes JSON to `bench/results/`, and `bench/figures.js` turns the results
into the SVG charts in `paper/figures/`.

```sh
npm run bench                  # everything, then the figures
npm run bench -- --quick       # small sizes, to see that it all runs
node bench/run.js --only scheduler,messages
```

`bench/run.js` runs the five benchmarks in turn: `scheduler`, `capacity`,
`routing`, `messages` and `llama`. `--only` picks some of them. A quick run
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

A quick run plans networks of up to 10,000 peers, reads three models (one of
them a mixture of experts), rates each routing prompt 20 times, grows the
mesh to 8 devices and runs `llama` once with short answers and one failure
of each kind.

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

`bench/results/home` holds the runs on one home network that the paper's
Section 9.3 reports. `devices.json` and `devices.md` are a short check: one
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
| `bench-recovery.svg` | `failure.json` (its `recovery` block) |
| `bench-routing.svg`, `bench-routing-speed.svg`, `bench-routing-memory.svg` | `routing.json` |

Each figure is drawn only when its results are there. `bench/plot.js` draws
the charts: black and white, told apart by marker, dash and shade, so they
print. The architecture figures (`fig*.svg`) come from
`paper/figures/build.mjs` instead.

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
- In `speculative`, head and stage share one GPU, so a split's round trips
  are the delay added and little else: a real network adds its own, and
  guesses save more there.
