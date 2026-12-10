// Small HTML readers for search results and web pages. They build no DOM and
// run nothing: one pass over the text, using indexOf and anchored patterns
// only, so a hostile page costs one read of its first bytes and no more.

// Pages are read up to this many characters. A page's words come long before
// its end, and a cap keeps one huge page from costing much.
export const MAX_HTML = 2 * 1024 * 1024

const NAMED = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  hellip: '...',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  laquo: '"',
  raquo: '"',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  times: '×',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
  shy: ''
}

const ENTITY = /&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g

// A page in lower case to find tags in, with every character where it was:
// toLowerCase makes a dotted capital I (U+0130) two characters, and then
// each place found after it would be off in the page itself.
function lowerTags (html) {
  return html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
}

export function decodeEntities (text) {
  return String(text).replace(ENTITY, (match, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      // Surrogates, NUL and out-of-range numbers are not characters.
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return ' '
      return String.fromCodePoint(n)
    }
    // Only the names in the table: "&constructor;" is no entity, though
    // every object has something by that name.
    const name = code.toLowerCase()
    return Object.hasOwn(NAMED, name) ? NAMED[name] : match
  })
}

// Elements whose content is never text a person reads.
const SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'object', 'canvas', 'math', 'select', 'textarea'])
// Menus, page headers and footers: their words are links, not the page.
const DROP = new Set(['nav', 'header', 'footer', 'aside', 'form', 'button', 'dialog'])
// Elements that start a new line.
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'main', 'li', 'ul', 'ol', 'dl', 'dd', 'dt',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr', 'tr', 'table', 'thead', 'tbody',
  'blockquote', 'pre', 'figure', 'figcaption', 'address', 'details', 'summary',
  'header', 'footer', 'nav', 'aside', 'form', 'body'
])

const TAG = /\/?([a-zA-Z][a-zA-Z0-9-]{0,31})/y

// The end of an element whose content is skipped: after its closing tag, or
// the end of the page when it has none.
function skipPast (lower, from, name) {
  const end = lower.indexOf('</' + name, from)
  if (end === -1) return lower.length
  const gt = lower.indexOf('>', end)
  return gt === -1 ? lower.length : gt + 1
}

// The text of a piece of HTML, one line per block, and its <title>.
// dropChrome: false keeps menus, headers and footers.
function scan (html, { dropChrome = true } = {}) {
  const src = html
  const lower = lowerTags(src)
  const out = []
  let title = ''
  let drop = 0
  let i = 0
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt === -1) {
      if (!drop) out.push(src.slice(i))
      break
    }
    if (lt > i && !drop) out.push(src.slice(i, lt))
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      i = end === -1 ? src.length : end + 3
      continue
    }
    TAG.lastIndex = lt + 1
    const tag = TAG.exec(src)
    if (!tag) {
      // <!doctype> and <?xml ?> are skipped; any other < is text.
      if (src[lt + 1] === '!' || src[lt + 1] === '?') {
        const gt = src.indexOf('>', lt + 1)
        i = gt === -1 ? src.length : gt + 1
      } else {
        if (!drop) out.push('<')
        i = lt + 1
      }
      continue
    }
    const gt = src.indexOf('>', lt + 1)
    if (gt === -1) break
    i = gt + 1
    const name = tag[1].toLowerCase()
    const closing = src[lt + 1] === '/'
    if (!closing && name === 'title') {
      const end = lower.indexOf('</title', i)
      if (!title) title = src.slice(i, end === -1 ? i : end)
      i = skipPast(lower, i, 'title')
      continue
    }
    if (!closing && SKIP.has(name)) {
      // A self-closed <svg/> has nothing to skip.
      if (src[gt - 1] !== '/') i = skipPast(lower, i, name)
      continue
    }
    if (dropChrome && DROP.has(name)) drop = Math.max(0, drop + (closing ? -1 : 1))
    if (BLOCK.has(name) && !drop) out.push('\n')
  }
  return { title: tidy(decodeEntities(title)).replace(/\n/g, ' '), text: tidy(decodeEntities(out.join(''))) }
}

// Spaces collapsed, lines trimmed, no empty lines and none that is only a
// dot a script draws: a model reads one line per block as well, and the
// room is better spent on words.
function tidy (text) {
  return text
    .replace(/[ \t\f\v\r\u00a0\u2000-\u200b\u202f\u205f\u3000]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^[\u00b7\u2022\u2219\u25e6]$/.test(line))
    .join('\n')
}

// The part of a page that holds its article, when it has one long enough to
// be the page: <article>, else <main>.
function mainPart (html) {
  const lower = lowerTags(html)
  for (const name of ['article', 'main']) {
    const start = lower.indexOf('<' + name)
    if (start === -1) continue
    const end = lower.lastIndexOf('</' + name)
    if (end > start) return html.slice(start, end)
  }
  return null
}

// What a page says: its title and its words, cut to maxChars at a sentence
// or line end when one is near. What its schema.org data lists comes
// first, in at most half of that room, and its description when it has
// little text of its own.
export function pageText (html, { maxChars = 8000 } = {}) {
  const src = String(html || '').slice(0, MAX_HTML)
  const whole = scan(src)
  let text = whole.text
  const part = mainPart(src)
  if (part) {
    const inner = scan(part).text
    if (inner.length >= 400) text = inner
  }
  // A page made of menus (or with an unclosed header) keeps its menus.
  if (text.length < 200) {
    const all = scan(src, { dropChrome: false }).text
    if (all.length > text.length) text = all
  }
  if (text.length < 500) {
    const about = description(src)
    if (about && !text.includes(about)) text = text ? `${about}\n${text}` : about
  }
  const data = cut(listed(src).join('\n'), Math.floor(maxChars / 2))
  return { title: whole.title, text: cut(data ? `${data}\n\n${text}` : text, maxChars) }
}

// --- What a page lists as data ------------------------------------------
//
// Event and shop pages are often drawn by scripts: their HTML has little
// text, and the events with their dates and links, or the products with
// their prices, are in the schema.org data they carry for search engines
// (<script type="application/ld+json">). That data is read as JSON, one
// line for each thing, and nothing in it runs.

const LD_BLOCKS = 16
const LD_CHARS = 512 * 1024
const LD_ITEMS = 40
const LD_DEPTH = 6
// Kinds that are about the site, not about what the page shows.
const LD_SITE = new Set(['website', 'webpage', 'collectionpage', 'itempage', 'profilepage', 'searchresultspage', 'aboutpage', 'contactpage', 'breadcrumblist', 'sitenavigationelement', 'wpheader', 'wpfooter', 'organization', 'corporation', 'person', 'brand', 'imageobject', 'searchaction', 'readaction', 'entrypoint', 'itemlist', 'listitem'])

// The JSON of each schema.org block in a page.
function dataBlocks (src) {
  const lower = lowerTags(src)
  const out = []
  for (let at = 0, tries = 0; out.length < LD_BLOCKS && tries < LD_BLOCKS * 4; tries++) {
    const type = lower.indexOf('application/ld+json', at)
    if (type === -1) break
    const gt = lower.indexOf('>', type)
    const end = gt === -1 ? -1 : lower.indexOf('</script', gt)
    if (end === -1) break
    at = end
    // The type must be in this script tag, and the block of a size to read.
    const tag = lower.slice(Math.max(0, type - 300), gt)
    if (!/<script\b[^<>]*$/.test(tag) || end - gt > LD_CHARS) continue
    const json = src.slice(gt + 1, end).trim().replace(/^(?:<!--|\/\/\s*<!\[CDATA\[)/, '').replace(/(?:-->|\/\/\s*\]\]>)$/, '')
    try {
      out.push(JSON.parse(json))
    } catch {}
  }
  return out
}

function kindOf (thing) {
  const type = Array.isArray(thing['@type']) ? thing['@type'][0] : thing['@type']
  return typeof type === 'string' ? type.replace(/^https?:\/\/schema\.org\//i, '').slice(0, 40) : ''
}

// A value as one short line of text: entities read, tags dropped.
function oneLine (value, max = 200) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return ''
  const line = tidy(decodeEntities(value.slice(0, 4000).replace(/<[^<>]{0,2000}>/g, ' '))).replace(/\n/g, ' ')
  return line.length > max ? line.slice(0, max - 3).trimEnd() + '...' : line
}

function list (value) {
  return (Array.isArray(value) ? value : [value]).slice(0, 3)
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// "2026-12-09T09:00:00.000+04:00" as "Wed 2026-12-09 09:00 +04:00": with
// its weekday, which a small model gets wrong when it works it out.
function when (value) {
  const m = /^((\d{4})-(\d\d)-(\d\d))(?:[T ](\d\d:\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?/.exec(typeof value === 'string' ? value : '')
  if (!m) return ''
  const day = new Date(Date.UTC(Number(m[2]), Number(m[3]) - 1, Number(m[4]))).getUTCDay()
  return [Number.isNaN(day) ? '' : WEEKDAYS[day], m[1], m[5], m[6]].filter(Boolean).join(' ')
}

// The last part of a schema.org name, in words: "SoldOut" is "sold out".
function words (value) {
  const name = oneLine(value, 120).split('/').pop()
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
}

function names (value) {
  return [...new Set(list(value).map((v) => oneLine(v && typeof v === 'object' ? v.name : v, 80)).filter(Boolean))].join(', ')
}

function place (value) {
  return list(value).map((v) => {
    if (!v || typeof v !== 'object') return oneLine(v)
    if (/virtual/i.test(kindOf(v))) return 'online'
    const address = v.address && typeof v.address === 'object' ? v.address : null
    const parts = [v.name, address ? '' : v.address, address?.streetAddress, address?.addressLocality, address?.addressRegion, address?.addressCountry?.name ?? address?.addressCountry]
    return [...new Set(parts.map((p) => oneLine(p, 80)).filter(Boolean))].join(', ')
  }).filter(Boolean).join('; ')
}

function price (value) {
  const offer = list(value).find((o) => o && typeof o === 'object')
  if (!offer) return ''
  const amount = offer.price ?? offer.lowPrice
  const shown = amount === 0 || amount === '0' ? 'free' : [oneLine(amount, 20) + (offer.highPrice !== undefined ? '-' + oneLine(offer.highPrice, 20) : ''), oneLine(offer.priceCurrency, 8)].filter(Boolean).join(' ')
  return [shown, offer.availability ? words(offer.availability) : ''].filter(Boolean).join(', ')
}

// One thing the page lists, as a line: its kind, then what a person would
// look for (name, dates, place, state, price, rating, who, address).
function thingLine (kind, thing) {
  const name = oneLine(thing.name ?? thing.headline ?? thing.title)
  if (!name) return ''
  const status = words(thing.eventStatus).replace(/^event /, '')
  const mode = words(thing.eventAttendanceMode).replace(/ event attendance mode$/, '')
  const rating = thing.aggregateRating && typeof thing.aggregateRating === 'object' ? thing.aggregateRating : {}
  const reviews = oneLine(rating.reviewCount ?? rating.ratingCount, 12)
  const by = names(thing.organizer ?? thing.author ?? thing.brand ?? thing.performer ?? thing.hiringOrganization)
  const parts = [
    name,
    [when(thing.startDate), when(thing.endDate)].filter(Boolean).join(' to ') || when(thing.datePublished) || when(thing.uploadDate),
    place(thing.location ?? thing.jobLocation ?? thing.address),
    status && status !== 'scheduled' ? status : '',
    mode === 'online' ? 'online' : mode === 'mixed' ? 'online and in person' : '',
    price(thing.offers ?? thing.baseSalary),
    rating.ratingValue !== undefined ? `rated ${oneLine(rating.ratingValue, 8)}${rating.bestRating ? '/' + oneLine(rating.bestRating, 8) : ''}${reviews ? ` by ${reviews}` : ''}` : '',
    by ? 'by ' + by : '',
    typeof thing.url === 'string' && /^https?:\/\/\S+$/i.test(thing.url) ? thing.url.slice(0, 500) : '',
    oneLine(thing.description)
  ]
  return `${kind}: ${parts.filter(Boolean).join(' | ')}`
}

function things (value, out, depth) {
  if (out.size >= LD_ITEMS || depth > LD_DEPTH || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value.slice(0, LD_ITEMS)) things(item, out, depth + 1)
    return
  }
  const kind = kindOf(value)
  if (kind && !LD_SITE.has(kind.toLowerCase())) {
    const line = thingLine(kind, value)
    if (line) out.add(line)
  }
  // What a list, a graph or a page holds.
  things(value['@graph'], out, depth + 1)
  things(value.itemListElement, out, depth + 1)
  if (kind.toLowerCase() === 'listitem') things(value.item, out, depth + 1)
  if (LD_SITE.has(kind.toLowerCase())) things(value.mainEntity, out, depth + 1)
}

// The lines for what a page's schema.org data lists, at most LD_ITEMS.
function listed (src) {
  const out = new Set()
  for (const block of dataBlocks(src)) things(block, out, 0)
  return [...out]
}

// A page's own description, from its meta tags, or ''.
function description (src) {
  const head = src.slice(0, 256 * 1024)
  const lower = lowerTags(head)
  for (let at = lower.indexOf('<meta'), n = 0; at !== -1 && n < 200; at = lower.indexOf('<meta', at + 5), n++) {
    const name = (attribute(head, at, 'name') || attribute(head, at, 'property') || '').toLowerCase()
    if (name === 'description' || name === 'og:description') {
      const text = oneLine(attribute(head, at, 'content'), 600)
      if (text) return text
    }
  }
  return ''
}

// Text cut to at most max characters, at the last sentence or line end in
// its final fifth when there is one.
export function cut (text, max) {
  const s = String(text || '')
  if (s.length <= max) return s
  const head = s.slice(0, max)
  const floor = Math.floor(max * 0.8)
  let end = -1
  for (const mark of ['\n', '. ', '! ', '? ', '。']) {
    const at = head.lastIndexOf(mark)
    if (at >= floor && at + 1 > end) end = at + 1
  }
  return (end > 0 ? head.slice(0, end) : head).trim()
}

// The text inside one element that starts at index `from` (at its '<'),
// up to its closing tag within `within` characters, without its tags.
export function innerText (html, from, name, { within = 20000 } = {}) {
  const gt = html.slice(from, from + within).indexOf('>')
  if (gt === -1) return ''
  const part = html.slice(from + gt + 1, from + gt + 1 + within)
  const end = lowerTags(part).indexOf('</' + name)
  if (end === -1) return ''
  return tidy(decodeEntities(part.slice(0, end).replace(/<[^<>]{0,2000}>/g, ''))).replace(/\n/g, ' ')
}

// One attribute of the tag that starts at index `from` (at its '<'), when
// the tag ends within `within` characters.
export function attribute (html, from, name, { within = 4000 } = {}) {
  const head = html.slice(from, from + within)
  const gt = head.indexOf('>')
  if (gt === -1) return null
  const tag = head.slice(0, gt)
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)
  if (!match) return null
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '')
}
