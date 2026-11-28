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
  const lower = src.toLowerCase()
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

// Spaces collapsed, lines trimmed, no empty lines: a model reads one line
// per block as well, and the room is better spent on words.
function tidy (text) {
  return text
    .replace(/[ \t\f\v\r\u00a0\u2000-\u200b\u202f\u205f\u3000]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
}

// The part of a page that holds its article, when it has one long enough to
// be the page: <article>, else <main>.
function mainPart (html) {
  const lower = html.toLowerCase()
  for (const name of ['article', 'main']) {
    const start = lower.indexOf('<' + name)
    if (start === -1) continue
    const end = lower.lastIndexOf('</' + name)
    if (end > start) return html.slice(start, end)
  }
  return null
}

// What a page says: its title and its words, cut to maxChars at a sentence
// or line end when one is near.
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
  return { title: whole.title, text: cut(text, maxChars) }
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
  const end = part.toLowerCase().indexOf('</' + name)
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
