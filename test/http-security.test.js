// Who may use the local API, and how much: loopback only, the Host check
// against DNS rebinding, browser origins and CORS, the optional key, body
// limits, bad JSON, requests at once, and a route header no device name can
// break.

import test from 'node:test'
import assert from 'node:assert/strict'
import { jpegBytes, base64 } from './helpers/pictures.js'
import http from 'node:http'
import net from 'node:net'
import { createServer, MAX_BODY } from '../lib/node/http.js'
import { FakeMesh, HELLO, request, open, raw, waitFor } from './helpers/fake-mesh.js'

async function start (t, opts = {}, mesh = new FakeMesh()) {
  const api = await createServer(mesh, { port: 0, ...opts })
  t.after(() => api.close())
  return { api, mesh, url: api.url }
}

const post = (url, path, body, headers) => request(url, { method: 'POST', path, body, headers })
const chat = { model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: 'hi' }], stream: false }

// Listening.

test('only listens on loopback', async (t) => {
  const mesh = new FakeMesh()
  for (const host of ['0.0.0.0', '::', '192.168.1.5', 'example.com']) {
    await assert.rejects(createServer(mesh, { host, port: 0 }), { code: 'ERR_NOT_LOOPBACK' }, host)
  }
  const local = await createServer(mesh, { host: 'localhost', port: 0 })
  t.after(() => local.close())
  assert.match(local.url, /^http:\/\/(127\.0\.0\.1|\[::1\]):\d+$/)
  assert.equal((await request(local.url, { path: '/api/version' })).status, 200)
  await assert.rejects(createServer({}, { port: 0 }), TypeError)
  await assert.rejects(createServer(mesh, { port: 0, apiKey: 42 }), TypeError)
})

test('an error on the listening socket is logged, not thrown', async (t) => {
  // Unheard, it would end the app the API runs in.
  const logs = []
  let server = null
  const create = http.createServer
  http.createServer = (...args) => (server = create(...args))
  let api
  try {
    api = await createServer(new FakeMesh(), { port: 0, log: (line) => logs.push(line) })
  } finally {
    http.createServer = create
  }
  t.after(() => api.close())
  // What a failed accept() gives, as when file descriptors run out.
  const err = Object.assign(new Error('accept EMFILE'), { code: 'EMFILE', syscall: 'accept' })
  assert.doesNotThrow(() => server.emit('error', err))
  assert.deepEqual(logs, ['local API: accept EMFILE'])
  assert.equal((await request(api.url, { path: '/api/version' })).status, 200)
})

test('a port already in use rejects with EADDRINUSE, so the app can pick another', async (t) => {
  const { api, mesh } = await start(t)
  await assert.rejects(createServer(mesh, { port: api.port }), { code: 'EADDRINUSE' })
  // The first one is still fine.
  assert.equal((await request(api.url, { path: '/api/version' })).status, 200)
})

// The Host check.

test('the Host header must name this machine', async (t) => {
  const { api, url, mesh } = await start(t)
  const port = api.port
  const good = [
    `127.0.0.1:${port}`, '127.0.0.1', `localhost:${port}`, 'LOCALHOST', 'localhost.', `[::1]:${port}`, '[::1]',
    `app.localhost:${port}`, '127.0.0.2', '0.0.0.0', `[::]:${port}`,
    // Open WebUI in Docker Desktop.
    'host.docker.internal:11434'
  ]
  for (const host of good) {
    const res = await request(url, { path: '/api/version', headers: { Host: host } })
    assert.equal(res.status, 200, host)
  }
  const bad = [
    'evil.example', `evil.example:${port}`, '127.0.0.1.nip.io', 'localhost.evil.example', 'mac.local', 'docker.internal',
    '192.168.1.10', `10.0.0.2:${port}`, '[::2]', '[::1]x', '[::1', 'localhost:99999999', 'localhost:1:2', 'x'.repeat(300)
  ]
  for (const host of bad) {
    const ollama = await request(url, { path: '/api/tags', headers: { Host: host } })
    assert.equal(ollama.status, 403, host)
    assert.deepEqual(ollama.json, { error: 'Forbidden: the Host header must name this machine' })
    const openai = await request(url, { path: '/v1/models', headers: { Host: host } })
    assert.equal(openai.status, 403, host)
    assert.equal(openai.json.error.type, 'permission_error')
    assert.equal(openai.json.error.param, null)
  }
  // A DNS-rebinding page is same-origin with its own name: the Host check is
  // what stops it, before anything runs.
  const rebound = await post(url, '/api/chat', chat, { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` })
  assert.equal(rebound.status, 403)
  const preflight = await request(url, { method: 'OPTIONS', path: '/api/chat', headers: { Host: `evil.example:${port}`, Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST' } })
  assert.equal(preflight.status, 403)
  assert.equal(mesh.calls.length, 0)
})

test('an HTTP/1.0 tool that sends no Host still gets in', async (t) => {
  const { url } = await start(t)
  const answer = await raw(url, 'GET /api/version HTTP/1.0\r\n\r\n')
  assert.match(answer, /^HTTP\/1\.1 200 /)
  assert.ok(answer.endsWith('{"version":"0.18.3"}'))
})

// Browser origins.

test('browser origins: loopback pages and app webviews in, everything else out', async (t) => {
  const { url, mesh } = await start(t)
  const allowed = [
    'http://localhost:3000', 'http://127.0.0.1:8080', 'https://localhost', 'http://[::1]:5173', 'HTTP://LOCALHOST:3000',
    'vscode-webview://1a2b3c', 'vscode-file://vscode-app', 'app://-', 'tauri://localhost'
  ]
  for (const origin of allowed) {
    const res = await request(url, { path: '/api/tags', headers: { Origin: origin } })
    assert.equal(res.status, 200, origin)
    assert.equal(res.headers['access-control-allow-origin'], origin)
    assert.equal(res.headers['access-control-expose-headers'], 'X-Peer-LLM-Route')
    assert.match(res.headers.vary, /Origin/)
    assert.equal(res.headers['access-control-allow-credentials'], undefined)
  }
  const refused = [
    'https://evil.example', 'http://evil.example', 'null', 'file://', 'hyper://abc123', 'ipfs://bafy', 'ipns://example.eth',
    'bt://infohash', 'bittorrent://x', 'magnet:?xt=urn:btih:x', 'web3://x.eth', 'hs://x', 'chrome-extension://abcdef',
    'moz-extension://abcdef', 'http://localhost.evil.example', 'http://127.0.0.1.nip.io', 'http://192.168.1.2:3000',
    'http://localhost:3000/page', 'http://0.0.0.0:3000'
  ]
  for (const origin of refused) {
    const res = await request(url, { path: '/api/tags', headers: { Origin: origin } })
    assert.equal(res.status, 403, origin)
    assert.deepEqual(res.json, { error: 'Forbidden: this origin may not use the local API' })
    assert.equal(res.headers['access-control-allow-origin'], undefined, origin)
    const openai = await post(url, '/v1/chat/completions', chat, { Origin: origin })
    assert.equal(openai.status, 403, origin)
    assert.equal(openai.json.error.type, 'permission_error')
  }
  // No Origin: an IDE, a CLI or a server. No CORS headers for it.
  const none = await request(url, { path: '/api/tags' })
  assert.equal(none.status, 200)
  assert.equal(none.headers['access-control-allow-origin'], undefined)
  assert.equal(none.headers['x-content-type-options'], 'nosniff')
  assert.equal(mesh.calls.length, 0)
})

test('a cross-site form post never reaches the mesh', async (t) => {
  // text/plain and form posts skip the preflight, so the 403 is the guard.
  const { url, mesh } = await start(t)
  for (const origin of ['https://evil.example', 'null']) {
    const res = await post(url, '/api/chat', JSON.stringify(chat), { Origin: origin, 'Content-Type': 'text/plain' })
    assert.equal(res.status, 403, origin)
  }
  assert.equal(mesh.calls.length, 0)
})

test('a page that sends no origin is told by Sec-Fetch-Site; programs send none', async (t) => {
  // A local file in an Electron app sends no Origin and reads the answer, as
  // its file privileges skip CORS. This is what it sends to 127.0.0.1.
  const { url, mesh } = await start(t)
  const file = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  for (const site of ['cross-site', 'same-site', 'Cross-Site', ' cross-site ', 'none, cross-site', 'unknown', '']) {
    const headers = { ...file, 'Sec-Fetch-Site': site }
    const res = await request(url, { path: '/api/tags', headers })
    assert.equal(res.status, 403, site)
    assert.deepEqual(res.json, { error: 'Forbidden: a page with no origin may not use the local API' })
    assert.equal(res.headers['access-control-allow-origin'], undefined)
    assert.equal((await post(url, '/api/chat', chat, headers)).status, 403, site)
    const openai = await post(url, '/v1/chat/completions', chat, headers)
    assert.equal(openai.status, 403, site)
    assert.equal(openai.json.error.type, 'permission_error')
  }
  // Its pictures, frames and form posts send no origin either.
  for (const [mode, dest, method] of [['no-cors', 'image', 'GET'], ['navigate', 'iframe', 'GET'], ['navigate', 'document', 'POST']]) {
    const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': mode, 'Sec-Fetch-Dest': dest }
    const res = method === 'GET' ? await request(url, { path: '/api/tags', headers }) : await post(url, '/api/chat', chat, headers)
    assert.equal(res.status, 403, dest)
  }
  assert.equal(mesh.calls.length, 0)

  // The person typing the address, and this server's own page.
  for (const site of ['none', 'same-origin']) {
    const res = await request(url, { path: '/api/tags', headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } })
    assert.equal(res.status, 200, site)
  }
  // Programs: curl and the SDKs send no Sec-Fetch header, and Node's fetch
  // only Sec-Fetch-Mode.
  assert.equal((await request(url, { path: '/api/tags', headers: { 'User-Agent': 'curl/8.7.1', Accept: '*/*' } })).status, 200)
  assert.equal((await request(url, { path: '/api/tags', headers: { 'Sec-Fetch-Mode': 'cors' } })).status, 200)
  const tags = await fetch(url + '/api/tags')
  assert.equal(tags.status, 200)
  assert.ok(Array.isArray((await tags.json()).models))
  // And no browser keeps an answer, which a page could read from its cache
  // (fetch's cache: 'force-cache') with no request for the API to judge.
  assert.equal(tags.headers.get('cache-control'), 'no-store')
  const answer = await fetch(url + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chat) })
  assert.equal(answer.status, 200)
  assert.equal((await answer.json()).object, 'chat.completion')
  // A page that sends its origin is judged by it, as before.
  const page = await request(url, { path: '/api/tags', headers: { ...file, 'Sec-Fetch-Site': 'same-site', Origin: 'http://localhost:3000' } })
  assert.equal(page.status, 200)
  assert.equal(page.headers['access-control-allow-origin'], 'http://localhost:3000')
  const evil = await request(url, { path: '/api/tags', headers: { ...file, Origin: 'https://evil.example' } })
  assert.deepEqual(evil.json, { error: 'Forbidden: this origin may not use the local API' })
})

test('preflight: 204 with the methods and headers clients send, never credentials', async (t) => {
  const { url } = await start(t)
  const res = await request(url, {
    method: 'OPTIONS',
    path: '/v1/chat/completions',
    headers: {
      Origin: 'vscode-webview://1a2b3c',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-stainless-os',
      'Access-Control-Request-Private-Network': 'true'
    }
  })
  assert.equal(res.status, 204)
  assert.equal(res.text, '')
  assert.equal(res.headers['access-control-allow-origin'], 'vscode-webview://1a2b3c')
  for (const method of ['GET', 'POST', 'OPTIONS']) assert.ok(res.headers['access-control-allow-methods'].split(', ').includes(method), method)
  const headers = res.headers['access-control-allow-headers'].toLowerCase().split(', ')
  for (const h of ['authorization', 'content-type', 'x-api-key', 'openai-beta', 'x-stainless-os', 'x-stainless-retry-count']) assert.ok(headers.includes(h), h)
  assert.equal(res.headers['access-control-max-age'], '43200')
  assert.equal(res.headers['access-control-allow-credentials'], undefined)
  assert.equal(res.headers['access-control-allow-private-network'], undefined)

  // A refused origin gets 403 on the preflight too.
  const evil = await request(url, { method: 'OPTIONS', path: '/api/chat', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } })
  assert.equal(evil.status, 403)
  assert.equal(evil.headers['access-control-allow-origin'], undefined)
  const nullOrigin = await request(url, { method: 'OPTIONS', path: '/api/chat', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' } })
  assert.equal(nullOrigin.status, 403)
  // Without an Origin it is a plain OPTIONS.
  const bare = await request(url, { method: 'OPTIONS', path: '/api/tags' })
  assert.equal(bare.status, 204)
  assert.ok(bare.headers.allow.includes('GET'))
})

test('configured origins, and loopback servers shut out under every loopback name', async (t) => {
  const { url } = await start(t, {
    origins: ['chrome-extension://abcdef*', 'https://app.example.com', 'hyper://*', 'null', 'file://*'],
    // PeerSky shows untrusted drive pages from this port.
    denyOrigins: ['http://127.0.0.1:47318']
  })
  const status = async (origin) => (await request(url, { path: '/api/version', headers: { Origin: origin } })).status
  assert.equal(await status('chrome-extension://abcdefgh'), 200)
  assert.equal(await status('https://app.example.com'), 200)
  assert.equal(await status('https://app.example.com.evil.example'), 403)
  assert.equal(await status('chrome-extension://other'), 403)
  // Listing them changes nothing for P2P pages, file pages and null.
  assert.equal(await status('hyper://abc'), 403)
  assert.equal(await status('null'), 403)
  assert.equal(await status('file://'), 403)
  for (const origin of ['http://127.0.0.1:47318', 'http://localhost:47318', 'http://[::1]:47318', 'http://LOCALHOST:47318']) {
    assert.equal(await status(origin), 403, origin)
  }
  assert.equal(await status('https://127.0.0.1:47318'), 200)
  assert.equal(await status('http://127.0.0.1:47319'), 200)
  assert.equal(await status('http://localhost:4731'), 200)

  // A pattern under one loopback name covers the others too.
  const wide = await start(t, { denyOrigins: ['http://localhost:*'] })
  const wideStatus = async (origin) => (await request(wide.url, { path: '/api/version', headers: { Origin: origin } })).status
  for (const origin of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:8080']) assert.equal(await wideStatus(origin), 403, origin)
  assert.equal(await wideStatus('https://localhost:3000'), 200)
  assert.equal(await wideStatus('vscode-webview://1a2b3c'), 200)
})

test('an origin list of * lets any web page in, but still not P2P or file pages', async (t) => {
  const { url } = await start(t, { origins: ['*'] })
  const status = async (origin) => (await request(url, { path: '/api/version', headers: { Origin: origin } })).status
  assert.equal(await status('https://anything.example'), 200)
  for (const origin of ['null', 'file://', 'hyper://abc', 'ipfs://bafy', 'bt://x']) assert.equal(await status(origin), 403, origin)
})

// The optional key.

test('the API key: bearer or x-api-key, compared without leaking its length', async (t) => {
  const { url, mesh } = await start(t, { apiKey: 'sekret-key' })
  const tags = (headers) => request(url, { path: '/api/tags', headers })
  const missing = await tags({})
  assert.equal(missing.status, 401)
  assert.equal(missing.headers['www-authenticate'], 'Bearer')
  assert.deepEqual(missing.json, { error: 'Invalid API key' })
  const openai = await request(url, { path: '/v1/models' })
  assert.equal(openai.status, 401)
  assert.deepEqual(openai.json, { error: { message: 'Invalid API key', type: 'authentication_error', param: null, code: null } })

  assert.equal((await tags({ Authorization: 'Bearer sekret-key' })).status, 200)
  assert.equal((await tags({ Authorization: 'bearer   sekret-key  ' })).status, 200)
  assert.equal((await tags({ 'x-api-key': 'sekret-key' })).status, 200)
  // Copilot's Ollama provider sends an empty bearer.
  for (const auth of ['Bearer ', 'Bearer wrong', 'Basic c2VrcmV0LWtleQ==', 'sekret-key', 'Bearer sekret-ke', 'Bearer sekret-keyy', 'Bearer ' + 'x'.repeat(4000)]) {
    assert.equal((await tags({ Authorization: auth })).status, 401, auth.slice(0, 20))
  }
  assert.equal((await tags({ 'x-api-key': '' })).status, 401)
  // Unknown paths say nothing without the key.
  assert.equal((await request(url, { path: '/api/nothing' })).status, 401)
  assert.equal((await post(url, '/api/chat', chat)).status, 401)
  assert.equal(mesh.calls.length, 0)
  // Heartbeats stay open, and a preflight carries no key.
  assert.equal((await request(url, { path: '/' })).status, 200)
  assert.equal((await request(url, { method: 'HEAD', path: '/' })).status, 200)
  assert.equal((await request(url, { path: '/health' })).status, 200)
  const preflight = await request(url, { method: 'OPTIONS', path: '/api/chat', headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST' } })
  assert.equal(preflight.status, 204)
  const ok = await post(url, '/api/chat', chat, { 'X-Api-Key': 'sekret-key' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.message.content, 'Hello there')
})

// Bodies.

test('a body over the limit gets 413 and the connection closes', async (t) => {
  const { url, mesh } = await start(t, { maxBody: 1024 })
  const big = { ...chat, messages: [{ role: 'user', content: 'x'.repeat(2000) }] }
  const ollama = await post(url, '/api/chat', big)
  assert.equal(ollama.status, 413)
  assert.equal(ollama.headers.connection, 'close')
  assert.deepEqual(ollama.json, { error: 'The request body is too large' })
  const openai = await post(url, '/v1/chat/completions', big)
  assert.equal(openai.status, 413)
  assert.deepEqual(openai.json, { error: { message: 'The request body is too large', type: 'invalid_request_error', param: null, code: null } })

  // Chunked, with no length to check first.
  const chunked = await new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url)
    const req = http.request({ host: hostname, port, method: 'POST', path: '/api/show', agent: false, headers: { 'Transfer-Encoding': 'chunked' } }, (res) => {
      let text = ''
      res.on('data', (d) => { text += d })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.write('{"model":"' + 'x'.repeat(800))
    req.write('y'.repeat(800) + '"}')
    req.end()
  })
  assert.equal(chunked.status, 413)
  assert.deepEqual(JSON.parse(chunked.text), { error: 'The request body is too large' })

  // Up to the limit is fine.
  const fits = await post(url, '/api/chat', { ...chat, messages: [{ role: 'user', content: 'x'.repeat(900) }] })
  assert.equal(fits.status, 200)
  assert.equal(mesh.calls.length, 1)
})

test('the default limit is 32 MiB, and a Content-Length over it is refused unread', async (t) => {
  const { url } = await start(t)
  assert.equal(MAX_BODY, 32 * 1024 * 1024)
  const answer = await raw(url, `POST /api/chat HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${MAX_BODY + 1}\r\n\r\n{"model":`, { endAfter: false })
  assert.match(answer, /^HTTP\/1\.1 413 /)
  assert.match(answer, /\r\nConnection: close\r\n/i)
  assert.ok(answer.endsWith('{"error":"The request body is too large"}'))
})

test('a client that leaves halfway through its body frees its place and is no server error', async (t) => {
  const logs = []
  const { url, api, mesh } = await start(t, { concurrency: 1, log: (line) => logs.push(line) })
  const socket = net.connect({ host: '127.0.0.1', port: api.port })
  let heard = ''
  socket.setEncoding('utf8')
  socket.on('data', (d) => { heard += d })
  socket.write('POST /api/chat HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: 100-continue\r\nContent-Length: 1000\r\n\r\n')
  // 100 Continue: the request is in and holds the one place.
  await waitFor(() => heard.includes('100 Continue'))
  assert.equal((await post(url, '/api/chat', chat)).status, 429)
  socket.write('{"model":"qwen3.5:0.8b","mess')
  socket.destroy()
  // The place comes free: a request soon gets in instead of a 429.
  const until = Date.now() + 3000
  let answer
  do answer = await post(url, '/api/chat', chat)
  while (answer.status === 429 && Date.now() < until)
  assert.equal(answer.status, 200)
  assert.deepEqual(logs, [])
  assert.equal(mesh.calls.length, 1)
})

test('/api/show and /api/pull take only a small body, inference a large one', async (t) => {
  // They are not counted against the requests at once.
  const { url, mesh } = await start(t)
  const long = 'x'.repeat(100 * 1024)
  for (const path of ['/api/show', '/api/pull']) {
    const res = await post(url, path, { model: long })
    assert.equal(res.status, 413, path)
    assert.equal(res.headers.connection, 'close')
    assert.deepEqual(res.json, { error: 'The request body is too large' })
  }
  assert.equal((await post(url, '/api/show', { model: 'qwen3.5:0.8b' })).status, 200)
  const big = await post(url, '/api/chat', { ...chat, messages: [{ role: 'user', content: long }] })
  assert.equal(big.status, 200)
  assert.equal(mesh.calls.length, 1)
})

test('a large image under the limit gets through', async (t) => {
  const { url, mesh } = await start(t)
  // About 12 MB on the wire, as a phone photo becomes in base64.
  const image = base64(Buffer.concat([jpegBytes(4032, 3024), Buffer.alloc(9 * 1024 * 1024 - 64)]))
  assert.ok(image.length > 11.9 * 1024 * 1024 && image.startsWith('/9j/'))
  const res = await post(url, '/api/chat', { ...chat, messages: [{ role: 'user', content: 'What is this?', images: [image] }] })
  assert.equal(res.status, 200)
  const [, part] = mesh.calls[0].body.messages[0].content
  assert.equal(part.image_url.url, 'data:image/jpeg;base64,' + image)
})

test('bodies that are not one JSON object get 400, whatever the Content-Type', async (t) => {
  const { url, mesh } = await start(t)
  const cases = [
    ['{', 'The request body is not valid JSON'],
    ['{"model":"qwen3.5:0.8b",}', 'The request body is not valid JSON'],
    ['[1,2]', 'The request body must be a JSON object'],
    ['"hi"', 'The request body must be a JSON object'],
    ['null', 'The request body must be a JSON object'],
    ['', 'missing request body'],
    ['   \n', 'missing request body']
  ]
  for (const [body, message] of cases) {
    const ollama = await post(url, '/api/chat', body)
    assert.equal(ollama.status, 400, body)
    assert.deepEqual(ollama.json, { error: message })
    const openai = await post(url, '/v1/chat/completions', body)
    assert.equal(openai.status, 400, body)
    assert.deepEqual(openai.json, { error: { message, type: 'invalid_request_error', param: null, code: null } })
  }
  assert.equal(mesh.calls.length, 0)
  // Ollama's docs use curl -d, which sends a form type; a BOM is fine too.
  const form = await post(url, '/api/chat', JSON.stringify(chat), { 'Content-Type': 'application/x-www-form-urlencoded' })
  assert.equal(form.status, 200)
  const bom = await post(url, '/api/chat', '\ufeff' + JSON.stringify(chat), { 'Content-Type': 'text/plain' })
  assert.equal(bom.status, 200)
})

// Requests at once.

test('more inference requests than allowed at once get 429; the rest keeps working', async (t) => {
  const { url, mesh } = await start(t, { concurrency: 2 })
  mesh.script = [{ wait: Infinity }]
  const first = open(url, { path: '/api/chat', body: chat })
  const second = open(url, { path: '/v1/chat/completions', body: { ...chat, stream: true } })
  await waitFor(() => mesh.active === 2)

  const ollama = await post(url, '/api/chat', chat)
  assert.equal(ollama.status, 429)
  assert.equal(ollama.headers['retry-after'], '1')
  assert.deepEqual(ollama.json, { error: 'Too many requests at once, try again shortly' })
  const openai = await post(url, '/v1/chat/completions', chat)
  assert.equal(openai.status, 429)
  assert.deepEqual(openai.json, { error: { message: 'Too many requests at once, try again shortly', type: 'rate_limit_error', param: null, code: null } })
  const generate = await post(url, '/api/generate', { model: 'qwen3.5:0.8b', prompt: 'hi' })
  assert.equal(generate.status, 429)
  assert.equal(mesh.calls.length, 2)
  // Discovery is not inference.
  assert.equal((await request(url, { path: '/api/tags' })).status, 200)
  assert.equal((await post(url, '/api/show', { model: 'qwen3.5:0.8b' })).status, 200)

  first.req.destroy()
  await waitFor(() => mesh.active === 1)
  mesh.script = HELLO
  const after = await post(url, '/api/chat', chat)
  assert.equal(after.status, 200)
  second.req.destroy()
  await waitFor(() => mesh.active === 0)
})

// The route header.

test('X-Peer-LLM-Route stays short ASCII whatever a device calls itself', async (t) => {
  const { url, mesh } = await start(t)
  mesh.route = {
    mode: 'pipeline',
    executorName: 'Akhilesh’s Mac\r\nSet-Cookie: a=b\u0000 ☃ 🚀 ' + 'z'.repeat(500),
    stages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  }
  const check = (value) => {
    assert.equal(typeof value, 'string')
    assert.match(value, /^[\x20-\x7e]+$/)
    assert.ok(value.length <= 512, String(value.length))
    const route = JSON.parse(value)
    assert.equal(route.mode, 'pipeline')
    assert.equal(route.stages, 3)
    assert.ok(route.executor.startsWith('Akhilesh’s MacSet-Cookie: a=b ☃ 🚀 z'))
    assert.ok(route.executor.length <= 48)
    assert.ok(!/[\r\n\0]/.test(route.executor))
  }
  const whole = await post(url, '/api/chat', chat, { Origin: 'vscode-webview://1a2b3c' })
  assert.equal(whole.status, 200)
  check(whole.headers['x-peer-llm-route'])
  assert.equal(whole.headers['set-cookie'], undefined)
  // A page may read it.
  assert.equal(whole.headers['access-control-expose-headers'], 'X-Peer-LLM-Route')
  const stream = await post(url, '/v1/chat/completions', { ...chat, stream: true })
  check(stream.headers['x-peer-llm-route'])

  // Odd modes and stage lists are left out, not passed on.
  mesh.route = { mode: 'pipe\r\nline', executorName: 42, stages: 'many' }
  const odd = await post(url, '/api/chat', chat)
  assert.deepEqual(JSON.parse(odd.headers['x-peer-llm-route']), { executor: '', mode: '', stages: 0 })
})
