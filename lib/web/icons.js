// Small pictures a web search shows: each source's site icon, and a map's
// tiles. The app fetches them; these say where from, and check that what
// came back is a plain raster picture before it is shown, as a data: URL.
//
// Site icons come from DuckDuckGo's icon service, which already returned
// these sites as results, so it learns nothing new from the request.

import { isPublicHttpUrl } from './url.js'

export const ICON_SERVICE = 'https://icons.duckduckgo.com/ip3/'
export const MAX_ICON_BYTES = 32 * 1024
// Raster pictures only: an SVG can carry scripts and links.
export const ICON_TYPES = Object.freeze(['image/png', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/gif', 'image/jpeg', 'image/webp'])

/**
 * The address of a site's icon, or null for a host that is not a public
 * web site.
 * @param {string} host A host name, as in https://<host>/.
 */
export function faviconUrl (host) {
  const value = String(host ?? '').trim()
  if (!value || value.length > 253 || /[/\\?#@:\s]/.test(value)) return null
  let url
  try {
    url = new URL(`https://${value}/`)
  } catch {
    return null
  }
  if (!isPublicHttpUrl(url) || !/^[a-z0-9.-]+$/.test(url.hostname)) return null
  return `${ICON_SERVICE}${url.hostname}.ico`
}

// The kind of picture the bytes start with, whatever the server said.
function sniff (b) {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png'
  if (b.length >= 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && (b[4] | b[5]) !== 0) return 'image/x-icon'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

/**
 * The type to show a picture as, or null. Both what the server said
 * (contentType) and what the bytes are must be one of `types`; the bytes
 * decide which (a site's .ico is often a PNG).
 * @param {string} contentType
 * @param {Uint8Array} bytes
 * @param {string[]} [types]
 */
export function imageType (contentType, bytes, types = ICON_TYPES) {
  const said = String(contentType ?? '').split(';')[0].trim().toLowerCase()
  if (!types.includes(said) || !bytes || typeof bytes.length !== 'number') return null
  const is = sniff(bytes)
  if (!is) return null
  return types.includes(is) || (is === 'image/x-icon' && types.includes('image/vnd.microsoft.icon')) ? is : null
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Bytes as base64, in any runtime. */
export function toBase64 (bytes) {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63]
  }
  if (i < bytes.length) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8)
    out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63] + (i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63] : '=') + '='
  }
  return out
}

/**
 * A picture as a data: URL, or null when it is not one of `types` (see
 * imageType) or is bigger than maxBytes.
 */
export function imageDataUrl (contentType, bytes, { types = ICON_TYPES, maxBytes = MAX_ICON_BYTES } = {}) {
  if (!bytes || bytes.length === 0 || bytes.length > maxBytes) return null
  const type = imageType(contentType, bytes, types)
  return type ? `data:${type};base64,${toBase64(bytes)}` : null
}
