// Whether a question needs the web, as far as its words alone tell: a quick
// check that runs before any model, so web search can be offered for a
// question that clearly needs it, and never cost anything for one that
// clearly does not.
//
// 'yes': it asks to search, names a website, or asks for something that
// changes (news, weather, prices, scores, opening hours, the latest of
// anything). 'no': small talk, writing, translation, math or code, or
// something to make in code (a website, an app). 'maybe': anything else,
// for the model to decide.
//
// Apart from that, asksForFacts: a question for facts a model may have wrong
// or out of date (who someone is, what a thing is, how something stands
// now). With web search on it is searched whatever the model says.

import { isSmallTalk } from './prompts.js'
import { PLACE_KINDS, askedForPlace } from './maps.js'
import { en } from '../words/web.js'

const MAX_TEXT = 2000

// The words of this file's lists are in lib/words/en.json ("web").

// "search for", "look up", "can you check online"...
const ASKS_TO_SEARCH = /^(?:(?:please|pls|can you|could you|would you|will you|go ahead and|just|now|ok|okay|hey)\s+)*(?:search|look up|lookup|look it up|browse|web search|check (?:it )?online|find (?:it |this |me |out )?(?:online|on the (?:web|internet))|find out online)(?![\p{L}\p{N}])|(?:search|look) (?:it |this |that )?(?:up )?(?:on the (?:web|internet)|online)|(?:search|check) the (?:web|internet)|what does the (?:web|internet) say/u

// A greeting at the start, which says nothing about the question after it.
const GREETING = new RegExp(String.raw`^(?:${en.greetings})(?:\s+(?:there|again|all|everyone))?[\s,.!:;-]+`)
const PERSONAL = new RegExp(String.raw`^(?:${en.personal})(?![\p{L}\p{N}])`, 'u')

// A question about the person who asks: who they are, what they told of
// themselves, what is known about them. No page on the web has it, and
// its words would only search for strangers: an app with a memory answers
// it from there, also asked as "the name of my dog" or "where does my
// sister live". "What is my IP address?" is not one.
const SELF_THINGS = String.raw`name|nickname|age|birthday|job|work|profession|address|home ?town|city|country|favou?rite [\p{L}-]+(?: [\p{L}-]+)?|allerg(?:y|ies)|hobb(?:y|ies)|pets?|dogs?|cats?|wife|husband|partner|girlfriend|boyfriend|kids?|children|son|daughter|mother|father|mom|mum|dad|brother|sister|friend`
const ABOUT_SELF = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:about (?:me|myself)|who am i|(?:do|did|can|could|would) you (?:still |even |really )?(?:know|remember|recall) (?:me(?![\p{L}\p{N}])|who i am|my (?:${SELF_THINGS})|the (?:name|nickname|age|birthday|job)s? of my (?:${SELF_THINGS})|where i (?:live|work|study|am from)|what i (?:like|love|do for|am allergic to|told you|said about myself))|what(?:'s| is| are| was| were)? my (?:own |full |first |last |middle |real |best )?(?:${SELF_THINGS})(?:'s? (?:${SELF_THINGS}))?|who(?:'s| is| are) my (?:${SELF_THINGS})|when(?:'s| is| was) my (?:birthday|anniversary)|(?:what|which)(?:'s| is| are| was| were)? the (?:name|nickname|age|birthday|job)s? of my (?:${SELF_THINGS})|(?:where|(?:what|which) (?:city|town|country)) (?:does|did|do) my (?:${SELF_THINGS})(?: [\p{L}-]+)? (?:live|work|study|come from|grow up)|how old (?:is|are|was) my (?:${SELF_THINGS})|when(?:'s| is| was) my (?:${SELF_THINGS})'s? (?:birthday|anniversary)|where (?:do|did) i (?:live|work|study|come from|grow up)|where am i from|what am i (?:allergic to|called|named)|what do i (?:do for (?:a living|work)|like|love|prefer|hate|dislike)|how old am i)(?![\p{L}\p{N}])`, 'u')

// What a person tells about themselves asks for nothing: "I am allergic to
// peanuts", "my dog is called Biscuit". Sent as a search, a model built
// "Priya Lisbon peanut" from the chat and that went to the search engine.
// Not a question, and not an ask put as a statement ("I am looking for a
// plumber", "I have a question").
const TELLS_OF_SELF = /^(?:(?:and|also|oh|well|so|btw|by the way|fyi|just so you know)[, ]+)*(?:my [\p{L}\p{N}' -]{1,40}? (?:is|are|was|were|has|have|lives?|works?)|my name's|i(?:'m| am| was)(?! (?:looking|searching|trying|wondering|planning|thinking|going|interested|curious|not sure|unsure|asking)(?![\p{L}\p{N}]))|i (?:live|lived|work|worked|study|have|had|own|like|love|prefer|hate|dislike|speak|moved|grew up|come from)(?! (?:a |some |one |another |two |\d+ )?questions?(?![\p{L}\p{N}]))|call me|i go by)(?![\p{L}\p{N}])/u

// How an ask starts before its verb: "please", "can you", and in a chat
// "now", "ok", "and then" ("ok, now make it shorter").
const ASK = String.raw`(?:(?:please|pls|can you|could you|would you|help me|i need you to|i want you to|now|ok|okay|and|then|so|also|next)[\s,]+)*`

// Writing, rewording and translating: the model does these from what it is
// given.
const WRITING = new RegExp(String.raw`^${ASK}(?:${en.writingVerbs}|fix (?:the |my |this )?(?:grammar|spelling|typos?)|correct (?:the |my |this )?(?:grammar|spelling)|make (?:this|it) (?:shorter|longer|simpler|clearer|kinder|nicer|more|less|sound)|turn (?:this|it|these) into|format (?:this|it)|suggest (?:(?:a|some|a few|\d+|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:[\p{L}-]+\s+){0,2}(?:names?|titles?|ideas?)|make (?:a |an |me a )?(?:packing |shopping |to-?do )?(?:list|checklist|plan|study plan|schedule|table|outline|summary))(?![\p{L}\p{N}])|(?:^|\s)(?:${en.writingForms})(?![\p{L}\p{N}])|^(?:translate|in (?:${en.languages}))(?![\p{L}\p{N}])|\btranslat(?:e|ion)\b.*\b(?:into|to|in)\s+\p{L}+`, 'u')

// A word or a phrase asked for in another language is a translation, however
// it is put: "say hello in French", "how do you say thank you in Japanese?",
// "what is good morning in German?". The language ends the sentence: "the
// weather in French Guiana" asks for no translation.
const IN_LANGUAGE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:how (?:do|would|can|could|should) (?:you|i|we|one|they|people) (?:say|write|spell|pronounce) .{1,80}? in (?:${en.languages})|(?:say|write|spell|pronounce|what(?:'s| is| does)|how is) .{1,80}? (?:in|into) (?:${en.languages}))(?=[\s?.!,]*$|[?.!,] )`, 'u')

// A plan the model makes from what it is given, unless it is for somewhere
// ("plan a hike near Seattle"), which a map and the web help with.
const PLAN = new RegExp(String.raw`^${ASK}plan (?:a|my|an?|one|two|three|four|five|six|seven|\d+)(?= )`, 'u')

// Arithmetic and maths the model works out. A sum has a number in it: "x"
// alone is not one.
const MATH = new RegExp(String.raw`^(?=\D*\d)[\d\s+\-*/×÷^().,=%x]+\??$|^(?:(?:please|can you)\s+)?(?:${en.mathVerbs})(?![\p{L}\p{N}])|^what(?:'s| is) [\d\s.,]+(?:[+\-*/×÷^x]|%(?: of)?|${en.mathWords})\s*[\d\s.,]+\??$|(?:${en.mathNouns}) of`, 'u')

// A sum anywhere in a question, whatever else it says ("What is 12 times
// 12? Answer in one line.", "what is two plus two"): two numbers, in digits
// or words, with a sign or a word for one between them, or a root, a power
// or a share of a number. A - or a / is a sign only with spaces around it:
// 2026-11-27 is a date, 3-1 a score and 24/7 neither.
const NUMBER = String.raw`(?:\d[\d.,]*|(?:${en.numbers})(?![\p{L}\p{N}]))`
const SUM = new RegExp(String.raw`(?<![\p{L}\p{N}.,])${NUMBER}\s*(?:[+*×÷^]|\s[-−/x]\s|%\s*of\s|\s(?:${en.mathWords})\s)\s*${NUMBER}|(?<![\p{L}\p{N}])(?:(?:square|cube) root|factorial|half|a third|a quarter|double|twice|triple) of ${NUMBER}|(?<![\p{L}\p{N}.,])${NUMBER} (?:squared|cubed)(?![\p{L}\p{N}])`, 'u')

// Something the model makes as code: a website, an app, a game. Sent as a
// search, "Make a simple one-page website for a lemonade stand" brought
// site builders for sources, and the answer read them. A few words may come
// between ("a simple one-page"), but not one that starts something else
// ("make sure the site is up", "build a page for the app").
const MAKE = new RegExp(String.raw`^${ASK}(?:${en.makeVerbs})(?: me| us)?(?: (?!(?:for|about|on|at|to|from|with|in|into|of|that|which|who|where|when|sure|it|is|are)(?![\p{L}\p{N}]))[\p{L}\p{N}'-]+){0,5}? (?:${en.madeThings})(?![\p{L}\p{N}])`, 'u')

// Code, or a question with code in it.
const CODE = new RegExp(String.raw`\x60{3}|(?:^|\s)(?:${en.codeWords})(?![\p{L}\p{N}])|^\s*(?:const|let|var|def|class|import|#include|select|public|function)\s`, 'u')

// A website named by its address: example.com, https://..., sub.site.org/page.
const WEBSITE = /(?:https?:\/\/|www\.)\S+|(?<![\p{L}\p{N}@.-])[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:com|org|net|io|dev|app|ai|co|xyz|edu|gov|info|me|tv|uk|de|fr|jp|in|ca|au|nl|es|it|ru|br|ch|se|no|news|blog|shop|site|online|tech)(?![\p{L}\p{N}-])(?:\/\S*)?/u

// Things that change, whatever the sentence: news, weather, prices,
// scores, opening hours, places near by.
const LIVE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.live}|(?:${en.currencies}) (?:to|in) (?:${en.currencies})|scores? (?:of|for) (?:the|last|today)|how (?:do i|to|can i) get to|(?:${PLACE_KINDS}) (?:near|around|close to|in)(?= ))(?![\p{L}\p{N}])`, 'u')

// Asks to book or buy a trip, a stay or a seat: what is free and what it
// costs changes, so they need the web, which also has the sites to do it.
// "book a flight from SF to LA", "find me cheap hotels in Lisbon", "train
// tickets to Boston". Not "read a book" or "find the table in this file".
const BOOK = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:(?:book|reserve)(?: me| us)? (?:a |an |some |the |my |our |two |three |four |\d+ )?(?:(?:cheap|cheapest|cheaper|last[- ]minute|good|nice|direct|one[- ]way|round[- ]trip|return) )*(?:${en.travel}|${en.booked})|(?:buy|get|find|compare|need|want|order|rent|look for|looking for|search for)(?: me| us)? (?:a |an |some |the |my |our |two |three |four |\d+ )?(?:(?:cheap|cheapest|cheaper|last[- ]minute|good|nice|direct|one[- ]way|round[- ]trip|return) )*(?:${en.travel})|(?:cheap|cheapest|last[- ]minute|direct|one[- ]way|round[- ]trip) (?:${en.travel})|(?:${en.travel}) (?:from|to|between)(?= ))(?![\p{L}\p{N}])`, 'u')

// Words for now, which need the web only in a question: "what's on
// tonight?" does, "I feel sad today" does not.
// An ask about going out or away, which the app answered with "where are
// you?": the reply naming a place then needs the web.
const OUTING = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.outing})(?![\p{L}\p{N}])`, 'u')

const QUESTION = /^(?:what|what's|whats|who|who's|when|where|which|is|are|was|were|did|does|do|will|has|have|how|any|tell me)(?![\p{L}\p{N}])/u
const NOW = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.now}|is .{1,40} open|how much (?:does|do|is|are) .{1,40} cost)(?![\p{L}\p{N}])`, 'u')

// Questions for facts a model may have wrong or out of date. It learned them
// once, from text that has aged since, and a small model knows few of them
// at all: asked who someone is, one made up a person. Who someone is (not
// "who are you"), what something is or was, what is known about it or what
// became of it, and any question with a word for how a thing stands now
// ("is it still", "has it been solved").
const WHO = /^(?:who|who's|whos|whom)(?![\p{L}\p{N}])(?! (?:are|made|created|built|trained|designed|wrote) (?:you|u)(?![\p{L}\p{N}]))(?! (?:is|was) your(?![\p{L}\p{N}]))/u
const ABOUT = /^(?:(?:can you |could you |please )?tell me (?:more |something |all )?about|what (?:do|can) you (?:know|tell me) about|(?:give me |i need |i want )?(?:some )?(?:info|information|facts|background) (?:about|on)|what(?:'s| is) (?:new|the latest|the status|the story|going on) (?:with|on|of|in|about)|what (?:happened|became) (?:to|of|at|in|with|on))(?= )/u
// What something is or was. Not what the model is, what this or that is (a
// file or a picture in the chat), nor asks for advice or an explanation
// ("what is the best way to", "what is the difference between").
const WHAT_IS = /^what(?: is| are| was| were|'s|s) (?!(?:you|your|yours|it|it's|its|i|me|my|this|that|these|those|there|here|up|going on|wrong|happening|some|any|a few|good|ways|tips|ideas|the (?:best|top|difference|meaning|point|purpose|reason|use|way|ways|time|weather|plan)|an? (?:good|easy|simple|quick|nice|fun|great))(?![\p{L}\p{N}]))[\p{L}\p{N}]/u
const STATE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.state})(?![\p{L}\p{N}])`, 'u')
// A question, by how it starts or ends: "?", or "؟" in Arabic script.
const ASKS = /[?؟]$/

// The question as the patterns read it: small letters, plain quotes, single
// spaces.
function normalized (question) {
  return String(question ?? '').slice(0, MAX_TEXT).normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim()
}

function years (text, now) {
  const year = now.getFullYear()
  for (const m of text.matchAll(/(?<!\d)(20\d\d)(?!\d)/g)) {
    if (Number(m[1]) >= year - 1) return true
  }
  return false
}

/**
 * Whether a question needs the web, from its words alone.
 * @param {string} question
 * @param {{ date?: Date, about?: string }} [options] date: today, for "this
 *   year" and the years in a question. about: the question before, when
 *   the app answered it with a question of its own ("Plan a day hike for
 *   me." "Where are you?") and this one is the person's reply: a reply
 *   that names a place then needs the web, as the first would have.
 * @returns {'yes' | 'no' | 'maybe'}
 */
export function webNeed (question, { date, about = '' } = {}) {
  const now = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  let text = normalized(question)
  if (!text) return 'no'
  if (typeof about === 'string' && about && OUTING.test(about.slice(0, MAX_TEXT).toLowerCase()) && askedForPlace(String(question ?? '').slice(0, MAX_TEXT), { reply: true })) return 'yes'
  if (isSmallTalk(text)) return 'no'
  if (ASKS_TO_SEARCH.test(text)) return 'yes'
  text = text.replace(GREETING, '').trim()
  if (!text || isSmallTalk(text) || PERSONAL.test(text) || ABOUT_SELF.test(text)) return 'no'
  if (WRITING.test(text) || MAKE.test(text) || MATH.test(text) || SUM.test(text)) return 'no'
  // A question about a place: where it is, the way there, what to do there.
  if (askedForPlace(String(question ?? '').slice(0, MAX_TEXT))?.sure) return 'yes'
  if (PLAN.test(text)) return 'no'
  if (WEBSITE.test(text) || LIVE.test(text) || BOOK.test(text)) return 'yes'
  if (CODE.test(text) || IN_LANGUAGE.test(text)) return 'no'
  if (QUESTION.test(text) && (NOW.test(text) || years(text, now))) return 'yes'
  // Told, not asked: nothing above made it a search. A reply to the app's
  // own question ("Where are you?" "I am in Pune") is part of that ask.
  if (!about && telling(text)) return 'no'
  return 'maybe'
}

// Told of themselves, not asked, of a text webNeed has made plain.
function telling (text) {
  return TELLS_OF_SELF.test(text) && !/[?？؟]/u.test(text)
}

/**
 * Whether a message tells something of the person who wrote it, as a
 * statement ("my dog is called Biscuit", "I live in Pune"): what a memory
 * answers "what's my dog's name?" from.
 * @param {string} text
 * @returns {boolean}
 */
export function tellsOfSelf (text) {
  const plain = normalized(text).replace(GREETING, '').trim()
  return !!plain && telling(plain)
}

/**
 * Whether a question is about the person who asks it: who they are, what
 * they said of themselves, what is known about them ("what do you know
 * about me?", "what's my dog's name?", "where do I live?"). The web cannot
 * answer it, so it is never searched; an app that keeps a memory answers it
 * from what the person told it.
 * @param {string} question
 * @returns {boolean}
 */
export function asksAboutSelf (question) {
  const text = normalized(question).replace(GREETING, '').trim()
  return !!text && ABOUT_SELF.test(text)
}

/**
 * Whether a question sent as a search (web search on) is better answered
 * without one, from its words alone: webNeed says 'no' (small talk,
 * writing, translation, maths, code, a plan) and nothing in it changes or
 * names a site. "Write a haiku about snow" is not searched, "write a
 * summary of today's news" is. Small models write queries for anything,
 * and the answer then reads the results instead of doing what was asked.
 * @param {string} question
 * @param {{ date?: Date }} [options]
 * @returns {boolean}
 */
export function needsNoWeb (question, { date } = {}) {
  if (webNeed(question, { date }) !== 'no') return false
  const now = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const text = normalized(question)
  return !(WEBSITE.test(text) || LIVE.test(text) || NOW.test(text) || years(text, now))
}

// The question with the checks of webNeed that rule the web out: '' for one
// that is small talk, personal, writing, maths, a plan or code.
function asked (question) {
  let text = normalized(question)
  if (!text || isSmallTalk(text)) return ''
  text = text.replace(GREETING, '').trim()
  if (!text || isSmallTalk(text) || PERSONAL.test(text) || ABOUT_SELF.test(text) || WRITING.test(text) || MAKE.test(text) || MATH.test(text) || SUM.test(text) || PLAN.test(text) || CODE.test(text) || IN_LANGUAGE.test(text)) return ''
  return text
}

/**
 * Whether a question asks for facts a model may have wrong or out of date:
 * who someone is, what something is or was, what is known of it or what
 * became of it, or how something stands now ("is it still", "has it been
 * solved"). Not small talk, personal questions, writing, maths, a plan or
 * code. With web search on, these are searched whatever a model says: its
 * own knowledge of them is old, and a small model's is thin.
 * @param {string} question
 * @returns {boolean}
 */
export function asksForFacts (question) {
  const text = asked(question)
  if (!text) return false
  if (WHO.test(text) || ABOUT.test(text) || WHAT_IS.test(text)) return true
  return (QUESTION.test(text) || ASKS.test(text)) && STATE.test(text)
}

/**
 * Whether a message is a question, or an ask to explain something: what a
 * small model's own knowledge answers worst. Statements ("I feel sad
 * today") and the checks webNeed rules the web out with are not.
 * @param {string} question
 * @returns {boolean}
 */
export function isQuestion (question) {
  const text = asked(question)
  return !!text && (QUESTION.test(text) || ASKS.test(text) || ABOUT.test(text) || /^(?:explain|describe|define|compare)(?![\p{L}\p{N}])/u.test(text))
}

/**
 * Whether the answer to a question may be out of date without the web: its
 * words need the web (webNeed 'yes') or it asks for facts (asksForFacts).
 * An app with web search off says so under the answer, with how to turn it
 * on.
 * @param {string} question
 * @param {{ date?: Date }} [options]
 * @returns {boolean}
 */
export function mayBeOutOfDate (question, { date } = {}) {
  return webNeed(question, { date }) === 'yes' || asksForFacts(question)
}

// Models up to this size, in parameters, know too little to say a search
// would not help: their "none" is not taken for a question.
export const SMALL_MODEL_PARAMS = 10e9
// Past this many bytes a model with no count of its parameters is not small:
// a 10B model is about 6 GB at four bits a weight.
const SMALL_MODEL_BYTES = 6.5 * 1024 ** 3

/**
 * Whether a model is a small one, from what a plan or a model list says of
 * it: { params } or, with none, { bytes }. Unknown is not small.
 * @param {{ params?: number, bytes?: number } | null | undefined} model
 * @returns {boolean}
 */
export function smallModel (model) {
  const params = Number(model?.params)
  if (Number.isFinite(params) && params > 0) return params <= SMALL_MODEL_PARAMS
  const bytes = Number(model?.bytes)
  return Number.isFinite(bytes) && bytes > 0 && bytes <= SMALL_MODEL_BYTES
}

/**
 * Whether a message asks in so many words to search the web ("search the
 * web for...", "look it up online"). An app that answers some questions
 * from its own help still searches one that asks for it.
 * @param {string} question
 * @returns {boolean}
 */
export function askedToSearch (question) {
  const text = normalized(question)
  return !!text && ASKS_TO_SEARCH.test(text.replace(GREETING, '').trim())
}
