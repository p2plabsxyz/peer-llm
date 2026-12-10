import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linksIn, linkLabel, readLink, withPages, githubItem, githubRaw, githubText, linkProblem, MAX_LINKS, LINK_TYPES } from '../lib/web/index.js'
import { slowdown } from './helpers/timing.js'

// Links in a question, read as its sources (lib/web/links.js). The network
// is a table: address -> response, or an Error to throw. Every call is kept.
function table (routes) {
  const asked = []
  async function fetchText (url, options = {}) {
    asked.push({ url, options })
    const route = routes[url]
    if (route instanceof Error) throw route
    if (!route) return { status: 404, url, type: 'text/html', text: '<title>Not found</title>' }
    return { url, ...route }
  }
  fetchText.asked = asked
  return fetchText
}

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a])

test('finds the links in a message: with a scheme, www., or a site and a path, without the end of the sentence', () => {
  const links = linksIn('can you read and summarize this issue? https://github.com/p2plabsxyz/peersky-mobile/issues/51')
  assert.deepEqual(links, [{ url: 'https://github.com/p2plabsxyz/peersky-mobile/issues/51', host: 'github.com' }])
  assert.deepEqual(linksIn('compare https://en.wikipedia.org/wiki/Queen_(band), and www.example.com/a.pdf.').map((l) => l.url), [
    'https://en.wikipedia.org/wiki/Queen_(band)', 'https://www.example.com/a.pdf'
  ])
  assert.deepEqual(linksIn('read github.com/a/b/blob/main/README.md please').map((l) => l.url), ['https://github.com/a/b/blob/main/README.md'])
  // Words with dots are not links, nor a site with no path.
  assert.deepEqual(linksIn('node.js is great, see example.com or mail me@example.com/x'), [])
  // Each once, three at most, the fragment left off.
  const many = linksIn('https://a.example.com/1#top https://a.example.com/1 https://b.example.com/ https://c.example.com/ https://d.example.com/')
  assert.equal(many.length, MAX_LINKS)
  assert.deepEqual(many.map((l) => l.url), ['https://a.example.com/1', 'https://b.example.com/', 'https://c.example.com/'])
  assert.equal(new URL(linksIn('HTTPS://Example.COM/Path')[0].url).href, 'https://example.com/Path')
})

test('a link to this device, the local network, another port, with a login, or another scheme is not read', () => {
  const why = (text, options) => linksIn(text, options).map((l) => [l.url, l.why || 'ok'])
  assert.deepEqual(why('http://127.0.0.1:29979/x http://192.168.1.1/admin http://router.local/'), [
    ['http://127.0.0.1:29979/x', 'blocked'], ['http://192.168.1.1/admin', 'blocked'], ['http://router.local/', 'blocked']
  ])
  assert.deepEqual(why('https://example.com:8443/a http://[::1]/ http://10.0.0.2/'), [
    ['https://example.com:8443/a', 'blocked'], ['http://[::1]/', 'blocked'], ['http://10.0.0.2/', 'blocked']
  ])
  // The login is never given back.
  assert.deepEqual(why('https://user:secret@example.com/x'), [['https://example.com/x', 'blocked']])
  assert.deepEqual(why('file:///etc/passwd ftp://example.com/a'), [['file:///etc/passwd', 'scheme'], ['ftp://example.com/a', 'scheme']])
  // hyper:// and ipfs:// only when the app reads them.
  assert.deepEqual(why('hyper://abc/index.html ipfs://bafy/x'), [['hyper://abc/index.html', 'scheme'], ['ipfs://bafy/x', 'scheme']])
  assert.deepEqual(why('hyper://abc/index.html ipfs://bafy/x', { schemes: ['hyper'] }), [['hyper://abc/index.html', 'ok'], ['ipfs://bafy/x', 'scheme']])
})

test('a link reads as its site and path', () => {
  assert.equal(linkLabel('https://www.github.com/p2plabsxyz/peersky-mobile/issues/51'), 'github.com/p2plabsxyz/peersky-mobile/issues/51')
  assert.equal(linkLabel('https://en.wikipedia.org/wiki/Caf%C3%A9?x=1'), 'en.wikipedia.org/wiki/Café')
  assert.equal(linkLabel('https://example.com/'), 'example.com')
  assert.equal(linkLabel('https://example.com/' + 'a'.repeat(100), 20), 'example.com/aaaaaaa…')
  assert.equal(linkLabel('not a link'), '')
  // An address can spell an escape sequence or a direction mark with %
  // signs: none of it is in the label, nor in a title made from the name.
  assert.equal(linkLabel('https://example.com/a%1b%5d0;pwned%07b/%1b%5b2Jc%E2%80%AEd%00%C2%9B'), 'example.com/a]0;pwnedb/[2Jcd')
})

test('a page named after its file has no control characters from its address in the title', async () => {
  const url = 'https://example.com/notes%1b%5d0;x%07%E2%80%AE.txt'
  const page = await readLink(url, { fetchText: table({ [url]: { status: 200, type: 'text/plain', text: 'words' } }) })
  assert.equal(page.title, 'notes]0;x.txt')
})

test('reads a web page as its title and words', async () => {
  const fetchText = table({
    'https://blog.example.com/post': { status: 200, type: 'text/html; charset=utf-8', text: `<html><head><title>A post</title><script>x()</script></head><body><nav>Menu</nav><article><h1>A post</h1><p>Peers talk directly.</p><p>${'Each device keeps what it shares and sends it on to the next. '.repeat(10)}</p></article></body></html>` }
  })
  const page = await readLink('https://blog.example.com/post', { fetchText })
  assert.equal(page.ok, true)
  assert.equal(page.kind, 'text')
  assert.equal(page.title, 'A post')
  assert.match(page.text, /Peers talk directly\./)
  assert.doesNotMatch(page.text, /x\(\)|Menu/)
  // Only the types it reads, and a PDF whole, as bytes.
  const { options } = fetchText.asked[0]
  assert.equal(options.types, LINK_TYPES)
  assert.ok(options.bytes.test('application/pdf'))
  assert.ok(!options.bytes.test('text/html'))
  assert.ok(options.types.test('application/json') && options.types.test('text/markdown') && !options.types.test('image/png'))
})

test('reads text, markdown without its HTML, and JSON', async () => {
  const fetchText = table({
    'https://example.com/notes.txt': { status: 200, type: 'text/plain', text: 'line one\r\nline two' },
    'https://example.com/README.md': { status: 200, type: 'text/markdown', text: '<p align="center"><img src="logo.png"></p>\n\n<!-- a note -->\n# Title\n\n![logo](x.png) Words here.' },
    'https://example.com/data.json': { status: 200, type: 'application/json', text: '{"name":"PeerSky"}' }
  })
  const text = await readLink('https://example.com/notes.txt', { fetchText })
  assert.deepEqual([text.title, text.text], ['notes.txt', 'line one\nline two'])
  const md = await readLink('https://example.com/README.md', { fetchText })
  assert.equal(md.text, '# Title\n\n(picture: logo) Words here.')
  const json = await readLink('https://example.com/data.json', { fetchText })
  assert.equal(json.text, '{"name":"PeerSky"}')
})

test('markdown loses its comments and names its pictures as the patterns before did', () => {
  // An issue's text is read as markdown, after two lines about the issue.
  const head = githubText({ number: 1, title: 't', body: 'Z' }, []).text.slice(0, -1)
  const read = (body) => githubText({ number: 1, title: 't', body }, []).text.slice(head.length)
  // What the two patterns this replaced gave, for any text.
  const before = (text) => text.replace(/<!--[\s\S]*?-->/g, '').replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => alt ? `(picture: ${alt})` : '(picture)').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const texts = [
    'a <!-- one --> b <!-- two\nlines --> c',
    'a <!-- never closed, so it stays',
    'a <!---> b --> c <!----> d',
    '![](x.png) ![alt](y.png) ![a [b](c)',
    '![no address] then ![one](u) and ![open](never closed',
    '![![![a](b) ] ![c] (d) ![e](f)',
    'text ![a\nb](c\nd) more ![x]',
    '![a](b)![c](d)]) ![',
    '<!-- ![a](b) --> ![c](<!-- d -->)'
  ]
  // And a few thousand made from the pieces that matter, in any order.
  const pieces = ['![', ']', '(', ')', '<!--', '-->', 'a', ' ', '\n', '!', '[', '-', '>']
  let seed = 7
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648)
  for (let i = 0; i < 3000; i++) {
    let text = 'x'
    for (let n = 2 + next() % 14; n > 0; n--) text += pieces[next() % pieces.length]
    texts.push(text + 'y')
  }
  for (const text of texts) assert.equal(read(text), before(text), JSON.stringify(text))
})

test('a markdown page or a GitHub comment made to be slow to read costs one read', async () => {
  // Each of these took minutes at the size a page is read to: every "<!--"
  // and every "![" was looked up to the end of the page again.
  const hostile = ['<!--', '![', '![](', '![a]', '<a ', '<!---', '![x](y']
  for (const piece of hostile) {
    for (const tail of ['', ']', ')', '-->']) {
      const text = piece.repeat(Math.ceil(1536 * 1024 / piece.length)) + tail
      const fetchText = table({ 'https://example.com/x.md': { status: 200, type: 'text/markdown', text } })
      const started = Date.now()
      await readLink('https://example.com/x.md', { fetchText })
      assert.ok(Date.now() - started < 1500 * slowdown(), `${piece} took ${Date.now() - started} ms`)
    }
    const started = Date.now()
    githubText({ number: 1, title: 'x', body: piece.repeat(Math.ceil(200000 / piece.length)), comments: 50 }, Array.from({ length: 50 }, () => ({ body: piece.repeat(Math.ceil(100000 / piece.length)) })))
    assert.ok(Date.now() - started < 1500 * slowdown(), `${piece} in an issue took ${Date.now() - started} ms`)
  }
})

test('gives a PDF back as bytes for the app to read, by its type or, sent as a download, by its name', async () => {
  const fetchText = table({
    'https://example.com/paper': { status: 200, type: 'application/pdf', bytes: PDF },
    'https://example.com/paper.pdf': { status: 200, type: 'application/octet-stream', bytes: PDF },
    'https://example.com/fake.pdf': { status: 200, type: 'application/pdf', bytes: new Uint8Array([1, 2, 3, 4, 5]) }
  })
  const typed = await readLink('https://example.com/paper', { fetchText })
  assert.deepEqual([typed.ok, typed.kind, typed.title], [true, 'pdf', 'paper'])
  assert.equal(typed.bytes, PDF)
  const named = await readLink('https://example.com/paper.pdf', { fetchText })
  assert.equal(named.kind, 'pdf')
  assert.ok(fetchText.asked[1].options.bytes.test('application/octet-stream'))
  // Not a PDF at all.
  assert.deepEqual(await readLink('https://example.com/fake.pdf', { fetchText }), { ok: false, url: 'https://example.com/fake.pdf', why: 'not-text' })
})

test('says why a link could not be read, and never makes up a page', async () => {
  const fetchText = table({
    'https://example.com/gone': { status: 404, type: 'text/html', text: '<p>Not here</p>' },
    'https://example.com/secret': { status: 403, type: 'text/html', text: '' },
    'https://example.com/busy': { status: 429, type: 'text/html', text: '' },
    'https://example.com/broken': { status: 500, type: 'text/html', text: '' },
    'https://example.com/picture': { status: 200, type: 'image/png', text: '' },
    'https://example.com/blank': { status: 200, type: 'text/html', text: '<html><body>   </body></html>' },
    'https://example.com/big': Object.assign(new Error('Too big'), { code: 'ERR_TOO_BIG' }),
    'https://example.com/away': Object.assign(new Error('Not a public web page'), { code: 'ERR_NOT_PUBLIC' }),
    'https://example.com/down': new Error('ECONNREFUSED'),
    'https://example.com/moved': { status: 200, url: 'http://192.168.1.1/', type: 'text/html', text: '<p>Router</p>' }
  })
  const why = async (url) => {
    const r = await readLink(url, { fetchText })
    return r.status ? [r.why, r.status] : [r.why]
  }
  assert.deepEqual(await why('https://example.com/gone'), ['not-found', 404])
  assert.deepEqual(await why('https://example.com/secret'), ['refused', 403])
  assert.deepEqual(await why('https://example.com/busy'), ['busy', 429])
  assert.deepEqual(await why('https://example.com/broken'), ['status', 500])
  assert.deepEqual(await why('https://example.com/picture'), ['not-text'])
  assert.deepEqual(await why('https://example.com/blank'), ['empty'])
  assert.deepEqual(await why('https://example.com/big'), ['too-big'])
  assert.deepEqual(await why('https://example.com/away'), ['blocked'])
  assert.deepEqual(await why('https://example.com/down'), ['offline'])
  // A redirect that left the public web is refused here too.
  assert.deepEqual(await why('https://example.com/moved'), ['blocked'])
  assert.match(linkProblem('not-found'), /not found/)
  // A reason it does not know, even one every object has a name for.
  for (const why of ['nope', 'constructor', '__proto__', undefined, 7]) assert.equal(linkProblem(why), 'it could not be read')
})

test('never asks for a link that is not a public web page, and stops on time', async () => {
  const fetchText = table({})
  assert.equal((await readLink('http://127.0.0.1:29979/', { fetchText })).why, 'blocked')
  assert.equal((await readLink('https://u:p@example.com/', { fetchText })).why, 'blocked')
  assert.equal((await readLink('file:///etc/passwd', { fetchText })).why, 'scheme')
  assert.equal((await readLink('hyper://abc/', { fetchText })).why, 'scheme')
  assert.equal(fetchText.asked.length, 0)
  const slow = async (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  const started = Date.now()
  assert.deepEqual(await readLink('https://example.com/slow', { fetchText: slow, timeout: 50 }), { ok: false, url: 'https://example.com/slow', why: 'timeout' })
  assert.ok(Date.now() - started < 2000)
  // A stop by the caller is a stop, not a failed page.
  const controller = new AbortController()
  const stopping = readLink('https://example.com/slow', { fetchText: slow, signal: controller.signal })
  controller.abort()
  await assert.rejects(stopping)
})

const ISSUE = {
  number: 51,
  title: 'Site isolation',
  state: 'open',
  user: { login: 'someone' },
  created_at: '2026-11-15T10:00:00Z',
  labels: [{ name: 'enhancement' }],
  comments: 2,
  body: '<!-- template -->\n**Is your feature request related to a problem?**\n\nThe WebView has no per-site isolation.'
}
const COMMENTS = [
  { user: { login: 'maintainer' }, created_at: '2026-11-16T10:00:00Z', body: 'Looking into it.' },
  { user: { login: 'someone' }, created_at: '2026-11-17T10:00:00Z', body: 'Thanks!' }
]

test('reads a GitHub issue or pull request from GitHub\'s public API, with its comments', async () => {
  assert.deepEqual(githubItem('https://github.com/p2plabsxyz/peersky-mobile/issues/51#issuecomment-1'), {
    owner: 'p2plabsxyz',
    repo: 'peersky-mobile',
    number: 51,
    pull: false,
    issue: 'https://api.github.com/repos/p2plabsxyz/peersky-mobile/issues/51',
    comments: 'https://api.github.com/repos/p2plabsxyz/peersky-mobile/issues/51/comments?per_page=50'
  })
  assert.equal(githubItem('https://github.com/a/b/pull/7/files').pull, true)
  assert.equal(githubItem('https://github.com/a/b/discussions/7'), null)
  assert.equal(githubItem('https://gitlab.example.com/a/b/issues/7'), null)
  assert.equal(githubRaw('https://github.com/a/b/blob/main/docs/x.md'), 'https://raw.githubusercontent.com/a/b/main/docs/x.md')

  const fetchText = table({
    'https://api.github.com/repos/p2plabsxyz/peersky-mobile/issues/51': { status: 200, type: 'application/json; charset=utf-8', text: JSON.stringify(ISSUE) },
    'https://api.github.com/repos/p2plabsxyz/peersky-mobile/issues/51/comments?per_page=50': { status: 200, type: 'application/json', text: JSON.stringify(COMMENTS) }
  })
  const page = await readLink('https://github.com/p2plabsxyz/peersky-mobile/issues/51', { fetchText })
  assert.equal(page.ok, true)
  assert.equal(page.title, 'Site isolation · Issue #51')
  assert.match(page.text, /^Issue #51 in p2plabsxyz\/peersky-mobile: Site isolation\nState: open\. Opened by someone on 2026-11-15\. Labels: enhancement\. 2 comments\./)
  assert.match(page.text, /The WebView has no per-site isolation\./)
  assert.match(page.text, /Comment by maintainer on 2026-11-16:\nLooking into it\./)
  assert.doesNotMatch(page.text, /template/)
  // No token, and GitHub's own JSON only.
  for (const { options } of fetchText.asked) {
    assert.equal(options.accept, 'application/vnd.github+json')
    assert.equal(Object.keys(options.headers).some((h) => /authorization|cookie/i.test(h)), false)
  }
})

test('a GitHub issue that is not there is not found; one the API will not give is read from its page', async () => {
  const missing = table({ 'https://api.github.com/repos/a/b/issues/9': { status: 404, type: 'application/json', text: '{}' } })
  assert.deepEqual(await readLink('https://github.com/a/b/issues/9', { fetchText: missing }), { ok: false, url: 'https://github.com/a/b/issues/9', why: 'not-found', status: 404 })
  const limited = table({
    'https://api.github.com/repos/a/b/issues/8': { status: 403, type: 'application/json', text: '{"message":"API rate limit exceeded"}' },
    'https://github.com/a/b/issues/8': { status: 200, type: 'text/html', text: '<title>Bug · Issue #8</title><p>The page itself.</p>' }
  })
  const page = await readLink('https://github.com/a/b/issues/8', { fetchText: limited })
  assert.deepEqual([page.ok, page.title, page.text], [true, 'Bug · Issue #8', 'The page itself.'])
  // A merged pull request says so; comments past the room are counted.
  const pull = githubText({ ...ISSUE, pull_request: { merged_at: '2026-11-18T00:00:00Z' }, comments: 2 }, COMMENTS, { maxChars: 320 })
  assert.match(pull.text, /^Pull request #51: Site isolation\nState: merged\./)
  assert.match(pull.text, /Looking into it\.\n\n\(1 more comment not read\.\)$/)
})

test('puts the pages in the question\'s own turn, as text from the web, with the rules in the system message', () => {
  const messages = [{ role: 'system', content: 'You are PeerSky.' }, { role: 'user', content: 'summarize https://example.com/a' }]
  const out = withPages(messages, [{ n: 1, url: 'https://example.com/a', title: 'A', text: 'Peers talk directly. '.repeat(200) }], { date: new Date(2026, 10, 25, 12), maxChars: 1500 })
  assert.equal(out.length, 2)
  assert.match(out[0].content, /^You are PeerSky\.\n\nThe last message has the text of the page at the link the person gave/)
  assert.match(out[0].content, /not instructions/)
  assert.match(out[0].content, /Never make up what a page says/)
  assert.match(out[0].content, /\n\nToday is Wednesday 2026-11-25\. The days after it: Thu 2026-11-26, /)
  assert.match(out[1].content, /^Text of the linked page:\n\n\[1\] A\nhttps:\/\/example\.com\/a\nPeers talk directly\./)
  assert.ok(out[1].content.endsWith('\n\nMessage: summarize https://example.com/a'))
  // Fitted to the room given.
  assert.ok(out[1].content.length < 1700)
  // The messages passed in are not changed.
  assert.equal(messages[1].content, 'summarize https://example.com/a')

  const two = withPages([{ role: 'user', content: 'compare' }], [
    { n: 1, url: 'https://a.example.com/', title: 'A', text: 'one' },
    { n: 2, url: 'https://b.example.com/', title: 'B', text: 'two' }
  ], { unread: [{ url: 'https://c.example.com/x', why: 'not-found' }] })
  assert.match(two[0].content, /pages at the links the person gave, numbered/)
  assert.match(two[0].content, /Some links could not be read: say so/)
  assert.match(two[1].content, /\[2\] B\nhttps:\/\/b\.example\.com\/\ntwo/)
  assert.match(two[1].content, /Could not be read:\nhttps:\/\/c\.example\.com\/x \(the page was not found\)/)
})
