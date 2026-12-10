// fetchText for web search from the terminal: public addresses only, checked
// at every redirect, no cookies, size limits, only text read.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { makeFetchText, publicLookup, MAX_REDIRECTS } from '../lib/cli/fetch.js'

test('local and private addresses are refused before anything is sent', async () => {
  let asked = 0
  const fetchText = makeFetchText({ lookup: (host, opts, cb) => { asked++; cb(null, [{ address: '10.0.0.5', family: 4 }]) } })
  for (const url of ['http://127.0.0.1/', 'http://localhost/', 'http://192.168.1.1/', 'http://[::1]/', 'https://example.org:8443/', 'http://me:pw@example.org/', 'file:///etc/passwd', 'http://router/']) {
    await assert.rejects(fetchText(url), { code: 'ERR_NOT_PUBLIC' }, url)
  }
  assert.equal(asked, 0)
  // A public-looking name that resolves to the local network.
  await assert.rejects(fetchText('https://intranet-name.example.org/'), { code: 'ERR_NOT_PUBLIC' })
  assert.equal(asked, 1)
})

test('a name with any private address among its addresses is refused', async () => {
  const lookup = publicLookup({ lookup: (host, opts, cb) => cb(null, [{ address: '93.184.215.14', family: 4 }, { address: '127.0.0.1', family: 4 }]) })
  await assert.rejects(new Promise((resolve, reject) => lookup('mixed.example.org', { all: true }, (err, a) => err ? reject(err) : resolve(a))), { code: 'ERR_NOT_PUBLIC' })
  const ok = publicLookup({ lookup: (host, opts, cb) => cb(null, [{ address: '93.184.215.14', family: 4 }]) })
  const got = await new Promise((resolve, reject) => ok('fine.example.org', {}, (err, address) => err ? reject(err) : resolve(address)))
  assert.equal(got, '93.184.215.14')
})

// A server on this device stands in for the web: test.example resolves to
// it, and only that name counts as public here.
async function stand (t, handler) {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers })
    handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port
  const fetchText = makeFetchText({
    lookup: (host, opts, cb) => host === 'test.example' ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, [{ address: '10.1.1.1', family: 4 }]),
    isPublic: (a) => a === '127.0.0.1',
    isPublicUrl: (u) => /^http:\/\/test\.example:\d+\//.test(u),
    maxBytes: 1000
  })
  return { fetchText, seen, base: `http://test.example:${port}` }
}

test('pages are read without cookies, redirects checked, at most 3', async (t) => {
  const { fetchText, seen, base } = await stand(t, (req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/set') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'id=secret' })
      return res.end('<p>hi</p>')
    }
    if (u.pathname === '/away') {
      res.writeHead(302, { location: 'http://127.0.0.2/admin' })
      return res.end()
    }
    if (u.pathname === '/loop') {
      res.writeHead(301, { location: '/loop?n=' + (Number(u.searchParams.get('n') || 0) + 1) })
      return res.end()
    }
    if (u.pathname === '/post') {
      res.writeHead(303, { location: '/done' })
      return res.end()
    }
    if (u.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('x'.repeat(50_000))
    }
    if (u.pathname === '/zip') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
      return res.end(zlib.gzipSync('y'.repeat(50_000)))
    }
    if (u.pathname === '/png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(Buffer.alloc(5000))
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('page ' + u.pathname)
  })

  const first = await fetchText(base + '/set', { headers: { Cookie: 'mine=1', Authorization: 'Bearer x' } })
  assert.equal(first.status, 200)
  assert.equal(first.text, '<p>hi</p>')
  const second = await fetchText(base + '/other')
  assert.equal(second.text, 'page /other')
  for (const s of seen) {
    assert.equal(s.headers.cookie, undefined)
    assert.equal(s.headers.authorization, undefined)
  }

  await assert.rejects(fetchText(base + '/away'), { code: 'ERR_NOT_PUBLIC' })
  await assert.rejects(fetchText(base + '/loop'), { code: 'ERR_TOO_MANY_REDIRECTS' })
  assert.equal(seen.filter((s) => s.url.startsWith('/loop')).length, MAX_REDIRECTS + 1)

  const posted = await fetchText(base + '/post', { method: 'POST', body: 'q=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
  assert.equal(posted.text, 'page /done')
  assert.equal(posted.url, base + '/done')
  assert.equal(seen.find((s) => s.url === '/done').method, 'GET')

  // Read up to the limit, after decompressing too.
  assert.equal((await fetchText(base + '/big')).text.length, 1000)
  assert.equal((await fetchText(base + '/zip')).text, 'y'.repeat(1000))
  // Not text: not read.
  assert.deepEqual(await fetchText(base + '/png'), { status: 200, url: base + '/png', type: 'image/png', text: '' })
})

test('a stop ends the request', async (t) => {
  const { fetchText, base } = await stand(t, () => {})
  const controller = new AbortController()
  const pending = fetchText(base + '/slow', { signal: controller.signal })
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(pending)
})

// The links in a question also read JSON and Markdown (a GitHub issue comes
// as JSON), with the Accept and API version they ask for. A PDF is never
// read here, whatever is asked.
test('a caller may ask for JSON and Markdown, never a PDF, with its own Accept', async (t) => {
  const { fetchText, seen, base } = await stand(t, (req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname === '/issue') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end('{"title":"A bug"}')
    }
    res.writeHead(200, { 'content-type': 'application/pdf' })
    return res.end('%PDF-1.7')
  })
  const types = /^(text\/html|application\/json)\b/i
  const json = await fetchText(`${base}/issue`, { types, accept: 'application/vnd.github+json', headers: { 'X-GitHub-Api-Version': '2022-11-28', Cookie: 'id=1' } })
  assert.equal(json.text, '{"title":"A bug"}')
  assert.equal(seen[0].headers.accept, 'application/vnd.github+json')
  assert.equal(seen[0].headers['x-github-api-version'], '2022-11-28')
  assert.equal(seen[0].headers.cookie, undefined)
  // Without types, JSON is not read; a PDF never is.
  assert.equal((await fetchText(`${base}/issue`)).text, '')
  assert.equal((await fetchText(`${base}/paper.pdf`, { types: /^application\/pdf\b/i })).text, '')
  // An Accept that is not one is not sent.
  await fetchText(`${base}/issue`, { accept: 'text/html\r\nCookie: x' })
  assert.match(seen.at(-1).headers.accept, /^text\/html,application\/xhtml\+xml/)
})
