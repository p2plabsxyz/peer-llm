# peer-llm help

What the chat answers questions about peer-llm from, before docs/cli.md: the
steps for doing things, with the commands' own names. Each section is one
task. Keep the commands here the ones in lib/cli/commands.js and the
options the ones bin/peer-llm.js reads: test/cli-help.test.js checks both.

## About peer-llm

peer-llm runs AI models on your own devices and lets them share memory and
compute, peer to peer. `peer-llm` in a terminal opens this chat with your
mesh. Models run here, on one of your other devices, or split across several
of them. Nothing goes to a company's server: your devices talk to each other
directly, encrypted. Two that cannot reach each other directly talk through
a third of yours, a computer, which passes along what it cannot read.

## Commands: see them all

Type `/` in the chat to see the commands with a line on each, and `/help`
to list them all. Tab completes a command, a model, a mesh or a file name.
`/settings` shows every option, what it is now and how to change it.

## Models: pick the model to chat with

`/model` alone lists the models you can pick, here and on your other
devices. `/model <name>` chats with that one. `/model auto` lets the mesh
pick the smallest model that is up to each question.

## Models: find and download a model

1. `/models` lists starter models that suit this device, and how each fits:
   Runs well here, Runs here, Tight fit here, Needs your mesh or Too big.
2. `/search <words>` searches Hugging Face for GGUF models, such as
   `/search qwen3.5`.
3. `/files <repo>` (or `/files 1` for the first row) lists its
   quantizations and their sizes.
4. `/pull <repo> <type>` (or `/pull 3` for a row) downloads it, checked
   against its SHA-256. Esc stops it; the next `/pull` of it carries on.

From a terminal: `peer-llm models search qwen3.5`, `peer-llm models files
<repo>`, `peer-llm models pull <repo> <quant>`, `peer-llm models list`.

## Models: remove a model or use a GGUF file you have

`/rm <model>` removes a model from this device. `/import <file.gguf>` uses a
GGUF file already on this device without copying it. From a terminal:
`peer-llm models rm <id>` and `peer-llm models import <file>`.

## Models: why this device cannot run a model

A model needs memory for its weights and its context. `/models` and
`/files` say how each fits this device. One that says Needs your mesh runs
only split across your devices: add a device to your mesh (`/create`, then
`/join` on the other device) and have it lend memory (`/lend on`).
`/memory <GB>` caps what this device lends, and `/memory auto` lends what it
can spare. A shorter context (`/ctx 4096`) takes less memory, from the next
start.

## Meshes: create a mesh and add a device

1. On this device, `/create Home` makes a private mesh and shows its code.
   From a terminal: `peer-llm create Home`.
2. On the other device, `/join <code>` in its chat, or `peer-llm join
   <code>`. On a computer with PeerSky: Settings, "AI / LLMs", "Join a
   mesh", paste the code and click "Join".
3. `/devices` lists the devices you reach, with their memory, models and
   round trip. `/mesh` lists your meshes.

Whoever has the code can join, so share it only with your own devices.
`/invite` shows the code again.

## Meshes: rename, leave, rejoin or forget a mesh

`/rename <mesh> <name>` changes what this device calls it. `/leave <mesh>`
leaves it and keeps its code, so `/rejoin <mesh>` joins it again without
the code. `/forget <mesh>` drops a left mesh and its code from this device.

## Lending: run your other devices' requests here

`/lend on` runs your other devices' requests on this device, and `/lend
off` stops it. `/memory <GB>` sets the most memory to lend, such as
`/memory 8`, and `/memory auto` lends what this device can spare. From a
terminal: `peer-llm serve --memory 8`, or `--no-lend`. `--no-stage` keeps
this device out of models split across devices.

## Lending: split a model across devices

`/mode pipeline` splits a model across your devices, `/mode delegate` runs
each answer on one device, and `/mode auto` picks. A split needs the
devices close by: within a 25 ms round trip.

## Mesh memory: what your devices remember

With mesh memory off, the chat keeps no memory of its conversations: they
go when it ends, or with `/new`. To share memory with your other devices:

1. `/mesh-memory on` puts this device in the mesh memory pool. In PeerSky,
   "Share memory with my meshes" puts a computer or phone in it.
2. Ask as usual, such as "what is my dog's name?": your devices in the pool
   are asked what they remember about it, and it goes with your question
   (`◌ From what Studio remembers` above the answer).
3. This device keeps your questions here and their answers, so your
   computer and phone can recall them too. `/mesh-memory clear` forgets
   them; `/mesh-memory off` stops asking, keeping and sharing at once.

`/recall <words>`, such as `/recall p2pmd release`, shows what your devices
remember about it and sends it with your next message. `/recall` alone asks
for the newest. From a terminal: `peer-llm recall <words>`.

## Web search: search the web

Web search is on at first, as in PeerSky's apps. For a question that needs
it, the model writes searches, DuckDuckGo finds pages, this device reads
them, and the answer lists its sources. `/web off` turns it off and `/web
on` back on; the choice is kept. Only the searches and the page requests
leave this device. A link in a message is read the same way, with web
search on.

## Thinking: let a model think first

`/think on` lets models that reason think before they answer, and `/think
off` makes them answer straight away. Off at first. `--think` or
`--no-think` sets it for one run. A few models think whatever they are asked
(DeepSeek R1 and its distills): their thinking stays hidden like any other,
and only the answer is shown.

## Files: attach a file or a picture

Drop a file on the terminal window, or `/attach <file>`. It goes with your
next message. Text and code files up to 256 KB, and PNG, JPEG or GIF
pictures up to 9 MB for a model that reads pictures. Backspace on an empty
input takes the last one off.

## Public mesh: use or help strangers' devices

`/public on` joins the public mesh and shows its devices: nothing goes to
them and nothing of theirs runs here. `/use-public on` sends a prompt to a
stranger's device when none of yours can run it, and that device sees the
prompt. `/serve-public on` runs strangers' prompts on this device; it asks
first.

## Privacy: what stays on this device

Your chats stay in this process and go when it ends, unless mesh memory
is on. Prompts go only to your own devices, inside your private meshes,
encrypted, unless you turn on `/use-public`. With web search on (it is at
first, until `/web off`), the searches go to DuckDuckGo and the pages it
finds are opened. With mesh memory on, your questions and `/recall` words
go to your devices in the pool, and this device keeps your chats here for
them, readable by your user account only. A mesh code is the key to the
mesh: whoever has it can join. The data folder (`~/.peer-llm`, or `--dir`)
holds this device's keys: keep it private.

## Options: settings, context and the screen

`/ctx <tokens>` sets the context length, from the next start. `/guesses
on|off` guesses words ahead so answers come sooner. `/theme <name>` picks
one of PeerSky's browser themes. `/log` shows what the mesh noted in
passing. `/new` starts a new conversation, `/clear` clears the screen, and
`/exit` quits. What you set is kept in `cli.json` in the data folder.

## Terminal: run peer-llm without the chat

- `peer-llm serve` joins your meshes, lends this device and serves the
  local API, until Ctrl-C.
- `peer-llm chat "<prompt>"` asks the mesh once and prints the answer.
- `peer-llm meshes`, `create`, `join`, `invite`, `rename`, `leave`,
  `rejoin` and `forget` manage meshes.
- Options: `--dir <path>` (the data folder), `--name <name>`, `--port <n>`
  (local API, 11435 at first) or `--no-api`, `--lan-port <n>` or
  `--no-lan`, `--no-relay`, `--memory <GB>`, `--no-lend`, `--model <name>`,
  `--max-tokens <n>`, `--ctx <n>`, `--mode <m>`, `--public`,
  `--use-public`, `--serve-public`, `--bootstrap <host:port>`, `--llama
  <dir>`, `--no-guesses`, `--version` and `--help`.

## Local API: use peer-llm from other apps

While the chat or `peer-llm serve` runs, apps on this device reach your
mesh at `http://127.0.0.1:11435/v1` (OpenAI) and `http://127.0.0.1:11435`
(Ollama). `--port <n>` picks another port and `--no-api` turns it off.
