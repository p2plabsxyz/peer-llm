# Rented GPUs, 19 December 2026

The logs behind [Measured on rented GPUs](../../../docs/benchmarks.md#measured-on-rented-gpus)
and section 4.1 of the [paper](https://p2plabs.xyz/papers/peer-llm/paper.pdf).
DeepSeek V4 Flash 0731 (284B, UD-Q4_K_XL, 155 GB) split over two RTX PRO 6000
(96 GB each), rented on vast.ai on two hosts in Texas 3 ms apart, and asked
from a MacBook that ran no model, 58 to 85 ms from each.

| File | What it is |
| --- | --- |
| `answers.jsonl` | Every answer the MacBook recorded that day, one JSON line each. None is left out |
| `ask.mjs` | The script that asked the mesh from the MacBook and wrote each line |
| `long-prompt.txt` | The long prompt's text |
| `kill-A-head.txt`, `kill-B-head.txt`, `kill-D-head.txt`, `kill-E-head.txt` | The head's log after kills A, B, D and E |
| `oom-debug.txt` | llama.cpp's error when the head's first start after a kill ran out of memory |
| `spend.txt` | What was rented and destroyed, and when, over all three runs, with the credit at the start of each |

Taken out: the two machines' keys in `answers.jsonl`, each replaced by the
machine's name, vast.ai's numbers for instances, offers, hosts and SSH keys
in `spend.txt`, and the model folder's hash in `oom-debug.txt`. The mesh's
secret and the machines' addresses were never in these files. Nothing else
is changed.

## Reading answers.jsonl

Each line has:

- `label`: the set it belongs to, and `kind`: `short`, a prompt of 25
  tokens, or `long`, 1,048.
- `firstTokenS`, and `decodeTps`: tokens a second at the MacBook, from the
  first token to the last. `llamaTps` is llama.cpp's own count.
- `route.served.mode`: `pipeline` when the model was split over both
  machines, `delegate` when one machine ran it.
- `guesses.kind`: `mtp` for the model's DSpark guesser, `ngram` for n-gram
  lookup.
- `kill` and `moves`: when a machine was stopped part way, and where the
  answer went on.

Which sets make each figure:

- **The headline**: `guess-3`, `final-sdk`, `ab-3`, `two-3-a`, `two-3-b`,
  `final-headline` and `final-long-recheck`, served `pipeline`. All guess 3
  tokens a pass and ask one question at a time: each `two-3-b` answer
  started after its `two-3-a` partner had finished. The first token leaves
  out a first question after a load, which waits for the model (over 20 s).
- **Guessing off**: `final-guess-off`. **The head alone**: `alone`.
- **Two at once**: `two-sync-a` and `two-sync-b`, started together. Together
  is 3,072 tokens in 54.7 s, from the two questions to the last token.
- **5 guesses against 3**: `ab-5` and `ab-3`, back to back.
- **Temperature 0.7**: `sampled-3`.
- **The kills**: the labels that start with `kill-`. In kill G two answers
  were streaming: `kill-G-two-a` stopped the stage, and `kill-G-two-b`
  asked beside it.

Rows of kind `both` sent no prompt, a mistake in the call, and count in no
figure. `warm` rows are 32-token questions that loaded the model. The
`delegate` rows between 03:11 and 03:21 UTC ran on the head alone, which
had not found the stage yet.

The headline, from this folder:

```sh
node -e "
const rows = require('fs').readFileSync('answers.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const sets = ['guess-3', 'final-sdk', 'ab-3', 'two-3-a', 'two-3-b', 'final-headline', 'final-long-recheck']
const median = (a) => { a = [...a].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2 }
for (const kind of ['short', 'long']) {
  const rs = rows.filter((r) => sets.includes(r.label) && r.kind === kind && r.route?.served?.mode === 'pipeline')
  const first = rs.map((r) => r.firstTokenS).filter((s) => s < 20)
  console.log(kind, rs.length, 'answers:', median(rs.map((r) => r.decodeTps)).toFixed(1), 'tokens/s, first token', median(first).toFixed(2), 's')
}"
```

```
short 38 answers: 39.8 tokens/s, first token 0.69 s
long 27 answers: 42.9 tokens/s, first token 5.21 s
```

## The kills

The stage got SIGKILL part way through an answer of 512 tokens, with no
goodbye. Every answer moved to Texas-1, the head, with `ERR_PEER_GONE`, and
finished all 512 tokens:

| Kill | Moved after | Went on after the kill |
| --- | --- | --- |
| A | 110 tokens | 176.4 s |
| B | 110 tokens | 77.3 s |
| C | 110 tokens | 79.2 s |
| D | 104 tokens | 49.9 s |
| E | 110 tokens | 57.2 s |
| F | 107 tokens | 47.8 s |
| G, two answers | 128 and 142 tokens | 58.5 s, both |

In kills A to C the head's first start ran out of memory (`oom-debug.txt`),
and it started again with llama.cpp fitting the model. Kill D on came after
a placement kept more room for llama.cpp's compute buffers. After the move
the head ran the model alone, at about 7 tokens a second.

## The cost

The credit used, from vast.ai's balance: $16.86 for runs 1 and 2, run 2
$9.41 of it, as `spend.txt` has it, and $12.16 for run 3, read after the
run. $29.02 in all. Runs 1 and 2, on 18 December, were in Europe. SDK builds named by a hash in
`spend.txt` were steps on the way to this branch.
