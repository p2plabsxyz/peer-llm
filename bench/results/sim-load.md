# Many requests at once

2026-11-28, peer-llm 1.0.0, 17.9 min.

A closed loop: a third of the devices (phones first) each ask one request after the other for the whole window, model auto, prompts drawn from bench/routing.js by label (a few are long documents, which a model of an 8k context refuses: ERR_CONTEXT); an answer turned away busy is asked again 2 s later. Mixed requests 40% level 1, 30% level 2, 20% level 3, 10% level 4 (a 70B-class model); heavy requests a quarter of each. Total is the tokens that arrived in the window over the window.

| Devices | Requests | Asking | Answers | Not answered (busy / too long) | Total tokens/s | Per request tokens/s (median) | First token ms (median) | Splits | Models |
|---|---|---|---|---|---|---|---|---|---|
| 10 | mixed | 4 | 72 | 0 / 0 | 27.6 | 194.5 | 46 | 9 | Qwen3.5 0.8B 38, Gemma 4 E4B 20, DeepSeek R1 Distill Llama 70B 10, Qwen3.8 27B 4 |
| 25 | mixed | 9 | 279 | 31 / 0 | 108.2 | 228.1 | 54 | 0 | Qwen3.5 0.8B 142, Gemma 4 E4B 89, Qwen3.8 27B 32, DeepSeek R1 Distill Llama 70B 16 |
| 50 | mixed | 17 | 843 | 258 / 1 | 333.3 | 344.9 | 55 | 0 | Qwen3.5 0.8B 455, Gemma 4 E4B 328, Qwen3.8 27B 39, DeepSeek R1 Distill Llama 70B 20, Llama 3.3 70B 1 |
| 100 | mixed | 34 | 1466 | 681 / 2 | 578.5 | 346.0 | 69 | 0 | Qwen3.5 0.8B 778, Gemma 4 E4B 588, Qwen3.8 27B 51, DeepSeek R1 Distill Llama 70B 46, Llama 3.3 70B 3 |
| 100 | heavy | 34 | 1100 | 617 / 5 | 432.6 | 65.6 | 67 | 0 | Qwen3.5 0.8B 492, Gemma 4 E4B 445, Qwen3.8 27B 77, DeepSeek R1 Distill Llama 70B 80, Llama 3.3 70B 6 |

- 10, mixed: 10 devices in 1 processes, linked in 3 s; event loop p99 3.2 ms, frames 0.03 ms late on average; machine load 2.0 before, 1.6 after.
- 25, mixed: 25 devices in 3 processes, linked in 3 s; event loop p99 3.1 ms, frames 0.01 ms late on average; machine load 1.6 before, 1.7 after. Errors: ERR_BUSY.
- 50, mixed: 50 devices in 5 processes, linked in 3 s; event loop p99 3.2 ms, frames 0.02 ms late on average; machine load 1.7 before, 1.7 after. Errors: ERR_BUSY, ERR_CONTEXT.
- 100, mixed: 100 devices in 8 processes, linked in 60 s (each sees 31 to 64 others, median 64: a device keeps 64 peers at most); event loop p99 3.2 ms, frames 0.01 ms late on average; machine load 1.7 before, 2.3 after. Errors: ERR_BUSY, ERR_CONTEXT.
- 100, heavy: 100 devices in 8 processes, linked in 60 s (each sees 32 to 64 others, median 64: a device keeps 64 peers at most); event loop p99 3.2 ms, frames 0.02 ms late on average; machine load 2.3 before, 3.8 after. Errors: ERR_BUSY, ERR_CONTEXT.
