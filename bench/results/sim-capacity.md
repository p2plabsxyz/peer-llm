# What a mesh can run

2026-11-28, peer-llm 1.0.0, 4.7 min.

Plans are what peer-llm's scheduler picks on the device that asks (an iPhone 13 mini), with every other device's advert; runs are answers through the emulated devices. Models marked plan only are mixtures of experts, planned but not run.

## Ordinary devices, 50 (homes of five in one city)

3 iphone-13-mini, 3 android-high, 6 android-mid, 8 mac-mini-m1, 6 raspberry-pi-5, 5 iphone-16, 9 laptop-rtx-4060, 5 laptop-cpu, 5 desktop-rtx-4070. The iPhone sees 49 others; together they lend 262.8 GiB, the most any one lends is 11.04 GiB.

| Model | Needs GiB | One device holds it | Plan | Devices | Estimate tokens/s | Ran tokens/s | First token (ms) | Modeled tokens/s |
|---|---|---|---|---|---|---|---|---|
| qwen-0.8b | 1.6 | yes | delegate | 1 | 548.11 |  |  |  |
| deepseek-70b-q2 | 21.2 | no | pipeline | 3 | 5.28 | 9.72 | 1111 | 9.94 |
| gemma-e4b | 6.0 | yes | delegate | 1 | 65.23 |  |  |  |
| qwen-27b | 19.0 | no | pipeline | 3 | 5.35 |  |  |  |
| llama-70b-q4 | 42.7 | no | pipeline | 5 | 1.28 | 1.17 | 20576 | 1.17 |
| hermes-405b | 230.9 | no | no: not-enough-memory: memory |  | n/a |  |  |  |
| qwen-35b-a3b (plan only) | 21.5 | no | delegate | 1 | 105.28 |  |  |  |
| gpt-oss-120b (plan only) | 60.3 | no | pipeline | 4 | 4.86 |  |  |  |
| qwen-122b-a10b (plan only) | 72.3 | no | pipeline | 6 | 2.46 |  |  |  |
| qwen-397b-a17b (plan only) | 228.4 | no | pipeline | 5 | 0.34 |  |  |  |
| deepseek-v3.1 (plan only) | 378.7 | no | no device has the file |  | n/a |  |  |  |
| kimi-k3-1bit (plan only) | 435.2 | no | no device has the file |  | n/a |  |  |  |
| kimi-k3-4bit (plan only) | 1406.0 | no | no device has the file |  | n/a |  |  |  |
| kimi-k2-1bit (plan only) | 232.8 | no | no device has the file |  | n/a |  |  |  |
| kimi-k2-4bit (plan only) | 548.9 | no | no device has the file |  | n/a |  |  |  |
| qwen-4b-check (plan only) | 4.9 | yes | no device has the file |  | n/a |  |  |  |

Largest model this mesh runs that no single device holds: Qwen3.5 397B-A17B (228.4 GiB), pipeline over 5 devices.
- llama-70b-q4: rtx4060-9 13 + rtx4070-2 20 + rtx4060-7 12 + cpulaptop-4 18 + rtx4070-5 17
- deepseek-70b-q2: rtx4070-1 43 + rtx4070-3 37

50 devices in 5 processes, linked in 3 s; event loop p99 3.1 ms, frames 0.01 ms late on average; machine load 2.6 before, 3.2 after.

## Mixed devices, 50 (homes of five in one city)

3 iphone-13-mini, 3 android-high, 6 android-mid, 5 macbook-air-m5, 4 raspberry-pi-5, 5 laptop-cpu, 5 iphone-16, 4 mac-mini-m1, 3 macbook-pro-m4-pro, 1 desktop-rtx-4090, 6 laptop-rtx-4060, 4 desktop-rtx-4070, 1 mac-studio-m4-max. The iPhone sees 49 others; together they lend 552.8 GiB, the most any one lends is 94 GiB.

| Model | Needs GiB | One device holds it | Plan | Devices | Estimate tokens/s | Ran tokens/s | First token (ms) | Modeled tokens/s |
|---|---|---|---|---|---|---|---|---|
| qwen-0.8b | 1.6 | yes | delegate | 1 | 816.49 |  |  |  |
| deepseek-70b-q2 | 21.2 | yes | delegate | 1 | 28.53 | 18.32 | 351 | 18.40 |
| gemma-e4b | 6.0 | yes | delegate | 1 | 115.66 |  |  |  |
| qwen-27b | 19.0 | yes | delegate | 1 | 29.69 |  |  |  |
| llama-70b-q4 | 42.7 | yes | delegate | 1 | 12.98 | 8.41 | 743 | 8.44 |
| hermes-405b | 230.9 | no | no: not-enough-memory: stage-latency |  | n/a |  |  |  |
| qwen-35b-a3b (plan only) | 21.5 | yes | delegate | 1 | 197.94 |  |  |  |
| gpt-oss-120b (plan only) | 60.3 | yes | delegate | 1 | 145.94 |  |  |  |
| qwen-122b-a10b (plan only) | 72.3 | yes | delegate | 1 | 68.33 |  |  |  |
| qwen-397b-a17b (plan only) | 228.4 | no | delegate | 1 | 1.14 |  |  |  |
| deepseek-v3.1 (plan only) | 378.7 | no | pipeline | 2 | 0.24 |  |  |  |
| kimi-k3-1bit (plan only) | 435.2 | no | no device has the file |  | n/a |  |  |  |
| kimi-k3-4bit (plan only) | 1406.0 | no | no device has the file |  | n/a |  |  |  |
| kimi-k2-1bit (plan only) | 232.8 | no | no device has the file |  | n/a |  |  |  |
| kimi-k2-4bit (plan only) | 548.9 | no | no device has the file |  | n/a |  |  |  |
| qwen-4b-check (plan only) | 4.9 | yes | no device has the file |  | n/a |  |  |  |

Largest model this mesh runs that no single device holds: DeepSeek V3.1 (378.7 GiB), pipeline over 2 devices.
- llama-70b-q4: studio-1
- deepseek-70b-q2: studio-1

50 devices in 5 processes, linked in 3 s; event loop p99 3.1 ms, frames 0.02 ms late on average; machine load 3.2 before, 3.1 after.
