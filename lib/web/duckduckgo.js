// DuckDuckGo's HTML results page, which needs no key and keeps no account:
// the request for a query, and the results read from its page.

import { attribute, innerText, MAX_HTML } from './html.js'
import { isPublicHttpUrl } from './url.js'

export const DUCKDUCKGO_URL = 'https://html.duckduckgo.com/html/'
export const MAX_QUERY = 200

// The POST that asks for one query's results. region is DuckDuckGo's kl
// value ('' for no region).
export function duckDuckGoRequest (query, { region = '' } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY)
  return {
    url: DUCKDUCKGO_URL,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `q=${encodeURIComponent(q)}&kl=${encodeURIComponent(String(region || '').slice(0, 16))}`
  }
}

// The address a result link opens. Older pages send results through
// duckduckgo.com/l/?uddg=<address>. Anything that is not a public web page,
// and DuckDuckGo's own ad links, give null.
export function resultUrl (href) {
  if (typeof href !== 'string' || !href) return null
  let url
  try {
    url = new URL(href, 'https://duckduckgo.com/')
  } catch {
    return null
  }
  if (/(^|\.)duckduckgo\.com$/i.test(url.hostname)) {
    if (url.pathname !== '/l/') return null
    const target = url.searchParams.get('uddg')
    if (!target) return null
    try {
      url = new URL(target)
    } catch {
      return null
    }
  }
  url.hash = ''
  return isPublicHttpUrl(url) ? url.href : null
}

// How far around a result link the parser looks, and how many links it
// looks at in all: a page full of links it skips costs no more than this.
const NEAR = 4000
const MAX_LINKS = 100

// The results on a DuckDuckGo HTML page, in order, without ads:
// { results: [{ title, url, snippet }], blocked }. blocked is true when the
// page asks to prove a person is searching instead of giving results.
export function parseDuckDuckGo (html, { limit = 10 } = {}) {
  const page = String(html || '').slice(0, MAX_HTML)
  const blocked = /anomaly-modal|challenge-form|anomaly\.js/i.test(page)
  const results = []
  const seen = new Set()
  let from = 0
  let looked = 0
  while (results.length < limit && looked++ < MAX_LINKS) {
    const at = page.indexOf('result__a', from)
    if (at === -1) break
    from = at + 9
    const before = page.slice(Math.max(0, at - NEAR), at)
    const near = before.lastIndexOf('<a')
    if (near === -1) continue
    const start = at - before.length + near
    // An ad sits in a block marked result--ad.
    const block = before.lastIndexOf('class="result ')
    if (block !== -1 && /result--ad/.test(before.slice(block, before.indexOf('"', block + 7) + 1 || undefined))) continue
    const url = resultUrl(attribute(page, start, 'href'))
    if (!url || seen.has(url)) continue
    const title = innerText(page, start, 'a')
    if (!title) continue
    // The snippet comes after the title and before the next result.
    const after = page.slice(at + 9, at + 9 + NEAR)
    const next = after.indexOf('result__a')
    let snippet = ''
    const snip = after.indexOf('result__snippet')
    if (snip !== -1 && (next === -1 || snip < next)) {
      const tagStart = after.lastIndexOf('<', snip)
      const name = tagStart === -1 ? null : /^<([a-z]+)/i.exec(after.slice(tagStart, tagStart + 12))?.[1]?.toLowerCase()
      if (name) snippet = innerText(page, at + 9 + tagStart, name)
    }
    seen.add(url)
    results.push({ title: title.slice(0, 300), url, snippet: snippet.slice(0, 600) })
  }
  return { results, blocked: blocked && results.length === 0 }
}
