// A small map for a question about a place: "where is the Eiffel Tower?",
// "cafes near Shibuya", "directions to Central Park". The place is found
// with OpenStreetMap's Nominatim and drawn from its tiles. The app fetches
// both (with its own network rules) and must follow their usage policies:
// an identifying User-Agent, at most one Nominatim request a second, no
// search as you type, results cached, and "© OpenStreetMap contributors"
// shown on the map.
//
// Plain JavaScript with no dependencies, for Node, Bare and React Native.

export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'
export const OSM_TILE_URL = 'https://tile.openstreetmap.org'
export const OSM_ATTRIBUTION = '© OpenStreetMap contributors'
export const OSM_COPYRIGHT_URL = 'https://www.openstreetmap.org/copyright'
export const TILE_SIZE = 256
export const MAX_TILES = 6

const MAX_PLACE = 120
const MAX_JSON = 256 * 1024

// Kinds of places people ask for around somewhere: "cafes near Shibuya".
export const PLACE_KINDS = 'cafes?|caf[eé]s|coffee shops?|coffee|restaurants?|bars?|pubs?|hotels?|hostels?|museums?|galleries|parks?|beaches|beach|hospitals?|clinics?|pharmac(?:y|ies)|supermarkets?|grocery stores?|bakery|bakeries|shops?|stores?|malls?|gyms?|libraries|library|schools?|universities|train stations?|stations?|bus stops?|airports?|atms?|banks?|parking|car parks?|gas stations?|petrol stations?|campsites?|zoos?|cinemas?|theaters?|theatres?|temples?|churches|church|mosques?|markets?|places to eat|things to see|attractions'

// Words that make "where is ..." about something other than a place: a
// file, a button, a bug, the person's own things.
const NOT_A_PLACE = /(?<![\p{L}\p{N}])(?:my|your|our|his|her|their|its|it|this|that|these|those|i|me|you|we|they|file|files|folder|folders|button|setting|settings|menu|tab|tabs|page|option|options|password|code|bug|bugs|error|errors|function|variable|data|download|downloads|bookmark|bookmarks|extension|extensions|app|apps|screen|icon|cursor|log|logs|cache|cookie|cookies|config|server|database|repo|commit|disk|memory|model|models|peersky|p2pmd|peerchat|hyperdrive|peertunes|peerpad|ai chat|problem|issue|mistake|difference|money|love|god|waldo|the rest|everyone|everybody|someone|somebody|anyone|nearest|closest|near me|nearby|here|there|town|city|the area|area|downtown|neighbou?rhood|vicinity|world|level|sleep|bed|work|school|home)(?![\p{L}\p{N}])|\d{3,}|[`/\\@#<>{}[\]=]/u
// What follows a place in "where is X located" and in questions that are
// not about where something is: "where is X stored", "where is she from".
const PLACE_TAIL = /\s+(?:located|situated|found|on (?:a|the) map|exactly|now|today)$/
const NOT_WHERE = /\s(?:from|stored|saved|kept|defined|declared|set|configured|used|called|mentioned|written|born|buried|going|headed|hiding)$/

const LEADS = /^(?:(?:hey|hi|hello|ok|okay|so|and|please|pls|quick question|can you tell me|could you tell me|do you know|tell me|show me|i wonder|i want to know)[\s,]+)*/
const WHERE = /^(?:where(?:'s| is| are| was)|where exactly is) (.+)$/
const WHERE_OTHER = /^(?:dónde (?:está|queda|se encuentra)|donde (?:esta|queda|se encuentra)|où (?:est|se trouve|se situe)|ou (?:est|se trouve)|wo (?:ist|liegt|befindet sich)|onde (?:fica|é|está|esta|se encontra)|dov'è|dove (?:si trova|è|e)) (.+)$/
const GO_TO = /^(?:(?:give me |show me |get )?directions to|(?:the )?(?:best )?route to) (.+?)(?: from .+)?$/
// "how do I get to ..." may be about anything ("the next level"): only
// with a name.
const GET_TO = /^(?:how (?:do|can|would) (?:i|we|you) get to|how to get to|how far is it to|(?:the )?(?:best )?way to) (.+?)(?: from .+)?$/
const MAP_OF = /^(?:(?:show|give) me )?(?:a )?map of (.+)$|^(?:show (?:me )?)?(.+?) on (?:a|the) map$/
const ADDRESS = /^(?:what(?:'s| is) )?(?:the )?(?:location|address) of (.+)$/
const NEAR = new RegExp(`^(?:(?:find|list|show me|any|best|good|cheap|nice|top|recommend|recommended|are there|where are(?: the)?|where can i find)\\s+)*(?:(?:some|a few|the|good|best|cheap|nice|top|\\d+)\\s+)*(${PLACE_KINDS})\\s+(?:near|around|close to|in|at)\\s+(.+)$`, 'u')

// A place name as given, without the words around it.
function tidy (text) {
  return text.replace(/^(?:the|a|an)\s+/, '').replace(PLACE_TAIL, '').replace(/^["']|["']$/g, '').trim()
}

// The same span in the original text, so its capitals are kept.
function original (raw, lower, part) {
  const at = lower.lastIndexOf(part)
  return at < 0 ? part : raw.slice(at, at + part.length)
}

// A place to look up: a name, not the person's things or a kind of place
// on its own ("the airport" is the nearest one, which only they know).
const GENERIC = new RegExp(`^(?:${PLACE_KINDS}|airport|station|hospital|beach)$`, 'u')

function placeOk (place) {
  if (!place || place.length > MAX_PLACE || place.split(/\s+/).length > 8) return false
  const lower = place.toLowerCase()
  return !NOT_A_PLACE.test(lower) && !GENERIC.test(lower)
}

/**
 * The place a question asks about, for a map, or null.
 * @param {string} text The question.
 * @returns {{ place: string, search: string } | null} place is what to look
 *   up and pin ("Shibuya"); search is what to show around it on a full map
 *   ("cafes near Shibuya").
 */
export function askedForPlace (text) {
  const raw = String(text ?? '').slice(0, 400).normalize('NFKC').replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim()
    .replace(/[?!.。？！]+$/u, '').replace(/^[¿¡]+/, '').trim()
  if (!raw || raw.includes('\n')) return null
  const lower = raw.toLocaleLowerCase('en-US')
  const text1 = lower.replace(LEADS, '')
  const keep = (part) => tidy(original(raw, lower, part))

  let m = NEAR.exec(text1)
  if (m) {
    const place = keep(m[2])
    if (!placeOk(place) || /^(?:me|here|us|you)$/i.test(place)) return null
    return { place, search: `${original(raw, lower, m[1])} near ${place}` }
  }
  m = GO_TO.exec(text1) || MAP_OF.exec(text1) || ADDRESS.exec(text1)
  if (m) {
    const place = keep(m[1] || m[2])
    return placeOk(place) ? { place, search: place } : null
  }
  m = GET_TO.exec(text1)
  if (m) {
    const place = keep(m[1])
    return placeOk(place) && /^\p{Lu}/u.test(place) ? { place, search: place } : null
  }
  m = WHERE.exec(text1) || WHERE_OTHER.exec(text1)
  if (m) {
    const rest = m[1]
    if (NOT_WHERE.test(rest)) return null
    const located = PLACE_TAIL.test(rest)
    const place = keep(rest)
    if (!placeOk(place)) return null
    // A bare "where is ..." needs a name: "Where is Lisbon", not "where is
    // the remote". "located" and the other forms say it is a place.
    if (!located && !/^\p{Lu}/u.test(place)) return null
    return { place, search: place }
  }
  return null
}

/** The Nominatim request that finds a place: one result, as JSON. */
export function nominatimRequest (place) {
  const q = String(place ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_PLACE)
  return {
    url: `${NOMINATIM_URL}?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`,
    method: 'GET',
    headers: { Accept: 'application/json' }
  }
}

function inRange (n, low, high) {
  return Number.isFinite(n) && n >= low && n <= high
}

/**
 * The place in Nominatim's reply, or null.
 * @returns {{ lat: number, lon: number, name: string, label: string,
 *   bbox: [number, number, number, number] | null } | null} bbox is
 *   [south, north, west, east].
 */
export function parseNominatim (text) {
  let list
  try {
    list = JSON.parse(String(text ?? '').slice(0, MAX_JSON))
  } catch {
    return null
  }
  const hit = Array.isArray(list) ? list[0] : null
  if (!hit || typeof hit !== 'object') return null
  const lat = Number(hit.lat)
  const lon = Number(hit.lon)
  if (!inRange(lat, -90, 90) || !inRange(lon, -180, 180)) return null
  // No control characters in a label a page shows.
  let label = ''
  for (const ch of String(hit.display_name ?? '').slice(0, 600)) {
    const c = ch.codePointAt(0)
    label += c < 32 || (c >= 0x7f && c <= 0x9f) ? ' ' : ch
  }
  label = label.replace(/\s+/g, ' ').trim().slice(0, 300)
  const name = (String(hit.name ?? '').trim() || label.split(',')[0] || '').slice(0, 120)
  let bbox = null
  if (Array.isArray(hit.boundingbox) && hit.boundingbox.length === 4) {
    const [south, north, west, east] = hit.boundingbox.map(Number)
    if (inRange(south, -90, 90) && inRange(north, -90, 90) && inRange(west, -180, 180) && inRange(east, -180, 180) && south <= north) bbox = [south, north, west, east]
  }
  return { lat, lon, name, label, bbox }
}

const MAX_LAT = 85.05112878

// A point's position in pixels on the whole map at a zoom level.
export function worldPixel (lat, lon, zoom) {
  const size = TILE_SIZE * 2 ** zoom
  const phi = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI / 180
  return {
    x: (lon + 180) / 360 * size,
    y: (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2 * size
  }
}

/** The address of one OpenStreetMap tile. */
export function tileUrl (zoom, x, y) {
  return `${OSM_TILE_URL}/${zoom}/${x}/${y}.png`
}

// The zoom at which a place's box fills most of the map, between minZoom
// and maxZoom.
function zoomFor (bbox, width, height, minZoom, maxZoom) {
  if (!bbox) return Math.min(maxZoom, 14)
  const [south, north, west, east] = bbox
  for (let z = maxZoom; z > minZoom; z--) {
    const a = worldPixel(north, west, z)
    const b = worldPixel(south, east, z)
    if (Math.abs(b.x - a.x) <= width * 0.8 && Math.abs(b.y - a.y) <= height * 0.8) return z
  }
  return minZoom
}

/**
 * The tiles for a map of `width` by `height` pixels with the place in the
 * middle. A map up to 512 by 256 pixels takes at most six tiles.
 * @param {{ lat: number, lon: number, bbox?: number[] | null }} place
 * @returns {{ zoom: number, width: number, height: number,
 *   tiles: Array<{ zoom: number, x: number, y: number, url: string, left: number, top: number }>,
 *   pin: { left: number, top: number } }}
 */
export function mapTiles (place, { width = 400, height = 200, minZoom = 2, maxZoom = 15, maxTiles = MAX_TILES } = {}) {
  const w = Math.max(64, Math.min(2 * TILE_SIZE, Math.round(width)))
  const h = Math.max(64, Math.min(TILE_SIZE, Math.round(height)))
  const zoom = zoomFor(place.bbox, w, h, minZoom, maxZoom)
  const center = worldPixel(place.lat, place.lon, zoom)
  const left = center.x - w / 2
  const top = center.y - h / 2
  const count = 2 ** zoom
  const tiles = []
  for (let ty = Math.floor(top / TILE_SIZE); ty <= Math.floor((top + h - 1) / TILE_SIZE); ty++) {
    if (ty < 0 || ty >= count) continue
    for (let tx = Math.floor(left / TILE_SIZE); tx <= Math.floor((left + w - 1) / TILE_SIZE); tx++) {
      const x = ((tx % count) + count) % count
      tiles.push({ zoom, x, y: ty, url: tileUrl(zoom, x, ty), left: Math.round(tx * TILE_SIZE - left), top: Math.round(ty * TILE_SIZE - top) })
    }
  }
  return { zoom, width: w, height: h, tiles: tiles.slice(0, maxTiles), pin: { left: w / 2, top: h / 2 } }
}

/** DuckDuckGo Maps for a place, which the map opens when clicked. */
export function duckDuckGoMapsUrl (place) {
  return `https://duckduckgo.com/?q=${encodeURIComponent(String(place ?? '').replace(/\s+/g, ' ').trim().slice(0, 200))}&iaxm=maps`
}

// Nominatim allows one request a second from an app.
export const NOMINATIM_INTERVAL = 1000

/**
 * `fn`, called one at a time with at least `interval` ms between the starts
 * of two calls, in the order asked. A call whose signal aborts while it
 * waits is dropped from the line.
 * @param {(...args) => Promise} fn
 * @returns {(...args) => Promise} Takes the same arguments; an options
 *   object last with a `signal` is honoured while waiting.
 */
export function oneAtATime (fn, { interval = NOMINATIM_INTERVAL, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let line = Promise.resolve()
  let last = -Infinity
  return (...args) => {
    const signal = args.at(-1)?.signal
    const turn = line.then(async () => {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : Object.assign(new Error('Stopped'), { code: 'ERR_ABORTED' })
      const wait = last + interval - now()
      if (wait > 0) await sleep(wait)
      last = now()
      return fn(...args)
    })
    // The next call waits for this one to start and settle, not to succeed.
    line = turn.catch(() => {})
    return turn
  }
}

/**
 * What DuckDuckGo Maps searches when the map is clicked: the place as
 * Nominatim found it, with its area and country ("Central Park, New York,
 * United States"), so it opens the place on the map and not one of that
 * name near the person. Places around one ("cafes near Shibuya") keep the
 * words they were asked with.
 * @param {{ place: string, search: string }} asked askedForPlace's
 * @param {{ name?: string, label?: string } | null} found parseNominatim's
 */
export function mapsSearch (asked, found) {
  if (!asked || asked.search !== asked.place) return asked?.search || ''
  // Postcodes, house numbers and counties say little to a map search
  // ("New York County" finds a shop of that name).
  const parts = String(found?.label || '').split(',').map((p) => p.trim())
    .filter((p) => p && !/\d/.test(p) && !/\b(?:county|district|municipality|prefecture|arrondissement|borough|ward)\b/i.test(p))
  if (parts.length < 2) return asked.place
  const picked = [parts[0], parts[1], parts[parts.length - 1]]
  return [...new Set(picked)].join(', ').slice(0, 200)
}
