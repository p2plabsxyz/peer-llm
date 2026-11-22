// How hard a request looks, worked out from its text alone: no model reads
// it, and the same request always gets the same answer. Model 'auto' uses it
// to run easy requests on small models and keep the large ones for the work
// that needs them (lib/routing.js).
//
// It scores what is cheap to see. Structure counts in any language: length,
// code, stack traces, equations, numbers, lists, a long conversation. Small
// word lists, in English and in the other languages PeerSky ships, add what
// structure misses: a greeting, a proof, a request to explain, analyse,
// compare or design. Only the start and the end of a long text are read
// line by line, where the instructions and the code usually are; its size
// counts in full.

import b4a from 'b4a'
import { GREETINGS, LEXICON, LEXICON_KINDS } from './words/complexity.js'

// Scores at which levels 2, 3 and 4 start. Level 1 is a greeting, a one-line
// fact or a short rewrite; 2 an everyday question, a short piece of writing
// or a small function; 3 real code, analysis, maths or a long document; 4
// proofs, design work and long technical requests.
const LEVEL_AT = [1.5, 3.5, 6]
// Bytes of text per token, roughly, across languages: byte-level tokenizers
// give English about four characters a token, and scripts that take two or
// three bytes a character about as many bytes.
const BYTES_PER_TOKEN = 4
// What a chat template adds around each message, and what an image costs.
const MESSAGE_TOKENS = 4
const IMAGE_TOKENS = 1024
// Room for the reply by level, when the request sets no smaller limit.
const REPLY_TOKENS = [256, 512, 1024, 2048]
// Read closely: the start and the end of a long text, the last few messages,
// and the words of the last user message.
const HEAD = 64 * 1024
const TAIL = 16 * 1024
const CONTEXT_HEAD = 16 * 1024
// And of those at most this many lines at the start, a quarter as many at
// the end: a text of one-letter lines would cost ten times what as many
// bytes of prose do. Every count here only needs to reach a few.
const HEAD_LINES = 2000
const CONTEXT_LINES = 400
const RECENT = 6
const WORDS_HEAD = 2000
const WORDS_TAIL = 600
// What is counted at all, so a request of any shape costs the same.
const MAX_MESSAGES = 1024
const MAX_PARTS = 256

// Words. Each list is small on purpose: a missed word costs a level at most,
// and structure still counts. The greetings, and the words in languages past
// English, are in lib/words/<language>.json ("complexity").
const END = '(?=$|[^\\p{L}\\p{N}_])'
// Greetings in scripts written with spaces end at a word's end; in the
// others ('谢谢你', 'สวัสดีครับ') they need not.
const GREETING = new RegExp('^(?:(?:' + GREETINGS.spaced + ')' + END + '|' + GREETINGS.unspaced + ')', 'u')
const WH = /^(?:what|who|whom|whose|when|where|which|how (?:many|much|old|long|far|big|tall)|define|what's|whats|who's|where's|when's)(?=$|[\s,?'])/
const YES_NO = /^(?:is|are|am|was|were|can|could|do|does|did|will|would|should|shall|has|have|had|may|might)\s+(?:i|you|it|this|that|these|those|there|the|a|an|my|your|our|their|his|her|we|they|he|she)\b/
const REWRITE = /\b(?:translate|translation|rewrite|re-write|rephrase|paraphrase|reword|proofread|shorten|simplify|polish|summari[sz]e|summary|tl;?dr|correct (?:the|my|this)|fix (?:the |my |this )?(?:typos?|grammar|spelling)|make (?:it|this) (?:more|less|shorter|longer|formal|casual|polite))\b/
// "How do you say it in Japanese?" is a translation, not a question.
const SAY = /\bhow (?:do (?:you|i|we)|to|would you|can i|does one) (?:say|spell|pronounce)\b/
const OPEN = /\b(?:explain|describe|write|compose|draft|outline|list|create|design|plan|generate|suggest|recommend|brainstorm|come up with|tell me about|teach me|walk me through|help me|give me(?! (?:a |an |the )?(?:synonym|antonym|word|number|date)s?\b)|what are (?:some|the)|what should (?:i|we)|what causes|what makes|how come|ways to|best way to|how (?:do|does|can|should|would|to)\b(?!(?: you| i| we| one)? (?:say|spell|pronounce)\b)|why|(?<!time )differences? between|tips|advice|ideas)\b/
const WHAT_IF = /\bwhat (?:happens|would happen|will happen|happened) (?:if|when)\b|\bwhat if\b/
// How a mechanism works: with "what happens if", a mechanism and its
// failure cases. "What happens if I miss a payment" asks about no mechanism.
const MECHANISM = /\b(?:explain how|describe how|how (?:does|do|is|are)\b.{1,60}?\bworks?\b)/
const CODE_VERB = /\b(?:write|implement|code|program|debug|fix|refactor|optimi[sz]e|review|port|convert|build|create|add|make)\b/
// A tool or artefact only code has. The weak ones ("a script for a video",
// "a class schedule") count with a programming language only.
const CODE_NOUN = /\b(?:functions?|regexp?|quer(?:y|ies)|api|endpoints?|unit tests?|compiler|interpreter|parser|tokenizer|lexer|repl|dockerfile|makefile|cli|repo|repository|commits?|pull requests?|stack traces?|exceptions?|segfaults?|bugs?|databases?|schemas?|algorithms?|one-liner|components?|modules?|(?<![\w-])[\w-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|java|kt|swift|rb|php|c|h|cc|cpp|hpp|cs|sh|sql|html|css|json|ya?ml|toml))\b/g
const WEAK_NOUN = /\b(?:class(?:es)?|programs?|code|scripts?|tests?|methods?|library|server)\b/
const LANG = new RegExp('\\b(?:python|javascript|typescript|node\\.?js|java|kotlin|golang|c\\+\\+|c#|csharp|php|sql|html|css|bash|zsh|powershell|haskell|solidity|verilog|matlab|git|npm|docker|kubectl|ffmpeg|grep|in (?:rust|go|swift|ruby|scala|julia|dart|lua|perl|elixir|c))' + END, 'u')
// What went wrong in code, and the ways a system fails.
const BUG = /\b(?:bugs?|buggy|errors?|exceptions?|crash(?:es|ed|ing)?|throws?|thrown|broken|doesn'?t work|does not work|not working|won'?t (?:start|compile|run|load|build)|segfaults?|exits?|exited|exit code|hangs|freezes|keeps (?:crashing|restarting|failing)|why (?:does|is|do|are|did) my|wrong (?:output|result|answer))\b/
const FAILURE = /\b(?:fail(?:s|ed|ing|ures?|over)?|outages?|goes down|go down|is down|went down|goes offline|offline|loses? (?:connectivity|power|its connection|the connection|the network)|crash(?:es|ed|ing)?|stale|timeouts?|times out|partitions?|split[- ]brain|data loss|expired|expires|revoked|invalid|corrupt\w*|unavailable|unreachable|overload\w*|runs out|out of memory|lost|dropped)\b/
const DESIGN = /\b(?:architect\w*|system design|design (?:a|an|the)|refactor\w*|scal(?:able|ability|ing|es? to)|at scale|distributed|leader election|data ?cent(?:er|re)s?|concurren\w*|thread[- ]safe|race conditions?|deadlocks?|memory leaks?|lock-free|atomics|mutex\w*|microservices?|performance|security|vulnerab\w*|migrat\w*|\w+ per second|(?:millions?|billions?) (?:of )?(?:daily |active |concurrent |simultaneous )?(?:users|requests|players|messages|events|transactions|documents|writes|reads|rows|records|connections|customers|drivers|riders|orders|devices|sessions|clients|subscribers|viewers|accounts|pages|queries)|(?:across|in) (?:multiple|several|two|three|\d+) (?:regions|data ?cent(?:er|re)s|zones)|high availability|fault[- ]toleran\w*|load balanc\w*|shard\w*|replicat\w*|consensus|partitioning|exactly-once|idempoten\w*|caching|cdn|(?:strong|eventual) consistency)\b/g
// Asked to design or architect something, or to plan a system's change.
const DESIGN_ASK = /\b(?:design|architect\w*|plan (?:the|a|an|our|my) (?:\w+ )?(?:migration|rollout|architecture|infrastructure|system|backend|cutover))\b/
const PROOF = /\b(?:prove|proving|proofs?(?! of (?:concept|work|stake|purchase|address|delivery|identity|age|payment|residence))|by induction)\b/
// "Show that" and "derive" are proofs only next to maths.
const PROOF_MATH = /\b(?:show that|demonstrate that|derive)\b/
// What a first course proves (primes, roots, parity, a sum by induction),
// and the subjects past one.
const BASIC = /\b(?:primes?|prime numbers?|irrational|rational|even|odd|divisible|divides|divisibility|induction|triangles?|angles|pythagor\w*|square roots?|sqrt|consecutive|factorials?|gcd|greatest common divisor|parity|pigeonhole)\b|√/
const ADVANCED = /\b(?:continuous|converge\w*|diverge\w*|compact|uniform(?:ly)?|groups?|subgroups?|rings?|vector spaces?|metric spaces?|inner product|topolog\w*|manifolds?|measur\w*|hilbert|banach|graphs?|planar|vertex|vertices|generali[sz]\w*|rigorous\w*|undecidab\w*|sequences?|series|limits?|of the form)\b/
const MATH_WORD = /\b(?:integral|integrate|derivative|differentiat\w*|eigen\w*|matrix|matrices|determinant|probabilit\w*|expected value|variance|standard deviation|regression|polynomials?|equations?|inequalit\w*|modular|combinatori\w*|permutations?|calculus|algebra\w*|geometr\w*|trigonometr\w*|logarithms?|primes?|factori[sz]\w*|quadratic|theorems?|lemmas?|corollar\w*)\b/
// A sum asks for one number; a word problem gives several and asks for one.
const QUANTITY = /\b(?:how (?:many|much|long|far|fast|old|often)|probability|average|in total|altogether)\b/
const NUMBER = /\p{Nd}+(?:[.,]\p{Nd}+)*/gu
// Analysis, then the asks for more effort that are not analysis on their
// own: in detail, step by step, checked against rules.
const ANALYSIS = /\b(?:analy[sz]e[sd]?|analy[sz]ing|analysis|analyses|compare[sd]?|comparing|comparison|assess|assessment|critique|critically|trade-?offs?|pros and cons|advantages and disadvantages|strengths and weaknesses|implications|justify|root causes?|in[- ]depth|versus)\b/g
const DECIDE = /\b(?:should|would) (?:i|we|our \w+|my \w+) (?:use|choose|pick|go with|buy|switch to|migrate to)\b[^.?!\n]{0,80}\bor\b|\b(?:which (?:one )?(?:is|would be) better|is it better to)\b/
const EFFORT = /\b(?:identify|investigate|evaluate|evaluation|in detail|detailed|step[- ]by[- ]step|show your work|strategy|strategies|roadmap|argue|thorough|thoroughly|comprehensive|audit|check(?:s|ed)? (?:\w+ ){0,4}against|compl(?:y|ies|iance|iant)|violat\w*|conflicts? with|unenforceable)\b/g
const CONSTRAINT = /\b(?:must|mustn't|should|shouldn't|at least|at most|no more than|no less than|exactly|without|only use|make sure|ensure|requirements?|constraints?|do not|don't|never|always|avoid|handle|handles|edge cases?|validat\w*|raises?|throws?|error handling|retries|type hints?|unit tests?|(?<![./-])tests?(?![./-]\w)|jest|pytest|benchmarks?|(?:under|within|in|max(?:imum)?|less than|more than) \d+ (?:words|lines|characters|sentences)|o\(\s*(?:1|n|log n|n log n|n\^?2)\s*\))(?=$|\W)/g
// A long piece of writing asked for: "a 1,500-word story", "ten pages".
const LONG_REPLY = /\b(\d{1,3}(?:,\d{3})+|\d+)[- ]?(words?|pages?)\b/

// Lines.
const CODE_START = /^(?:def |class |fn |func |#include|#define|import |from \S+ import |package |public |private |protected |static |const \w+\s*=|let \w+\s*=|var \w+\s*=|function\b|async function|export (?:default |const |function |class )|SELECT |INSERT INTO|UPDATE \w+ SET|CREATE TABLE|return\b.*;$)/
const BLOCK_START = /^(?:def|class|if|elif|else|for|while|try|except|finally|with)\b/
const TRACE = /^(?:\s+at\s+\S.*[:(]\d+|\s*File ".+", line \d+|Traceback \(most recent call last\)|\s*#\d+\s+0x[0-9a-f]+|thread '.+' panicked|panic: |goroutine \d+ \[|(?:[\w$]+\.)*\w*(?:Error|Exception)(?::|$))/
// A list item: "- a", "1. a", "(a) a".
const LIST_ITEM = /^(?:[-*•]|\d{1,2}[.)]|\(?[a-z]\)|\([ivx]{1,4}\))\s+(?=\S)/i
const INDENT = /^(?: {4}|\t)/
const CODE_MARK = /[(){}[\];=]/
const LATEX = /\\(?:frac|int|sum|prod|sqrt|lim|infty|partial|nabla|cdot|leq|geq|neq|mathbb|mathrm|begin\{(?:equation|align))/
const MATH_SYMBOL = /[∫∑∏√∞≤≥≠≈∂∇±×÷∀∃∈∉⊂⊆∪∩⇒⇔]|\^\s*[\d({]/g
const INLINE_CODE = /`[^`]+`/g
const FENCED = /(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g
const LONE_EQUALS = /(?:^|[^=!<>])=(?:[^=>]|$)/
const EQUALS = /(?:^|[^=!<>])=(?=[^=>]|$)/g
const OPERATOR = /[\w)\]]\s*[+\-*/^×÷]\s*[\w(]/
const QUESTION_END = /[?？؟]\s*$/
const DIGIT = /\d/
// Text the request brings: after a colon, on lines of its own, in quotes.
// An apostrophe inside a word ("what's", "Hamlet's") is no quote.
const BROUGHT = /[:"“”«»「」『』\n]|(?<![\p{L}\p{N}])['‘’]|['‘’](?![\p{L}\p{N}])/u

// The same signals in the other languages PeerSky ships: a list for each
// kind of word in lib/words/<language>.json, where lib/words/README.md says
// what each kind is. All of them are one tree of letters
// (lib/words/complexity.js), made once from the lists, that reads a request
// in one pass (nextWord below).
const KINDS = ['open', 'whatif', 'analysis', 'detail', 'code', 'fail', 'proof', 'design', 'scale', 'rewrite', 'say', 'must', 'basic', 'hard', 'math', 'quantity']
// A letter, a mark or a digit: none may come before a word, or after one
// that may not go on.
const LETTER = /[\p{L}\p{M}\p{N}]/u
const SPACE = /\s/
const SPACES = /\s+/y
// What each character of the first 65536 is, worked out once when first
// seen: IS_LETTER, IS_SPACE, and the groups of words it starts.
const KNOWN = 1
const IS_LETTER = 2
const IS_SPACE = 4
const STARTS = { spaced: 8, arabic: 16, unspaced: 32 }
const CHARS = new Uint8Array(0x10000)
for (const [group, bit] of Object.entries(STARTS)) {
  const chars = LEXICON.firsts[group]
  for (let i = 0; i < chars.length; i++) CHARS[chars.charCodeAt(i)] |= bit
}

// request: { kind: 'chat' | 'completion', body } as Mesh.chat and complete
// take it, cleaned or not. Never throws.
// Returns { level 1..4, score, reasons, needs: { vision, tools, json, tokens } }.
export function assessRequest (request) {
  const r = plain(request) ? request : {}
  const b = plain(r.body) ? r.body : {}
  const parts = r.kind === 'completion' || (r.kind !== 'chat' && typeof b.prompt === 'string') ? fromPrompt(b) : fromMessages(b)
  const s = { score: 0, reasons: [] }
  const add = (points, reason) => {
    s.score += points
    if (reason && !s.reasons.includes(reason)) s.reasons.push(reason)
  }

  const ask = parts.ask
  const askTokens = Math.ceil(b4a.byteLength(ask) / BYTES_PER_TOKEN)
  const lines = newLines()
  scanText(ask, lines, HEAD, HEAD_LINES)
  const context = newLines()
  for (const text of parts.recent) scanText(text, context, CONTEXT_HEAD, CONTEXT_LINES)
  const sample = windowOf(ask)
  const words = wordsOf(sample)
  const lex = lexiconOf(words)
  const size = sizeOf(askTokens, sample)
  const short = size < 20 && lines.lines <= 2
  const fenced = lines.fences >= 2 || (lines.fences === 1 && lines.code >= 1)
  const codeLines = fenced || lines.code >= 3 || lines.traces >= 2

  // Size of the request itself, then of what comes with it. Pasted code
  // counts below as code, not again as a detailed request.
  if (size >= 6000) add(4.5, 'long document')
  else if (size >= 1500) add(3.5, 'long document')
  else if (size >= 250) add(2, 'long prompt')
  else if (size >= 50 && !codeLines) add(1.5, 'detailed request')
  else if (size >= 30) add(1)
  else if (size >= 15) add(0.5)
  const around = parts.tokens - askTokens
  if (around >= 16000) add(2, 'long context')
  else if (around >= 4000) add(1, 'long context')
  if (parts.turns >= 20) add(1, 'long conversation')
  else if (parts.turns >= 10) add(0.5, 'long conversation')

  // What kind of work it is.
  const greeting = size < 12 && GREETING.test(words)
  const compares = distinct(words, ANALYSIS) + (DECIDE.test(words) ? 1 : 0) + lex.analysis
  const effort = distinct(words, EFFORT) + lex.detail
  const analysis = compares + effort
  // Each word once in a long text: a contract says "shall" on every line.
  const constraints = (size >= 250 ? distinct(words, CONSTRAINT) : count(words, CONSTRAINT)) + lex.must + (lines.items >= 3 ? 1 : 0)
  const nouns = new Set(words.match(CODE_NOUN) || [])
  const lang = LANG.test(words)
  const weak = WEAK_NOUN.test(words)
  const verb = CODE_VERB.test(words) || lex.open + lex.rewrite + lex.design > 0
  const tool = nouns.size > 0 || lex.code > 0
  // "How do I center a div in CSS?" is a small piece of code. Comparing
  // languages or tools is analysis: naming them is not code work.
  const codeTask = (verb && (tool || lang)) || (lang && OPEN.test(words)) || (lang && (tool || weak) && compares === 0)
  let code = true
  // Code to work on, not only named.
  let work = true
  if (codeLines) add(3, 'code')
  else if (codeTask) add(2.5, 'code')
  else if (lang || lines.inline >= 2) {
    add(1, 'code')
    work = false
  } else if (!(greeting && !CODE_VERB.test(words)) && (context.fences >= 2 || context.code >= 3 || context.traces >= 2)) {
    // The conversation is about code: "now make it faster" is code work,
    // and so is "ok, now make it faster", but "thanks!" is thanks. One that
    // asks for more ("and add tests") is a task of its own.
    add(constraints > 0 ? 2.5 : 1.5, 'code')
  } else {
    code = false
    work = false
  }
  // An error, shown or described in words: "it throws when the list is
  // empty".
  const bug = lines.traces === 0 && code && (BUG.test(words) || lex.fail > 0)
  if (lines.traces >= 1) add(1, 'stack trace')
  else if (bug) add(1, 'bug')

  const mathLines = lines.equations >= 1 || lines.latex >= 1 || lines.symbols >= 2
  const mathWords = MATH_WORD.test(words) || lex.math > 0
  const basic = BASIC.test(words) || lex.basic > 0
  const advanced = ADVANCED.test(words)
  const proofAsk = PROOF.test(words) || lex.proof > 0
  const proof = proofAsk || ((mathLines || mathWords) && PROOF_MATH.test(words))
  // A proof is past a textbook exercise unless it is a short one about
  // primes, roots, parity or a sum by induction, in words more than in
  // notation. One with no maths in it ("prove my identity") is no harder
  // than an exercise either.
  if (proofAsk) {
    const hard = advanced || lex.hard > 0
    const maths = mathLines || mathWords || basic || hard || lines.symbols > 0
    const textbook = basic && !hard && size < 40 && lines.symbols < 2 && lines.latex === 0
    add(textbook || !maths ? 3.5 : 6, 'proof')
  } else if (proof) add(3.5, 'proof')
  // Maths in several steps: two equations, or a word problem that gives
  // numbers and asks for one: three in a short one, two in a long one.
  const numbers = count(words, NUMBER)
  const problem = !code && (QUANTITY.test(words) || lex.quantity > 0 || QUESTION_END.test(ask)) && ((numbers >= 3 && size >= 20) || (numbers >= 2 && size >= 35))
  const steps = lines.equals >= 2 || problem
  if (steps) add(3.5, 'math')
  else if (mathLines && mathWords) add(2.5, 'math')
  else if (mathLines || mathWords) add(1.5, 'math')

  // In code work "compare" and "analyse" are mostly what the code does:
  // seen, but no harder.
  if (compares > 0) add(work ? 0 : 3.5, 'analysis')
  // "Step by step" is how a problem in several steps is answered anyway.
  else if (effort > 0 && !steps) add(Math.min(2.5, 1 + effort * 0.5), 'analysis')
  // A request to design a system is one when it says what kind of system
  // ("a scalable chat app", "the schema of a database"); "design a logo" is
  // not. Design words in code work count too, but bird migration is not a
  // database migration.
  const designs = distinct(words, DESIGN) + lex.scale
  const design = (DESIGN_ASK.test(words) || lex.design > 0) && (designs >= 2 || (designs >= 1 && nouns.size >= 1))
  if (design) add(Math.min(5.5, 3 + designs * 0.5), 'design')
  else if (work && (designs > 0 || nouns.size >= 4)) add(designs >= 3 ? 2.5 : 1.5, 'design')
  // How a system or a mechanism fails: "what happens when a node goes down".
  const whatIf = WHAT_IF.test(words) || lex.whatif > 0
  const fails = FAILURE.test(words) || lex.fail > 0
  if (!bug && lines.traces === 0 && ((design && (fails || whatIf)) || (whatIf && MECHANISM.test(words)))) add(1.5, 'failure modes')

  // A rewrite of text the request brings along. "Summarize the plot of
  // Hamlet" brings none: that is a question.
  const rewriteAsk = REWRITE.test(words) || lex.rewrite > 0
  const rewrite = rewriteAsk && BROUGHT.test(words)
  const say = SAY.test(words) || lex.say > 0
  if (rewrite && size >= 250 && size < 1500) add(2, 'long rewrite')
  // A long document to check against rules or to analyse, not one to
  // summarize, translate or ask about.
  if (size >= 1500 && !rewrite && analysis > 0) add(2, 'in depth')
  const openAsk = OPEN.test(words) || whatIf || lex.open + lex.design > 0
  const open = !code && !proof && !mathLines && !mathWords && analysis === 0 && !rewrite && !say && !design && (openAsk || rewriteAsk)
  if (open) add(1.5, 'open-ended')
  const reply = LONG_REPLY.exec(words)
  if (reply && Number(reply[1].replace(/,/g, '')) >= (reply[2].startsWith('page') ? 4 : 1000)) add(2, 'long reply')

  if (constraints >= 4) add(2, 'constraints')
  else if (constraints >= 2) add(1, 'constraints')

  // Signs of a simple request. Only when nothing above said otherwise: a
  // greeting that starts a request ("hi, write a regex for emails") is
  // that request.
  const plainAsk = !code && !proof && !mathLines && !open && !design && analysis === 0 && constraints < 2
  if (greeting && plainAsk) add(-1.5, 'greeting')
  else if (plainAsk && (rewrite || say) && size < 80) add(-0.5, 'short rewrite')
  else if (plainAsk && short && YES_NO.test(words)) add(-0.5, 'yes/no question')
  else if (plainAsk && short && (WH.test(words) || QUESTION_END.test(ask))) add(-0.5, 'short question')

  // What the request asks of the model, past its words.
  const needs = {
    vision: parts.images > 0,
    tools: Array.isArray(b.tools) && b.tools.length > 0 && b.tool_choice !== 'none',
    json: plain(b.response_format) && (b.response_format.type === 'json_object' || b.response_format.type === 'json_schema'),
    tokens: 0
  }
  if (needs.tools) add(2, 'tools')
  if (needs.vision) add(1, 'images')
  if (needs.json && b.response_format.type === 'json_schema') add(0.5, 'structured output')
  if (b.reasoning_effort === 'high') add(1, 'reasoning effort')
  else if (b.reasoning_effort === 'medium') add(0.5, 'reasoning effort')

  if (s.reasons.length === 0) s.reasons.push('short request')
  const score = Math.max(0, Math.round(s.score * 100) / 100)
  const level = 1 + LEVEL_AT.filter((at) => score >= at).length
  const room = Number.isInteger(b.max_tokens) && b.max_tokens > 0 ? Math.min(b.max_tokens, REPLY_TOKENS[level - 1]) : REPLY_TOKENS[level - 1]
  needs.tokens = parts.tokens + room
  return { level, score, reasons: s.reasons, needs }
}

// The text of a chat: the last user message is what is asked, the messages
// before it are context, and every message counts toward the tokens.
function fromMessages (body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const n = Math.min(messages.length, MAX_MESSAGES)
  let bytes = 0
  let images = 0
  let turns = 0
  let last = -1
  const texts = new Array(n)
  for (let i = 0; i < n; i++) {
    const m = plain(messages[i]) ? messages[i] : {}
    const { text, images: pictures } = contentOf(m.content)
    texts[i] = text
    images += pictures + (Array.isArray(m.images) ? Math.min(m.images.length, MAX_PARTS) : 0)
    bytes += b4a.byteLength(text)
    if (typeof m.reasoning_content === 'string') bytes += b4a.byteLength(m.reasoning_content)
    if (Array.isArray(m.tool_calls)) bytes += jsonBytes(m.tool_calls)
    if (m.role !== 'system' && m.role !== 'developer') turns++
    if (m.role === 'user') last = i
  }
  if (last === -1) last = n - 1
  if (Array.isArray(body.tools) && body.tools.length) bytes += jsonBytes(body.tools)
  // The context read for code: the messages just before the question, not
  // a system prompt, which says what an app is rather than what is asked.
  const recent = []
  for (let i = last - 1; i >= 0 && recent.length < RECENT - 1; i--) {
    const role = plain(messages[i]) ? messages[i].role : null
    if (role !== 'system' && role !== 'developer' && texts[i]) recent.push(texts[i])
  }
  return {
    ask: last >= 0 ? texts[last] : '',
    recent,
    images,
    turns,
    tokens: Math.ceil(bytes / BYTES_PER_TOKEN) + n * MESSAGE_TOKENS + images * IMAGE_TOKENS
  }
}

function fromPrompt (body) {
  const prompt = typeof body.prompt === 'string' ? body.prompt : ''
  return { ask: prompt, recent: [], images: 0, turns: 0, tokens: Math.ceil(b4a.byteLength(prompt) / BYTES_PER_TOKEN) }
}

function contentOf (content) {
  if (typeof content === 'string') return { text: content, images: 0 }
  if (!Array.isArray(content)) return { text: '', images: 0 }
  let text = ''
  let images = 0
  for (const part of content.slice(0, MAX_PARTS)) {
    if (!plain(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') text = text ? text + '\n' + part.text : part.text
    else if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') images++
  }
  return { text, images }
}

function newLines () {
  return { lines: 0, fences: 0, code: 0, traces: 0, items: 0, equations: 0, equals: 0, latex: 0, symbols: 0, inline: 0 }
}

// Counts over one text, line by line. A long one is read at its start and
// its end only: `head` bytes or `most` lines at the start, then TAIL bytes
// or a quarter as many lines at the end, past what the start read.
function scanText (text, s, head, most) {
  if (typeof text !== 'string' || !text) return
  const stop = scanLines(text, 0, Math.min(head, text.length), s, most)
  if (stop >= text.length) return
  const from = Math.max(stop, text.length - TAIL)
  let at = text.length
  for (let n = 0; n < most >> 2; n++) {
    const nl = text.lastIndexOf('\n', at - 1)
    if (nl < from) {
      at = from
      break
    }
    at = nl
  }
  scanLines(text, at, text.length, s, Infinity)
}

// Reads lines from `from` until `to` or `most` lines, and says where it
// stopped.
function scanLines (text, from, to, s, most) {
  let i = from
  for (let n = 0; i < to && n < most; n++) {
    let end = text.indexOf('\n', i)
    if (end === -1 || end > to) end = to
    if (end > i) scanLine(text.slice(i, end), s)
    i = end + 1
  }
  return i
}

function scanLine (line, s) {
  s.lines++
  const trimmed = line.trim()
  if (!trimmed) return
  if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
    s.fences++
    return
  }
  if (TRACE.test(line)) s.traces++
  const last = trimmed[trimmed.length - 1]
  // A list item is code when its text reads like code: clauses that end in
  // semicolons and nested items with notes in brackets are a list.
  const item = LIST_ITEM.exec(trimmed)
  const code = item
    ? CODE_START.test(trimmed.slice(item[0].length)) || last === '{' || last === '}'
    : last === ';' || last === '{' || last === '}' || (last === ':' && BLOCK_START.test(trimmed)) || CODE_START.test(trimmed) || (INDENT.test(line) && CODE_MARK.test(trimmed))
  if (code) {
    s.code++
    return
  }
  if (item) s.items++
  if (trimmed.includes('`')) s.inline += count(trimmed, INLINE_CODE)
  if (trimmed.includes('\\') && LATEX.test(trimmed)) s.latex++
  s.symbols += count(trimmed, MATH_SYMBOL)
  if (trimmed.length < 160 && trimmed.includes('=') && LONE_EQUALS.test(trimmed) && DIGIT.test(trimmed) && OPERATOR.test(trimmed)) {
    s.equations++
    if (s.equals < 2) s.equals += count(trimmed, EQUALS)
  }
}

// The start and the end of a long text, all of a short one.
function windowOf (text) {
  return text.length > WORDS_HEAD + WORDS_TAIL ? text.slice(0, WORDS_HEAD) + '\n' + text.slice(-WORDS_TAIL) : text
}

// The words of a request, lower case, without its fenced code: "throw err"
// in a pasted function is no request to throw anything.
function wordsOf (sample) {
  return sample.replace(FENCED, '\n').trim().toLowerCase()
}

// Tokens to score by. A token is about four bytes in any script, which is
// right for the context a request takes, but a word in Cyrillic, Arabic or
// an Indic script takes two or three times the bytes of an English one, so
// by bytes a question in Hindi looks three times as long as the same one in
// English. Here a letter counts once, and a Chinese, Japanese or Korean
// character, a word or most of one, as its three bytes do.
function sizeOf (tokens, sample) {
  const bytes = b4a.byteLength(sample)
  if (bytes === sample.length) return tokens
  let units = 0
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i)
    // The second half of a character past the first 65536 adds nothing.
    if (c >= 0xdc00 && c < 0xe000) continue
    units += (c >= 0x3000 && c < 0xa000) || (c >= 0xac00 && c < 0xd7b0) || (c >= 0xf900 && c < 0xfb00) || (c >= 0xff00 && c < 0xfff0) ? 3 : 1
  }
  return tokens * Math.min(1, units / bytes)
}

// How many words of each kind a request has, each word once.
function lexiconOf (text) {
  const n = {}
  for (const kind of KINDS) n[kind] = 0
  const seen = new Set()
  let word
  for (let at = 0; seen.size < 64 && (word = nextWord(text, at)) !== null; at = word.end) {
    // One end in the tree is one word.
    if (seen.has(word.node)) continue
    seen.add(word.node)
    // The kinds it is, a bit each (LEXICON_KINDS).
    let bits = word.node.end >>> 1
    for (let i = 0; bits; i++, bits >>>= 1) if (bits & 1 && LEXICON_KINDS[i] in n) n[LEXICON_KINDS[i]]++
  }
  return n
}

// The words of the lexicon in a text, in order, as they are counted: for
// the tests.
export function lexiconWords (text) {
  const out = []
  let word
  for (let at = 0; (word = nextWord(text, at)) !== null; at = word.end) {
    const kinds = []
    for (let i = 0, bits = word.node.end >>> 1; bits; i++, bits >>>= 1) if (bits & 1) kinds.push(LEXICON_KINDS[i])
    out.push({ index: word.start, text: text.slice(word.start, word.end), word: text.slice(word.at, word.end).replace(/\s+/g, ' ').replace(/'/g, '’'), kinds })
  }
  return out
}

// The next word of the lexicon from `from`, found as the pattern
// scripts/words.js makes of it (lexiconPattern) would find it: at each place
// a word written with spaces, then one in Arabic script after any of its
// prefixes, then one written without spaces; of words that start alike, the
// longest that ends where it may. { start, at (past a prefix), end, node }
// or null. The text is read once, a letter at a time: nothing to backtrack
// over.
function nextWord (text, from) {
  let before = letterBefore(text, from)
  for (let i = from; i < text.length;) {
    const c = text.codePointAt(i)
    // A character past the first 65536 starts no word.
    const what = c > 0xffff ? 0 : charOf(c)
    if (!before && what & STARTS.spaced) {
      const end = follow(LEXICON.spaced, text, i)
      if (end) return { start: i, at: i, end: end.at, node: end.node }
    }
    if (!before && what & STARTS.arabic) {
      for (const prefix of LEXICON.prefixes) {
        if (!text.startsWith(prefix, i)) continue
        const end = follow(LEXICON.arabic, text, i + prefix.length)
        if (end) return { start: i, at: i + prefix.length, end: end.at, node: end.node }
      }
    }
    if (what & STARTS.unspaced) {
      const end = follow(LEXICON.unspaced, text, i)
      if (end) return { start: i, at: i, end: end.at, node: end.node }
    }
    before = c > 0xffff ? isLetter(c) : (what & IS_LETTER) !== 0
    i += c > 0xffff ? 2 : 1
  }
  return null
}

// Down the tree along the text from i, a letter at a time: a space takes
// any spaces, an apostrophe either kind. The deepest end on the way where
// the word may end, { node, at }, or null.
function follow (node, text, i) {
  let found = null
  let at = 0
  for (;;) {
    const end = node.end
    if (end !== undefined && ((end & 1) === 0 || !letterAt(text, i))) {
      found = node
      at = i
    }
    if (i >= text.length) break
    const c = text.codePointAt(i)
    let next
    if (isSpace(c)) {
      next = Object.hasOwn(node, 0x20) ? node[0x20] : undefined
      SPACES.lastIndex = i
      SPACES.test(text)
      i = SPACES.lastIndex
    } else {
      const key = c === 0x27 ? 0x2019 : c
      next = Object.hasOwn(node, key) ? node[key] : undefined
      i += c > 0xffff ? 2 : 1
    }
    if (next === undefined) break
    node = next
  }
  return found && { node: found, at }
}

function charOf (c) {
  let what = CHARS[c]
  if (!(what & KNOWN)) {
    const ch = String.fromCharCode(c)
    what |= KNOWN | (LETTER.test(ch) ? IS_LETTER : 0) | (SPACE.test(ch) ? IS_SPACE : 0)
    CHARS[c] = what
  }
  return what
}

function isSpace (c) {
  return c <= 0xffff && (charOf(c) & IS_SPACE) !== 0
}

function isLetter (c) {
  return c > 0xffff ? LETTER.test(String.fromCodePoint(c)) : (charOf(c) & IS_LETTER) !== 0
}

function letterAt (text, i) {
  return i < text.length && isLetter(text.codePointAt(i))
}

// The character before i, as a whole one when it is two halves.
function letterBefore (text, i) {
  if (i === 0) return false
  const c = text.charCodeAt(i - 1)
  if (c >= 0xdc00 && c < 0xe000 && i >= 2) {
    const high = text.charCodeAt(i - 2)
    if (high >= 0xd800 && high < 0xdc00) return isLetter(text.codePointAt(i - 2))
  }
  return isLetter(c)
}

function count (text, re) {
  re.lastIndex = 0
  let n = 0
  while (re.exec(text) !== null && n < 64) n++
  re.lastIndex = 0
  return n
}

function distinct (text, re) {
  const seen = new Set()
  re.lastIndex = 0
  let m
  while ((m = re.exec(text)) !== null && seen.size < 16) seen.add(m[0])
  re.lastIndex = 0
  return seen.size
}

function jsonBytes (value) {
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}
