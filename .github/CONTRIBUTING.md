# Contributing

> Contributions are always welcome!

## Issues

* Do not hesitate and [create a new Issue](https://github.com/p2plabsxyz/peer-llm/issues/new) if you see a bug, room for improvement or simply have a question.
* Feel free to work on issues that are [not assigned yet](https://github.com/p2plabsxyz/peer-llm/issues?utf8=✓&q=is%3Aissue+is%3Aopen+no%3Aassignee).
* Do not create a pull request without an issue before discussing the problem.
* Security problems go through [SECURITY.md](SECURITY.md), never a public issue.

## Pull Requests

* Make sure your PR comes with its own tests.
* Always be descriptive in your PR -> add screenshots or terminal output, explain in detail what improvements you did, or bugs you solved.
* Run `npm run lint` and `npm test` before you open it. CI runs both on Linux, Windows and macOS with Node 24, and on Linux with Node 20 as well. If you touch llama.cpp handling, also run `npm run test:e2e` with `PEER_LLM_LLAMA_DIR` and `PEER_LLM_TEST_MODEL` set (see the README).
* A change to what devices send each other goes in [docs/protocol.md](../docs/protocol.md), and a change to what is protected in [docs/security.md](../docs/security.md).

## Commits

* Your commit messages "should" follow the conventional commits guidelines. Learn more about it [here](https://www.conventionalcommits.org/en/v1.0.0/).

## Code Style

* We use [standard](https://standardjs.com/). `npm run lint` checks it.
* Words that steer web search and model `auto` live in `lib/words/<lang>.json`. Run `npm run words` after changing them.

## AI Usage Policy

### Purpose

At Peersky, we encourage contributors to use AI tools to improve efficiency and productivity. AI can be valuable for research, drafting, refactoring, and exploring ideas.

However, AI is an assistive tool. It does not replace professional skill, judgment, or accountability.

### Expectations

All AI-generated output must be thoroughly reviewed and fully understood before submission. Contributors are responsible for every line of code they commit, regardless of how it was produced.

If you cannot clearly explain, modify, or defend the code without AI assistance, it should not be submitted.

We expect contributors to already possess the skills required to complete tasks independently. AI should enhance your workflow, not compensate for gaps in knowledge or experience.

### Quality & Responsibility

Do not blindly accept AI output. Evaluate it for correctness, security, performance, and alignment with the project architecture.

Do not share confidential or sensitive information with AI tools.

Peersky collaborates with skilled professionals. We are not outsourcing judgment to automated systems.

Use AI thoughtfully. Maintain high standards. Take full ownership of your work.

## Questions
* Please reach out to us in [P2P Republic](https://peersky.p2plabs.xyz/peerchat/), our public room in PeerChat, or at contact@p2plabs.xyz.

*Hope to see your username on our list of [contributors](https://github.com/p2plabsxyz/peer-llm/graphs/contributors) 🎉*
