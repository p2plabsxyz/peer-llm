# Emulated devices

2026-11-27, peer-llm 1.0.0, 16.3 min.

Speeds of every device type: measured where a device of that kind was measured, else modeled from its memory bandwidth at the efficiency of the measured devices of its class. The home run again on emulated devices checks the emulation against the measurements it was fitted on (a consistency check). The one-machine splits of real llama.cpp (real-distances.json, real-split.json) went into no fit: running them again on emulated devices checks the hop model on data it has not seen.

A token takes t0 + bytes read / (efficiency x bandwidth). t0 = 1.27 ms, from the M5 measured on two models (Qwen3.5-0.8B-Q4_K_M, 522 MB a token, on the home network; Qwen3.5 4B, 3.51 GB a token, real-split.json). Efficiency, the share of a device's memory bandwidth a token's weights stream at: macbook-air-m5 0.694, mac-mini-m1 0.617, raspberry-pi-5 0.375; a device not measured gets its class's mean, GPU 0.655, CPU 0.375.

| Measured device | Model | Measured tokens/s | Class model | Error | Left out of its class | Error |
|---|---|---|---|---|---|---|
| MacBook Air M5 (32 GB) | 0.52 GB a token (home) | 161.8 | 154.6 | -4.5% | 147.1 | -9.1% |
| MacBook Air M5 (32 GB) | 3.51 GB a token (real-split) | 29.1 | 27.5 | -5.4% | 26.0 | -10.8% |
| Mac mini M1 (8 GB) | 0.52 GB a token (home) | 73.2 | 77.3 | 5.7% | 81.4 | 11.2% |
| Raspberry Pi 5 (8 GB) | 0.52 GB a token (home) | 12.1 | 12.1 | 0.0% | n/a (only one) | n/a |

Split: a Wi-Fi hop costs 23.0 ms a token (fitted on the M1 split), a CPU runs its part of a split 2.04 times slower than alone, and its part of a prompt 8.2 times slower (both fitted on the Pi split, the second on its first token alone). Per hop llama.cpp's RPC adds 1.45 ms and 1.19 round trips a token (fitted on real llama.cpp on one machine); a split's tunnel frames wait 2.9 ms more each way than pings (fitted to the Wi-Fi hop).

## Device types

| Device | Memory GiB | Lends GiB | Bandwidth GB/s | Speed GB/s | How | Stage factor | 0.8B tokens/s | 70B 2-bit alone | 70B 4-bit alone | Splits |
|---|---|---|---|---|---|---|---|---|---|---|
| iPhone 13 mini (4 GB) | 3.6 | 1.74 | 34.1 | 22.3 | modeled | 1.00 | 40.6 | does not fit | does not fit | no (phone) |
| iPhone 16 (8 GB) | 8.0 | 3.72 | 60.0 | 39.3 | modeled | 1.00 | 68.8 | does not fit | does not fit | no (phone) |
| Android, Snapdragon 7 Gen 3 (8 GB) | 8.0 | 4.13 | 51.2 | 19.2 | modeled | 2.04 | 35.2 | does not fit | does not fit | no (phone) |
| Android, Snapdragon 8 Elite (12 GB) | 12.0 | 6.13 | 84.8 | 31.8 | modeled | 2.04 | 56.7 | does not fit | does not fit | no (phone) |
| MacBook Air M5 (32 GB) | 32.0 | 22.96 | 153.0 | 106.2 | measured | 1.00 | 161.8 | 5.55 | does not fit | yes |
| Mac mini M1 (8 GB) | 8.0 | 2.00 | 68.3 | 42.1 | measured | 1.00 | 73.2 | does not fit | does not fit | yes |
| MacBook Pro M4 Pro (48 GB) | 48.0 | 34.00 | 273.0 | 178.9 | modeled | 1.00 | 239.0 | 9.31 | does not fit | yes |
| Mac Studio M4 Max (128 GB) | 128.0 | 94.00 | 546.0 | 357.8 | modeled | 1.00 | 366.9 | 18.40 | 8.44 | yes |
| Windows laptop, RTX 4060 8 GB (16 GB RAM) | 16.0 | 7.13 | 256.0 | 167.8 | modeled | 1.00 | 228.5 | does not fit | does not fit | yes |
| Windows desktop, RTX 4070 12 GB (32 GB RAM) | 32.0 | 11.04 | 504.0 | 330.3 | modeled | 1.00 | 351.2 | does not fit | does not fit | yes |
| Linux desktop, RTX 4090 24 GB (64 GB RAM) | 64.0 | 23.14 | 1008.0 | 660.5 | modeled | 1.00 | 486.0 | 33.32 | does not fit | yes |
| Linux laptop, CPU only (16 GB) | 16.0 | 10.00 | 89.6 | 33.6 | modeled | 2.04 | 59.6 | does not fit | does not fit | yes |
| Raspberry Pi 5 (8 GB) | 7.8 | 1.75 | 17.1 | 6.4 | measured | 2.04 | 12.1 | does not fit | does not fit | yes |

Sources of the bandwidths:

- iPhone 13 mini: A15 with 4 GB LPDDR4X-4266 on a 64-bit bus, 34.1 GB/s (memory type from teardowns; Apple gives no figure)
- iPhone 16: A18 with 8 GB LPDDR5X-7500 on a 64-bit bus, 60 GB/s (memory type from teardowns; Apple gives no figure)
- Qualcomm, Snapdragon 7 Gen 3 product brief: LPDDR5 at up to 3200 MHz, 51.2 GB/s on a 64-bit bus
- Qualcomm, Snapdragon 8 Elite product brief: LPDDR5X at up to 5300 MHz, 84.8 GB/s on a 64-bit bus
- Apple, M5 announcement (October 2025): 153 GB/s unified memory bandwidth
- Apple M1: LPDDR4X-4266 on a 128-bit bus, 68.25 GB/s
- Apple, MacBook Pro tech specs: M4 Pro, 273 GB/s
- Apple, Mac Studio tech specs: M4 Max (16-core CPU), 546 GB/s
- NVIDIA, GeForce RTX 4060 Laptop GPU specs: 8 GB GDDR6, 128-bit, 256 GB/s
- NVIDIA, GeForce RTX 4070 specs: 12 GB GDDR6X, 192-bit, 504 GB/s
- NVIDIA, GeForce RTX 4090 specs: 24 GB GDDR6X, 384-bit, 1008 GB/s
- JEDEC DDR5-5600, two 64-bit channels: 89.6 GB/s
- Raspberry Pi 5 product brief: LPDDR4X-4267 on a 32-bit bus, 17.07 GB/s

## The home results, emulated

| Setup | Measured tokens/s | Emulated tokens/s | Error | Measured first token (ms) | Emulated first token (ms) |
|---|---|---|---|---|---|
| This device alone | 161.8 | 162.5 | 0.4% | 220 | 216 |
| Delegated to Mac mini M1 | 73.2 | 73.2 | -0.0% | 849 | 825 |
| Delegated to Raspberry Pi 5 | 12.1 | 12.1 | -0.0% | 10571 | 10472 |
| Delegated to iPhone | no-executor: memory | 40.6 | n/a | n/a | 1474 |
| Split, Mac mini M1 + MacBook Air M5 | 31.8 | 32.2 | 1.2% | 2041 | 2078 |
| Split, Raspberry Pi 5 + MacBook Air M5 | 13.3 | 13.3 | 0.1% | 27584 | 27644 |

4 devices in 2 processes, linked in 3 s; event loop p99 2.8 ms, frames 0.01 ms late on average; machine load 3.1 before, 2.3 after.

## Real llama.cpp splits on one machine, emulated

Not used in any fit: real-distances.json, real-split.json. Three devices of the M5's kind on loopback, every frame between them delayed by half the round trip.

| Round trip (ms) | Over 2, real | Emulated | Error | Over 3, real | Emulated | Error | 4B over 3, real | Emulated | Error |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 127.84 | 124.58 | -2.5% | 110.67 | 104.88 | -5.2% | 27.92 | 25.39 | -9.1% |
| 10 | 44.54 | 50.42 | 13.2% | 26.19 | 29.49 | 12.6% | 14.62 | 15.84 | 8.3% |
| 15 | 34.11 | 37.72 | 10.6% | 20.37 | 21.74 | 6.7% |  |  |  |
| 20 | 28.39 | 30.92 | 8.9% | 16.45 | 17.14 | 4.2% | 10.83 | 11.28 | 4.2% |
| 80 | 10.18 | 9.65 | -5.2% | 5.46 | 4.97 | -9.0% |  |  |  |
| 150 | 5.88 | 5.35 | -9.0% | 3.05 | 2.73 | -10.5% |  |  |  |

First token (ms), the same runs:

| Round trip (ms) | Over 2, real | Emulated | Error | Over 3, real | Emulated | Error | 4B over 3, real | Emulated | Error |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 535 | 352 | -34.2% | 739 | 449 | -39.2% | 2098 | 1970 | -6.1% |
| 10 | 536 | 350 | -34.7% | 1049 | 479 | -54.3% | 2250 | 1974 | -12.3% |
| 15 | 768 | 385 | -49.9% | 881 | 521 | -40.9% |  |  |  |
| 20 | 841 | 445 | -47.1% | 920 | 631 | -31.4% | 2289 | 2337 | 2.1% |
| 80 | 1533 | 501 | -67.3% | 2442 | 779 | -68.1% |  |  |  |
| 150 | 943 | 656 | -30.4% | 1496 | 1020 | -31.8% |  |  |  |
