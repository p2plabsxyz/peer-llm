# What a mesh can run

2026-11-27, peer-llm 1.0.0, 3.3 min.

Plans are what peer-llm's scheduler picks on the device that asks (an iPhone 13 mini), with every other device's advert; runs are answers through the emulated devices. Models marked plan only are mixtures of experts, planned but not run.

## Ordinary devices, 50 (homes of five in one city)

3 iphone-13-mini, 3 android-high, 6 android-mid, 8 mac-mini-m1, 6 raspberry-pi-5, 5 iphone-16, 9 laptop-rtx-4060, 5 laptop-cpu, 5 desktop-rtx-4070. The iPhone sees 49 others; together they lend 262.8 GiB, the most any one lends is 11.04 GiB.

| Model | Needs GiB | One device holds it | Plan | Devices | Estimate tokens/s | Ran tokens/s | First token (ms) | Modeled tokens/s |
|---|---|---|---|---|---|---|---|---|
| qwen-0.8b | 1.6 | yes | delegate | 1 | 550.47 |  |  |  |
| deepseek-70b-q2 | 21.2 | no | pipeline | 2 | 8.11 | 6.30 | 1943 | 6.37 |
| gemma-e4b | 6.0 | yes | delegate | 1 | 65.26 |  |  |  |
| qwen-27b | 19.0 | no | pipeline | 2 | 8.28 |  |  |  |
| llama-70b-q4 | 42.7 | no | pipeline | 5 | 2.79 | 2.96 | 3916 | 3.00 |
| hermes-405b | 230.9 | no | no: not-enough-memory: memory |  | n/a |  |  |  |
| qwen-35b-a3b (plan only) | 21.5 | no | pipeline | 2 | 14.56 |  |  |  |
| gpt-oss-120b (plan only) | 60.3 | no | pipeline | 7 | 2.53 |  |  |  |
| qwen-122b-a10b (plan only) | 72.3 | no | pipeline | 9 | 2.00 |  |  |  |
| qwen-397b-a17b (plan only) | 228.4 | no | no: not-enough-memory: memory |  | n/a |  |  |  |
| deepseek-v3.1 (plan only) | 378.7 | no | no device has the file |  | n/a |  |  |  |
| kimi-k3-1bit (plan only) | 435.2 | no | no device has the file |  | n/a |  |  |  |
| kimi-k3-4bit (plan only) | 1406.0 | no | no device has the file |  | n/a |  |  |  |
| qwen-4b-check (plan only) | 4.9 | yes | no device has the file |  | n/a |  |  |  |

Largest model this mesh runs that no single device holds: Qwen3.5 122B-A10B (72.3 GiB), pipeline over 9 devices.
- llama-70b-q4: rtx4060-9 12 + rtx4060-5 13 + rtx4070-2 19 + rtx4070-1 19 + rtx4070-5 17
- deepseek-70b-q2: rtx4060-7 23 + rtx4060-8 24 + rtx4070-4 33

50 devices in 5 processes, linked in 3 s; event loop p99 3.0 ms, frames 0.03 ms late on average; machine load 2.8 before, 3.7 after.

## Mixed devices, 50 (homes of five in one city)

3 iphone-13-mini, 3 android-high, 6 android-mid, 5 macbook-air-m5, 4 raspberry-pi-5, 5 laptop-cpu, 5 iphone-16, 4 mac-mini-m1, 3 macbook-pro-m4-pro, 1 desktop-rtx-4090, 6 laptop-rtx-4060, 4 desktop-rtx-4070, 1 mac-studio-m4-max. The iPhone sees 49 others; together they lend 552.8 GiB, the most any one lends is 94 GiB.

| Model | Needs GiB | One device holds it | Plan | Devices | Estimate tokens/s | Ran tokens/s | First token (ms) | Modeled tokens/s |
|---|---|---|---|---|---|---|---|---|
| qwen-0.8b | 1.6 | yes | delegate | 1 | 942.78 |  |  |  |
| deepseek-70b-q2 | 21.2 | yes | delegate | 1 | 28.67 | 18.29 | 350 | 18.40 |
| gemma-e4b | 6.0 | yes | delegate | 1 | 117.90 |  |  |  |
| qwen-27b | 19.0 | yes | delegate | 1 | 29.84 |  |  |  |
| llama-70b-q4 | 42.7 | yes | delegate | 1 | 13.01 | 8.42 | 739 | 8.44 |
| hermes-405b | 230.9 | no | no: not-enough-memory: stage-latency |  | n/a |  |  |  |
| qwen-35b-a3b (plan only) | 21.5 | yes | delegate | 1 | 204.58 |  |  |  |
| gpt-oss-120b (plan only) | 60.3 | yes | delegate | 1 | 149.52 |  |  |  |
| qwen-122b-a10b (plan only) | 72.3 | yes | delegate | 1 | 69.11 |  |  |  |
| qwen-397b-a17b (plan only) | 228.4 | no | no: not-enough-memory: stage-latency |  | n/a |  |  |  |
| deepseek-v3.1 (plan only) | 378.7 | no | no: not-enough-memory: memory |  | n/a |  |  |  |
| kimi-k3-1bit (plan only) | 435.2 | no | no: not-enough-memory: memory |  | n/a |  |  |  |
| kimi-k3-4bit (plan only) | 1406.0 | no | no: not-enough-memory: memory |  | n/a |  |  |  |
| qwen-4b-check (plan only) | 4.9 | yes | no device has the file |  | n/a |  |  |  |

- llama-70b-q4: studio-1
- deepseek-70b-q2: studio-1

50 devices in 5 processes, linked in 3 s; event loop p99 2.9 ms, frames 0.02 ms late on average; machine load 3.7 before, 2.4 after.
