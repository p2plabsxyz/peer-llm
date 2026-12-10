DeepSeek R1 Distill Llama 70B, UD-IQ2_XXS (19.4 GB, 80 blocks), on the MacBook Air M5 (32 GB) alone, llama.cpp b12063, 8192-token context, one slot, no guessing ahead.

2026-11-26 (Pacific time), the machine busy with other work: 128 tokens after a prompt of 641 and 640 tokens, 2 runs after a warmup.

| Tokens/s | Prompt tokens/s | First token (ms) | GPU layers | GPU memory (MiB) | Planned (GiB) |
|----------|-----------------|------------------|------------|------------------|---------------|
| 1.41 | 16.4, 19.3 | 39095, 34172 | 81/81 | 20908 | 21.22 |

Memory before loading: 1.67 GiB free, 8.59 inactive, 3.76 speculative (vm_stat); with the model loaded: 0.05 free, 1.27 inactive. Memory pressure went from 1 to 2 (warning), and swap in use from 9152.69 MB to 12710.12 MB. Other heavy work ran at the same time, so these speeds are not those of a quiet machine.

2026-11-27 (Pacific time), the machine otherwise quiet (load average 2.85, 13.78 GiB free, pressure 1), with PeerSky open: the same run was stopped by its watchdog when memory pressure reached 4, critical, 11 s after the start, while the model loaded and before any token (0.17 GiB free, 23.7 GiB wired at that moment). No speed was measured.

Planned with peer-llm's layer manager from the file's header, each device lending three quarters of its memory, the model needs 21.22 GiB and this many identical devices: 2 of 16 GiB, 1 of 32 GiB, 1 of 64 GiB, 1 of 128 GiB, 1 of 512 GiB.
