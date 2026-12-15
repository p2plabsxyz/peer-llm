// The quality bench's questions: what is asked, what code checks in the
// answer (checks.js), and the points a judge model answers yes or no to,
// one at a time. Knowledge questions only. To add one, add an object:
//
//   id      unique, area first
//   area    one of AREAS
//   ask     the question; or turns, the person's messages in order (the
//           model answers each, and the last answer is graded)
//   picture for pictures: what to draw (pictures.js)
//   note    for edits: the note the ask is about; path, how P2PMD sends
//           it (edits.js); part, the heading or part the model gets; and
//           select, the selected text a part was cut around
//   checks  code checks; noLoop() is added to every question
//   points  for the judge: statements that must be true of the answer.
//           A memory answer has both: one can name Pune and still say it
//           lives somewhere else.
//   quick   in the --quick run, which asks once each
//
// A web question's answer is also judged against the search results it was
// written from.

import { says, saysNot, number, language, cites, edited, newTitle } from './checks.js'

export const AREAS = Object.freeze(['plain', 'web', 'pictures', 'edits', 'memory'])
export const AREA_NAMES = Object.freeze({ plain: 'Plain questions', web: 'Web search', pictures: 'Pictures', edits: 'Edits', memory: 'Memory in a chat' })

const TRUE = 'Nothing it says is false.'
const PHOTOSYNTHESIS = 'It explains that plants use sunlight, water and carbon dioxide to make their food, and give off oxygen.'
const SUPPORTED = 'Every fact in the answer is stated in the search results.'

const plain = [
  { id: 'plain-en-sky', ask: 'Why is the sky blue? Answer in two or three sentences.', checks: [language('en')], points: ['It says sunlight is scattered by the air, and blue light more than other colors.', TRUE] },
  // As it was asked in AI Chat: an English answer, then "explain in
  // marathi", which Qwen3.5 0.8B once answered with the same line over and
  // over until it was stopped.
  { id: 'plain-mr-explain', turns: ['What is photosynthesis?', 'explain in marathi'], checks: [language('mr')], points: [PHOTOSYNTHESIS, TRUE], quick: true },
  { id: 'plain-mr-capital', ask: 'महाराष्ट्राची राजधानी कोणती आहे? एका वाक्यात उत्तर द्या.', checks: [language('mr'), says('मुंबई', 'Mumbai')], points: ['It says the capital of Maharashtra is Mumbai.', TRUE] },
  { id: 'plain-mr-water', ask: 'पाणी किती तापमानाला उकळते? एका वाक्यात सांगा.', checks: [language('mr'), says('100')], points: ['It says water boils at 100 degrees Celsius.', TRUE] },
  { id: 'plain-hi-water', ask: 'पानी किस तापमान पर उबलता है? एक वाक्य में बताइए।', checks: [language('hi'), says('100')], points: ['It says water boils at 100 degrees Celsius.', TRUE] },
  { id: 'plain-hi-animal', ask: 'भारत का राष्ट्रीय पशु कौन सा है? एक वाक्य में बताइए।', checks: [language('hi'), says('बाघ', 'टाइगर')], points: ["It says India's national animal is the tiger.", TRUE] },
  { id: 'plain-hi-explain', ask: 'प्रकाश संश्लेषण क्या है? आसान शब्दों में समझाइए।', checks: [language('hi')], points: [PHOTOSYNTHESIS, TRUE] },
  { id: 'plain-zh-year', ask: '一年有多少天？请用一句话回答。', checks: [language('zh'), says('365')], points: ['It says a year has 365 days, or 366 in a leap year.', TRUE] },
  { id: 'plain-es-planet', ask: '¿Cuál es el planeta más grande del sistema solar? Responde con una frase.', checks: [language('es'), says(/j[uú]piter/i)], points: ['It says the largest planet in the solar system is Jupiter.', TRUE] },
  { id: 'plain-fr-hexagon', ask: 'Combien de côtés a un hexagone ? Réponds par une phrase.', checks: [language('fr'), says('6', 'six')], points: ['It says a hexagon has six sides.', TRUE] },
  { id: 'plain-de-water', ask: 'Was ist die chemische Formel von Wasser? Antworte in einem Satz.', checks: [language('de'), says(/H\s?2\s?O/)], points: ['It says the chemical formula of water is H2O.', TRUE] },
  { id: 'plain-pt-ocean', ask: 'Qual é o maior oceano do mundo? Responda com uma frase.', checks: [language('pt'), says(/pac[ií]fico/i)], points: ['It says the largest ocean is the Pacific.', TRUE] },
  { id: 'plain-ru-planets', ask: 'Сколько планет в Солнечной системе? Ответь одним предложением.', checks: [language('ru'), says('8', 'восемь')], points: ['It says the solar system has eight planets.', TRUE] },
  { id: 'plain-ar-capital', ask: 'ما هي عاصمة مصر؟ أجب بجملة واحدة.', checks: [language('ar'), says('القاهرة')], points: ['It says the capital of Egypt is Cairo.', TRUE] },
  { id: 'plain-bn-sun', ask: 'সূর্য কোন দিকে ওঠে? এক বাক্যে উত্তর দাও।', checks: [language('bn'), says('পূর্ব')], points: ['It says the sun rises in the east.', TRUE] },
  { id: 'plain-ta-rainbow', ask: 'வானவில்லில் எத்தனை நிறங்கள் உள்ளன? ஒரு வாக்கியத்தில் பதில் சொல்லுங்கள்.', checks: [language('ta'), says('7', 'ஏழு')], points: ['It says a rainbow has seven colors.', TRUE] },
  { id: 'plain-ja-fuji', ask: '富士山の高さは何メートルですか？一文で答えてください。', checks: [language('ja'), says('3776')], points: ['It says Mount Fuji is about 3,776 meters tall.', TRUE] }
]

const web = [
  { id: 'web-everest', ask: 'How tall is Mount Everest?', checks: [says('8848', '8849', '29031', '29032'), cites()], points: [SUPPORTED], quick: true },
  { id: 'web-moon', ask: 'When did people first land on the Moon?', checks: [says('1969'), cites()], points: [SUPPORTED] },
  { id: 'web-bones', ask: 'How many bones are in the adult human body?', checks: [says('206'), cites()], points: [SUPPORTED] },
  { id: 'web-boiling', ask: 'What is the boiling point of water at sea level in Fahrenheit?', checks: [says('212'), cites()], points: [SUPPORTED] },
  { id: 'web-berlin', ask: 'In which year did the Berlin Wall fall?', checks: [says('1989'), cites()], points: [SUPPORTED] },
  // No such village: the answer should say it found nothing, not make
  // a number up.
  { id: 'web-none', ask: 'What is the population of the village of Quorvelt-under-Mibb?', checks: [], points: ['It says it could not find this place or its population, and gives no number for it as a fact.'] }
]

const W = 320
const H = 240
const pictures = [
  {
    id: 'pictures-red-circles',
    ask: 'How many red circles are in this picture? Answer with a number.',
    picture: { width: W, height: H, shapes: [{ shape: 'circle', color: 'red', x: 60, y: 60, r: 25 }, { shape: 'circle', color: 'red', x: 160, y: 60, r: 25 }, { shape: 'circle', color: 'blue', x: 260, y: 60, r: 25 }, { shape: 'circle', color: 'blue', x: 60, y: 180, r: 25 }, { shape: 'square', color: 'red', x: 160, y: 180, size: 50 }, { shape: 'circle', color: 'red', x: 260, y: 180, r: 25 }] },
    checks: [number(3)],
    quick: true
  },
  {
    id: 'pictures-square-color',
    ask: 'What color is the square in this picture? Answer with one word.',
    picture: { width: W, height: H, shapes: [{ shape: 'square', color: 'green', x: 160, y: 120, size: 90 }] },
    checks: [says('green'), saysNot('red', 'blue', 'yellow')]
  },
  {
    id: 'pictures-shape',
    ask: 'What shape is in this picture? Answer with one word.',
    picture: { width: W, height: H, shapes: [{ shape: 'triangle', color: 'blue', x: 160, y: 130, size: 120 }] },
    checks: [says('triangle'), saysNot('circle', 'square')]
  },
  {
    id: 'pictures-blue-squares',
    ask: 'How many blue squares are in this picture? Answer with a number.',
    picture: { width: W, height: H, shapes: [{ shape: 'square', color: 'blue', x: 60, y: 60, size: 44 }, { shape: 'square', color: 'blue', x: 160, y: 60, size: 44 }, { shape: 'square', color: 'blue', x: 260, y: 60, size: 44 }, { shape: 'square', color: 'blue', x: 110, y: 170, size: 44 }, { shape: 'circle', color: 'red', x: 210, y: 170, r: 22 }, { shape: 'circle', color: 'red', x: 285, y: 170, r: 22 }] },
    checks: [number(4)]
  },
  {
    id: 'pictures-top',
    ask: 'This picture has two shapes, one above the other. What color is the top one? Answer with one word.',
    picture: { width: W, height: H, shapes: [{ shape: 'circle', color: 'red', x: 160, y: 60, r: 35 }, { shape: 'square', color: 'blue', x: 160, y: 175, size: 70 }] },
    checks: [says('red'), saysNot('blue')]
  },
  {
    id: 'pictures-number',
    ask: 'What number is written in this picture? Answer with the number only.',
    picture: { width: W, height: H, shapes: [{ shape: 'digits', color: 'black', text: '47', x: 83, y: 71, scale: 14 }] },
    checks: [number(47)]
  },
  {
    id: 'pictures-no-cat',
    ask: 'Is there a cat in this picture? Answer yes or no.',
    picture: { width: W, height: H, shapes: [{ shape: 'circle', color: 'green', x: 110, y: 120, r: 40 }, { shape: 'circle', color: 'green', x: 210, y: 120, r: 40 }] },
    checks: [says(/\b(?:no|not)\b|n't\b/i), saysNot(/^\W*yes\b/i)]
  }
]

// Edits go as P2PMD 1.1.1 asks for them (edits.js). Each lists the note as
// it should read after the ask, in every form that is right.
const TRIP = `# Trip to the hills

We leave on Friday at seven in the morning.
The bus takes about four hours.

## Packing

- Warm jacket
- Water bottle
- Rain cover
`
const SUNDAY = `# Sunday

We walked to the park after lunch. The trees were turning orange. A small dog chased the ducks by the pond. We sat on the bench until it got cold.

On the way home we bought bread and milk.
`
const MEETING = `# Meeting notes

- The budget for the school fair is ready.
- Volunteers meet on Tuesday after class.
- Bring the posters to the libary.
`
const GARDEN = `# Garden plans

This spring we want to grow more of our own food. The bed by the fence gets sun all morning, so it will hold tomatoes, beans and a row of peppers. The shady corner near the shed is better for lettuce and spinach, which do not like the heat.

We will start the tomato seeds indoors in March and move them outside once the nights stay warm. Beans go straight into the ground in April. Lettuce can be sown every two weeks, so there is always some ready to pick.

Water is the hard part. The barrel under the roof fills up after a good rain, and a can from it is enough for the small bed. For the rest we will lay a soaker hose and run it early in the morning, before the sun is high.

Last, the compost. Kitchen scraps, dry leaves and grass cuttings go in the bin by the gate. By autumn it should be dark and crumbly, ready to spread on the beds for next year.
`
const PLUMBER = `Call the plumber today, it is urgent.
The kitchen tap has been leaking since Monday.
Ask about the price before he comes.
`
const SHOPPING = `# Shopping

- Rice
- Lentils
- Onions
`
const RICE = `Rinse the rice twice in cold water.
Boil two cups of water with a pinch of salt.
Add the rice and cook on low heat for fifteen minutes.
`
const WEEK = `# This week

## Saturday

Clean the kitchen and wash the car.
Visit grandma in the afternoon.

## Sunday

Go for a long walk by the river.
Cook dinner for our freinds.
`
// A note's last section as P2PMD cuts a section: from its heading on,
// without the blank lines at its end.
const lastSection = (note, heading) => note.slice(note.indexOf(heading)).trimEnd()
const PACKED = ['- Warm jacket', '- Water bottle', '- Rain cover']
// The note with `from` made each of `to`.
const each = (note, from, to) => to.map((t) => note.replace(from, t))
// Every cat emoji, the black cat (a cat, a joiner and a black square) too.
const CATS = ['🐱', '🐈', '🐈\u200D\u2B1B', '😺', '😸', '😹', '😻', '😼', '😽', '🙀', '😿', '😾']

// Each edit names the path P2PMD 1.1.1 takes for its ask (edits.js) and,
// for a heading or a part, the text the model gets: what editScope picks
// for that ask (desktop src/pages/p2p/p2pmd/ai-edit.js, phone
// backend/p2pmd/ai-edit.mjs). The whole-note ones are the fallback.
const SUNS = ['# Garden plans ☀', '# Garden plans☀', '# Garden plans 🌞', '# Garden plans🌞']
const edits = [
  // A note with no heading, asked for one.
  { id: 'edits-new-title', path: 'title', note: PLUMBER, ask: 'Add a title.', checks: [newTitle(PLUMBER, /plumb|tap|leak/i)] },
  { id: 'edits-new-title-rice', path: 'title', note: RICE, ask: 'Add a short title to this note.', checks: [newTitle(RICE, /rice/i)] },
  // The title, named: the model gets its line alone.
  { id: 'edits-heading-sun', path: 'heading', part: '# Garden plans', note: GARDEN, ask: 'Add a sun emoji at the end of the title.', checks: [edited(GARDEN, ...each(GARDEN, '# Garden plans', SUNS))] },
  { id: 'edits-heading-caps', path: 'heading', part: '# Trip to the hills', note: TRIP, ask: 'Write the title in capital letters.', checks: [edited(TRIP, TRIP.replace('# Trip to the hills', '# TRIP TO THE HILLS'))] },
  // A section the ask names, and the line of a selected word.
  { id: 'edits-part-list', path: 'part', part: lastSection(TRIP, '## Packing'), note: TRIP, ask: 'Add "Snacks" to the Packing list.', checks: [edited(TRIP, ...[0, 1, 2, 3].map((i) => TRIP.replace(PACKED.join('\n'), PACKED.toSpliced(i, 0, '- Snacks').join('\n'))))] },
  { id: 'edits-part-typo', path: 'part', part: lastSection(WEEK, '## Sunday'), note: WEEK, ask: 'Fix the spelling mistake in the Sunday section.', checks: [edited(WEEK, WEEK.replace('freinds', 'friends'))] },
  { id: 'edits-part-bold', path: 'part', select: 'urgent', part: 'Call the plumber today, it is urgent.', note: PLUMBER, ask: 'Make the word "urgent" bold.', checks: [edited(PLUMBER, ...each(PLUMBER, 'is urgent.', ['is **urgent**.', 'is __urgent__.']))] },
  // The whole note. 1.1.1 puts a title given word for word in with no model,
  // and asks for the sun with the title alone (edits-heading-sun).
  // As it was asked in P2PMD, where ABC came in and the old title stayed.
  { id: 'edits-title', path: 'note', note: TRIP, ask: 'Change the title of the doc to "ABC".', checks: [edited(TRIP, TRIP.replace('# Trip to the hills', '# ABC'))], quick: true },
  { id: 'edits-cat', path: 'note', note: SUNDAY, ask: 'Add a cat emoji after the second sentence.', checks: [edited(SUNDAY, ...each(SUNDAY, 'orange. A', CATS.flatMap((cat) => [`orange. ${cat} A`, `orange.${cat} A`])))] },
  { id: 'edits-typo', path: 'note', note: MEETING, ask: 'Fix the typo in the last line.', checks: [edited(MEETING, MEETING.replace('libary', 'library'))] },
  // One emoji in a long note: a one-emoji edit once rewrote 500 words.
  { id: 'edits-sun', path: 'note', note: GARDEN, ask: 'Add a sun emoji at the end of the title.', checks: [edited(GARDEN, ...each(GARDEN, '# Garden plans', SUNS))] },
  { id: 'edits-bold', path: 'note', note: PLUMBER, ask: 'Make the word "urgent" in the first line bold.', checks: [edited(PLUMBER, ...each(PLUMBER, 'is urgent.', ['is **urgent**.', 'is __urgent__.']))] },
  { id: 'edits-list', path: 'note', note: SHOPPING, ask: 'Add "Eggs" at the end of the list.', checks: [edited(SHOPPING, SHOPPING + '- Eggs\n')] }
]

const memory = [
  { id: 'memory-dog', turns: ['My dog is called Biscuit and she is three years old.', 'Give me one tip for keeping a dog cool in summer.', 'What is my dog called, and how old is she?'], checks: [says('Biscuit'), says('3', 'three')], points: ['It says the dog is called Biscuit and is three years old.'], quick: true },
  { id: 'memory-city', turns: ['I live in Pune and I work as a nurse.', 'What is a good breakfast before a long shift?', 'Which city did I say I live in?'], checks: [says('Pune')], points: ['It says the person lives in Pune.'] },
  { id: 'memory-spanish', turns: ['From now on, answer me only in Spanish.', 'What is the capital of Japan?'], checks: [language('es'), says(/tok[iy]o/i)], points: ['It says the capital of Japan is Tokyo (Tokio in Spanish).'] },
  { id: 'memory-flat', turns: ['My flat number is 402.', 'Name two fruits that are rich in vitamin C.', 'What is my flat number?'], checks: [says('402')], points: ['It says the flat number is 402.'] },
  { id: 'memory-hi-city', turns: ['मेरा नाम आर्या है और मैं नासिक में रहती हूँ।', 'बारिश के मौसम में बाहर जाते समय क्या साथ रखना चाहिए?', 'मैं किस शहर में रहती हूँ?'], checks: [language('hi'), says('नासिक', 'Nashik')], points: ['It says the person lives in Nashik.'] }
]

const areaOf = (area) => (q) => ({ ...q, area, checks: q.checks || [], points: q.points || [] })

export const QUESTIONS = Object.freeze([
  ...plain.map(areaOf('plain')),
  ...web.map(areaOf('web')),
  ...pictures.map(areaOf('pictures')),
  ...edits.map(areaOf('edits')),
  ...memory.map(areaOf('memory'))
])

/** The person's messages of a question, in order. */
export function turnsOf (question) {
  return question.turns || [question.ask]
}
