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

const MAX_TEXT = 2000

// "search for", "look up", "can you check online"...
const ASKS_TO_SEARCH = /^(?:(?:please|pls|can you|could you|would you|will you|go ahead and|just|now|ok|okay|hey)\s+)*(?:search|look up|lookup|look it up|browse|web search|check (?:it )?online|find (?:it |this |me |out )?(?:online|on the (?:web|internet))|find out online)(?![\p{L}\p{N}])|(?:search|look) (?:it |this |that )?(?:up )?(?:on the (?:web|internet)|online)|(?:search|check) the (?:web|internet)|what does the (?:web|internet) say/u

// A greeting at the start, which says nothing about the question after it.
const GREETING = /^(?:hi|hello|hey|hiya|yo|thanks|thank you|ok|okay|good (?:morning|afternoon|evening))(?:\s+(?:there|again|all|everyone))?[\s,.!:;-]+/
const PERSONAL = /^(?:how are you|how's it going|how is it going|how do you do|what's up|who are you|what are you|what's your name|what is your name|are you (?:there|ok|okay|real|an? ai|a bot|human)|do you like|tell me (?:a joke|about yourself)|good night|i love you|you're|you are)(?![\p{L}\p{N}])/u

// Writing, rewording and translating: the model does these from what it is
// given.
const WRITING = /^(?:(?:please|pls|can you|could you|would you|help me|i need you to|i want you to)\s+)*(?:write|draft|compose|rewrite|rephrase|reword|paraphrase|proofread|edit|polish|shorten|expand|translate|fix (?:the |my |this )?(?:grammar|spelling|typos?)|correct (?:the |my |this )?(?:grammar|spelling)|make (?:this|it) (?:shorter|longer|simpler|clearer|kinder|nicer|more|less|sound)|turn (?:this|it|these) into|format (?:this|it)|brainstorm|suggest (?:(?:a|some|a few|\d+|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:[\p{L}-]+\s+){0,2}(?:names?|titles?|ideas?)|come up with|make (?:a |an |me a )?(?:packing |shopping |to-?do )?(?:list|checklist|plan|study plan|schedule|table|outline|summary))(?![\p{L}\p{N}])|(?:^|\s)(?:poem|haiku|limerick|short story|essay|cover letter|lyrics)(?![\p{L}\p{N}])|^(?:translate|in (?:spanish|french|german|japanese|chinese|hindi|arabic|italian|portuguese|russian|korean))(?![\p{L}\p{N}])|\btranslat(?:e|ion)\b.*\b(?:into|to|in)\s+\p{L}+/u

// A plan the model makes from what it is given, unless it is for somewhere
// ("plan a hike near Seattle"), which a map and the web help with.
const PLAN = /^(?:(?:please|pls|can you|could you|would you|help me|i need you to|i want you to)\s+)*plan (?:a|my|an?|one|two|three|four|five|six|seven|\d+)(?= )/u

// Arithmetic and maths the model works out.
const MATH = /^[\d\s+\-*/×÷^().,=%x]+\??$|^(?:(?:please|can you)\s+)?(?:solve|calculate|compute|simplify|factor|differentiate|integrate|evaluate|prove)(?![\p{L}\p{N}])|^what(?:'s| is) [\d\s.,]+(?:[+\-*/×÷^x]|%(?: of)?|percent of|plus|minus|times|divided by|to the power of)\s*[\d\s.,]+\??$|(?:derivative|integral|equation) of/u

// Code, or a question with code in it.
const CODE = /```|(?:^|\s)(?:function|regex|regular expression|stack ?trace|syntax error|compile|refactor|debug|unit test|variable|array|algorithm|typescript|javascript|python|java|rust|golang|c\+\+|sql query|bash script|shell script|json|yaml)(?![\p{L}\p{N}])|^\s*(?:const|let|var|def|class|import|#include|select|public|function)\s/u

// A website named by its address: example.com, https://..., sub.site.org/page.
const WEBSITE = /(?:https?:\/\/|www\.)\S+|(?<![\p{L}\p{N}@.-])[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:com|org|net|io|dev|app|ai|co|xyz|edu|gov|info|me|tv|uk|de|fr|jp|in|ca|au|nl|es|it|ru|br|ch|se|no|news|blog|shop|site|online|tech)(?![\p{L}\p{N}-])(?:\/\S*)?/u

// Things that change, whatever the sentence: news, weather, prices,
// scores, opening hours, places near by.
const LIVE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:news|headlines?|weather|forecast|price of|prices of|stock price|share price|stock market|market cap|exchange rate|bitcoin price|crypto prices?|(?:usd|eur|gbp|jpy|inr) (?:to|in) (?:usd|eur|gbp|jpy|inr)|(?:final|live|latest) scores?|scores? (?:of|for) (?:the|last|today)|who won|who is winning|match result|game result|standings|league table|election results?|opening hours|open now|closing time|showtimes?|things to do in|release date|latest version|latest release|current (?:president|prime minister|ceo|leader|champion|population)|what time is it in|flight status|near me|nearby|nearest|directions to|how (?:do i|to|can i) get to|route to|trending|(?:${PLACE_KINDS}) (?:near|around|close to|in)(?= ))(?![\p{L}\p{N}])`, 'u')

// Words for now, which need the web only in a question: "what's on
// tonight?" does, "I feel sad today" does not.
// An ask about going out or away, which the app answered with "where are
// you?": the reply naming a place then needs the web.
const OUTING = /(?<![\p{L}\p{N}])(?:trips?|hik(?:e|es|ing)|trek(?:s|king)?|visit|travel|vacation|holidays?|weekend|getaway|outing|picnic|camping|day out|night out|tour|sightseeing|honeymoon|eat|dinner|lunch|brunch|breakfast|restaurants?|cafes?|hotels?|drive|road trip|cycling|ride|things to do|beach|museum|park|move|moving)(?![\p{L}\p{N}])/u

const QUESTION = /^(?:what|what's|whats|who|who's|when|where|which|is|are|was|were|did|does|do|will|has|have|how|any|tell me)(?![\p{L}\p{N}])/u
const NOW = /(?<![\p{L}\p{N}])(?:today|tonight|yesterday|tomorrow|this (?:week|month|year|weekend|morning|evening)|last night|right now|currently|at the moment|latest|newest|most recent|recent (?:news|events|changes|updates|developments)|launched|announced|(?:come|coming) out|open (?:today|tomorrow|on (?:mon|tues|wednes|thurs|fri|satur|sun)days?)|is .{1,40} open|how much (?:does|do|is|are) .{1,40} cost|cost of|events? in|concerts? in|reviews? (?:of|for))(?![\p{L}\p{N}])/u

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
  let text = String(question ?? '').slice(0, MAX_TEXT).normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim()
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
