// Small talk is never searched, in any language lib/words has: a greeting,
// a thanks, a goodbye, "how are you", "what can you do", "ok". Questions
// for facts still are.
// A table of both, each asked every way an app asks: sent as a search (the
// globe on), with web search off (strict), and with a small model.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { webSearch, isSmallTalk, webNeed, needsNoWeb, asksForFacts, isQuestion, mayBeOutOfDate, DUCKDUCKGO_URL } from '../lib/web/index.js'

const WORDS = new URL('../lib/words/', import.meta.url)

const RESULTS = `<!DOCTYPE html><html><body><div id="links" class="results">
  <div class="result results_links results_links_deep web-result">
    <div class="links_main links_deep result__body">
      <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://facts.example.com/page">A page of facts</a></h2>
      <a class="result__snippet" href="https://facts.example.com/page">What the page says.</a>
    </div>
  </div>
</div></body></html>`

function network () {
  const calls = []
  async function fetchText (url) {
    calls.push(url)
    if (url === DUCKDUCKGO_URL) return { status: 200, url, type: 'text/html', text: RESULTS }
    return { status: 200, url, type: 'text/html', text: '<html><body><article><p>Facts.</p></article></body></html>' }
  }
  return { calls, fetchText }
}

// What people say that asks for nothing, by language.
const SMALL_TALK = {
  en: ['hi', 'Hello!', 'Hey there', 'good morning', 'Good evening!', 'thanks', 'Thank you so much!', 'thanks a lot :)', 'bye', 'Goodbye!', 'see you later', 'good night', 'how are you?', "what's up", 'ok', 'Okay, got it', 'cool', 'great, thanks!', 'no problem', 'sorry', 'lol', 'nice to meet you', 'hi, how are you?', 'ok thanks, bye', 'Hi! What can you do?', 'what can you help me with?', 'Can you help me?'],
  es: ['hola', 'Hola!', '¡Hola!', 'hola, buenos días', 'buenas tardes', 'buenas noches', 'gracias', '¡Muchas gracias!', 'adiós', 'hasta luego', '¿cómo estás?', '¿Qué tal?', 'vale', 'de acuerdo', 'de nada', 'perfecto, gracias', 'hola, ¿cómo estás?', '¿Qué puedes hacer?', 'hola, ¿en qué me puedes ayudar?'],
  pt: ['olá', 'oi', 'bom dia', 'boa noite', 'obrigado', 'muito obrigada!', 'tchau', 'até logo', 'tudo bem?', 'como vai?', 'beleza', 'de nada', 'valeu', 'O que você pode fazer?'],
  fr: ['bonjour', 'Salut !', 'bonsoir', 'bonne nuit', 'merci', 'Merci beaucoup !', 'au revoir', 'à bientôt', 'ça va ?', 'comment allez-vous ?', "d'accord", 'de rien', 'super, merci', "Qu'est-ce que tu peux faire ?"],
  de: ['hallo', 'Guten Morgen', 'guten Abend', 'gute Nacht', 'danke', 'Vielen Dank!', 'tschüss', 'auf Wiedersehen', "wie geht's?", 'wie geht es dir?', 'alles klar', 'in Ordnung', 'gern geschehen', 'moin', 'Was kannst du?'],
  it: ['ciao', 'buongiorno', 'buonasera', 'buonanotte', 'grazie', 'Grazie mille!', 'arrivederci', 'a presto', 'come stai?', 'come va?', 'va bene', 'prego', 'perfetto', 'Cosa puoi fare?'],
  nl: ['hallo', 'hoi', 'goedemorgen', 'goedenavond', 'bedankt', 'dank je wel!', 'doei', 'tot ziens', 'hoe gaat het?', 'oké', 'prima', 'graag gedaan', 'Wat kun je doen?'],
  sv: ['hej', 'hejsan', 'god morgon', 'god natt', 'tack', 'tack så mycket!', 'hej då', 'vi ses', 'hur mår du?', 'okej', 'bra', 'Vad kan du göra?'],
  pl: ['cześć', 'dzień dobry', 'dobry wieczór', 'dobranoc', 'dziękuję', 'dzięki!', 'do widzenia', 'na razie', 'jak się masz?', 'co słychać?', 'dobrze', 'nie ma za co', 'Co potrafisz?'],
  ru: ['привет', 'Здравствуйте!', 'доброе утро', 'добрый вечер', 'спокойной ночи', 'спасибо', 'Большое спасибо!', 'пока', 'до свидания', 'как дела?', 'хорошо', 'ладно', 'не за что', 'понятно', 'Что ты умеешь?'],
  uk: ['привіт', 'добрий день', 'добрий вечір', 'на добраніч', 'дякую', 'Дуже дякую!', 'бувай', 'до побачення', 'як справи?', 'добре', 'гаразд', 'нема за що', 'Що ти вмієш?'],
  tr: ['merhaba', 'selam', 'günaydın', 'İyi akşamlar', 'iyi geceler', 'teşekkürler', 'Teşekkür ederim!', 'hoşça kal', 'görüşürüz', 'nasılsın?', 'tamam', 'rica ederim', 'Neler yapabilirsin?'],
  id: ['halo', 'hai', 'selamat pagi', 'selamat malam', 'terima kasih', 'Makasih!', 'sampai jumpa', 'selamat tinggal', 'apa kabar?', 'oke', 'baik', 'sama-sama', 'Apa yang bisa kamu lakukan?'],
  vi: ['xin chào', 'chào bạn', 'chào buổi sáng', 'chúc ngủ ngon', 'cảm ơn', 'Cảm ơn nhiều!', 'tạm biệt', 'hẹn gặp lại', 'bạn khỏe không?', 'được rồi', 'không có gì', 'Bạn có thể làm gì?'],
  ar: ['مرحبا', 'السلام عليكم', 'صباح الخير', 'مساء الخير', 'تصبح على خير', 'شكرا', 'شكراً جزيلاً', 'مع السلامة', 'إلى اللقاء', 'كيف حالك؟', 'تمام', 'حسنا', 'عفوا', 'ماذا يمكنك أن تفعل؟'],
  fa: ['سلام', 'درود', 'صبح بخیر', 'شب بخیر', 'ممنون', 'خیلی ممنون!', 'خداحافظ', 'به امید دیدار', 'چطوری؟', 'باشه', 'خواهش می‌کنم', 'چه کاری از دستت برمیاد؟'],
  ur: ['السلام علیکم', 'آداب', 'صبح بخیر', 'شب بخیر', 'شکریہ', 'بہت شکریہ!', 'خدا حافظ', 'پھر ملیں گے', 'کیا حال ہے؟', 'ٹھیک ہے', 'آپ کیا کر سکتے ہیں؟'],
  hi: ['नमस्ते', 'नमस्कार', 'सुप्रभात', 'शुभ रात्रि', 'धन्यवाद', 'बहुत धन्यवाद!', 'शुक्रिया', 'अलविदा', 'फिर मिलेंगे', 'कैसे हो?', 'आप कैसे हैं?', 'ठीक है', 'namaste', 'shukriya', 'आप क्या कर सकते हैं?', 'tum kya kar sakte ho?'],
  mr: ['नमस्कार', 'सुप्रभात', 'शुभ रात्री', 'धन्यवाद', 'खूप धन्यवाद!', 'पुन्हा भेटू', 'कसे आहात?', 'ठीक आहे', 'छान', 'तुम्ही काय करू शकता?'],
  bn: ['নমস্কার', 'হ্যালো', 'শুভ সকাল', 'শুভ রাত্রি', 'ধন্যবাদ', 'অনেক ধন্যবাদ!', 'বিদায়', 'কেমন আছো?', 'ঠিক আছে', 'আপনি কী করতে পারেন?'],
  sa: ['नमो नमः', 'नमस्ते', 'सुप्रभातम्', 'धन्यवादः', 'पुनर्मिलामः', 'कथमस्ति भवान्?', 'अस्तु', 'त्वं किं कर्तुं शक्नोषि?'],
  zh: ['你好', '您好！', '早上好', '晚安', '谢谢', '谢谢你！', '非常感谢', '再见', '拜拜', '你好吗？', '好的', '没问题', '不客气', '你好，谢谢', '你能做什么？', '你好，你能做什么？'],
  ja: ['こんにちは', 'おはようございます', 'こんばんは', 'おやすみなさい', 'ありがとう', 'ありがとうございます！', 'さようなら', 'またね', 'お元気ですか？', 'わかりました', 'どういたしまして', 'あなたは何ができますか？'],
  ko: ['안녕', '안녕하세요', '좋은 아침', '안녕히 주무세요', '감사합니다', '고마워요!', '안녕히 가세요', '또 봐요', '잘 지내세요?', '알겠습니다', '좋아요', '너는 뭘 할 수 있어?'],
  th: ['สวัสดี', 'สวัสดีครับ', 'สวัสดีค่ะ', 'ราตรีสวัสดิ์', 'ขอบคุณ', 'ขอบคุณมากค่ะ', 'ลาก่อน', 'แล้วเจอกัน', 'สบายดีไหม', 'โอเค', 'ไม่เป็นไร', 'คุณทำอะไรได้บ้าง']
}

// Questions for facts, by language, each with the query a model writes.
const FACTS = {
  en: ['Who is the president of France?', 'What is the Whitlock conjecture?', 'tell me about Example Corp', 'is the example bridge still open?'],
  es: ['¿Quién es el presidente de Francia?', 'hola, ¿cuál es la capital de Australia?'],
  pt: ['Quem é o presidente do Brasil?'],
  fr: ['Qui est le président de la France ?', 'bonjour, quelle est la capitale du Japon ?'],
  de: ['Wer ist der Bundeskanzler von Deutschland?'],
  it: ['Chi è il presidente della Repubblica Italiana?'],
  nl: ['Wie is de koning van Nederland?'],
  sv: ['Vem är Sveriges statsminister?'],
  pl: ['Kto jest prezydentem Polski?'],
  ru: ['Кто президент Франции?'],
  uk: ['Хто президент України?'],
  tr: ['Türkiye’nin başkenti neresi?'],
  id: ['Siapa presiden Indonesia sekarang?'],
  vi: ['Ai là thủ tướng Việt Nam?'],
  ar: ['من هو رئيس فرنسا؟'],
  fa: ['رئیس جمهور فرانسه کیست؟'],
  ur: ['فرانس کا صدر کون ہے؟'],
  hi: ['फ्रांस के राष्ट्रपति कौन हैं?'],
  mr: ['फ्रान्सचे राष्ट्राध्यक्ष कोण आहेत?'],
  bn: ['ফ্রান্সের প্রেসিডেন্ট কে?'],
  zh: ['法国总统是谁？', '你好，法国的首都是哪里？'],
  ja: ['フランスの大統領は誰ですか？'],
  ko: ['프랑스 대통령은 누구입니까?'],
  th: ['ประธานาธิบดีฝรั่งเศสคือใคร?']
}

test('every language of lib/words has small talk, and the table has every language', () => {
  const langs = readdirSync(WORDS).filter((name) => /^[a-z]{2,3}\.json$/.test(name)).map((name) => name.slice(0, -5)).sort()
  assert.ok(langs.length >= 24)
  for (const lang of langs) {
    const file = JSON.parse(readFileSync(new URL(`${lang}.json`, WORDS), 'utf8'))
    assert.ok(Array.isArray(file.web?.smallTalk) && file.web.smallTalk.length > 0, `${lang}.json has no web.smallTalk`)
    assert.ok(SMALL_TALK[lang]?.length > 0, `no small talk for ${lang} in this test`)
    // Each word as a person types it is small talk: none holds a character
    // the reading drops.
    for (const word of [...file.web.smallTalk, ...(file.complexity?.greetings || [])]) assert.equal(isSmallTalk(word), true, `${lang}: ${word}`)
  }
})

test('small talk in any language is read as small talk, and as needing no web', () => {
  for (const [lang, list] of Object.entries(SMALL_TALK)) {
    for (const text of list) {
      const where = `${lang}: ${text}`
      assert.equal(isSmallTalk(text), true, where)
      assert.equal(webNeed(text), 'no', where)
      assert.equal(needsNoWeb(text), true, where)
      assert.equal(asksForFacts(text), false, where)
      assert.equal(isQuestion(text), false, where)
      assert.equal(mayBeOutOfDate(text), false, where)
    }
  }
})

test('small talk is never searched and never reaches a model: globe on, off, a small model, a model that says search', async () => {
  const { calls, fetchText } = network()
  let asked = 0
  // A model that would search for anything it is shown.
  const chat = async (messages) => { asked++; return String(messages.at(-1).content).replace(/^Question: /, '') }
  for (const [lang, list] of Object.entries(SMALL_TALK)) {
    for (const text of list) {
      for (const options of [{}, { small: true }, { strict: true }, { strict: true, small: true }]) {
        const messages = [{ role: 'user', content: text }]
        const out = await webSearch({ messages, chat, fetchText, ...options })
        assert.deepEqual(out, { searched: false, queries: [], sources: [], messages, reason: null }, `${lang}: ${text} ${JSON.stringify(options)}`)
      }
    }
  }
  assert.equal(asked, 0)
  assert.equal(calls.length, 0)
})

test('small talk after an answer is not searched either', async () => {
  const { calls, fetchText } = network()
  let asked = 0
  const chat = async () => { asked++; return 'cheetah top speed' }
  for (const text of ['gracias', 'merci !', 'ありがとう', 'ok, danke', '👍', 'شكرا']) {
    const messages = [{ role: 'user', content: 'How fast can a cheetah run?' }, { role: 'assistant', content: 'About 100 km/h.' }, { role: 'user', content: text }]
    assert.equal((await webSearch({ messages, chat, fetchText })).searched, false, text)
  }
  assert.equal(asked, 0)
  assert.equal(calls.length, 0)
})

test('a message with no letter or digit in it is never searched', async () => {
  const { calls, fetchText } = network()
  let asked = 0
  const chat = async () => { asked++; return 'thumbs up meaning' }
  for (const text of ['👍', '🙏🙏', '😊', '?', '...', ':)', '!!!', '❤️']) {
    assert.equal(isSmallTalk(text), true, text)
    assert.equal((await webSearch({ messages: [{ role: 'user', content: text }], chat, fetchText })).searched, false, text)
  }
  assert.equal(asked, 0)
  assert.equal(calls.length, 0)
})

test('a question for facts is still searched, in any language', async () => {
  for (const [lang, list] of Object.entries(FACTS)) {
    for (const text of list) {
      const where = `${lang}: ${text}`
      assert.equal(isSmallTalk(text), false, where)
      // The model writes a query: searched, with the question itself too.
      const one = network()
      const out = await webSearch({ messages: [{ role: 'user', content: text }], chat: async () => 'president of France', fetchText: one.fetchText })
      assert.equal(out.searched, true, where)
      assert.equal(out.queries[0], text.replace(/\s+/g, ' '), where)
      assert.equal(one.calls.filter((url) => url === DUCKDUCKGO_URL).length, 2, where)
      assert.equal(out.sources.length, 1, where)
      // A small model that says none would help is not taken at its word.
      const two = network()
      const small = await webSearch({ messages: [{ role: 'user', content: text }], chat: async () => 'NONE', fetchText: two.fetchText, small: true })
      assert.equal(small.searched, true, where)
    }
  }
  // In English its words alone search it, whatever the model says.
  for (const text of FACTS.en) {
    const { fetchText } = network()
    assert.equal((await webSearch({ messages: [{ role: 'user', content: text }], chat: async () => 'NONE', fetchText })).searched, true, text)
  }
})

test('words that only start like small talk, or name something, are not small talk', () => {
  for (const text of ['hola magazine', 'hi, how fast is a cheetah?', 'Hello world in Rust', 'thanks to whom do we owe the telephone?', 'okapi facts', 'ciao bella lyrics', 'bonjour tristesse author', 'gracias a la vida song', '你好，今天天气怎么样', 'weather', 'bitcoin', 'nice weather today', '2+2', 'yes', 'please', 'sí', '', 'what can you do with leftover rice?', 'what can it do?', 'can you help me find flights to Paris', '¿Qué puede hacer?', '你会什么语言']) {
    assert.equal(isSmallTalk(text), false, text)
  }
})

test('reading a long message as small talk takes no time', () => {
  const started = Date.now()
  for (const text of ['hola '.repeat(5000), 'ok '.repeat(20) + 'x', '你好'.repeat(4000), 'hi '.repeat(15) + '?', 'good '.repeat(15) + 'morning']) isSmallTalk(text)
  assert.ok(Date.now() - started < 500)
})
