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
// and structure still counts.
const END = '(?=$|[^\\p{L}\\p{N}_])'
// Greetings in scripts written with spaces end at a word's end; in the
// others ('谢谢你', 'สวัสดีครับ') they need not.
const GREETING = new RegExp('^(?:(?:hi|hello|hey|hiya|howdy|yo|sup|thanks|thank you|thx|ty|ok|okay|cool|nice|great|good (?:morning|afternoon|evening|night)|bye|goodbye' +
  '|hola|buenos días|buenas|gracias|bonjour|bonsoir|salut|coucou|merci|hallo|servus|moin|guten (?:morgen|tag|abend)|danke|tschüss|ciao|buongiorno|buonasera|salve|grazie' +
  '|olá|oi|bom dia|boa (?:tarde|noite)|tudo bem|obrigad[oa]|valeu|hoi|goedemorgen|goedenavond|bedankt|dank (?:je|u)|cześć|dzień dobry|dzięki|dziękuję|hej|tack' +
  '|merhaba|selam|günaydın|teşekkürler|sağ ol|привет|здравствуйте|добр(?:ый (?:день|вечер)|ое утро)|спасибо|привіт|вітаю|дякую|добрий день' +
  '|مرحبا|أهلا|اهلا|السلام عليكم|السلام علیکم|صباح الخير|شكرا|سلام|درود|ممنون|مرسی|سپاس|شکریہ|آداب' +
  '|namaste|नमस्ते|नमस्कार|धन्यवाद|शुक्रिया|नमो नमः|নমস্কার|হ্যালো|ধন্যবাদ|xin chào|chào|cảm ơn|cám ơn|halo|hai|terima kasih|selamat (?:pagi|siang|sore|malam))' + END +
  '|こんにちは|おはよう|こんばんは|ありがとう|どうも|你好|您好|谢谢|謝謝|早上好|早安|晚安|哈囉|안녕|감사합니다|고마워|고맙습니다|สวัสดี|ขอบคุณ)', 'u')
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

// The same signals in the other languages PeerSky ships. One line a kind of
// word, '|' between words, and a '*' where a word may go on: 'объясн*' is
// объясни and объясните. A phrase matches across any spaces. Words in
// scripts written without spaces (Chinese, Japanese, Korean, Thai) match
// inside longer words; in Arabic script, after a prefix such as و or ال.
// 'not' lists words that only contain one of the others: '证明书' is a
// certificate, not a proof.
//
//   open      explain, why, how it works, tips, write: an answer of a paragraph
//   whatif    what happens if or when
//   analysis  compare, analyse, pros and cons
//   detail    step by step, in detail, evaluate, breaks a rule
//   code      function, code, program, algorithm, database
//   fail      an error, a crash, an outage
//   proof     prove
//   design    design, architecture
//   scale     distributed, per second, millions, replication
//   rewrite   translate, summarize, rewrite, correct, fix
//   say       how do you say
//   must      must, at least, without, tests
//   basic     primes, irrational, even and odd, divisible, induction
//   hard      what a first course does not prove: limits, groups, graphs
//   math      equation, derivative, matrix
//   quantity  how many, how much
const LEXICON = {
  es: {
    open: 'explica*|explíca*|describe|descríbe*|cuéntame|háblame|por qué|cómo funciona*|cómo puedo|cómo hago|cómo hacer|cómo se hace|cómo se forma*|cómo se produce*|qué causa|qué provoca|diferencia entre|qué debo hacer|consejos|recomienda*|recomiénda*|sugiere*|ayúdame|escribe|escríbe*|redacta*',
    whatif: 'qué pasa|qué ocurre|qué sucede',
    analysis: 'compara*|análisis|analiza*|ventajas y desventajas|ventajas y las desventajas|pros y contras|puntos fuertes y débiles',
    detail: 'paso a paso|en detalle|detallad*|a fondo|evalúa*|incumple*|viola*',
    code: 'función|funciones|código|programa|algoritmo|base de datos',
    fail: 'error|errores|falla|fallo|fallos|se cae|caída',
    proof: 'demuestra*|demuéstra*|demostrar',
    design: 'diseña*|diséña*|arquitectura',
    scale: 'escalable*|distribuid*|por segundo|millones|alta disponibilidad|replicación|tolerancia a fallos|concurrencia|consistencia',
    rewrite: 'traduce*|tradúce*|traducir|resume|resúme*|resumen|reescribe|corrige|parafrasea|acorta|arregla*|arrégla*',
    say: 'cómo se dice',
    must: 'debe|deben|tiene que|tienen que|pruebas|casos límite|al menos|como máximo|sin usar',
    basic: 'primo|primos|irracional|par|impar|impares|divisible|inducción|triángulo',
    hard: 'continua|continuo|converge*|diverge*|acotad*|sucesión|serie|grupo finito|espacio métrico|compacto|grafo*',
    math: 'ecuación|ecuaciones|derivada|integral|probabilidad|matriz|polinomio',
    quantity: 'cuántos|cuántas|cuánto|cuánta'
  },
  fr: {
    open: 'expliqu*|décri*|raconte-moi|parle-moi|pourquoi|comment fonctionne*|comment marche*|comment faire|comment puis-je|comment je peux|comment on fait|qu’est-ce qui cause|qu’est-ce qui provoque|différence entre|que dois-je faire|conseils|idées|recommande*|suggère*|aide-moi|écris|écrivez|écrire|rédige*',
    whatif: 'que se passe-t-il|ce qui se passe|qu’arrive-t-il',
    analysis: 'compare*|comparaison|analyse*|avantages et inconvénients|avantages et les inconvénients|le pour et le contre|points forts et faibles|compromis',
    detail: 'étape par étape|en détail|détaillé*|évalue*|enfrei*|conforme à|conformité',
    code: 'fonction|fonctions|programme|algorithme|requête|base de données',
    fail: 'erreur|erreurs|panne|pannes|défaillance*|échoue|plante|tombe',
    proof: 'démontre*|démontrer|démonstration|prouve*|prouver',
    design: 'conçoi*|concev*|conception|architecture',
    scale: 'évolutif|évolutive|distribué*|par seconde|millions|haute disponibilité|réplication|tolérance aux pannes|cohérence|concurren*',
    rewrite: 'tradui*|traduction|résume*|résumé|réécri*|reformule*|corrige*|raccourci*',
    say: 'comment dit-on|comment on dit',
    must: 'doit|doivent|il faut|cas limites|au moins|au plus|sans utiliser',
    basic: 'nombre premier|nombres premiers|irrationnel|irrationnelle|pair|impair|divisible|récurrence|triangle',
    hard: 'continue|converge*|diverge*|bornée|suite|série|groupe|anneau|corps|espace métrique|compact*|graphe*',
    math: 'équation*|dérivée|intégrale|probabilité|matrice|polynôme',
    quantity: 'combien'
  },
  de: {
    open: 'erklär*|beschreib*|warum|wieso|weshalb|wie funktioniert|wie funktionieren|wie kann ich|wie mache ich|was verursacht|unterschied zwischen|was soll ich tun|was kann ich tun|tipps|ideen|empfiehl*|empfehl*|hilf mir|schreib*|verfass*',
    whatif: 'was passiert|was geschieht',
    analysis: 'vergleich*|analysier*|analyse|vor- und nachteile|vorteile und nachteile|stärken und schwächen|abwägung*',
    detail: 'schritt für schritt|ausführlich|im detail|detailliert*|bewerte|prüfe|überprüfe|verstoß*|verstöß*',
    code: 'funktion|funktionen|programm|skript|abfrage|algorithmus|datenbank',
    fail: 'fehler|ausfall|ausfällt|fällt aus|fehlschlägt|absturz|abstürzt|stürzt ab',
    proof: 'beweise|beweisen|zeige, dass|zeige dass|zeigen sie, dass',
    design: 'entwirf|entwerfe*|entwurf|architektur|konzipier*',
    scale: 'skalierbar*|verteilt*|pro sekunde|millionen|hochverfügbar*|replikation|ausfallsicher*|fehlertoleran*|konsistenz|lastverteil*',
    rewrite: 'übersetz*|zusammenfass*|fasse|umschreib*|umformulier*|korrigier*|kürze*',
    say: 'wie sagt man',
    must: 'muss|müssen|soll|sollte|mindestens|höchstens|ohne|randfälle|grenzfälle',
    basic: 'primzahl*|irrational|gerade|ungerade|teilbar|induktion|dreieck',
    hard: 'stetig*|konvergier*|divergier*|beschränkt*|folge|reihe|reelle zahlen|reeller zahlen|reellen zahlen|gruppe|körper|kompakt*|metrischer raum|metrischen raum|graph*',
    math: 'gleichung*|ableitung|wahrscheinlichkeit|matrix|polynom|intervall',
    quantity: 'wie viele|wie viel|wie lange'
  },
  pt: {
    open: 'explique|explica|descreva|fale sobre|me conte sobre|por que|por quê|como funciona*|como posso|como faço|como fazer|como se faz|o que causa|diferença entre|o que devo fazer|dicas|ideias|recomende|sugira|me ajude|me ajuda|escreva|escreve|redija',
    whatif: 'o que acontece',
    analysis: 'compare|comparar|comparação|analise|analisar|análise|vantagens e desvantagens|vantagens e as desvantagens|prós e contras|pontos fortes e fracos',
    detail: 'passo a passo|em detalhes|detalhadamente|detalhad*|avalie|viola*|conformidade',
    code: 'função|funções|código|programa|algoritmo|banco de dados',
    fail: 'erro|erros|falha|falhas|cai|caiu|queda',
    proof: 'demonstre|demonstrar|prove que',
    design: 'projete|projetar|arquitetura',
    scale: 'escalável|escaláveis|distribuído*|por segundo|milhões|alta disponibilidade|replicação|tolerância a falhas|consistência|concorrência',
    rewrite: 'traduza|traduz|traduzir|tradução|resuma|resumir|resumo|reescreva|corrija|reformule|conserte',
    say: 'como se diz|como se fala',
    must: 'deve|devem|tem que|pelo menos|no máximo|sem usar|testes|casos de borda|casos extremos',
    basic: 'primo|primos|irracional|par|ímpar|ímpares|divisível|indução|triângulo',
    hard: 'contínua|converge*|diverge*|limitada|sequência|série|grupo finito|espaço métrico|compacto|grafo*',
    math: 'equação|equações|derivada|integral|probabilidade|matriz|polinômio',
    quantity: 'quantos|quantas|quanto'
  },
  it: {
    open: 'spiega*|descrivi|raccontami|parlami|perché|come funziona*|come posso|come faccio|come si fa|cosa causa|differenza tra|differenza fra|cosa devo fare|consigli|idee|suggerisci|aiutami|scrivi*',
    whatif: 'cosa succede|che cosa succede',
    analysis: 'confronta*|paragona*|analizza*|analisi|vantaggi e svantaggi|vantaggi e gli svantaggi|pro e contro|punti di forza e di debolezza',
    detail: 'passo dopo passo|passo passo|in dettaglio|dettagliat*|valuta i|valutare|viola*|conformità',
    code: 'funzione|funzioni|codice|programma|algoritmo',
    fail: 'errore|errori|guasto|guasti|si guasta|fallisce|cade|crolla',
    proof: 'dimostra*|dimostrazione',
    design: 'progetta*|architettura',
    scale: 'scalabile|distribuit*|al secondo|milioni|alta disponibilità|replicazione|tolleranza ai guasti|coerenza|concorrenza',
    rewrite: 'traduci|tradurre|traduzione|riassumi|riassunto|riscrivi|correggi|riformula|accorcia',
    say: 'come si dice',
    must: 'deve|devono|almeno|al massimo|senza usare|casi limite|test unitari',
    basic: 'primo|primi|irrazionale|pari|dispari|divisibile|induzione|triangolo',
    hard: 'continua|converge*|diverge*|limitata|successione|serie|gruppo|spazio metrico|compatt*|grafo*',
    math: 'equazione|equazioni|derivata|integrale|probabilità|matrice|polinomio',
    quantity: 'quanti|quante|quanto'
  },
  nl: {
    open: 'leg uit|leg me uit|beschrijf|vertel over|vertel me over|waarom|hoe werkt|hoe werken|hoe kan ik|hoe maak ik|wat veroorzaakt|verschil tussen|wat moet ik doen|ideeën|help me|schrijf|maak een',
    whatif: 'wat gebeurt|wat er gebeurt',
    analysis: 'vergelijk*|analyseer|analyse|voor- en nadelen|voordelen en nadelen|sterke en zwakke punten',
    detail: 'stap voor stap|in detail|gedetailleerd*|uitgebreid|evalueer|beoordeel|in strijd met',
    code: 'functie|functies|programma|algoritme',
    fail: 'fout|fouten|uitval|uitvalt|valt uit|faalt|crasht',
    proof: 'bewijs dat|bewijs met inductie|bewijzen dat|toon aan dat',
    design: 'ontwerp*|architectuur',
    scale: 'schaalbaar*|gedistribueerd*|per seconde|miljoen|hoge beschikbaarheid|replicatie|fouttolerant*|consistentie',
    rewrite: 'vertaal|vertaling|vat samen|samenvatting|herschrijf|corrigeer|verbeter',
    say: 'hoe zeg je',
    must: 'moet|moeten|minstens|maximaal|zonder',
    basic: 'priemgetal*|irrationaal|oneven|deelbaar|inductie|driehoek',
    hard: 'continu|convergeert|divergeert|begrensd*|rij|reeks|groep|compact*|graaf',
    math: 'vergelijking*|afgeleide|integraal|polynoom',
    quantity: 'hoeveel|hoe lang'
  },
  pl: {
    open: 'wyjaśnij|wytłumacz|opisz|opowiedz|dlaczego|czemu|jak działa*|jak mogę|jak zrobić|co powoduje|różnica między|różnica pomiędzy|co powinienem zrobić|co mam zrobić|porady|pomysły|poleć|zaproponuj|pomóż mi|napisz',
    whatif: 'co się stanie|co się dzieje',
    analysis: 'porównaj|porównanie|przeanalizuj|analiz*|zalety i wady|wady i zalety|plusy i minusy|mocne i słabe strony',
    detail: 'krok po kroku|szczegółowo|oceń|narusza*',
    code: 'funkcj*|kod|kodu|kodzie|skrypt*|algorytm*|bazy danych|bazę danych',
    fail: 'błąd|błędy|błędu|awari*|padnie|pada',
    proof: 'udowodnij|udowodnić|wykaż',
    design: 'zaprojektuj|architektur*',
    scale: 'skalowaln*|rozproszon*|na sekundę|milion*|wysoka dostępność|wysokiej dostępności|replikacj*|odporność na awarie|odporny na awarie|spójnoś*',
    rewrite: 'przetłumacz|tłumaczenie|streść|streszczenie|podsumuj|przepisz|popraw',
    say: 'jak się mówi|jak powiedzieć',
    must: 'musi|muszą|powinien|powinna|co najmniej|najwyżej|bez użycia|testy|testów|testami',
    basic: 'liczb pierwszych|liczby pierwsze|liczba pierwsza|niewymiern*|parzyst*|nieparzyst*|podzieln*|indukcj*|trójkąt*',
    hard: 'ciągła|ciągłej|ciągłą|ciągłe|zbieżn*|rozbieżn*|ograniczon*|przedział*|przedzial*|grupa|grupy|zwart*|graf',
    math: 'równani*|pochodn*|całka|całki|całkę|prawdopodobieństw*|macierz*|wielomian*',
    quantity: 'ile|jak długo'
  },
  ru: {
    open: 'объясн*|опиши*|расскажи*|почему|зачем|как работает|как работают|как устроен*|как мне|как сделать|как научиться|как лучше|что вызывает|из-за чего|разница между|чем отличается|чем отличаются|в чём разница|в чем разница|что делать|что мне делать|советы|посоветуй*|порекомендуй*|помоги*|напиши*|составь*',
    whatif: 'что будет|что происходит|что случится|что произойдёт|что произойдет',
    analysis: 'сравни*|сравнение|проанализируй*|анализ*|плюсы и минусы|преимущества и недостатки|сильные и слабые стороны',
    detail: 'пошагово|шаг за шагом|подробно|детально|оцени|оцените|нарушает|нарушени*',
    code: 'функци*|код|кода|коде|программ*|скрипт*|алгоритм*|базы данных|базу данных',
    fail: 'ошибк*|сбой|сбоя|сбое|отказ*|падает|упадёт|упадет|потере узла|потеря узла',
    proof: 'докажи|докажите|доказать, что',
    design: 'спроектируй*|спроектировать|архитектур*',
    scale: 'масштабируем*|распределённ*|распределенн*|в секунду|миллион*|высокая доступность|высокой доступности|репликаци*|отказоустойчив*|шардир*|согласованност*',
    rewrite: 'переведи*|перевод*|перескажи|резюмируй|подытожь|перепиши|перефразируй|исправь|сократи',
    say: 'как сказать|как будет по',
    must: 'должен|должна|должно|должны|обязательно|не менее|не более|как минимум|без использования|тесты|граничн*',
    basic: 'простых чисел|простые числа|простое число|иррациональн*|чётн*|четн*|нечётн*|нечетн*|делится|делимост*|индукци*|треугольник*',
    hard: 'непрерывн*|сходит*|расходит*|ограниченн*|последовательност*|ряд|группа|группы|компактн*|метрическ*|граф|графа|отрезк*|отрезок',
    math: 'уравнени*|производн*|интеграл*|вероятност*|матриц*|многочлен*',
    quantity: 'сколько'
  },
  uk: {
    open: 'поясни*|опиши*|розкажи*|чому|навіщо|як працює|як працюють|як мені|як зробити|як краще|як найкраще|як навчитися|що спричиняє|через що|різниця між|чим відрізняється|що робити|поради|порадь*|допоможи*|напиши*|склади*',
    whatif: 'що станеться|що буде|що відбувається',
    analysis: 'порівняй*|порівняння|проаналізуй*|аналіз*|переваги та недоліки|переваги і недоліки|плюси та мінуси|плюси і мінуси',
    detail: 'крок за кроком|покроково|детально|докладно|оціни|оцініть|порушу*',
    code: 'функці*|код|коду|програм*|скрипт*|алгоритм*|бази даних',
    fail: 'помилк*|збій|збою|відмов*|впаде|падає|падіння',
    proof: 'доведи|доведіть|довести, що',
    design: 'спроєктуй*|спроектуй*|архітектур*',
    scale: 'масштабован*|розподілен*|за секунду|на секунду|мільйон*|висока доступність|реплікаці*|відмовостійк*|узгодженіст*',
    rewrite: 'переклади*|переклад*|перекажи|підсумуй|перепиши|перефразуй|виправ*|скороти',
    say: 'як сказати',
    must: 'повинен|повинна|повинно|повинні|має бути|обов’язково|щонайменше|не більше|без використання|тести',
    basic: 'простих чисел|прості числа|просте число|ірраціональн*|парн*|непарн*|ділиться|подільн*|індукці*|трикутник*',
    hard: 'неперервн*|збіжн*|розбіжн*|обмежен*|послідовніст*|ряд|група|компактн*|граф',
    math: 'рівнян*|похідн*|інтеграл*|ймовірніст*|матриц*|многочлен*',
    quantity: 'скільки'
  },
  tr: {
    open: 'açıkla*|anlat*|neden|niçin|niye|nasıl|nasıl çalışır|nasıl çalışıyor|nasıl yapabilirim|nasıl yapılır|sebebi|arasındaki fark|farkı nedir|ne yapmalıyım|öneriler|tavsiye*|yardım et|yaz|yazar mısın|yazabilir misin',
    whatif: 'ne olur|ne olacağını|ne olacağı',
    analysis: 'karşılaştır*|analiz*|avantajlarını ve dezavantajlarını|avantajları ve dezavantajları|artıları ve eksileri|güçlü ve zayıf yönleri',
    detail: 'adım adım|ayrıntılı*|detaylı*|değerlendir*|ihlal*',
    code: 'fonksiyon*|kod|kodu|kodda|betik|algoritma*|veritabanı*|sorgu*',
    fail: 'hata|hatası|hatalı|çök*|arıza*',
    proof: 'kanıtla*|ispatla*',
    design: 'tasarla*|tasarım*|mimari*',
    scale: 'ölçeklenebilir*|dağıtık|dağıtılmış|saniyede|milyon*|yüksek erişilebilirlik|replikasyon*|hata tolerans*|tutarlılık*',
    rewrite: 'çevir*|tercüme*|özetle*|özet|yeniden yaz|düzelt*|kısalt*',
    say: 'nasıl denir|nasıl söylenir',
    must: 'zorunda|gerekir|en az|en fazla|kullanmadan|olmalı|olmalıdır|birim test*',
    basic: 'asal sayı*|irrasyonel|çift sayı*|tek sayı*|bölünür|bölünebil*|tümevarım*|üçgen*',
    hard: 'sürekli fonksiyon*|yakınsa*|ıraksa*|sınırlı|dizi|seri|grup|kompakt|graf',
    math: 'denklem*|türev*|integral*|olasılık*|matris*|polinom*',
    quantity: 'kaç|ne kadar'
  },
  ar: {
    open: 'اشرح|وضح|صف لي|لماذا|كيف يعمل|كيف تعمل|كيف يمكن*|كيف أ*|كيف ن*|أفضل طريقة|افضل طريقة|ما سبب|ما الذي يسبب|الفرق بين|ماذا أفعل|ماذا يجب أن أفعل|نصائح|أفكار|اقترح|انصحني|ساعدني|اكتب',
    whatif: 'ماذا يحدث|ما الذي يحدث|ما يحدث',
    analysis: 'قارن|مقارنة|حلل|تحليل|مزايا وعيوب|إيجابيات وسلبيات|نقاط القوة والضعف',
    detail: 'خطوة بخطوة|بالتفصيل|بشكل مفصل|قيّم|يخالف|مخالفة|ينتهك',
    code: 'دالة|كود|شيفرة|برمجة|سكربت|خوارزمية|قاعدة بيانات|استعلام',
    fail: 'خطأ|أخطاء|تعطل|انهيار|فشل',
    proof: 'أثبت|اثبت|برهن',
    design: 'صمم|تصميم|معمارية|بنية',
    scale: 'قابل للتوسع|قابلية التوسع|موزع*|في الثانية|مليون*|ملايين|توافر عال*|النسخ المتماثل|تحمل الأخطاء|اتساق',
    rewrite: 'ترجم*|لخص|لخّص|تلخيص|ملخص|أعد صياغة|اعد صياغة|أعد كتابة|صحح',
    say: 'كيف أقول|كيف نقول|كيف تقول',
    must: 'يجب|لا بد|على الأقل|على الأكثر|بدون استخدام|اختبارات',
    basic: 'عدد أولي|أعداد أولية|غير نسبي|زوجي|فردي|يقبل القسمة|استقراء|مثلث',
    hard: 'متصلة|متقاربة|متباعدة|محدودة|متتالية|متسلسلة|زمرة|مضغوطة',
    math: 'معادلة|مشتقة|مصفوفة|كثيرة الحدود'
  },
  fa: {
    open: 'توضیح بده|توضیح دهید|توضیح بدهید|شرح بده|شرح دهید|چرا|چطور|چگونه|چگونه کار|چطور کار|چطور می‌توانم|چگونه می‌توانم|علت|تفاوت|فرق بین|چه کار کنم|چکار کنم|نکاتی|پیشنهاد بده|پیشنهاد کن|کمکم کن|بنویس|بنویسید',
    whatif: 'چه اتفاقی|چه می‌شود',
    analysis: 'مقایسه|تحلیل|مزایا و معایب|نقاط قوت و ضعف',
    detail: 'قدم به قدم|مرحله به مرحله|با جزئیات|به تفصیل|بررسی کن|بررسی کنید|ارزیابی|مغایر|نقض',
    code: 'تابع|کد|اسکریپت|الگوریتم|پایگاه داده|کوئری|برنامه‌نویسی',
    fail: 'خطا|خرابی|از کار افتاد*|از کار بیفتد',
    proof: 'ثابت کن|ثابت کنید|اثبات کن|اثبات کنید',
    design: 'طراحی|معماری',
    scale: 'مقیاس‌پذیر*|مقیاس پذیر*|توزیع‌شده|توزیع شده|در ثانیه|میلیون*|دسترس‌پذیری بالا|تکثیر|تحمل خطا|سازگاری',
    rewrite: 'ترجمه|خلاصه|بازنویسی|تصحیح|اصلاح کن|درستش کن|درست کن',
    say: 'چطور بگویم|چگونه بگویم|چطور می‌گویند',
    must: 'باید|حداقل|حداکثر|بدون استفاده|تست',
    basic: 'عدد اول|اعداد اول|گنگ|زوج|فرد|بخش‌پذیر|بخش پذیر|استقرا|مثلث',
    hard: 'پیوسته|همگرا|واگرا|کراندار|دنباله|سری|گروه|فشرده|گراف',
    math: 'معادله|مشتق|انتگرال|ماتریس|چندجمله‌ای',
    quantity: 'چند|چقدر'
  },
  ur: {
    open: 'وضاحت کریں|وضاحت کیجیے|سمجھائیں|سمجھاؤ|کیوں|کیسے|کیسے کام|میں کیسے|کی وجہ|میں فرق|کا فرق|کیا کروں|کیا کرنا چاہیے|مشورے|تجاویز|تجویز کریں|مدد کریں|لکھیں|لکھو|لکھیے',
    whatif: 'کیا ہوگا',
    analysis: 'موازنہ|تجزیہ|فوائد اور نقصانات|فائدے اور نقصانات|خوبیاں اور خامیاں',
    detail: 'قدم بہ قدم|مرحلہ وار|تفصیل سے|تفصیلی|جائزہ لیں|خلاف ورزی',
    code: 'فنکشن|کوڈ|پروگرام|اسکرپٹ|الگورتھم|ڈیٹا بیس',
    fail: 'خرابی|فیل|کریش|ایرر',
    proof: 'ثابت کریں|ثابت کیجیے|ثابت کرو',
    design: 'ڈیزائن|آرکیٹیکچر',
    scale: 'قابل توسیع|تقسیم شدہ|ڈسٹری بیوٹڈ|فی سیکنڈ|ملین|لاکھوں|کروڑوں|ریپلیکیشن|مطابقت',
    rewrite: 'ترجمہ|خلاصہ|دوبارہ لکھیں|درست کریں|ٹھیک کریں',
    say: 'کیسے کہتے',
    must: 'چاہیے|ضرور|کم از کم|زیادہ سے زیادہ|کے بغیر|ٹیسٹ',
    basic: 'مفرد عدد|مفرد اعداد|غیر ناطق|جفت|طاق|قابل تقسیم|استقرا|مثلث',
    hard: 'مسلسل فنکشن|متقارب|محدود|سلسلہ|گروپ',
    math: 'مساوات|میٹرکس',
    quantity: 'کتنا|کتنی|کتنے',
    not: 'کیسے ہیں|کیسے ہو|کیسی ہو'
  },
  hi: {
    open: 'समझाइए|समझाओ|समझाएं|समझाएँ|वर्णन कीजिए|वर्णन करें|क्यों|कैसे|कैसे काम|कैसे करें|मैं कैसे|कैसे बनाएं|का कारण|की वजह|में अंतर|में फर्क|क्या करूँ|क्या करना चाहिए|सुझाव|सुझाइए|सलाह|टिप्स|मदद कीजिए|मदद करो|लिखिए|लिखो|लिखें',
    whatif: 'क्या होगा',
    analysis: 'तुलना|विश्लेषण|फायदे और नुकसान|फ़ायदे और नुक़सान|लाभ और हानि|गुण और दोष',
    detail: 'चरण दर चरण|स्टेप बाय स्टेप|विस्तार से|विस्तृत|मूल्यांकन|उल्लंघन',
    code: 'फ़ंक्शन|फंक्शन|कोड|प्रोग्राम|स्क्रिप्ट|एल्गोरिदम|डेटाबेस',
    fail: 'बग|त्रुटि|एरर|फेल|विफल|क्रैश',
    proof: 'सिद्ध कीजिए|सिद्ध करें|सिद्ध करो|साबित कीजिए|साबित करें|साबित करो',
    design: 'डिज़ाइन|डिजाइन|आर्किटेक्चर',
    scale: 'स्केलेबल|वितरित|डिस्ट्रिब्यूटेड|प्रति सेकंड|लाख|लाखों|करोड़|मिलियन|प्रतिकृति|उच्च उपलब्धता|संगति',
    rewrite: 'अनुवाद|सारांश|संक्षेप|दोबारा लिखिए|फिर से लिखो|सुधारिए|ठीक करो|ठीक कीजिए',
    say: 'कैसे कहते',
    must: 'चाहिए|ज़रूर|जरूर|कम से कम|अधिक से अधिक|बिना|टेस्ट',
    basic: 'अभाज्य|अपरिमेय|सम संख्या|विषम|विभाज्य|गणितीय आगमन|त्रिभुज',
    hard: 'संतत|अभिसारी|अपसारी|परिबद्ध|अनुक्रम|श्रेणी|समूह|संहत|ग्राफ',
    math: 'समीकरण|अवकलज|समाकल|प्रायिकता|आव्यूह|बहुपद',
    quantity: 'कितना|कितनी|कितने',
    not: 'कैसे हो|कैसे हैं|कैसी हो|कैसा है'
  },
  mr: {
    open: 'स्पष्ट करा|समजावून सांगा|वर्णन करा|का होतो|का होते|का होतात|का वाढत*|का दिसत*|का येत*|का पडत*|का असत*|कसे|कशी|कसा|कसे काम|कशी काम|कसा काम|कसे करावे|कारण काय|फरक काय|काय करावे|सुचवा|सल्ला|टिप्स|मदत करा|लिहा',
    whatif: 'काय होईल',
    analysis: 'तुलना|विश्लेषण|फायदे आणि तोटे|गुण आणि दोष',
    detail: 'टप्प्याटप्प्याने|सविस्तर|तपशीलवार|मूल्यमापन|उल्लंघन',
    code: 'फंक्शन|कोड*|प्रोग्राम|स्क्रिप्ट|अल्गोरिदम|डेटाबेस',
    fail: 'चूक|त्रुटी|बंद पडल*|बिघाड|फेल|क्रॅश',
    proof: 'सिद्ध करा|सिद्ध कर',
    design: 'डिझाइन|डिझाईन|आर्किटेक्चर',
    scale: 'स्केलेबल|वितरित|प्रति सेकंद|दर सेकंदाला|लाखो|प्रतिकृती|सुसंगतता|उच्च उपलब्धता',
    rewrite: 'भाषांतर|सारांश|पुन्हा लिहा|दुरुस्त करा',
    say: 'कसे म्हणतात',
    must: 'पाहिजे|हवे|किमान|कमाल|शिवाय|टेस्ट',
    basic: 'मूळ संख्या|अपरिमेय|सम संख्या|विषम|विभाज्य|गणितीय विगमन|त्रिकोण',
    hard: 'संतत|अभिसारी|परिबद्ध|अनुक्रम|श्रेणी|समूह|आलेख',
    math: 'समीकरण|संभाव्यता|बहुपदी',
    quantity: 'किती',
    not: 'कसे आहात|कसा आहेस|कशी आहेस|कसा आहे|कशी आहे'
  },
  bn: {
    open: 'ব্যাখ্যা কর*|বুঝিয়ে বল*|বর্ণনা কর*|কেন|কীভাবে|কিভাবে|কারণ কী|কারণ কি|পার্থক্য|কী করব|কী করা উচিত|পরামর্শ|টিপস|সাহায্য কর*|লেখো|লিখুন|লিখে দাও',
    whatif: 'কী হবে',
    analysis: 'তুলনা|বিশ্লেষণ|সুবিধা ও অসুবিধা|সুবিধা এবং অসুবিধা|ভালো ও খারাপ দিক',
    detail: 'ধাপে ধাপে|বিস্তারিত|বিশদ|মূল্যায়ন|লঙ্ঘন',
    code: 'ফাংশন|কোড|প্রোগ্রাম|স্ক্রিপ্ট|অ্যালগরিদম|ডেটাবেস',
    fail: 'ত্রুটি|বাগ|ব্যর্থ|বিকল|ক্র্যাশ|এরর|বন্ধ হলে|বন্ধ হয়ে গেলে',
    proof: 'প্রমাণ কর*',
    design: 'ডিজাইন|নকশা|আর্কিটেকচার',
    scale: 'স্কেলেবল|বিতরণকৃত|ডিস্ট্রিবিউটেড|প্রতি সেকেন্ডে|লক্ষ|মিলিয়ন|রেপ্লিকেশন|ধারাবাহিকতা|উচ্চ প্রাপ্যতা',
    rewrite: 'অনুবাদ|সারাংশ|সংক্ষেপ*|আবার লেখো|সংশোধন|ঠিক করো',
    say: 'কীভাবে বলে|কিভাবে বলে',
    must: 'অবশ্যই|উচিত|কমপক্ষে|সর্বোচ্চ|ছাড়া|টেস্ট',
    basic: 'মৌলিক সংখ্যা|অমূলদ|জোড়|বিজোড়|বিভাজ্য|আরোহ|ত্রিভুজ',
    hard: 'সন্তত|অবিচ্ছিন্ন|অভিসারী|অপসারী|সীমাবদ্ধ|অনুক্রম|গ্রুপ|গ্রাফ',
    math: 'সমীকরণ|অন্তরজ|সমাকলন|ম্যাট্রিক্স|বহুপদী',
    quantity: 'কত'
  },
  zh: {
    open: '解释|解釋|介绍|介紹|为什么|為什麼|为何|為何|如何|怎么形成|怎麼形成|怎么起作用|怎麼起作用|是怎么|是怎麼|怎么办|怎麼辦|怎么做|怎麼做|怎样才能|怎樣才能|原理|原因|导致|導致|区别|區別|有什么不同|有什麼不同|建议|建議|推荐|推薦|帮我写|幫我寫|写一|寫一|写个|寫個',
    whatif: '会发生什么|會發生什麼|会怎样|會怎樣',
    analysis: '比较|比較|对比|對比|分析|优缺点|優缺點|利弊|优点和缺点|優點和缺點|权衡|權衡',
    detail: '一步一步|逐步|分步|详细|詳細|评估|評估|审阅|審閱|审查|審查|逐条|逐條|不符合|违反|違反',
    code: '函数|函數|代码|代碼|程式码|程式碼|程序|程式|脚本|腳本|算法|演算法|数据库|資料庫',
    fail: '报错|報錯|错误|錯誤|出错|出錯|故障|宕机|宕機|当机|當機|崩溃|崩潰|失效',
    proof: '证明|證明|求证|求證',
    design: '设计|設計|架构|架構',
    scale: '可扩展|可擴展|分布式|分散式|高可用|容错|容錯|副本|复制|複製|分片|每秒|百万|百萬|千万|千萬|亿|億|并发|並發|同时在线|同時在線|一致性|负载均衡|負載平衡',
    rewrite: '翻译|翻譯|翻成|总结|總結|摘要|概括|改写|改寫|润色|潤色|纠正|糾正|修正',
    say: '英语怎么说|英文怎么说|英語怎麼說|英文怎麼說',
    must: '必须|必須|不能|不要|至少|最多|要求|测试|測試|边界情况|邊界情況|错误处理|錯誤處理',
    basic: '素数|素數|质数|質數|无理数|無理數|偶数|偶數|奇数|奇數|整除|归纳|歸納|三角形',
    hard: '连续|連續|收敛|收斂|发散|發散|有界|数列|數列|级数|級數|群|紧致|緊緻|图论|圖論|形如',
    math: '方程|导数|導數|概率|機率|矩阵|矩陣|多项式|多項式',
    quantity: '多少|多久|几个|幾個',
    not: '证明书|證明書|在职证明|在職證明|收入证明|收入證明|复制粘贴|複製貼上'
  },
  ja: {
    open: '説明して|なぜ|どうして|仕組み|どのように|どうやって|どうすれば|どうしたら|原因|違い|おすすめ|アドバイス|コツ|書いて|作って',
    whatif: 'どうなる',
    analysis: '比較|分析|メリットとデメリット|長所と短所|利点と欠点|トレードオフ',
    detail: 'ステップバイステップ|段階的に|順を追って|詳しく|詳細に|評価して|違反',
    code: '関数|コード|プログラム|スクリプト|アルゴリズム|データベース|クエリ',
    fail: 'エラー|バグ|障害|故障|クラッシュ|失敗|ダウン',
    proof: '証明',
    design: '設計|アーキテクチャ',
    scale: 'スケーラブル|分散|毎秒|百万|同時接続|高可用性|レプリケーション|シャーディング|整合性|負荷分散|フェイルオーバー',
    rewrite: '翻訳|訳して|要約|まとめて|書き直|言い換え|添削|校正|直して',
    say: '英語で何と言|英語でなんて言',
    must: '必ず|必須|しなければ|してはいけない|少なくとも|テスト|エッジケース',
    basic: '素数|無理数|偶数|奇数|割り切れ|帰納法|三角形',
    hard: '連続|収束|発散|有界|数列|級数|群|コンパクト|グラフ',
    math: '方程式|微分|積分|確率|行列|多項式',
    quantity: 'いくら|何個|何人|何時間|どのくらい',
    not: '証明書|証明写真|ダウンロード'
  },
  ko: {
    open: '설명해|설명하|왜|어떻게 작동|어떻게 하면|어떻게 해야|방법|원리|원인|차이|추천|조언|도와 줘|도와줘|도와주세요|써 줘|써줘|써 주세요|작성해|작성하',
    whatif: '어떻게 되',
    analysis: '비교|분석|장단점|장점과 단점|트레이드오프',
    detail: '단계별|차근차근|자세히|상세히|평가해|검토해|위반',
    code: '함수|코드|프로그램|스크립트|알고리즘|데이터베이스|쿼리',
    fail: '오류|에러|버그|장애|고장|실패|충돌|다운',
    proof: '증명',
    design: '설계|아키텍처',
    scale: '확장 가능|확장성|분산|초당|백만|천만|동시 접속|고가용성|복제|샤딩|일관성|부하 분산|장애 조치',
    rewrite: '번역|요약|다시 써|고쳐|바꿔|교정',
    say: '영어로 뭐라고|어로 뭐라고',
    must: '반드시|해야|하지 마|최소|최대|테스트|예외 처리',
    basic: '소수|무리수|짝수|홀수|나누어떨어|귀납법|삼각형',
    hard: '연속|수렴|발산|유계|수열|급수|유한군|부분군|컴팩트|그래프',
    math: '방정식|미분|적분|확률|행렬|다항식',
    quantity: '몇|얼마',
    not: '증명서|증명사진|다운로드'
  },
  th: {
    open: 'อธิบาย|ทำไม|อย่างไร|ยังไง|สาเหตุ|ความแตกต่าง|ต่างกัน|วิธี|แนะนำ|เคล็ดลับ|ช่วยเขียน|เขียนให้',
    whatif: 'จะเกิดอะไรขึ้น|เกิดอะไรขึ้น|สิ่งที่เกิดขึ้น',
    analysis: 'เปรียบเทียบ|วิเคราะห์|ข้อดีและข้อเสีย|ข้อดีข้อเสีย',
    detail: 'ทีละขั้นตอน|อย่างละเอียด|โดยละเอียด|ประเมิน|ละเมิด',
    code: 'ฟังก์ชัน|โค้ด|โปรแกรม|สคริปต์|อัลกอริทึม|ฐานข้อมูล',
    fail: 'ล่ม|ล้มเหลว|ขัดข้อง|ข้อผิดพลาด|บั๊ก',
    proof: 'พิสูจน์',
    design: 'ออกแบบ|สถาปัตยกรรม',
    scale: 'ขยายได้|แบบกระจาย|กระจายศูนย์|ต่อวินาที|ล้าน|ทำสำเนา|ความพร้อมใช้งานสูง|ทนทานต่อความผิดพลาด|ความสอดคล้อง',
    rewrite: 'แปลเป็น|ช่วยแปล|แปลว่า|สรุป|เขียนใหม่|เรียบเรียง|แก้คำผิด|แก้บั๊ก|แก้โค้ด',
    say: 'พูดว่าอย่างไร|พูดว่ายังไง',
    must: 'ต้อง|อย่างน้อย|ไม่เกิน|ห้าม|ทดสอบ',
    basic: 'จำนวนเฉพาะ|อตรรกยะ|จำนวนคู่|จำนวนคี่|หารลงตัว|อุปนัย|สามเหลี่ยม',
    hard: 'ต่อเนื่อง|ลู่เข้า|ลู่ออก|มีขอบเขต|ลำดับ|อนุกรม|กรุป|กราฟ',
    math: 'สมการ|อนุพันธ์|อินทิกรัล|ความน่าจะเป็น|เมทริกซ์|พหุนาม',
    quantity: 'กี่|เท่าไร|เท่าไหร่',
    not: 'ต้องการ'
  },
  vi: {
    open: 'giải thích|tại sao|vì sao|như thế nào|làm sao|làm thế nào|nguyên nhân|khác nhau|sự khác biệt|nên làm gì|cách để|cách làm|gợi ý|lời khuyên|mẹo|giúp tôi|hãy viết|viết cho|viết một|viết giúp',
    whatif: 'điều gì xảy ra|chuyện gì xảy ra|điều gì sẽ xảy ra',
    analysis: 'so sánh|phân tích|ưu và nhược điểm|ưu nhược điểm|ưu điểm và nhược điểm|điểm mạnh và điểm yếu',
    detail: 'từng bước|chi tiết|hãy đánh giá|vi phạm',
    code: 'hàm|mã nguồn|đoạn mã|chương trình|thuật toán|cơ sở dữ liệu|truy vấn',
    fail: 'sự cố|lỗi|thất bại|bị sập',
    proof: 'chứng minh',
    design: 'thiết kế|kiến trúc',
    scale: 'mở rộng|phân tán|mỗi giây|triệu|tính sẵn sàng cao|nhân bản|chịu lỗi|nhất quán',
    rewrite: 'dịch|tóm tắt|viết lại|sửa lỗi|sửa câu|sửa đoạn',
    say: 'nói thế nào|nói như thế nào',
    must: 'phải|ít nhất|tối đa|không được|kiểm thử',
    basic: 'số nguyên tố|vô tỉ|vô tỷ|số chẵn|số lẻ|chia hết|quy nạp|tam giác',
    hard: 'liên tục|hội tụ|phân kỳ|bị chặn|dãy số|chuỗi|nhóm|đồ thị',
    math: 'phương trình|đạo hàm|tích phân|xác suất|ma trận|đa thức',
    quantity: 'bao nhiêu|bao lâu',
    not: 'dịch vụ|dịch bệnh'
  },
  id: {
    open: 'jelaskan|terangkan|mengapa|kenapa|bagaimana cara|bagaimana proses|penyebab|perbedaan|apa yang harus saya lakukan|cara|saran|sarankan|rekomendasi|bantu saya|tuliskan|tulis|buatkan',
    whatif: 'apa yang terjadi',
    analysis: 'bandingkan|perbandingan|analisis|analisa|kelebihan dan kekurangan|kelebihan dan kelemahan|untung rugi',
    detail: 'langkah demi langkah|langkah-langkah|secara rinci|secara detail|terperinci|evaluasi|melanggar',
    code: 'fungsi|kode|skrip|algoritma|basis data|kueri',
    fail: 'gagal|gangguan|galat|mati',
    proof: 'buktikan',
    design: 'rancang|rancangan|arsitektur',
    scale: 'terdistribusi|skalabel|per detik|juta|ketersediaan tinggi|replikasi|toleransi kesalahan|konsistensi',
    rewrite: 'terjemahkan|terjemahan|ringkas|ringkasan|rangkum|tulis ulang|perbaiki',
    say: 'bagaimana mengatakan|apa bahasa inggrisnya',
    must: 'harus|wajib|maksimal|tanpa menggunakan|jangan',
    basic: 'bilangan prima|irasional|genap|ganjil|habis dibagi|induksi|segitiga',
    hard: 'kontinu|konvergen|divergen|terbatas|barisan|deret|grup|kompak|graf',
    math: 'persamaan|turunan|probabilitas|matriks|polinomial',
    quantity: 'berapa'
  },
  sa: {
    open: 'व्याख्याहि|व्याख्यां कुरु|वर्णय|किमर्थम्|किमर्थं|कथम्|कथं|लिख',
    analysis: 'विश्लेषय|विश्लेषणं कुरु|तुलनां कुरु',
    detail: 'विस्तरेण',
    proof: 'सिद्धं कुरु|साधय',
    rewrite: 'अनुवादय|अनुवादं कुरु|सङ्क्षिप',
    basic: 'मूलसङ्ख्या|अपरिमेय',
    hard: 'सततं|सततम्|फलनं|फलनम्',
    math: 'समीकरणम्',
    quantity: 'कति'
  }
}
const KINDS = ['open', 'whatif', 'analysis', 'detail', 'code', 'fail', 'proof', 'design', 'scale', 'rewrite', 'say', 'must', 'basic', 'hard', 'math', 'quantity']
const WORDS = lexicon(LEXICON)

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

// One expression for every word of the table, built once, that reads a
// request in one pass. It is a tree of the words' letters: at each place it
// reads a letter at a time and gives up at the first that starts no word,
// and where one word starts another ('cómo' and 'cómo funciona') it takes
// the longer.
function lexicon (table) {
  const kinds = new Map()
  for (const lists of Object.values(table)) {
    for (const [kind, list] of Object.entries(lists)) {
      for (const entry of list.split('|')) {
        const key = entry.replace(/\*$/, '').replace(/'/g, '’')
        const k = kinds.get(key) || { stem: false, kinds: [] }
        if (entry.endsWith('*')) k.stem = true
        if (!k.kinds.includes(kind)) k.kinds.push(kind)
        kinds.set(key, k)
      }
    }
  }
  const LETTER = '[\\p{L}\\p{M}\\p{N}]'
  const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u
  const ARABIC = /^\p{Script=Arabic}/u
  const groups = { spaced: new Map(), arabic: new Map(), unspaced: new Map() }
  const firsts = { spaced: new Set(), arabic: new Set('وفبلكا'), unspaced: new Set() }
  for (const [key, k] of kinds) {
    const group = UNSPACED.test(key) ? 'unspaced' : ARABIC.test(key) ? 'arabic' : 'spaced'
    let node = groups[group]
    for (const ch of key) {
      if (!node.has(ch)) node.set(ch, new Map())
      node = node.get(ch)
    }
    node.set('', group === 'unspaced' || k.stem ? '' : `(?!${LETTER})`)
    firsts[group].add(key[0])
  }
  const set = (chars) => '[' + [...chars].join('').replace(/[\]\\^-]/g, '\\$&') + ']'
  const re = new RegExp([
    `(?=${set(firsts.spaced)})(?<!${LETTER})${tree(groups.spaced)}`,
    `(?=${set(firsts.arabic)})(?<!${LETTER})(?:[وفبك]?ال|لل|[وفبلك])?(?<w>${tree(groups.arabic)})`,
    `(?=${set(firsts.unspaced)})${tree(groups.unspaced)}`
  ].join('|'), 'gu')
  return { re, kinds }
}

// A tree of letters as an expression: a branch for each next letter, the
// longer words before the end of a shorter one.
function tree (node) {
  const branches = []
  for (const [ch, next] of node) if (ch !== '') branches.push(letter(ch) + tree(next))
  if (node.has('')) branches.push(node.get(''))
  return branches.length === 1 ? branches[0] : `(?:${branches.join('|')})`
}

function letter (ch) {
  if (ch === ' ') return '\\s+'
  if (ch === '’') return "['’]"
  return /[.*+?^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch
}

// How many words of each kind a request has, each word once.
function lexiconOf (text) {
  const n = {}
  for (const kind of KINDS) n[kind] = 0
  const seen = new Set()
  const re = WORDS.re
  re.lastIndex = 0
  let m
  while (seen.size < 64 && (m = re.exec(text)) !== null) {
    const key = (m.groups.w ?? m[0]).replace(/\s+/g, ' ').replace(/'/g, '’')
    if (seen.has(key)) continue
    seen.add(key)
    const k = WORDS.kinds.get(key)
    if (k) for (const kind of k.kinds) if (kind in n) n[kind]++
  }
  re.lastIndex = 0
  return n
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
