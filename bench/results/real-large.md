Qwen3.8-27B-UD-Q4_K_M (16.56 GB, 65 blocks), llama.cpp b12063, 4096-token context, guessing ahead off, on darwin-arm64 (Apple M5), 2026-11-27 (UTC). Every device is a mesh in one process on this one machine, sharing its GPU: a split shows what splitting and distance cost, not a gain from pooling memory. Load averages 2.64, 2.99, 2.92 at the start, 3.12, 2.98, 3.05 at the end; highest memory pressure level 2.

128 tokens after a prompt of about 900, medians of 3 runs after a warmup, the scheduler's shipped bounds. Caps: every device lends 6 GB (5.59 GiB).

| Setup | Devices (blocks) | Tokens/s | Prompt tokens/s | First token (ms) | Per hop (ms) |
|---|---|---|---|---|---|
| A alone, with room for it | A (65) | not run: memory pressure reached level 2 during the split | n/a | n/a | n/a |
| Split, round trip 0 ms | C (19) + D (18) + B (18) + A (10) | 4.55 | 71 | 13429 | n/a |
| Split, round trip 10 ms | B (19) + C (18) + D (18) + A (10) | 4.13 | 69 | 13854 | n/a |

Capped, each device asked to run it alone: A: none (no-executor) (A: memory); B: none (no-executor) (A: memory); C: none (no-executor) (A: memory); D: none (no-executor) (A: memory). Model auto: split over D+C+B+A (19+18+18+10 blocks).
