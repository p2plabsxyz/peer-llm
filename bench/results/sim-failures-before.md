# Devices that fail mid-answer

2026-11-28, peer-llm 1.0.0, 27.8 min.

Devices lose their power mid-answer: nothing more leaves them and their llama.cpp programs die, as when a device is unplugged; their connections stay open and silent, so the others notice only by the silence. The devices that ask (phones) are never among them. A finished answer has every word once, in order. Each row is several runs, each with other devices lost.

peer-llm at be18fd3 (before the fix for a lost head (828082a)); 5 runs a row, each with other devices lost.

Random: any device but those that ask. Busy: the devices running a part of an answer at that moment first. Hit: an answer that moved, failed or paused more than 2 s after the loss.

| Devices lost | Picked | Runs | Lost while in use | 70B answers started | Finished intact | Hit | Hit and finished | Gap when hit (ms): median [p10, p90] | Other answers finished | Errors |
|---|---|---|---|---|---|---|---|---|---|---|
| 3 of 50 (5%) | random | 5 | 5 | 19 (11 turned away busy) | 17/19 | 7 | 5/7 | 34849 [109, 40144] | 40/40 | ERR_PEER_GONE |
| 13 of 50 (25%) | random | 5 | 13 | 17 (13 turned away busy) | 12/17 | 13 | 8/13 | 34724 [30202, 37583] | 40/40 | ERR_PEER_GONE |
| 3 of 50 (5%) | busy | 5 | 15 | 23 (7 turned away busy) | 18/23 | 13 | 8/13 | 37537 [30202, 39991] | 40/40 | ERR_PEER_GONE |
| 13 of 50 (25%) | busy | 5 | 38 | 17 (13 turned away busy) | 5/17 | 17 | 5/17 | 37017 [33387, 37932] | 29/40 | ERR_PEER_GONE |

The gap in parts, ms from the loss, median [p10, p90]: until the device that asked planned again, until the next word, and what each llama-server started after the loss took to load its parts:

| Devices lost | Picked | Asker planned again | Next word | Loading a new llama-server |
|---|---|---|---|---|
| 5% | random | 20879 [10931, 23332] | 6924 [0, 37567] | 10848 [686, 12028] |
| 25% | random | 10343 [7260, 20368] | 34662 [16, 37493] | 10848 [686, 12957] |
| 5% | busy | 10199 [8238, 23285] | 34527 [111, 39991] | 10848 [686, 12028] |
| 25% | busy | 10455 [10043, 10980] | 36990 [33387, 37898] | 6018 [6018, 10848] |

Every run:

| Devices lost | Picked | Run | In use | 70B answers started | Finished intact | Hit | Gap when hit, median ms | Other answers finished | Errors |
|---|---|---|---|---|---|---|---|---|---|
| 3 of 50 (5%) | random | 1 | 2 | 5 (1 turned away busy) | 3 | 3 | 229 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 3 of 50 (5%) | random | 2 | 1 | 5 (1 turned away busy) | 5 | 3 | 37568 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 3 | 1 | 3 (3 turned away busy) | 3 | 1 | 34849 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 4 | 0 | 2 (4 turned away busy) | 2 | 0 | n/a | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | random | 5 | 1 | 4 (2 turned away busy) | 4 | 0 | n/a | 8/8 | ERR_BUSY |
| 13 of 50 (25%) | random | 1 | 4 | 5 (1 turned away busy) | 1 | 5 | 127 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | random | 2 | 3 | 3 (3 turned away busy) | 2 | 3 | 34663 | 8/8 | ERR_BUSY, ERR_PEER_GONE |
| 13 of 50 (25%) | random | 3 | 1 | 4 (2 turned away busy) | 4 | 1 | 34661 | 8/8 | ERR_BUSY |
| 13 of 50 (25%) | random | 4 | 4 | 2 (4 turned away busy) | 2 | 2 | 31491 | 8/8 | ERR_BUSY |
| 13 of 50 (25%) | random | 5 | 1 | 3 (3 turned away busy) | 3 | 2 | 35569 | 8/8 | ERR_BUSY |
| 3 of 50 (5%) | busy | 1 | 3 | 6 (0 turned away busy) | 6 | 4 | 34395 | 8/8 | none |
| 3 of 50 (5%) | busy | 2 | 3 | 3 (3 turned away busy) | 2 | 1 | 0 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 3 of 50 (5%) | busy | 3 | 3 | 6 (0 turned away busy) | 6 | 4 | 38682 | 8/8 | none |
| 3 of 50 (5%) | busy | 4 | 3 | 5 (1 turned away busy) | 4 | 1 | 0 | 8/8 | ERR_BUSY, ERR_PEER_GONE |
| 3 of 50 (5%) | busy | 5 | 3 | 3 (3 turned away busy) | 0 | 3 | 121 | 8/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 1 | 8 | 5 (1 turned away busy) | 1 | 5 | 1179 | 4/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 2 | 9 | 3 (3 turned away busy) | 1 | 3 | 2135 | 6/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 3 | 5 | 3 (3 turned away busy) | 1 | 3 | 1180 | 7/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 4 | 9 | 2 (4 turned away busy) | 0 | 2 | 666 | 6/8 | ERR_PEER_GONE, ERR_BUSY |
| 13 of 50 (25%) | busy | 5 | 7 | 4 (2 turned away busy) | 2 | 4 | 18270 | 6/8 | ERR_PEER_GONE, ERR_BUSY |

