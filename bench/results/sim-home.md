# The home mesh, emulated

2026-11-28, peer-llm 1.0.0, 9 min.

The home mesh of the measured devices, emulated on models of the three measured devices (their measured speeds on Qwen3.5 0.8B and the M5's on 4B, the fitted split numbers) and the measured round trips; the iPhone asks, and the 70B 2-bit file is on the MacBook only. The Mac mini and the Pi lend what they were set to (--memory 5 and 6); peer-llm caps each at what llama.cpp can use there (an 8 GB Mac's GPU share less its margin, the Pi's free RAM less its margin). The MacBook lends 13 GiB, the memory it had free when quiet with PeerSky open on 27 November (13.78 GiB), so the split takes nothing its apps hold; or 18 GiB.

| The MacBook lends | Asked from | Lending (GiB) | Plan | Devices (blocks) | Estimate tokens/s | Ran tokens/s | First token (ms) | Modeled tokens/s |
|---|---|---|---|---|---|---|---|---|
| 13 GiB | iPhone | MacBook Air M5 13.00, Raspberry Pi 5 5.95, Mac mini M1 4.33, iPhone 1.74 | pipeline | Raspberry Pi 5 21 + Mac mini M1 15 + MacBook Air M5 44 | 3.31 | 0.55 | 46247 | 0.55 |
| 18 GiB | iPhone | MacBook Air M5 18.00, Raspberry Pi 5 5.95, Mac mini M1 4.33, iPhone 1.74 | pipeline | Mac mini M1 15 + MacBook Air M5 65 | 5.37 | 3.73 | 1403 | 3.75 |


4 devices in 2 processes, linked in 3 s; event loop p99 2.8 ms, frames 0.03 ms late on average; machine load 6.2 before, 2.7 after.
