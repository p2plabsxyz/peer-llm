import { test } from 'node:test'
import assert from 'node:assert/strict'
import { faviconUrl, imageType, imageDataUrl, toBase64, MAX_ICON_BYTES } from '../lib/web/index.js'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const ICO = Uint8Array.from([0, 0, 1, 0, 1, 0, 16, 16])
const GIF = new TextEncoder().encode('GIF89a....')
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
const WEBP = new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ')
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

test('a site\'s icon comes from DuckDuckGo\'s icon service, for public sites only', () => {
  assert.equal(faviconUrl('example.com'), 'https://icons.duckduckgo.com/ip3/example.com.ico')
  assert.equal(faviconUrl('Docs.Example.ORG'), 'https://icons.duckduckgo.com/ip3/docs.example.org.ico')
  // A name in another script goes as its ASCII form.
  assert.equal(faviconUrl('bücher.example'), null)
  assert.equal(faviconUrl('bücher.de'), 'https://icons.duckduckgo.com/ip3/xn--bcher-kva.de.ico')
  for (const bad of ['localhost', '192.168.1.1', '127.0.0.1', 'router', 'printer.local', 'example.com/x', 'a@example.com', 'example.com:8080', '', null, 'x'.repeat(300) + '.com']) {
    assert.equal(faviconUrl(bad), null, String(bad))
  }
})

test('only raster pictures pass, by what the bytes are, never SVG', () => {
  assert.equal(imageType('image/png', PNG), 'image/png')
  assert.equal(imageType('image/x-icon', ICO), 'image/x-icon')
  assert.equal(imageType('image/vnd.microsoft.icon', ICO), 'image/x-icon')
  // An .ico that is really a PNG shows as a PNG.
  assert.equal(imageType('image/x-icon', PNG), 'image/png')
  assert.equal(imageType('image/gif', GIF), 'image/gif')
  assert.equal(imageType('image/jpeg; charset=binary', JPEG), 'image/jpeg')
  assert.equal(imageType('image/webp', WEBP), 'image/webp')
  assert.equal(imageType('image/svg+xml', SVG), null)
  assert.equal(imageType('image/png', SVG), null)
  assert.equal(imageType('text/html', PNG), null)
  assert.equal(imageType('', PNG), null)
  // A narrower list: map tiles are PNG only.
  assert.equal(imageType('image/jpeg', JPEG, ['image/png']), null)
  assert.equal(imageType('image/png', GIF, ['image/png']), null)
})

test('a picture becomes a data: URL within its size limit', () => {
  assert.equal(toBase64(new TextEncoder().encode('')), '')
  assert.equal(toBase64(new TextEncoder().encode('f')), 'Zg==')
  assert.equal(toBase64(new TextEncoder().encode('fo')), 'Zm8=')
  assert.equal(toBase64(new TextEncoder().encode('foobar')), 'Zm9vYmFy')
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 37) & 255)
  assert.equal(toBase64(bytes), Buffer.from(bytes).toString('base64'))
  assert.equal(imageDataUrl('image/png', PNG), 'data:image/png;base64,' + Buffer.from(PNG).toString('base64'))
  const big = new Uint8Array(MAX_ICON_BYTES + 1)
  big.set(PNG)
  assert.equal(imageDataUrl('image/png', big), null)
  assert.ok(imageDataUrl('image/png', big, { maxBytes: 64 * 1024 }))
  assert.equal(imageDataUrl('image/svg+xml', SVG), null)
  assert.equal(imageDataUrl('image/png', new Uint8Array(0)), null)
})
