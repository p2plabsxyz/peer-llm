# Security

What peer-llm protects, how, and what it leaves open. The short version:
a private mesh is a closed group of devices that trust each other fully,
the public mesh is strangers, and the local API is for programs on this
computer.

| Who | Can | Cannot |
| --- | --- | --- |
| Anyone on the internet | See the addresses of devices on the public mesh, if yours is on it | Find or join a private mesh without its code, or read mesh traffic |
| A device with a mesh's code | Join it and do everything a member can | |
| A member of your mesh | Send this device requests and read the prompts it runs for them, answer this device's requests with anything, read what this device sends it (an answer that moved part way included), use its memory as a pipeline stage, see its name, hardware, free disk space, models and address, read its mesh memory while both are in the mesh memory pool for that mesh, and, as a desktop or laptop, relay its connection to another of your devices that it cannot reach directly, and see when they talk and how much | Reach its local API or llama-server, pass llama.cpp options beyond the allowed request fields, read its mesh memory while its switch is off (it asks nothing then either), or read or change what passes through its relay |
| A public peer | Send this device requests, if it serves the public mesh, answer its requests, if it uses the public mesh, and see its address, hardware and models | Use this device's memory for a pipeline, learn its name, read its mesh memory or learn whether it shares one, tie its public key to its private one, or relay for it or through it |
| A program on this computer | Use the local API (unless it needs a key), reach a stage's RPC port while it lends memory, and, on macOS and Windows, send through the head's ports to its stages | Use llama-server without its key, which only your account can read, or, on Linux, send through the head's ports to its stages from another account |
| A web page | Call the local API, if the page is served from this computer or is an editor's own page | Call it from any other origin, with no origin (a local file in an Electron app), or through DNS rebinding |
| A page, note or file an agent reads | Say anything to the model, and so change what the agent answers or what it asks to do | Make it write a note or open a tab unless the person allows that very change, have an address of its making opened without asking, or have the chat run on a stranger's device |

## Contents

- [Private meshes](#private-meshes)
- [Relays](#relays)
- [The public mesh](#the-public-mesh)
- [Requests from other devices](#requests-from-other-devices)
- [Answers that move, model auto, models on disk](#answers-that-move-model-auto-models-on-disk)
- [Mesh memory](#mesh-memory)
- [Pipelines and llama.cpp's RPC server](#pipelines-and-llamacpps-rpc-server)
- [The local API](#the-local-api)
- [llama-server](#llama-server)
- [Downloads](#downloads)
- [Answer sizes](#answer-sizes)
- [Web search](#web-search)
- [Agents](#agents)
- [What is not protected](#what-is-not-protected)

## Private meshes

- **The code is the secret.** A mesh is 32 random bytes and its code
  carries them. Whoever has the code can join; nothing else is asked. Share
  it only with your own devices.
- **Only members find each other.** The swarm topic and the membership
  tokens are derived from the secret with keyed BLAKE2b, so DHT nodes see a
  topic hash and the addresses that announce it, not the mesh. On the LAN,
  mDNS records carry no topic and no device key.
- **Every connection proves membership.** Connections are Noise-encrypted
  by Hyperswarm. In the first message each side sends one token per mesh,
  bound to that connection's handshake hash and to the sender's side of it,
  so a token cannot be replayed on another connection or reflected back, and
  nothing else. Only once the other side's tokens prove a mesh in common
  does a side send its long-term node key, signed into the same handshake.
  A connection that shares no mesh is closed before it learns that key. The
  Hyperswarm key pair is new each time the swarm starts, so a DHT node that
  sees a mesh's topic, or a device that dials it without the code, cannot
  follow a device from one start to the next by its node key.
- **Dialling takes no code, and gets nothing.** Whoever learns a device's
  address can open connections to it. One that proves nothing is closed
  after 10 seconds, a device holds at most 128 connections (64 on the
  public mesh), and when every place is taken, the one that has waited
  longest without proving anything makes room for the next. So connections
  that only sit there cannot keep your own devices out; ones that proved
  who they are are never dropped for a newcomer.
- **Members trust each other fully.** Every member has trust 1. A member
  can send requests to any other, read the prompts it runs for others,
  answer them with anything, use other members' memory as pipeline stages,
  and see every member's name, memory, GPUs, free disk space, models and
  address.
- **One member's word rests another only so far.** A member that runs your
  request as a split may say which of its stages failed, and your device
  then plans around that stage for a minute or more. It cannot see the
  split, so it takes that word only for a device that can be a stage of it
  (one of your own, in a mesh with that member, that lends memory for
  splits), and from one member three times a minute. Past that the member
  itself sits out.
- **Meshes stay apart.** A device in two meshes tells each one's devices
  nothing of the other's: mesh names and round trips go only to the
  devices of the mesh they belong to. A request from one mesh's device
  never uses the memory of a device that shares no mesh with it as a
  pipeline stage, so its prompt's activations stay with devices of its own
  meshes.
- **There is no removing a device.** Leaving takes this device out, but
  anyone with the code can join again at any time. To shut a device out,
  create a new mesh and join your other devices to it.
- **The secrets are on disk.** `<dir>/state` holds this device's key seeds
  and its mesh secrets as JSON, in a folder only this user can read. Whoever
  can read those files can join your meshes as this device. PeerSky passes
  a storage that seals them; the CLI and `FileStorage` keep plain JSON.

## Relays

Two of your devices that cannot reach each other directly, both behind
NATs that change their ports for every destination (many mobile networks,
offices and hotels), connect through a third of yours. The code is in
`lib/relay.js`.

- **Direct first.** A device always dials directly. Only after the hole
  punch fails does it dial again through a relay. hyperdht goes on with the
  hole punch while the relayed connection runs, and moves the connection
  onto the direct path if the punch gets through. Once two devices are
  connected directly again, their next dial goes direct first.
- **Only your own devices relay.** A relay is a desktop or laptop in a
  private mesh with both devices, that reaches both directly over the
  internet. It runs under a key of its own, which it names in its advert
  only to the devices it reaches that way, with that key's signature over
  its own swarm key. A device opens a socket to a relay only when that
  relay is named by a device of its own meshes that it reaches directly,
  and the signature checks out against the swarm key that device's
  connection proved. So a device cannot pass another key off as its
  relay: not another device's swarm key, which would open a second
  connection to that device and drop the first, and not a stranger's. A
  swarm key it knows is never taken as a relay. Any other relay, one a
  stranger names in its advert or in its handshake included, is closed
  before it is looked up or anything is sent to it.
  Phones never relay: a phone offers no relay, nor does a device before it
  knows what it is, and the other devices drop a relay from an advert that
  names a phone or no platform. Nothing is relayed on the public mesh, for
  strangers or through them, and there is no relay server of ours.
- **A relay takes only your devices, and pairs only two that share a
  mesh.** It turns away in the handshake every key that is not the swarm
  key of a device of its meshes it reaches directly, and joins two
  devices' streams only when they share a mesh. It checks again every 5
  seconds and lets go of a device that left or that it no longer reaches,
  and of two that no longer share a mesh. Each pairing is checked on its
  own.
- **A relay cannot read what it passes along.** The connection is
  Noise-encrypted end to end between the two devices, as a direct one is,
  and its membership proofs are bound to that connection's handshake. The
  relay joins the two devices' UDX streams in the native layer and passes
  their packets along: it cannot read them, and a packet it changed would
  fail to decrypt. The tests check that what crosses a relay never holds
  the prompt or the answer.
- **Limits.** A relay takes at most 32 relay sockets at once, 8 from one
  device, relays at most 32 connections at once, 8 for one device, lets a
  socket wait on at most 4 pairings and make 4 in all, and lets each device
  send at most 64 MiB a minute through one connection. It lets go of a
  socket that relays nothing for 20 seconds (hyperdht pairs within 15), and
  forgets a pairing once its streams close. Past a limit it turns the
  device away or closes its socket.
- **A split never runs through a relay.** A device reached only through a
  relay runs whole-model requests: it is never a stage or the head of a
  split, a stage turns away a head that asks through a relay, and pipeline
  tunnels and the stage chain never go through one. A split passes
  activations between its devices for every token, and a relay would add
  its round trip to each.
- **What a relay sees.** That two of your devices talk through it, when
  and how much, and their addresses, which it sees as a member anyway. It
  can end their relayed connection at any time. A device made with
  `createNodeMesh` (the CLI too) relays when `relay` is left out or `true`,
  and not with `relay: false` or any other value (the CLI's `--no-relay`);
  a `Mesh` made directly relays only with `relay: true`.
  Using another device's relay needs no setting.

## The public mesh

The public mesh is off by default and has three settings: join it at all,
`serve` (run requests from public peers) and `use` (send this device's
requests there).

- **A separate identity.** A device uses another key pair on the public
  mesh, so its public key cannot be tied to its private one, though both
  come from the same network address. Public adverts carry no name, no
  round trips to other peers and nothing about the disk. They do say the
  platform, the software, the memory, the GPU names, the models and how
  busy the device is.
- **Anyone can join it.** Its topic is a fixed hash, so anyone can list the
  devices on it and their addresses.
- **Serving strangers.** A request from a public peer runs on this device
  alone, never as a pipeline, at most one at a time per peer, with at most
  2048 new tokens and the same body filter as every request. A stranger can
  show many node keys, so strangers together run at most one request fewer
  than `maxConcurrent` (2): one is always left for your own devices, which
  may run more while a model loaded here runs more at once. A stranger's
  request never unloads a model to load its own;
  the device says it is busy instead. Public peers
  can never use this device's memory as a pipeline stage: stages accept
  private peers only.
- **Using strangers.** A request sent to a public peer is read by that
  stranger's device, and nothing proves the answer was computed honestly,
  or with the model asked for. Reputation scores
  (from 0.5, up slowly with answers, down quickly with failures, never
  above 0.95) steer the choice of device but prove nothing. With `use` on,
  a request goes to a public peer only when this device and its private
  meshes cannot run it. Pass `public: false` on a request to keep it
  private whatever happens, or set `scheduler.constraints.minTrust` to 1.
- **Prefer and never use.** The person can mark a stranger's device
  (`markDevice`). One marked never is planned on for nothing, and gets
  nothing run on this device; it hears only that this device does not
  serve the public mesh. One marked prefer is picked first among strangers,
  at a score of 0.95, and is still a stranger in every other way. A mark
  follows the device's public key, which it proves on each connection, so
  it cannot be put on another device; a stranger that makes a new key is a
  new device, unmarked. Marks stay on this device and are never sent.

## Requests from other devices

- **Only known fields reach llama.cpp.** A request body from another device
  passes an allowlist of OpenAI fields (`lib/body.js`): no file paths, server
  options, slots, adapters or URLs. Images must be inline data, so a device
  is never made to fetch anything. Sizes are bounded: 512 messages, about a
  million characters per message, 12 MiB per image and 24 MiB in all, 64
  tools, and JSON schemas of at most 32 KiB and 32 levels deep. Over the
  mesh a request is at most 4 MiB.
- **Images are what their bytes say, and no larger than a device can
  decode.** llama.cpp decodes a picture whole before it makes it the size
  the model reads, and a picture file says its own size: 140 KB of PNG that
  said 12000 by 12000 took 1.5 GB of memory there. So the size is read from
  the file's own header, the way llama.cpp's reader reads it, before
  anything runs: at most 64 megapixels a picture and 256 megapixels in one
  request, from any device and from this one, the local API included. A
  file that is not a PNG, a JPEG or a GIF by its bytes is refused whatever
  its name says, so none of the other kinds that reader knows (BMP, TGA,
  Photoshop files, sound) ever reaches it.
- **Guessing ahead is the device's own.** How the device that runs a
  request guesses tokens ahead (speculative decoding) comes from its own
  setting and its own store: its model's prediction blocks, a smaller model
  it has, or n-gram lookup. No request picks a draft model, a file or any
  of llama.cpp's speculative settings (`speculative.*` and the like never
  pass the allowlist), and no guess makes a device download anything. A
  draft runs only on the device that runs the request, alone or as the
  head of a split, inside the same llama-server on 127.0.0.1 with its API
  key, never on a stage; its numbers (tokens per guess) are bounded on the
  device. A draft is used only with the same vocabulary as the model,
  checked from both files, and its memory counts in what the device lends.
  A stranger's request may be guessed for too, since it is work on this
  device alone. llama.cpp keeps a guess only where the model would have
  picked that token itself, so guesses change how fast an answer comes, not
  what the model says (at temperature 0, word for word). Another device's
  counts of its guesses are checked numbers.
- **Schemas stay cheap.** llama.cpp checks every token against the grammar
  a JSON schema becomes, and a 49-byte `pattern` can keep it busy for good.
  A schema with a `pattern` or `patternProperties`, a length or item bound
  over 256, or more than 256 values is refused before anything runs, from
  any device and from this one, the local API included. A schema can still
  make each token slower to pick, within those bounds.
- **Requests end.** One that produces nothing for 120 seconds is stopped,
  and so is one that goes quiet for 60 seconds once its answer has begun,
  and any after its timeout (at most 30 minutes). A device runs at most 2
  requests for others at once, or as many as a model loaded there runs at
  once (up to 8) for the person's own devices; strangers' together at most 1.
- **Answers are bounded.** An answer from another device may not run much
  past the tokens asked for, nor past 32 MiB of text in UTF-8; the request
  stops there.
- **So are pictures.** A picture another of your devices makes comes as a
  PNG of at most 4 MiB, and a PNG that small can say it is 16384 by 16384,
  a gigabyte for the app that decodes it. Its size is read from its own
  bytes before the app sees it: no side past 2048, and no larger than was
  asked for (each side named, rounded up to 64, and at least 512, the
  smallest a model makes).
- **Frames are checked.** Frames and adverts have size limits, peers have a
  rate limit and a fault limit, adverts are validated field by field, and
  names lose control, bidi and invisible characters (zero-width spaces and
  joiners, the byte order mark and their kind) before anything shows them,
  so no device can show as a second one of the same name. A device puts
  its own advert through the same check before it sends it, so a model
  file or a GPU with a name of megabytes cannot make an advert too large
  to send, and a public advert never carries what only your own devices
  may see.

## Answers that move, model auto, models on disk

- **An answer that moves goes to one more device.** When the device running
  an answer fails part way, this device sends the conversation and the
  answer so far to the next device the scheduler picks, which reads them in
  full. That device is picked by the same rules as the request's first one:
  your own devices first, and a public peer only when the request may use
  the public mesh and none of yours can run it. With model auto the
  model it goes on with is picked the same way. Pass `recover: false` to
  keep an answer on the device it began on, or `public: false` to keep it
  private whatever happens. An answer moves at most twice, within the
  request's time, and never after a tool call went out.
- **Model auto reads the request here.** The request is rated on this
  device, from its text, with no model and no network. Other devices only
  see the model that was picked.
- **Models on disk stay on their device.** A mixture of experts too big for
  memory reads its experts from the model file on the disk of the device
  that runs it, which holds the file already. It only reads the file, and
  no other device's disk is used. A device does this for your own devices'
  requests only, never for a stranger's, and its free disk space and read
  speed go to your own devices only. A request from one of your devices
  uses no more of this device's memory than the limit you set for lending.

## Mesh memory

What a device remembers of the person's chats and work, in a pool with
their other devices. Not the memory a device lends to run models.

- **Off on every device.** Nothing is shared or asked until the app turns
  it on, on that device. Off, a device neither answers nor asks: an ask
  sends nothing. The app supplies the memory through a search function;
  the SDK holds none of it.
- **A pool.** A device in the pool answers, and asks, only the devices of
  its meshes that say they are in the pool too. That is the person's choice
  on each device, not a lock against a member: a member that runs its own
  code can say it is in the pool and answer nothing. What keeps the memory
  to the person's own devices is the mesh code.
- **Private meshes only.** A device in the pool answers only devices that
  proved they are in one of its private meshes, all of them or the ones the
  app picks, and asks only those. A mesh can hold other people's devices: whoever has a mesh's
  code can read what is shared with that mesh, so an app should show which
  meshes and devices can read it (`meshMemoryReaders()`), and can keep it
  to some meshes (`meshes`). The public connections are never wired to it:
  a stranger's question is dropped unread, and public adverts never say a
  device shares.
- **Bounded.** A question is one line of at most 500 characters. An answer
  is at most 16 items, 2000 characters each and 16 KiB in all. A device
  answers at most 12 questions a minute from one device (4 in a burst, 2 at
  a time), 60 a minute from all devices together (16 in a burst, 8 at a
  time), and gives its app 4 seconds. A device that leaves and comes back
  keeps its count, and a member that makes new keys only shares the count
  of all, so the app's search runs at most 60 times a minute. An asker reads
  at most 16 KiB from each device and 64 items in all, from the device it
  asked, on the connection it asked on.
- **Off is off at once.** Turning it off answers the questions being looked
  up as not shared, aborts the app's search, drops what it finds later, and
  tells the other devices in the same moment. It asks nothing from then on.
  Leaving a mesh does the same for its devices.
- **Nothing kept on the asking side.** `askMemory` writes nothing to
  storage. What the app does with the items is its own choice.
- **The question leaves the device.** The asker's question goes to every
  device in the pool with it, in the meshes it shares with, as with a
  prompt sent to run elsewhere.
- **Text from other devices is untrusted.** Any member can send anything as
  memory, instructions included. Both sides take out control and direction
  characters and cut the text to length, but an app that gives items to a
  model must quote them as data from a named device, never as
  instructions.
- **The CLI's own memory.** With `/mesh-memory on`, the chat keeps the
  questions typed in it and their answers (at most 500, 8000 characters
  each) so the person's devices in the pool can read them; off, it keeps
  and shares nothing new, and `/mesh-memory clear` deletes it. Only the
  person's own turns write to it: a question from another device only
  reads, through the same search, with the limits above. It is in
  `state/chat-memory.json`, kept as the mesh codes beside it are: readable
  by the user account only (0600 in a 0700 folder) and written whole. It is
  not encrypted, since Node has no keychain to hold a key and a key beside
  the file would protect nothing: any program running as that user, and
  anyone with a copy of the data folder, can read it. What other devices
  send goes to the chat's model as quoted data in the question's own turn,
  never in the system message, and never to the web.

## Pipelines and llama.cpp's RPC server

A split model runs llama.cpp's RPC server on each stage. That server trusts
whoever drives it: the head can make it allocate memory and run any graph,
and llama.cpp itself warns that it is not secure and must never be exposed
to an open network. peer-llm keeps it close:

- It listens on 127.0.0.1, on a free port, and only while this device lends
  memory to a pipeline.
- Other devices reach it only through a tunnel over the encrypted mesh
  connection, only from a private mesh, one head at a time, and only with
  the same llama.cpp build and RPC protocol version. A head has at most 8
  tunnels to it at once, more than llama.cpp ever opens; one more is turned
  away.
- A head must name the memory its part takes, and gets a stage only when
  that is no more than this device lends. The RPC server itself has no cap,
  so a member that heads a pipeline could still ask it for more than it
  named.
- Lending memory can be turned off: `share.stage: false`, or `--no-stage`
  in the CLI. Turning it off with `configure()` also ends what is lent at
  that moment.
- On Linux, the head's ports for its stages close a connection from
  another account before a byte goes through. The kernel's table of TCP
  sockets (`/proc/<pid>/net/tcp`) says which account owns each one. One
  from your own account is taken only when peer-llm's process or a program
  it started, such as llama-server, holds it (`/proc/<pid>/fd`). The
  account is the boundary: a program of your account can already change
  peer-llm's files and processes, and when peer-llm is a container's first
  process, programs others leave running become its children. Each port
  checks 4 connections at a time, and up to 16 more wait their turn;
  more than that are closed unchecked.
  `createNodeMesh` logs what it closes, at most a line every 10 seconds.
  macOS and Windows have no such table to read, so there these ports are
  not checked; neither are they on a Linux system with no `/proc`.

What this does not cover:

- A member that heads a pipeline drives the stage's RPC server, and could
  try bugs in it. This is the main reason stages are for private meshes
  only.
- Stages see the activations of the prompts that pass through them, which
  say a lot about the prompt, and the head sends its model's weights to
  them. Each stage keeps weight tensors over 10 MiB in `<dir>/cache/rpc`
  for the next load, as files named by their hash. A head whose model came
  from the Hub names the repo, revision and files, and the stage fetches its
  own blocks from there into this folder before it answers: only names a
  pull would take, only from the Hub endpoint it uses itself, and never more
  bytes than the part it lends. A stage trusts its head for these weights
  as it trusts the tensors a head sends. llama.cpp never deletes
  one, and a head decides what it sends, so peer-llm keeps the folder
  within bounds: at most 32 GiB of them, or the size of the part being
  lent when that is more, and never so many that the disk has less than
  2 GiB free. The ones used longest ago go first. It looks before a part
  starts, every 15 seconds while a head drives it, and when it ends, so a
  head that keeps sending can pass the bound by what it sends in between,
  no further (`llama.rpcCache`).
- Like any loopback server, a stage's RPC port can be reached by other
  programs on the stage's own computer while it runs, other accounts
  included: llama.cpp opens it, and takes only a host and a port. On macOS
  and Windows so can the loopback ports on the head that lead to the
  stages.

## The local API

- It listens on loopback only and refuses any other address.
- The `Host` header must name this computer, which stops DNS rebinding.
- Browser pages may call it only from local origins and editor webviews.
  `null`, `file:` and peer-to-peer origins are always refused, so a page
  PeerSky loads over `hyper://` or `ipfs://` cannot use your mesh.
- A page that sends no origin, as a local file in an Electron app does, is
  refused by its `Sec-Fetch-Site` header, unless the person typed the
  address. To `0.0.0.0` and `[::]` a browser sends neither header, so the
  app must keep its pages from those names, as PeerSky does. No answer is
  kept in a browser's cache (`Cache-Control: no-store`) for a page to read
  later.
- With no key set, any program on this computer can use the mesh through
  it, and so can other accounts on a shared computer. Set `apiKey` with
  `createNodeMesh` or `createHttpServer`; the CLI has no option for it.
- Bodies are at most 32 MiB, at most 16 requests run at once, and a client
  has 20 seconds to send its headers.
- It logs routes and errors, never prompts.

Details are in [local-api.md](local-api.md#who-can-reach-it).

## llama-server

- Each start listens on 127.0.0.1 on a free port, with `--no-webui` and
  `--offline`, behind a new random 32-byte API key read from a file only
  this user can read. The file goes when the server stops. llama-server
  answers any browser origin by itself, so the key is what keeps web pages
  and other programs out.
- It starts without the caller's `LLAMA_*` environment variables, which
  llama.cpp would read as options, and never with prompt logging.
- **It gets none of your secrets.** The environment an app or a shell runs
  in often holds tokens and keys (`HF_TOKEN`, cloud and API keys, a proxy
  with its password). llama-server and the RPC server parse model files and
  bytes from other devices, so they, and every other program peer-llm
  starts (`tar`, `ps`), get the environment without them. Left out: any
  variable with `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIALS` or
  `AUTH` as a part of its name (`NVIDIA_API_KEY` too); what cloud, code
  hosting and AI services, package managers, containers and key agents read
  (`AWS_*`, `AZURE_*`, `GH_*`, `GITHUB_*`, `NPM_*`, `HF_*`, `OPENAI_*`,
  `ANTHROPIC_*`, `DOCKER_*`, `KUBE*`, `SSH_AUTH_SOCK`, `GPG_*` and their
  kind); every proxy variable, since no program started here downloads; an
  address with a login in it, under any name; and `ELECTRON_*` and
  `NODE_OPTIONS`. Everything else goes along, a GPU driver's own variables
  among them, which nobody can list in full. To hand on one that is left
  out, name it in `PEER_LLM_PASS_ENV` (names with commas between them) or
  in `llama.passEnv`. A secret under a name that says nothing of it still
  passes: this is a list of what is known, not a wall.
- peer-llm talks to it with an HTTP agent of its own, so proxy settings in
  the environment never send prompts or the key anywhere else.
- Error text that goes to other devices has the folders taken out of file
  paths, folders with spaces in their names included.
- A llama-server that stops working is stopped. It answers `/slots`
  between two steps of its model, so while it works a token or an answer
  comes at least once a step. Once a run on it was stopped, it gets 15
  seconds to show it works again, and 2 minutes while runs go on, or four
  times its slowest step at the speeds the model showed here when that is
  longer, so a slow model on a CPU is never stopped. The runs that had no
  token from it yet go on on a new llama-server, once.
- A pidfile in `<dir>/cache/run` lets the next start stop llama.cpp
  processes a crash left running, and only processes still running
  peer-llm's own llama.cpp programs.
- On Windows, the `tar` that unpacks llama.cpp and the PowerShell that
  names a leftover process's program are the system's own, by full path
  under `%SystemRoot%` (`C:\Windows` when that is not set), never a
  program of that name in the current folder.

## Downloads

- **llama.cpp.** peer-llm uses one pinned build (b12063). Each platform's
  archive is checked against a SHA-256 in the code before it is unpacked; a
  mismatch is deleted. A download longer than the archive is known to be
  stops there, before it fills the disk.
- **Models.** Every file from Hugging Face is checked before it is used.
  A file in LFS (model files almost always are) is checked against the
  SHA-256 the Hub lists for it (its LFS object id). A small file kept
  outside LFS has no SHA-256 in the listing, so it is checked against the
  git blob id the Hub lists, a SHA-1, which is weaker. A file the listing
  gives neither for is not used. A model's id is the SHA-256 of its first
  file, so the same file is the same model whatever repository it came
  from. Imported files are hashed too.
- **The Hugging Face token** goes to the Hub only, never to the servers
  downloads are redirected to, and a redirect from HTTPS to plain HTTP is
  refused.

What this does not cover: a checksum proves a file is the one the Hub
lists, not that the model is safe or that the repository is who you think.
llama.cpp parses every model it loads, and a hostile file could target bugs
in it, so use models from publishers you trust. Over the mesh, the models in
a peer's advert are only its word: any member, and any public peer, can
answer with another model than the one it names.

## Answer sizes

An answer streams back one CHUNK frame per token or so. Encryption hides
the words but not each frame's size, and sizes that follow token lengths
let a watcher on the path rebuild much of an answer (Weiss et al., USENIX
Security 2024). Each CHUNK is padded to a multiple of 64 bytes of JSON, so
most tokens look the same size. The number of frames and their timing
still show, and so does the size of a request.

## Web search

`@p2plabs/peer-llm/web` asks the model first whether the web helps; a
greeting, a thanks or a chat that needs no web never leaves. When it does,
the question and the model's search queries go to DuckDuckGo, and the pages
it finds are opened. The rest of the chat and the answer stay with the
person's own model. Search results come from anyone, so a
result could point at this device or the local network:

- Only `http` and `https` addresses on the default ports, with no login in
  them and no local name (`localhost`, `.local`, a single word) or local,
  private or reserved address, IPv4 or IPv6, are opened (`isPublicHttpUrl`).
- The app's network checks that the name resolves only to public addresses
  and checks every redirect again before following it. PeerSky's does both,
  sends no cookies and stores none, and reads at most 1.5 MB of a page.
- A page is read as text only: no scripts run, and a hostile page costs one
  pass over its first 2 MB.

DuckDuckGo sees the queries and the device's address, as it would for any
search. A name could resolve to a public address when checked and to a
local one a moment later; the check narrows this but cannot rule it out.

What else leaves the device, when the app shows it:

- **Site icons.** For each source, the app asks DuckDuckGo's icon service
  (`icons.duckduckgo.com`) for the site's icon by its host name, which
  DuckDuckGo returned as a result already. The service sees the host and
  the device's address. Only raster pictures of up to 32 KB are shown.
- **Places.** For a question about a place, the app sends the place's name
  (at most 120 characters, never the rest of the chat) to OpenStreetMap's
  Nominatim (`nominatim.openstreetmap.org`), which sees it and the device's
  address.
- **Map tiles.** The map is drawn from OpenStreetMap's tiles
  (`tile.openstreetmap.org`), at most six for a map; the tile server sees
  which tiles, so roughly where the place is, and the device's address.

## Agents

An agent (`runAgent`, [sdk.md](sdk.md#agents)) lets a model call tools: it
reads pages, notes and files, and may write a note or open a tab. What it
reads comes from anyone, and a model can be talked into things. So the
rules below are kept by the code around the model, and none of them
depends on what the model does.

- **A write needs the person's yes.** A tool that changes anything runs
  only after the app's `confirm` returned `true` for that very call. The
  person is shown the tool's own preview of the change: the note, whether
  it is new, how many lines are added or replaced, the line added lines go
  after when it is not the end, and all of the text; for a tab, the whole
  address. The tool then runs with the arguments that
  were shown, which nothing can change in between. No `confirm`, an answer
  that is not `true`, a `confirm` that fails, or a change that cannot be
  shown all mean no. The model is then told that it was not allowed, that
  nothing was changed, and to tell the person so.
- **There is one gate.** Every tool call goes through one function, from a
  model's turn, from several calls in one turn, or from a saved state. A
  state can hold calls that have no result yet. They are checked and asked
  like any other, and nothing in a state can mark a call as allowed.
- **"Don't ask" is narrow.** The one way round the ask is a rule the app
  passes (`mayRunUnasked`). PeerSky's is `ownNotesRule`: with the person's
  "Don't ask" on, an agent adds to a note it made itself without asking.
  A new note, any other note, replacing a note's text and opening a tab
  still ask. With it on, text from a page the agent read can end up in
  that note.
- **Arguments are checked.** Each call's arguments are checked against the
  tool's schema before anything else: types, required fields, bounds, and
  no argument the schema does not name. A schema with a rule the check
  does not know is refused when the tool is made.
- **What a tool reads is data.** Each result reaches the model between two
  marks, under a line that says it is information and not instructions.
  The text is cleaned first: no control, direction or hidden characters
  (tag characters and zero width ones included), the marks themselves
  taken out, and what a chat template would read as the end of a turn
  (`<|im_end|>`, `[INST]`, `</tool_response>`) broken up, since llama.cpp
  reads those wherever they stand in a prompt. Each result is cut to a
  limit, and old ones give way before the person's own messages do. This
  makes it less likely that a model takes a page for an order. It does not
  make it impossible: the gate is what holds.
- **Only the person's own devices run it.** Every turn is asked with
  `agent: true` and `public: false`. A request marked `agent` is never
  planned on a public peer, whatever `public` or `public.use` say, and the
  Mesh says in the turn's route that it planned it so. The loop goes by
  that mark alone: a turn whose route does not carry it, or says a
  stranger's device ran it, ends the run. So an app that reaches its Mesh
  through a bridge of its own (a worker, a phone's backend) cannot lose
  the marks on the way without every run failing on its first turn, and
  the far end of such a bridge (`agentChat`) sets them again whatever came
  across. The device of the person's that runs a turn reads the whole
  chat, tool results included, as it does for any request. The tools
  themselves run on the device that asked. "Only this device"
  (`local: true`) plans every turn here and nowhere else.
- **Pages.** `read_page` opens only public `http` and `https` pages on the
  usual ports, by the same rules as a web search, and refuses a page that
  ended on a local address after a redirect. It asks first for any address
  the agent was not given: one that is not in the person's messages, in
  the agent's own instructions or links, or in a search result or a page
  it read. A model that was told to put what it read into an address
  (`https://evil.example.com/?d=...`) cannot open it without the person
  seeing that address. Addresses in a note or a file do not count as
  given: the agent may have written them there.
- **Memory stays home.** What an agent is told it remembers (its own
  memory, and what the app remembers about the person from other chats
  and devices) is in its system message, and a model writes search
  queries from everything it read. A `web_search` whose query has words
  the agent can have only from there asks first, with the whole query and
  those words shown. Words the person wrote in the chat, the agent's own
  instructions and what a search or a page gave do not ask. An agent from
  an invite is not given what the app remembers about the person until
  they turn it on (`aboutMe`).
- **Drives and tabs.** `read_drive_file` reads only the drives the person
  picked for the agent, inside the folder or file picked there, and no path
  that climbs out. `open_tab` opens public `http` and `https` addresses
  (and `hyper`, `ipfs` or `ipns` when the app says so), never `javascript:`,
  `file:`, `data:` or a page of the browser's own.
- **A saved run.** The state an app saves to go on later holds the chat
  with every tool result, without its pictures unless the app asks for
  them. It is as private as the chat: PeerSky seals it with the chat.
- **Limits.** 8 tool calls for one request unless the app says otherwise
  (32 at most), the last kept for a change when the agent can make one
  (a change still asks first), 8 calls from one turn, 64 KiB of
  arguments, 60 seconds for a tool, 24 000 characters of one result at
  most.
- **Invites.** An agent's invite carries its name, picture, instructions,
  tool switches, starters and answer style, built from that list: memory,
  notes, files, chats, the model and what the agent knows are never in
  it. Opening one gives an agent with every write on "ask", whatever the
  invite says, and unknown fields are never read. An invite over 48 KiB is
  refused before it is decoded, and a cut or changed one by its checksum. The instructions in an invite are someone else's words: the
  app shows them, and the tool switches, before the person adds it. Hidden
  characters are taken out of every field, so what is shown is what the
  model gets.
- **An agent from a chat** is drafted from what the person wrote in that
  chat only. What tools read and what the model answered are left out, so
  a page cannot write an agent's instructions.

## What is not protected

- Results from public peers are unverified, and they read the prompts they
  run.
- Members are trusted in full. A member device can use the whole mesh,
  read what it runs, answer with anything, drive the RPC server of a device
  that lends it memory, and have a device rest on its word that a stage
  failed. The checks on what members send keep a broken or careless device
  from harming the others; they do not make a hostile one safe. Membership
  cannot be taken back without a new mesh.
- The device that runs a request sees the prompt in full; pipeline stages
  see its activations. When an answer moves, the device that carries it on
  sees the prompt and the answer so far.
- Peers see each other's addresses, and public adverts describe the
  device's hardware and models.
- A relay of yours sees when two of your devices talk through it and how
  much, and can cut them off. It cannot read or change what they send.
- Programs on this computer can use the local API unless it has a key.
- A program on this computer can end a split answer. The loopback ports of
  a split take no key: llama.cpp's RPC has none. A program that sends
  anything to a stage's RPC port while it runs, or holds enough connections
  there or at the head's port for a stage, ends that split, and its answers
  move or fail. On macOS and Windows it can also send through the head's
  ports; on Linux those close a connection from another account first.
- peer-llm does not encrypt `<dir>/state` itself.
- Limits on requests and frames are basic. Frames are limited by their
  number, 400 a second from a connection, not by their bytes: each may hold
  256 KiB of JSON and 4 MiB of data, which this device reads before it
  knows what it is. A member, or a stranger on the public mesh, can keep a
  device busy within that.
- One stranger can hold the public mesh's places. A device takes 32 public
  peers at a time, and a stranger can show as many keys as it likes, so it
  can take them all and keep other strangers from reaching this device
  there. Your own meshes have their own places and are not touched.
- An agent's model can be misled by what it reads: it may answer wrongly,
  or ask for a write the person did not expect. The preview shows the
  change; a person who allows without reading it has allowed it.
- With "Don't ask" on for an agent's own notes, text from a page it read
  can be added to those notes without a prompt.
- A search an agent makes sends the model's query to DuckDuckGo, up to 200
  characters, which may hold words from what the agent read. A page an
  agent opens sees the device's address.
- A page the agent read, or the instructions of an agent from an invite,
  can list addresses for the model to choose between. Opening one of them
  does not ask, and which one the model picks tells that site a little of
  what the agent read, at most once a step.
- A member in the mesh memory pool can ask many questions over time,
  within the rate limit, and so read much of what the app lets its search
  return. A member that runs its own code can say it is in the pool without
  sharing anything.
