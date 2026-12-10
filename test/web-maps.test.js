import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  askedForPlace, placeFits, namedAs, nominatimRequest, parseNominatim, mapTiles, worldPixel, tileUrl, duckDuckGoMapsUrl, OSM_ATTRIBUTION, MAX_TILES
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
  assert.deepEqual(askedForPlace('Cafes near Shibuya'), { place: 'Shibuya', search: 'Cafes near Shibuya', min: 0, sure: true })
})

test('finds the place in the ways people ask every day', () => {
  const cases = {
    'where is pune': 'pune',
    'wheres lisbon': 'lisbon',
    'where is the eiffel tower': 'eiffel tower',
    'where is New York City': 'New York City',
    'What are the best beaches in Bali?': 'Bali',
    'recommend a hotel in Tokyo': 'Tokyo',
    'hotels in Pune under 3000': 'Pune',
    'plan a hike near Seattle': 'Seattle',
    'plan a weekend trip to goa with friends': 'goa',
    'things to do in lisbon this weekend': 'lisbon',
    'what to see in Kyoto': 'Kyoto',
    'places to visit in Jaipur': 'Jaipur',
    'I am visiting Barcelona next week, what should I see?': 'Barcelona',
    'where should I eat in Rome': 'Rome',
    'Where can I find good pizza in Naples?': 'Naples',
    'hiking trails near Denver': 'Denver',
    'camping spots near Lake Tahoe': 'Lake Tahoe',
    'best time to visit Ladakh': 'Ladakh',
    'What can I do in Paris for 2 days': 'Paris',
    'Is Lisbon worth visiting?': 'Lisbon',
    '3 days in tokyo itinerary': 'tokyo',
    'Tell me about Hampi, where is it?': 'Hampi',
    'how do I get to the golden gate bridge': 'golden gate bridge'
  }
  for (const [q, place] of Object.entries(cases)) {
    assert.equal(askedForPlace(q)?.place, place, q)
    assert.equal(askedForPlace(q).sure, true, q)
  }
  // From one place to another: the pin is where it goes, the full map the way.
  assert.deepEqual(askedForPlace('directions from Pune to Mumbai'), { place: 'Mumbai', search: 'Pune to Mumbai', min: 0.2, sure: true })
  assert.equal(askedForPlace('how far is Pune from Mumbai').search, 'Mumbai to Pune')
  assert.equal(askedForPlace('distance between Delhi and Agra').search, 'Delhi to Agra')
  assert.equal(askedForPlace('how to reach Leh from Manali').search, 'Manali to Leh')
  assert.equal(askedForPlace('a road trip from Mumbai to Goa in December').search, 'Mumbai to Goa')
})

test('finds a place named after what is wanted, before "location", and in "from ... to ..." and "tell me about ..."', () => {
  assert.deepEqual(askedForPlace('good pizza in Brooklyn'), { place: 'Brooklyn', search: 'Brooklyn', min: 0.2, sure: true })
  assert.equal(askedForPlace('the best street food in Bangkok').place, 'Bangkok')
  assert.deepEqual(askedForPlace('Taj Mahal location'), { place: 'Taj Mahal', search: 'Taj Mahal', min: 0, sure: true })
  assert.equal(askedForPlace('Eiffel Tower address').place, 'Eiffel Tower')
  assert.deepEqual(askedForPlace('how do I get from Pune to Mumbai'), { place: 'Mumbai', search: 'Pune to Mumbai', min: 0.2, sure: true })
  // In small letters they may be anything: not searched for, and a map
  // only for a well-known place.
  for (const q of ['good pizza in brooklyn', 'taj mahal location', 'how do i get from pune to mumbai', 'how to go from beginner to expert']) {
    assert.equal(askedForPlace(q).sure, false, q)
    assert.equal(askedForPlace(q).min, 0.4, q)
  }
  // "tell me about Mumbai": never a reason to search, and a map only for a
  // well-known town, region or country of that name.
  const about = askedForPlace('tell me about Mumbai')
  assert.deepEqual(about, { place: 'Mumbai', search: 'Mumbai', min: 0.5, sure: false, area: true })
  assert.equal(placeFits(about, { importance: 0.715, category: 'place' }), true)
  assert.equal(placeFits(askedForPlace('tell me about Amazon'), { importance: 0.677, category: 'building' }), false)
  assert.equal(placeFits(askedForPlace('tell me about Apple'), { importance: 0.705, category: 'office' }), false)
  assert.equal(placeFits(askedForPlace('tell me about Einstein'), { importance: 0.38, category: 'railway' }), false)
  assert.equal(placeFits(askedForPlace('history of Rome'), { importance: 0.856, category: 'boundary' }), true)
  for (const q of ['best practices in React', 'good books in English', 'best movies in 2024', 'good luck in life', 'file location', 'current location',
    'ip address', 'email address', 'home address', 'server location', 'what is my location', 'tell me about Python', 'tell me about yourself',
    'tell me about the weather', 'tell me a joke', 'tell me about mumbai', 'history of the internet', 'best way to get from A to B']) assert.equal(askedForPlace(q), null, q)
})

test('a reply to "where are you?" names a place in small letters or on its own', () => {
  assert.deepEqual(askedForPlace('near pune this sunday', { reply: true }), { place: 'pune', search: 'pune', min: 0.4, sure: false })
  assert.deepEqual(askedForPlace('Pune', { reply: true }), { place: 'Pune', search: 'Pune', min: 0.2, sure: false })
  assert.equal(askedForPlace('somewhere near Manali', { reply: true }).place, 'Manali')
  assert.equal(askedForPlace('Bandra, this weekend', { reply: true }).place, 'Bandra')
  // In small letters on its own: only a town or sight called just that.
  assert.deepEqual(askedForPlace('pune', { reply: true }), { place: 'pune', search: 'pune', min: 0.4, sure: false, exact: true, sight: true })
  for (const q of ['Yes', 'Tomorrow', 'sunday', 'friends', 'two people, beginner', 'around 30000 rupees, good camera', 'I am a beginner', 'Surprise me']) assert.equal(askedForPlace(q, { reply: true }), null, q)
  // As a question of its own, a name alone is no reason to search, and
  // shows a map only for a well-known town or sight of that very name
  // (below).
  assert.deepEqual(askedForPlace('Pune'), { place: 'Pune', search: 'Pune', min: 0.5, sure: false, sight: true, exact: true })
  assert.equal(askedForPlace('near pune this sunday'), null)
})

test('a name on its own, as typed in a search box, gets a map of a well-known town or sight', () => {
  const cases = {
    'Eiffel tower': 'Eiffel tower',
    'eiffel tower': 'eiffel tower',
    'The Eiffel Tower': 'Eiffel Tower',
    Goa: 'Goa',
    'show me hampi': 'hampi',
    'Statue of Liberty': 'Statue of Liberty',
    'Taj Mahal?': 'Taj Mahal'
  }
  for (const [q, place] of Object.entries(cases)) {
    const asked = askedForPlace(q)
    assert.equal(asked?.place, place, q)
    assert.equal(asked.sure, false, q)
    assert.equal(asked.sight, true, q)
  }
  // "Show me Goa" with a capital asks to see the place: searched for.
  assert.equal(askedForPlace('Show me Goa').sure, true)
  assert.equal(askedForPlace('Show me Goa on map').place, 'Goa')
  for (const q of ['hampi', 'Plan a trip', 'Explain recursion', 'Hello', 'Thanks', 'Yes', 'Python', 'Write a poem', 'chicken curry recipe', 'I am a beginner', 'Show me my bookmarks', 'Hotel California lyrics please']) {
    assert.equal(askedForPlace(q), null, q)
  }
  const goa = askedForPlace('Goa')
  assert.equal(placeFits(goa, { name: 'Goa', importance: 0.649, category: 'boundary' }), true)
  assert.equal(placeFits(askedForPlace('Eiffel tower'), { name: 'Tour Eiffel', names: ['Eiffel Tower'], importance: 0.621, category: 'man_made' }), true)
  // Not a shop, a street or a little-known town of that name.
  assert.equal(placeFits(askedForPlace('Apple'), { importance: 0.705, category: 'shop' }), false)
  assert.equal(placeFits(askedForPlace('Pikachu'), { importance: 0.04, category: 'highway' }), false)
  assert.equal(placeFits(askedForPlace('Hampi'), { importance: 0.257, category: 'place' }), false)
})

test('words that say it is a place show a town of that name, well known or not', () => {
  // Phones leave names in small letters: Nominatim's importance for Hampi
  // is 0.26, under the bar for a name that may be any word.
  const hampi = { importance: 0.257, category: 'place' }
  assert.equal(placeFits(askedForPlace('where is hampi'), hampi), true)
  assert.equal(placeFits(askedForPlace("where's hampi"), hampi), true)
  assert.equal(placeFits(askedForPlace('things to do in hampi'), hampi), true)
  assert.equal(placeFits(askedForPlace('how far is hampi from pune'), hampi), true)
  assert.equal(placeFits(askedForPlace('where is mahabaleshwar'), { importance: 0.387, category: 'place' }), true)
  // Not some other kind of thing of that name, nor a guess the words do not make.
  assert.equal(placeFits(askedForPlace('where is hampi'), { importance: 0.257, category: 'amenity' }), false)
  assert.equal(placeFits(askedForPlace('where is the remote'), { importance: 0.308, category: 'place' }), false)
  assert.equal(placeFits(askedForPlace('where is hampi'), { importance: 0.1, category: 'place' }), false)
})

test('a name that may be any word shows a map only for a well-known place', () => {
  // With a capital in a question about going somewhere: likely a place.
  assert.equal(askedForPlace('things to do in Lisbon').min, 0.2)
  // In small letters: only a well-known place.
  assert.equal(askedForPlace('things to do in lisbon').min, 0.4)
  assert.equal(askedForPlace('where is pune').min, 0.4)
  // Asked for by name, or for a map: whatever is found.
  assert.equal(askedForPlace('Where is Pune?').min, 0)
  assert.equal(askedForPlace('map of kyoto').min, 0)
  // Words alone do not say these are places, so they are not searched for,
  // and no map shows unless a well-known place has the name.
  for (const q of ['where is the remote', 'route to success', 'directions to install node']) {
    assert.equal(askedForPlace(q).sure, false, q)
    assert.equal(askedForPlace(q).min, 0.4, q)
  }
  // An answer to "where are you?" with a name: a map, but no search for it.
  assert.deepEqual(askedForPlace('Near Pune, this Sunday, I am a beginner'), { place: 'Pune', search: 'Pune', min: 0.2, sure: false })
  assert.equal(askedForPlace("I'm in Lisbon for the week").place, 'Lisbon')
  for (const q of ['in short, yes', 'in general it works', 'near the end of the file', 'in my opinion', 'In Python, how do I sort a list']) assert.equal(askedForPlace(q), null, q)
  const pune = { importance: 0.64 }
  const remote = { importance: 0.308 }
  assert.equal(placeFits(askedForPlace('where is pune'), pune), true)
  assert.equal(placeFits(askedForPlace('where is the remote'), remote), false)
  assert.equal(placeFits(askedForPlace('Where is Remote?'), remote), true)
  assert.equal(placeFits(askedForPlace('things to do in React'), { importance: 0 }), false)
  assert.equal(placeFits(askedForPlace('where is pune'), {}), false)
  assert.equal(placeFits(askedForPlace('where is pune'), null), false)
  assert.equal(placeFits(null, pune), false)
})

test('a place with the very name asked for gets its map, in small letters too', () => {
  // As Nominatim finds them: towns and sights people travel to are known
  // less than a city.
  const hampi = { name: 'Hampi', names: ['Hampi', 'Hampe'], importance: 0.257, category: 'place' }
  const alibag = { name: 'Alibag', names: ['Alibag', 'Alibaug'], importance: 0.16, category: 'place' }
  const koregaon = { name: 'Koregaon Park', names: ['Koregaon Park'], importance: 0.08, category: 'landuse' }
  const sinhagad = { name: 'Sinhagad Fort', names: ['Sinhagad Fort'], importance: 0, category: 'historic' }
  assert.equal(placeFits(askedForPlace("where's hampi"), hampi), true)
  assert.equal(placeFits(askedForPlace('where is hampi?'), hampi), true)
  assert.equal(placeFits(askedForPlace('things to do in hampi'), hampi), true)
  assert.equal(placeFits(askedForPlace('Tell me about Hampi'), hampi), true)
  assert.equal(placeFits(askedForPlace('where is alibaug'), alibag), true)
  assert.equal(placeFits(askedForPlace('where is koregaon park'), koregaon), true)
  assert.equal(placeFits(askedForPlace('where is sinhagad fort'), sinhagad), true)
  assert.equal(namedAs({ place: 'Café de Flore' }, { name: 'Cafe de flore' }), true)
  assert.equal(namedAs({ place: 'the eiffel tower' }, { name: 'Tour Eiffel', names: ['Eiffel Tower'] }), true)
  // Another name, or one too little known, is still no map.
  assert.equal(placeFits(askedForPlace('where is bob'), { name: 'Bora Bora Airport', names: ['Bora Bora Airport'], importance: 0.3, category: 'aeroway' }), false)
  assert.equal(placeFits(askedForPlace('where is john'), { name: 'John', names: ['John'], importance: 0.147, category: 'place' }), false)
  assert.equal(placeFits(askedForPlace('where is lunch'), { name: 'Lunch', names: ['Lunch'], importance: 0.04, category: 'highway' }), false)
  assert.equal(placeFits(askedForPlace('where is main road'), { name: 'Main Road', names: ['Main Road'], importance: 0.05, category: 'highway' }), false)
  // "where is the remote": only its words say it is not a place.
  assert.equal(placeFits(askedForPlace('where is the remote'), { name: 'Remote', names: ['Remote'], importance: 0.308, category: 'place' }), false)
  assert.equal(placeFits(askedForPlace('tell me about Hampi'), { ...hampi, category: 'amenity' }), false)
  assert.equal(namedAs({ place: 'hampi' }, null), false)
  assert.equal(namedAs(null, hampi), false)
})

test('a sight on its own, "show me", a trip, "take me to" and "A to B distance" get a map', () => {
  // A sight as typed in a search box: only a place called just that, and
  // never a reason to search.
  assert.deepEqual(askedForPlace('Eiffel tower'), { place: 'Eiffel tower', search: 'Eiffel tower', min: 0.2, sure: false, sight: true, exact: true })
  assert.deepEqual(askedForPlace('Taj Mahal'), { place: 'Taj Mahal', search: 'Taj Mahal', min: 0.2, sure: false, sight: true, exact: true })
  assert.equal(askedForPlace('The Statue of Liberty').place, 'Statue of Liberty')
  assert.equal(askedForPlace('sinhagad fort').place, 'sinhagad fort')
  // Shown, or a trip.
  assert.deepEqual(askedForPlace('Show me Goa'), { place: 'Goa', search: 'Goa', min: 0.2, sure: true, sight: true, exact: true })
  assert.deepEqual(askedForPlace('show me hampi'), { place: 'hampi', search: 'hampi', min: 0.4, sure: false, sight: true, exact: true })
  assert.equal(askedForPlace('show me the eiffel tower').sure, true)
  assert.deepEqual(askedForPlace('Goa trip'), { place: 'Goa', search: 'Goa', min: 0.2, sure: true })
  assert.deepEqual(askedForPlace('hampi itinerary'), { place: 'hampi', search: 'hampi', min: 0.4, sure: false, sight: true, exact: true })
  // Taken there, or what is around a place.
  assert.deepEqual(askedForPlace('Take me to Paris'), { place: 'Paris', search: 'Paris', min: 0, sure: true })
  assert.equal(askedForPlace('navigate to Shaniwar Wada').place, 'Shaniwar Wada')
  assert.deepEqual(askedForPlace('how to reach hampi'), { place: 'hampi', search: 'hampi', min: 0.2, sure: false, exact: true })
  assert.equal(askedForPlace('How do I reach Hampi?').sure, true)
  assert.deepEqual(askedForPlace("What's near the Eiffel Tower?"), { place: 'Eiffel Tower', search: 'things to do near Eiffel Tower', min: 0.2, sure: true })
  assert.equal(askedForPlace("what's in Lonavala").place, 'Lonavala')
  // From one place to another in a few words, with a word for the way.
  assert.deepEqual(askedForPlace('pune to mumbai distance'), { place: 'mumbai', search: 'pune to mumbai', min: 0.4, sure: true })
  assert.deepEqual(askedForPlace('Mumbai to Pune by train'), { place: 'Pune', search: 'Mumbai to Pune', min: 0.2, sure: true })
  // A name alone is as often someone or something else: only a
  // well-known town or sight of that very name.
  assert.deepEqual(askedForPlace('Jordan'), { place: 'Jordan', search: 'Jordan', min: 0.5, sure: false, sight: true, exact: true })
  assert.equal(placeFits(askedForPlace('Harry Potter'), { name: 'The Wizarding World of Harry Potter', importance: 0.6, category: 'tourism' }), false)
  for (const q of ['goa', 'Mumbai to Pune', 'Welcome to Pune', 'Celsius to Fahrenheit', 'JSON to CSV',
    'tell me a joke', 'a joke', 'thanks', 'continue', 'Explain recursion', 'recursion', 'help', 'ok', 'Hello there', 'Monday to Friday', 'how to cook pasta',
    'english to hindi', 'usd to inr', 'from beginner to expert', 'take me to the next level', 'navigate to settings', 'how do I get to grips with this',
    "what's in my bag", 'what is in the box', 'Write a poem', 'how far is it to the moon', 'sunday', 'road trip', 'business trip', 'tower', 'pass']) assert.equal(askedForPlace(q), null, q)
  assert.equal(askedForPlace('Colosseum').place, 'Colosseum')
  // Only the place with the very name, known well enough.
  const goa = { name: 'Goa', names: ['Goa', 'गोवा'], importance: 0.649, category: 'boundary' }
  assert.equal(placeFits(askedForPlace('Show me Goa'), goa), true)
  assert.equal(placeFits(askedForPlace('show me goa'), goa), true)
  assert.equal(placeFits(askedForPlace('Show me Goa'), { name: 'Goa Velha', names: ['Goa Velha'], importance: 0.7, category: 'place' }), false)
  assert.equal(placeFits(askedForPlace('Eiffel tower'), { name: 'Tour Eiffel', names: ['Tour Eiffel', 'Eiffel Tower'], importance: 0.62, category: 'man_made' }), true)
  const hampi = { name: 'Hampi', names: ['Hampi'], importance: 0.257, category: 'place' }
  assert.equal(placeFits(askedForPlace('show me hampi'), hampi), false)
  assert.equal(placeFits(askedForPlace('Show me Hampi'), hampi), true)
  assert.equal(placeFits(askedForPlace('how to reach hampi'), hampi), true)
  assert.equal(placeFits(askedForPlace('how to reach hampi'), { name: 'Hampi Bazaar', importance: 0.3 }), false)
  assert.equal(placeFits(askedForPlace('sinhagad fort'), { name: 'Sinhagad Fort', importance: 0, category: 'historic' }), true)
  assert.equal(placeFits(askedForPlace('mg road'), { name: 'MG Road', importance: 0.1, category: 'highway' }), false)
})

test('never fires on questions that are not about a place', () => {
  for (const q of [
    'Where is the settings page?', 'where are my bookmarks?', 'Where is the bug in this code?', 'where is she from',
    'Where is Taylor Swift from?', 'how do I get to the next level', 'how do I get to sleep', 'cafes near me',
    'where is the nearest hospital', 'Where is the closest Starbucks?', 'directions to the airport', 'where is the download folder',
    'Where is the Settings button in PeerSky?', 'What is the capital of France?', 'Explain how maps work', 'where do I find my downloads',
    'restaurants in town', 'Where is the file saved?', 'where is it', 'where is the city', 'trip to the city', 'Where is P2PMD?', 'how far is it to the moon',
    'Write a poem about Paris', 'plan a trip', 'plan a hike trip', 'plan a birthday party', 'things to do when bored',
    'what to do in case of fire', 'how do I stay in shape', 'trip to the dentist tips', 'visit me in my dreams', 'best practices in React',
    'how far is the sun from earth', 'convert from celsius to fahrenheit', 'directions from my house to the airport',
    'best hikes in the world', 'the best way to learn guitar', 'What is the weather in Pune', 'hotel california lyrics', 'tour of the codebase', '', null
  ]) assert.equal(askedForPlace(q), null, String(q))
})

test('asks Nominatim for one result and reads it, refusing anything malformed', () => {
  assert.deepEqual(nominatimRequest('  Eiffel   Tower '), {
    url: 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&namedetails=1&q=Eiffel%20Tower',
    method: 'GET',
    headers: { Accept: 'application/json' }
  })
  // "near Shibuya Station in Tokyo": Nominatim finds the place only as "X, Y".
  assert.match(nominatimRequest('Shibuya Station in Tokyo').url, /&q=Shibuya%20Station%2C%20Tokyo$/)
  assert.match(nominatimRequest('Golden Gate Bridge In San Francisco').url, /&q=Golden%20Gate%20Bridge%2C%20San%20Francisco$/)
  assert.match(nominatimRequest('Indiranagar').url, /&q=Indiranagar$/)
  const reply = JSON.stringify([{ lat: '48.8582599', lon: '2.2945006', name: 'Tour Eiffel', display_name: 'Tour Eiffel,\u0007 Paris, France', boundingbox: ['48.8574753', '48.8590453', '2.2933119', '2.2956897'] }])
  assert.deepEqual(parseNominatim(reply), {
    lat: 48.8582599, lon: 2.2945006, name: 'Tour Eiffel', label: 'Tour Eiffel, Paris, France', bbox: [48.8574753, 48.8590453, 2.2933119, 2.2956897], importance: 0, category: '', rank: 0, names: []
  })
  // How big a place it is: a state is 8.
  assert.equal(parseNominatim(JSON.stringify([{ lat: '15.3', lon: '74.08', name: 'Goa', category: 'boundary', place_rank: 8 }])).rank, 8)
  for (const bad of [-1, 31, 8.5, '8', null]) assert.equal(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', place_rank: bad }])).rank, 0, String(bad))
  // The other names it goes by, from namedetails: names in any language,
  // other and old names, split at ";". Not codes or short names.
  const named = parseNominatim(JSON.stringify([{
    lat: '18.64',
    lon: '72.87',
    name: 'Alibag',
    namedetails: { name: 'Alibag', 'name:mr': 'अलिबाग', alt_name: 'Alibaug;Alibagh', old_name: 'Ali\u0007bag', ref: 'ABG', short_name: 'AB', 'name:en': ' Alibag ', bad: 5 }
  }]))
  assert.deepEqual(named.names, ['Alibag', 'अलिबाग', 'Alibaug', 'Alibagh', 'Ali bag'])
  assert.deepEqual(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', namedetails: ['x'] }])).names, [])
  const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`name:x${String(i).padStart(2, 'a')}`.slice(0, 9), 'n' + i]))
  assert.ok(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', namedetails: many }])).names.length <= 120)
  // What kind of thing it is, as OpenStreetMap files it.
  assert.equal(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', category: 'boundary' }])).category, 'boundary')
  assert.equal(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', category: '<b>x</b>' }])).category, '')
  // How well known the place is, when Nominatim says.
  assert.equal(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', importance: 0.62 }])).importance, 0.62)
  assert.equal(parseNominatim(JSON.stringify([{ lat: '1', lon: '2', importance: 'high' }])).importance, 0)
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
  const plain = (place) => ({ place, search: place })
  // The name and the country: more of the address sends DuckDuckGo Maps
  // to a shop of that name elsewhere.
  assert.equal(mapsSearch(plain('hampi'), { name: 'Hampi', label: 'Hampi, Hosapete taluk, Vijayanagara, Karnataka, India' }), 'Hampi, India')
  assert.equal(mapsSearch(plain('mahabaleshwar'), { name: 'Mahabaleshwar', label: 'Mahabaleshwar, Satara District, Maharashtra, 412806, India' }), 'Mahabaleshwar, India')
  assert.equal(mapsSearch(plain('Eiffel Tower'), { name: 'Tour Eiffel', label: 'Tour Eiffel, 5, Avenue Anatole France, Quartier du Gros-Caillou, Paris 7e Arrondissement, Paris, Île-de-France, France métropolitaine, 75007, France' }), 'Tour Eiffel, France')
  // In the United States, the state: "Springfield, United States" is
  // another Springfield.
  assert.equal(mapsSearch(plain('Springfield'), { name: 'Springfield', label: 'Springfield, Sangamon County, Illinois, United States' }), 'Springfield, Illinois')
  assert.equal(mapsSearch(plain('Central Park'), { name: 'Central Park', label: 'Central Park, New York County, New York, 11025, United States' }), 'Central Park, New York')
  assert.equal(mapsSearch(plain('Illinois'), { name: 'Illinois', label: 'Illinois, United States' }), 'Illinois, United States')
  // An address with a number first: its name.
  assert.equal(mapsSearch(plain('10 Downing Street'), { name: '10', label: '10, Downing Street, Westminster, London, England, SW1A 2AA, United Kingdom' }), 'Downing Street, United Kingdom')
  // Places around one keep their words, with the country; the way from
  // one place to another stays as asked.
  const shibuya = { name: 'Shibuya', label: 'Shibuya, Tokyo, Japan' }
  assert.equal(mapsSearch({ place: 'Shibuya', search: 'cafes near Shibuya' }, shibuya), 'cafes near Shibuya, Japan')
  assert.equal(mapsSearch({ place: 'Shibuya', search: 'cafes near Shibuya' }, null), 'cafes near Shibuya')
  assert.equal(mapsSearch({ place: 'Mumbai', search: 'Pune to Mumbai' }, { name: 'Mumbai', label: 'Mumbai, Maharashtra, India' }), 'Pune to Mumbai')
  // Found with no label, or a country itself: the name.
  assert.equal(mapsSearch(plain('Lisbon'), null), 'Lisbon')
  assert.equal(mapsSearch(plain('Lisbon'), { label: 'Lisboa' }), 'Lisbon')
  assert.equal(mapsSearch(plain('Japan'), { name: 'Japan', label: 'Japan' }), 'Japan')
  assert.equal(mapsSearch(null, shibuya), '')
})

// "Show me Goa" sent "Goa, India", and DuckDuckGo Maps opened a restaurant
// called Bombay to Goa in Sunnyvale; "Kerala, India" a Kerala House in
// Delhi. By name it ranks shops near the person first; by coordinates it
// opens that part of the map.
test('the map opens a country, a state or a region on its middle, by its coordinates', async () => {
  const { mapsSearch, isRegion, REGION_RANK } = await import('../lib/web/maps.js')
  const plain = (place) => ({ place, search: place })
  // As Nominatim gives them (jsonv2, no language asked).
  const regions = {
    Goa: [{ name: 'Goa', label: 'Goa, India', category: 'boundary', rank: 8, lat: 15.3004543, lon: 74.0855134 }, '15.30045, 74.08551'],
    Kerala: [{ name: 'Kerala', label: 'Kerala, India', category: 'boundary', rank: 8, lat: 10.3528744, lon: 76.5120396 }, '10.35287, 76.51204'],
    Bavaria: [{ name: 'Bayern', label: 'Bayern, Deutschland', category: 'boundary', rank: 8, lat: 48.9467562, lon: 11.4038717 }, '48.94676, 11.40387'],
    Tuscany: [{ name: 'Toscana', label: 'Toscana, Italia', category: 'boundary', rank: 8, lat: 43.4586541, lon: 11.1389204 }, '43.45865, 11.13892'],
    California: [{ name: 'California', label: 'California, United States', category: 'boundary', rank: 8, lat: 36.701463, lon: -118.755997 }, '36.70146, -118.75600'],
    Japan: [{ name: '日本', label: '日本', category: 'boundary', rank: 4, lat: 36.5748441, lon: 139.2394179 }, '36.57484, 139.23942']
  }
  for (const [place, [found, search]] of Object.entries(regions)) {
    assert.equal(isRegion(found), true, place)
    assert.equal(mapsSearch(plain(place), found), search, place)
  }
  assert.equal(REGION_RANK, 12)
  // Towns and sights keep their name and country.
  assert.equal(mapsSearch(plain('Hampi'), { name: 'Hampi', label: 'Hampi, Hosapete taluk, Vijayanagara, Karnataka, 583239, India', category: 'place', rank: 19, lat: 15.33, lon: 76.46 }), 'Hampi, India')
  assert.equal(mapsSearch(plain('Eiffel Tower'), { name: 'Tour Eiffel', label: 'Tour Eiffel, Paris, France', category: 'man_made', rank: 30, lat: 48.86, lon: 2.29 }), 'Tour Eiffel, France')
  assert.equal(mapsSearch(plain('Springfield'), { name: 'Springfield', label: 'Springfield, Sangamon County, Illinois, United States', category: 'boundary', rank: 16, lat: 39.8, lon: -89.6 }), 'Springfield, Illinois')
  // Places around one, and the way from one place to another, stay as asked.
  const goa = regions.Goa[0]
  assert.equal(mapsSearch({ place: 'Goa', search: 'beaches near Goa' }, goa), 'beaches near Goa, India')
  assert.equal(mapsSearch({ place: 'Goa', search: 'Mumbai to Goa' }, goa), 'Mumbai to Goa')
  // A region with no place to open, or not one OpenStreetMap files as a place, by its name.
  assert.equal(isRegion({ ...goa, lat: NaN }), false)
  assert.equal(isRegion({ ...goa, category: 'amenity' }), false)
  assert.equal(isRegion({ ...goa, rank: 0 }), false)
  assert.equal(isRegion(null), false)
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

test('map tiles are asked for two at a time, and come back in order', async () => {
  const { inTurns, TILES_AT_ONCE } = await import('../lib/web/index.js')
  assert.equal(TILES_AT_ONCE, 2)
  let going = 0
  let most = 0
  const got = await inTurns([1, 2, 3, 4, 5, 6], TILES_AT_ONCE, async (n) => {
    most = Math.max(most, ++going)
    await new Promise((resolve) => setTimeout(resolve, 7 - n))
    going--
    return n * 10
  })
  assert.deepEqual(got, [10, 20, 30, 40, 50, 60])
  assert.equal(most, 2)
  assert.deepEqual(await inTurns([], 2, async () => 1), [])
})

// "a flight from SF to LA" found Laos, whose code is LA. Two or three
// capitals fit only a place with that very name.
test('an abbreviation fits only a place with that name, never a country by its code', () => {
  const asked = askedForPlace('i want to book a flight from SF to LA')
  assert.equal(asked.place, 'LA')
  assert.equal(placeFits(asked, { importance: 0.85, category: 'boundary', name: 'Laos', names: ['ລາວ', 'Lao PDR'] }), false)
  assert.equal(placeFits(asked, { importance: 0.5, category: 'place', name: 'LA', names: [] }), true)
  // A name in full is as before.
  assert.equal(placeFits(askedForPlace('flights from San Francisco to Los Angeles'), { importance: 0.8, category: 'place', name: 'Los Angeles' }), true)
})
