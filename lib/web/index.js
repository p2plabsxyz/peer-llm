// @p2plabs/peer-llm/web: answer from the web with a model on your own devices.
//
// The model writes search queries, DuckDuckGo finds pages, this device reads
// them, and the model answers from what they say. Only the question, the
// queries and the page requests leave the device, and only once the model
// says the web helps; the rest of the chat and the answer stay with the
// person's own model.
//
// Plain JavaScript with no dependencies: it runs in Node, Bare and React
// Native. The app supplies two functions:
//   chat(messages, { maxTokens, temperature, signal }) -> the reply's text
//   fetchText(url, { method, headers, body, signal }) ->
//     { status, url, type, text }, with the app's own limits on size,
//     redirects and addresses (see isPublicHttpUrl and isPublicAddress).

import { duckDuckGoRequest, parseDuckDuckGo } from './duckduckgo.js'
import { pageText } from './html.js'
import { isPublicHttpUrl } from './url.js'
import { webNeed, needsNoWeb, asksForFacts, isQuestion, mayBeOutOfDate } from './need.js'
import { queryMessages, parseQueries, searchQueries, sharesWords, isSmallTalk, fitSources, withSources, withoutResults, messageText } from './prompts.js'

export { duckDuckGoRequest, parseDuckDuckGo, resultUrl, DUCKDUCKGO_URL, DUCKDUCKGO_LITE_URL } from './duckduckgo.js'
export { pageText, decodeEntities, cut } from './html.js'
export { isPublicHttpUrl, isPublicAddress } from './url.js'
export { queryMessages, parseQueries, searchQueries, sharesWords, isSmallTalk, fitSources, withSources, withoutResults, messageText, todayLine, withToday, MAX_QUERIES, MAX_QUERY_PICTURES } from './prompts.js'
export { webNeed, needsNoWeb, askedToSearch, asksForFacts, asksAboutSelf, isQuestion, mayBeOutOfDate, smallModel, SMALL_MODEL_PARAMS } from './need.js'
export { linksIn, linkLabel, readLink, withPages, linkProblem, githubItem, githubRaw, githubText, MAX_LINKS, LINK_DEFAULTS, LINK_TYPES } from './links.js'
export { askedForPlace, placeFits, namedAs, nominatimRequest, parseNominatim, mapTiles, worldPixel, tileUrl, duckDuckGoMapsUrl, mapsSearch, oneAtATime, inTurns, TILES_AT_ONCE, NOMINATIM_INTERVAL, PLACE_KINDS, NOMINATIM_URL, OSM_TILE_URL, OSM_ATTRIBUTION, OSM_COPYRIGHT_URL, TILE_SIZE, MAX_TILES } from './maps.js'
export { faviconUrl, imageType, imageDataUrl, toBase64, ICON_SERVICE, ICON_TYPES, MAX_ICON_BYTES } from './icons.js'
export { askedToMake, picturePrompt, audioKind, speechText, memoryAsk, MAKE_KINDS } from '../intent.js'

export const DEFAULTS = Object.freeze({
  // Results kept from all the queries together.
  results: 8,
  // Pages opened and read; the other results give their snippets.
  pages: 4,
  // All sources together, in characters (about 4 per token). Less text is
  // read sooner, so the answer starts sooner.
  maxChars: 8000,
  // How long one page may take: a slow page gives its snippet instead.
  pageTimeout: 4000,
  // How long one search may take.
  searchTimeout: 8000,
  // How long to wait before asking DuckDuckGo's lite page, when it turned
  // every query away.
  retryDelay: 1000
})

const READABLE = /^(text\/html|application\/xhtml\+xml|text\/plain)\b/i

export class WebSearchError extends Error {
  constructor (message, code) {
    super(message)
    this.name = 'WebSearchError'
    this.code = code
  }
}

function abortError (signal) {
  return signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('Stopped'), { name: 'AbortError', code: 'ERR_ABORTED' })
}

// A signal that aborts with the outer one, or after ms.
function within (signal, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Timed out'), { code: 'ERR_TIMEOUT' })), ms)
  const onabort = () => controller.abort(abortError(signal))
  if (signal?.aborted) onabort()
  else signal?.addEventListener?.('abort', onabort, { once: true })
  return {
    signal: controller.signal,
    done () {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onabort)
    }
  }
}

// Search results from each query in turn, taken in rank order across the
// queries so each query's best results come first.
// One query's results, and whether DuckDuckGo refused it or the network
// failed.
async function searchOne (query, fetchText, { signal, limit, timeout, onStep, lite = false }) {
  const request = duckDuckGoRequest(query, { lite })
  const time = within(signal, timeout)
  try {
    const res = await fetchText(request.url, { method: request.method, headers: request.headers, body: request.body, signal: time.signal })
    const page = parseDuckDuckGo(res?.text, { limit, lite })
    onStep?.({ step: 'searched', query, count: page.results.length })
    return { results: page.results, blocked: page.blocked || res?.status === 202, offline: false }
  } catch {
    if (signal?.aborted) throw abortError(signal)
    return { results: [], blocked: false, offline: true }
  } finally {
    time.done()
  }
}

// Every query at once, then their results in rank order across the queries,
// so each query's best results come first.
// Waits ms, or until the signal stops it.
function pause (signal, ms) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener?.('abort', stop); resolve() }
    const stop = () => { clearTimeout(timer); reject(abortError(signal)) }
    const timer = setTimeout(done, ms)
    if (signal?.aborted) stop()
    else signal?.addEventListener?.('abort', stop, { once: true })
  })
}

async function search (queries, fetchText, { signal, limit, timeout, onStep, retryDelay = 0 }) {
  const pages = await Promise.all(queries.map((query) => searchOne(query, fetchText, { signal, limit, timeout, onStep })))
  if (signal?.aborted) throw abortError(signal)
  // DuckDuckGo turned every query away, as it does now and then after many
  // searches in a short time, more so on a VPN: a moment later, the first
  // query once more, from its lite page.
  if (pages.every((p) => !p.results.length) && pages.some((p) => p.blocked)) {
    await pause(signal, retryDelay)
    const again = await searchOne(queries[0], fetchText, { signal, limit, timeout, onStep, lite: true })
    if (signal?.aborted) throw abortError(signal)
    if (again.results.length) pages.splice(0, pages.length, again)
  }
  const lists = pages.map((p) => p.results)
  const out = []
  const seen = new Set()
  for (let rank = 0; out.length < limit && lists.some((l) => rank < l.length); rank++) {
    for (const list of lists) {
      const r = list[rank]
      if (!r || seen.has(r.url)) continue
      seen.add(r.url)
      out.push(r)
      if (out.length === limit) break
    }
  }
  const reason = out.length ? null : pages.some((p) => p.blocked) ? 'blocked' : pages.some((p) => p.offline) ? 'offline' : 'no-results'
  return { results: out, reason }
}

async function read (result, fetchText, { signal, timeout, maxChars }) {
  const time = within(signal, timeout)
  try {
    const res = await fetchText(result.url, { method: 'GET', signal: time.signal })
    if (!res || res.status < 200 || res.status >= 300) return null
    if (res.url && !isPublicHttpUrl(res.url)) return null
    if (res.type && !READABLE.test(res.type)) return null
    const page = /^text\/plain/i.test(res.type || '') ? { title: '', text: String(res.text || '').slice(0, maxChars) } : pageText(res.text, { maxChars })
    return page.text ? page : null
  } catch {
    if (signal?.aborted) throw abortError(signal)
    return null
  } finally {
    time.done()
  }
}

// Search the web for the last question in a chat. Resolves with
// { searched, queries, sources, messages, reason, stale? }:
//   searched: false when the model said no search would help; messages are
//     then the chat as it came.
//   sources: [{ n, title, url }] for the app to show and link.
//   messages: the chat to answer, with the sources in it.
//   reason: why there are no sources ('blocked', 'offline', 'no-results').
//   stale: true when it was not searched, though the answer may be out of
//     date without the web (mayBeOutOfDate): the app says so, and how to
//     turn web search on.
// onStep({ step, ... }) tells the app how far it got: 'queries' (writing
// them), 'searching' { queries }, 'searched' { query, count },
// 'reading' { sources }, 'answering' { sources }.
// strict: true is for a question the person did not send as a search. It is
// searched only when it needs the web: its words say so (webNeed), or, when
// they leave it open, the model says it needs live or current information.
// A small model (small) is not asked that: it writes queries for anything,
// and the web went on for a question the person kept off it.
// Small talk, writing, translation, math and code never reach the model,
// and without strict they are not searched either, unless their words ask
// for something that changes or name a site (needsNoWeb).
// files: true is for a question that came with files. The model sees them,
// their text and pictures, and searches only when the question asks for
// something on the web about them, with queries from what they show (a
// paper's title, not "find this paper"). Anything else is not searched, so
// nothing from a file leaves for it. A small model is not asked that
// either: it searched a shopping list's lines for "what is on this list?".
// With one, only words that need the web search (webNeed 'yes').
// Sent as a search (no strict), the model's "none" is not taken for a
// question whose words need the web (webNeed 'yes'), nor for one that asks
// for facts a model may have wrong or out of date (asksForFacts: who
// someone is, what something is, how it stands now). small: true is for a
// small model (smallModel), which knows too little to say none would help:
// then no question at all is left unsearched for its "none" (isQuestion).
export async function webSearch ({ messages, chat, fetchText, signal, onStep, date, strict = false, files = false, about = '', small = false, ...options } = {}) {
  if (typeof chat !== 'function' || typeof fetchText !== 'function') throw new TypeError('webSearch needs chat and fetchText')
  const opts = { ...DEFAULTS, ...options }
  const list = Array.isArray(messages) ? messages : []
  const lastUser = [...list].reverse().find((m) => m?.role === 'user')
  const question = messageText(lastUser).trim()
  const none = { searched: false, queries: [], sources: [], messages: list, reason: null }
  if (!question) return none
  // Not searched, though its answer may be out of date: the app says so.
  const unsearched = () => !files && mayBeOutOfDate(question, { date }) ? { ...none, stale: true } : none
  // With strict, words that clearly need the web skip the model's say;
  // words that clearly do not skip the model altogether. about: the
  // question this one replies to, when the app asked one of its own first.
  // Sent as a search, a question its words say the web cannot help with
  // (a haiku, code, a sum, a translation) is not searched either.
  if (!strict && !files && needsNoWeb(question, { date })) return none
  const need = webNeed(question, { date, about })
  // A greeting is never searched, unless it is a reply that names a place.
  if (isSmallTalk(question) && !(strict && about && need === 'yes')) return none
  if ((strict || files) && need === 'no') return none
  if (strict && !files && small === true && need === 'maybe') return unsearched()
  if (files && small === true && need !== 'yes') return none
  // With files the model decides, having seen them.
  const decide = files || (strict && need === 'maybe')

  onStep?.({ step: 'queries' })
  let queries
  try {
    const reply = await chat(queryMessages(list, { date, strict: decide, files }), { maxTokens: 64, temperature: 0, signal })
    queries = parseQueries(reply, question, { strict: decide })
  } catch {
    if (signal?.aborted) throw abortError(signal)
    queries = parseQueries('', question, { strict: decide })
  }
  // The person did not send it as a search and its words leave it open: what
  // the model wrote searches only when it is about the question or the
  // turns before it. A model that answers instead of deciding ("Bonjour" for
  // "say hello in French") starts no search, and nothing leaves. Nor does a
  // small model's answer to an ask sent as a search: a 0.8B wrote "Hello"
  // for "say hi in three words", both were searched, and a song's video was
  // among the sources of its answer.
  if ((decide || small === true) && !files && queries.length) {
    const said = list.filter((m) => m && (m.role === 'user' || m.role === 'assistant')).slice(-5).map((m) => messageText(m)).join('\n')
    queries = queries.filter((q) => sharesWords(q, said))
  }
  // Words that need the web search even when a small model says NONE. Not
  // with files: the question's words alone search for nothing in them.
  // Sent as a search, so does a question for facts, which no model knows
  // as they are now, and with a small model any question.
  if (!files && !queries.length && (need === 'yes' || (!strict && (asksForFacts(question) || (small === true && isQuestion(question)))))) queries = parseQueries('', question)
  const followUp = list.filter((m) => m?.role === 'user').length > 1
  queries = searchQueries(queries, question, { followUp, own: !files })
  if (!queries.length) return unsearched()

  onStep?.({ step: 'searching', queries })
  const { results, reason } = await search(queries, fetchText, { signal, limit: opts.results, timeout: opts.searchTimeout, onStep, retryDelay: opts.retryDelay })
  if (!results.length) {
    onStep?.({ step: 'answering', sources: [] })
    return { searched: true, queries, sources: [], messages: withoutResults(list, reason, { query: queries[0] }), reason }
  }

  const opened = results.slice(0, opts.pages)
  onStep?.({ step: 'reading', sources: opened.map((r, i) => ({ n: i + 1, title: r.title, url: r.url })) })
  const perPage = Math.max(2000, Math.floor(opts.maxChars / Math.max(1, opened.length)) * 2)
  const pages = await Promise.all(opened.map((r) => read(r, fetchText, { signal, timeout: opts.pageTimeout, maxChars: perPage })))
  if (signal?.aborted) throw abortError(signal)

  const sources = fitSources(results.map((r, i) => ({
    n: i + 1,
    title: (pages[i]?.title || r.title || '').slice(0, 300),
    url: r.url,
    // A page that could not be read still has its snippet.
    text: pages[i]?.text || r.snippet || ''
  })), opts.maxChars)
  const shown = sources.map(({ n, title, url }) => ({ n, title, url }))
  onStep?.({ step: 'answering', sources: shown })
  return { searched: true, queries, sources: shown, messages: withSources(list, sources, { date }), reason: null }
}
