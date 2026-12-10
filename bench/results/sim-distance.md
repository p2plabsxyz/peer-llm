# Distance

2026-11-28, peer-llm 1.0.0, 33.7 min.

The same devices (and once more with a Mac Studio that holds the models), asked from the iPhone 13 mini: on one Wi-Fi (home), in homes of four across a city, across a continent (far) and across the world. auto is what the scheduler picks; delegate and pipeline force one or the other.

| Mesh | Model | Asked | Plan, devices | Estimate tokens/s | Ran tokens/s | First token (ms) | Devices |
|---|---|---|---|---|---|---|---|
| home | deepseek-70b-q2 | auto | pipeline, 2 | 10.72 | 10.56 | 1083 | rtx4070-1 43 + rtx4070-2 37 |
| home | deepseek-70b-q2 | delegate | no: no-executor | n/a | n/a |  | n/a |
| home | deepseek-70b-q2 | pipeline | pipeline, 2 | 10.72 | 6.31 | 1928 | rtx4060-3 23 + rtx4060-2 24 + rtx4070-2 33 |
| home | llama-70b-q4 | auto | pipeline, 5 | 4.09 | 3.26 | 3842 | rtx4060-1 12 + rtx4060-3 13 + rtx4070-3 19 + rtx4070-2 19 + rtx4070-1 17 |
| home | llama-70b-q4 | delegate | no: no-executor | n/a | n/a |  | n/a |
| home | llama-70b-q4 | pipeline | pipeline, 5 | 4.19 | 3.29 | 92999 | rtx4060-2 12 + rtx4070-3 20 + rtx4060-3 12 + rtx4070-2 19 + rtx4070-1 17 |
| city | deepseek-70b-q2 | auto | pipeline, 2 | 7.56 | 9.77 | 1094 | rtx4070-3 43 + rtx4070-1 37 |
| city | deepseek-70b-q2 | delegate | no: no-executor | n/a | n/a |  | n/a |
| city | deepseek-70b-q2 | pipeline | pipeline, 2 | 8.11 | 9.74 | 1095 | rtx4070-2 43 + rtx4070-1 37 |
| city | llama-70b-q4 | auto | pipeline, 5 | 3.13 | 3.01 | 3846 | rtx4060-1 12 + rtx4070-2 20 + rtx4070-3 19 + rtx4060-3 12 + rtx4070-1 17 |
| city | llama-70b-q4 | delegate | no: no-executor | n/a | n/a |  | n/a |
| city | llama-70b-q4 | pipeline | pipeline, 5 | 3.16 | 2.99 | 3846 | rtx4060-1 12 + rtx4070-2 20 + rtx4070-3 19 + rtx4060-3 12 + rtx4070-1 17 |
| world | deepseek-70b-q2 | auto | pipeline, 3 | 2.34 | n/a |  | n/a |
| world | deepseek-70b-q2 | delegate | no: no-executor | n/a | n/a |  | n/a |
| world | deepseek-70b-q2 | pipeline | pipeline, 3 | 2.66 | 1.19 | 24275 | cpulaptop-2 27 + cpulaptop-1 27 + rtx4070-3 26 |
| world | llama-70b-q4 | auto | no: not-enough-memory: stage-latency | n/a | n/a |  | n/a |
| world | llama-70b-q4 | delegate | no: no-executor | n/a | n/a |  | n/a |
| world | llama-70b-q4 | pipeline | no: not-enough-memory: stage-latency | n/a | n/a |  | n/a |
| home + Studio | deepseek-70b-q2 | auto | delegate, 1 | 28.69 | 15.93 | 335 | studio-1 |
| home + Studio | deepseek-70b-q2 | delegate | delegate, 1 | 18.29 | 18.25 | 333 | studio-1 |
| home + Studio | deepseek-70b-q2 | pipeline | pipeline, 2 | 16.51 | 18.16 | 333 | studio-1 |
| home + Studio | llama-70b-q4 | auto | delegate, 1 | 13.02 | 8.41 | 723 | studio-1 |
| home + Studio | llama-70b-q4 | delegate | delegate, 1 | 13.02 | 8.41 | 723 | studio-1 |
| home + Studio | llama-70b-q4 | pipeline | pipeline, 2 | 9.83 | 8.38 | 724 | studio-1 |
| city + Studio | deepseek-70b-q2 | auto | delegate, 1 | 28.69 | 18.29 | 344 | studio-1 |
| city + Studio | deepseek-70b-q2 | delegate | delegate, 1 | 18.08 | 17.99 | 342 | studio-1 |
| city + Studio | deepseek-70b-q2 | pipeline | pipeline, 2 | 15.47 | 18.37 | 352 | studio-1 |
| city + Studio | llama-70b-q4 | auto | delegate, 1 | 13.01 | 8.38 | 746 | studio-1 |
| city + Studio | llama-70b-q4 | delegate | delegate, 1 | 13.01 | 8.42 | 731 | studio-1 |
| city + Studio | llama-70b-q4 | pipeline | pipeline, 2 | 9.09 | 8.40 | 730 | studio-1 |
| world + Studio | deepseek-70b-q2 | auto | delegate, 1 | 28.28 | 18.16 | 474 | studio-1 |
| world + Studio | deepseek-70b-q2 | delegate | delegate, 1 | 17.81 | 18.20 | 473 | studio-1 |
| world + Studio | deepseek-70b-q2 | pipeline | pipeline, 2 | 16.23 | 18.25 | 473 | studio-1 |
| world + Studio | llama-70b-q4 | auto | delegate, 1 | 12.93 | 8.42 | 863 | studio-1 |
| world + Studio | llama-70b-q4 | delegate | delegate, 1 | 8.38 | 8.41 | 862 | studio-1 |
| world + Studio | llama-70b-q4 | pipeline | pipeline, 2 | 9.34 | 8.40 | 861 | studio-1 |

Round trips: same Wi-Fi 7.5 to 10 ms (measured), same city 15 to 25 ms (modeled), far apart (one continent) 60 to 100 ms (modeled), another continent 120 to 180 ms (modeled).
