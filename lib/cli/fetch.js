// fetchText for web search from a terminal (@p2plabs/peer-llm/web): the pages
// a search reads, fetched by Node the way the web module asks.
//
// Only public web pages: http or https on the usual ports, with a name that
// resolves to public addresses only, and the connection made to the address
// that was checked, so a name cannot point somewhere else in between. Every
// redirect is checked the same way before it is followed, at most 3. No
// cookies are kept or sent, no login. A page is read up to 1.5 MB, after
// decompressing, and only text is read at all.

import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import zlib from 'node:zlib'
import { isIP } from 'node:net'
import { isPublicHttpUrl, isPublicAddress } from '../web/url.js'

export const MAX_PAGE_BYTES = 1536 * 1024
export const MAX_REDIRECTS = 3
// The longest one request may take, whatever the caller's signal says.
const TIMEOUT = 15_000
const ACCEPT = 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1'
const USER_AGENT = 'Mozilla/5.0 (compatible; peer-llm)'
const READABLE = /^(text\/|application\/xhtml\+xml)/i
// Headers a caller may set; anything else (Cookie, Authorization) is not sent.
// GitHub's API asks for its version.
const ALLOWED_HEADERS = new Set(['content-type', 'accept', 'accept-language', 'x-github-api-version'])
// An Accept a caller may send, as the links in a question ask for theirs.
const ACCEPT_VALUE = /^[\w.+*/=;, -]{1,300}$/
// Never read here, whatever a caller asks: this chat has no PDF reader, and
// pictures or archives say nothing to a model as text.
const NEVER = /^(application\/(pdf|x-pdf|octet-stream|zip)|image\/|audio\/|video\/)/i

export class FetchError extends Error {
  constructor (message, code) {
    super(message)
    this.name = 'FetchError'
    this.code = code
  }
}

function stopped (signal) {
  return signal?.reason instanceof Error ? signal.reason : new FetchError('Stopped', 'ERR_ABORTED')
}

// A lookup for http.request that refuses a name with any address that is
// not public, and gives the connection only the addresses it checked.
export function publicLookup ({ lookup = dns.lookup, isPublic = isPublicAddress } = {}) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    const host = String(hostname).replace(/^\[|\]$/g, '')
    if (isIP(host)) {
      if (!isPublic(host)) return callback(new FetchError('Not a public web page', 'ERR_NOT_PUBLIC'))
      const family = isIP(host)
      return options?.all ? callback(null, [{ address: host, family }]) : callback(null, host, family)
    }
    lookup(host, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err)
      const list = Array.isArray(addresses) ? addresses : []
      if (list.length === 0 || !list.every((a) => isPublic(a.address))) {
        return callback(new FetchError('Not a public web page', 'ERR_NOT_PUBLIC'))
      }
      if (options?.all) return callback(null, list.map((a) => ({ address: a.address, family: a.family })))
      callback(null, list[0].address, list[0].family)
    })
  }
}

function charsetOf (type) {
  const match = /charset\s*=\s*"?([\w.:-]{1,40})/i.exec(type || '')
  return match ? match[1].toLowerCase() : 'utf-8'
}

function decode (buf, type) {
  try {
    return new TextDecoder(charsetOf(type)).decode(buf)
  } catch {
    return new TextDecoder('utf-8').decode(buf)
  }
}

function decompressor (encoding) {
  const e = String(encoding || '').trim().toLowerCase()
  if (!e || e === 'identity') return null
  if (e === 'gzip' || e === 'x-gzip') return zlib.createGunzip()
  if (e === 'deflate') return zlib.createInflate()
  if (e === 'br') return zlib.createBrotliDecompress()
  return undefined
}

// fetchText(url, { method, headers, body, signal, types, accept }) ->
// { status, url, type, text }. types: a pattern for the Content-Types read
// as text, in place of text pages only (the links in a question also read
// JSON and Markdown); accept: the Accept header for them. A PDF is never
// read. isPublic and lookup are for tests.
export function makeFetchText ({ lookup = dns.lookup, isPublic = isPublicAddress, isPublicUrl = isPublicHttpUrl, maxBytes = MAX_PAGE_BYTES, locale = 'en-US' } = {}) {
  const safeLookup = publicLookup({ lookup, isPublic })
  const once = (url, { method, headers, body, signal, types, accept }) => new Promise((resolve, reject) => {
    const target = new URL(url)
    const mod = target.protocol === 'https:' ? https : http
    const readable = (type) => !NEVER.test(type) && (types instanceof RegExp ? types.test(type) : READABLE.test(type))
    const sendHeaders = {
      Accept: typeof accept === 'string' && ACCEPT_VALUE.test(accept) ? accept : ACCEPT,
      'Accept-Language': `${locale},en;q=0.8`,
      'Accept-Encoding': 'gzip, deflate, br',
      'User-Agent': USER_AGENT
    }
    for (const [name, value] of Object.entries(headers || {})) {
      if (ALLOWED_HEADERS.has(name.toLowerCase())) sendHeaders[name] = String(value)
    }
    if (body !== undefined) sendHeaders['Content-Length'] = Buffer.byteLength(body)
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onabort)
      fn(value)
    }
    const req = mod.request(target, {
      method,
      headers: sendHeaders,
      lookup: safeLookup,
      // No connection reused from another request, so no address that was
      // checked for another name.
      agent: false
    })
    const fail = (err) => {
      finish(reject, err)
      req.destroy()
    }
    const onabort = () => fail(stopped(signal))
    const timer = setTimeout(() => fail(new FetchError('The page took too long', 'ERR_TIMEOUT')), TIMEOUT)
    signal?.addEventListener?.('abort', onabort, { once: true })
    req.on('error', fail)
    req.on('response', (res) => {
      const type = String(res.headers['content-type'] || '')
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        finish(resolve, { redirect: res.headers.location, status: res.statusCode })
        req.destroy()
        return
      }
      if (!readable(type)) {
        res.resume()
        finish(resolve, { status: res.statusCode, type, text: '' })
        req.destroy()
        return
      }
      const unzip = decompressor(res.headers['content-encoding'])
      if (unzip === undefined) {
        res.resume()
        finish(resolve, { status: res.statusCode, type, text: '' })
        req.destroy()
        return
      }
      const stream = unzip ? res.pipe(unzip) : res
      const chunks = []
      let size = 0
      const done = () => finish(resolve, { status: res.statusCode, type, text: decode(Buffer.concat(chunks, size), type) })
      stream.on('data', (chunk) => {
        if (settled) return
        const room = maxBytes - size
        const part = chunk.byteLength > room ? chunk.subarray(0, room) : chunk
        chunks.push(part)
        size += part.byteLength
        if (size >= maxBytes) {
          done()
          req.destroy()
          unzip?.destroy()
        }
      })
      stream.on('end', done)
      stream.on('error', fail)
      res.on('aborted', () => fail(new FetchError('The page stopped sending', 'ERR_ABORTED')))
    })
    if (body !== undefined) req.write(body)
    req.end()
  })

  return async function fetchText (url, { method = 'GET', headers = {}, body, signal, types = null, accept = null } = {}) {
    let current = String(url)
    let m = String(method || 'GET').toUpperCase()
    let b = body
    for (let hops = 0; ; hops++) {
      if (!isPublicUrl(current)) throw new FetchError('Not a public web page', 'ERR_NOT_PUBLIC')
      if (signal?.aborted) throw stopped(signal)
      const res = await once(current, { method: m, headers, body: b, signal, types, accept })
      if (!res.redirect) return { status: res.status, url: current, type: res.type, text: res.text }
      if (hops >= MAX_REDIRECTS) throw new FetchError('Too many redirects', 'ERR_TOO_MANY_REDIRECTS')
      let next
      try {
        next = new URL(res.redirect, current).href
      } catch {
        throw new FetchError('Bad redirect', 'ERR_NOT_PUBLIC')
      }
      current = next
      // A redirect after a POST asks again with GET, as browsers do, except
      // 307 and 308.
      if (res.status !== 307 && res.status !== 308) {
        m = 'GET'
        b = undefined
      }
    }
  }
}
