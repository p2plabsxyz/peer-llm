Qwen3.5-4B-Q6_K (3.53 GB, 32 blocks), llama.cpp b12063, 4096-token context, guessing ahead off, on darwin-arm64 (Apple M5), 2026-11-27 (UTC). Every device is a mesh in one process on this one machine, sharing its GPU: a split shows what splitting and distance cost, not a gain from pooling memory. Load averages 2.63, 2.41, 2.25 at the start, 2.38, 2.68, 2.42 at the end; highest memory pressure level 1.

128 tokens after a prompt of about 949, medians of 3 runs after a warmup, the scheduler's shipped bounds. Caps: just enough for three: capacities() in bench/llama.js, 2.84 GiB for A and 1.4 GiB for each of the others.

| Setup | Devices (blocks) | Tokens/s | Prompt tokens/s | First token (ms) | Per hop (ms) |
|---|---|---|---|---|---|
| A alone, with room for it | A (32) | 29.09 | 862 | 1124 | n/a |
| Split, round trip 0 ms | B (11) + C (10) + A (11) | 27.92 | 454 | 2098 | 0.7 |
| Split, round trip 10 ms | B (11) + C (10) + A (11) | 14.62 | 422 | 2250 | 17 |
| Split, round trip 20 ms | B (11) + C (10) + A (11) | 10.83 | 418 | 2289 | 29 |

Capped, each device asked to run it alone: A: none (no-executor) (A: memory); B: none (no-executor) (A: memory); C: none (no-executor) (A: memory). Model auto: split over B+C+A (11+10+11 blocks).
