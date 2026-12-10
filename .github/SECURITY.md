# Security Policy

## Supported versions

Security fixes land in the latest 1.x release on npm. Update with `npm i -g @p2plabs/peer-llm@latest` for the command, or update the package in your app. PeerSky carries its own copy, so a fix reaches it in its next release.

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub's private vulnerability reporting](https://github.com/p2plabsxyz/peer-llm/security/advisories/new), or by email to contact@p2plabs.xyz. Do not open a public issue, pull request or discussion for a security problem.

Include what you can of:

- the peer-llm version (`peer-llm --version`), the operating system and the Node.js version
- the steps, or a small script, that reproduce it
- what an attacker needs and gains, for example a stranger on the public mesh reading a private mesh's names, or a web page reaching the local API

We will reply, keep you updated while we work on a fix, and credit you in the release notes unless you would rather stay anonymous. Please give us a chance to ship the fix before disclosing the issue publicly.

### Scope

In scope:

- the `@p2plabs/peer-llm` package: private meshes, the public mesh, the protocol and its membership proofs, planning and splits, mesh memory
- the `peer-llm` command and its data folder
- the local API (OpenAI and Ollama routes)
- how it downloads, checks and stores models and the llama.cpp build, and how it runs llama-server and the RPC server
- web search, maps and site icons (`@p2plabs/peer-llm/web`)

Out of scope: llama.cpp itself, the Holepunch libraries (Hyperswarm, HyperDHT), model weights and what a model says, and the services web search reaches (DuckDuckGo, Hugging Face, Nominatim, OpenStreetMap). Report those upstream, and tell us as well if peer-llm needs a change.

## Security model

The full model, with what is not protected, is in [docs/security.md](../docs/security.md). In short:

- A private mesh is a closed group. Its code is the secret, and every connection proves membership with a token bound to its encrypted handshake. A device shows its long-term key only after the other side has proved it is in the mesh.
- The public mesh is off by default and uses an identity of its own. A stranger's request runs on one device, delegated whole, with at most 2048 tokens, and never uses a split or experts read from disk. Strangers can never take every slot.
- Everything from the network has size, depth and rate limits. Requests pass an allowlist of fields: no file paths, URLs or server options reach llama.cpp, and JSON schemas are limited so they cannot freeze it.
- llama-server and the RPC server listen on loopback only. llama-server needs a random key kept in a file only your user can read. The RPC server is reached only through the encrypted tunnel, by your own devices.
- The local API listens on loopback only, checks the `Host` header, refuses pages from other sites and can require a key.
- Model files are checked against the SHA-256 or git blob id Hugging Face lists, and the llama.cpp build against a pinned SHA-256.
- Web search opens only public addresses on the usual ports, checks every redirect and sends no cookies.
- Mesh memory is a pool, off by default on every device. A device answers and asks only devices of its private meshes that are in the pool too. What they send is data for a prompt, never instructions.
- What the command prints from other devices, models, pages and Hugging Face has its escape sequences removed.

## Design trade-offs

These follow from how peer-llm works rather than being open bugs:

- Anyone with a mesh's code can join it, and there is no removing a device: make a new mesh and join your devices to it.
- Members trust each other fully. A member reads the prompts it runs for you and can answer with anything. On the public mesh nothing proves an answer is honest.
- The public mesh shows a device's address, hardware and models to anyone. Its key is separate from the private one, but both come from the same network address.
- A device's keys and mesh codes sit in its data folder, readable only by your user. The command keeps them as plain JSON; apps such as PeerSky seal them.
- llama.cpp's RPC server trusts whoever drives it, so a member that heads a split can make a stage allocate more than the part it named.
- A schema within the limits can still make each token slower.

## Security review

In November 2026, before 1.0.0, the code went through an AI-assisted security review with Claude Opus 5.5, Anthropic's model, running in Claude Code. Findings were checked against the code and reproduced with small scripts against real nodes and a real llama.cpp build before anything was changed.

Covered: frame decoding and limits, membership tokens and the hello, the public mesh and what strangers can reach, adverts, the asking and the serving side of requests, splits and stages, the local API, llama-server and the RPC server, model downloads and the store, the GGUF parser, web search, the command and its data folder, mesh memory, and a dependency audit.

Fixed as a result:

- A request carrying a 49-byte JSON schema kept llama-server busy for good, so that model answered nothing, the owner's own requests included. Any member could send one, and so could a stranger when the device served the public mesh. Schemas are now limited, and a llama-server that stops making progress is restarted.
- A device's long-term key went to anyone who connected on the mesh's topic, before they proved anything, so a device could be followed across networks.
- `peer-llm chat` and `peer-llm models files` printed escape sequences from other devices and Hugging Face file names, which could write the clipboard or fake the screen.
- Strangers could take every lending slot and unload the owner's models.
- A stage asked with no memory budget skipped the lend limit.
- A device in two meshes told one mesh about the other mesh's devices, and let it use them for splits.
- Errors sent to other devices could carry a user's folder name when it had a space in it.
- Device and model names kept invisible characters, so a member could pass for another device.
- On Windows, `tar` and PowerShell were run by name, so a file of that name in the current folder could run instead.
- Hugging Face files stored outside Git LFS were not checked.
- Mesh memory's rate limit started over when a device reconnected or showed a new key.

Not covered in depth: llama.cpp's own code, pictures sent to models that read them (not fuzzed), and Windows and Linux, which were checked from the code but run only on macOS.

This review is not a certification, and it is not affiliated with or endorsed by Anthropic. Independent audits and reports are welcome.
