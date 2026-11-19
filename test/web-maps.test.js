import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  askedForPlace, nominatimRequest, parseNominatim, mapTiles, worldPixel, tileUrl, duckDuckGoMapsUrl, OSM_ATTRIBUTION, MAX_TILES
} from '../lib/web/index.js'

test('finds the place a question asks about', () => {
  const cases = {
    'Where is the Eiffel Tower?': 'Eiffel Tower',
    'where is Lisbon': 'Lisbon',
    'where is mount everest located?': 'mount everest',
    'best restaurants in Lisbon': 'Lisbon',
    'directions to Central Park from Times Square': 'Central Park',
    'directions to times square': 'times square',
    'How do I get to Shinjuku Station?': 'Shinjuku Station',
    'map of japan': 'japan',
    'show me Kyoto on a map': 'Kyoto',
    'what is the address of the Louvre?': 'Louvre',
    '¿dónde está Madrid?': 'Madrid',
    'Où se trouve Lyon ?': 'Lyon',
    'Wo liegt Hamburg?': 'Hamburg',
    'hey, where is Machu Picchu?': 'Machu Picchu'
  }
  for (const [q, place] of Object.entries(cases)) assert.equal(askedForPlace(q)?.place, place, q)
  // Places around one: the pin goes on the area, the full map shows the kind.
  assert.deepEqual(askedForPlace('Cafes near Shibuya'), { place: 'Shibuya', search: 'Cafes near Shibuya' })
})

test('never fires on questions that are not about a place', () => {
  for (const q of [
    'Where is the settings page?', 'where are my bookmarks?', 'Where is the bug in this code?', 'where is she from',
    'Where is Taylor Swift from?', 'how do I get to the next level', 'how do I get to sleep', 'cafes near me',
    'where is the nearest hospital', 'Where is the closest Starbucks?', 'directions to the airport', 'where is the download folder',
    'Where is the Settings button in PeerSky?', 'What is the capital of France?', 'Explain how maps work', 'where do I find my downloads',
    'restaurants in town', 'Where is the file saved?', 'where is the remote', 'where is it', 'Where is P2PMD?', 'how far is it to the moon',
    'Write a poem about Paris', '', null
  ]) assert.equal(askedForPlace(q), null, String(q))
})

test('asks Nominatim for one result and reads it, refusing anything malformed', () => {
  assert.deepEqual(nominatimRequest('  Eiffel   Tower '), {
    url: 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=Eiffel%20Tower',
    method: 'GET',
    headers: { Accept: 'application/json' }
  })
  const reply = JSON.stringify([{ lat: '48.8582599', lon: '2.2945006', name: 'Tour Eiffel', display_name: 'Tour Eiffel,\u0007 Paris, France', boundingbox: ['48.8574753', '48.8590453', '2.2933119', '2.2956897'] }])
  assert.deepEqual(parseNominatim(reply), {
    lat: 48.8582599, lon: 2.2945006, name: 'Tour Eiffel', label: 'Tour Eiffel, Paris, France', bbox: [48.8574753, 48.8590453, 2.2933119, 2.2956897]
  })
  for (const bad of ['', 'not json', '[]', '{}', '[null]', JSON.stringify([{ lat: '91', lon: '0' }]), JSON.stringify([{ lat: 'x', lon: '0' }])]) assert.equal(parseNominatim(bad), null, bad)
  // A box that makes no sense is dropped, the point kept.
  assert.equal(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', boundingbox: ['5', '1', '0', '0'] }])).bbox, null)
})

test('draws a map from at most six tiles, with the place in the middle', () => {
  const p = worldPixel(0, 0, 1)
  assert.deepEqual(p, { x: 256, y: 256 })
  assert.equal(tileUrl(3, 4, 5), 'https://tile.openstreetmap.org/3/4/5.png')
  const map = mapTiles({ lat: 48.8582599, lon: 2.2945006, bbox: [48.8574753, 48.8590453, 2.2933119, 2.2956897] })
  assert.equal(map.zoom, 15)
  assert.deepEqual(map.pin, { left: 200, top: 100 })
  assert.ok(map.tiles.length >= 2 && map.tiles.length <= 6)
  // The tiles cover the whole map, and every tile overlaps it.
  for (const [x, y] of [[0, 0], [map.width - 1, 0], [0, map.height - 1], [map.width - 1, map.height - 1], [200, 100]]) {
    assert.ok(map.tiles.some((t) => x >= t.left && x < t.left + 256 && y >= t.top && y < t.top + 256), `${x},${y}`)
  }
  for (const t of map.tiles) {
    assert.ok(t.left > -256 && t.left < map.width && t.top > -256 && t.top < map.height)
    assert.equal(t.url, tileUrl(t.zoom, t.x, t.y))
  }
  // A country fits by zooming out.
  assert.ok(mapTiles({ lat: 36, lon: 138, bbox: [20, 46, 122, 154] }).zoom <= 5)
  // Anywhere, any size: never more than six tiles, never past the poles,
  // and across the date line the tiles wrap.
  for (const lat of [0, 60, 85, -85]) {
    for (const lon of [-179.99, 0, 179.99]) {
      for (const [width, height] of [[100, 100], [400, 200], [512, 256], [2000, 2000]]) {
        const m = mapTiles({ lat, lon, bbox: null }, { width, height })
        assert.ok(m.tiles.length <= MAX_TILES)
        for (const t of m.tiles) assert.ok(t.x >= 0 && t.x < 2 ** m.zoom && t.y >= 0 && t.y < 2 ** m.zoom)
      }
    }
  }
})

test('the map opens DuckDuckGo Maps on the place found, not one of that name near the person', async () => {
  const { mapsSearch } = await import('../lib/web/index.js')
  const park = { name: 'Central Park', label: 'Central Park, New York County, New York, 11025, United States' }
  assert.equal(mapsSearch({ place: 'Central Park', search: 'Central Park' }, park), 'Central Park, New York, United States')
  assert.equal(mapsSearch({ place: 'Eiffel Tower', search: 'Eiffel Tower' }, { label: 'Tour Eiffel, 5, Avenue Anatole France, Quartier du Gros-Caillou, Paris 7e Arrondissement, Paris, Île-de-France, France métropolitaine, 75007, France' }), 'Tour Eiffel, Avenue Anatole France, France')
  // Places around one keep their words; a place found with no label, its name.
  assert.equal(mapsSearch({ place: 'Shibuya', search: 'cafes near Shibuya' }, park), 'cafes near Shibuya')
  assert.equal(mapsSearch({ place: 'Lisbon', search: 'Lisbon' }, null), 'Lisbon')
  assert.equal(mapsSearch({ place: 'Lisbon', search: 'Lisbon' }, { label: 'Lisboa' }), 'Lisbon')
})

test('the map opens DuckDuckGo Maps, and says whose map it is', () => {
  assert.equal(duckDuckGoMapsUrl('cafes near Shibuya'), 'https://duckduckgo.com/?q=cafes%20near%20Shibuya&iaxm=maps')
  assert.equal(duckDuckGoMapsUrl('a&b=c#d'), 'https://duckduckgo.com/?q=a%26b%3Dc%23d&iaxm=maps')
  assert.equal(OSM_ATTRIBUTION, '© OpenStreetMap contributors')
})

test('Nominatim is asked one at a time, a second apart, in order', async () => {
  const { oneAtATime } = await import('../lib/web/index.js')
  let clock = 0
  const starts = []
  const sleep = async (ms) => { clock += ms }
  const find = oneAtATime(async (place) => { starts.push([place, clock]); if (place === 'bad') throw new Error('no'); return place.toUpperCase() }, { now: () => clock, sleep })
  const results = await Promise.allSettled(['a', 'bad', 'c'].map((p) => find(p)))
  assert.deepEqual(results.map((r) => r.status === 'fulfilled' ? r.value : 'failed'), ['A', 'failed', 'C'])
  assert.deepEqual(starts, [['a', 0], ['bad', 1000], ['c', 2000]])
  // One stopped while it waited is not sent.
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(find('d', { signal: controller.signal }))
  assert.equal(starts.length, 3)
})
