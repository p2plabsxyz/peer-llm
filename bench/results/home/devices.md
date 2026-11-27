Qwen3.5-0.8B-Q4_K_M, 8 tokens after a prompt of about 950, medians of 1 runs after a warmup, 4096-token context, llama.cpp b12063, guessing ahead off, 2026-11-26 (Pacific time).

| Device | Chip | Memory | Connection | Round trip (ms) | Lends memory |
|--------|------|--------|------------|-----------------|--------------|
| MacBook Air M5 | Apple M5 | 32 GB | Wi-Fi | this device | n/a |
| iPhone | Phone | 4 GB | n/a | 8.5 (min 7) | no |
| Mac mini M1 | Apple M1 | 8 GB | Wi-Fi | 10 (min 9) | yes |
| Raspberry Pi 5 | Cortex-A76 | 8 GB | Wi-Fi | 7.5 (min 6) | yes |

| Setup | Devices | Blocks | Tokens/s | Prompt tokens/s | First token (ms) |
|-------|---------|--------|----------|-----------------|------------------|
| This device alone | MacBook Air M5 | 24 | 161.8 | 4450 | 220 |
| Delegated to iPhone | iPhone | n/a | failed: no-executor: memory | n/a | n/a |
| Delegated to Mac mini M1 | Mac mini M1 | 24 | 73.2 | 1173 | 849 |
| Delegated to Raspberry Pi 5 | Raspberry Pi 5 | 24 | 12.1 | 91 | 10571 |
| Split over 2 devices | Raspberry Pi 5 + MacBook Air M5 | 12 + 12 | 13.3 | 34 | 27584 |
| Split over 2 devices | Mac mini M1 + MacBook Air M5 | 12 + 12 | 31.8 | 467 | 2041 |
| Split over 3 devices | MacBook Air M5 + Raspberry Pi 5 + Mac mini M1 | n/a | failed: Mac mini M1: This device does not have that much memory to lend now | n/a | n/a |

Tokens/s is counted on the device that asked, as tokens arrive. Prompt tokens/s is what llama.cpp reported on the device that read the prompt. Round trips are the mesh's own pings, one a second, before the runs.
