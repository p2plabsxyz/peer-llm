# Frames per request

2026-11-28, peer-llm 1.0.0, 5.9 min.

Every frame any device sends during one answer, at the protomux message, pings, pongs and adverts left out (as bench/messages.js counts them): one 0.8B answer delegated to a device, and one 70B (2-bit) answer split, from the iPhone 13 mini, on meshes of ordinary devices. Tunnel frames carry a split's activations.

| Devices | Seen by the asker | Delegated: frames | Delegated: kB | Split: devices | Split: frames | Split: frames a token | Split: MB |
|---|---|---|---|---|---|---|---|
| 10 | 9 | 66 | 9.1 | 3 | 549 | 17.2 | 10.92 |
| 25 | 24 | 66 | 9.1 | 2 | 291 | 9.1 | 5.46 |
| 50 | 49 | 66 | 9.1 | 2 | 308 | 9.6 | 5.46 |
| 100 | 64 | 66 | 9.1 | 2 | 291 | 9.1 | 5.46 |
| 200 | 64 | 66 | 9.1 | 2 | 293 | 9.2 | 5.46 |
