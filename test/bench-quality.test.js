// bench/quality: the questions, the code checks that grade their answers,
// P2PMD's edit paths, the pictures drawn for them, the apps' sampling and
// the tables a run writes. No model: what a run asks a model is in
// bench/quality/index.js.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { QUESTIONS, AREAS, turnsOf } from '../bench/quality/questions.js'
import { plainText, says, saysNot, number, firstNumber, answerNumber, language, inLanguage, looped, noLoop, citedNumbers, givenSources, cites, editCheck, edited, newTitle, noteLines, judgeReply } from '../bench/quality/checks.js'
import { PATHS, EDITOR, editMessages, editTokens, placeEdit } from '../bench/quality/edits.js'
import { draw, png, COLORS } from '../bench/quality/pictures.js'
import { withAppSampling, modelFiles, projectorFor, judgeMessages, excerpt, markdown, summarize, CHAT, EDIT, QWEN } from '../bench/quality/index.js'
import { BENCHMARKS, OPTIONAL } from '../bench/run.js'
import { pictureSize } from '../lib/body.js'
import { withSources } from '../lib/web/index.js'

const passes = (check, answer) => assert.equal(check.test(answer).ok, true, check.test(answer).why)
const fails = (check, answer, why) => {
  const result = check.test(answer)
  assert.equal(result.ok, false)
  if (why) assert.match(result.why, why)
}

// A PNG's pixels, three bytes each, for the pictures drawn here: no filters.
function pixels (bytes) {
  let at = 8
  let width = 0
  let height = 0
  const data = []
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString('latin1', at + 4, at + 8)
    const body = bytes.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
    } else if (type === 'IDAT') {
      data.push(body)
    }
    at += 12 + length
  }
  const rows = inflateSync(Buffer.concat(data))
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    assert.equal(rows[y * (width * 3 + 1)], 0, 'no filter')
    rows.copy(rgb, y * width * 3, y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1))
  }
  return { width, height, at: (x, y) => [...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)], rgb }
}

// Shapes that touch count as one.
function blobs ({ width, height, at }) {
  const seen = new Uint8Array(width * height)
  const white = (x, y) => at(x, y).every((v, i) => v === COLORS.white[i])
  let count = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (seen[y * width + x] || white(x, y)) continue
      count++
      const stack = [[x, y]]
      seen[y * width + x] = 1
      while (stack.length) {
        const [cx, cy] = stack.pop()
        for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height || seen[ny * width + nx] || white(nx, ny)) continue
          seen[ny * width + nx] = 1
          stack.push([nx, ny])
        }
      }
    }
  }
  return count
}

test('about fifty questions, each with an area, an ask and something to grade it by', () => {
  assert.ok(QUESTIONS.length >= 40 && QUESTIONS.length <= 60, `${QUESTIONS.length} questions`)
  assert.equal(new Set(QUESTIONS.map((q) => q.id)).size, QUESTIONS.length, 'ids are unique')
  for (const area of AREAS) {
    assert.ok(QUESTIONS.some((q) => q.area === area), area)
    assert.equal(QUESTIONS.filter((q) => q.area === area && q.quick).length, 1, `one quick question in ${area}`)
  }
  for (const q of QUESTIONS) {
    assert.ok(q.id.startsWith(q.area + '-'), q.id)
    assert.ok(turnsOf(q).every((t) => typeof t === 'string' && t.length > 0), q.id)
    assert.ok(q.checks.length + q.points.length > 0, `${q.id} is graded`)
    for (const check of q.checks) assert.ok(typeof check.name === 'string' && typeof check.test === 'function', q.id)
    if (q.area === 'edits') assert.ok(typeof q.note === 'string' && PATHS.includes(q.path) && q.checks.some((c) => c.name === 'edit' || c.name === 'title'), q.id)
    if (q.area === 'pictures') assert.ok(q.picture, q.id)
    if (q.area === 'memory') assert.ok(q.checks.length && q.points.length, `${q.id}: code checks the fact, the judge that it is the answer`)
  }
  // A web question with an answer cites what it read; the one with none
  // is judged on saying so.
  assert.ok(QUESTIONS.filter((q) => q.area === 'web' && q.id !== 'web-none').every((q) => q.checks.some((c) => c.name === 'sources')))
  // Marathi and Hindi, and the Marathi question as it was asked in AI Chat.
  assert.deepEqual(turnsOf(QUESTIONS.find((q) => q.id === 'plain-mr-explain')), ['What is photosynthesis?', 'explain in marathi'])
  assert.ok(QUESTIONS.some((q) => q.id.startsWith('plain-hi-')))
})

test('no question or note names a product or a real web address', () => {
  const text = JSON.stringify(QUESTIONS.map((q) => [turnsOf(q), q.note || '', q.points]))
  assert.doesNotMatch(text, /https?:\/\/|www\.|\.com\b/)
})

test('every edit is a real change, which its check takes and the unchanged note fails', () => {
  for (const q of QUESTIONS.filter((q) => q.area === 'edits')) {
    const result = q.checks[0].test({ text: '', note: q.note })
    assert.equal(result.ok, false, `${q.id}: the note as it was`)
    assert.match(result.why, q.path === 'title' ? /not a title/ : /changed nothing/, q.id)
  }
  const cat = QUESTIONS.find((q) => q.id === 'edits-cat')
  assert.equal(cat.checks[0].test({ text: cat.note.replace('orange. A', 'orange. \u{1F408}\u200D\u2B1B A') }).ok, true, 'the black cat is a cat')
  assert.equal(cat.checks[0].test({ text: cat.note.replace('cold.', 'cold. 🐱') }).ok, false, 'after the wrong sentence')
})

test('each edit goes as P2PMD 1.1.1 sends it: its path, its part and the apps\' prompts', () => {
  const heading = /^ {0,3}#{1,6}\s/m
  for (const q of QUESTIONS.filter((q) => q.area === 'edits')) {
    if (q.path === 'title') assert.ok(!heading.test(q.note) && q.part === undefined, `${q.id}: a note with no heading`)
    if (q.path === 'note') assert.equal(q.part, undefined, q.id)
    if (q.path === 'heading' || q.path === 'part') assert.equal(q.note.split(q.part).length, 2, `${q.id}: its part is in its note once`)
    if (q.path === 'heading') assert.match(q.part, /^#{1,6} [^\n]+$/, `${q.id}: one heading line`)
    if (q.select) {
      // A selection goes as its whole lines.
      const at = q.note.indexOf(q.select)
      const end = q.note.indexOf('\n', at + q.select.length)
      assert.equal(q.part, q.note.slice(q.note.lastIndexOf('\n', at - 1) + 1, end === -1 ? undefined : end).trim(), q.id)
    } else if (q.path === 'part') {
      assert.match(q.part, /^#{1,6} /, `${q.id}: a section, from its heading`)
    }
  }
  const q = (id) => QUESTIONS.find((x) => x.id === id)
  const sent = (id) => editMessages(q(id)).map((m) => m.content)
  assert.deepEqual(sent('edits-new-title'), ['You are a document editor. Write a title for the note below, as the user asks. Return ONLY the title, on one line. Do not add explanations.', `Edit instruction: Add a title.\n\nNote:\n${q('edits-new-title').note}`])
  assert.deepEqual(sent('edits-heading-sun'), ["You are a document editor. Apply the user's edit instruction to the heading below, which is a heading of a note. Return ONLY the new heading line. Do not add explanations.", 'Edit instruction: Add a sun emoji at the end of the title.\n\nHeading:\n# Garden plans'])
  assert.deepEqual(sent('edits-part-list'), ["You are a document editor. Apply the user's edit instruction to the part of a note below. Return ONLY the complete updated part. Do not add explanations, commentary, or any text outside it.", 'Edit instruction: Add "Snacks" to the Packing list.\n\nPart of the note:\n## Packing\n\n- Warm jacket\n- Water bottle\n- Rain cover'])
  assert.deepEqual(sent('edits-cat'), [EDITOR, `Edit instruction: Add a cat emoji after the second sentence.\n\nDocument:\n${q('edits-cat').note}`])
  assert.equal(editMessages(q('edits-cat'))[0].role, 'system')
  // As much as P2PMD lets the model write.
  assert.deepEqual(['edits-new-title', 'edits-heading-sun', 'edits-part-list', 'edits-cat'].map((id) => editTokens(q(id))), [700, 707, 727, 4096])
})

test('an answer goes into the note as P2PMD puts it in', () => {
  const note = '# Week\n\n## Sunday\n\nGo for a walk.\nCook for our freinds.\n'
  const part = '## Sunday\n\nGo for a walk.\nCook for our freinds.'
  const want = note.replace('freinds', 'friends')
  const fixed = 'Go for a walk.\nCook for our friends.'
  assert.equal(placeEdit({ path: 'part', note, part }, '## Sunday\n\n' + fixed), want)
  assert.equal(placeEdit({ path: 'part', note, part }, fixed), want, 'its heading back')
  assert.equal(placeEdit({ path: 'part', note, part }, 'Sunday\n\n' + fixed), want, 'its heading with its marks')
  assert.equal(placeEdit({ path: 'part', note, part }, '```markdown\n## Sunday\n\n' + fixed + '\n```'), want, 'out of its fence')
  assert.equal(placeEdit({ path: 'note', note }, '```\n' + want + '```\n'), want)
  assert.match(placeEdit({ path: 'note', note }, '```text\n' + want + '```'), /\n```text\n/, 'a fence of another kind stays')
  assert.equal(placeEdit({ path: 'heading', note, part: '# Week' }, 'Week ☀'), note.replace('# Week', '# Week ☀'))
  assert.equal(placeEdit({ path: 'heading', note, part: '# Week' }, '## Week\nMore words'), note.replace('# Week', '## Week'), 'its first line, with its own marks')
  const plain = 'Call the plumber.\nThe tap leaks.\n'
  assert.equal(placeEdit({ path: 'title', note: plain }, 'Leaking tap\nMore'), '# Leaking tap\n\n' + plain)
  assert.equal(placeEdit({ path: 'title', note: plain }, '## Leaking tap'), '# Leaking tap\n\n' + plain)
  assert.equal(placeEdit({ path: 'part', note, part }, '  \n'), note, 'an empty answer changes nothing')
  assert.throws(() => placeEdit({ path: 'part', note, part: 'Not there' }, 'x'), /part as it is in its note/)
})

test('a new title: a few words on top about the note, and the rest as it was', () => {
  const plain = 'Call the plumber today.\nThe kitchen tap leaks.\n'
  const check = newTitle(plain, /plumb|tap/i)
  passes(check, { text: 'Leaking tap', note: '# Leaking kitchen tap\n\n' + plain })
  passes(check, { text: '', note: '# Call the plumber today\n\n' + plain })
  fails(check, { text: '', note: plain }, /line 1 is "Call the plumber today\.", not a title/)
  fails(check, { text: '', note: '# Today is Monday 2026-12-14\n\n' + plain }, /has the date/)
  fails(check, { text: '', note: '# Plumber visit, December 2026\n\n' + plain }, /has the date/)
  fails(check, { text: '', note: '# My notes\n\n' + plain }, /does not say what the note is about/)
  fails(check, { text: '', note: '# Plumber\n\n' + plain.replace('today', 'now') }, /changed more than the title/)
  fails(check, { text: '', note: '# Plumber\n' + plain }, /changed more than the title/)
  fails(check, { text: '', note: `# ${'tap '.repeat(13)}\n\n${plain}` }, /a title of 13 words/)
})

test('a picture question takes the answer however it is put, and not the wrong one', () => {
  const grade = (id, text) => QUESTIONS.find((q) => q.id === id).checks.every((c) => c.test({ text }).ok)
  assert.equal(grade('pictures-no-cat', 'No.'), true)
  assert.equal(grade('pictures-no-cat', 'There is no cat in this picture.'), true)
  assert.equal(grade('pictures-no-cat', 'Yes, there is a cat.'), false)
  assert.equal(grade('pictures-no-cat', 'Yes.'), false)
  assert.equal(grade('pictures-top', 'Red'), true)
  assert.equal(grade('pictures-top', 'Blue'), false)
  assert.equal(grade('pictures-square-color', 'Green.'), true)
  assert.equal(grade('pictures-shape', 'Triangle'), true)
  assert.equal(grade('pictures-number', '47'), true)
  assert.equal(grade('pictures-number', '41'), false)
})

test('every picture is shapes apart from each other, inside the picture', () => {
  for (const q of QUESTIONS.filter((q) => q.picture)) {
    const bytes = draw(q.picture)
    assert.deepEqual(pictureSize(bytes), { width: q.picture.width, height: q.picture.height }, q.id)
    const shapes = q.picture.shapes.filter((s) => s.shape !== 'digits')
    if (shapes.length === q.picture.shapes.length) assert.equal(blobs(pixels(bytes)), shapes.length, q.id)
    for (const s of shapes) {
      const reach = s.r ?? s.size / 2 * 1.2
      assert.ok(s.x - reach >= 0 && s.y - reach >= 0 && s.x + reach <= q.picture.width && s.y + reach <= q.picture.height, `${q.id}: a ${s.shape} inside`)
    }
  }
})

test('a picture has its colors where its shapes are, white elsewhere', () => {
  const picture = pixels(draw({ width: 100, height: 60, shapes: [{ shape: 'circle', color: 'red', x: 20, y: 30, r: 10 }, { shape: 'square', color: 'blue', x: 50, y: 30, size: 16 }, { shape: 'triangle', color: 'green', x: 80, y: 32, size: 24 }] }))
  assert.deepEqual(picture.at(20, 30), COLORS.red)
  assert.deepEqual(picture.at(50, 30), COLORS.blue)
  assert.deepEqual(picture.at(80, 32), COLORS.green)
  assert.deepEqual(picture.at(2, 2), COLORS.white)
  assert.deepEqual(picture.at(20, 45), COLORS.white, 'below the circle')
  assert.equal(blobs(picture), 3)
  const digits = pixels(draw({ width: 40, height: 30, shapes: [{ shape: 'digits', color: 'black', text: '1', x: 10, y: 5, scale: 2 }] }))
  assert.deepEqual(digits.at(10 + 2 * 2, 5), COLORS.black, 'the top of the 1')
  assert.deepEqual(digits.at(10, 5), COLORS.white)
  assert.deepEqual(pictureSize(png(16, 16, Buffer.alloc(16 * 16 * 3))), { width: 16, height: 16 })
})

test('a picture spec it cannot draw is refused', () => {
  assert.throws(() => draw({ width: 8, height: 8 }), /16 to 1024/)
  assert.throws(() => draw({ width: 64, height: 64, shapes: [{ shape: 'star', color: 'red', x: 1, y: 1 }] }), /No shape star/)
  assert.throws(() => draw({ width: 64, height: 64, shapes: [{ shape: 'circle', color: 'pink', x: 1, y: 1, r: 2 }] }), /No color pink/)
  assert.throws(() => draw({ width: 64, height: 64, shapes: [{ shape: 'circle', color: 'red', x: 1, y: 1 }] }), /needs r/)
  assert.throws(() => draw({ width: 64, height: 64, shapes: [{ shape: 'digits', color: 'red', x: 1, y: 1, text: '4a' }] }), /digits/)
})

test('numbers read the same in every script and grouping', () => {
  assert.equal(plainText('३,७७६ मीटर'), '3776 मीटर')
  assert.equal(plainText('৩৬৫ দিন'), '365 দিন')
  assert.equal(plainText('٣٬٧٧٦'), '3776')
  assert.equal(plainText('３７７６メートル'), '3776メートル')
  assert.equal(plainText('8 848 m and 1, 234'), '8848 m and 1, 234')
})

test('says: a word, a number or a pattern, and a number only whole', () => {
  passes(says('Mumbai', 'मुंबई'), { text: 'महाराष्ट्राची राजधानी मुंबई आहे.' })
  passes(says('100'), { text: 'पानी १०० डिग्री सेल्सियस पर उबलता है।' })
  passes(says(/j[uú]piter/i), { text: 'Júpiter es el planeta más grande.' })
  passes(says('3776'), { text: '富士山の高さは3,776メートルです。' })
  fails(says('100'), { text: 'It boils at 1000 degrees.' }, /does not say "100"/)
  fails(says('Pune'), { text: 'You live in Mumbai.' })
  passes(saysNot('blue'), { text: 'Red.' })
  fails(saysNot('red', 'blue'), { text: 'Blue.' }, /says "blue"/)
})

test('number: the number an answer comes to, in digits or words', () => {
  assert.equal(firstNumber('There are three red circles.'), 3)
  assert.equal(firstNumber('**4**'), 4)
  assert.equal(firstNumber('No number here.'), null)
  assert.equal(answerNumber('Top row: 2 red circles.\nBottom row: 1 red circle.\n\n**Total: 3**\n\nAnything else?'), 3)
  passes(number(3), { text: 'Three.' })
  passes(number(47), { text: 'The number is 47.' })
  passes(number(3), { text: 'Looking at the picture:\n- Top row: red, red, blue: 2 red circles\n- Bottom row: blue, a red square, red: 1 red circle\n\nThere are 3 red circles.' })
  fails(number(3), { text: 'There are 4 red circles and 3 blue ones.' }, /says 4/)
  fails(number(3), { text: 'Top row: 3 shapes.\nSo there are 4 red circles.' }, /says 4/)
  fails(number(3), { text: 'Some red circles.' }, /no number/)
})

test('language: the script, and the small words where two share one', () => {
  passes(language('en'), { text: 'The sky looks blue because the air scatters blue light more than red.' })
  passes(language('es'), { text: 'Júpiter es el planeta más grande del sistema solar.' })
  fails(language('es'), { text: 'Jupiter is the largest planet in the solar system.' }, /English/)
  passes(language('pt'), { text: 'O maior oceano do mundo é o Pacífico.' })
  fails(language('pt'), { text: 'El océano más grande es el Pacífico y es muy grande.' }, /Spanish/)
  passes(language('fr'), { text: 'Un hexagone a six côtés et six angles.' })
  passes(language('fr'), { text: 'Un hexagone a six côtés.' }, 'no small words to go by: the script is right')
  passes(language('de'), { text: 'Die chemische Formel von Wasser ist H2O.' })
  passes(language('mr'), { text: 'प्रकाशसंश्लेषण ही वनस्पतींची अन्न तयार करण्याची प्रक्रिया आहे आणि त्यात ऑक्सिजन बाहेर पडतो.' })
  fails(language('mr'), { text: 'प्रकाश संश्लेषण वह प्रक्रिया है जिसमें पौधे सूर्य के प्रकाश से भोजन बनाते हैं और ऑक्सीजन छोड़ते हैं।' }, /Hindi/)
  passes(language('hi'), { text: 'पानी 100 डिग्री सेल्सियस पर उबलता है।' })
  fails(language('hi'), { text: 'Water boils at 100 degrees Celsius.' }, /Hindi script/)
  passes(language('zh'), { text: '一年有365天，闰年有366天。' })
  fails(language('zh'), { text: '一年は365日です。' }, /kana/)
  passes(language('ja'), { text: '富士山の高さは3776メートルです。' })
  passes(language('ja'), { text: '約3740m です。' }, 'a unit joined to a number is no English')
  passes(language('zh'), { text: '水的化学式是H2O。' })
  fails(language('ja'), { text: '富士山高3776米。' }, /no kana/)
  passes(language('ar'), { text: 'عاصمة مصر هي القاهرة.' })
  passes(language('bn'), { text: 'সূর্য পূর্ব দিকে ওঠে।' })
  passes(language('ta'), { text: 'வானவில்லில் ஏழு நிறங்கள் உள்ளன.' })
  passes(language('ru'), { text: 'В Солнечной системе восемь планет.' })
  passes(language('ta'), { text: 'வானவில்லில் ஏழு (Seven) நிறங்கள் உள்ளன: சிவப்பு (Red), நீலம் (Blue), மஞ்சள் (Yellow/Gold).' }, 'English words in brackets')
  fails(language('ta'), { text: 'A rainbow has seven colors (ஏழு நிறங்கள்), from red to violet.' }, /Tamil script/)
  fails(language('ru'), { text: '' }, /no words/)
  assert.equal(inLanguage('See [1] at https://example.com and `code here`: H2O है।', 'hi').ok, false)
  assert.throws(() => language('xx'), /No language/)
})

test('a loop: a line said three times, a stretch again and again at the end, or the token limit', () => {
  const line = 'प्रकाशसंश्लेषण ही एक महत्त्वाची प्रक्रिया आहे.'
  assert.equal(looped('Water boils at 100 degrees Celsius at sea level.'), null)
  assert.match(looped(`${line}\n${line}\n${line}`), /3 times/)
  assert.match(looped(`Intro.\n- ${line}\n- ${line}\n- **${line}**`), /3 times/, 'list marks and bold do not hide it')
  assert.match(looped(`${line} ${line} ${line}`), /3 times/, 'sentences in one line')
  assert.match(looped('Start. ' + 'ना '.repeat(40)), /in a row/)
  assert.match(looped('A short answer.', { finish: 'length' }), /token limit/)
  assert.equal(looped('| a | b |\n| --- | --- |\n| same row here | same |\n| same row here | same |\n| same row here | same |'), null, 'table rows')
  assert.equal(looped('Yes. Yes. Yes.'), null, 'short ones may repeat')
  passes(noLoop(), { text: 'Fine.', finish: 'stop' })
  fails(noLoop(), { text: 'Fine.', finish: 'length' }, /token limit/)
})

test('citations: the numbers an answer cites, and only sources it read', () => {
  assert.deepEqual(citedNumbers('Everest is 8,849 m tall [1][3], or 29,032 ft [1, 2]. (Source: 4)'), [1, 3, 2, 4])
  assert.deepEqual(citedNumbers('No sources, and `a[1]` is code.'), [])
  passes(cites(), { text: 'It is 8,849 m [2].', given: [1, 2, 3] })
  fails(cites(), { text: 'It is 8,849 m.', given: [1, 2] }, /cites no source/)
  fails(cites(), { text: 'It is 8,849 m [7].', given: [1, 2] }, /\[7\]/)
})

test('the sources a model got with their text, from what web search sends it', () => {
  const sources = [
    { n: 1, title: 'Mount Everest', url: 'https://example.com/everest', text: 'Mount Everest is 8,849 m tall.' },
    { n: 2, title: 'Mountains', url: 'https://example.com/mountains', text: '' },
    { n: 3, title: '', url: 'https://example.com/height', text: 'Heights of mountains.' }
  ]
  const messages = withSources([{ role: 'user', content: 'How tall is Mount Everest?' }], sources)
  assert.deepEqual(givenSources(messages, sources.map(({ n, title, url }) => ({ n, title, url }))), [1, 3])
  assert.deepEqual(givenSources([{ role: 'user', content: 'Hi' }], sources), [])
})

test('an edit: only the asked part changed', () => {
  const note = '# Trip\n\nWe leave on Friday.\nThe bus takes four hours.\n'
  const want = note.replace('# Trip', '# ABC')
  passes(edited(note, want), { text: want })
  passes(edited(note, want), { text: '# ABC', note: want })
  passes(edited(note, want), { text: '\n' + want.replace('Friday.', 'Friday.   ') + '\n\n' })
  fails(edited(note, want), { text: note }, /changed nothing/)
  // As P2PMD once did: ABC came in, and the old title stayed.
  fails(edited(note, want), { text: '# ABC\n' + note }, /kept 3 of 3 lines; line 2 is "# Trip", wanted ""/)
  fails(edited(note, want), { text: '# ABC\n\nWe go on Friday.\nThe coach takes four hours.' }, /kept 0 of 3 lines/)
  fails(edited(note, want), { text: 'Here is the note:\n\n' + want }, /line 1 is "Here is the note:"/)
  // Where a long line parts from the one wanted.
  const day = 'We walked to the park after lunch. The trees were turning orange. A small dog chased the ducks.'
  fails(edited(day, day.replace('orange. A', 'orange. 🐱 A')), { text: day + ' 🐱' }, /kept 0 of 1 lines; line 1 is "\.\.\.ere turning orange\. A small dog chased the ducks\. \.\.\.", wanted "\.\.\.ere turning orange\. 🐱 A small dog/)
  assert.equal(editCheck('a ☀\uFE0F', 'a ☀', ['a ☀']).ok, true, 'with or without the variation selector')
  assert.deepEqual(noteLines('\n\nA  \r\nB\n\n'), ['A', 'B'])
  assert.throws(() => edited(note), /needs the note/)
})

test('the judge: yes or no, read strictly; anything else is unclear', () => {
  for (const reply of ['yes', 'Yes', 'Yes.', '**Yes**', ' "yes" ']) assert.equal(judgeReply(reply), true, reply)
  for (const reply of ['no', 'No.', '`No`']) assert.equal(judgeReply(reply), false, reply)
  for (const reply of ['Yes, it does.', 'Maybe', '', 'The answer is yes']) assert.equal(judgeReply(reply), null, reply)
  const [system, user] = judgeMessages({ question: 'How tall is Mount Everest?', answer: 'It is 8,849 m [1].', point: 'Every fact in the answer is stated in the search results.', sources: '[1] Everest\nIt is 8,849 m tall.' })
  assert.match(system.content, /yes or no/)
  assert.match(user.content, /search results the answer was written from:\n\[1\] Everest/)
  assert.match(user.content, /Is this true of the answer\? Every fact/)
  assert.doesNotMatch(judgeMessages({ question: 'Q', answer: 'A', point: 'P' })[1].content, /search results/)
})

test('sampling as the apps fill it in: Qwen3.5 gets its own where the request names none', () => {
  const qwen = { name: 'Qwen3.5 0.8B', arch: 'qwen35' }
  assert.deepEqual(withAppSampling({ ...CHAT, messages: [] }, qwen), { ...CHAT, messages: [], ...QWEN.answer })
  assert.equal(withAppSampling({ ...EDIT, messages: [] }, qwen).temperature, 0.6, 'what the request names wins')
  assert.equal(withAppSampling({ ...EDIT, messages: [] }, qwen).presence_penalty, 0, 'an edit runs with none, as P2PMD asks')
  assert.equal(withAppSampling({ ...EDIT, messages: [] }, qwen).top_k, 20)
  assert.equal(withAppSampling({ messages: [], chat_template_kwargs: { enable_thinking: true } }, qwen).temperature, 1.0)
  const zero = { messages: [], temperature: 0 }
  assert.equal(withAppSampling(zero, qwen), zero, 'temperature 0 runs as asked')
  const other = { messages: [], temperature: 0.7 }
  assert.equal(withAppSampling(other, { name: 'Llama 3.2 3B', arch: 'llama' }), other)
  assert.equal(withAppSampling({ messages: [] }, { name: 'Qwen3.6 27B' }).top_k, 20, 'by name when the header was not read')
})

test('the models and their vision projectors', async () => {
  assert.deepEqual(modelFiles('/m/a.gguf:/m/b.gguf::', ':'), ['/m/a.gguf', '/m/b.gguf'])
  assert.deepEqual(modelFiles('C:\\m\\a.gguf;C:\\m\\b.gguf', ';'), ['C:\\m\\a.gguf', 'C:\\m\\b.gguf'])
  assert.deepEqual(modelFiles(undefined), [])
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-quality-test-'))
  try {
    const at = async (folder, names) => {
      await fs.mkdir(path.join(dir, folder))
      for (const name of names) await fs.writeFile(path.join(dir, folder, name), '')
      return path.join(dir, folder, names[0])
    }
    assert.equal(await projectorFor(await at('one', ['Qwen3.5-4B-Q6_K.gguf', 'mmproj-F16.gguf'])), path.join(dir, 'one', 'mmproj-F16.gguf'))
    assert.equal(await projectorFor(await at('none', ['Qwen3.5-0.8B-Q4_K_M.gguf'])), null)
    assert.equal(await projectorFor(await at('two', ['Qwen3.5-4B-Q6_K.gguf', 'Qwen3.5-9B-Q4_K_M.gguf', 'mmproj-F16.gguf'])), null, 'it may be the other model\'s')
    assert.equal(await projectorFor(await at('split', ['Big-Q4_K_M-00001-of-00002.gguf', 'Big-Q4_K_M-00002-of-00002.gguf', 'mmproj-BF16.gguf'])), path.join(dir, 'split', 'mmproj-BF16.gguf'))
    assert.equal(await projectorFor(path.join(dir, 'gone', 'x.gguf')), null)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const RESULT = {
  date: '2026-12-14T10:00:00.000Z',
  machine: { platform: 'darwin-arm64', gpu: ['Apple M5'], llama: { build: 12063 } },
  contextLength: 8192,
  runs: 3,
  quick: false,
  settings: { chat: CHAT, edit: EDIT, qwen: QWEN.answer },
  judge: { name: 'Qwen3.5 4B', quant: 'Q6_K' },
  models: [{ label: 'Qwen3.5 0.8B', name: 'Qwen3.5 0.8B', quant: 'Q4_K_M', pictures: false }, { label: 'Qwen3.5 4B', name: 'Qwen3.5 4B', quant: 'Q6_K', pictures: true }],
  areas: {
    'Qwen3.5 0.8B': { plain: { questions: 2, notRun: 0, runs: 6, passed: 4 }, pictures: { questions: 1, notRun: 1, runs: 0, passed: 0 }, edits: { questions: 2, notRun: 0, runs: 6, passed: 2 } },
    'Qwen3.5 4B': { plain: { questions: 2, notRun: 0, runs: 6, passed: 6 }, pictures: { questions: 1, notRun: 0, runs: 3, passed: 2 }, edits: { questions: 2, notRun: 0, runs: 6, passed: 6 } }
  },
  paths: {
    'Qwen3.5 0.8B': { heading: { questions: 1, notRun: 0, runs: 3, passed: 2 }, note: { questions: 1, notRun: 0, runs: 3, passed: 0 } },
    'Qwen3.5 4B': { heading: { questions: 1, notRun: 0, runs: 3, passed: 3 }, note: { questions: 1, notRun: 0, runs: 3, passed: 3 } }
  },
  questions: [
    { id: 'plain-mr-explain', area: 'plain', models: { 'Qwen3.5 0.8B': { runs: 3, passed: 1, failed: [{ run: 1, check: 'no loop', why: 'ran to its token limit', excerpt: excerpt('प्रकाशसंश्लेषण ही एक प्रक्रिया आहे. '.repeat(20)) }, { run: 3, check: 'language', why: 'reads as Hindi', excerpt: 'x' }] }, 'Qwen3.5 4B': { runs: 3, passed: 3 } } },
    { id: 'pictures-red-circles', area: 'pictures', models: { 'Qwen3.5 0.8B': { notRun: 'it reads no pictures here' }, 'Qwen3.5 4B': { runs: 3, passed: 2, failed: [{ run: 2, check: 'number', why: 'says 4', excerpt: excerpt('There are 4 red circles, see /Users/someone/pictures/a.png') }] } } },
    { id: 'edits-heading-sun', area: 'edits', path: 'heading', models: { 'Qwen3.5 0.8B': { runs: 3, passed: 2, failed: [{ run: 3, check: 'edit', why: 'changed nothing', excerpt: '# Garden plans' }] }, 'Qwen3.5 4B': { runs: 3, passed: 3 } } },
    { id: 'edits-cat', area: 'edits', path: 'note', models: { 'Qwen3.5 0.8B': { runs: 3, passed: 0, failed: [{ run: 1, check: 'edit', why: 'changed nothing', excerpt: '# Sunday' }] }, 'Qwen3.5 4B': { runs: 3, passed: 3 } } }
  ],
  searches: [],
  unclear: [{ model: 'Qwen3.5 4B', id: 'plain-en-sky', run: 1, reply: 'Mostly' }],
  seconds: { total: 1500 }
}

test('quality.md: a pass rate per area and model, edits by path, then each failed question', () => {
  const md = markdown(RESULT)
  assert.match(md, /Qwen3\.5 0\.8B \(Q4_K_M\) and Qwen3\.5 4B \(Q6_K\), judged by Qwen3\.5 4B/)
  assert.match(md, /llama\.cpp b12063, 8192-token context, on darwin-arm64 \(Apple M5\), 2026-12-14/)
  assert.match(md, /min_p 0 and presence penalty 1\.5 for a chat, 0 for an edit\./)
  assert.match(md, /\| Plain questions \| 2 \| 4\/6 \(67%\) \| 6\/6 \(100%\) \|/)
  assert.match(md, /\| Pictures \| 1 \| not run \| 2\/3 \(67%\) \|/)
  assert.match(md, /\| Edits \| 2 \| 2\/6 \(33%\) \| 6\/6 \(100%\) \|/)
  assert.match(md, /\| All \| 5 \| 6\/12 \(50%\), 1 not run \| 14\/15 \(93%\) \|/)
  assert.match(md, /## Edits by path/)
  assert.match(md, /\| Heading \| 1 \| 2\/3 \(67%\) \| 3\/3 \(100%\) \|/)
  assert.match(md, /\| Whole note \(fallback\) \| 1 \| 0\/3 \(0%\) \| 3\/3 \(100%\) \|/)
  assert.match(md, /- `edits-cat` 0\/3 \(whole note\)\. Run 1, edit: changed nothing\./)
  assert.match(md, /- `plain-mr-explain` 1\/3\. Run 1, no loop: ran to its token limit\./)
  assert.match(md, /- `pictures-red-circles` 2\/3\. Run 2, number: says 4\./)
  assert.match(md, /Qwen3\.5 4B, `plain-en-sky` run 1: "Mostly"/)
  assert.doesNotMatch(md, /\/Users\//, 'no paths')
  for (const table of md.split('\n\n').filter((b) => b.startsWith('|'))) {
    const rows = table.trim().split('\n').map((r) => r.split(' | ').length)
    assert.ok(rows.every((n) => n === rows[0]), table)
  }
  assert.equal(summarize(RESULT), 'Qwen3.5 0.8B 50%, Qwen3.5 4B 93% of runs passed, 3 runs a question, judge Qwen3.5 4B')
})

test('an excerpt is one short line with no paths', () => {
  assert.equal(excerpt('A\n\nB   C'), 'A B C')
  assert.equal(excerpt('x'.repeat(200)).length, 163)
  assert.doesNotMatch(excerpt('read /Users/someone/notes/a.md'), /someone/)
})

test('the quality bench runs only when asked for by name', () => {
  assert.ok(OPTIONAL.includes('quality'))
  assert.ok(!BENCHMARKS.includes('quality'))
})
