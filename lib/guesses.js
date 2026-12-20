// Guessing ahead (speculative decoding). A cheap guesser proposes the next
// few tokens and the model checks them all in one pass: when the guesses are
// right, several tokens come out for the cost of one pass. A split model
// pays the round trips to every stage on every pass, so one pass for several
// tokens goes at the main cost of a split.
//
// llama.cpp keeps a guess only where it is the token the model picks itself
// (at temperature 0, its most likely token), so guesses change how soon an
// answer comes, not what it says: at temperature 0, word for word.
//
// The guesses come from, in this order:
// - mtp: the model's own multi-token prediction blocks, when its file has
//   them and the pinned llama.cpp runs them for its architecture, or the
//   DSpark guesser its makers trained with it (DeepSeek V4 Flash 0731),
//   which comes as a file of its own beside the model and proposes
//   DSPARK_TOKENS tokens a pass;
// - draft: a smaller model on this device with the same vocabulary;
// - ngram: text the answer repeats from the conversation, which needs no
//   model. It also goes first beside the other two: when the answer repeats
//   a long stretch of earlier text, it guesses dozens of tokens at once, and
//   otherwise none. Not on a split of a model with recurrent blocks, though
//   (see chooseGuess).
//
// Only the device that runs the model, alone or as a pipeline head, guesses,
// with what is in its own store. Nothing a request carries changes it.

import { memoryNeed } from './layers.js'

const MiB = 1024 * 1024

export const GUESS_KINDS = Object.freeze(['mtp', 'draft', 'ngram'])

// The architectures whose multi-token prediction blocks llama.cpp b12063
// runs with --spec-type draft-mtp, by their GGUF names. llama.cpp checks the
// blocks again as the model loads; a model it refuses runs without them.
export const MTP_ARCHS = Object.freeze(new Set([
  'qwen35', 'qwen35moe', 'qwen3next', 'qwen4exp',
  'glm4moe', 'glm-dsa', 'glm5-next',
  'deepseek2', 'deepseek32', 'deepseek4',
  'step35', 'mimo2', 'hy_v3', 'mellum', 'cohere2moe', 'bailingmoe3', 'nemotron_h_moe'
]))

// Tokens a model guesser proposes per pass. llama.cpp's own default; the
// later guesses of a small draft or one prediction block are right too
// seldom to pay for more.
export const GUESS_TOKENS = 3
// Tokens a DSpark guesser proposes per pass. It drafts its whole trained
// block (5 for DeepSeek V4 Flash 0731) at the cost of one, but checking a
// guess is not free: on a mixture of experts every guessed token reads
// experts of its own. Split over two RTX PRO 6000s, 3 a pass gave 39 to 42
// tokens/s on short prompts and 43 to 45 on long ones, where 5 gave 35 to
// 37 and 42 to 45, and 2 gave 37 to 38 and 39 to 41. llama.cpp clamps it to
// the block the guesser was trained for.
export const DSPARK_TOKENS = 3
// n-gram lookup keeps a little of the conversation's text, no model.
export const NGRAM_BYTES = 16 * MiB
// What a draft model costs, for the device to weigh it: it reads its own
// weights for every token it guesses, as a second llama.cpp context, at
// about twice what its bytes alone would take (Qwen3.5 0.8B beside Qwen3.5
// 4B on Apple silicon); a pass that checks guesses costs about this many
// passes of one token; and this share of its guesses is kept before this
// device has seen any for a model. One measured from at least MEASURED
// guesses here replaces it.
const DRAFT_SLOWDOWN = 2
const VERIFY = 1.25
const PRIOR = 0.4
const MEASURED = 64
// A draft model is used when it should make an answer at least this much
// faster: estimates miss, and a wrong guess costs a pass.
export const MIN_GAIN = 1.1

function share (v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null
}

/**
 * The setting as an app or a person gives it: true (the default) lets this
 * device decide when guesses pay, false turns them off, and a list of kinds
 * uses those alone, in that order, whenever they fit in memory.
 * Returns { on, auto, kinds }.
 */
export function guessSetting (value) {
  if (value === false || value === null) return { on: false, auto: false, kinds: [] }
  if (Array.isArray(value)) {
    const kinds = [...new Set(value.filter((k) => GUESS_KINDS.includes(k)))]
    return { on: kinds.length > 0, auto: false, kinds }
  }
  return { on: true, auto: true, kinds: [...GUESS_KINDS] }
}

/**
 * Whether a draft model's vocabulary is the one its target reads (both as
 * gguf.modelPlan gives them, with the hash the model store adds): the same
 * kind of tokenizer, size, every token's text and type, and the tokens that
 * end a text. The start token and whether one is added must match where both
 * files say; a file that does not say leaves llama.cpp its default, which it
 * checks again when it loads the draft.
 */
export function sameVocab (a, b) {
  if (!a || !b || typeof a.hash !== 'string' || a.hash.length < 32 || a.hash !== b.hash) return false
  if (typeof a.model !== 'string' || a.model !== b.model || a.pre !== b.pre) return false
  if (!(Number.isSafeInteger(a.size) && a.size > 0) || a.size !== b.size) return false
  for (const key of ['eos', 'eot', 'eom']) if ((a[key] ?? null) !== (b[key] ?? null)) return false
  for (const key of ['bos', 'addBos', 'addEos']) {
    const x = a[key] ?? null
    const y = b[key] ?? null
    if (x !== null && y !== null && x !== y) return false
  }
  return true
}

/**
 * Memory a draft model takes beside the model it guesses for: its weights,
 * its KV cache at the same context and its logits for a batch, as the layer
 * manager counts a model, without a second reserve.
 */
export function draftNeed (plan, { contextLength } = {}) {
  if (!plan) return 0
  return memoryNeed(plan, { contextLength, reserve: 0 }).total
}

/**
 * Memory the multi-token prediction blocks take when they guess: their
 * weights, which load only then, their KV cache, and the logits of the
 * context they guess in.
 */
export function mtpNeed (plan, { contextLength = 8192, ubatch = 512 } = {}) {
  if (!plan || !(plan.nextnBytes > 0)) return 0
  const kv = (Number.isFinite(plan.nextnKvBytesPerToken) && plan.nextnKvBytesPerToken > 0 ? plan.nextnKvBytesPerToken : 0) * contextLength
  const logits = (Number.isFinite(plan.vocabSize) && plan.vocabSize > 0 ? plan.vocabSize : 0) * ubatch * 4
  return Math.ceil(plan.nextnBytes + kv + logits)
}

/**
 * How many times faster guesses should make each token, from the cost of a
 * pass in ms: tokenMs, the model's work for one token; commMs, the network's
 * (a split's round trips), the same for a pass of one token or of several;
 * guessMs, the guesser's for one guess; tokens, guesses per pass; kept, the
 * share of guesses kept; verify, what a pass that checks guesses costs, in
 * passes of one token.
 */
export function guessGain ({ tokenMs, commMs = 0, guessMs = 0, tokens = GUESS_TOKENS, kept, verify = VERIFY }) {
  if (!(tokenMs > 0) || !(tokens >= 1)) return 0
  const k = share(kept) ?? 0
  const perPass = 1 + tokens * k
  const pass = tokens * Math.max(0, guessMs || 0) + verify * tokenMs + Math.max(0, commMs || 0)
  return ((tokenMs + Math.max(0, commMs || 0)) * perPass) / pass
}

/**
 * The guesses a device makes for one run, or null. candidates: what the
 * engine can guess with for the model, in the setting's order, as
 * [{ kind, bytes, tokenBytes, drafted?, accepted?, id?, name? }]; room:
 * bytes of memory the plan leaves the device; tokenMs and commMs as for
 * guessGain; msPerByte: the device's ms to read one byte, for a draft
 * model's cost; recurrent: the model has recurrent blocks; pipeline: the
 * device heads a split; auto: the device decides (true, the default
 * setting), or uses the first that fits (a list the person set).
 *
 * When the device decides, the model's own prediction blocks are used
 * whenever they fit: on the pinned llama.cpp they made Qwen3.5 4B about 1.2
 * times as fast on one device, and 1.25 to 1.6 times as fast split over two
 * at 0 to 20 ms round trips (bench/results/speculative.json). A guess the
 * model keeps only part of steps a model with recurrent blocks back
 * through a saved copy of its state ("speculative decoding will use
 * checkpoints" in llama.cpp's log), which on a split waits on the stages:
 * llama.cpp's prediction blocks need no copy. So for such a model a draft
 * model is never used (Qwen3.5 4B with Qwen3.5 0.8B as its draft ran at
 * about half the speed on one device, and at an eighth to four fifths of
 * it split), and n-gram lookup, whose long guesses are often kept in part,
 * is not used on a split (it made a rewrite there slower than no guesses
 * at 10 ms). Otherwise a draft model is weighed (guessGain).
 *
 * Returns { kind, bytes, ngram, id?, name? }: kind 'mtp' or 'draft' with
 * ngram true when n-gram lookup goes first beside it, or kind 'ngram' alone.
 */
export function chooseGuess (candidates, { room = Infinity, tokenMs = 0, commMs = 0, msPerByte = 0, recurrent = false, pipeline = false, auto = true } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  let left = Number.isFinite(room) ? Math.max(0, room) : Infinity
  const lookup = !(auto && recurrent && pipeline)
  const ngram = (lookup && candidates.find((c) => c?.kind === 'ngram' && c.bytes <= left)) || null
  if (ngram) left -= ngram.bytes
  for (const c of candidates) {
    if (!c || (c.kind !== 'mtp' && c.kind !== 'draft')) continue
    if (!(Number.isFinite(c.bytes) && c.bytes >= 0) || c.bytes > left) continue
    if (auto && c.kind === 'draft') {
      if (recurrent) continue
      const measured = Number.isFinite(c.drafted) && c.drafted >= MEASURED ? c.accepted / c.drafted : null
      const gain = guessGain({
        tokenMs,
        commMs,
        guessMs: (c.tokenBytes > 0 ? c.tokenBytes : 0) * msPerByte * DRAFT_SLOWDOWN,
        kept: measured ?? PRIOR
      })
      if (!(gain >= MIN_GAIN)) continue
    }
    const out = { kind: c.kind, bytes: c.bytes + (ngram ? ngram.bytes : 0), ngram: !!ngram }
    if (c.kind === 'draft') Object.assign(out, { id: c.id, name: c.name })
    if (c.spec === 'dspark') out.spec = 'dspark'
    return out
  }
  return ngram ? { kind: 'ngram', bytes: ngram.bytes, ngram: true } : null
}
