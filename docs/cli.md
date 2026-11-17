# The ai-mesh command

`ai-mesh` runs a node from a terminal: on a home server, a spare laptop, or
any computer with Node.js. It manages meshes and models and can ask the mesh
something. The code is `bin/ai-mesh.js`.

```sh
npm install -g @p2plabs/ai-mesh   # then: ai-mesh <command>
npx @p2plabs/ai-mesh <command>    # or without installing
node bin/ai-mesh.js <command>     # from a clone of this repo
```

```
ai-mesh [command] [options]
```

With no command it runs `serve`. Options may come before or after the
command.

## Commands

| Command | What it does |
| --- | --- |
| `serve` | Join your meshes, lend this device and serve the local API (the default) |
| `create [name]` | Create a private mesh and print its code |
| `join <code> [name]` | Join a private mesh with a code from another device |
| `meshes` | List the meshes this device is in |
| `invite [id]` | Print a mesh's code again |
| `leave <id>` | Leave a mesh |
| `models search <query>` | Search Hugging Face for GGUF models |
| `models files <repo>` | List a repository's quantizations and sizes |
| `models pull <repo> <quant>` | Download a model, checked against its SHA-256 |
| `models import <file>` | Use a GGUF file already on this device |
| `models list` | List this device's models (also plain `models`) |
| `models rm <id>` | Remove a model; an imported file stays where it is |
| `chat <prompt>` | Ask the mesh, print the answer and where it ran |
| `help` | Show the help |

### Meshes

`create`, `join`, `meshes`, `invite` and `leave` work on the data folder
only and open no network connection. A `serve` that is already running
picks up a change when it restarts.

```sh
$ ai-mesh create Home
mesh 0ccd38983677 created. Add a device with this code:

aimesh1nhxcwy74f83m3uhxqphpgbe7d9q4rrbzktmchbgrpda6d7c75wcuhua

Whoever has the code can join, so share it only with your own devices.

$ ai-mesh meshes
0ccd38983677  Home  joined 2026-11-03
```

The name after `create` or `join`, one word or several, is what this device
calls the mesh; it is not sent to other devices. `join` takes the code in
any case, and with spaces or line breaks in it when it is in quotes.
`invite` and `leave` take the mesh's name or the start of its id, and
refuse one that fits two meshes. `invite` needs no id when the device is in
one mesh only.

### serve

Starts the node and runs until Ctrl-C (or SIGTERM). The first start
downloads the pinned llama.cpp build for this platform (12 to 38 MB) into
`cache/llama` in the data folder, with its progress on stderr, and checks
its SHA-256, unless `--llama` names a build. When the download fails, it
stops and says so; `--llama` can then name a build you already have.
`chat` gets llama.cpp the same way.

```
ai-mesh node 5b407a71dc33 "Studio"
  llama.cpp b12063, Apple M5
  lending 23 GB, 1 model(s) here
  local API: http://127.0.0.1:11435/v1 (OpenAI) and http://127.0.0.1:11435 (Ollama)
  in mesh Home
```

With `--no-lend` the third line says `not lending`.

After that it prints the list of peers whenever it changes:

```
peers:
  Desktop  internet  not lending  38 ms  no models
  Laptop   LAN       lends 12 GB   2 ms  qwen3.5-0.8b:q4_0, gemma-3-1b:q4_0
  2 devices, 35 GB together
```

Each of your devices gets a line: its name (or the start of its id),
whether it is on the LAN or reached over the internet, the memory it lends
or `not lending`, the round trip once one is measured, and its first three
models. The last line adds up this device and the peers that lend. With
`--public`, the public mesh gets one line, how many devices and what they
lend, and does not count in the total. `peers: none` means the last one
left.

Round trips and free memory move a little with every advert, so the list
keeps a figure it showed until a round trip moves by more than half and
more than 3 ms, or lent memory by more than a tenth and more than 0.5 GB.
The list prints again only when it reads differently.

It also prints a line when it splits a model across devices. Warnings go to
stderr, the same one at most once a minute. A second Ctrl-C stops it
without waiting for a slow close.

### models

```sh
ai-mesh models search qwen3.5
ai-mesh models files ggml-org/Qwen3.5-0.8B-GGUF
ai-mesh models pull ggml-org/Qwen3.5-0.8B-GGUF Q4_0
ai-mesh models import ~/Downloads/Qwen3.5-0.8B-Q4_0.gguf
ai-mesh models list
ai-mesh models rm qwen3.5-0.8b:q4_0
```

- `search` lists up to 20 repositories, most downloaded first, and says
  which are gated.
- `files` lists the quantizations from the smallest, with the number of
  files of a split model, and marks one with shards missing.
- `pull` takes the quantization in any case. A split model is one download.
  Progress goes to stderr, then it prints `ready: <alias> (<id>)`. A
  download that breaks off resumes, and one stopped with Ctrl-C resumes on
  the next `pull` of the same model.
- `import` hashes the file, with its progress on stderr, and records where
  it is, without copying it. For a split model, give the first file
  (`-00001-of-0000N.gguf`).
- `list` prints each model's id, alias, size and the repository it came
  from (`local file` for an imported one).
- `rm` takes the model's alias or the start of its id. It deletes a
  downloaded model's files; an imported file is left alone.

### chat

```sh
$ ai-mesh chat "Say hi in three words" --no-think --max-tokens 30
Hello!
(delegate on Studio)
```

The prompt is every word after `chat`. When the device is in a mesh (or
`--use-public` is set), it waits for peers before it plans: up to 5 seconds
for the first one when this device has a model, and up to 20 seconds for a
device that can run the request when it has none, since a first connection
over the DHT can take that long. The answer goes to stdout; reasoning, if the
model thinks, and the line that says where it ran go to stderr. That line
names the mode and the device, with the number of devices for a split, such
as `(pipeline on Studio, 3 devices)`, and says `on the public mesh` after
the device when a stranger's device ran it.

`--model` picks the model by its alias, name or id. `--model auto` lets the
mesh pick the smallest model that is up to the prompt
([Model auto](sdk.md#model-auto)), and the line says which one and why:

```sh
$ ai-mesh chat "What is the capital of France?" --model auto --no-think --max-tokens 8
The capital of France is **Paris**.
(delegate on Studio, qwen3.5-0.8b:q4_0 picked for a level 1 request: short question)
```

When the device running the answer fails part way, another one carries it
on ([When a device fails](sdk.md#when-a-device-fails)), and the line ends in
`carried on from Laptop after 70 tokens`, once for each move.

`chat` starts a node of its own, without the local API, and stops it at the
end. Do not point it at the folder of a running `serve`: the two would be
the same device to the mesh. Ask a running node through its
[local API](local-api.md) instead.

## Options

| Option | Default | Used by | What it does |
| --- | --- | --- | --- |
| `--dir <path>` | `~/.ai-mesh` | all | The data folder |
| `--name <name>` | host name | serve, chat | How this device shows to your meshes |
| `--port <n>` | 11435 | serve | Local API port; 0 takes any free port |
| `--no-api` | | serve | Do not serve the local API |
| `--lan-port <n>` | 49801 | serve, chat | UDP port of the LAN DHT |
| `--no-lan` | | serve, chat | Find peers over the internet only |
| `--bootstrap <host:port,...>` | public DHT | serve, chat | DHT bootstrap nodes, for a network of your own |
| `--memory <GB>` | what the device can spare | serve, chat | Most memory to lend |
| `--no-lend` | | serve, chat | Use the mesh without running requests for others |
| `--no-stage` | | serve, chat | Do not lend memory for split models |
| `--public` | | serve, chat | Also join the public mesh |
| `--serve-public` | | serve, chat | Run requests for public peers (implies `--public`) |
| `--use-public` | | serve, chat | Send requests to public peers when your own devices cannot run them (implies `--public`) |
| `--mode <m>` | `auto` | serve, chat | `auto`, `delegate` (one device) or `pipeline` (split) |
| `--ctx <n>` | 8192 | serve, chat | Context length, at least 512 |
| `--model <name>` | this device's first model | chat | The model to ask: its alias, name or id, or `auto` for the smallest one up to the prompt |
| `--max-tokens <n>` | | chat | Longest answer |
| `--no-think` | | chat | Ask models that reason to answer straight away |
| `--llama <dir>` | the pinned download | serve, chat | A llama.cpp build to use instead |
| `-v`, `--version` | | | Print the version |
| `-h`, `--help` | | | Show the help |

- `--name` defaults to the host name without `.local` and similar endings,
  with dashes and underscores as spaces.
- `--lan-port` is the UDP port hyperdht-mdns uses for LAN discovery. Two
  nodes on one computer need two ports, and a firewall must let UDP through
  on it and on mDNS (5353).
- `--memory` is in GB of 1024³ bytes. Without it the device lends what
  llama.cpp can use: the GPU's free memory (less a margin on Apple silicon,
  where the system shares it), or free RAM less a margin on a computer
  without a GPU.
- `--bootstrap` takes `host:port` pairs separated by commas; put IPv6
  addresses in brackets.
- `--use-public` sends a request to a public peer only when this node and
  your own meshes cannot run it. See
  [security.md](security.md#the-public-mesh).
- `--mode` is the scheduler's default for every request this node plans,
  and for the one `chat` sends.
- `--ctx` sets both the context llama-server runs with and the one the
  scheduler plans memory for.
- `--llama` should hold the same build, b12063. ai-mesh reports b12063
  whatever the folder holds, and only the RPC protocol version is checked
  when a model is split.
- There is no option for an API key or for more browser origins on the
  local API; apps that need them use [`createNodeMesh`](sdk.md).

## Environment

| Variable | What it does |
| --- | --- |
| `HF_TOKEN` | Hugging Face token, for gated models. It is sent to the Hub (or the mirror in `HF_ENDPOINT`) only, never to the servers downloads are redirected to. |
| `HF_ENDPOINT` | A Hugging Face mirror |
| `NO_COLOR` | Any value but an empty one: no colors |
| `FORCE_COLOR` | `1` (or `2`, `3`, `true`, empty): colors even into a pipe or a file. Any other value, such as `0`, turns them off. It comes before `NO_COLOR`, the way Node reads the two. |

On a terminal the output has colors: what went right in green, the `serve`
banner in blue, warnings and notes in yellow, errors in red, and commands
to run in cyan. stdout and stderr are each checked on their own, so
`ai-mesh serve > log.txt` writes plain text to the file and still shows
warnings in color.

llama.cpp reads options from `LLAMA_*` variables, so ai-mesh starts its
llama.cpp programs without any of them, except `LLAMA_CACHE`, which it sets
to its own cache folder.

## The data folder

| Path | What is in it |
| --- | --- |
| `state/` | `identity.json` (this device's keys), `meshes.json` (the secrets of its private meshes), `reputation.json` (scores of public peers). The folder is readable by this user only. |
| `models/` | `index.json` and one folder per downloaded model, named by its id |
| `cache/llama/` | The pinned llama.cpp build, in `b12063/` |
| `cache/run/` | The running llama.cpp programs and llama-server's keys, so the next start can stop programs a crash left behind |
| `cache/rpc/` | Model tensors another device sent while this one lent it memory |

Whoever can read `state/` can join your meshes as this device, so keep the
folder private and out of backups you share.

## Exit codes

| Code | When |
| --- | --- |
| 0 | Done, or `serve` stopped with Ctrl-C |
| 1 | An error; the message is on stderr |
| 130 | `chat` stopped with Ctrl-C, or `serve` stopped with a second Ctrl-C |
