# Words

The words the SDK reads requests with, one file per language: `en.json`,
`es.json` and so on. `npm run words` makes the modules next to them
(`places.js`, `web.js`, `make.js`, `memory.js`, `complexity.js`) from these files. Those
are what the SDK imports; never change them by hand. `npm test` fails when
they are out of date.

## A word

- Plain words and phrases in small letters, one each: "cafe" and "cafes"
  are two.
- At most 64 characters, no `|`, no control or hidden characters.
- A `*` at the end means the word may go on, in the lists that take it
  (`complexity` and `make.music`): `объясн*` is объясни and объясните.
- When one word starts another ("voice", "voice-over"), the one listed first
  is tried first.

Every word is escaped before it goes into a pattern, so no word can change
what a pattern means. The `complexity` words go into no pattern at all: they
are a tree of letters that `lib/complexity.js` follows along a request.

## Adding a language

For the request levels (`complexity`), add a file named by the language's
code, such as `ta.json`, with the lists you have words for. For asks to make a picture or audio (`make`), the
file needs `draw`, `make`, `image`, `audio` and `sing`, and `lib/intent.js`
needs a line for the language: how an ask starts there, and whether the verb
comes last. `scripts/words.js` says which lists are read in which languages.
Every language has `web.smallTalk`, so a hello or a thanks in it is never
web searched; `npm test` asks each file for it.

## The lists

`places` (English, lib/web/maps.js): `placeKinds` (cafes, museums),
`placeAdjectives` and `genericAdjectives` (words before a kind of place),
`genericPlaces` (a kind of place on its own, "the airport"), `landmarks` and
`sightWords` (what a sight is called after), `oneWordSights`, `months`,
`days`, `tripKinds` ("road trip"), and the words that make a question about
something else: `notAPlace`, `notWhere`, `notLocated`, `notAReply`,
`notSomewhereStart`, `notSomewhere`, `notAName`.

`web` (lib/web/need.js and prompts.js): `smallTalk` in every language, what
a person says that asks the web for nothing (goodbyes, "how are you",
"what can you do", "ok", "got it", "sorry"; the hellos and thanks of
`complexity.greetings` are read with it, so they are listed once). A
message made only of these is never searched. Leave out a plain yes and a
please, which may answer an offer to search. The rest are English:
`greetings`, `personal`, `writingVerbs`, `writingForms`, `languages`,
`mathVerbs`, `mathWords`, `mathNouns`, `numbers` (a number in words, "two
plus two"), `codeWords`, `makeVerbs` and `madeThings` (make a website,
build an app), `live` (news, prices, scores), `currencies`, `now` (today,
latest), `outing` (trips, dinner), `state` (how something stands now:
still, solved), `travel` and `booked` (what is booked or bought: flights,
hotels, tables).

`make` (lib/intent.js): `draw`, `make`, `sing`, `image` and `audio` in each
language it reads; in English also `textWork` (code and text art, never a
picture), `notModifier`, `notAfter`, `drawNot`, `sketchNot`, `speech` and
`composeAudio`; `notAsk` in Chinese, Japanese and Korean; `gapNot` (words
between the verb and the thing that make it something else) and `music`.

`memory` (lib/intent.js `memoryAsk`), in English and the languages of
`make`: `recall` (asks about what was said before, "do you remember", "what
did I say") and `device` (a device's memory as in RAM, "how much memory",
"run the model"). English has patterns of its own there too.

`complexity` (lib/complexity.js), in every language but English, which has
its own patterns there:

| list | words for |
| --- | --- |
| `open` | explain, why, how it works, tips, write: an answer of a paragraph |
| `whatif` | what happens if or when |
| `analysis` | compare, analyse, pros and cons |
| `detail` | step by step, in detail, evaluate, breaks a rule |
| `code` | function, code, program, algorithm, database |
| `fail` | an error, a crash, an outage |
| `proof` | prove |
| `design` | design, architecture |
| `scale` | distributed, per second, millions, replication |
| `rewrite` | translate, summarize, rewrite, correct, fix |
| `say` | how do you say |
| `must` | must, at least, without, tests |
| `basic` | primes, irrational, even and odd, divisible, induction |
| `hard` | what a first course does not prove: limits, groups, graphs |
| `math` | equation, derivative, matrix |
| `quantity` | how many, how much |
| `not` | words that only contain one of the others: 证明书 is a certificate, not a proof |
| `greetings` | hello, thanks (English too; small talk for web search as well) |

A phrase matches across any spaces there. Words in scripts written without
spaces (Chinese, Japanese, Korean, Thai) match inside longer words, and in
Arabic script after a prefix such as و or ال.
