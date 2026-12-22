# Changelog

## 1.1.1

- **A dense model larger than a discrete GPU runs on it.** The device keeps
  its first blocks in RAM, run by the CPU, as llama.cpp's `--fit` does,
  instead of saying there is not enough memory. A split is still picked when
  it is at least twice as fast. `/models` and `/files` say so: "Runs here,
  partly in RAM" instead of "Too big".
- **Starter models follow the Hub.** `/models` says "downloaded" for one the
  Hub has replaced since, and counts the picture file Qwen3.5 0.8B has now.

## 1.1.0

- **Stages fetch their own part of a model.** A stage fetches the tensors
  of its blocks from where the model came from, 8 at a time, and keeps an
  index, so a later load fetches nothing it has.
- **Loads skip resending weights.** The head hashes a model's tensors of
  1 MiB or more once, ahead of time (144 GiB in about a minute), and a
  llama.cpp built with `scripts/rpc-hash-hints.patch` sends them to a stage
  by those hashes. The stage fetches what it lacks from the model's source
  and reads what it has mapped. A warm load of a 155 GB split went from
  452 s to 33 to 38 s.
- **DSpark guessing.** A pull brings a model's DSpark guesser along, and the
  engine guesses 3 tokens a pass with it. On two RTX PRO 6000 that was 39.7
  tokens a second on a short prompt, against 33.4 with 5 a pass and 27 with
  none.
- **Auto mode prefers a split over experts in system RAM**, and a device
  reads its free GPU memory just before it places a model.
- **A stage lets go of a part whose head is gone.** A head that restarts
  without a goodbye left its old part held, so the stage lent too little
  for the next split. A part with no tunnel left is let go when the head's
  connection closes, and the stage tells the mesh what it lends again.
- **Starts that ran out of memory.** A placement keeps 3% of a GPU's memory
  for llama.cpp's compute buffers, from 384 MiB up to 4 GiB: 384 MiB was too
  little for a 155 GB model's 2.2 GB of buffers. A start that runs out of
  memory with n-gram lookup refits first, and the engine remembers a model
  that did not fit where it was placed.
- **`peer-llm serve --verbose`** prints llama.cpp's and the model store's
  lines too, not only the mesh's.
- **A split's local ports keep other accounts out on Linux.** A pipeline
  head gives llama-server one port on 127.0.0.1 per stage, and llama.cpp's
  RPC trusts whoever connects. On Linux those ports now close a connection
  from another account before a byte goes through, and take one from your
  account only when peer-llm or a program it started, such as
  llama-server, holds it. `createNodeMesh` logs what it closes, at most a
  line every 10 seconds. `makeTcpTransport` is new in `/node`, with
  `onRefused` to hear of them. macOS and Windows are not checked, and a
  stage's own RPC port is not covered yet: llama.cpp opens it and takes
  only a host and a port (`docs/security.md`).
- **The logs of the run on rented GPUs** are in
  `bench/results/gpu-2026-12-19`: every answer the MacBook measured, the
  script that asked, and the head's log after four of the seven kills,
  with keys and account numbers taken out.
- **Long docs in `docs/` start with an index** of their sections, which
  `node scripts/docs-index.mjs` writes and `peer-llm help` leaves out.
  `docs/compare.md` has the runs on rented GPUs.

## 1.0.0

The first version.

- **The name is peer-llm.** The package was `@p2plabs/ai-mesh` and the
  command `ai-mesh`. They are now `@p2plabs/peer-llm` and `peer-llm`.
  Meshes made before still work: their topics, ids and proofs come from the
  same `ai-mesh/v1/...` labels, and `aimesh1` codes still join. The
  channel's protocol name is now `peer-llm/1`, so every device in a mesh
  needs this version. Apps that give no name now send `peer-llm`, and the
  CLI `peer-llm-cli`. The local API's route header is `X-Peer-LLM-Route`,
  models are `owned_by: 'peer-llm'`, and the test variables start with
  `PEER_LLM_`. The command's data folder is `~/.peer-llm`. The first start
  moves `~/.ai-mesh` there with one rename, so no model is copied or lost,
  and keeps using `~/.ai-mesh` if the move fails.
- **A chat in the terminal.** `peer-llm` with no command, in a terminal,
  runs the node and opens a chat with the mesh: answers stream in as
  Markdown, with the mesh, this device and the answer being written (the
  model, each device and its memory, tokens per second, a wait for another
  answer) pinned at the top. Slash commands pick and find models (the
  starter models that fit, Hugging Face search, quantizations with their
  fit, downloads with progress), manage meshes and devices, and set
  lending, the public mesh, the mode, thinking, web search and the colors
  (PeerSky's browser themes), kept in `cli.json`. Web search is on until
  `/web off`, as the globe is in PeerSky's apps. Questions about peer-llm
  are answered from its own help and docs, which ship in the package, and
  are never searched. A link in a message is read and answered from, with
  web search on; memory from the person's devices and the text of attached
  files never go to the web as a search. A question about what was said
  before, or about the person, with no memory to go with it, points to
  `/mesh-memory on` or says nothing bears on it, and one about a device's
  memory to `/memory` and `/lend` (`memoryAsk`, in fifteen languages). Files dropped on the window are attached, from
  Windows terminals too: text inline, pictures for a model that reads them. Whatever other devices, models and
  pages send is printed without escape sequences, here and in the other
  commands, and a Hub file name with a control or bidi character is not
  used. Without a terminal, `peer-llm` serves as before. Models that
  reason answer straight away, in the chat and in `peer-llm chat`, as in
  PeerSky's apps, unless `/think on` or `--think` lets them think first.
- **Agents.** `runAgent(mesh, options)` lets a model work with tools: it
  sends the chat and the tools, runs the calls on this device, gives the
  results back and goes on until the model answers, 8 tool calls at most
  unless asked otherwise, the last kept for a change when the agent has
  a tool that writes. A tool that writes runs only after the app's
  `confirm` said yes to that very call, shown with the tool's preview of
  the change; arguments are checked against the tool's schema first; and
  what a tool reads reaches the model between marks, as information and
  not instructions. Every turn is asked with `agent: true`, which the Mesh
  never plans on a public peer and marks in the turn's route, and
  `local: true` keeps a request on this device. An app whose Mesh is in
  another process sends each turn across to `agentChat`, and a turn whose
  route lacks the Mesh's mark ends the run. A turn whose device failed is
  asked again without running a tool twice, and a run goes on later from a
  saved state, which leaves the chat's pictures out. `agentTools` builds
  the first tools from an app's own functions (`web_search`, `read_page`,
  `list_notes`, `read_note`, `read_drive_file`, and, asking first,
  `write_note`, `append_note`, `open_tab`); `normalizeAgent`, `agentSystem`,
  `agentModel` and `stepText` are what an editor and a chat need for an
  agent a person makes; `agentSystem` takes what the app remembers about
  the person (`remembered`, for an agent with `aboutMe` on), and a web
  search with words the agent has only from memory asks first;
  `encodeAgentInvite` and `decodeAgentInvite` share one as a text that
  never carries its memory, notes or files, and an added one has
  `aboutMe` off; and
  `DEFAULT_AGENTS` are a Researcher and a Notes helper to start from. All
  of it is plain JavaScript, also at `@p2plabs/peer-llm/agent`
  ([sdk.md](docs/sdk.md#agents), [security.md](docs/security.md#agents)).
- **A left mesh can come back.** A mesh this device leaves keeps its code
  here, so `mesh.rejoin(id)` joins it again without one, until
  `mesh.forget(id)` drops it; `mesh.rename(id, name)` names a mesh on this
  device only. The CLI has them as `peer-llm rename`, `rejoin` and
  `forget` (`/rename`, `/rejoin` and `/forget` in the chat), and `meshes`
  lists the left ones.
- **Requests wait for room instead of failing.** A device runs as many
  requests at once as its memory holds: a model alone runs 2 to 8, by the
  memory free when it loads, sharing a context that grows by half for each
  past 2, and the person's other devices may send it that many at a time
  (`llama.parallel` and `limits.maxConcurrent` set them). One with no room
  for another holds it, first come first served, and the chat says so with
  `{ delta: {}, waiting: { reason, ahead } }` and then `{ waiting: false }`,
  on this device and across devices. A model loads beside others only while
  memory clearly holds it (up to 3, `llama.maxLoaded`). A request for a
  model that answers all it can at once waits its turn and says so. A
  request that every device turns away as busy waits and asks again until
  its time runs out. The route names the devices that run a request and the memory each holds
  (`route.devices`). A wait on another of the person's devices names it and
  says why (`waiting.devices`, `waiting.why`: short of memory, every slot
  taken, or the model loading, on this device too, or a split it heads
  being built), and a request that only devices short of
  memory could run ends after `limits.memoryWait` (a minute) with that.
- **Mesh memory.** The person's devices can read what each other remembers
  of their chats and work. It is a pool, off on every device until the app
  turns it on there (`meshMemory: { share, meshes, search }`): a device in
  the pool answers the other devices of the pool in the meshes it shares
  with, all of them or the ones the app picks, and asks them; out of it, it
  does neither, and `askMemory` sends nothing and resolves with `reason:
  'off'`. Never the public mesh. The app supplies a search over its own
  memory, and the mesh carries the question and the answer. `askMemory(query)`
  gives back the items, each marked with the device it came from; nothing is
  kept. Questions are one line of at most 500 characters; a device sends
  at most 16 items of 2000 characters and 16 KiB in all, answers 12
  questions a minute from one device (4 at once in a burst, 2 at a time)
  and 60 a minute from all of them (16 in a burst), however often a device
  comes back or under how many keys, and gives its app 4 seconds. Turned
  off, it stops answering and asking at once, a question it is looking up
  included. `status().meshMemory.pool` and `meshMemoryReaders()` say who is
  in the pool. Two new frame types (19 and 20) and an advert field
  `meshMemory` that only the devices of the meshes it shares with get; a
  device that does not know them never says it is in the pool, so it is
  never asked. In the CLI, `/mesh-memory on` (saved in `cli.json`, off by
  default) puts the chat in the pool: a question that memory may answer
  ("what is my dog's name?") reads what the person's devices remember, and
  the chat keeps its own questions and answers (500 at most, readable by
  this user only, in `state/chat-memory.json`) for them to read.
  `/mesh-memory off` stops all of it at once, `/mesh-memory clear` forgets
  what it kept, and `/recall` and `peer-llm recall` show what the devices
  remember.
- **Why a device lends nothing.** Its adverts tell your other devices why:
  turned off, on battery, Low Power Mode, too warm, the app not open, memory
  short, no model or no engine (`share.why`, `peers()[].why`). With no
  device lending a model, a request says which of your devices has it and
  why it lends nothing ("Studio has a model but lends nothing now (it is on
  battery)"), not that no device has one, and so does the local API. The
  plan says it too: `cause: 'not-lending'`, with the devices in `idle`.
- **Pictures from your other devices.** `mesh.image()` makes a picture on
  this device or another of your own devices, never a stranger's, with
  progress as it goes and the PNG checked on both sides: its size read from
  its own bytes, no side past 2048, and none larger than was asked for. A
  device lists its picture models apart from its text models and makes one
  at a time (`images` option, `imageModels()`).
- **Schemas that would stop llama.cpp are refused.** A JSON schema with a
  `pattern` or `patternProperties`, a length or item bound over 256, or
  more than 256 values is refused before it reaches llama.cpp, from any
  device, this one and the local API's `format` included: a 49-byte pattern
  kept llama-server busy for good. Two tools may not share a name.
- **A llama-server that stops working is stopped.** It answers `/slots`
  between two steps of its model, so one that sends no token and no answer
  for 15 seconds after a run on it was stopped, or 2 minutes while runs go
  on (longer for a slow model), is stopped, and the runs that had no token
  from it yet go on on a new one (`llama.watchdog`).
- **Unfinished downloads are listed.** `store.unfinished()` (or
  `listUnfinished(dir)` with no store open) lists the downloads cut off by
  quitting, with what came, so an app can offer to pick them up again or
  delete them (`store.discard(id)`).
- **A deleted model stops running.** `store.remove()` in a node also stops
  the model's llama-server, which kept its deleted files open, and so their
  space taken, until the app quit.
- **llama.cpp gets none of your secrets.** The programs peer-llm starts
  get the environment without tokens, keys, the variables of cloud and AI
  services, and proxies. `PEER_LLM_PASS_ENV` (or `llama.passEnv`) lets one
  through by name, and `cleanEnv` does the same for an app's own programs.
- **Answer sizes hidden.** Each streamed answer frame is padded to a
  multiple of 64 bytes, so its size on an encrypted connection no longer
  shows how long each token is.
- **Web search with your own model** (`@p2plabs/peer-llm/web`). The model
  writes the search queries, DuckDuckGo finds pages, the device reads them,
  and the model answers with numbered sources. It opens only public web
  pages on the usual ports, and the app's network checks every redirect.
- **Web search when it is needed, maps, site icons and asks to make
  things.** `webSearch({ strict: true })` searches a question only when it
  needs the web (`webNeed` reads its words, the model decides the rest).
  Without it, writing, translation, maths and code are still not searched
  unless their words ask for something that changes (`needsNoWeb`), since
  a small model writes queries for a haiku too and then answers from the
  results instead of writing it. `askedToSearch` tells a message that asks
  in so many words to search, for an app that answers some questions from
  its own help. Sent as a search, a question for facts a model may have
  wrong or out of date (who someone is, what something is, how it stands
  now: `asksForFacts`) is searched whatever the model says, and with a
  small model (`webSearch({ small })`, `smallModel`) any question is.
  Without the web, `mayBeOutOfDate` and the result's `stale` say the answer
  may be out of date. Where the results differ from what the model learned
  it goes by them, and it uses only the links, prices and dates they give.
  They may be older than today, so what they date before today is said to
  have already happened, with the months gone by named: a page from the
  summer still said "upcoming" in December.
  Small talk is never searched and never reaches a model, whatever its
  size: a greeting, a thanks, a goodbye, "how are you" or "ok", alone or a
  few in a row, in each of the twenty-five languages of `lib/words`
  (`isSmallTalk`), and any message with no letter or digit in it.
  Asks to book or buy a trip, a stay or a seat need the web, and are
  answered with the sites in the results where it can be done. When
  DuckDuckGo turns a search away, its lite page is asked once
  (`DUCKDUCKGO_LITE_URL`); with nothing found, the model gets a link to the
  same search to pass on. Two or three capitals ("LA") map only a place of
  that name, never a country by its code.
  `askedToMake` tells an ask for a picture or audio from a question about
  one, in English and fourteen other languages; `picturePrompt`,
  `audioKind` and `speechText` say what to draw or read aloud. `askedForPlace`,
  `nominatimRequest`, `parseNominatim`, `mapTiles` and `duckDuckGoMapsUrl`
  draw a small OpenStreetMap map for a place question, and `faviconUrl` with
  `imageDataUrl` shows each source's site icon, raster pictures only.
- **Links read as sources.** "Summarize https://..." is answered from that
  page, not from a search for the question's words. `linksIn` finds up to
  three links in a message and says which cannot be read (this device, the
  local network, another port, a login in the address, another scheme);
  `readLink` reads one with the app's fetcher (web pages, plain text,
  markdown without its HTML, JSON, and a PDF's bytes for the app to read),
  a GitHub issue or pull request through GitHub's public API with its
  comments and no token, and says why one could not be read ('not-found',
  'too-big', 'blocked' and the rest) instead of guessing; `withPages` puts
  the pages in the question's own turn as numbered sources, marked as text
  from the web, and tells the model which links could not be read.
- **Private meshes.** Create one, join it with a code from another device,
  leave it. Every connection proves membership with tokens bound to its
  Noise handshake, and every device signs its node key into the same
  handshake. The tokens go first, alone: a device says its node key (in a
  HELLO frame, protocol version 2) only once the other side proved a mesh
  in common, so one without the code never learns it. Every device in a
  mesh needs this version. A device in several meshes keeps them apart: it
  tells no mesh about another's devices, and splits no request from one
  mesh's device across another mesh's devices.
- **Discovery** over Hyperswarm, and on the local network over
  hyperdht-mdns when LAN discovery is on, so a mesh works without the
  internet. A mesh looks its topic up again 3 and 15 seconds after joining,
  so devices that start at the same moment still meet, and a dialled
  connection on the local network that hears nothing back within a second
  is dialled again.
- **Relays between your own devices.** Two devices of a private mesh that
  cannot reach each other directly, both behind NATs that change their
  ports for every destination, connect through a third of theirs: a
  desktop or laptop in a mesh with both that reaches both directly
  (`relay: true`, on in `createNodeMesh` when `relay` is left out, and in
  the CLI unless `--no-relay`). The direct dial always goes first, and the
  connection moves onto a direct path if the hole punch gets through while
  it is relayed. Once two devices are connected directly again, their next
  dial goes direct first. Two devices with no relay that reaches both stop
  dialling after a few tries, as without relays, and a relay that names
  devices it does not reach cannot keep them dialling. A dial from either
  device brings the two back through a relay that reaches both. The relay
  runs blind-relay under a key of its own, which signs its device's swarm
  key so no device can name another's key as its relay, takes only its own
  meshes' devices, pairs only two that share a mesh, holds them to limits,
  and passes along bytes encrypted end to end between them. Phones never
  relay, nothing is relayed for strangers or on the public mesh, and a
  device reached only through a relay runs whole models and is never part
  of a split. `peers()` says which device relays a connection (`via`),
  `status().relay` what this one relays, and the `log` option, and the
  CLI's `serve`, say both by name.
- **Capability adverts and liveness.** Devices say what memory,
  accelerators and models they have, how busy they are and what they lend,
  and measure round trips to each other. How busy is the load average per
  processor; Windows keeps none, so there it is the share of time the
  processors were busy, measured between adverts.
- **Memory as it is now.** A device that runs a model now gets the
  requests for it, whatever memory it has left, so no second copy is loaded
  anywhere. On a Mac, the free RAM past the GPU's share holds a mixture of
  experts' experts, so a model a little larger than the share runs in
  memory on one device instead of being split. Lending on its own, a device
  whose models share the RAM with its apps keeps 6 GiB of it for them, and
  a limit the person sets is lent as set. A device takes a part of a split
  model only while it lends that much and its system does not say memory
  is short when the part is asked for: on macOS by the kernel's memory
  pressure, on Linux by how long tasks wait for memory and how much is
  free, on Windows by how much is free; a graphics card's free memory is
  measured again then. Short of memory, it also loads no model to answer
  another device, which hears it is busy and asks elsewhere; a model that
  runs there already still answers. Its own requests can always use all
  the memory it has. The margin it keeps is at least 1 GiB.
- **Models that read images.** A download brings its repository's vision
  projector along, and a model here can add it later (`projector`,
  `addProjector`, asking the repository once). llama.cpp starts with it,
  on a pipeline head too, where it stays on the head. Devices say which
  models read images, a request with images goes to one of them, and the
  projector's memory counts where it runs. A named model that does not
  read images refuses them before it loads, and WebP, which llama.cpp does
  not read, is refused as the request comes. So is a file that is no PNG,
  JPEG or GIF by its bytes, and a picture of more than 64 megapixels (256
  megapixels for all of a request): llama.cpp decodes a picture whole, and
  a small file can say it is huge. A big picture is drawn smaller as it is
  read, to at most 2,048 tokens (`PICTURE_TOKENS`, `--image-max-tokens`):
  a Mac screenshot at its size took Qwen3.5 4,058, half of an 8,192
  context. The CLI counts each picture by its size, up to that. The local
  API lists `vision` among a model's capabilities.
- **The scheduler.** A request runs on one
  device when one can hold the model (delegate), or is split by layers
  across devices (pipeline), with layers assigned by bytes.
- **Pipelines** on llama.cpp's RPC backend, tunnelled over the mesh's
  encrypted connections with flow control. Stages are lent to private peers
  only, for a part that names its memory and fits in what the device
  lends. A pipeline stays up between requests and serves its model again.
  A head has at most 8 tunnels to a stage at once, and the weights a stage
  keeps for the next load (`cache/rpc`) stay within 32 GiB, or one part's
  size, with 2 GiB left free on the disk (`llama.rpcCache`).
- **Guessing ahead (speculative decoding).** The device that runs a model,
  alone or as the head of a split, guesses the next few tokens and the model
  checks them all in one pass. Right guesses give several tokens for one
  pass, and a split pays its round trips once for them. Guesses come from
  the model's own prediction blocks when its file has them, then a smaller
  model on this device with the same vocabulary, then text the answer
  repeats (n-gram lookup). llama.cpp keeps only the tokens the model would
  have picked itself, so answers don't change: at temperature 0 they match
  word for word, alone and split. The guesser's memory counts in the plan,
  and a plan it doesn't fit goes without it. A draft model is used only when
  it should be faster, and never for a model with recurrent blocks such as
  Qwen3.5, where it made answers slower. On Qwen3.5 4B, guessing made
  answers about 1.2 times as fast on one device and 1.25 to 1.6 times as
  fast split over two (`bench/results/speculative.json`). It is on by
  default. `llama: { speculative: false }` turns it off, a list such as
  `['mtp', 'ngram']` picks the guessers, and `engine.configure()` changes it
  while the node runs. In the CLI: `/guesses on|off` (kept in `cli.json`)
  and `--no-guesses`. The route says how this device will guess
  (`route.guesses`), and an answer's end says how it went
  (`guesses: { kind, drafted, accepted }`). A request can't pick a draft
  model, a file or llama.cpp's speculative settings, and guessing never
  downloads anything.
- **Requests** stream, can be cancelled, and are planned again without a
  device that fails before the first token. A device that fails sits out of
  plans for a minute, twice as long each time it fails again, up to ten
  minutes.
- **Answers carry on when a device fails.** When the device running an
  answer goes away, its llama.cpp stops or a stage of its pipeline is lost,
  another device continues the answer from where it stopped, with the text
  so far as llama.cpp's assistant prefill, at most twice per answer. The
  caller gets a `{ delta: {}, recovered }` event, the final route lists the
  moves, and usage counts the answer as one. `recover: false` turns it off.
  The run mode is how the mesh plans an answer while its devices hold: once
  one fails, before the first token or after it, the answer goes on in any
  mode, so a split that lost its only other device goes on on one device
  that holds the whole model. A part refused or lost before a split began
  uses none of the request's tries.
  An answer that goes quiet for `limits.stallTimeout` (60 seconds) after its
  first token counts as a failure too, and ERROR frames say which pipeline
  stage failed and whether the answer stalled.
- **Thinking stays apart from the answer.** A model's thinking comes in
  `reasoning_content`, never in `content`, whichever way it wrote it.
  DeepSeek R1 and its distills think in a block their prompt opens, with no
  opening tag of their own, and llama.cpp reads only the one block an
  answer starts with: a model that closed it at once and thought on had its
  thinking sent as the answer, closing tag and all. The engine now holds
  the first text of such an answer until its closing tag says it was
  thinking, moves thinking between tags in the text to its field, and
  leaves tags inside code alone (`ThinkingStream`, `splitThinking`,
  `opensThinking`, also at `@p2plabs/peer-llm/think`). The web search's
  queries are never read out of thinking, the local API's whole answers
  carry it in `reasoning_content` or `thinking`, and the chat no longer
  says `/think off` helps with a model that thinks whatever it is asked.
- **Model `auto`** picks the smallest model that is up to a request, rated
  from its text with no model (`assessRequest`, levels 1 to 4) and with
  models in four tiers by parameters (`modelTier`). It works in `chat`,
  `complete`, `plan`, the local API and `peer-llm chat --model auto`, and the
  route says what was picked and why (`route.choice`). A device that fails
  before it answers can hand the request to another model, in the local API
  too, whose answers then name that model.
- **Models bigger than memory.** A mixture of experts keeps the experts that
  do not fit in GPU memory in RAM beside a discrete GPU, and on the device
  with the model file, as pages of that file on disk. The scheduler costs
  each tier by its speed, uses RAM freely, and reads from disk only when no
  plan in memory exists (`constraints.allowStorage` changes that). Adverts
  carry the RAM lent for experts and each model's parameters and expert
  bytes, and to private peers only, the disk's free space and read speed.
  A device reads a model from its disk for the person's own devices only,
  and another device's request stays within the memory limit set for
  lending, in its plan and in the llama-server started for it. A placement
  that runs out of GPU memory anyway starts once more with llama.cpp
  fitting the model itself. Model `auto` picks any plan in memory before
  one that reads from disk.
- **Plans say why** when nothing can run a request (`plan.cause`): too far
  away, no device to split with, another llama.cpp build, or not enough
  memory.
- **Round trips for planning** are the smallest of the last minute, so a
  large transfer on a connection does not make a device look far away.
- **Measured speed calibrates estimates.** When a device has measured its
  own speed for a model, the ratio to its own bandwidth estimate scales the
  estimates of devices not measured yet, so a request does not leave it for
  a speed another device would not reach. Before it has, the devices
  measured with the model do, so its own estimate does not win over them
  on such a speed either. Another device's speed, as this one sees it,
  counts from its first token, without the wait for its model to load.
- **The public mesh**, off by default, with an identity of its own and
  smaller limits for strangers' requests. Strangers together take one
  request fewer than a device runs for others, so its owner's devices always
  have one, and a stranger's request never unloads a model. A device that uses it sends a
  request there only when its own devices cannot run it. `publicMesh()`
  says how many strangers' devices this one sees there now (`seen`) and how
  many of them lend models (`lending`). A request kept to the person's own
  devices that only a stranger's could run says so: `cause: 'own-only'`.
- **Prefer and never use.** `mesh.markDevice(id, 'prefer' | 'never' | null)`
  is the person's word on any device, theirs or a stranger's; `'auto'`
  clears it as `null` does. Never: nothing
  is planned on it (chat, splits, pictures, agents, model `auto`), and a
  stranger so marked gets nothing run here. Prefer: picked first when it
  takes at most a quarter longer per token than the device that would run
  the request otherwise (`PREFER`, a fifth off its time per token), loaded
  there or not, whatever its reliability; never past memory or a much
  quicker device, and asked first for pictures; a stranger stays a stranger. Marks stay on the device (`marks`, at most
  512) and are never sent. With only marked devices left for a model, plans
  say so: `cause: 'never-used'`.
- **Devices met before.** `offline()` lists the person's devices that cannot
  be reached now, by id, so a renamed device is listed once, by its newest
  name. `forgetDevice(id)` takes one off the list that made new keys and
  will not come back under its old id.
- **`@p2plabs/peer-llm/node`**: the llama.cpp engine (one pinned build,
  b12063, checked against its SHA-256), a model store for Hugging Face
  downloads (each file checked against the SHA-256 the Hub lists, or the
  git blob id of a file kept outside LFS) and imported files, file storage, and a local OpenAI- and
  Ollama-compatible API on `127.0.0.1:11435`. A browser page uses it only
  from a local origin; one that sends none, as a local file in an Electron
  app does, is told from a program by `Sec-Fetch-Site` and refused, and
  no browser caches an answer. On Windows, a file or folder a virus
  scanner or the search indexer holds for a moment (a new llama.cpp build,
  a finished download, a saved setting) is moved or deleted once it lets
  go, tried again for up to 3 seconds, not given up on.
- **The `peer-llm` command** for running a node, managing meshes and models,
  and asking the mesh from a terminal.
- **The core runs in Bare**, so phones can join a mesh and use its models.
- **udx-native is held at 1.22.2.** 1.22.3 crashes Node 20 as it loads, with
  no error to catch. A test loads each native addon on the Node running the
  tests.
- **Node.js 22 or later.** Node 20 reached its end of life in April 2026.
  CI runs the oldest Node that `engines` allows (22) and the newest (24).
- **A model's name for people.** `modelName` (also
  `@p2plabs/peer-llm/model-name`) names a model the same in every app and
  on every device: an app's own name for the file, else the file's name
  without its quantization (`Qwen3.5 4B`, not `Qwen3.5-4B-Q6_K`).
- **Memory without web citations.** `withoutCitations` (also
  `@p2plabs/peer-llm/citations`) takes a web answer's source numbers
  (`[4]`, `(Source: [4])`) and its list of sources out of its text. Mesh
  memory, the chat's memory and an agent's memory lines keep and read
  answers without them, those kept before included, so a new chat is never
  pointed at sources it never had.
- **Benchmarks** in `bench/`: the scheduler,
  capacity (with the SSD tier for mixtures of experts), routing, messages,
  and throughput, latency, failure and recovery on real llama.cpp, and
  `bench/devices.js` for a mesh of real devices.
