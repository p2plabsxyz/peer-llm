# Emulated devices

2026-11-27, peer-llm 1.0.0, 14.5 min.

Speeds of every device type: measured where a device of that kind was measured, else modeled from its memory bandwidth at the efficiency of the measured devices of its class. The home run again on emulated devices checks the emulation against the measurements it was fitted on (a consistency check). The one-machine splits of real llama.cpp (real-distances.json, real-split.json) went into no fit: running them again on emulated devices checks the hop model on data it has not seen.

A token takes t0 + bytes read / (efficiency x bandwidth). t0 = 1.27 ms, from the M5 measured on two models (Qwen3.5-0.8B-Q4_K_M, 522 MB a token, on the home network; Qwen3.5 4B, 3.51 GB a token, real-split.json). Efficiency, the share of a device's memory bandwidth a token's weights stream at: macbook-air-m5 0.694, mac-mini-m1 0.617, raspberry-pi-5 0.375; a device not measured gets its class's mean, GPU 0.655, CPU 0.375.

| Measured device | Model | Measured tokens/s | Class model | Error | Left out of its class | Error |
|---|---|---|---|---|---|---|
| MacBook Air M5 (32 GB) | 0.52 GB a token (home) | 161.8 | 154.6 | -4.5% | 147.1 | -9.1% |
| MacBook Air M5 (32 GB) | 3.51 GB a token (real-split) | 29.1 | 27.5 | -5.4% | 26.0 | -10.8% |
| Mac mini M1 (8 GB) | 0.52 GB a token (home) | 73.2 | 77.3 | 5.7% | 81.4 | 11.2% |
| Raspberry Pi 5 (8 GB) | 0.52 GB a token (home) | 12.1 | 12.1 | 0.0% | n/a (only one) | n/a |

Split: a Wi-Fi hop costs 23.0 ms a token (fitted on the M1 split), a CPU runs its part of a split 2.04 times slower than alone (fitted on the Pi split). Per hop llama.cpp's RPC adds 1.45 ms and 1.19 round trips a token (fitted on real llama.cpp on one machine); a split's tunnel frames wait 2.9 ms more each way than pings (fitted to the Wi-Fi hop).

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
| This device alone | 161.8 | 162.6 | 0.5% | 220 | 215 |
| Delegated to Mac mini M1 | 73.2 | 73.3 | 0.1% | 849 | 824 |
| Delegated to Raspberry Pi 5 | 12.1 | 12.1 | -0.0% | 10571 | 10473 |
| Delegated to iPhone | no-executor: memory | 40.6 | n/a | n/a | 1473 |
| Split, Mac mini M1 + MacBook Air M5 | 31.8 | 30.9 | -2.9% | 2041 | 2087 |
| Split, Raspberry Pi 5 + MacBook Air M5 | 13.3 | 13.4 | 0.8% | 27584 | 8231 |

4 devices in 2 processes, linked in 3 s; event loop p99 2.9 ms, frames 0.02 ms late on average; machine load 3.4 before, 2.7 after.

## Real llama.cpp splits on one machine, emulated

Not used in any fit: real-distances.json, real-split.json. Three devices of the M5's kind on loopback, every frame between them delayed by half the round trip.

| Round trip (ms) | Over 2, real | Emulated | Error | Over 3, real | Emulated | Error | 4B over 3, real | Emulated | Error |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 127.84 | 126.45 | -1.1% | 110.67 | 102.90 | -7.0% | 27.92 | 25.98 | -7.0% |
| 10 | 44.54 | 50.88 | 14.2% | 26.19 | 30.22 | 15.4% | 14.62 | 16.23 | 11.0% |
| 15 | 34.11 | 38.79 | 13.7% | 20.37 | 22.18 | 8.9% |  |  |  |
| 20 | 28.39 | 31.57 | 11.2% | 16.45 | 17.56 | 6.8% | 10.83 | 11.70 | 8.0% |
| 80 | 10.18 | 9.71 | -4.6% | 5.46 | 4.98 | -8.8% |  |  |  |
| 150 | 5.88 | 5.34 | -9.2% | 3.05 | 2.72 | -10.8% |  |  |  |
