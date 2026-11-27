# Distance

2026-11-27, peer-llm 1.0.0, 19.4 min.

The same devices (and once more with a Mac Studio that holds the models), asked from the iPhone 13 mini: on one Wi-Fi (home), in homes of four across a city, across a continent (far) and across the world. auto is what the scheduler picks; delegate and pipeline force one or the other.

| Mesh | Model | Asked | Plan, devices | Estimate tokens/s | Ran tokens/s | First token (ms) | Devices |
|---|---|---|---|---|---|---|---|
| home | deepseek-70b-q2 | auto | pipeline, 2 | 9.50 | 6.29 | 1930 | rtx4060-3 23 + rtx4060-1 24 + rtx4070-3 33 |
| home | deepseek-70b-q2 | delegate | no: no-executor | n/a | n/a |  | n/a |
| home | deepseek-70b-q2 | pipeline | pipeline, 2 | 10.07 | 10.78 | 1091 | rtx4070-2 43 + rtx4070-3 37 |
| home | llama-70b-q4 | auto | pipeline, 5 | 4.19 | 3.32 | 3824 | rtx4060-3 12 + rtx4070-2 20 + rtx4060-1 12 + rtx4070-1 19 + rtx4070-3 17 |
| home | llama-70b-q4 | delegate | no: no-executor | n/a | n/a |  | n/a |
| home | llama-70b-q4 | pipeline | pipeline, 5 | 4.19 | 3.33 | 3825 | rtx4060-3 12 + rtx4070-2 20 + rtx4060-1 12 + rtx4070-1 19 + rtx4070-3 17 |
| city | deepseek-70b-q2 | auto | pipeline, 3 | 5.28 | 5.91 | 1943 | rtx4060-1 23 + rtx4060-3 24 + rtx4070-1 33 |
| city | deepseek-70b-q2 | delegate | no: no-executor | n/a | n/a |  | n/a |
| city | deepseek-70b-q2 | pipeline | pipeline, 3 | 6.05 | 9.54 | 13722 | rtx4070-3 43 + rtx4070-2 37 |
| city | llama-70b-q4 | auto | pipeline, 5 | 2.81 | 2.86 | 3869 | rtx4060-1 12 + rtx4060-3 13 + rtx4070-3 19 + rtx4070-2 19 + rtx4070-1 17 |
| city | llama-70b-q4 | delegate | no: no-executor | n/a | n/a |  | n/a |
| city | llama-70b-q4 | pipeline | pipeline, 5 | 2.81 | 2.86 | 3871 | rtx4060-1 12 + rtx4060-3 13 + rtx4070-3 19 + rtx4070-2 19 + rtx4070-1 17 |
| world | deepseek-70b-q2 | auto | pipeline, 3 | 2.39 | 1.56 | 5869 | cpulaptop-1 25 + rtx4070-3 31 + cpulaptop-2 24 |
| world | deepseek-70b-q2 | delegate | no: no-executor | n/a | n/a |  | n/a |
| world | deepseek-70b-q2 | pipeline | pipeline, 3 | 2.64 | 1.56 | 5864 | cpulaptop-1 25 + rtx4070-3 31 + cpulaptop-2 24 |
| world | llama-70b-q4 | auto | no: not-enough-memory: stage-latency | n/a | n/a |  | n/a |
| world | llama-70b-q4 | delegate | no: no-executor | n/a | n/a |  | n/a |
| world | llama-70b-q4 | pipeline | no: not-enough-memory: stage-latency | n/a | n/a |  | n/a |
| home + Studio | deepseek-70b-q2 | auto | delegate, 1 | 28.69 | 18.25 | 335 | studio-1 |
| home + Studio | deepseek-70b-q2 | delegate | delegate, 1 | 18.34 | 18.22 | 333 | studio-1 |
| home + Studio | deepseek-70b-q2 | pipeline | pipeline, 2 | 17.06 | 18.29 | 334 | studio-1 |
| home + Studio | llama-70b-q4 | auto | delegate, 1 | 13.02 | 8.41 | 723 | studio-1 |
| home + Studio | llama-70b-q4 | delegate | delegate, 1 | 13.02 | 8.41 | 722 | studio-1 |
| home + Studio | llama-70b-q4 | pipeline | pipeline, 2 | 9.34 | 8.42 | 723 | studio-1 |
| city + Studio | deepseek-70b-q2 | auto | delegate, 1 | 28.66 | 18.27 | 350 | studio-1 |
| city + Studio | deepseek-70b-q2 | delegate | delegate, 1 | 18.23 | 18.25 | 350 | studio-1 |
| city + Studio | deepseek-70b-q2 | pipeline | pipeline, 2 | 15.47 | 18.27 | 349 | studio-1 |
| city + Studio | llama-70b-q4 | auto | delegate, 1 | 13.01 | 8.42 | 738 | studio-1 |
| city + Studio | llama-70b-q4 | delegate | delegate, 1 | 13.01 | 8.41 | 738 | studio-1 |
| city + Studio | llama-70b-q4 | pipeline | pipeline, 2 | 9.08 | 8.42 | 738 | studio-1 |
| world + Studio | deepseek-70b-q2 | auto | delegate, 1 | 28.27 | 18.26 | 478 | studio-1 |
| world + Studio | deepseek-70b-q2 | delegate | delegate, 1 | 17.99 | 18.22 | 477 | studio-1 |
| world + Studio | deepseek-70b-q2 | pipeline | pipeline, 2 | 15.47 | 18.32 | 476 | studio-1 |
| world + Studio | llama-70b-q4 | auto | delegate, 1 | 12.93 | 8.41 | 865 | studio-1 |
| world + Studio | llama-70b-q4 | delegate | delegate, 1 | 8.38 | 8.42 | 865 | studio-1 |
| world + Studio | llama-70b-q4 | pipeline | pipeline, 2 | 9.08 | 8.42 | 865 | studio-1 |

Round trips: same Wi-Fi 7.5 to 10 ms (measured), same city 15 to 25 ms (modeled), far apart (one continent) 60 to 100 ms (modeled), another continent 120 to 180 ms (modeled).
