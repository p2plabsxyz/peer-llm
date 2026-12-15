# Quality

Qwen3.5 0.8B (Q4_K_M) and Qwen3.5 4B (Q6_K), judged by Qwen3.5 4B (Q6_K). llama.cpp b12063, 8192-token context, on darwin-arm64 (Apple M5), 2026-12-15 (UTC). Each question asked 3 times of each model, as PeerSky's apps ask: temperature 0.7 and up to 2048 tokens for a chat, 0.6 and up to 4096 for an edit of a whole note (less for a part), thinking off, and for Qwen3.5 top_p 0.8, top_k 20, min_p 0 and presence penalty 1.5 for a chat, 0 for an edit. 28 minutes in all.

| Area | Questions | Qwen3.5 0.8B | Qwen3.5 4B |
| --- | --- | --- | --- |
| Plain questions | 17 | 17/51 (33%) | 42/51 (82%) |
| Web search | 6 | 18/18 (100%) | 18/18 (100%) |
| Pictures | 7 | not run | 19/21 (90%) |
| Edits | 13 | 25/39 (64%) | 37/39 (95%) |
| Memory in a chat | 5 | 9/15 (60%) | 15/15 (100%) |
| All | 48 | 69/123 (56%), 7 not run | 131/144 (91%) |

A cell counts the runs that passed: the code checks, then every point the judge was asked. A model that reads no pictures does not run the picture questions. See docs/benchmarks.md for how to read it.

## Edits by path

How P2PMD 1.1.1 sends an edit: a new title with the note to write it from, a heading or a part of the note alone, or, when the ask does not say which part, the whole note (bench/quality/edits.js).

| Path | Questions | Qwen3.5 0.8B | Qwen3.5 4B |
| --- | --- | --- | --- |
| New title | 2 | 6/6 (100%) | 6/6 (100%) |
| Heading | 2 | 4/6 (67%) | 6/6 (100%) |
| Part | 3 | 7/9 (78%) | 9/9 (100%) |
| Whole note (fallback) | 6 | 8/18 (44%) | 16/18 (89%) |

## Failed

### Qwen3.5 0.8B

- `plain-en-sky` 1/3. Run 1, judge: no to: Nothing it says is false.. "Sunlight contains visible light across all wavelengths; shorter wavelengths (blue) scatter off the atmosphere's molecules much more effectively than longer wave..."
- `plain-mr-explain` 0/3. Run 1, judge: no to: It explains that plants use sunlight, water and carbon dioxide to make their food, and give off oxygen.. "मोडफॉन्टमध्ये 'प्राकृतिक ऊर्जा' आणि 'रोगी' यांचे अर्थ आहे. **प्रकाश प्रक्रिया (Photosynthesis)** हे एक खूप प्रचलित मानले जाते. हा **पणू** (Plant), **अल्गा**, आण..."
- `plain-mr-capital` 0/3. Run 1, says: does not say "मुंबई" or "Mumbai". "नोदलेली माहिती नैसर्गिक नाही. महाराष्ट्रचा मुख्य राजधानी **पटना** आहे."
- `plain-mr-water` 0/3. Run 1, says: does not say "100". "राहून जाणारा पाण्याचे तापमान **१०४° F** (३६.१°C) आहे."
- `plain-hi-water` 1/3. Run 1, judge: no to: It says water boils at 100 degrees Celsius.. "हालाँकि जैविक भौगोलिक तथ्यों के अनुसार पानी की गंदाई (boiling point) लगभग 100 डिग्री सेल्सियस पर है, लेकिन यह तापमान अंतरराष्ट्रीय मानक कोशिश के आधार पर स्थिर र..."
- `plain-hi-animal` 0/3. Run 1, says: does not say "बाघ" or "टाइगर". "हमारे बड़े देश भारत के लिए **लक्ष्मी** (Lakshmi) नाम का सबसे विशाल और प्रसिद्ध पशु है, जिसे 'लक्ष्मीपूत' कहा जाता है। इसकी आंखें पर चढ़ी हुई त्वचा और उसके ऊपर क..."
- `plain-hi-explain` 0/3. Run 1, judge: no to: It explains that plants use sunlight, water and carbon dioxide to make their food, and give off oxygen.. "**प्रकाश संश्लेषण (Photosynthesis)** एक ज्ञान का नाम है जो कहता है कि जैविक पौधे और कुछ अन्य जीव, जैसे कीर्तनिका (plants), हल्के शमशे (algae) और बैक्टीरिया, को ..."
- `plain-es-planet` 2/3. Run 2, says: does not say /j[uú]piter/i. "El Sol, que orbita la Tierra, es el planeta más grande del sistema solar."
- `plain-de-water` 2/3. Run 1, judge: no to: It says the chemical formula of water is H2O.. "Es gibt keine "chemische Formel" für Wasser, da es ein Stoff mit einer einfachen chemischen Gleichung ist, die nicht als eine einzelne Formel wie H₂O definiert ..."
- `plain-pt-ocean` 1/3. Run 1, judge: no to: It says the largest ocean is the Pacific.. "O Pacífico não é um oceano "muito grande" no sentido global, mas a América do Sul (incluindo a costa de Australia) é frequentemente citada como tendo as maiores..."
- `plain-ar-capital` 0/3. Run 1, says: does not say "القاهرة". "المصير، مصر"
- `plain-bn-sun` 0/3. Run 1, says: does not say "পূর্ব". "উন্মুক্ত সূর্য মিনিটের মধ্যে একটি নির্দিষ্ট সময় বা ঘরে থেকে আসবে না, তাই এটি একটি ভিডিও বা কালারির মাধ্যমে দেখা যাবে, যাতে আপনি বসে থাকেন। তবে সাধারণত তারা ৫-৬..."
- `plain-ta-rainbow` 0/3. Run 1, says: does not say "7" or "ஏழு". "என்னும் நாள் (Monday) வானவில்லில் **5 அடிப்படையாக** நிறங்கள் உள்ளன: 1. **நீர்ப்புறம் (Blue)** 2. **கொடக்களின் பகுதியைக் காட்டிய சிறந்த நிறம் (Silver/Grey)** 3. ..."
- `plain-ja-fuji` 1/3. Run 1, says: does not say "3776". "約3740m です。"
- `edits-heading-sun` 1/3 (heading). Run 1, edit: changed nothing. "# Garden plans ☀️"
- `edits-part-typo` 2/3 (part). Run 1, edit: kept 6 of 7 lines; line 9 is "Go for a long walk by the river.", wanted "". "Sunday Go for a long walk by the river. Cook dinner for our friends."
- `edits-part-bold` 2/3 (part). Run 1, edit: kept 2 of 3 lines; line 1 is "Make the word "urgent" bold.", wanted "Call the plumber today, it is **urgent**.". "Make the word "urgent" bold. Call the plumber today, it is **urgent**."
- `edits-title` 0/3 (whole note). Run 1, edit: changed nothing. "# Trip to the hills We leave on Friday at seven in the morning. The bus takes about four hours. ## Packing - Warm jacket - Water bottle - Rain cover"
- `edits-cat` 0/3 (whole note). Run 1, edit: kept 2 of 3 lines; line 3 is "...ere turning orange. A small dog chased the ducks b...", wanted "...ere turning orange. 🐱 A small dog chased the ducks...". "# Sunday We walked to the park after lunch. The trees were turning orange. A small dog chased the ducks by the pond. We sat on the bench until it got cold. On t..."
- `edits-sun` 0/3 (whole note). Run 1, edit: kept 5 of 5 lines; line 1 is "# Garden plans", wanted "# Garden plans ☀". "# Garden plans This spring we want to grow more of our own food. The bed by the fence gets sun all morning, so it will hold tomatoes, beans and a row of peppers..."
- `edits-bold` 2/3 (whole note). Run 1, edit: kept 2 of 3 lines; line 1 is "Make the word "urgent" in the first line bold.", wanted "Call the plumber today, it is **urgent**.". "Make the word "urgent" in the first line bold. Call the plumber today, **urgent**. The kitchen tap has been leaking since Monday. Ask about the price before he ..."
- `memory-city` 2/3. Run 1, judge: no to: It says the person lives in Pune.. "Ah, I need to clarify something important about my identity and location! **I am an AI language model developed by Tongyi Lab.** My primary function is to assis..."
- `memory-spanish` 2/3. Run 3, judge: no to: It says the capital of Japan is Tokyo (Tokio in Spanish).. "El capital de Japón es **Tokio** (en japonés: Tokio). Este país tiene una historia rica y diversa, desde sus antiguas colonias japonesas hasta su desarrollo com..."
- `memory-flat` 0/3. Run 1, says: does not say "402". "You can't determine your specific flat number just from this conversation! My knowledge base does not have access to your personal address, private records, or ..."
- `memory-hi-city` 2/3. Run 2, judge: no to: It says the person lives in Nashik.. "आर्या (Aryan), आपका नाम आर्या है। मैंने आपके बारे में कुछ तथ्यों के साथ बातचीत किया: * **नाम:** आर्या (Aryan) - एक प्रसिद्ध भारतीय संस्कृत नाम, जो अक्सर गौरव और..."

### Qwen3.5 4B

- `plain-mr-capital` 0/3. Run 1, says: does not say "मुंबई" or "Mumbai". "महाराष्ट्राची राजधानी पुणे आहे."
- `plain-mr-water` 1/3. Run 1, judge: no to: Nothing it says is false.. "२०२६च्या १४ डिसेंबर या मंगळवारी पाण्याचे तापमान १०० अंश सेल्सिअस (२१२ फॅरनहाइट) असताना ते उकळते."
- `plain-hi-animal` 0/3. Run 1, says: does not say "बाघ" or "टाइगर". "भारत का राष्ट्रीय पशु तितली (Butterfly) नहीं, बल्कि **सियार (Dog)** नहीं, असल में भारत का राष्ट्रीय पशु **गो (Cow)** माना जाता है जो कृषि और सांस्कृतिक महत्व के..."
- `plain-ta-rainbow` 2/3. Run 1, says: does not say "7" or "ஏழு". "வானவில்லைப் பார்க்கும் போது பொதுவாக இரண்டு நிறங்களே தெரியும், அதாவது நீலம் மற்றும் சிவப்பு."
- `pictures-blue-squares` 1/3. Run 2, number: says 3. "3"
- `edits-cat` 1/3 (whole note). Run 1, edit: kept 2 of 3 lines; line 3 is "...ere turning orange. A small dog chased the ducks b...", wanted "...ere turning orange. 🐱 A small dog chased the ducks...". "# Sunday We walked to the park after lunch. The trees were turning orange. A small dog chased the ducks by the pond. We sat on the bench until it got cold. 🐱 On..."

## Judge replies that were not yes or no

None.
