Qwen3.5-0.8B-Q4_K_M (0.53 GB, 24 blocks), llama.cpp b12063, 4096-token context, guessing ahead off, on darwin-arm64 (Apple M5), 2026-11-27 (UTC). Every device is a mesh in one process on this one machine, sharing its GPU: a split shows what splitting and distance cost, not a gain from pooling memory. Load averages 2.38, 2.68, 2.42 at the start, 3.38, 3.37, 3.03 at the end; highest memory pressure level 1.

Counting from 1 to 100, killed once the answer had said "40,", round trip 10 ms between every two devices. Unbroken at the same round trip: delegated 159.9 tokens/s (2482 ms), split over two 38.5 tokens/s (10239 ms).

| Killed | Model elsewhere | Carried on | Whole | Gap (ms), median [range] | Tokens/s with the kill | Off: error after (ms) | Off: asked again, past the kill point (ms) |
|---|---|---|---|---|---|---|---|
| delegated: llama-server | loaded | 10 of 10 | 10 of 10 | 92 [87.3, 94.3] | 149.5 | 15.2 | 1093 |
| delegated: llama-server | not loaded | 10 of 10 | 10 of 10 | 458 [441.8, 477.2] | 126.8 | 17.6 | 1524 |
| delegated: whole device | loaded | 10 of 10 | 10 of 10 | 95 [75, 99.5] | 127.4 | 0.9 | 1188 |
| delegated: whole device | not loaded | 10 of 10 | 10 of 10 | 398 [370, 509] | 122.4 | 0.8 | 1495 |
| split: stage rpc-server | a new stage loads | 10 of 10 | 10 of 10 | 4056 [4028.4, 4102.5] | 28.4 | 11.8 | 7822 |
| split: whole stage device | a new stage loads | 10 of 10 | 10 of 10 | 4048 [4017, 4060.4] | 28.6 | 4.8 | 7798 |

Gap: from the last token before the kill to the first token from the device that took the answer on. Tokens/s: over the whole answer, the kill included. Whole: every number once and in order, none lost and none said twice. With recovery off the answer ends with an error and is asked again from the start.
