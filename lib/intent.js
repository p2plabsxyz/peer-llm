// What a chat message asks to be made: a picture, audio, or neither. A text
// model can't make either, so an app can answer such an ask itself (or send
// it to a picture or voice model) instead of letting a text model try.
//
// Plain JavaScript with no dependencies, for Node, Bare and React Native.
// Only asks are caught, never questions about pictures or sound: "draw a
// cat" and "can you make a logo?" are asks; "describe this image", "how do I
// draw a cat?" and "write a song about rain" (lyrics are text) are not. A
// miss only means the model answers as usual, so the patterns stay narrow.
//
// The words are in lib/words/<language>.json ("make"); how an ask is put
// in each language stays here.

import * as WORDS from './words/make.js'
import * as MEMORY from './words/memory.js'

export const MAKE_KINDS = Object.freeze(['image', 'audio'])

// The start of a message, and of each sentence or clause in it, is where an
// ask begins. Longer messages are read only that far.
const MAX_TEXT = 1000
const CLAUSE = /[.!?;:\n,。！？；：，、।؟]+/u

// Word edges that hold in every script: marks (Hindi vowel signs) count as
// part of a word.
const B = '(?<![\\p{L}\\p{M}\\p{N}])'
const E = '(?![\\p{L}\\p{M}\\p{N}])'
const rx = (source) => new RegExp(source, 'u')
// A pattern made the first time it is needed, then kept: most messages need
// few of them.
const once = (source) => {
  let re = null
  return () => re || (re = rx(source()))
}

// Words that make a clause about code, a prompt or text art: the model
// writes those, so they are never asks for a picture or sound.
const TEXT_WORK = rx(B + '(?:' + WORDS.en.textWork + ')' + E)

// --- English ---

const EN = WORDS.en
const EN_LEAD = /^(?:(?:hey|hi|hello|ok|okay|now|so|and|also|then|please|pls|plz|kindly|just|quickly|go ahead and|can you|could you|would you|will you|can u|could u|would u|i want you to|i'd like you to|i would like you to|i need you to|let's|lets|try to|try and)\s+)*/
const EN_IMAGE = rx('^(?:' + EN.image + ')' + E)
const EN_AUDIO = rx('^(?:' + EN.audio + ')' + E)
// Words that can stand between "a" and the thing made ("a cute watercolor
// picture"), unless they make it something else: "a description of this
// image", "do you have a picture".
const EN_NOT_MODIFIER = new Set(EN.notModifier)
// After the thing: "a picture frame", "song ideas", "an audio player".
const EN_NOT_AFTER = rx('^(?:' + EN.notAfter + ')' + E)
// After draw or paint: not a picture. "draw up a plan", "draw a conclusion".
const EN_DRAW_NOT = rx('^(?:' + EN.drawNot + ')' + E)
const EN_SKETCH_NOT = rx('^(?:' + EN.sketchNot + ')' + E)

const EN_DRAW = new RegExp('^(' + EN.draw + ')(?:\\s+(?:me|us|for me))?(?:\\s+(.*))?$')
const EN_MAKE = new RegExp('^(' + EN.make + ')(?:\\s+(?:me|us|for me|him|her|them))?\\s+(.+)$')
const EN_SING = new RegExp('^(?:' + EN.sing + ')(?:\\s.*)?$')
const EN_ALOUD = /^(?:read|say|speak)(?:\s+.{1,60}?)?\s+(?:out loud|aloud)$/
const EN_CONVERT = /^(?:convert|turn|change|transform)\s+.{1,60}?\s+(?:to|into)\s+(?:an?\s+)?(.+)$/
const EN_SPEECH = new RegExp('^(?:' + EN.speech + ')(?:\\s|$)')
const EN_TTS = /^(?:text[\s-]to[\s-]speech|tts)(?:\s|$)/
const EN_WANT = /^i(?:'d like|(?:\s+(?:really|just))?\s+(?:want|need|would like|wanna))\s+(?:you to\s+)?(.+)$/
// Only music words go with compose: "compose a song" may well be lyrics.
const COMPOSE_AUDIO = rx('^(?:' + EN.composeAudio + ')' + E)
// "the" and "my" point at something that exists: "make the logo bigger" is
// an edit, which goes to the model.
const DETERMINER = /^(?:a|an|some|one|two|three|four|five|a few|few|a couple of|couple of|another|new|\d{1,2})\s+/

// The kind of the thing at the start of `rest`, after at most three
// modifier words, or null.
function enThing (rest, verb = '') {
  let text = rest
  const det = DETERMINER.exec(text)
  if (verb === 'do' && !det) return null
  if (det) text = text.slice(det[0].length)
  for (let i = 0; i <= 3; i++) {
    const image = EN_IMAGE.exec(text)
    const audio = !image && EN_AUDIO.exec(text)
    const hit = image || audio
    if (hit) {
      if (EN_NOT_AFTER.test(text.slice(hit[0].length).trim())) return null
      if (verb === 'compose' && !(audio && COMPOSE_AUDIO.test(text))) return null
      return image ? 'image' : 'audio'
    }
    const word = /^([\p{L}\p{N}'-]+)\s+/u.exec(text)
    if (!word || EN_NOT_MODIFIER.has(word[1])) return null
    text = text.slice(word[0].length)
  }
  return null
}

function english (clause) {
  const text = clause.replace(EN_LEAD, '')
  if (!text) return null
  let m = EN_DRAW.exec(text)
  if (m) {
    const object = (m[2] || '').trim()
    if (m[1] === 'sketch' && EN_SKETCH_NOT.test(object)) return null
    if (EN_DRAW_NOT.test(object)) return null
    // "can you draw?" is an ask too: the answer says what this model can do.
    return 'image'
  }
  if (EN_SING.test(text) || EN_ALOUD.test(text) || EN_TTS.test(text)) return 'audio'
  m = EN_CONVERT.exec(text)
  if (m) return EN_SPEECH.test(m[1]) ? 'audio' : enThing(m[1])
  m = EN_MAKE.exec(text)
  if (m) return enThing(m[2], m[1])
  m = EN_WANT.exec(text)
  if (m) return enThing(m[1])
  return null
}

// --- Other languages: the usual ways to ask, at the start of a clause ---

// Words that may stand between the verb and the thing ("crea un bonito
// logo"), unless they turn it into something else: "haz una lista de
// canciones".
const GAP_NOT = new Set(WORDS.GAP_NOT)

const OTHER = [
  // Spanish
  {
    words: WORDS.es,
    lead: '(?:(?:por favor|puedes|podrías|podrias|me puedes|quiero que|hola|oye)\\s+)*'
  },
  // Portuguese
  {
    words: WORDS.pt,
    lead: '(?:(?:por favor|você pode|voce pode|pode|podes|poderia|quero que você|quero que voce|olá|ola|oi)\\s+)*'
  },
  // French
  {
    words: WORDS.fr,
    lead: "(?:(?:s'il te plaît|s'il te plait|s'il vous plaît|s'il vous plait|stp|svp|peux-tu|pourrais-tu|pouvez-vous|tu peux|est-ce que tu peux|je veux que tu|bonjour|salut)\\s+)*"
  },
  // German: "zeichne eine Katze", and "kannst du mir ein Bild von ... zeichnen?"
  {
    words: WORDS.de,
    lead: '(?:(?:bitte|kannst du|könntest du|koenntest du|hallo|hey|mir)\\s+)*',
    whole: once(() => '^(?:bitte\\s+)?(?:kannst|könntest|koenntest|würdest|wuerdest) du' + E + '.{0,80}?' + B + '(?:(bild|bilder|foto|zeichnung|logo|icon|gemälde|porträt|poster)|(lied|song|musik|melodie|audio))' + E + '.{0,60}' + B + '(?:zeichnen|malen|erstellen|erzeugen|generieren|machen|gestalten|entwerfen|komponieren|singen)$')
  },
  // Italian
  {
    words: WORDS.it,
    lead: '(?:(?:per favore|puoi|potresti|mi puoi|voglio che tu|ciao)\\s+)*'
  },
  // Russian
  {
    words: WORDS.ru,
    lead: '(?:(?:пожалуйста|можешь|можете|мог бы ты|не мог бы ты|привет)\\s+)*'
  },
  // Turkish: the thing first, then the verb: "bir kedi çiz", "resim oluştur"
  {
    words: WORDS.tr,
    lead: '(?:(?:lütfen|lutfen|bana)\\s+)*',
    last: true
  },
  // Indonesian and Malay
  {
    words: WORDS.id,
    lead: '(?:(?:tolong|bisakah kamu|bisa|bisakah anda|coba|mohon)\\s+)*'
  },
  // Vietnamese
  {
    words: WORDS.vi,
    lead: '(?:(?:hãy|làm ơn|bạn có thể|bạn hãy|giúp tôi|cho tôi)\\s+)*'
  },
  // Arabic
  {
    words: WORDS.ar,
    lead: '(?:(?:من فضلك|لو سمحت|هل يمكنك|ممكن|أريدك أن|اريدك ان)\\s+)*'
  },
  // Hindi: the verb comes last: "बिल्ली का चित्र बनाओ"
  {
    words: WORDS.hi,
    lead: '(?:(?:कृपया|प्लीज़|प्लीज)\\s+)*',
    last: true
  }
]

// Each language's patterns, each made the first time a clause needs it: the
// verb, then at most three words that are not GAP_NOT, then the thing; or,
// where the verb comes last, the thing and then the verb.
const LANGS = OTHER.map((lang) => {
  const w = lang.words
  const draw = '(?:' + w.draw + ')'
  const make = '(?:' + w.make + ')'
  const thing = '(?:(' + w.image + ')|(' + w.audio + '))'
  const sing = '(?:' + w.sing + ')'
  return {
    last: lang.last === true,
    whole: lang.whole || null,
    lead: once(() => '^' + lang.lead),
    singFirst: once(() => '^' + sing + E),
    singLast: once(() => B + sing + '$'),
    drawFirst: once(() => '^' + draw + E),
    drawLast: once(() => B + draw + '$'),
    verbThenThing: once(() => '^' + make + '\\s+((?:[^\\s]+\\s+){0,3}?)' + thing + E),
    thingThenVerb: once(() => B + thing + E + '.{0,40}?' + B + make + '$')
  }
})

// Questions, which are about pictures or sound, never asks for them.
const QUESTION = rx('^(?:cómo|como|qué|que|por qué|porque|comment|pourquoi|quoi|wie|was|warum|come|perché|cosa|как|что|почему|зачем|nasıl|nasil|neden|bagaimana|apa|kenapa|mengapa|làm sao|thế nào|tại sao|كيف|ماذا|لماذا|कैसे|क्या|क्यों)' + E)
const QUESTION_INSIDE = rx(B + '(?:nasıl|nasil|nedir|कैसे|क्या|bagaimana|làm sao|thế nào)' + E)

function verbThenThing (text, lang) {
  const m = lang.verbThenThing().exec(text)
  if (!m) return null
  if (m[1].split(/\s+/).some((w) => GAP_NOT.has(w))) return null
  return m[2] ? 'image' : 'audio'
}

function other (clause) {
  if (QUESTION.test(clause)) return null
  for (const lang of LANGS) {
    if (lang.whole) {
      const m = lang.whole().exec(clause)
      if (m) return m[1] ? 'image' : 'audio'
    }
    const text = clause.replace(lang.lead(), '')
    if (lang.last) {
      if (QUESTION_INSIDE.test(text)) continue
      if (lang.singFirst().test(text) || lang.singLast().test(text)) return 'audio'
      const thing = lang.thingThenVerb().exec(text)
      if (thing) return thing[1] ? 'image' : 'audio'
      if (lang.drawLast().test(text)) return 'image'
      continue
    }
    if (lang.singFirst().test(text)) return 'audio'
    if (lang.drawFirst().test(text)) return 'image'
    const kind = verbThenThing(text, lang)
    if (kind) return kind
  }
  return null
}

// --- Chinese, Japanese, Korean: no spaces between words ---

const ZH_LEAD = '^(?:请|請|帮我|幫我|给我|給我|你能|你可以|可以|能不能|能|麻烦|麻煩)*'
const ZH_IMAGE = '(?:' + WORDS.zh.image + ')'
const ZH_AUDIO = '(?:' + WORDS.zh.audio + ')'
const ZH_DRAW = rx(ZH_LEAD + '[画畫](?:一|个|個|只|隻|张|張|幅|出|下|条|條|朵|位|座|棵|匹|头|頭)')
const ZH_MAKE = rx(ZH_LEAD + '(?:' + WORDS.zh.make + ')[^，。？！,.?!]{0,12}?(?:(' + ZH_IMAGE + ')|(' + ZH_AUDIO + '))')
const ZH_SING = rx(ZH_LEAD + '唱(?:一首|首|一下|个|個)')
const ZH_NOT = new RegExp('(?:' + WORDS.zh.notAsk + ')')

const JA_IMAGE = '(?:' + WORDS.ja.image + ')'
const JA_AUDIO = '(?:' + WORDS.ja.audio + ')'
const JA_VERB = '(?:' + WORDS.ja.make + ')'
const JA_MAKE = rx('(?:(' + JA_IMAGE + ')|(' + JA_AUDIO + '))(?:[をがはも][^。？！?!]{0,8}?|\\s?)' + JA_VERB)
const JA_SING = /(?:歌って|うたって)(?:ください|ほしい|欲しい|くれ|$)/
const JA_NOT = new RegExp('(?:' + WORDS.ja.notAsk + ')')

const KO_IMAGE = '(?:' + WORDS.ko.image + ')'
const KO_AUDIO = '(?:' + WORDS.ko.audio + ')'
const KO_VERB = '(?:' + WORDS.ko.make + ')'
const KO_MAKE = rx('(?:(' + KO_IMAGE + ')|(' + KO_AUDIO + '))(?:[을를이가은는도]?\\s?(?:하나\\s?|좀\\s?)?)' + KO_VERB)
const KO_DRAW = /그려\s?(?:줘|주세요|줄래|줄 수 있어|봐)/
const KO_SING = /불러\s?(?:줘|주세요|줄래)/
const KO_NOT = new RegExp('(?:' + WORDS.ko.notAsk + ')')

function cjk (text) {
  if (!/[぀-ヿ㐀-鿿가-힯]/.test(text)) return null
  for (const clause of text.split(CLAUSE)) {
    const c = clause.trim()
    if (!c) continue
    if (!ZH_NOT.test(c)) {
      const m = ZH_MAKE.exec(c)
      if (m) return m[1] ? 'image' : 'audio'
      if (ZH_DRAW.test(c)) return 'image'
      if (ZH_SING.test(c)) return 'audio'
    }
    if (!JA_NOT.test(c)) {
      const m = JA_MAKE.exec(c)
      if (m) return m[1] ? 'image' : 'audio'
      if (JA_SING.test(c)) return 'audio'
    }
    if (!KO_NOT.test(c)) {
      const m = KO_MAKE.exec(c)
      if (m) return m[1] ? 'image' : 'audio'
      if (KO_DRAW.test(c)) return 'image'
      if (KO_SING.test(c)) return 'audio'
    }
  }
  return null
}

function normalize (text) {
  return String(text ?? '').slice(0, MAX_TEXT).normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[‘’`´]/g, "'").replace(/[“”«»„]/g, '"').replace(/[ \t\u00a0]+/g, ' ')
}

/**
 * What a chat message asks to be made.
 * @param {string} text The person's message.
 * @returns {'image' | 'audio' | null} 'image' for a picture (a drawing,
 *   photo, logo...), 'audio' for sound (a song, music, a voice, reading
 *   aloud), null for anything else, questions about pictures and sound
 *   included.
 */
export function askedToMake (text) {
  const all = normalize(text)
  if (!all.trim()) return null
  const asian = cjk(all)
  if (asian) return asian
  for (const raw of all.split(CLAUSE)) {
    const clause = raw.trim().replace(/^["'()[\]*_¿¡\s-]+|["'()[\]*_\s-]+$/g, '')
    if (!clause || TEXT_WORK.test(clause)) continue
    const kind = english(clause) || other(clause)
    if (kind) return kind
  }
  return null
}

// --- What to make ---

// The words of an ask that are the ask itself, in English: "can you draw",
// "generate an image of", "make me a picture of".
const ASK_HEAD = /^(?:(?:hey|hi|hello|ok|okay|please|pls|kindly|just|can you|could you|would you|will you|can u|i want you to|i'd like you to|i need you to|let's)\s+)*(?:(?:draw|paint|sketch|doodle|make|create|generate|design|produce|render|give|build|craft|do)\s+(?:me\s+|us\s+|for me\s+)?)?(?:(?:(?:a|an|some|one|the|\d+)\s+)?(?:(?:picture|image|photo|photograph|drawing|painting|illustration|render|rendering|artwork|pic)s?\s+(?:of|showing|with|that shows)\s+))?/i
const I_WANT_HEAD = /^i(?:'d like|(?:\s+(?:really|just))?\s+(?:want|need|would like|wanna))\s+(?:you to\s+)?(?:(?:(?:a|an|some)\s+)?(?:picture|image|photo|drawing|painting|illustration)s?\s+of\s+)?/i

/**
 * What to draw, from an ask for a picture: the person's words without the
 * ask. "Draw a cat in the snow" gives "a cat in the snow"; "generate an
 * image of a sunset" gives "a sunset"; "create a logo for my bakery" keeps
 * "a logo for my bakery". Asks in other languages are given whole.
 * @param {string} text
 * @returns {string}
 */
export function picturePrompt (text) {
  const raw = String(text ?? '').slice(0, MAX_TEXT).replace(/\s+/g, ' ').trim()
  let s = raw.replace(/[?!.]+$/, '').trim()
  // From the clause that asks, when the message starts with something else.
  const clauses = s.split(/(?<=[.!?;])\s+|,\s+(?=(?:can you|could you|please|draw|paint|sketch|make|create|generate|design)\b)/i)
  const asking = clauses.find((c) => askedToMake(c) === 'image')
  if (asking) s = asking.replace(/[?!.]+$/, '').trim()
  const cut = s.replace(I_WANT_HEAD, '').replace(ASK_HEAD, '').replace(/\s+please$/i, '').trim()
  return (cut.length >= 2 ? cut : s).slice(0, 500)
}

// Music, as against speech: a song, a tune, a beat. A voice model can
// read words aloud; it cannot make music.
const MUSIC = once(() => B + '(?:' + WORDS.MUSIC.spaced + ')' + E + '|' + WORDS.MUSIC.unspaced)

/**
 * Which audio an ask is for: 'music' (a song, a tune) or 'speech' (reading
 * words aloud, a voice).
 * @param {string} text An ask askedToMake says is 'audio'.
 * @returns {'speech' | 'music'}
 */
export function audioKind (text) {
  return MUSIC().test(normalize(text)) ? 'music' : 'speech'
}

/**
 * The words an ask for speech wants read aloud, when it gives them: after a
 * colon, in quotes, or after "say". null when it means what came before
 * ("read this aloud", "turn that into audio").
 * @param {string} text
 * @returns {string | null}
 */
export function speechText (text) {
  const raw = String(text ?? '').slice(0, 20000).trim()
  const colon = /^[^:\n]{0,80}?(?:aloud|out loud|audio|speech|voice|mp3|read|say|speak)[^:\n]{0,40}:\s*([\s\S]+)$/i.exec(raw)
  if (colon && colon[1].trim()) return colon[1].trim()
  const quoted = /["“«]([^"”»]{2,})["”»]/.exec(raw)
  if (quoted) return quoted[1].trim()
  const say = /^(?:please\s+)?(?:say|read)\s+(?!(?:this|that|it|these|those|the (?:above|text|answer|last|previous)\b|out\b|aloud\b))([\s\S]{2,}?)\s+(?:out loud|aloud)[.!]?$/i.exec(raw)
  if (say) return say[1].trim()
  return null
}

// --- Memory ---
//
// A message about memory asks one of two things. 'remember': what was said
// or asked before, here or on the person's other devices ("do you remember
// what I said?", "what did we talk about last time?", "what do my other
// devices know about Kyoto?"), which an app answers from its memory or
// points to it. 'device': memory as in RAM, the memory a device lends and
// whether a model fits in it ("how much memory do I lend?", "why can't this
// device run the model?"). The phrases are in lib/words/<language>.json
// ("memory"), in the languages asks to make are read in; English has the
// patterns below too, for how the questions are put together.

const EN_REMEMBER = /(?<![\p{L}\p{N}])(?:(?:do|can|did|will|would) (?:you|u) (?:still |even )?(?:remember|recall)|what (?:did|have|had) (?:i|we) (?:just |already )?(?:say|said|ask|asked|tell|told|write|wrote|talk|talked|discuss|discussed|mention|mentioned)|(?:i|we) (?:already )?(?:said|asked|told you|mentioned|talked about|discussed)(?: .{1,60})? (?:earlier|before|last time|yesterday)|what (?:do|does|did) my (?:other )?(?:devices?|phones?|laptops?|computers?|macs?|desktops?|tablets?)(?: [\p{L}\p{N}-]+)? (?:know|remember|have|say)|(?:my|our) (?:last|previous|earlier|past|old) (?:chats?|conversations?|questions?)|remember (?:what|when) (?:i|we|you))(?![\p{L}\p{N}])/u
const EN_DEVICE = /(?<![\p{L}\p{N}])(?:v?ram|how much memory|memory (?:do|does|can|should|will|would) (?:i|this|it|my|the)|lend(?:s|ing)? (?:memory|ram)|memory (?:to )?lend|(?:not )?enough memory|out of memory|(?:free|spare) memory|memory (?:usage|limit)|(?:run|load|fit)s? (?:the|this|that|a|my|bigger|larger|big) (?:[\p{L}\p{N}.-]+ )?models?)(?![\p{L}\p{N}])/u
const REMEMBER = once(() => wordsOf(MEMORY.RECALL))
const DEVICE = once(() => wordsOf(MEMORY.DEVICE))

// A list as a pattern: whole words in scripts written with spaces, and
// inside words in those without.
function wordsOf (list) {
  const parts = []
  if (list.spaced) parts.push(B + '(?:' + list.spaced + ')' + E)
  if (list.unspaced) parts.push('(?:' + list.unspaced + ')')
  return parts.length ? parts.join('|') : '(?!)'
}

/**
 * What a message asks about memory.
 * @param {string} text The person's message.
 * @returns {'remember' | 'device' | null} 'remember' for what was said or
 *   asked before, here or on the person's other devices; 'device' for a
 *   device's memory (RAM), what it lends and whether a model fits; null for
 *   anything else. A message that is both, such as "how much memory do my
 *   other devices lend?", is 'device'.
 */
export function memoryAsk (text) {
  const all = normalize(text)
  if (!all.trim()) return null
  if (EN_DEVICE.test(all) || DEVICE().test(all)) return 'device'
  if (EN_REMEMBER.test(all) || REMEMBER().test(all)) return 'remember'
  return null
}
