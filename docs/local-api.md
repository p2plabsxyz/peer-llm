# The local API

A node started with `peer-llm serve` or `createNodeMesh()` serves the mesh on
`http://127.0.0.1:11435` (in PeerSky: Settings > AI / LLMs > Local API). It
speaks both the OpenAI API and the Ollama API, so anything that can use
either works without changes. Requests are scheduled like any other: they
run on this device when it can, or on the best device of your mesh.

The code is `lib/node/http.js`. To serve it yourself, see
[`createHttpServer`](sdk.md#the-local-api).

## Contents

- [Endpoints](#endpoints)
- [Model names](#model-names)
- [Using it](#using-it)
- [Requests](#requests)
- [Errors](#errors)
- [Who can reach it](#who-can-reach-it)

## Endpoints

| OpenAI | Ollama |
| --- | --- |
| `GET /v1/models`, `GET /v1/models/{name}` (both with [`auto`](#model-names)) | `GET /api/tags`, `POST /api/show`, `GET /api/ps` |
| `POST /v1/chat/completions` | `POST /api/chat` |
| `POST /v1/completions` | `POST /api/generate` |
| | `GET /api/version`, `POST /api/pull` |

- `GET /` answers `Ollama is running` and `GET /health` answers
  `{"status":"ok"}`, as clients that probe for Ollama expect.
- `/api/pull` downloads nothing. It answers success when some device of the
  mesh has the model, and 404 when none has.
- `/api/ps` lists the models this API ran lately, for as long as each
  request's `keep_alive` said (5 minutes by default). Mesh models need no
  loading, so an Ollama request without messages or prompt only answers
  with `done_reason: "load"` (or `"unload"` with `keep_alive: 0`).
- `/api/version` answers `{"version":"0.18.3"}`, and
  `/api/experimental/model-recommendations` an empty list. The `ollama`
  command (`OLLAMA_HOST=127.0.0.1:11435 ollama list`) warns that its
  version differs from the server's; the warning is harmless, and every
  command works.
- Embeddings (`/v1/embeddings`, `/api/embed`, `/api/embeddings`) answer 501
  for now.

## Model names

Models are named the Ollama way, `family:tag`, from the model's file name:
`Qwen3.5-0.8B-Q4_0.gguf` is `qwen3.5-0.8b:q4_0`. Models that only another
device of the mesh has are listed too. A name is matched in any case, and
the family alone (`qwen3.5-0.8b`, or `qwen3.5-0.8b:latest`) works when only
one model has it. The model's id (the SHA-256 of its file), an id prefix of
at least 8 characters, or its full name work too. When two different models
would get the same name, all but one get part of their id added. Leaving
out `model` picks this device's first model, or else the first one listed.

Each model is reported with the node's context length (8192 by default,
`--ctx` in the CLI), or its own when that is smaller: in `/api/show`,
`/api/tags` and `/api/ps`.

**`auto`** lets the mesh pick the model for each request: the smallest one
that is up to it, judged from the request's text on this device (see
[Model auto](sdk.md#model-auto)). It works on all four chat and completion
routes, and the answer's `model` field names the model that ran, so a
greeting and a request for a proof can come back from different models.
When the device picked fails before it answers, the mesh picks again
without it, and that can be another model; the answer names that one.
`/v1/models` lists `auto` last, after the real models, so clients that take
the first entry are not affected, and `/v1/models/auto`, `/api/show` and
`/api/pull` know it. `/api/tags` lists real files only, since some clients
want a size and a digest for each entry. A model whose own name would be
`auto` gets part of its id added. With no model in reach, `auto` is not
listed and asking for it is a 404, as for any missing model; when there are
models but none can run the request, a 503 says why.

## Using it

**OpenAI SDKs and tools** (Cline, Zed, LangChain and others): base URL
`http://127.0.0.1:11435/v1`. Any API key works unless the node requires one.

```js
import OpenAI from 'openai'

const client = new OpenAI({ baseURL: 'http://127.0.0.1:11435/v1', apiKey: 'peer-llm' })
const stream = await client.chat.completions.create({
  model: 'qwen3.5-0.8b:q4_0',
  messages: [{ role: 'user', content: 'Hi' }],
  stream: true
})
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content || '')
```

**VS Code**: the Ollama extension takes the address in its `ollama.endpoint`
setting: `http://127.0.0.1:11435`. GitHub Copilot's Custom Endpoint takes
`http://127.0.0.1:11435/v1` with any non-empty API key; its models are
entered by hand.

**Continue**: add a model with `provider: ollama` and
`apiBase: http://127.0.0.1:11435`, or `provider: openai` and
`apiBase: http://127.0.0.1:11435/v1`. Chat works as it is. For edits, a
thinking model can spend the edit's whole token budget thinking, so turn
thinking off for the edit model. For autocomplete with a Qwen model, set its
fill-in-the-middle template, since Continue's default one is for other models:

```yaml
models:
  - name: Edits
    provider: openai
    apiBase: http://127.0.0.1:11435/v1
    model: qwen3.5-0.8b:q4_k_m
    useLegacyCompletionsEndpoint: false
    requestOptions:
      extraBodyProperties:
        reasoning_effort: none
    roles: [edit, apply]
  - name: Qwen autocomplete
    provider: openai
    apiBase: http://127.0.0.1:11435/v1
    model: qwen3.5-0.8b:q4_k_m
    roles: [autocomplete]
    promptTemplates:
      autocomplete: "<|fim_prefix|>{{{prefix}}}<|fim_suffix|>{{{suffix}}}<|fim_middle|>"
```

**aider**: `--openai-api-base http://127.0.0.1:11435/v1 --model openai/<model>`,
with `reasoning_effort: none` in a model settings file for a thinking model.

**Chatbox** and other chat apps: an "OpenAI API compatible" provider with
the `/v1` address. Turn off extra requests the app makes beside each
chat (titles, agent checks) on a small model: they share its memory with
the chat (see Requests).

**Open WebUI**: add an Ollama connection to `http://127.0.0.1:11435`. From a
container in Docker Desktop, use `http://host.docker.internal:11435`.

**curl**:

```sh
curl http://127.0.0.1:11435/api/chat \
  -d '{"model":"qwen3.5-0.8b:q4_0","think":false,"messages":[{"role":"user","content":"Hi"}]}'
```

`think: false` (`reasoning_effort: "none"` on the OpenAI routes) asks a
model that thinks first to answer straight away: see Thinking, below.

## Requests

- **Streaming.** OpenAI routes stream server-sent events when the body has
  `"stream": true`, with a usage chunk when `stream_options.include_usage` is
  set. Ollama routes stream NDJSON unless `"stream": false`. A stream sends
  its headers with its first token, so they can say where it runs, unless
  that takes over a minute or the mesh says the request waits for room:
  then the headers go out first. After that, an SSE stream that has sent
  nothing for 15 seconds gets a `: ping` comment; NDJSON gets none.
- **Length.** Without `max_tokens` (or `max_completion_tokens`; Ollama:
  `options.num_predict`), an answer runs until the model stops or fills the
  context (8192 tokens in PeerSky), up to the mesh's own limit (32768
  tokens by default).
- **Several at once.** One model runs 2 to 8 requests at once, as many as
  the device's free memory held when it loaded the model, and they share
  its context, which grows by half for each one past 2. A request starts
  when its prompt and its `max_tokens` fit beside the ones running;
  otherwise it waits its turn. A request without `max_tokens` may need the
  whole context, so it runs alone. Setting `max_tokens` lets short requests
  run side by side.
- **One choice.** `n` must be 1 (or left out).
- **Thinking.** On `/v1/chat/completions`, `reasoning_effort: "none"` (or
  `reasoning: { "effort": "none" }`) turns thinking off, as does
  `chat_template_kwargs: { "enable_thinking": false }`. On Ollama routes,
  `think` takes `true`, `false`, `"low"`, `"medium"`, `"high"` or `"max"`.
  Reasoning comes back as `reasoning_content` (OpenAI) or `thinking`
  (Ollama), never in the answer's text: also for a model that thinks in a
  block its prompt opened and writes no opening tag (DeepSeek R1 and its
  distills), and for one that thinks whatever the request asks. A request that says nothing gets the model's own default, which
  for many models is to think; the CLI's chat and PeerSky's apps turn it
  off unless asked.
- **Ollama options.** `temperature`, `top_p`, `top_k`, `min_p`, `seed`,
  `repeat_penalty`, `presence_penalty`, `frequency_penalty`, `stop` and
  `num_predict` are used; `format` takes `"json"` or a JSON schema (one
  with a `pattern`, or too large for llama.cpp to check quickly, gets a
  400, see [the SDK](sdk.md#requests)). Other options are ignored.
- **`/api/generate`.** The prompt (and `system`, `images`) becomes one chat
  turn under the model's template; `raw: true` sends the prompt as it is.
  `suffix` (fill in the middle) is refused, and so is `suffix` on
  `/v1/completions`, which also takes one text prompt only.
- **Tools and images.** Tool calls work on both APIs. Whether a model
  follows `tool_choice: "required"` or a named function is up to the model
  and llama.cpp: with thinking off, small models sometimes answer in text. Ollama routes send
  the calls whole at the end of the answer, with their arguments as an
  object. Images go to a model that reads them (one with a vision
  projector, `vision` in its `capabilities` on `/api/tags` and
  `/api/show`), and must be inline: Ollama's base64 `images`, or OpenAI
  `data:` URLs of PNG, JPEG or GIF (llama.cpp does not read WebP). The
  mesh never fetches a URL. Images for a model that does not read them get
  a 400 that names the model, before anything loads. So does a file that
  is not one of those three by its bytes, a picture of more than 64
  megapixels, and pictures of more than 256 megapixels together.
- **Limits.** A body may be at most 32 MiB. At most 16 chats and completions
  run at once; more get 429 with `Retry-After: 1`.
- **Answers that move.** When the device running an answer fails part way,
  another device carries it on from where it stopped
  ([When a device fails](sdk.md#when-a-device-fails)). A stream just goes
  on, and a whole answer comes back whole. Nothing in the answer marks the
  move, and `usage` counts it as one answer.

Every chat and completion answer carries an `X-Peer-LLM-Route` header that
says where it ran:

```
X-Peer-LLM-Route: {"executor":"Studio","mode":"delegate","stages":1}
```

The header names the device the answer began on: it is sent with the
first token, so it does not change when the answer moves. A first token
that takes over a minute, or one that waited for room on a busy device,
comes after headers that had to go out without it.

## Errors

OpenAI routes answer `{ "error": { "message", "type", "param", "code" } }`,
Ollama routes `{ "error": "message" }`. A stream that fails after it started
ends with one such error event.

| Status | When |
| --- | --- |
| 400 | A bad request, a prompt longer than the context (llama.cpp's own message, `code: context_length_exceeded` on OpenAI routes), or images for a model that does not read them (with `auto`: when no model in reach does) |
| 401 | An API key is required and missing or wrong |
| 403 | The `Host` header or the page's origin is not allowed, or a page sent none |
| 404 | No such route, or no such model |
| 405 | The wrong method for the route |
| 413 | The body is over 32 MiB, or the request is over the 4 MiB that can go to another device |
| 429 | Too many requests at once |
| 500 | Anything else, such as llama.cpp stopping in the middle of an answer that no other device could carry on |
| 501 | Embeddings |
| 502 | The device that ran it failed or went away |
| 503 | No device can run it now, a device is busy, or the API is shutting down |
| 504 | The request took too long |

## Who can reach it

- It listens on 127.0.0.1 unless told another loopback address, and refuses
  to listen on any address that is not loopback. Other computers use the
  mesh, not this port.
- The `Host` header must name this computer: `localhost` or a name under
  `.localhost`, a `127.x.x.x` address, `[::1]`, `0.0.0.0`, `[::]` or
  `host.docker.internal`, with any port. That stops DNS rebinding.
- A browser page can call it only from a local origin (`http://` or
  `https://` on `localhost`, `127.0.0.1` or `[::1]`, any port) or from an
  editor's own pages (`vscode-webview://`, `vscode-file://`, `app://`,
  `tauri://`). Other origins get 403, and so do `null`, `file:`, `data:`,
  `blob:` and peer-to-peer schemes such as `hyper:` and `ipfs:`, even when
  they are listed as allowed. An app can allow more origins with the
  `origins` option of `createHttpServer` and `createNodeMesh`, where `*`
  stands for any run of characters (`chrome-extension://*`).
  `createHttpServer` also takes `denyOrigins`, for local servers that show
  pages the app does not trust.
- A browser page that sends no origin gets 403 too. A local file in an
  Electron app sends none, as its file privileges skip CORS, but the
  browser still sends `Sec-Fetch-Site`, which programs never send. With no
  origin, a request with `Sec-Fetch-Site` gets in only when the person
  typed the address (`none`) or from the API's own page (`same-origin`).
  curl, the SDKs and Node's `fetch` send no `Sec-Fetch-Site` and get in.
  To `0.0.0.0`, `[::]` and `host.docker.internal` a browser sends neither
  header, so an app that opens local files must keep its pages from those
  names, as PeerSky does. Answers carry `Cache-Control: no-store`, so a
  browser keeps none that a page could read from its cache later.
- A key can be required with the `apiKey` option. Clients send it as
  `Authorization: Bearer <key>` or `X-Api-Key: <key>`; `/` and `/health`
  stay open. The CLI has no option for it.

Any program on this computer can use the API unless a key is set, other
accounts on a shared computer included. See [security.md](security.md).
