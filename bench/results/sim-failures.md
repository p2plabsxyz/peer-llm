# Devices that fail mid-answer

2026-11-28, peer-llm 1.0.0, 28.9 min.

Devices lose their power mid-answer: nothing more leaves them and their llama.cpp programs die, as when a device is unplugged; their connections stay open and silent, so the others notice only by the silence. The devices that ask (phones) are never among them. A finished answer has every word once, in order. Each row is several runs, each with other devices lost.

peer-llm at e7700d5 (with the fix for a lost head (828082a) and what followed); 5 runs a row, each with other devices lost.

Random: any device but those that ask. Busy: the devices running a part of an answer at that moment first. Hit: an answer that moved, failed or paused more than 2 s after the loss.

| Devices lost | Picked | Runs | Lost while in use | 70B answers started | Finished intact | Hit | Hit and finished | Gap when hit (ms): median [p10, p90] | Other answers finished | Errors |
|---|---|---|---|---|---|---|---|---|---|---|
| 3 of 50 (5%) | random | 5 | 4 | 17 (13 turned away busy) | 17/17 | 6 | 6/6 | 9433 [125, 19107] | 40/40 | none |
| 13 of 50 (25%) | random | 5 | 15 | 21 (9 turned away busy) | 16/21 | 12 | 7/12 | 24530 [17705, 31341] | 39/40 | ERR_STAGE_REFUSED, ERR_PEER_GONE |
| 3 of 50 (5%) | busy | 5 | 15 | 21 (9 turned away busy) | 21/21 | 13 | 13/13 | 19887 [1180, 24213] | 40/40 | none |
| 13 of 50 (25%) | busy | 5 | 36 | 21 (9 turned away busy) | 12/21 | 21 | 12/21 | 25597 [23757, 29372] | 40/40 | ERR_PEER_GONE |

The gap in parts, ms from the loss, median [p10, p90]: until the device that asked planned again, until the next word, and what each llama-server started after the loss took to load its parts:

| Devices lost | Picked | Asker planned again | Next word | Loading a new llama-server |
|---|---|---|---|---|
| 5% | random | 3692 [3508, 3695] | 13926 [9103, 19106] | 11438 [10848, 12028] |
| 25% | random | 3762 [2996, 7818] | 24529 [36, 31341] | 6126 [686, 12028] |
| 5% | busy | 3457 [3019, 3688] | 19886 [6801, 24212] | 10848 [686, 12028] |
| 25% | busy | 3213 [3102, 6748] | 25922 [24555, 29367] | 6018 [6018, 10301] |

Every run:

| Devices lost | Picked | Run | In use | 70B answers started | Finished intact | Hit | Gap when hit, median ms | Other answers finished | Errors |
|---|---|---|---|---|---|---|---|---|---|
| 3 of 50 (5%) | random | 1 | 1 | 2 (4 turned away busy) | 2 | 0 | n/a | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 2 | 0 | 3 (3 turned away busy) | 3 | 0 | n/a | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 3 | 1 | 4 (2 turned away busy) | 4 | 2 | 18389 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 4 | 1 | 3 (3 turned away busy) | 3 | 1 | 125 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 5 | 1 | 5 (1 turned away busy) | 5 | 3 | 1195 | 8/8 | ERR_BUSY |
| 13 of 50 (25%) | random | 1 | 3 | 3 (3 turned away busy) | 2 | 1 | 0 | 8/8 | ERR_STAGE_REFUSED, ERR_BUSY |
| 13 of 50 (25%) | random | 2 | 3 | 5 (1 turned away busy) | 4 | 5 | 19895 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | random | 3 | 2 | 6 (0 turned away busy) | 5 | 2 | 15784 | 8/8 | ERR_PEER_GONE |
| 13 of 50 (25%) | random | 4 | 6 | 4 (2 turned away busy) | 2 | 4 | 11541 | 7/8 | ERR_BUSY, ERR_PEER_GONE |
| 13 of 50 (25%) | random | 5 | 1 | 3 (3 turned away busy) | 3 | 0 | n/a | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | busy | 1 | 3 | 5 (1 turned away busy) | 5 | 2 | 19185 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | busy | 2 | 3 | 2 (4 turned away busy) | 2 | 2 | 18601 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | busy | 3 | 3 | 4 (2 turned away busy) | 4 | 4 | 21277 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | busy | 4 | 3 | 5 (1 turned away busy) | 5 | 2 | 657 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | busy | 5 | 3 | 5 (1 turned away busy) | 5 | 3 | 23598 | 8/8 | ERR_BUSY |
| 13 of 50 (25%) | busy | 1 | 7 | 4 (2 turned away busy) | 2 | 4 | 12540 | 8/8 | ERR_BUSY, ERR_PEER_GONE |
| 13 of 50 (25%) | busy | 2 | 7 | 5 (1 turned away busy) | 4 | 5 | 25613 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 3 | 9 | 4 (2 turned away busy) | 2 | 4 | 284 | 8/8 | ERR_BUSY, ERR_PEER_GONE |
| 13 of 50 (25%) | busy | 4 | 9 | 5 (1 turned away busy) | 2 | 5 | 1179 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 5 | 4 | 3 (3 turned away busy) | 2 | 3 | 23757 | 8/8 | ERR_PEER_GONE, ERR_BUSY |

