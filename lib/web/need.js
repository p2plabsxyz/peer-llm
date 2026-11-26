// Whether a question needs the web, as far as its words alone tell: a quick
// check that runs before any model, so web search can be offered for a
// question that clearly needs it, and never cost anything for one that
// clearly does not.
//
// 'yes': it asks to search, names a website, or asks for something that
// changes (news, weather, prices, scores, opening hours, the latest of
// anything). 'no': small talk, writing, translation, math or code. 'maybe':
// anything else, for the model to decide.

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

// Writing, rewording and translating: the model does these from what it is
// given.
const WRITING = new RegExp(String.raw`^(?:(?:please|pls|can you|could you|would you|help me|i need you to|i want you to)\s+)*(?:${en.writingVerbs}|fix (?:the |my |this )?(?:grammar|spelling|typos?)|correct (?:the |my |this )?(?:grammar|spelling)|make (?:this|it) (?:shorter|longer|simpler|clearer|kinder|nicer|more|less|sound)|turn (?:this|it|these) into|format (?:this|it)|suggest (?:(?:a|some|a few|\d+|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:[\p{L}-]+\s+){0,2}(?:names?|titles?|ideas?)|make (?:a |an |me a )?(?:packing |shopping |to-?do )?(?:list|checklist|plan|study plan|schedule|table|outline|summary))(?![\p{L}\p{N}])|(?:^|\s)(?:${en.writingForms})(?![\p{L}\p{N}])|^(?:translate|in (?:${en.languages}))(?![\p{L}\p{N}])|\btranslat(?:e|ion)\b.*\b(?:into|to|in)\s+\p{L}+`, 'u')

// A plan the model makes from what it is given, unless it is for somewhere
// ("plan a hike near Seattle"), which a map and the web help with.
const PLAN = /^(?:(?:please|pls|can you|could you|would you|help me|i need you to|i want you to)\s+)*plan (?:a|my|an?|one|two|three|four|five|six|seven|\d+)(?= )/u

// Arithmetic and maths the model works out. A sum has a number in it: "x"
// alone is not one.
const MATH = new RegExp(String.raw`^(?=\D*\d)[\d\s+\-*/×÷^().,=%x]+\??$|^(?:(?:please|can you)\s+)?(?:${en.mathVerbs})(?![\p{L}\p{N}])|^what(?:'s| is) [\d\s.,]+(?:[+\-*/×÷^x]|%(?: of)?|${en.mathWords})\s*[\d\s.,]+\??$|(?:${en.mathNouns}) of`, 'u')

// Code, or a question with code in it.
const CODE = new RegExp(String.raw`\x60{3}|(?:^|\s)(?:${en.codeWords})(?![\p{L}\p{N}])|^\s*(?:const|let|var|def|class|import|#include|select|public|function)\s`, 'u')

// A website named by its address: example.com, https://..., sub.site.org/page.
const WEBSITE = /(?:https?:\/\/|www\.)\S+|(?<![\p{L}\p{N}@.-])[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:com|org|net|io|dev|app|ai|co|xyz|edu|gov|info|me|tv|uk|de|fr|jp|in|ca|au|nl|es|it|ru|br|ch|se|no|news|blog|shop|site|online|tech)(?![\p{L}\p{N}-])(?:\/\S*)?/u

// Things that change, whatever the sentence: news, weather, prices,
// scores, opening hours, places near by.
const LIVE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.live}|(?:${en.currencies}) (?:to|in) (?:${en.currencies})|scores? (?:of|for) (?:the|last|today)|how (?:do i|to|can i) get to|(?:${PLACE_KINDS}) (?:near|around|close to|in)(?= ))(?![\p{L}\p{N}])`, 'u')

// Words for now, which need the web only in a question: "what's on
// tonight?" does, "I feel sad today" does not.
// An ask about going out or away, which the app answered with "where are
// you?": the reply naming a place then needs the web.
const OUTING = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.outing})(?![\p{L}\p{N}])`, 'u')

const QUESTION = /^(?:what|what's|whats|who|who's|when|where|which|is|are|was|were|did|does|do|will|has|have|how|any|tell me)(?![\p{L}\p{N}])/u
const NOW = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${en.now}|is .{1,40} open|how much (?:does|do|is|are) .{1,40} cost)(?![\p{L}\p{N}])`, 'u')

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
  if (!text || isSmallTalk(text) || PERSONAL.test(text)) return 'no'
  if (WRITING.test(text) || MATH.test(text)) return 'no'
  // A question about a place: where it is, the way there, what to do there.
  if (askedForPlace(String(question ?? '').slice(0, MAX_TEXT))?.sure) return 'yes'
  if (PLAN.test(text)) return 'no'
  if (WEBSITE.test(text) || LIVE.test(text)) return 'yes'
  if (CODE.test(text)) return 'no'
  if (QUESTION.test(text) && (NOW.test(text) || years(text, now))) return 'yes'
  return 'maybe'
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
