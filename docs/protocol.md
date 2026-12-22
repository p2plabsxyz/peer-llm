# The peer-llm protocol

Version 2. This is what two peer-llm nodes say to each other. It runs inside a
[Hyperswarm](https://github.com/holepunchto/hyperswarm) connection, which is
already encrypted and authenticated with Noise, so nothing here encrypts
again. It is written down so another implementation can interoperate. The
code is in `lib/protocol.js`, `lib/secret.js`, `lib/peer-manager.js`,
`lib/capabilities.js`, `lib/router.js`, `lib/pipeline.js` and
`lib/relay.js`.

## Contents

- [Meshes and topics](#meshes-and-topics)
- [Connections through a relay](#connections-through-a-relay)
- [Channel and hello](#channel-and-hello)
- [Frames](#frames)
- [Liveness](#liveness)
- [Joining and leaving](#joining-and-leaving)
- [Capability advertisement](#capability-advertisement)
- [Delegated requests](#delegated-requests)
  - [Pictures](#pictures)
- [Mesh memory](#mesh-memory)
- [Pipelines (llama.cpp RPC)](#pipelines-llamacpp-rpc)
- [Stage chain (partial backends)](#stage-chain-partial-backends)

## Meshes and topics

A **private mesh** is a 32-byte random secret. Everything else is derived
from it with keyed BLAKE2b-256 (`crypto_generichash` with the secret as the
key):

| Value | Message hashed |
| --- | --- |
| Swarm topic | `ai-mesh/v1/topic` |
| Token key | `ai-mesh/v1/token` |
| Mesh id (local only, never sent) | `ai-mesh/v1/id` |

The **invite code** is `aimesh1` followed by z-base-32 of the secret and a
2-byte checksum: the first 2 bytes of unkeyed BLAKE2b-128 of
`ai-mesh/v1/code` ‖ secret. A code is 62 characters. Case and whitespace do
not matter. A code that differs only in the spare bits of its last character
is refused as a typo.

The **public mesh** topic is unkeyed BLAKE2b-256 of `ai-mesh/v1/public`, or
of `ai-mesh/v1/public/<name>` for a public mesh with a name.

These labels and the `aimesh1` prefix keep the SDK's old name, ai-mesh, so
meshes and codes made before the rename still work.

A node keeps two long-term ed25519 keys: one for private meshes and one for
the public mesh, so its public key cannot be tied to its private one. The
`node` in a HELLO is the key for that scope; the private one is the node's
id. The Hyperswarm key pair is made up fresh each time a swarm starts; the
node key is proven inside the channel instead, and on a private connection
only after the other side proved a mesh in common.

When the app turns LAN discovery on, nodes also join their private topics on
a [hyperdht-mdns](https://github.com/p2plabsxyz/hyperdht-mdns) LAN DHT, so a
mesh works with no internet. mDNS records carry no topic. The public mesh
is never on the LAN.

## Connections through a relay

Two nodes of a private mesh that cannot reach each other directly, both
behind NATs that change their ports for every destination (many mobile
networks, offices and hotels), connect through a third node of theirs.
Hyperswarm always dials directly first. Only when the hole punch fails
(`HOLEPUNCH_ABORTED`, `HOLEPUNCH_DOUBLE_RANDOMIZED_NATS`, `CANNOT_HOLEPUNCH`
or `REMOTE_NOT_HOLEPUNCHABLE`) does it dial again with hyperdht's
`relayThrough`. hyperdht goes on with the hole punch while the relayed
connection runs, and moves the connection onto the direct path if the punch
gets through.

- A relay is a desktop or laptop node that runs a
  [blind-relay](https://github.com/holepunchto/blind-relay) server on its
  private swarm's DHT node, under a key pair of its own made up when it
  starts. It names that key in its private advert (`relay`, see
  [Capability advertisement](#capability-advertisement)) to the nodes it
  reaches directly over the internet, with the key's signature over its
  swarm key. Phones never run one, nor does a node whose engine has not
  said its platform yet, and a receiver drops `relay` from an advert whose
  `platform` is a phone's (`ios-*` or `android-*`) or `unknown`.
- A node uses a relay only when its signature checks out against the swarm
  key of its direct connection to the node that names it, and never one
  that is a swarm key it knows, its own included. So no node can name
  another's swarm key, or a stranger's key, as its relay: a socket there
  would go out under the dialling node's swarm key and read as that node
  dialling again.
- A node that dials another asks for a relay only after the direct dial
  failed, and dials directly first again once a connection between the two
  is direct, from either side or moved off the relay. Of the two, only the
  node whose swarm key is larger (compared byte by byte) asks: two relayed
  dials at once can leave neither connection up. It picks a node of a mesh the other was found in, that it
  reaches directly and whose advert lists the start of the key it dials,
  the one with the lowest round trip. A relay the other side names in its
  handshake is used only when it is the relay of a node of its own meshes
  that it reaches directly. Any other relay socket is closed before the
  relay is looked up or anything is sent on it.
- Hyperswarm's backoff holds as without relays. A node sets `relayThrough`
  only while a node of its own meshes names a relay, and a failed dial
  counts toward the backoff unless it was direct and a relay of its own
  reaches the other node: two nodes that cannot reach each other stop
  dialling after a few tries. A node looks up again the meshes of a node
  that names a relay when that relay newly names a node it dialled before
  and does not reach, or names a node with a smaller swarm key that
  dialled it directly and is still not connected 5 seconds later: that
  node never asks for a relay itself. It does so at most once every 2
  minutes for each node that names one. A relay that names keys at
  random, or the same node over and over, does not keep it looking up and
  dialling.
- The relay takes a socket only from the swarm key of a node it reaches
  directly over the internet, one that proved a mesh in common with it, and
  joins two nodes' streams only when they share a mesh, both checked again
  while it relays. It lets go of a socket that relays nothing for 20
  seconds, and of one that asks for more than 4 pairings (hyperdht makes
  one for each socket). It passes their packets along unchanged: the Noise
  handshake, the channel, the hello and every frame are the same as on a
  direct connection, encrypted end to end between the two nodes.
- A connection through a relay carries no pipeline: a stage refuses a
  STAGE_PREPARE that comes over one, tunnels over one are ended, and the
  stage chain sends and takes nothing over one (see
  [Pipelines](#pipelines-llamacpp-rpc)). Delegated requests and everything
  else go over it as over a direct connection.
- The public mesh never relays: its swarm never asks for a relay, closes
  any relay socket the other side names, and runs none, and a public advert
  carries no `relay`.

## Channel and hello

Each connection carries one [protomux](https://github.com/holepunchto/protomux)
channel with protocol name `peer-llm/1` and no id. Both sides open it. The
channel's open message is a UTF-8 JSON object of at most 8 KiB with the
membership tokens and nothing that says who sends them:

```json
{ "v": 2, "tokens": ["<hex>"] }
```

- `tokens` holds one value per private mesh the sender is in, at most 16:
  BLAKE2b-256 keyed with the mesh's token key over `ai-mesh/v1/member` ‖
  handshakeHash ‖ the sender's stream public key. The list is padded with
  random values to a multiple of four. Only a holder of the same secret can
  compute a token, and it names the sender's side, so the other end cannot
  echo it back. Public connections send no tokens.

Once the other side's open message checks out (on a private connection, a
token matches a mesh this side is in), each side sends a **HELLO** frame
(type 1), at most 8 KiB, as its first frame:

```json
{ "node": "<hex ed25519 public key>", "sig": "<hex signature>", "app": "peer-llm-cli", "at": 1793671064000 }
```

- `sig` is ed25519 over `ai-mesh/v1/hello` ‖ handshakeHash ‖ the sender's
  stream public key. The receiver checks it with `node` and the *remote*
  stream key of its side, so a HELLO cannot be replayed on another
  connection or reflected back.
- `app` names the software, at most 64 characters.
- `at`, on private connections only, says when the sender's list of meshes
  last changed, on its own clock (see [Joining and leaving](#joining-and-leaving)).

A side whose check fails closes the connection without sending its HELLO,
so a device with no code learns nothing of who the other one is. The
receiver closes the connection when:

- no HELLO arrives within 10 seconds of the connection opening,
- `v` is not 2, or on a private connection no token matches a mesh it is
  in, or there are more than 16 tokens (then it sends no HELLO),
- the first frame is not a HELLO, the HELLO is over 8 KiB, the signature
  does not verify, or `node` is its own key,
- it already has 64 peers (32 on the public mesh), or 4 connections from
  that node.

## Frames

Every message after the open message is one frame:

```
type (1 byte) | JSON length (unsigned LEB128, minimal) | JSON object | raw bytes
```

The JSON part is at most 256 KiB, nested at most 64 levels deep, and must be
an object; the raw part is at most 4 MiB. Control data and binary data
(activations, tunnelled bytes) travel in one frame without base64. A
`__proto__` key in the JSON is dropped, spelt with `\u` escapes too, and so
is one in a REQUEST body that travels as raw bytes. Unknown types are
ignored.

A frame that does not decode counts as a fault, and so does a frame over the
rate limit of 400 a second (bursts of 800). The 17th fault closes the
connection. Between private peers, TUNNEL_DATA, TUNNEL_ACK and CHUNK frames
do not count against the rate.

| Type | Name | JSON | Raw |
| --- | --- | --- | --- |
| 1 | HELLO | `{ node, sig, app, at }`, the first frame, once | |
| 2 | ADVERT | capability advertisement | |
| 3 | PING | `{ seq }` | |
| 4 | PONG | `{ seq }` | |
| 5 | REQUEST | `{ id, kind, model: { id }, body, timeout }` | the body as JSON, when it is over 192 KiB |
| 6 | CHUNK | `{ id, delta }`, `{ id, waiting }` before the answer, or `{ id, progress }` for a picture | |
| 7 | RESULT | `{ id, finish_reason, usage, timings, route }`, or `{ id, finish_reason, image }` for a picture | output of a stage chain, or a picture's PNG |
| 8 | ERROR | `{ id, code, message, peer, stall, why }` (the last three optional), or `{ session, code, message }` for a stage | |
| 9 | CANCEL | `{ id }` | |
| 10 | STAGE_PREPARE | `{ session, model: { id, bytes }, engine: { build, rpc }, budget, source? }` | `source`: `{ repo, revision, files, start, end }` for a model pulled from the Hub; the stage fetches the tensors of blocks `start` to `end - 1` from there before it answers |
| 11 | STAGE_READY | `{ session }` | |
| 12 | STAGE_RELEASE | `{ session }` | |
| 13 | TUNNEL_OPEN | `{ tunnel, session }` | |
| 14 | TUNNEL_DATA | `{ tunnel }` | bytes |
| 15 | TUNNEL_END | `{ tunnel }` | |
| 16 | ACTIVATION | `{ id, model, stage, origin, route }` | activations |
| 17 | TUNNEL_ACK | `{ tunnel, bytes }` | |
| 18 | MEMBERS | `{ tokens, at, ask }` | |
| 19 | MESH_MEMORY_ASK | `{ id, query, limit, timeout }` | |
| 20 | MESH_MEMORY_ANSWER | `{ id, items }`, or `{ id, code, message }` | |

Ids (`id`, `session`, `tunnel`) are 16 random bytes in hex. Node ids and model ids are
32 bytes in hex. Error codes match `ERR_[A-Z_]+`; anything else is read as
`ERR_FAILED`.

## Liveness

Each side pings every 5 seconds on private connections and every 15 seconds
on public ones. Round trips are averaged (EWMA, weight 0.2), and so is
delivery: an answered ping moves it towards 1, a ping with no answer within
two intervals towards 0 (weight 0.1). A connection with no frame for 20
seconds (60 public) is closed.

A connection a request is out on is watched closer. When the device running
it has sent no frame for 5 seconds, the requester pings it at once; a live
device answers whatever its model is doing. With no frame back within 5
seconds more, the device is gone for that request: the requester sends
CANCEL and plans it again, and an answer that had begun goes on on another
device. The connection itself stays until its own 20 seconds.

The average is for display. A ping that waits behind a bulk transfer on the
same connection (a stage's layers going out) measures the queue, not the
path, so a node also keeps the last 12 round trips and takes the smallest
from the last 60 seconds as the path's round trip, or the average when none
is that recent. That is what it plans with and what it sends in `links`.

A node reached over both the LAN and the internet is one peer. New requests
go out on the LAN connection first, then on the one with the lowest round
trip. A request, its answer and a tunnel stay on the connection they started
on, and end when it closes.

## Joining and leaving

Hyperswarm keeps one connection per pair of devices, whatever topics they
share, so a device that joins or leaves a mesh proves its new list on the
connections it already has. It sends MEMBERS with one token per mesh it is
in now, made as in the open message (bound to that connection's handshake hash and
the sender's stream key), `at` set to when its list changed, and `ask: true`.
The receiver keeps only the meshes the tokens prove, closes the connection
when none is left, and answers with its own MEMBERS (`ask: false`), so a
mesh both joined while connected counts from then on. A list with an older
`at` than the last one seen from that device, on any of its connections, is
ignored.

## Capability advertisement

Sent when a connection opens, every 30 seconds, and about a second after
something changes: settings, models, or the first round trip to a new peer.
A node checks its own capabilities every 10 seconds, and what it finds
counts as a change when it is more than drift: the memory it can use or
lends, or its free disk, moved by more than 2%, its free RAM by more than a
tenth of all its memory, how busy it is by more than 0.1, or anything else
differs (a GPU, a request started or done). A smaller move goes with the
next advert. An advert older than 90 seconds no longer counts for
scheduling.

```json
{
  "v": 1,
  "name": "Studio Mac",
  "platform": "darwin-arm64",
  "app": "peer-llm-cli",
  "memory": { "total": 34359738368, "free": 21474836480, "budget": 17179869184, "unified": true, "ram": 0 },
  "devices": [
    { "kind": "gpu", "api": "metal", "name": "Apple M5", "memory": 26800000000, "free": 26800000000 },
    { "kind": "cpu", "api": "cpu", "name": "Apple M5", "memory": 34359738368, "free": 21474836480 }
  ],
  "compute": { "score": 153, "tps": { "<model id>": 41.2 } },
  "storage": { "budget": 0, "free": 412316860416, "read": 2, "models": [{ "id": "<sha256>", "name": "Qwen3.5-0.8B-Q4_0", "bytes": 563036064, "layers": 24, "arch": "qwen35", "quant": "Q4_0", "ctx": 262144, "kv": 12288, "active": 552074496, "params": 752393024 }] },
  "load": { "utilization": 0.1, "active": 0, "queued": 0 },
  "roles": { "delegate": true, "stage": true },
  "engine": { "name": "llama.cpp", "build": 12063, "rpc": "8.0.1" },
  "policy": { "maxTokens": 32768, "maxContext": 8192, "concurrency": 2 },
  "links": { "<first 16 hex of a peer id>": 1.4 },
  "ts": 1793671064000
}
```

- `memory.budget` is the memory the node lends, in bytes, 0 when it lends
  nothing: what a model can use there (a discrete GPU's free memory; on
  unified memory, the GPU's share llama.cpp reports; without a GPU, the
  free RAM; the last two less a margin of 15%, at least 1 GiB and at most
  2 GiB), within a limit. The limit is the person's, or where models share
  the RAM with the node's apps (unified memory, a GPU built into the
  processor, no GPU), one that leaves 6 GiB of the RAM to the node.
  `compute.score` is a memory bandwidth class in GB/s. `compute.tps` is the
  generation speed the node measured per model; a requester that plans a
  request for that model on that node alone uses it instead of the score.
  A public advert's is empty: a speed that changes would say which model
  just ran.
- A model is identified by the SHA-256 of its first GGUF file. `kv` is the
  KV cache in bytes per token of context, all layers together. `active` is
  the bytes one generated token reads: its blocks and the output layer, and
  of a mixture of experts only the experts a token is routed to. `params`
  is its parameter count, a mixture of experts counted whole, and
  `expertBytes`, for a mixture of experts only, the bytes of its experts.
- `memory.ram` is the system RAM a node lends for a mixture of experts'
  experts, beyond `memory.budget`: beside a discrete GPU, its free RAM; on
  unified memory, the free RAM past the GPU's share; 0 on a GPU built into
  another processor and on a node without a GPU. Both together stay within
  the limit. `memory.dense: true` says the node also keeps a dense model's
  first blocks there when it runs one alone beside a discrete GPU. Versions
  before 1.1.1 do not send it, and refuse a dense model larger than their
  GPU, so a requester does not count on their RAM for one.
- `vision: true` on a model says it reads images: it has a vision
  projector of `visionBytes` (at most 8 GiB), which loads on the node that
  runs it, so a requester counts it in what that node needs.
- `running: true` on a model says the node runs it now, whole (loading
  included). It needs no memory the node has not used already, so a request
  for it goes there before any plan that would load it again, and its
  `memory.budget` no longer counts it. Only private adverts carry it.
  `storage.read` is how fast, in GB/s, the node reads a model file when it
  pages experts from it, a guess per platform until runs measure it.
  `storage.free` is the free space on the disk its models are on. A node
  that does not send `read` never reads experts from disk in a plan.
- `roles.delegate` says the node runs requests for peers of this scope.
  `roles.stage` says it lends memory to pipelines.
- `share: { why }`, in private adverts only, says why a node that lends
  nothing does not: one of `off`, `battery`, `low-power`, `hot`, `closed`,
  `memory`, `no-model` or `no-engine`. Anything else, and a `why` from a
  node whose roles say it lends, is dropped. Older nodes ignore it.
- `images: [{ id, name }]`, in private adverts only, lists the picture
  models a node makes pictures with ([Pictures](#pictures)).
- `meshMemory: true`, in private adverts only, says the node is in the
  mesh memory pool with this peer: it answers this peer's mesh memory
  questions and may ask it ([Mesh memory](#mesh-memory)). A node sends it
  only to the peers of the meshes it shares with, so the advert one peer
  gets can differ from another's in this field.
- `links` are the path round trips this node measured to its peers, in ms
  (see [Liveness](#liveness)), which let another device plan a pipeline
  that this node heads. Each peer gets only those to itself and to the
  peers that share a mesh with it. A peer reached only through a relay is
  left out: no split runs over that connection.
- `relay: { key, proof, reach }`, in private adverts only, says the node
  relays for its own meshes' nodes ([Connections through a
  relay](#connections-through-a-relay)): `key` is its relay's public key
  (64 hex characters), `proof` that key's Ed25519 signature over
  `ai-mesh/v1/relay` and the node's 32-byte swarm key (128 hex
  characters), and `reach` the first 16 hex characters of the swarm keys
  of the nodes it reaches directly that share a mesh with this peer, at
  most 64. A node sends it only to the peers it reaches directly over the
  internet. Receivers drop it without a `proof`, and from an advert whose
  `platform` is a phone's or `unknown`. Older nodes ignore it.
- Public adverts carry no name, no links, no `relay`, no `storage.free`
  and no `storage.read`, and `roles.stage` is always false for them.

Receivers keep only the fields above. A number out of range becomes 0
(`memory.budget` and `memory.ram` are capped at `memory.total`, a model's
`active` and `expertBytes` at its `bytes`, and `storage.read` is at most
1000), names lose control and bidi characters and are cut to length, and
lists are cut to 8 devices, 64 models, 64 links and 64 `tps` entries. An
advert that is not an object with `v: 1` is ignored and the peer keeps its
last one. At most one advert a second is
applied per peer; a newer one waits for its turn, and only the newest of
those is kept.

## Delegated requests

The requester sends REQUEST with a fresh `id` to one executor. `kind` is
`chat` or `completion`; `body` is an OpenAI-style request body. A body over
192 KiB of JSON goes as the frame's raw bytes instead, so a request can be
at most 4 MiB. The executor keeps only known fields within limits
(`lib/body.js`): messages with roles `system`, `user`, `assistant` and
`tool`, text and inline images (`data:` URLs of PNG, JPEG or GIF
only, by their bytes too, each of at most 64 megapixels and 256 megapixels
together), sampling fields, `max_tokens`, `stop`, `tools`, `tool_choice`,
`response_format`, `chat_template_kwargs.enable_thinking` and
`reasoning_effort`. By default `max_tokens` is 2048 when the body does not
set it, and at most 32768 for private peers and 2048 for public ones.

The executor streams CHUNK frames with OpenAI-style deltas (`content`,
`reasoning_content`, `tool_calls`, `role`), each with a `pad` of spaces that
brings its JSON to a multiple of 64 bytes, so frame sizes do not show how
long each token is; a receiver ignores `pad`. It ends with RESULT, or with
ERROR and a code such as `ERR_BUSY`, `ERR_NO_MODEL`, `ERR_NOT_SERVING`,
`ERR_NO_ROUTE`, `ERR_TIMEOUT` or `ERR_BAD_REQUEST`. RESULT's `route` says how
the executor ran it: `{ mode: 'delegate' | 'pipeline', stages }`. For a
private request it split, `devices` lists its stages in device order,
`{ name, bytes, layers, modelBytes }`, at most 16, names cleaned and
numbers bounded; a receiver drops `devices` from a public peer. When it
guessed tokens ahead, RESULT has `guesses: { kind, drafted, accepted }`,
with `kind` one of `'mtp'`, `'draft'` and `'ngram'` and the two counts whole
numbers, accepted at most drafted; a receiver keeps them only so. A device
that does not know the field ignores it. An
executor whose system says memory is short answers `ERR_BUSY` instead of
loading the model, unless it runs that model already; busy is not a
failure, and the requester asks another device. To the person's own
devices an `ERR_BUSY` says why, in `why`: `'memory'` for this, `'slots'`
when it runs all the requests it takes for others (or a device that holds
part of the model is busy with another), and a CHUNK `waiting` may say
`'loading'` too. Strangers get no `why`, and a stranger that sends one is
not believed. A device that does not know the field ignores it. When no other device can
run it, the requester waits and sends the request again after 2 seconds,
twice as long each time up to 15 seconds, until its `timeout` runs out.

An executor that has the model but no room for it yet, because the models
it has loaded are all answering, or the model's context is full of other
answers, holds the request until it has room, first come first served,
instead of refusing it. Meanwhile it sends CHUNK frames with no `delta` and
a `waiting` field: `{ reason: 'memory', ahead }`, where `ahead` is how many
requests wait before it there, when it starts waiting, when that number
changes and every 15 seconds; then `waiting: false` once it waits no more,
before the first delta. An executor that has to load the model first, for
one of the person's own devices, says so the same way after 400 ms:
`{ reason: 'busy', ahead: 0, why: 'loading' }`. These frames are padded
too. They keep the request
from timing out as silent, and the requester passes them on to its caller.
The requester keeps only the latest one until its caller reads it, so they
never pile up. A device without this field in its CHUNK frames reads them
as empty deltas and drops them. `reason` may also be `'busy'` in what a
requester tells its own caller, never on the wire. The wait ends with the
request's `timeout`, as `ERR_TIMEOUT`. A request for a model that is loaded
but answers as many requests as it runs at once waits the same way, with
`reason: 'busy'` and `ahead` the requests before it on that model.

### Pictures

A REQUEST of `kind: 'image'` asks for a picture: `{ id, kind: 'image', body:
{ prompt, negativePrompt?, width?, height?, steps?, seed?, model? }, timeout }`,
inline, with no `model` field outside the body (`model` there is a picture
model's id such as `sdxs-512`). The executor checks the body as
`cleanImageBody` does and refuses anything out of bounds with
`ERR_BAD_REQUEST`.

- Only private peers: a picture request from a public peer is refused with
  `ERR_NOT_SERVING` before anything else, and a device lists its picture
  models (`images: [{ id, name }]` in its ADVERT, at most 8) to private
  peers only, while it lends. A device that does not know the kind refuses
  it with `ERR_BAD_REQUEST` ("Unknown request kind").
- The executor sends CHUNK frames with `progress: { phase, step, steps,
  seed, width, height, ms }`, padded like answer frames. Each one counts as
  activity for the idle timers on both sides; the requester keeps only the
  latest until its caller reads it.
- It ends with RESULT `{ id, finish_reason: 'stop', image: { mime:
  'image/png', width, height, seed, steps, model, ms, bytes } }` and the PNG
  as the frame's raw payload, at most 4 MiB. The executor checks the PNG
  before it sends it, and the requester checks it again: the signature, the
  IHDR header, and the width and height the result says. Neither side takes
  a picture with a side past 2048, and the requester takes none larger
  than it asked for: each side it named, rounded up to 64 and at least 512
  (the smallest a model makes). The size is read from the PNG's own bytes,
  whatever the result says. A picture that fails a check ends the request
  with `ERR_BAD_OUTPUT`.
- A device makes one picture at a time and answers `ERR_BUSY` to another.

- Only the peer a request was sent to may answer it, on the connection it
  went out on, and only the sender may cancel it (CANCEL).
- The executor stops a request that produces nothing for 120 seconds, one
  whose model goes 60 seconds without a token once the first has come, and
  any request after its `timeout` (default 10 minutes, at most 30). The
  requester gives up on an executor that sends nothing for 120 seconds
  before the first token, or for 60 seconds after it.
- A device runs at most 2 requests for others at once, or for the person's
  own devices as many as a model loaded there runs at once when that is
  more (up to 8, `policy.concurrency` in its advert to them); 4 per private
  peer and 1 per public peer, and strangers together 1.
- A request from a public peer runs on that device alone. One from a private
  peer may use the executor's own private peers as pipeline stages.
- The requester stops an answer that runs past what it asked for: more
  CHUNK frames than its `max_tokens` (32768 when unset) plus 64, or more
  than 32 MiB of text, counted in UTF-8 bytes over content, reasoning and
  tool calls. It sends CANCEL and the request fails with `ERR_TOO_LONG`.
- ERROR may say more about a failure. `stall: true` means the answer had
  begun and then went quiet. `peer` names the stage that failed in a
  pipeline the executor heads, so the requester plans its next try without
  that stage and keeps the executor; it is read only from private peers,
  since only they run requests as pipelines. The requester cannot see the
  executor's pipeline, so it takes the name only for a device that can be
  a stage of it: one of its own private peers in a mesh with the executor
  that said it lends memory for pipelines within the last 90 seconds, or
  one it met in such a mesh that is gone for it too. And from one executor
  three times a minute. Past either, the failure counts against the
  executor.
- If the executor fails before the first token, the requester plans again
  without that device (3 tries in all). If it fails after, the requester
  sends a new REQUEST to another device to carry the answer on: for a chat,
  the messages with the answer so far as the last assistant message, which
  llama.cpp continues; for a completion, the prompt with the text so far;
  with `max_tokens` lowered by the tokens already sent and `timeout` set to
  what is left of the first one. When only reasoning had come, it sends the
  request as it was. Nothing else on the wire changes, and the device that
  carries it on does not know it is a continuation.
- A request for model `auto` never goes out as such: the requester picks
  the model and sends its id.

## Mesh memory

What a node remembers of the person's chats and work, in a pool with their
other devices. Not the memory a node lends to run models (`memory` in an
advert).

- Off unless the app turns it on. A node in the pool sends `meshMemory:
  true` in its advert to each private peer that is in a mesh it shares
  with, and to no other. After a MEMBERS frame that changes what a peer is
  in, the node sends that peer its advert again, so the field follows.
- Two nodes are in the pool together when each has the field from the
  other. A node answers and asks only those, and only in the meshes it
  shares with. Out of the pool it sends no MESH_MEMORY_ASK at all.
- MESH_MEMORY_ASK `{ id, query, limit, timeout }` goes only to private
  peers whose advert says so, in a mesh the asker shares with. `query` is text, one line, at most 500
  characters, `''` for the newest; `limit` how many items, 1 to 16 (8 when
  left out); `timeout` the ms the asker waits. Both frames are padded like
  answer frames (`pad`).
- The answer comes on the connection the ask went out on, from the peer it
  went to, as MESH_MEMORY_ANSWER `{ id, items }`: at most `limit` items of
  `{ text, role, app, at, title }` (text at most 2000 characters, role
  `user`, `assistant` or `note`, app at most 32 of `a-z 0-9 . _ -`, at in ms,
  title at most 120 characters), at most 16 KiB of JSON. Anything else from
  any other peer, or on another connection, is dropped. Each side cleans
  each item.
- Or `{ id, code, message }`: `ERR_NOT_SHARING` (off, or this peer is not
  in the pool with it), `ERR_BUSY` (more than 12 a minute from one peer with a burst of 4,
  2 at once from it, or more than 60 a minute in all with a burst of 16, or
  8 at once in all; a peer that reconnects keeps its count),
  `ERR_BAD_REQUEST`, `ERR_TIMEOUT`
  (its app took longer than 4 seconds, or the asker's `timeout`) or
  `ERR_FAILED`.
- A node that turns it off answers what it is still looking up with
  `ERR_NOT_SHARING` at once and sends the advert without the field to every
  private peer in the same moment, and asks nothing more. A peer that
  leaves the meshes it shares gets the same, as does a peer whose own
  advert stops saying it.
- A node in the pool with no memory of its own answers `{ id, items: [] }`.
- Public peers: these frames from a public connection are dropped unread,
  with no answer, and a public advert never has the field.
- A node that does not know these types ignores them (as with any unknown
  type) and never sends the field, so nobody asks it.

## Pipelines (llama.cpp RPC)

When a model is split, the **head** (a node with the model file) sends
STAGE_PREPARE to each stage. A head that runs another device's request asks
only stages that share a mesh with that device, and does not run it on a
pipeline it built before with a stage that does not (`ERR_BUSY`). A stage that agrees starts llama.cpp's RPC
server on its loopback interface and answers STAGE_READY. A stage accepts
only peers of a private mesh, only one head at a time, only while it lends
memory for stages, only a `budget` (the bytes of its part, which a
STAGE_PREPARE must name: one with none, or with 0, is refused with
`ERR_BAD_REQUEST`) it lends, measured when the request comes rather than at
its last advert (5% over is let through), only while its system does not say memory is short (on
macOS, the kernel's memory pressure at warn or critical; on Linux, tasks
waiting for memory a tenth of the time, or free memory below the margin;
on Windows, free memory below the margin), and only a head with the same
llama.cpp build and RPC protocol version (`engine`). It measures a
graphics card's free memory again for the part. Otherwise it answers ERROR with the `session`
and a code (`ERR_NOT_ALLOWED`, `ERR_BAD_REQUEST`, `ERR_NOT_SERVING`,
`ERR_ENGINE_MISMATCH`, `ERR_BUSY`, `ERR_STAGE_FAILED`). The head gives up on a stage that has not
answered within 90 seconds. A split runs over direct connections only: a
head plans no stage it reaches only through a relay, and a stage refuses a
STAGE_PREPARE that came through one, or from a head it reaches only through
one, with `ERR_NOT_ALLOWED`.

The head then listens on a loopback port per stage and starts `llama-server`
with `--rpc` pointing at those ports. Each TCP connection llama-server opens
becomes a tunnel: TUNNEL_OPEN, then TUNNEL_DATA both ways in pieces of at
most 1 MiB, then TUNNEL_END. The receiver of TUNNEL_DATA answers TUNNEL_ACK
for the bytes written to its socket: once 256 KiB of them wait, or 20 ms
after the first, so llama.cpp's many small messages are acknowledged
together and a large transfer as it goes. One TUNNEL_ACK names at most
4 MiB. A sender with 8 MiB or more
unacknowledged stops reading its socket until less than half of that is
left, and a receiver closes a tunnel when more than 16 MiB wait to be
written. A stage holds at most 8 tunnels for its head at once (llama-server
keeps one, and a second for a moment as it starts) and answers TUNNEL_END
to a TUNNEL_OPEN past that, and to one that came through a relay.

STAGE_RELEASE from the head ends a stage's part. Sent on another connection,
it can overtake its own STAGE_PREPARE; a stage keeps the last 256 sessions
released that way and ignores a STAGE_PREPARE for one of them. A stage that
ends its part on its own sends ERROR with the `session`:
`ERR_STAGE_CRASHED` when its RPC server died, or `ERR_NOT_SERVING` when it
stops lending, after which it waits up to 5 seconds for the head's
STAGE_RELEASE before it stops anyway. llama-server aborts when one of its
RPC connections drops, so a head that ends a session stops llama-server
first and closes the tunnels after.

Per generated token the head sends each stage its input activations and
reads the outputs back, so stages talk to the head and not to each other.
Measured with Qwen3.5 0.8B, that is about 18 KB in and 4 KB out per stage per
token. Stages run the RPC server with its cache on: weight tensors over
10 MiB are kept on disk under the FNV-1a-64 hash of their bytes, so a second
load sends hashes instead of those weights.

## Stage chain (partial backends)

A second, generic way to split work, for backends that can run a range of
layers themselves. The llama.cpp engine does not use it. ACTIVATION frames
carry activations from stage to stage along `route`, a list of at most 64
node ids. A stage accepts an activation only from the stage before it, or
from the origin for the first stage. The last stage answers the origin with
RESULT and the output as raw bytes, directly or relayed back along the route
when it has no connection to the origin. Relayed frames carry `origin`,
`route` and `at`, and a relaying node checks that the frame came from a
later stage of the same route. Only private peers take part, over direct
connections: a node sends no ACTIVATION or RESULT over a connection through
a relay, and ignores one that came over one.
