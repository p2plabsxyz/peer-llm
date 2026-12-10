// A labelled dev set for lib/complexity.js, apart from the held-out prompts
// in bench/routing.js. Each label is the level a request should get by the
// rubric there, and was written before assessRequest() was run on the set:
//
//   1  a greeting or thanks; a one-line fact; yes or no; a conversion or a
//      sum; a short rewrite, spelling fix or translation of a phrase.
//   2  an everyday question that takes a paragraph; a short piece of
//      writing; a small function, query or command; one simple equation.
//   3  code with requirements, tests, a bug and its error, or a refactor;
//      analysis or a comparison of trade-offs; maths in several steps; a
//      long text to summarize or translate; a textbook proof; how a
//      mechanism works, failure cases included.
//   4  a proof past a textbook exercise; system design at scale with its
//      failure modes; long technical work under many constraints; a long
//      document checked against rules or analysed in depth.
//
// A textbook proof is an exercise from a first course: primes, irrational
// roots, parity, divisibility, a sum by induction. A theorem of analysis,
// algebra or graph theory is past one.
//
// English is a quarter of the set. Every other language PeerSky ships has
// each level, and Sanskrit has a few.

// [level, language, body]
export const user = (content) => ({ messages: [{ role: 'user', content }] })

// A conversation: the user first, then turns about.
const thread = (...contents) => ({ messages: contents.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) })

// Text of about n words, for long documents.
function words (n, sentence) {
  let out = ''
  while (out.split(/\s+/).length < n) out += sentence
  return out
}

const repeat = (sentence, times) => sentence.repeat(times)

const ENGLISH = [
  // 1: greetings, one-line facts, yes or no, conversions, short rewrites.
  [1, 'en', user('hey there')],
  [1, 'en', user('Thank you so much!')],
  [1, 'en', user('good night')],
  [1, 'en', user('ok cool')],
  [1, 'en', user('What is the boiling point of water in Fahrenheit?')],
  [1, 'en', user('Who painted the Mona Lisa?')],
  [1, 'en', user('When did the Berlin Wall fall?')],
  [1, 'en', user('What does HTTP stand for?')],
  [1, 'en', user('What does "ubiquitous" mean?')],
  [1, 'en', user('Is a tomato a fruit?')],
  [1, 'en', user('Does the moon have its own light?')],
  [1, 'en', user('Are spiders insects?')],
  [1, 'en', user('How many ounces are in a pound?')],
  [1, 'en', user('Convert 30 degrees Celsius to Fahrenheit.')],
  [1, 'en', user('What is 15% of 240?')],
  [1, 'en', user('What is the square root of 144?')],
  [1, 'en', user('Correct the spelling: recieve, seperate, definately')],
  [1, 'en', user("Translate 'where is the train station' into German.")],
  [1, 'en', user('How do you say "thank you" in Japanese?')],
  [1, 'en', user('Make this sound friendlier: Your order is delayed.')],
  [1, 'en', user('Shorten this: We would like to inform you that the meeting has been moved to Thursday.')],
  [1, 'en', thread('What is a good name for a goldfish?', 'How about Bubbles, Goldie or Captain Fin?', 'haha love it, thanks!')],

  // 2: everyday questions, short writing, small code, one simple equation.
  [2, 'en', user('Why do cats purr?')],
  [2, 'en', user('How does a refrigerator keep food cold?')],
  [2, 'en', user('What are some tips for staying focused while working from home?')],
  [2, 'en', user('Explain what inflation is to a teenager.')],
  [2, 'en', user('Explain how compound interest works with a simple example.')],
  [2, 'en', user('How can I get better at public speaking?')],
  [2, 'en', user('What happens if I miss a credit card payment?')],
  [2, 'en', user('Tell me about the history of the Eiffel Tower.')],
  [2, 'en', user('Write a birthday message for my grandmother, who is turning 90.')],
  [2, 'en', user('Write a short poem about the ocean at night.')],
  [2, 'en', user('Draft a polite text to my neighbour asking them to keep the noise down after 10pm.')],
  [2, 'en', user('Write a cover letter opening paragraph for a junior designer role.')],
  [2, 'en', user('Give me three ideas for a quick vegetarian dinner.')],
  [2, 'en', user('Write a JavaScript function that checks whether a string is a palindrome.')],
  [2, 'en', user('Write a SQL query that counts the orders of each customer.')],
  [2, 'en', user('Write a regex that matches US phone numbers like (555) 123-4567.')],
  [2, 'en', user('What is the git command to undo the last commit but keep the changes?')],
  [2, 'en', user('Give me a bash command that finds all files larger than 100 MB.')],
  [2, 'en', user('Solve 5x - 3 = 2x + 9')],
  [2, 'en', thread('I am going to Iceland in March for a week.', 'That sounds wonderful! March is a good time to see the northern lights, though the weather can change quickly.', 'What should I pack?')],

  // 3: code with requirements, bugs, refactors, analysis, maths in steps,
  // long texts, textbook proofs, mechanisms and how they fail.
  [3, 'en', user('My Flask app returns a 500 error when I submit the signup form. The log says:\n\nTraceback (most recent call last):\n  File "app.py", line 41, in signup\n    email = request.form["email"]\nKeyError: \'email\'\n\nWhat is wrong and how do I fix it?')],
  [3, 'en', user('Write a TypeScript debounce function. It should support a leading-edge option and a cancel() method, keep `this` and the arguments, and come with Jest tests.')],
  [3, 'en', user('Write a Python script that reads a CSV file, groups the rows by country and writes the totals to a new file, skipping rows with missing values.')],
  [3, 'en', user('Refactor this into smaller functions and remove the duplication:\n```python\ndef report(orders):\n    total = 0\n    for o in orders:\n        if o["status"] == "paid":\n            total += o["amount"] * 1.2\n    for o in orders:\n        if o["status"] == "refunded":\n            total -= o["amount"] * 1.2\n    print("Total:", round(total, 2))\n```')],
  [3, 'en', user('Why does my React component re-render infinitely when I call setState inside useEffect? How do I fix it?')],
  [3, 'en', thread('Write a function that returns the largest number in a list.', '```js\nfunction largest (list) {\n  return list.reduce((a, b) => (a > b ? a : b));\n}\n```', 'It throws "TypeError: Reduce of empty array with no initial value" when the list is empty. Fix it and add a test for that case.')],
  [3, 'en', user('What are the pros and cons of buying versus renting a home for someone who expects to move in three years?')],
  [3, 'en', user('Analyze the main causes of the 2008 financial crisis and how much each one contributed.')],
  [3, 'en', user('Should our team use REST or GraphQL for a mobile app backend? Weigh caching, versioning, tooling and the learning curve.')],
  [3, 'en', user('Compare Python and Go for building a high-traffic web API: performance, concurrency, ecosystem and hiring.')],
  [3, 'en', user('A tank fills through pipe A in 6 hours and through pipe B in 4 hours, and a drain empties it in 12 hours. If all three are open, how long does it take to fill the tank?')],
  [3, 'en', user('Find all real solutions of the system x + y = 7, x^2 + y^2 = 25.')],
  [3, 'en', user('A bag has 5 red, 4 blue and 3 green marbles. Two are drawn without replacement. What is the probability that they are different colours?')],
  [3, 'en', user('If I invest $10,000 at 5% interest compounded monthly and add $200 every month, how much will I have after 15 years?')],
  [3, 'en', user('Summarize this meeting transcript in a few bullet points and list the action items:\n\n' + words(1500, 'Priya said the launch slipped a week because the payment provider changed its API, and Tom agreed to update the checkout flow before Friday. '))],
  [3, 'en', user('Translate the following article into French:\n\n' + words(900, 'Cities across the region are planting more trees to cool their streets, and early measurements show summer temperatures dropping by up to two degrees in the greenest neighbourhoods. '))],
  [3, 'en', user('Prove that the square root of 3 is irrational.')],
  [3, 'en', user('Prove by induction that 1 + 2 + ... + n = n(n+1)/2 for every positive integer n.')],
  [3, 'en', user('How does DNS resolution work, from typing a URL to getting an IP address, and what happens when a resolver is down or returns a stale record?')],
  [3, 'en', user("Explain how a car's anti-lock braking system works and what happens if a wheel speed sensor fails.")],
  [3, 'en', user('Write a 1,500-word short story about a lighthouse keeper who finds a message in a bottle, with three distinct scenes and a twist ending.')],

  // 4: proofs past a textbook, design at scale, long work under many
  // constraints, long documents checked or analysed in depth.
  [4, 'en', user('Prove that there is no continuous function f from the real numbers to the real numbers such that f(f(x)) = -x for every x.')],
  [4, 'en', user('Prove that the sum of the reciprocals of the primes diverges.')],
  [4, 'en', user('Prove the Cauchy-Schwarz inequality for complex inner product spaces, derive the triangle inequality from it, and characterise exactly when equality holds.')],
  [4, 'en', user('Prove that every planar graph can be colored with five colors.')],
  [4, 'en', user('Prove that every bounded monotone sequence of real numbers converges, then use it to prove that the sequence (1 + 1/n)^n converges.')],
  [4, 'en', user('Prove that a connected graph has an Euler circuit if and only if every vertex has even degree.')],
  [4, 'en', user('Design a globally distributed payment ledger that processes 50,000 transactions per second with exactly-once semantics. Cover data partitioning, consensus, failover between regions, and how you reconcile balances after a network partition.')],
  [4, 'en', user('Architect a real-time multiplayer game backend for 2 million concurrent players. Explain matchmaking, state synchronization and cheat prevention, and what happens when a game server crashes in the middle of a match.')],
  [4, 'en', user('Design a distributed search engine for 5 billion documents with sub-100 ms queries. Explain indexing, sharding, replication and ranking, and what happens when a shard goes down during a reindex.')],
  [4, 'en', user('Implement a B-tree in C with insert, delete and range scan. Requirements:\n1. The order is set at compile time.\n2. No dynamic allocation after init; use a fixed node pool.\n3. Every operation must be O(log n).\n4. Duplicate keys must be supported.\n5. Include a test suite with at least 20 cases, including deletes that merge nodes at the root.\nExplain the invariants you maintain.')],
  [4, 'en', user('Write a lock-free multi-producer multi-consumer queue in C++20 using atomics. It must be ABA-safe, must not allocate on the hot path, must pass ThreadSanitizer, and must come with a benchmark against a mutex-based queue. Explain every memory ordering you choose.')],
  [4, 'en', user("Plan the migration of our monolith's user service to its own microservice with zero downtime. We have 40 million rows in PostgreSQL, 3,000 writes per second, a 99.99% SLA and no budget for a second database cluster. Give the step-by-step plan, the dual-write or change-data-capture strategy, the rollback plan and how you will verify the data is consistent.")],
  [4, 'en', user('Check this privacy policy against the GDPR and the CCPA. For every section, say whether it complies, quote the problem and suggest compliant wording.\n\n' + words(4000, 'We collect your name, email address, location and browsing history, and we may share them with partners for marketing without asking you first. '))],
  [4, 'en', user('Here is our incident postmortem. Analyse it in depth: find the root causes and the contributing factors, say which action items would not prevent a repeat, and point out what is missing.\n\n' + words(3000, 'At 02:14 the primary database ran out of disk space, the failover replica was six hours behind, and the on-call engineer restarted the cluster before taking a snapshot. '))],
  [4, 'en', thread('I am building a chat app for my startup.', 'Nice! What features does it need, and how many people do you expect to use it?', 'Design the whole backend so it scales to 10 million daily users across three regions, with end-to-end encryption, ordered messages and offline delivery. Explain the failure modes and how each one is handled.')]
]

const OTHERS = [
  // Spanish
  [1, 'es', user('Buenos días, ¿qué tal?')],
  [1, 'es', user('¿Cuál es la capital de Australia?')],
  [1, 'es', user('¿Cuántos centímetros tiene una pulgada?')],
  [1, 'es', user("¿Cómo se dice 'manzana' en inglés?")],
  [2, 'es', user('¿Por qué el cielo es azul?')],
  [2, 'es', user('¿Cómo funciona una vacuna?')],
  [2, 'es', user('Escribe un mensaje corto para felicitar a mi hermano por su nuevo trabajo.')],
  [2, 'es', user('Escribe una función en Python que cuente las vocales de una cadena.')],
  [3, 'es', user('Compara las ventajas y desventajas de estudiar medicina en España o en Alemania, teniendo en cuenta el coste, el idioma y las salidas laborales.')],
  [3, 'es', user('Resume este informe en cinco puntos:\n\n' + repeat('El ayuntamiento aprobó el presupuesto de este año con más gasto en transporte público, aunque la oposición criticó la falta de inversión en vivienda. ', 40))],
  [3, 'es', thread('Escribe una función en JavaScript que devuelva el promedio de una lista de números.', '```js\nfunction promedio (lista) {\n  return lista.reduce((a, b) => a + b) / lista.length;\n}\n```', 'Con una lista vacía da este error: TypeError: Reduce of empty array with no initial value. Arréglalo y añade pruebas para ese caso.')],
  [3, 'es', user('Demuestra que la suma de dos números impares es siempre par.')],
  [4, 'es', user('Diseña la arquitectura de una plataforma de streaming de vídeo para 5 millones de usuarios simultáneos. Explica el almacenamiento, la CDN, la replicación entre regiones y qué pasa cuando falla un centro de datos.')],

  // French
  [1, 'fr', user('Merci beaucoup !')],
  [1, 'fr', user('Quelle est la hauteur de la tour Eiffel ?')],
  [1, 'fr', user('Traduis « bonne nuit » en italien.')],
  [1, 'fr', user('Est-ce que les pingouins vivent au pôle Nord ?')],
  [2, 'fr', user('Explique-moi comment fonctionne une pompe à chaleur.')],
  [2, 'fr', user('Pourquoi les feuilles changent-elles de couleur en automne ?')],
  [2, 'fr', user('Écris un petit poème sur la pluie à Paris.')],
  [2, 'fr', user("Résous l'équation 3x + 5 = 20.")],
  [3, 'fr', user('Mon script Python plante avec cette erreur, peux-tu la corriger ?\n\nTraceback (most recent call last):\n  File "main.py", line 7, in <module>\n    print(total / count)\nZeroDivisionError: division by zero')],
  [3, 'fr', user('Analyse les avantages et les inconvénients du télétravail pour une petite entreprise.')],
  [4, 'fr', user('Conçois un système de messagerie distribué capable de traiter un million de messages par seconde, avec réplication entre plusieurs centres de données. Explique les modes de défaillance et comment garantir l’ordre des messages.')],
  [4, 'fr', user('Démontre que tout groupe fini d’ordre premier est cyclique, puis que tout groupe d’ordre p² est abélien.')],
  [4, 'fr', thread('Je lance une application de covoiturage.', 'Bonne idée ! Combien d’utilisateurs prévois-tu au départ ?', 'Conçois toute l’architecture pour qu’elle tienne 2 millions d’utilisateurs par jour sur trois régions, avec haute disponibilité. Explique les modes de défaillance et comment chacun est géré.')],

  // German
  [1, 'de', user('Hallo, wie geht es dir?')],
  [1, 'de', user('Wie viele Einwohner hat Berlin?')],
  [1, 'de', user('Wie viel sind 15 mal 12?')],
  [1, 'de', user('Korrigiere bitte die Rechtschreibung: Ich hab dass nicht gewust.')],
  [1, 'de', thread('Wie lange muss ein Ei kochen, damit es weich ist?', 'Etwa fünf bis sechs Minuten in kochendem Wasser.', 'Super, danke!')],
  [2, 'de', user('Warum ist Schlaf so wichtig für die Gesundheit?')],
  [2, 'de', user('Wie funktioniert eine Solaranlage?')],
  [2, 'de', user('Schreib eine kurze E-Mail an meinen Vermieter, dass die Heizung kaputt ist.')],
  [3, 'de', user('Vergleiche die Vor- und Nachteile von Wärmepumpen und Gasheizungen für ein altes Einfamilienhaus, mit Blick auf Kosten, Förderung und Lautstärke.')],
  [3, 'de', user('Schreibe eine Funktion in JavaScript, die eine Liste von Terminen nach Datum sortiert. Sie muss leere Einträge überspringen, ungültige Daten melden und mit Unit-Tests kommen.')],
  [4, 'de', user('Entwirf die Architektur für ein verteiltes Buchungssystem, das 20.000 Anfragen pro Sekunde verarbeitet. Erkläre Replikation, Konsistenz und Ausfallsicherheit, und was passiert, wenn ein Rechenzentrum ausfällt.')],
  [4, 'de', user('Beweise, dass jede stetige Funktion auf einem abgeschlossenen Intervall gleichmäßig stetig ist.')],
  [4, 'de', user('Prüfe diesen Vertrag auf Klauseln, die gegen die DSGVO verstoßen. Erkläre bei jeder, warum, und schlage eine rechtssichere Formulierung vor.\n\n' + repeat('Der Anbieter darf die Daten der Kunden ohne Einwilligung an Partner weitergeben und sie nach Vertragsende unbegrenzt speichern. ', 60))],

  // Portuguese (Brazil)
  [1, 'pt', user('Oi, tudo bem?')],
  [1, 'pt', user('Quem descobriu o Brasil?')],
  [1, 'pt', user('Quanto é 250 dividido por 5?')],
  [2, 'pt', user('Como funciona o sistema imunológico?')],
  [2, 'pt', user('Me dá umas dicas para economizar dinheiro no supermercado.')],
  [2, 'pt', user('Escreva um poema curto sobre o mar.')],
  [3, 'pt', user('Resolva passo a passo: um carro sai de São Paulo a 80 km/h e outro sai uma hora depois, a 100 km/h, na mesma direção. Depois de quanto tempo o segundo alcança o primeiro?')],
  [3, 'pt', user("Por que este código dá erro?\n```js\nconst lista = undefined\nconsole.log(lista.length)\n```\nTypeError: Cannot read properties of undefined (reading 'length')")],
  [4, 'pt', user('Projete um sistema de pagamentos distribuído para 10 milhões de usuários, com alta disponibilidade e tolerância a falhas. Explique a replicação, a consistência dos saldos e o que acontece quando uma região inteira cai.')],

  // Italian
  [1, 'it', user('Ciao! Grazie mille per l’aiuto.')],
  [1, 'it', user('Qual è la capitale del Canada?')],
  [1, 'it', user('Quanti grammi ci sono in una libbra?')],
  [2, 'it', user('Perché di notte il cielo è buio?')],
  [2, 'it', user('Come funziona il GPS?')],
  [2, 'it', user('Scrivi una breve email per disdire un appuntamento dal dentista.')],
  [3, 'it', user('Spiega passo dopo passo come calcolare la derivata di f(x) = x^3 · sin(x), poi trova i punti in cui la tangente è orizzontale nell’intervallo [0, π].')],
  [3, 'it', user('Riassumi questo articolo in tre punti:\n\n' + repeat('Il comune ha deciso di chiudere il centro storico alle auto nei fine settimana: i commercianti temono un calo delle vendite, mentre i residenti apprezzano l’aria più pulita. ', 40))],
  [4, 'it', user('Dimostra che uno spazio metrico è compatto se e solo se è completo e totalmente limitato.')],

  // Dutch
  [1, 'nl', user('Goedemorgen!')],
  [1, 'nl', user('Hoeveel is 7 keer 8?')],
  [1, 'nl', user('Is Amsterdam de hoofdstad van Nederland?')],
  [2, 'nl', user('Hoe werkt een warmtepomp?')],
  [2, 'nl', user('Schrijf een korte uitnodiging voor mijn verjaardagsfeest op zaterdag.')],
  [3, 'nl', user('Vergelijk de voor- en nadelen van een elektrische auto en een hybride voor iemand die 30.000 km per jaar rijdt.')],
  [3, 'nl', user('Waarom geeft deze functie een fout?\n```python\ndef gemiddelde(lijst):\n    return sum(lijst) / len(lijst)\n\nprint(gemiddelde([]))\n```\nZeroDivisionError: division by zero')],
  [4, 'nl', user('Ontwerp een schaalbaar systeem voor realtime locatie-updates van 500.000 bezorgers, met hoge beschikbaarheid. Leg uit hoe je de data verdeelt, wat er gebeurt als een server uitvalt en hoe je de vertraging laag houdt.')],

  // Polish
  [1, 'pl', user('Cześć!')],
  [1, 'pl', user('Jaka jest stolica Polski?')],
  [1, 'pl', user('Ile to jest 12 razy 12?')],
  [2, 'pl', user('Dlaczego koty mruczą?')],
  [2, 'pl', user('Jak działa kredyt hipoteczny?')],
  [2, 'pl', user('Napisz krótki wiersz o zimie.')],
  [3, 'pl', user('Porównaj zalety i wady pracy zdalnej i pracy w biurze dla zespołu programistów.')],
  [3, 'pl', user('Napisz w Pythonie funkcję, która sprawdza poprawność numeru PESEL. Musi obsługiwać błędne dane wejściowe i mieć testy jednostkowe.')],
  [4, 'pl', user('Zaprojektuj rozproszony system kolejkowania zadań, który obsłuży 100 000 zadań na sekundę. Opisz replikację, odporność na awarie i to, co się stanie, gdy padnie węzeł główny.')],

  // Russian
  [1, 'ru', user('Спасибо большое!')],
  [1, 'ru', user('Сколько будет 9 умножить на 7?')],
  [1, 'ru', user('Какая самая длинная река в мире?')],
  [1, 'ru', user('Переведи на английский: «Где находится вокзал?»')],
  [2, 'ru', user('Объясни, как работает фотосинтез.')],
  [2, 'ru', user('Напиши короткое поздравление с днём рождения для коллеги.')],
  [3, 'ru', user('Проанализируй плюсы и минусы перехода нашей компании на четырёхдневную рабочую неделю.')],
  [3, 'ru', user('Кратко перескажи этот текст:\n\n' + repeat('Городской совет утвердил новый план развития транспорта, который предусматривает строительство трёх линий трамвая и сокращение парковок в центре. ', 40))],
  [4, 'ru', user('Докажи, что любая непрерывная на отрезке функция достигает на нём своего наибольшего и наименьшего значения.')],
  [4, 'ru', user('Спроектируй распределённую систему хранения логов, которая принимает 2 миллиона событий в секунду. Опиши шардирование, репликацию, отказоустойчивость и что происходит при потере узла.')],

  // Ukrainian
  [1, 'uk', user('Привіт! Дякую за допомогу.')],
  [1, 'uk', user('Яка столиця Японії?')],
  [1, 'uk', user('Перепиши ввічливіше: Дай мені звіт.')],
  [2, 'uk', user('Чому взимку день коротший?')],
  [2, 'uk', user('Як працює вакцина?')],
  [2, 'uk', user('Напиши функцію на JavaScript, яка рахує суму чисел у масиві.')],
  [3, 'uk', user('Порівняй переваги та недоліки оренди і купівлі квартири в Києві.')],
  [3, 'uk', user('Розв’яжи крок за кроком систему рівнянь: 2x + 3y = 12 і x − y = 1.')],
  [4, 'uk', user('Спроектуй масштабовану систему онлайн-банкінгу для 3 мільйонів користувачів. Опиши реплікацію, узгодженість даних, відмовостійкість і що станеться, якщо впаде основний дата-центр.')],

  // Turkish
  [1, 'tr', user('Merhaba, nasılsın?')],
  [1, 'tr', user('Türkiye’nin başkenti neresidir?')],
  [1, 'tr', user('5 kilometre kaç mildir?')],
  [2, 'tr', user('Kediler neden mırlar?')],
  [2, 'tr', user('Güneş panelleri nasıl çalışır?')],
  [2, 'tr', user('Arkadaşıma doğum günü için kısa bir mesaj yaz.')],
  [3, 'tr', user('Python’da bir CSV dosyasını okuyup her şehir için ortalama sıcaklığı hesaplayan bir fonksiyon yaz. Eksik değerleri atlamalı, hatalı satırları raporlamalı ve birim testleri olmalı.')],
  [3, 'tr', user('Elektrikli araç ile benzinli aracın avantajlarını ve dezavantajlarını maliyet, bakım ve çevre açısından karşılaştır.')],
  [4, 'tr', user('Saniyede 100.000 sipariş işleyebilen dağıtık bir e-ticaret sistemi tasarla. Veritabanı bölümlemesini, replikasyonu, hata toleransını ve bir veri merkezi çöktüğünde ne olacağını açıkla.')],

  // Arabic
  [1, 'ar', user('مرحبا! شكرا جزيلا')],
  [1, 'ar', user('ما هي عاصمة مصر؟')],
  [1, 'ar', user('كم يساوي 8 ضرب 6؟')],
  [2, 'ar', user('لماذا نحتاج إلى النوم؟')],
  [2, 'ar', user('كيف تعمل اللقاحات؟')],
  [2, 'ar', user('اكتب رسالة قصيرة لصديقي أهنئه فيها بالنجاح.')],
  [2, 'ar', user('حل المعادلة 4x - 6 = 10')],
  [3, 'ar', user('قارن بين مزايا وعيوب الطاقة الشمسية وطاقة الرياح لمدينة ساحلية.')],
  [3, 'ar', user('لخص هذا النص في خمس نقاط:\n\n' + repeat('أعلنت وزارة التعليم عن خطة جديدة لتطوير المناهج تشمل زيادة ساعات العلوم والرياضيات وتدريب المعلمين على التقنيات الحديثة. ', 40))],
  [4, 'ar', user('صمم نظاما موزعا لحجز تذاكر الطيران يتحمل مليون مستخدم في وقت واحد. اشرح النسخ المتماثل والاتساق وما يحدث عند تعطل أحد الخوادم.')],

  // Persian
  [1, 'fa', user('سلام، ممنون از کمکت')],
  [1, 'fa', user('پایتخت ایران کجاست؟')],
  [1, 'fa', user('۲۵ ضربدر ۴ چند می‌شود؟')],
  [2, 'fa', user('چرا آسمان آبی است؟')],
  [2, 'fa', user('واکسن چگونه کار می‌کند؟')],
  [2, 'fa', user('یک شعر کوتاه درباره باران بنویس.')],
  [3, 'fa', user('مزایا و معایب دورکاری را برای یک شرکت کوچک تحلیل کن.')],
  [3, 'fa', user('این کد پایتون خطا می‌دهد، مشکل را پیدا کن و درستش کن:\n```python\nnumbers = [1, 2, 3]\nprint(numbers[3])\n```\nIndexError: list index out of range')],
  [4, 'fa', user('یک سیستم پیام‌رسان توزیع‌شده طراحی کن که ده میلیون کاربر همزمان را پشتیبانی کند. تکثیر داده، تحمل خطا و اتفاقی را که هنگام خرابی یک سرور می‌افتد توضیح بده.')],

  // Urdu
  [1, 'ur', user('السلام علیکم')],
  [1, 'ur', user('پاکستان کا دارالحکومت کیا ہے؟')],
  [1, 'ur', user('کیا وہیل مچھلی ہے؟')],
  [2, 'ur', user('آسمان نیلا کیوں ہوتا ہے؟')],
  [2, 'ur', user('ویکسین کیسے کام کرتی ہے؟')],
  [2, 'ur', user('میری امی کے لیے سالگرہ کا ایک مختصر پیغام لکھیں۔')],
  [3, 'ur', user('آن لائن تعلیم اور کلاس روم تعلیم کے فوائد اور نقصانات کا موازنہ کریں۔')],
  [3, 'ur', user('قدم بہ قدم حل کریں: ایک دکاندار نے 1200 روپے کی چیز 20 فیصد منافع پر بیچی، پھر خریدار نے اسے 10 فیصد نقصان پر بیچ دیا۔ آخری قیمت کیا ہے؟')],
  [4, 'ur', user('ایک تقسیم شدہ نظام ڈیزائن کریں جو فی سیکنڈ 50,000 ادائیگیاں سنبھال سکے۔ ریپلیکیشن، ڈیٹا کی مطابقت اور سرور فیل ہونے کی صورت میں کیا ہوگا، اس کی وضاحت کریں۔')],

  // Hindi
  [1, 'hi', user('नमस्ते, कैसे हो?')],
  [1, 'hi', user('भारत की राजधानी क्या है?')],
  [1, 'hi', user('25 और 17 का जोड़ कितना होता है?')],
  [2, 'hi', user('आसमान नीला क्यों होता है?')],
  [2, 'hi', user('टीका कैसे काम करता है?')],
  [2, 'hi', user('मेरे दोस्त के जन्मदिन के लिए एक छोटा संदेश लिखिए।')],
  [2, 'hi', thread('मैं अगले महीने गोवा जा रहा हूँ।', 'बहुत बढ़िया! गोवा में समुद्र तट, खाना और पुराने चर्च बहुत मशहूर हैं।', 'वहाँ घूमने के लिए कुछ अच्छी जगहें सुझाइए।')],
  [3, 'hi', user('शहर में किराए पर रहने और घर खरीदने के फायदे और नुकसान की तुलना कीजिए।')],
  [3, 'hi', user('इस कोड में बग ढूँढो और ठीक करो:\n```python\ndef average(nums):\n    return sum(nums) / len(nums)\nprint(average([]))\n```\nZeroDivisionError: division by zero')],
  [3, 'hi', user('इस लेख का सारांश पाँच बिंदुओं में लिखिए:\n\n' + repeat('सरकार ने ग्रामीण इलाकों में नए स्कूल खोलने की योजना की घोषणा की है, जिससे हज़ारों बच्चों को घर के पास पढ़ाई का मौका मिलेगा। ', 40))],
  [3, 'hi', user('सिद्ध कीजिए कि √2 एक अपरिमेय संख्या है।')],
  [4, 'hi', user('एक वितरित भुगतान प्रणाली डिज़ाइन कीजिए जो प्रति सेकंड एक लाख लेनदेन संभाल सके। प्रतिकृति, डेटा की संगति और सर्वर फेल होने पर क्या होगा, यह समझाइए।')],

  // Marathi
  [1, 'mr', user('नमस्कार! धन्यवाद.')],
  [1, 'mr', user('महाराष्ट्राची राजधानी कोणती आहे?')],
  [1, 'mr', user('एक किलो म्हणजे किती ग्रॅम?')],
  [2, 'mr', user('पावसाळ्यात आजार का वाढतात?')],
  [2, 'mr', user('लस कशी काम करते?')],
  [2, 'mr', user('माझ्या आईसाठी वाढदिवसाचा छोटा संदेश लिहा.')],
  [3, 'mr', user('शेती आणि नोकरी यांचे फायदे आणि तोटे यांची तुलना करा.')],
  [3, 'mr', user('या कोडमधील चूक शोधा आणि दुरुस्त करा:\n```js\nlet items = null;\nconsole.log(items.length);\n```\nTypeError: Cannot read properties of null')],
  [4, 'mr', user('दर सेकंदाला दहा हजार ऑर्डर हाताळू शकणारी वितरित प्रणाली डिझाइन करा. प्रतिकृती, डेटा सुसंगतता आणि सर्व्हर बंद पडल्यास काय होईल ते स्पष्ट करा.')],

  // Bengali
  [1, 'bn', user('নমস্কার! ধন্যবাদ।')],
  [1, 'bn', user('বাংলাদেশের রাজধানী কী?')],
  [1, 'bn', user('১০০ গ্রাম কত আউন্স?')],
  [2, 'bn', user('আকাশ নীল কেন?')],
  [2, 'bn', user('টিকা কীভাবে কাজ করে?')],
  [2, 'bn', user('আমার বন্ধুর জন্মদিনে একটা ছোট শুভেচ্ছা বার্তা লেখো।')],
  [3, 'bn', user('শহরে বাসা ভাড়া নেওয়া আর বাড়ি কেনার সুবিধা ও অসুবিধা তুলনা করো।')],
  [3, 'bn', user('ধাপে ধাপে সমাধান করো: একটি ট্রেন ঘণ্টায় 60 কিমি বেগে 3 ঘণ্টা চলে, তারপর ঘণ্টায় 80 কিমি বেগে 2 ঘণ্টা চলে। পুরো পথে গড় বেগ কত?')],
  [4, 'bn', user('প্রতি সেকেন্ডে এক লক্ষ অনুরোধ সামলাতে পারে এমন একটি বিতরণকৃত ক্যাশিং সিস্টেম ডিজাইন করো। রেপ্লিকেশন, ধারাবাহিকতা এবং একটি সার্ভার বন্ধ হলে কী হবে তা ব্যাখ্যা করো।')],

  // Chinese, simplified
  [1, 'zh-Hans', user('谢谢你！')],
  [1, 'zh-Hans', user('中国的首都是哪里？')],
  [1, 'zh-Hans', user('把“早上好”翻译成英文。')],
  [2, 'zh-Hans', user('为什么天空是蓝色的？')],
  [2, 'zh-Hans', user('疫苗是怎么起作用的？')],
  [2, 'zh-Hans', user('用Python写一个函数，判断一个数是不是质数。')],
  [3, 'zh-Hans', user('比较一下在北京租房和买房的优缺点，考虑价格、通勤和长期投资。')],
  [3, 'zh-Hans', user('请总结下面这篇文章的要点：\n\n' + repeat('市政府宣布明年将扩建地铁网络，新增三条线路，预计每天可多运送五十万名乘客，但部分居民担心施工带来的噪音。', 40))],
  [3, 'zh-Hans', thread('用JavaScript写一个函数，把数组里的重复元素去掉。', '```js\nfunction unique (list) {\n  return [...new Set(list)];\n}\n```', '现在让它也能按对象的 id 去重，加上错误处理和单元测试。')],
  [4, 'zh-Hans', user('设计一个分布式订单系统，每秒处理十万笔订单。说明数据分片、副本、一致性，以及机房故障时如何切换。')],
  [4, 'zh-Hans', user('证明：存在无穷多个形如 4k+3 的素数，并说明为什么同样的方法不能直接用于 4k+1 的情形。')],
  [4, 'zh-Hans', user('仔细审阅下面的劳动合同，逐条指出不符合《劳动法》的条款，说明理由并给出修改建议。\n\n' + repeat('员工须无条件接受公司安排的加班，且公司有权在不提前通知的情况下解除合同而无需支付任何补偿。', 80))],

  // Chinese, traditional
  [1, 'zh-Hant', user('你好！')],
  [1, 'zh-Hant', user('台灣最高的山是哪一座？')],
  [2, 'zh-Hant', user('請解釋一下颱風是怎麼形成的。')],
  [2, 'zh-Hant', user('幫我寫一封簡短的請假信給老師。')],
  [3, 'zh-Hant', user('請分析遠距工作對小型公司的優點和缺點。')],
  [3, 'zh-Hant', user('這段程式碼為什麼會出錯？請修正它。\n```python\nd = {"a": 1}\nprint(d["b"])\n```\nKeyError: \'b\'')],
  [4, 'zh-Hant', user('請設計一個可擴展的即時通訊系統，支援一千萬名同時在線的使用者。說明訊息複製、故障轉移，以及伺服器當機時會發生什麼。')],

  // Japanese
  [1, 'ja', user('おはようございます！')],
  [1, 'ja', user('富士山の高さは何メートルですか？')],
  [1, 'ja', user('「ありがとう」を英語に翻訳して。')],
  [2, 'ja', user('なぜ空は青いのですか？')],
  [2, 'ja', user('友達の誕生日に送る短いメッセージを書いてください。')],
  [2, 'ja', user('方程式 2x + 3 = 11 を解いてください。')],
  [2, 'ja', thread('来月、京都に三日間行きます。', 'いいですね！秋の京都は紅葉がとてもきれいです。', 'おすすめの観光スポットを教えてください。')],
  [3, 'ja', user('リモートワークとオフィス勤務のメリットとデメリットを比較してください。')],
  [3, 'ja', user('次のエラーを直してください。\n```js\nconst user = undefined;\nconsole.log(user.name);\n```\nTypeError: Cannot read properties of undefined (reading \'name\')')],
  [3, 'ja', user('素数が無限に存在することを証明してください。')],
  [4, 'ja', user('毎秒100万件のリクエストを処理できる分散キャッシュシステムを設計してください。レプリケーション、整合性、障害時のフェイルオーバーについて説明してください。')],

  // Korean
  [1, 'ko', user('안녕하세요!')],
  [1, 'ko', user('한국의 수도는 어디인가요?')],
  [1, 'ko', user('이 문장을 더 공손하게 바꿔 주세요: 내일까지 보내.')],
  [2, 'ko', user('하늘은 왜 파란가요?')],
  [2, 'ko', user('백신은 어떻게 작동하나요?')],
  [2, 'ko', user('파이썬으로 리스트를 뒤집는 함수를 작성해 주세요.')],
  [3, 'ko', user('전기차와 하이브리드차의 장단점을 비용, 유지보수, 환경 측면에서 비교해 주세요.')],
  [3, 'ko', user('다음 글을 다섯 줄로 요약해 주세요.\n\n' + repeat('시는 내년부터 도심에 자전거 전용 도로를 늘리고 공유 자전거를 두 배로 확대할 계획이라고 밝혔지만, 일부 상인들은 주차 공간이 줄어드는 것을 걱정하고 있다. ', 40))],
  [4, 'ko', user('초당 50만 건의 요청을 처리하는 분산 결제 시스템을 설계해 주세요. 복제, 일관성, 장애 조치, 그리고 데이터 센터 하나가 다운될 때 어떻게 되는지 설명해 주세요.')],
  [4, 'ko', user('모든 유한군에서 부분군의 위수가 군의 위수를 나눈다는 것을 증명하세요.')],

  // Thai
  [1, 'th', user('สวัสดีครับ')],
  [1, 'th', user('เมืองหลวงของประเทศไทยคืออะไร')],
  [1, 'th', user('1 ไมล์เท่ากับกี่กิโลเมตร')],
  [2, 'th', user('ทำไมท้องฟ้าถึงเป็นสีฟ้า')],
  [2, 'th', user('วัคซีนทำงานอย่างไร')],
  [2, 'th', user('ช่วยเขียนข้อความสั้นๆ อวยพรวันเกิดให้แม่หน่อย')],
  [3, 'th', user('เปรียบเทียบข้อดีและข้อเสียของการเช่าคอนโดกับการซื้อบ้านในกรุงเทพฯ')],
  [3, 'th', user('ช่วยแก้บั๊กในโค้ดนี้หน่อย\n```python\nitems = []\nprint(items[0])\n```\nIndexError: list index out of range')],
  [4, 'th', user('ออกแบบระบบแบบกระจายสำหรับแอปส่งอาหารที่รองรับผู้ใช้ห้าล้านคนพร้อมกัน อธิบายการทำสำเนาข้อมูล ความทนทานต่อความผิดพลาด และสิ่งที่เกิดขึ้นเมื่อเซิร์ฟเวอร์ล่ม')],

  // Vietnamese
  [1, 'vi', user('Xin chào! Cảm ơn bạn nhiều.')],
  [1, 'vi', user('Thủ đô của Việt Nam là gì?')],
  [1, 'vi', user('1 dặm bằng bao nhiêu km?')],
  [2, 'vi', user('Tại sao lá cây có màu xanh?')],
  [2, 'vi', user('Cầu vồng hình thành như thế nào?')],
  [2, 'vi', user('Viết một hàm Python để tính giai thừa của một số.')],
  [3, 'vi', user('So sánh ưu và nhược điểm của việc học đại học trong nước và đi du học.')],
  [3, 'vi', user('Giải từng bước: Một người gửi 100 triệu đồng vào ngân hàng với lãi suất 6% mỗi năm, lãi kép. Sau 5 năm người đó có bao nhiêu tiền?')],
  [4, 'vi', user('Thiết kế một hệ thống phân tán xử lý 200.000 giao dịch mỗi giây cho một sàn thương mại điện tử. Giải thích cách nhân bản dữ liệu, đảm bảo tính nhất quán và chuyện gì xảy ra khi một trung tâm dữ liệu gặp sự cố.')],

  // Indonesian
  [1, 'id', user('Halo, terima kasih!')],
  [1, 'id', user('Apa ibu kota Indonesia?')],
  [1, 'id', user('Apakah paus termasuk ikan?')],
  [2, 'id', user('Mengapa langit berwarna biru?')],
  [2, 'id', user('Bagaimana cara kerja vaksin?')],
  [2, 'id', user('Tuliskan pesan singkat untuk mengucapkan selamat ulang tahun kepada ibu saya.')],
  [3, 'id', user('Bandingkan kelebihan dan kekurangan kerja dari rumah dan kerja di kantor untuk tim kecil.')],
  [3, 'id', user('Ringkas artikel berikut menjadi lima poin:\n\n' + repeat('Pemerintah kota berencana menambah jalur bus listrik tahun depan untuk mengurangi kemacetan, tetapi sebagian warga khawatir tarifnya akan naik. ', 40))],
  [4, 'id', user('Rancang sistem terdistribusi untuk aplikasi ojek online yang melayani 5 juta pengguna per hari. Jelaskan replikasi data, toleransi kesalahan, dan apa yang terjadi jika satu server mati.')],

  // Sanskrit
  [1, 'sa', user('नमो नमः')],
  [1, 'sa', user('धन्यवादः')],
  [2, 'sa', user('आकाशः नीलः किमर्थं भवति?')],
  [3, 'sa', user('अस्य श्लोकस्य अर्थं विस्तरेण व्याख्याहि, तस्य व्याकरणं च विश्लेषय।\nकर्मण्येवाधिकारस्ते मा फलेषु कदाचन।\nमा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि॥')],
  [4, 'sa', user('सिद्धं कुरु यत् संवृते अन्तराले प्रत्येकं सततं फलनं समरूपेण सततं भवति।')]
]

export const DEV = [...ENGLISH, ...OTHERS]
