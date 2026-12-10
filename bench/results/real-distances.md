Qwen3.5-0.8B-Q4_K_M (0.53 GB, 24 blocks), llama.cpp b12063, 4096-token context, guessing ahead off, on darwin-arm64 (Apple M5), 2026-11-27 (UTC). Every device is a mesh in one process on this one machine, sharing its GPU: a split shows what splitting and distance cost, not a gain from pooling memory. Load averages 1.99, 2.6, 2.44 at the start, 2.63, 2.41, 2.25 at the end; highest memory pressure level 1.

128 tokens after a prompt of about 950, medians of 3 runs after a warmup. A round trip is a delay of half of it on every frame each way between the three devices, pings included, and on llama.cpp's own TCP a proxy in front of each stage. The runs lift the scheduler's latency bounds so the far ones run at all; "Shipped bounds plan" is what it plans with the bounds it ships with (250 ms to a device that runs it alone, 25 ms to a stage). A alone, no mesh: 165.32 tokens/s.

| Round trip (ms) | Measured A to B (ms) | Delegated (tokens/s) | Split over 2: tunnels / TCP | Split over 3: tunnels / TCP | Per hop, tunnels: 2 / 3 (ms) | Shipped bounds plan: one other device holds it | two hold it | only three do |
|---|---|---|---|---|---|---|---|---|
| 0 | 0 | 162.29 | 127.84 / 144.59 | 110.67 / 133.16 | 1.8 / 1.5 | delegate to A | split over B+A | split over B+C+A |
| 10 | 10 | 159.16 | 44.54 / 43.64 | 26.19 / 26.05 | 16.4 / 16.1 | delegate to A | split over B+A | split over B+C+A |
| 15 | 15 | 163.7 | 34.11 / 32.18 | 20.37 / 19.42 | 23.3 / 21.5 | delegate to A | split over B+A | split over B+C+A |
| 20 | 21 | 162.92 | 28.39 / 27.08 | 16.45 / 16.22 | 29.2 / 27.4 | delegate to A | split over B+A | split over B+C+A |
| 80 | 80 | 165.2 | 10.18 / 10.16 | 5.46 / 5.45 | 92.2 / 88.6 | delegate to A | none (stage-latency) | none (stage-latency) |
| 150 | 150 | 163.47 | 5.88 / 5.88 | 3.05 / 3.06 | 164 / 160.9 | delegate to A | none (stage-latency) | none (stage-latency) |

| Round trip (ms) | First token (ms), median [range]: delegated | split over 2 | split over 3 |
|---|---|---|---|
| 0 | 222 [222 to 224] | 535 [528 to 536] | 739 [704 to 774] |
| 10 | 241 [235 to 247] | 536 [535 to 645] | 1049 [814 to 1132] |
| 15 | 237 [237 to 239] | 768 [557 to 774] | 881 [874 to 1235] |
| 20 | 243 [242 to 243] | 841 [761 to 860] | 920 [891 to 1380] |
| 80 | 401 [305 to 402] | 1533 [830 to 1548] | 2442 [1227 to 2449] |
| 150 | 476 [390 to 476] | 943 [926 to 997] | 1496 [1389 to 3869] |

Mixed: A and B 10 ms apart, C 80 ms from both. Shipped bounds plan: delegate to A when C asks and A holds it; split over B+A when two devices hold it; none (stage-latency) when only all three do.

Tokens/s is counted where the request was asked, as tokens arrive. Per hop: (ms per token of the split - ms per token of A alone) / (devices - 1).
