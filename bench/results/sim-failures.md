# Devices that fail mid-answer

2026-11-27, peer-llm 1.0.0, 5.5 min.

Devices lose their power mid-answer: nothing more leaves them and their llama.cpp programs die, as when a device is unplugged; their connections stay open and silent, so the others notice only by the silence. The devices that ask (phones) are never among them. A finished answer has every word once, in order.

Random: any device but those that ask. Busy: the devices running a part of an answer at that moment first.

| Devices lost | Picked | In use | 70B answers started | Finished intact | Hit | Gap when hit, median ms | Gap when not hit, median ms | Other answers finished | Errors |
|---|---|---|---|---|---|---|---|---|---|
| 3 of 50 (5%) | random | 0 | 4 (0 turned away busy) | 4 | 2 | 659 | 671 | 8/8 | none |
| 13 of 50 (25%) | random | 3 | 4 (0 turned away busy) | 4 | 2 | 34997 | 664 | 8/8 | none |
| 3 of 50 (5%) | busy | 3 | 4 (0 turned away busy) | 4 | 4 | 15838 | n/a | 7/8 | none |
| 13 of 50 (25%) | busy | 7 | 4 (0 turned away busy) | 0 | 4 | 661 | n/a | 6/8 | ERR_PEER_GONE |

- 5%, random: 2 llama-server starts after the loss; parts not held before would have taken 0 s in all over the network at the link rate (not waited for). 50 devices in 5 processes, linked in 15 s; event loop p99 3.2 ms, frames 0.04 ms late on average; machine load 2.2 before, 1.7 after.
- 25%, random: 2 llama-server starts after the loss; parts not held before would have taken 2073 s in all over the network at the link rate (not waited for). 50 devices in 5 processes, linked in 15 s; event loop p99 3.1 ms, frames 0.03 ms late on average; machine load 1.7 before, 2.2 after.
- 5%, busy: 3 llama-server starts after the loss; parts not held before would have taken 4335 s in all over the network at the link rate (not waited for). 50 devices in 5 processes, linked in 15 s; event loop p99 3.1 ms, frames 0.03 ms late on average; machine load 2.2 before, 2.6 after.
- 25%, busy: 3 llama-server starts after the loss; parts not held before would have taken 0 s in all over the network at the link rate (not waited for). 50 devices in 5 processes, linked in 3 s; event loop p99 3.0 ms, frames 0.04 ms late on average; machine load 2.6 before, 2.5 after.
