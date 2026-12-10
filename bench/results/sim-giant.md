# A trillion parameters and more

2026-11-28, peer-llm 1.0.0, 227.8 min.

Kimi K2 (1.03 trillion parameters) and Kimi K3 (2.78 trillion), mixtures of experts, planned from their real GGUF headers (all files, read with range requests). The iPhone 13 mini asks; the large models' files are on the computers that keep large files (bench/sim/meshes.js heldBy). Plans read experts from disk only when no plan in memory exists, as the SDK does; a token then reads that part from the head's SSD at the SDK's own first guess of its speed. Runs are emulated through the devices, 16 tokens after a short prompt, after a first answer that builds the pipeline (asked again 20 s apart while the model still loads). Every device waits up to 10 minutes for a first token (the router's idleTimeout, an SDK option); one mesh keeps the default 2 minutes.

| Model | Repo, quant | File GB | Needs GiB | Parameters | A token reads GB | Experts |
|---|---|---|---|---|---|---|
| kimi-k2-1bit | unsloth/Kimi-K2-Instruct-0905-GGUF UD-TQ1_0 | 248.6 | 232.8 | 1026B | 12.0 | 8 of 384 |
| kimi-k2-4bit | unsloth/Kimi-K2-Instruct-0905-GGUF UD-Q4_K_XL | 588.1 | 548.9 | 1026B | 19.6 | 8 of 384 |
| kimi-k3-1bit | unsloth/Kimi-K3-GGUF UD-Q1_0 | 466.4 | 435.2 | 2779B | 68.2 | 16 of 896 |
| kimi-k3-4bit | unsloth/Kimi-K3-GGUF UD-Q4_K_XL | 1508.7 | 1405.9 | 2779B | 86.8 | 16 of 896 |
| deepseek-70b-q2 | unsloth/DeepSeek-R1-Distill-Llama-70B-GGUF IQ2_XXS | 19.4 | 21.2 | 71B | 19.0 | dense |
| llama-70b-q4 | unsloth/Llama-3.3-70B-Instruct-GGUF Q4_K_M | 42.5 | 42.7 | 71B | 41.9 | dense |

## ordinary-50-default-timeouts: 50 devices, the SDK's default timeouts

3 iphone-13-mini, 3 android-high, 6 android-mid, 8 mac-mini-m1, 6 raspberry-pi-5, 5 iphone-16, 9 laptop-rtx-4060, 5 laptop-cpu, 5 desktop-rtx-4070. The iPhone sees 49 others; together they lend 262.8 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline, experts from disk | 8 | 10.1 / 27.5 / 145.4 | 0.304 | n/a | ERR_BUSY | 121, 1 (ERR_STAGE_REFUSED) | n/a |

50 devices in 5 processes, linked in 3 s; event loop p99 3.0 ms, frames 0.01 ms late on average; machine load 6.7 before, 3.1 after.

## ordinary-100: 100 devices

6 iphone-13-mini, 10 laptop-cpu, 10 iphone-16, 15 mac-mini-m1, 13 android-mid, 6 android-high, 17 laptop-rtx-4060, 10 desktop-rtx-4070, 13 raspberry-pi-5. The iPhone sees 64 others; together they lend 522.3 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline, experts from disk | 10 | 10 / 27.5 / 141.7 | 0.302 | 0.300 | 144251 | 218, 1 | rtx4060-10 2 + rtx4060-4 1 + rtx4070-3 2 + rtx4070-7 2 + rtx4060-3 1 + rtx4070-8 2 + rtx4060-11 2 + rtx4070-6 2 + rtx4060-9 1 + rtx4070-9 2 + rtx4070-4 44 |
| kimi-k2-4bit | no device has the file |  |  | n/a | n/a |  |  | n/a |
| kimi-k3-1bit | no device has the file |  |  | n/a | n/a |  |  | n/a |
| kimi-k3-4bit | no device has the file |  |  | n/a | n/a |  |  | n/a |
| deepseek-70b-q2 | pipeline | 2 |  | 8.749 | 6.040 | 13572 | 16, 1 | rtx4060-1 23 + rtx4060-7 24 + rtx4070-1 33 |
| llama-70b-q4 | pipeline | 5 |  | 3.157 | 2.530 | 4977 | 21, 1 | rtx4060-1 12 + rtx4060-7 13 + rtx4070-4 19 + rtx4070-3 19 + rtx4070-1 17 |

100 devices in 8 processes, linked in 60 s (each sees 31 to 64 others, median 64: a device keeps 64 peers at most); event loop p99 3.1 ms, frames 0.07 ms late on average; machine load 3.1 before, 2.9 after.

## ordinary-200: 200 devices

13 iphone-13-mini, 21 desktop-rtx-4070, 33 laptop-rtx-4060, 21 iphone-16, 25 raspberry-pi-5, 25 android-mid, 12 android-high, 29 mac-mini-m1, 21 laptop-cpu. The iPhone sees 64 others; together they lend 1056.1 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline, experts from disk | 12 | 9.6 / 27.5 / 130.7 | 0.315 | 0.250 | 152104 | 225, 1 | rtx4070-9 2 + rtx4070-7 2 + rtx4060-4 1 + rtx4070-6 2 + rtx4070-1 1 + rtx4070-5 2 + rtx4060-5 2 + rtx4060-11 1 + rtx4060-8 2 + rtx4070-3 46 |
| kimi-k2-4bit | no device has the file |  |  | n/a | n/a |  |  | n/a |
| kimi-k3-1bit | no device has the file |  |  | n/a | n/a |  |  | n/a |
| kimi-k3-4bit | no device has the file |  |  | n/a | n/a |  |  | n/a |
| deepseek-70b-q2 | pipeline | 2 |  | 11.455 | 10.840 | 1093 | 14, 1 | rtx4070-5 43 + rtx4070-4 37 |
| llama-70b-q4 | pipeline | 5 |  | 3.218 | 3.060 | 3854 | 20, 1 | rtx4060-8 12 + rtx4070-3 20 + rtx4060-7 12 + rtx4070-4 19 + rtx4070-9 17 |

200 devices in 8 processes, linked in 60 s (each sees 43 to 64 others, median 64: a device keeps 64 peers at most); event loop p99 3.4 ms, frames 1.66 ms late on average; machine load 2.9 before, 14.8 after.

## ordinary-50+big-home: 56 devices

3 iphone-13-mini, 5 laptop-cpu, 8 mac-mini-m1, 9 laptop-rtx-4060, 2 desktop-rtx-4090, 2 macbook-pro-m4-pro, 6 android-mid, 3 android-high, 6 raspberry-pi-5, 5 iphone-16, 2 mac-studio-m4-max, 5 desktop-rtx-4070. The iPhone sees 55 others; together they lend 565.1 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline | 3 | 92.3 / 18.4 / 0 | 10.084 | 5.130 | 3579 | 173, 1 | studio-2 22 + rtx4060-3 1 + rtx4070-2 2 + rtx4060-8 2 + rtx4060-7 1 + studio-1 33 |
| kimi-k2-4bit | pipeline, experts from disk | 7 | 85.8 / 28 / 273 | 0.325 | 0.310 | 145756 | 334, 1 | studio-2 11 + rtx4070-5 1 + rtx4090-1 2 + rtx4070-2 1 + rtx4070-4 1 + m4pro-1 3 + studio-1 42 |
| kimi-k3-1bit | pipeline, experts from disk | 12 | 22.9 / 59.5 / 25.5 | 1.080 | 0.750 | 46946 | 174, 1 | studio-1 20 + studio-2 19 + m4pro-2 7 + m4pro-1 7 + rtx4090-2 4 + rtx4070-3 2 + rtx4070-1 2 + rtx4070-2 2 + rtx4070-5 2 + rtx4070-4 2 + cpulaptop-3 2 + rtx4090-1 24 |
| kimi-k3-4bit | pipeline, experts from disk | 4 | 81.9 / 28 / 1159.8 | 0.092 | n/a | ERR_TIMEOUT | 1207, 1 (ERR_TIMEOUT) | n/a |
| deepseek-70b-q2 | delegate | 1 |  | 28.729 | 18.890 | 408 | 26, 1 | studio-1 |
| llama-70b-q4 | delegate | 1 |  | 13.019 | 8.420 | 730 | 57, 1 | studio-1 |

56 devices in 5 processes, linked in 9 s; event loop p99 6.0 ms, frames 1.33 ms late on average; machine load 6.3 before, 16.8 after.

## ordinary-50+big-city: 56 devices

3 iphone-13-mini, 5 laptop-cpu, 8 mac-mini-m1, 9 laptop-rtx-4060, 2 desktop-rtx-4090, 2 macbook-pro-m4-pro, 6 android-mid, 3 android-high, 6 raspberry-pi-5, 5 iphone-16, 2 mac-studio-m4-max, 5 desktop-rtx-4070. The iPhone sees 55 others; together they lend 565.1 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline, experts from disk | 2 | 92.4 / 28 / 104.4 | 0.903 | 8.270 | 1699 | 169, 1 | studio-2 22 + rtx4090-2 6 + studio-1 33 |
| kimi-k2-4bit | pipeline, experts from disk | 7 | 85.8 / 28 / 273 | 0.309 | 0.310 | 145820 | 335, 1 | studio-2 11 + rtx4090-2 2 + rtx4070-4 1 + rtx4070-5 1 + rtx4070-1 1 + m4pro-2 3 + studio-1 42 |
| kimi-k3-1bit | pipeline, experts from disk | 11 | 93.6 / 28 / 121.8 | 0.627 | 0.550 | 74825 | 260, 1 | studio-2 20 + rtx4060-5 1 + rtx4090-2 4 + rtx4070-4 2 + rtx4070-5 2 + rtx4070-1 2 + m4pro-2 7 + studio-1 55 |
| kimi-k3-4bit | delegate, experts from disk | 1 | 87.5 / 28 / 1290.1 | 0.084 | 0.090 | 1187114 | 1201, 1 (ERR_TIMEOUT) | studio-2 7 + rtx4090-1 1 + rtx4090-2 1 + studio-1 84 |
| deepseek-70b-q2 | delegate | 1 |  | 28.680 | 19.090 | 648 | 28, 1 | studio-2 |
| llama-70b-q4 | delegate | 1 |  | 13.011 | 8.400 | 846 | 58, 1 | studio-2 |

56 devices in 5 processes, linked in 6 s; event loop p99 9.8 ms, frames 22.52 ms late on average; machine load 115.1 before, 91.8 after.

## ordinary-50+big-world: 56 devices

3 iphone-13-mini, 5 laptop-cpu, 8 mac-mini-m1, 9 laptop-rtx-4060, 2 desktop-rtx-4090, 2 macbook-pro-m4-pro, 6 android-mid, 3 android-high, 6 raspberry-pi-5, 5 iphone-16, 2 mac-studio-m4-max, 5 desktop-rtx-4070. The iPhone sees 55 others; together they lend 565.1 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline, experts from disk | 2 | 92.4 / 28 / 104.4 | 0.924 | 0.740 | 56200 | 237, 1 | cpulaptop-4 2 + cpulaptop-5 1 + studio-2 58 |
| kimi-k2-4bit | pipeline, experts from disk | 3 | 88 / 28 / 414.7 | 0.220 | 0.210 | 230367 | 432, 1 | studio-2 |
| kimi-k3-1bit | pipeline, experts from disk | 3 | 92.5 / 28 / 295.8 | 0.386 | 0.290 | 160856 | 350, 1 | m1mini-3 1 + cpulaptop-4 2 + cpulaptop-5 2 + studio-2 88 |
| kimi-k3-4bit | delegate, experts from disk | 1 | 87.5 / 28 / 1290.1 | 0.084 | n/a | ERR_TIMEOUT | 1201, 1 (ERR_TIMEOUT) | n/a |
| deepseek-70b-q2 | delegate | 1 |  | 28.228 | 18.330 | 493 | 26, 1 | studio-1 |
| llama-70b-q4 | delegate | 1 |  | 12.915 | 8.410 | 890 | 57, 1 | studio-1 |

56 devices in 5 processes, linked in 15 s; event loop p99 6.7 ms, frames 23.43 ms late on average; machine load 6.6 before, 8.4 after.

## ordinary-50+studios-city: 56 devices

3 iphone-13-mini, 5 laptop-cpu, 8 mac-mini-m1, 9 laptop-rtx-4060, 6 mac-studio-m4-max, 6 android-mid, 3 android-high, 6 raspberry-pi-5, 5 iphone-16, 5 desktop-rtx-4070. The iPhone sees 55 others; together they lend 826.8 GiB.

| Model | Plan | Devices | Head: fast / RAM / disk GiB | Estimate tokens/s | Ran tokens/s | First token (ms) | First answer (s, tries) | Ran on |
|---|---|---|---|---|---|---|---|---|
| kimi-k2-1bit | pipeline | 3 |  | 7.873 | 7.860 | 1668 | 111, 1 | studio-2 18 + studio-5 23 + studio-3 20 |
| kimi-k2-4bit | pipeline | 6 | 90.4 / 8.9 / 0 | 3.387 | 3.440 | 3722 | 139, 1 | studio-2 11 + studio-5 10 + studio-1 10 + studio-4 10 + studio-6 10 + studio-3 10 |
| kimi-k3-1bit | pipeline | 5 |  | 3.186 | 2.500 | 4803 | 130, 1 | studio-2 19 + studio-5 19 + studio-1 18 + studio-4 19 + studio-3 18 |
| kimi-k3-4bit | pipeline, experts from disk | 3 | 80 / 28 / 1116.3 | 0.096 | n/a | ERR_BUSY | 621, 2 (ERR_STAGE_REFUSED) | n/a |
| deepseek-70b-q2 | delegate | 1 |  | 28.713 | 18.310 | 349 | 27, 1 | studio-1 |
| llama-70b-q4 | delegate | 1 |  | 13.019 | 8.430 | 723 | 57, 1 | studio-1 |

56 devices in 5 processes, linked in 3 s; event loop p99 12.4 ms, frames 10.89 ms late on average; machine load 6.3 before, 47.5 after.
