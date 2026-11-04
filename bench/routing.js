// Model 'auto' (paper Section 10.3): how well lib/complexity.js rates
// requests, how long that takes, and what routing by it saves on a mesh. No
// model is run.
//
//   node bench/routing.js [--repeat 200]    prints a summary; run.js writes
//                                           bench/results/routing.json
//
// 1. A labelled set of prompts, from a greeting to a proof, in 14 languages.
//    Each label is the level the request should get by the rubric below,
//    which puts the levels lib/complexity.js describes into examples: the
//    smallest model tier expected to answer it well. The labels were written
//    before assessRequest() was run on the set, and were not changed to
//    match it. The result counts how often it gives the labelled level, how
//    far it misses when it does not, and how long it takes per prompt.
//
//    1  a greeting or thanks; a one-line fact; yes or no; a conversion or a
//       sum; a short rewrite, spelling fix or translation of a phrase.
//    2  an everyday question that takes a paragraph; a short piece of
//       writing; a small function, query or command; one simple equation.
//    3  code with requirements, tests, a bug and its error, or a refactor;
//       analysis or a comparison of trade-offs; maths in several steps; a
//       long text to summarize or translate; a textbook proof; how a
//       mechanism works, failure cases included.
//    4  a proof past a textbook exercise; system design at scale with its
//       failure modes; long technical work under many constraints; a long
//       document checked against rules or analysed in depth.
//
// 2. A made-up mesh: four devices of different speeds, holding models of
//    four sizes, one per tier. For every prompt, 'auto' picks the model the
//    way Mesh.plan does (lib/routing.js chooseModel over lib/scheduler.js
//    plans), and the result compares the scheduler's estimated ms per token
//    and the memory the chosen model takes with always running the largest
//    model, and with what 'auto' would pick if every prompt got its label.
//
// routing.json: { prompts, languages, labels, agreement, timing, mesh,
// routing, rows, note }. agreement.confusion[label - 1][level - 1] counts
// prompts by label and by the level they got; under and over count the
// prompts rated below and above their label. routing.byLevel has, for the
// prompts of each label, the mean ms per token and GiB of 'auto', of 'auto'
// given the label (labelled) and of the largest model; rows has every
// prompt.

import { performance } from 'node:perf_hooks'
import { assessRequest } from '../lib/complexity.js'
import { chooseModel, modelTier } from '../lib/routing.js'
import { schedule } from '../lib/scheduler.js'
import { memoryNeed } from '../lib/layers.js'
import { median, args, isMain } from './common.js'

const GiB = 1024 ** 3

const user = (content) => ({ messages: [{ role: 'user', content }] })

// Text of about `n` words made of `sentences` in turn, for long documents.
function text (n, sentences) {
  const out = []
  let words = 0
  for (let i = 0; words < n; i++) {
    const s = sentences[i % sentences.length]
    out.push(s)
    words += s.split(/\s+/).length
  }
  return out.join(' ')
}

// The same for scripts without spaces: about `n` characters.
function chars (n, sentences) {
  let out = ''
  for (let i = 0; out.length < n; i++) out += sentences[i % sentences.length]
  return out
}

const MEETING = [
  'Priya: Let us start with the launch date, since marketing needs an answer by Friday.',
  'Tom: The mobile build is two weeks behind because the payment provider changed its API.',
  'Priya: Can we ship the web version first and follow with mobile?',
  'Ana: Support would rather have one date, otherwise we answer the same questions twice.',
  'Tom: If we cut offline mode from the first release we can make the original date.',
  'Priya: Offline mode was the main request from the pilot customers, so I do not want to drop it lightly.',
  'Ana: We could keep offline mode for paying customers only and widen it in the next release.',
  'Tom: That still needs the sync service, which has no owner since Marco left.',
  'Priya: I will ask the platform team whether they can take the sync service for a month.',
  'Ana: We also have not decided who writes the migration guide for existing users.'
]
const CONTRAT = [
  "Le présent contrat a pour objet de définir les conditions dans lesquelles le Prestataire fournit au Client les services décrits à l'annexe 1.",
  'Le Prestataire s’engage à exécuter les services avec diligence et conformément aux règles de l’art en vigueur à la date de leur exécution.',
  'Toute modification du périmètre des services fera l’objet d’un avenant écrit signé par les représentants habilités des deux parties.',
  'Le Client s’engage à communiquer au Prestataire, dans les délais convenus, toutes les informations nécessaires à la bonne exécution des services.',
  'En cas de manquement grave de l’une des parties à ses obligations, l’autre partie pourra résilier le contrat de plein droit, trente jours après une mise en demeure restée sans effet.'
]
const RELATORIO = [
  'No terceiro trimestre, a receita total cresceu oito por cento em relação ao mesmo período do ano anterior.',
  'O crescimento veio principalmente das vendas online, enquanto as lojas físicas ficaram estáveis.',
  'Os custos de transporte aumentaram doze por cento por causa do preço do combustível e de novos contratos com transportadoras.',
  'A equipe de atendimento reduziu o tempo médio de resposta de seis horas para duas horas.',
  'A região Nordeste ficou abaixo da meta, e a diretoria pediu um plano de ação para o próximo trimestre.'
]
const BOGOSEO = [
  '올해 상반기 매출은 작년 같은 기간보다 십이 퍼센트 늘었습니다. ',
  '온라인 판매가 성장을 이끌었고 오프라인 매장은 비슷한 수준을 유지했습니다. ',
  '물류 비용은 연료 가격 상승으로 크게 늘어났습니다. ',
  '고객 문의에 대한 평균 응답 시간은 여섯 시간에서 두 시간으로 줄었습니다. ',
  '남부 지역은 목표에 미치지 못해 다음 분기 실행 계획이 필요합니다. '
]
const ARCHITECTURE = [
  'The order service receives every checkout request from the web and mobile clients through a single load balancer in one region.',
  'Orders are written to one PostgreSQL primary, and two replicas serve the reporting queries with a lag of up to a minute.',
  'Payments are sent to the provider synchronously inside the checkout request, with a timeout of thirty seconds and no retries.',
  'Session tokens are signed with a key that is stored in the repository and has not been rotated since the service started.',
  'The inventory service is called for every item in the cart, one request after another, and has no cache.',
  'Background jobs run on one virtual machine that also hosts the admin panel, which is reachable from the internet with a shared password.',
  'Logs are written to the local disk of each instance and deleted after three days, and there are no alerts on error rates.'
]
const LICENCE = [
  'The Licensee grants the Provider a perpetual right to use all data uploaded to the Service, including personal data, for training and improving any of its products.',
  'The Provider may transfer Customer Data to any country where it or its subprocessors operate, without further notice to the Customer.',
  'The Service may make automated decisions about end users, including decisions on credit and employment, and the Provider is not required to explain them.',
  'Customer Data is retained for as long as the Provider considers useful, including after the termination of this Agreement.',
  'The Customer is responsible for informing end users of the processing, and the Provider gives no assistance with requests from data subjects.',
  'Security incidents will be reported to the Customer within a reasonable time after the Provider has completed its own investigation.'
]

const CODE_SERVICE = [
  '```python',
  'import os, sqlite3, requests',
  'from flask import Flask, request, send_file',
  '',
  'app = Flask(__name__)',
  "db = sqlite3.connect('shop.db', check_same_thread=False)",
  '',
  "@app.get('/orders')",
  'def orders():',
  "    user = request.args['user']",
  '    rows = db.execute(f"SELECT * FROM orders WHERE user = \'{user}\'").fetchall()',
  '    return {"orders": rows}',
  '',
  "@app.get('/preview')",
  'def preview():',
  "    url = request.args['url']",
  '    return requests.get(url, timeout=5).text',
  '',
  "@app.get('/invoice')",
  'def invoice():',
  "    name = request.args['file']",
  "    return send_file(os.path.join('/srv/invoices', name))",
  '',
  "@app.post('/login')",
  'def login():',
  "    user = request.form['user']",
  "    password = request.form['password']",
  '    row = db.execute(f"SELECT password FROM users WHERE name = \'{user}\'").fetchone()',
  "    return {'ok': row is not None and row[0] == password}",
  '```'
].join('\n')

// [language, label, body]
export const PROMPTS = [
  // 1: greetings, one-line facts, yes or no, conversions, short rewrites.
  ['en', 1, user('hey there')],
  ['en', 1, user('Thank you so much!')],
  ['en', 1, user('What is the boiling point of water in Fahrenheit?')],
  ['en', 1, user('Who painted the Mona Lisa?')],
  ['en', 1, user('Is a tomato a fruit?')],
  ['en', 1, user('How many legs does a spider have?')],
  ['en', 1, user('Convert 30 degrees Celsius to Fahrenheit.')],
  ['en', 1, user("What's the capital of Australia?")],
  ['en', 1, user("Translate 'thank you very much' into German.")],
  ['en', 1, user('Make this sound friendlier: Your order is late.')],
  ['en', 1, user("Correct the spelling: 'recieve the pakage tomorow'")],
  ['en', 1, user('Is Mount Everest taller than K2?')],
  ['es', 1, user('¿Cuál es el río más largo del mundo?')],
  ['es', 1, user('Buenos días, ¿qué tal?')],
  ['fr', 1, user('Quelle est la capitale du Canada ?')],
  ['fr', 1, user('Merci beaucoup !')],
  ['de', 1, user('Wie viele Minuten hat eine Stunde?')],
  ['pt', 1, user('Olá! Tudo bem?')],
  ['it', 1, user('Qual è la capitale della Spagna?')],
  ['zh', 1, user('谢谢你的帮助！')],
  ['zh', 1, user('一年有多少个月？')],
  ['ja', 1, user('日本の首都はどこですか？')],
  ['ko', 1, user('안녕하세요! 오늘 기분이 어때요?')],
  ['ru', 1, user('Сколько будет 15 плюс 27?')],
  ['hi', 1, user('भारत की राजधानी क्या है?')],
  ['ar', 1, user('مرحبا، كيف حالك؟')],
  ['tr', 1, user("Türkiye'nin başkenti neresi?")],
  ['vi', 1, user('Xin chào! Bạn khỏe không?')],

  // 2: everyday questions, short writing, small code, a simple equation.
  ['en', 2, user('Explain why the sky is blue.')],
  ['en', 2, user('How does a refrigerator keep food cold?')],
  ['en', 2, user('What are the main causes of inflation?')],
  ['en', 2, user('Write a short thank-you note to a colleague who covered my shift.')],
  ['en', 2, user("Give me three ideas for a ten-year-old's birthday party.")],
  ['en', 2, user('Write a limerick about a cat who loves coffee.')],
  ['en', 2, user('Write a JavaScript function that checks whether a string is a palindrome.')],
  ['en', 2, user('Write a SQL query that counts the orders per customer in the orders table.')],
  ['en', 2, user('Solve 2x - 5 = 11.')],
  ['en', 2, user('What is the difference between weather and climate?')],
  ['en', 2, user('Suggest a weekly workout plan for a beginner.')],
  ['en', 2, user('Explain what an API is to someone who does not program.')],
  ['en', 2, user('Write a bash command that finds all files larger than 100 MB in my home folder.')],
  ['es', 2, user('Explica cómo funcionan las vacunas de ARN mensajero.')],
  ['es', 2, user('Escribe un poema corto sobre el mar.')],
  ['fr', 2, user('Explique la différence entre un virus et une bactérie.')],
  ['fr', 2, user('Écris un court message pour inviter mes voisins à un apéritif samedi soir.')],
  ['de', 2, user('Erkläre, wie ein Elektroauto funktioniert.')],
  ['de', 2, user('Schreibe eine Python-Funktion, die die Fakultät einer Zahl berechnet.')],
  ['pt', 2, user('Quais são os benefícios de beber água regularmente?')],
  ['it', 2, user('Scrivi una breve email per prenotare un tavolo per quattro persone venerdì sera.')],
  ['zh', 2, user('请解释一下什么是区块链。')],
  ['ja', 2, user('健康的な朝ごはんのアイデアを教えてください。')],
  ['ko', 2, user('광합성이 어떻게 일어나는지 설명해 주세요.')],
  ['ru', 2, user('Объясни, почему меняются времена года.')],
  ['hi', 2, user('अच्छी नींद के लिए कुछ सुझाव दीजिए।')],
  ['ar', 2, user('اشرح لي ببساطة كيف يعمل الإنترنت.')],

  // 3: code with requirements, bugs, analysis, maths in steps, long texts,
  // textbook proofs.
  ['en', 3, user("My Flask app fails when two users upload at once. What is wrong and how do I fix it?\n\nTraceback (most recent call last):\n  File \"app.py\", line 44, in upload\n    os.rename(tmp_path, final_path)\nFileNotFoundError: [Errno 2] No such file or directory: '/tmp/upload.part'\n\n```python\n@app.post('/upload')\ndef upload():\n    tmp_path = '/tmp/upload.part'\n    request.files['file'].save(tmp_path)\n    final_path = os.path.join(UPLOADS, secure_filename(request.files['file'].filename))\n    os.rename(tmp_path, final_path)\n    return 'ok'\n```")],
  ['en', 3, user('Write a TypeScript function that debounces another function. It must keep `this`, support a leading option and a cancel() method, and come with Jest tests.')],
  ['en', 3, user('Compare renting and buying a home in a city where prices rise 3% a year and rents rise 4%. Analyze the trade-offs over ten years and say which is better for someone who may move in five.')],
  ['en', 3, user("Find the derivative of f(x) = x^3 * ln(x), then find where f'(x) = 0 and whether it is a minimum. Show each step.")],
  ['en', 3, user('A bag has 5 red and 3 blue balls. Two are drawn without replacement. What is the probability that both are the same colour? Show your working.')],
  ['en', 3, user('Summarize this meeting into decisions, open questions and action items with owners:\n\n' + text(3000, MEETING))],
  ['en', 3, user('Explain how the Raft consensus algorithm handles leader election and log replication, and what happens during a network partition.')],
  ['en', 3, user('Prove that the square root of 3 is irrational.')],
  ['en', 3, user('Prove by induction that for all n ≥ 1, the sum of k·2^k for k from 1 to n equals (n − 1)·2^(n+1) + 2.')],
  ['en', 3, user('Rewrite this Java class to use dependency injection and make it testable:\n```java\npublic class OrderService {\n  private final Database db = new Database();\n  private final EmailClient mail = new EmailClient();\n  public void place(Order o) {\n    db.save(o);\n    mail.send(o.customerEmail(), "Thanks for your order");\n  }\n}\n```')],
  ['en', 3, user('Write a Rust function that parses one CSV line with quoted fields and escaped quotes, returning Result<Vec<String>, ParseError>. Handle the edge cases and add unit tests.')],
  ['en', 3, user("Refactor this into smaller functions without changing what it does, and add type hints:\n```python\ndef process(path):\n    out = {}\n    with open(path) as f:\n        for line in f:\n            line = line.strip()\n            if not line or line.startswith('#'):\n                continue\n            key, _, value = line.partition('=')\n            key = key.strip().lower()\n            value = value.strip()\n            if value.isdigit():\n                value = int(value)\n            elif value.lower() in ('true', 'false'):\n                value = value.lower() == 'true'\n            out[key] = value\n    return out\n```")],
  ['en', 3, {
    messages: [
      { role: 'user', content: 'Write a Go function that fetches a URL and returns the body as a string.' },
      { role: 'assistant', content: '```go\nfunc fetch(url string) (string, error) {\n\tresp, err := http.Get(url)\n\tif err != nil {\n\t\treturn "", err\n\t}\n\tdefer resp.Body.Close()\n\tb, err := io.ReadAll(resp.Body)\n\treturn string(b), err\n}\n```' },
      { role: 'user', content: 'Now add retries with exponential backoff and a context timeout.' }
    ]
  }],
  ['es', 3, user('Analiza las ventajas y desventajas de la energía nuclear frente a la solar para un país con poco sol y mucha demanda industrial.')],
  ['es', 3, user("Este código en Python da un error. ¿Por qué y cómo lo arreglo?\n```python\ndatos = {'a': 1}\nfor k in datos:\n    datos[k + 'x'] = 2\n```\nRuntimeError: dictionary changed size during iteration")],
  ['fr', 3, user("Compare les politiques monétaires de la BCE et de la Fed depuis 2020 et analyse leurs effets sur l'inflation.")],
  ['fr', 3, user('Traduis ce texte en anglais en gardant le ton juridique :\n\n' + text(900, CONTRAT))],
  ['de', 3, user('Analysiere die Vor- und Nachteile von Microservices gegenüber einem Monolithen für ein Team von fünf Entwicklern.')],
  ['de', 3, user('Berechne das Integral von x·sin(x) dx und erkläre jeden Schritt.')],
  ['de', 3, user('Beweise, dass die Menge der reellen Zahlen überabzählbar ist.')],
  ['pt', 3, user('Resuma o relatório a seguir em cinco pontos:\n\n' + text(2500, RELATORIO))],
  ['zh', 3, user('请比较 Python 和 Go 在高并发网络服务中的优缺点，并给出建议。')],
  ['zh', 3, user("这段 SQL 查询很慢，请分析原因并优化：\n```sql\nSELECT * FROM orders o WHERE o.customer_id IN (SELECT id FROM customers WHERE country = 'CN') ORDER BY o.created_at DESC;\n```")],
  ['ja', 3, user("次の関数を2回呼ぶと結果がおかしくなります。原因を説明して修正してください。\n```python\ndef add_item(item, items=[]):\n    items.append(item)\n    return items\n\nprint(add_item('a'))\nprint(add_item('b'))\n```")],
  ['ru', 3, user('Докажи, что сумма углов треугольника равна 180 градусам.')],
  ['ko', 3, user('다음 문서를 요약해 주세요.\n\n' + chars(3000, BOGOSEO))],
  ['hi', 3, user('मशीन लर्निंग में ओवरफिटिंग क्या है, इसके कारण क्या हैं और इसे कैसे रोका जा सकता है? विस्तार से समझाइए।')],

  // 4: proofs past an exercise, system design at scale, long technical
  // work under constraints, long documents checked against rules.
  ['en', 4, user('Prove that every planar graph is 5-colourable.')],
  ['en', 4, user('Prove that a continuous function on a closed interval [a, b] is uniformly continuous.')],
  ['en', 4, user('Design a globally distributed database for a payments company: strong consistency for balances, 99.999% availability, five regions. Explain replication, consensus, sharding, failure modes and how you would test it.')],
  ['en', 4, user('Design the architecture of a real-time multiplayer game server for 100k concurrent players: networking, state synchronization, lag compensation, cheating prevention and horizontal scaling.')],
  ['en', 4, user('Implement a lock-free multi-producer multi-consumer queue in C++ with std::atomic. Explain the memory orderings you chose, the ABA problem and how you avoid it, and provide stress tests.')],
  ['en', 4, user('Write a complete interpreter for a subset of Scheme in Python: lexer, parser, environment model with closures, tail-call optimization, define, lambda, let, if and cond, a REPL and a test suite. Explain the design.')],
  ['en', 4, user('Here is our service architecture. Identify the single points of failure, the security vulnerabilities and the scaling bottlenecks, rank them by risk, and propose a migration plan with milestones.\n\n' + text(5000, ARCHITECTURE))],
  ['en', 4, user('Analyze this code for race conditions and deadlocks, explain the root cause of each, and rewrite it to be thread-safe without one global lock:\n```java\nclass Bank {\n  void transfer(Account from, Account to, long amount) {\n    synchronized (from) {\n      synchronized (to) {\n        if (from.balance >= amount) {\n          from.balance -= amount;\n          to.balance += amount;\n        }\n      }\n    }\n  }\n  long total(List<Account> accounts) {\n    long sum = 0;\n    for (Account a : accounts) sum += a.balance;\n    return sum;\n  }\n}\n```')],
  ['en', 4, user('Derive the closed-form solution of ordinary least squares regression, prove that it minimizes the squared error when X has full column rank, and explain what happens when it does not.')],
  ['en', 4, user('Review this software licence agreement against the GDPR and the EU AI Act, list every clause that does not comply with the article it breaks, and draft replacement clauses.\n\n' + text(6000, LICENCE))],
  ['en', 4, user('Implement a B-tree in Go with insert, delete and range scans, generic over the key type. Requirements:\n1. Deletion must rebalance correctly.\n2. No external libraries.\n3. Include property-based tests and benchmarks.\n4. Explain the complexity of each operation.')],
  ['en', 4, user('Design a CRDT-based collaborative text editor that works offline: the data structure, how concurrent edits merge, garbage collection of tombstones, and a proof that replicas converge.')],
  ['en', 4, user('Find every security vulnerability in this service, explain how each can be exploited, and rewrite it safely with tests:\n\n' + CODE_SERVICE)],
  ['es', 4, user('Diseña un sistema de recomendación para una plataforma de streaming con 50 millones de usuarios: arquitectura, modelos, almacenamiento, latencia por debajo de 100 ms y cómo evaluarlo. Explica los compromisos.')],
  ['es', 4, user('Demuestra que hay infinitos números primos de la forma 4k + 3.')],
  ['fr', 4, user('Démontrez que toute suite réelle bornée admet une sous-suite convergente (théorème de Bolzano-Weierstrass).')],
  ['fr', 4, user("Concevez l'architecture d'un système de réservation de billets d'avion qui évite la double réservation sous forte charge, avec cohérence, haute disponibilité et tolérance aux pannes.")],
  ['de', 4, user('Entwirf eine Architektur für ein verteiltes Logging-System, das 2 Millionen Ereignisse pro Sekunde verarbeitet, mit Replikation, Sharding und Ausfallsicherheit. Begründe die Entscheidungen.')],
  ['zh', 4, user('设计一个支持千万级用户的分布式即时通讯系统，说明架构、消息存储、一致性、扩展性和故障处理。')],
  ['zh', 4, user('证明：任意大于 1 的正整数都可以唯一地分解为素数的乘积。')],
  ['ja', 4, user('1 億件のレコードを扱う分散キャッシュシステムを設計してください。一貫性、レプリケーション、シャーディング、障害時の挙動を詳しく説明してください。')],
  ['ru', 4, user('Докажи, что ряд ∑ 1/n² сходится, и найди его сумму.')],
  ['ko', 4, user('대규모 전자상거래 플랫폼의 결제 시스템을 설계해 주세요. 확장성, 일관성, 장애 허용, 보안을 포함해 자세히 설명해 주세요.')],
  ['pt', 4, user('Prove que √2 + √3 é irracional e generalize o argumento para √p + √q com p e q primos distintos.')],
  ['hi', 4, user('एक वितरित फ़ाइल सिस्टम का डिज़ाइन बनाइए जो पेटाबाइट डेटा संभाले, जिसमें प्रतिकृति, संगति और विफलता से उबरना शामिल हो।')]
]

// A dense model as the layer manager sees it, at Q4_K_M (4.89 bits a
// weight, lib/routing.js), from its parameters and shape. The KV cache is
// 16-bit K and V for `kvHeads` heads of 128.
function model ({ id, name, params, blocks, embedding, kvHeads = 8, vocab = 151936, ctx = 32768 }) {
  const bits = 4.89
  const total = params * bits / 8
  const embed = vocab * embedding * bits / 8
  const kv = kvHeads * 128 * 2 * 2
  const plan = {
    arch: 'llama',
    name,
    quant: 'Q4_K_M',
    parameters: params,
    contextLength: ctx,
    embeddingLength: embedding,
    vocabSize: vocab,
    blockCount: blocks,
    layerBytes: new Array(blocks).fill((total - 2 * embed) / blocks),
    kvBytesPerToken: new Array(blocks).fill(kv),
    inputBytes: embed,
    outputBytes: embed,
    otherBytes: 0,
    totalBytes: total,
    complete: true,
    splitCount: 1,
    chatTemplate: true
  }
  return { id, name, alias: id + ':q4_k_m', bytes: Math.round(total), layers: blocks, arch: 'llama', quant: 'Q4_K_M', ctx, kv: kv * blocks, params, plan }
}

// One model per tier: under 2.5B, under 10B, under 40B, and larger.
export const MODELS = [
  model({ id: 'small', name: 'Small 1.7B', params: 1.7e9, blocks: 28, embedding: 2048 }),
  model({ id: 'medium', name: 'Medium 8B', params: 8.2e9, blocks: 36, embedding: 4096 }),
  model({ id: 'large', name: 'Large 32B', params: 32.8e9, blocks: 64, embedding: 5120 }),
  model({ id: 'huge', name: 'Huge 70B', params: 70.6e9, blocks: 80, embedding: 8192, vocab: 128256 })
]

// The devices: this laptop asks. Memory is what each lends (three quarters
// of unified memory, the free memory of a discrete GPU), compute the
// bandwidth class lib/capabilities.js gives it, rtt the round trip from the
// laptop. Each holds the models that fit it.
export const DEVICES = [
  { id: 'laptop', name: 'Laptop (16 GB, M4)', memory: 12, compute: 120, rtt: 0, models: ['small', 'medium'] },
  { id: 'desktop', name: 'Desktop (24 GB GPU)', memory: 23, compute: 300, rtt: 3, models: ['small', 'medium', 'large'] },
  { id: 'mini', name: 'Mini (64 GB, M4 Pro)', memory: 48, compute: 273, rtt: 2, models: ['medium', 'large'] },
  { id: 'studio', name: 'Studio (128 GB, M4 Max)', memory: 96, compute: 546, rtt: 2, models: ['large', 'huge'] }
]

const CONTEXT = 8192
const ENGINE = Object.freeze({ build: 12063, rpc: '8.0.1' })

function graph () {
  const nodes = DEVICES.map((d) => ({
    id: d.id,
    scope: 'private',
    capacity: d.memory * GiB,
    compute: d.compute,
    utilization: 0,
    rtt: d.rtt,
    reliability: 1,
    trust: 1,
    models: d.models,
    roles: { delegate: true, stage: true },
    engine: ENGINE,
    gpu: true,
    unified: d.id !== 'desktop',
    links: {}
  }))
  for (const a of nodes) for (const b of nodes) if (a !== b && a.id !== 'laptop' && b.id !== 'laptop') a.links[b.id] = 1
  return { self: 'laptop', nodes }
}

const round = (v, digits = 2) => (Number.isFinite(v) ? +v.toFixed(digits) : null)

function mean (values) {
  const list = values.filter(Number.isFinite)
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null
}

function percentile (values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

// What a request costs on a model: the scheduler's plan for it.
function planner (g) {
  const byId = new Map(MODELS.map((m) => [m.id, m]))
  return (m) => {
    const plan = schedule({ model: { id: m.id }, mode: 'auto', contextLength: CONTEXT }, g, byId.get(m.id).plan)
    return { ...plan, model: { id: m.id, name: m.name } }
  }
}

function cost (plan, m) {
  return {
    model: m.id,
    tier: modelTier(m),
    mode: plan.mode,
    executor: plan.executor,
    msPerToken: round(plan.estimate.msPerToken, 2),
    memoryGiB: round(memoryNeed(m.plan, { contextLength: CONTEXT }).total / GiB, 2)
  }
}

// Median ms of `fn` over `repeat` calls, after a few to warm up.
function time (fn, repeat) {
  for (let i = 0; i < 5; i++) fn()
  const times = []
  for (let i = 0; i < repeat; i++) {
    const t0 = performance.now()
    fn()
    times.push(performance.now() - t0)
  }
  return median(times)
}

function preview (body) {
  const last = body.messages.at(-1).content
  return String(last).replace(/\s+/g, ' ').slice(0, 72)
}

export function run ({ repeat = 200, log = () => {} } = {}) {
  const g = graph()
  const planFor = planner(g)
  const largest = MODELS.reduce((a, b) => (modelTier(b) > modelTier(a) || (modelTier(b) === modelTier(a) && b.params > a.params) ? b : a))
  const always = cost(planFor(largest), largest)
  const rows = []
  for (const [lang, label, body] of PROMPTS) {
    const request = { kind: 'chat', body }
    const a = assessRequest(request)
    const assessMs = time(() => assessRequest(request), repeat)
    const choose = () => chooseModel(MODELS, assessRequest(request), planFor, { self: g.self, contextLength: CONTEXT })
    const choice = choose()
    if (!choice.ok) throw new Error(`auto found no model for "${preview(body)}": ${choice.reason}`)
    // The whole choice: rating it and planning every model it looked at.
    const autoMs = time(choose, Math.max(20, repeat >> 2))
    // The same choice for a request that got its label.
    const labelled = chooseModel(MODELS, { ...a, level: label }, planFor, { self: g.self, contextLength: CONTEXT })
    rows.push({
      lang,
      label,
      level: a.level,
      score: a.score,
      reasons: a.reasons,
      tokens: a.needs.tokens,
      text: preview(body),
      assessMs: round(assessMs, 4),
      autoMs: round(autoMs, 4),
      auto: { ...cost(choice.plan, choice.model), planned: choice.planned },
      labelled: cost(labelled.plan, labelled.model),
      largest: always
    })
  }

  const confusion = [0, 1, 2, 3].map((l) => [0, 1, 2, 3].map((r) => rows.filter((x) => x.label === l + 1 && x.level === r + 1).length))
  const share = (n) => round(n / rows.length, 3)
  const exact = rows.filter((r) => r.level === r.label).length
  const within = rows.filter((r) => Math.abs(r.level - r.label) <= 1).length
  const under = rows.filter((r) => r.level < r.label).length
  const over = rows.filter((r) => r.level > r.label).length
  const languages = {}
  for (const r of rows) languages[r.lang] = (languages[r.lang] || 0) + 1
  const english = rows.filter((r) => r.lang === 'en')
  const other = rows.filter((r) => r.lang !== 'en')
  const agreed = (list) => ({ prompts: list.length, exact: list.filter((r) => r.level === r.label).length, share: list.length ? round(list.filter((r) => r.level === r.label).length / list.length, 3) : null })

  const means = (list, key) => ({ msPerToken: round(mean(list.map((r) => r[key].msPerToken))), memoryGiB: round(mean(list.map((r) => r[key].memoryGiB))) })
  const byLevel = [1, 2, 3, 4].map((level) => {
    const list = rows.filter((r) => r.label === level)
    return {
      level,
      prompts: list.length,
      rated: [1, 2, 3, 4].map((l) => list.filter((r) => r.level === l).length),
      auto: means(list, 'auto'),
      labelled: means(list, 'labelled'),
      largest: { msPerToken: always.msPerToken, memoryGiB: always.memoryGiB }
    }
  })
  const models = {}
  for (const r of rows) models[r.auto.model] = (models[r.auto.model] || 0) + 1
  const autoMean = mean(rows.map((r) => r.auto.msPerToken))
  const autoMemory = mean(rows.map((r) => r.auto.memoryGiB))
  const labelledMean = mean(rows.map((r) => r.labelled.msPerToken))
  // A request rated below its label runs on a model smaller than it needs.
  const tooSmall = rows.filter((r) => r.auto.tier < r.label).length

  const result = {
    prompts: rows.length,
    languages,
    labels: Object.fromEntries([1, 2, 3, 4].map((l) => [l, rows.filter((r) => r.label === l).length])),
    agreement: {
      exact,
      exactShare: share(exact),
      withinOne: within,
      withinOneShare: share(within),
      under,
      over,
      confusion,
      english: agreed(english),
      other: agreed(other)
    },
    timing: {
      repeat,
      assessMs: { median: round(median(rows.map((r) => r.assessMs)), 4), p90: round(percentile(rows.map((r) => r.assessMs), 90), 4), max: round(Math.max(...rows.map((r) => r.assessMs)), 4) },
      autoMs: { median: round(median(rows.map((r) => r.autoMs)), 4), max: round(Math.max(...rows.map((r) => r.autoMs)), 4) }
    },
    mesh: {
      contextLength: CONTEXT,
      devices: DEVICES.map((d) => ({ ...d })),
      models: MODELS.map((m) => ({ id: m.id, name: m.name, params: m.params, tier: modelTier(m), bytes: m.bytes, memoryGiB: round(memoryNeed(m.plan, { contextLength: CONTEXT }).total / GiB, 2), on: DEVICES.filter((d) => d.models.includes(m.id)).map((d) => d.id) }))
    },
    routing: {
      auto: { msPerToken: round(autoMean), tokensPerSecond: round(1000 / autoMean, 1), memoryGiB: round(autoMemory), models, tooSmall },
      labelled: { msPerToken: round(labelledMean), tokensPerSecond: round(1000 / labelledMean, 1), memoryGiB: round(mean(rows.map((r) => r.labelled.memoryGiB))) },
      largest: { model: largest.id, executor: always.executor, msPerToken: always.msPerToken, tokensPerSecond: round(1000 / always.msPerToken, 1), memoryGiB: always.memoryGiB },
      byLevel
    },
    rows,
    note: 'Labels follow the rubric in bench/routing.js and were written before assessRequest() was run on the set. The mesh is made up: its speeds are the scheduler\'s estimates (memory bandwidth over the bytes a token reads, plus the round trip spread over a reply), not measurements.'
  }
  log(`  ${rows.length} prompts: ${exact} rated as labelled, ${within} within one level, ${under} lower, ${over} higher`)
  log(`  auto: ${result.routing.auto.msPerToken} ms per token and ${result.routing.auto.memoryGiB} GiB on average (${result.routing.labelled.msPerToken} ms with the labels); the largest model: ${always.msPerToken} ms and ${always.memoryGiB} GiB`)
  return result
}

// One line: agreement, speed of the rating, and what 'auto' saves.
export function summarize (r) {
  const pct = (v) => `${Math.round(v * 100)}%`
  const a = r.agreement
  const { auto, labelled, largest } = r.routing
  return `${r.prompts} prompts in ${Object.keys(r.languages).length} languages: ${pct(a.exactShare)} rated as labelled (${pct(a.english.share)} of ${a.english.prompts} in English, ${pct(a.other.share)} of ${a.other.prompts} in the others), ${pct(a.withinOneShare)} within one level, ${a.under} lower and ${a.over} higher; ${r.timing.assessMs.median} ms a prompt (median, ${r.timing.assessMs.max} ms at most); on the made-up mesh 'auto' averaged ${auto.msPerToken} ms per token and ${auto.memoryGiB} GiB (${labelled.msPerToken} ms and ${labelled.memoryGiB} GiB with the labels) against ${largest.msPerToken} ms and ${largest.memoryGiB} GiB for the largest model`
}

if (isMain(import.meta.url)) {
  const opts = args()
  const result = run({ repeat: Number(opts.repeat) || 200, log: (line) => console.error(line) })
  console.error(`routing: ${summarize(result)}`)
}
