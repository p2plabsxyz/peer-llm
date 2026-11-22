// A small map for a question about a place: "where is the Eiffel Tower?",
// "cafes near Shibuya", "directions to Central Park". The place is found
// with OpenStreetMap's Nominatim and drawn from its tiles. The app fetches
// both (with its own network rules) and must follow their usage policies:
// an identifying User-Agent, at most one Nominatim request a second, no
// search as you type, results cached, and "© OpenStreetMap contributors"
// shown on the map.
//
// Plain JavaScript with no dependencies, for Node, Bare and React Native.

import { isSmallTalk } from './prompts.js'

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
const NOT_A_PLACE = /(?<![\p{L}\p{N}])(?:my|your|our|his|her|their|its|it|this|that|these|those|i|me|you|we|they|file|files|folder|folders|button|setting|settings|menu|tab|tabs|page|option|options|password|code|bug|bugs|error|errors|function|variable|data|download|downloads|bookmark|bookmarks|extension|extensions|app|apps|screen|icon|cursor|log|logs|cache|cookie|cookies|config|server|database|repo|commit|disk|memory|model|models|peersky|p2pmd|peerchat|hyperdrive|peertunes|peerpad|ai chat|problem|issue|mistake|difference|money|love|god|waldo|the rest|everyone|everybody|someone|somebody|anyone|nearest|closest|near me|nearby|here|there)(?![\p{L}\p{N}])|\d{3,}|[`/\\@#<>{}[\]=]/u
// What follows a place in "where is X located" and in questions that are
// not about where something is: "where is X stored", "where is she from".
const PLACE_TAIL = /\s+(?:located|situated|found|on (?:a|the) map|exactly|now|today)$/
const NOT_WHERE = /\s(?:from|stored|saved|kept|defined|declared|set|configured|used|called|mentioned|written|born|buried|going|headed|hiding)$/

const LEADS = /^(?:(?:hey|hi|hello|ok|okay|so|and|please|pls|quick question|can you tell me|could you tell me|do you know|tell me|show me|i wonder|i want to know|can you|could you|would you|help me)[\s,]+)*/
const WHERE = /^(?:where(?:'s|s| is| are| was)|where exactly is) (.+)$/
const WHERE_OTHER = /^(?:dónde (?:está|queda|se encuentra)|donde (?:esta|queda|se encuentra)|où (?:est|se trouve|se situe)|ou (?:est|se trouve)|wo (?:ist|liegt|befindet sich)|onde (?:fica|é|está|esta|se encontra)|dov'è|dove (?:si trova|è|e)) (.+)$/
// "Tell me about Hampi, where is it?"
const WHERE_IS_IT = /^(?:(?:tell me |what )?about |what(?:'s| is) |i (?:have )?heard (?:of|about) )?(.+?)[,;.]? (?:and )?where(?:'s| is| are) (?:it|that|they)(?: located| exactly)?$/
const GO_TO = /^(?:(?:give me |show me |get )?directions to|(?:the )?(?:best )?route to|(?:take|get|guide) (?:me|us) to|navigate to) (.+?)(?: from .+)?$/
// "how do I get to ..." may be about anything ("the next level"): only
// with a name, or in small letters a place called just that.
const GET_TO = /^(?:how (?:do|can|would) (?:i|we|you) (?:get to|go to|reach)|how to (?:get to|go to|reach)|how far is it to|(?:the )?(?:best )?way to) (.+?)(?: from .+)?$/
// "what's near the Eiffel Tower", "what's in Lonavala"
const NEAR_WHAT = /^what(?:'s| is| are)? (?:there )?(?:to (?:do|see) )?(?:near|around|close to|in) (.+)$/
const MAP_OF = /^(?:(?:show|give) me )?(?:a )?map of (.+)$|^(?:show (?:me )?)?(.+?) on (?:a |the )?map$/
const ADDRESS = /^(?:what(?:'s| is) )?(?:the )?(?:location|address) of (.+)$/
const NEAR = new RegExp(`^(?:(?:find(?: me)?|list|show me|any|best|good|cheap|nice|top|famous|popular|recommend(?: me)?|recommended|suggest(?: me)?|looking for|i need|i want|is there|are there|what are|which are|where are|where can i find)\\s+)*(?:(?:some|a few|a|an|any|the|good|best|cheap|nice|top|famous|popular|quiet|romantic|affordable|budget|luxury|vegan|vegetarian|family[- ]friendly|must[- ]see|\\d+)\\s+)*(${PLACE_KINDS})\\s+(?:near|around|close to|in|at)\\s+(.+)$`, 'u')

// From one place to another: "directions from Pune to Mumbai", "how far
// is Pune from Mumbai", "how to reach Leh from Manali".
const FROM_TO = /(?:^|\s)(?:directions?|routes?|driv(?:e|ing)|road trip|flights?|trains?|bus(?:es)?|ferry|distance|how (?:far|long)(?: is it| does it take)?|travel(?:l?ing)?|trip|commute)(?: .{0,24}?)? from (.+?) to (.+)$/
// "how do I get from Pune to Mumbai": may be about anything ("from
// beginner to expert"), so without a name it is not searched for.
const GET_FROM = /^(?:how (?:do|can|would|should) (?:i|we|you) |how to |(?:the )?(?:best|fastest|cheapest|easiest) way to |way to )(?:get|go|travel|drive|fly|commute|walk|cycle) from (.+?) to (.+)$/
const HOW_FAR = /^how far is (.+?) from (.+)$/
// "pune to mumbai distance", "Mumbai to Pune by train".
const TRAVEL = '(?:distance|route|directions|travel time|road trip|drive|driving|trains?|bus(?:es)?|flights?|ferry|by (?:car|road|train|bus|air|plane|flight|bike))'
const PAIR = new RegExp(`^(?:(${TRAVEL}) )?(.+?) to (.+?)(?: (${TRAVEL}))?$`)
const BETWEEN = /(?:^|\s)distance between (.+?) and (.+)$/
const REACH_FROM = /^(?:how (?:do|can|would) (?:i|we|you) |how to |best way to |way to )?(?:reach|get to|go to|travel to|drive to|fly to) (.+?) from (.+)$/

// A trip, a visit, something to do or see somewhere: "things to do in
// Lisbon", "plan a hike near Seattle", "I am visiting Barcelona next week".
const DOING = /(?:^|\s)(?:hik(?:e|es|ing)(?: trails?| trips?)?|trek(?:s|king)?|trails?|camp(?:ing|sites?)?(?: spots?)?|climbing|skiing|surfing|diving|snorkell?ing|cycling routes?|sightseeing|nightlife|street food|things to (?:do|see|eat|try)|stuff to do|what to (?:do|see|eat|visit|try)|what can (?:i|we|you|one) (?:do|see|eat|visit)|what should (?:i|we) (?:do|see|eat|visit)|what(?:'s| is) there to (?:do|see)|where (?:should|can|do|could) (?:i|we) (?:eat|stay|go|hike|swim|camp)|where (?:can|do|could) (?:i|we) (?:find|get|buy|see) .{1,40}?|places? to (?:visit|see|eat|stay|go|explore)|spots|sights|areas? to stay|neighbou?rhoods? to stay|getaways?|day trips?|weekend trips?)\s+(?:in|near|around|at|close to|outside|from|across)\s+(.+)$/
// "good pizza in Brooklyn", "the best street food in Bangkok"
const GOOD_IN = /^(?:(?:what(?:'s| is| are)|where(?:'s| is| are)|where can i (?:find|get)|any|some|the|find(?: me)?|looking for|i want|i need|recommend(?: me)?|suggest(?: me)?)\s+)*(?:(?:best|good|great|top|cheap|nice|famous|authentic|decent|amazing|tasty|fresh|favou?rite)\s+)+(?:[\p{L}'-]+\s+){1,3}?(?:in|near|around)\s+(.+)$/u
// "Taj Mahal location", "Eiffel Tower address"
const ITS_PLACE = /^(.+?) (?:location|address|directions|map)$/
// What has a location or an address and is not a place.
const NOT_LOCATED = /(?:^| )(?:current|exact|same|new|old|default|install|installation|download|save|ip|mac|gps|memory|email|e-mail|mail|home|billing|shipping|delivery|work|web|site|url|wallet|bitcoin|public|private|return|postal|street|road|treasure|mind|concept|world|heat|site)$/
// "tell me about Mumbai": a map only when a town, region or country has
// the name, and well known (so not for Amazon, Apple or Einstein).
const ABOUT = /^(?:(?:can you |could you |please )?tell me (?:more |something |a (?:bit|little) )?about|what do you know about|what can you tell me about|give me an overview of|facts about|(?:a )?(?:short |brief )?(?:history|guide|overview) (?:of|to)) (.+)$/
const WELL_KNOWN = 0.5
// Short answers to "where are you?" that are not a place.
const NOT_A_REPLY = /^(?:yes|no|ok|okay|sure|maybe|anything|anywhere|nothing|none|idk|whatever|surprise me|you choose|you decide|today|tomorrow|tonight|weekend|morning|evening|beginner|intermediate|advanced|expert|vegetarian|vegan|cheap|budget|alone|solo|both|either|any|thanks|thank you|hello|hi)$/i

// "Is Lisbon worth visiting?"
const WORTH = /^is (.+?) worth (?:visiting|a visit|seeing|a trip|the trip|going to)(?:\s.*)?$/
const GOING = /(?:^|\s)(?:visit(?:ing)?|travel(?:l?ing)? to|trips? to|vacation (?:in|to)|holidays? (?:in|to)|getaway (?:in|to|near)|weekend (?:in|near)|itinerary for|honeymoon in|backpacking (?:in|through|across)|road trip (?:to|through|across|in)|moving to|fly(?:ing)? to|flights? to|days? in|nights? in|week in|time to (?:visit|go to))\s+(.+)$/

// An answer to "where are you?": "Near Pune, this Sunday", "I'm in Lisbon".
const I_AM_IN = /^(?:(?:i am|i'm|we are|we're|i live|we live|i stay|based|living|located|somewhere|anywhere)\s+)?(?:near|in|around|close to|just outside|outside) (.+)$/

// Where a place name ends in a sentence: "Barcelona next week, what...".
const CLAUSE = /\s*[,;:?!]|\s+-\s+|\s(?:and|or|but|then|what|which|how|when|where|who|why|is|are|was|should|can|could|would|will|do|does|i|we|that|because|if|so|please|thanks|for|under|below|within|during|before|after|until|since|about)(?=\s|$)/
const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december'
const TAIL = new RegExp(`\\s+(?:(?:this|next|last|coming|over the|on the) (?:week|weekend|month|year|summer|winter|spring|fall|autumn|monsoon|season|holidays?|vacation|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tonight|tomorrow|now|right now|soon|for (?:a|an|one|two|three|four|five|six|seven|ten|\\d+)[ -](?:days?|nights?|weeks?|hours?|months?)(?: trip)?|for (?:the|a) (?:weekend|week|day|holidays?)|in (?:${MONTHS}|summer|winter|spring|autumn|fall|monsoon|(?:a|one|two|three|\\d+) (?:days?|weeks?|hours?))|with (?:my |the |our |a |two |three )?(?:kids?|family|friends?|wife|husband|partner|parents|dog|children|toddler|baby|girlfriend|boyfriend|group)|on a budget|by (?:car|train|bus|bike|plane|road|foot|air)|on foot|alone|solo|itinerary|trip|tour|travel guide|guide|tips|travel plan|plan)$`, 'u')

// Words after "in" or "to" that are not somewhere: "in case of fire",
// "stay in shape", "a trip to the dentist".
const NOT_SOMEWHERE = /^(?:case|order|general|addition|fact|short|particular|time|life|bed|shape|mind|touch|love|trouble|advance|detail|theory|practice|production|public|private|class|jail|prison|space|peace|style|bulk|person|style|parallel|real life|a (?:nutshell|hurry|row|while|way|day|week|minute|second|box|file|loop)|\d)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?:english|spanish|french|german|italian|portuguese|hindi|marathi|chinese|japanese|korean|arabic|russian|latin|dentist|doctor|vet|therapist|office|gym|bathroom|kitchen|fridge|garden|backyard|basement|moon|mars|sun|earth|stars?|space|heaven|hell|future|past|minecraft|fortnite|roblox|zelda|react|python|javascript|typescript|node|rust|golang|java|linux|windows|macos|android|ios|excel|word|photoshop|git|github|docker|sql|css|html|codebase|code|docs|game|book|movie|film|story|dream|dreams|party|meeting|interview|college|university life|bored|free|pain|shape)(?![\p{L}\p{N}])/u

// What a place the person named with an article is called after: "the
// eiffel tower", "the golden gate bridge".
const LANDMARK = /(?<![\p{L}\p{N}])(?:tower|bridge|museum|palace|temple|fort|fortress|falls|waterfall|lake|river|mountains?|mount|mt|beach|island|islands|isles?|park|square|plaza|cathedral|church|basilica|mosque|shrine|castle|wall|canyon|statue|airport|station|stadium|university|zoo|market|bazaar|desert|sea|ocean|bay|gulf|valley|gate|pyramids?|monument|memorial|library|harbou?r|port|gardens?|street|road|avenue|boulevard|building|capitol|colosseum|coliseum|acropolis|parthenon|taj mahal|louvre|kremlin|vatican|alps|himalayas|andes|sahara|amazon|nile|ganges|peninsula|strait|canal|dam|glacier|volcano|reef|forest|caves?|springs|hills?|peak|pass|coast|city|town|village|state|province|country|republic|kingdom|emirates|states)(?![\p{L}\p{N}])/u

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
const GENERIC = new RegExp(`^(?:(?:the|this|that|a|an|some|any|next|same|whole|entire|old|new|big|small|inner|outer)\\s+)*(?:${PLACE_KINDS}|airport|station|hospital|beach|city|town|village|country|countryside|mountains?|lake|river|sea|ocean|forest|woods|hills|area|downtown|neighbou?rhood|vicinity|world|level|sleep|bed|work|school|home|office|place|places|somewhere|anywhere|nowhere|everywhere|abroad|nature|outdoors|region|state|capital|centre|center|suburbs?|outskirts)$`, 'u')

function placeOk (place) {
  if (!place || place.length > MAX_PLACE || place.split(/\s+/).length > 8) return false
  const lower = place.toLowerCase()
  return !NOT_A_PLACE.test(lower) && !GENERIC.test(lower)
}

// A name on its own, as typed in a search box ("Eiffel tower", "Goa",
// "show me Hampi"): words of a name, not a request, a day or a sentence.
const BARE_NOT = /^(?:continue|go on|more|again|retry|next|stop|help|test|testing|explain|summari[sz]e|translate|why|how|what|who|when|where|which|really|cool|great|nice|good|wow|lol|hmm|please|sorry|done|same|other|another|this|that|these|those|both|none|all|everything|nothing|something|anything|people|friends|family|kids)$/
const WHEN = /(?<![\p{L}\p{N}])(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|weekday|january|february|march|april|june|july|august|september|october|november|december)(?![\p{L}\p{N}])/u
// Kinds of trips, not where they go: "road trip", "business trip".
const TRIP_KIND = /^(?:road|business|school|field|day|camping|family|solo|weekend|work|ski|skiing|fishing|hiking|boat|cruise|bike|cycling|train|honeymoon|shopping|beach|study|guilt|ego|power|first|last|next|long|short|quick)$/
// Sights known by one word.
const ONE_WORD_SIGHT = /^(?:louvre|kremlin|vatican|alps|himalayas|andes|sahara|nile|ganges|colosseum|coliseum|acropolis|parthenon)$/

function bareName (place) {
  if (!placeOk(place) || !/^\p{L}[\p{L}\s.'-]*$/u.test(place)) return false
  const lower = place.toLowerCase()
  const words = place.split(' ')
  if (words.length > 4 || NOT_SOMEWHERE.test(lower) || NOT_A_REPLY.test(lower) || BARE_NOT.test(lower) || WHEN.test(lower) || isSmallTalk(lower)) return false
  // One word, a sight ("eiffel tower"), or a name in capitals ("Taj Mahal").
  return words.length === 1 || LANDMARK.test(lower) || titled(place)
}

// The place at the start of `part` of a sentence: up to where the sentence
// goes on, without "next week" or "with friends" after it.
function nameIn (part) {
  let text = String(part || '').replace(/^(?:in|to|near|around|at)\s+/, '')
  const end = CLAUSE.exec(text)
  if (end) text = text.slice(0, end.index)
  for (let i = 0; i < 3; i++) text = text.replace(TAIL, '')
  return text.trim()
}

function named (place) {
  return /^\p{Lu}/u.test(place)
}

// A name on its own, as typed in a search box: up to three words of
// letters, each with a capital but the small words inside a name ("Statue
// of Liberty").
const ON_ITS_OWN = /^\p{L}[\p{L}\p{M}.'-]*(?: \p{L}[\p{L}\p{M}.'-]*){0,2}$/u
const JOINING = /^(?:of|the|de|del|della|des|du|la|le|las|los|el|al|and|on|upon|da|di|do|dos|van|von|der|den|y|e)$/
function titled (name) {
  return name.split(' ').every((word, i) => /^\p{Lu}/u.test(word) || (i > 0 && JOINING.test(word)))
}

// What OpenStreetMap files a town, region or country under (Nominatim's
// category), and the sights a name on its own may be too, a station, an
// airport or a temple among them: not a shop, an office or a street of
// that name.
const TOWN = /^(?:place|boundary)$/
const SIGHT = /^(?:place|boundary|natural|tourism|historic|man_made|leisure|waterway|bridge|mountain_pass|railway|aeroway|landuse|amenity|building)$/

// How well known the place Nominatim finds must be (its `importance`, 0 to
// 1) for the map to show: a name with a capital in a question about going
// somewhere is likely a place; one in small letters may be any word.
const KNOWN = 0.4
const LIKELY = 0.2

/**
 * The place a question asks about, for a map, or null.
 * @param {string} text The question.
 * @returns {{ place: string, search: string, min: number, sure: boolean } | null}
 *   place is what to look up and pin ("Shibuya"); search is what to show
 *   around it on a full map ("cafes near Shibuya", "Pune to Mumbai"). min:
 *   how well known the place found must be for the map to show (placeFits).
 *   sure: the words alone say it is about a place, so it needs the web.
 *   area: true when only a town, region or country counts ("tell me about
 *   Mumbai"). exact: true when only a place with that very name counts (a
 *   name on its own, "Eiffel tower"), placeFits.
 * @param {{ reply?: boolean }} [options] reply: the text answers "where
 *   are you?" (the app asked before answering "plan a day hike"), so
 *   "near pune this sunday" or just "Pune" names a place.
 */
export function askedForPlace (text, { reply = false } = {}) {
  const raw = String(text ?? '').slice(0, 400).normalize('NFKC').replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim()
    .replace(/[?!.。？！]+$/u, '').replace(/^[¿¡]+/, '').trim()
  if (!raw || raw.includes('\n')) return null
  const lower = raw.toLocaleLowerCase('en-US')
  const text1 = lower.replace(LEADS, '')
  // "show me Goa": the person wants to see the place. "tell me a joke",
  // "can you help" are asks, not names.
  const lead = lower.slice(0, lower.length - text1.length)
  const showMe = /(?:^|\s)show me[\s,]*$/.test(lead)
  const asks = /(?:^|\s)(?:tell me|can you|could you|would you|help me|do you know|i wonder|i want to know)(?:[\s,]|$)/.test(lead)
  const keep = (part) => tidy(original(raw, lower, part))
  const out = (place, search, { sure = true, min = 0, area = false, sight = false, exact = false } = {}) => ({ place, search, min, sure, ...(area ? { area } : {}), ...(sight ? { sight } : {}), ...(exact ? { exact } : {}) })
  const short = (place) => placeOk(place) && place.split(' ').length <= 5 && !NOT_SOMEWHERE.test(place.toLowerCase())

  let m = NEAR.exec(text1)
  if (m) {
    const place = keep(nameIn(m[2]))
    if (!placeOk(place) || /^(?:me|here|us|you)$/i.test(place)) return null
    return out(place, `${original(raw, lower, m[1])} near ${place}`)
  }
  m = MAP_OF.exec(text1) || ADDRESS.exec(text1)
  if (m) {
    const place = keep(m[1] || m[2])
    return placeOk(place) ? out(place, place) : null
  }
  // From one place to another: the map shows where it goes, and the full
  // map the way there.
  m = GET_FROM.exec(text1)
  if (m) {
    const from = keep(nameIn(m[1]))
    const to = keep(nameIn(m[2]))
    // "from A to B" names nothing.
    if (!short(from) || !short(to) || from.length < 3 || to.length < 3) return null
    const known = named(from) || named(to)
    return out(to, `${from} to ${to}`, { sure: known, min: named(to) ? LIKELY : KNOWN })
  }
  m = HOW_FAR.exec(text1) || REACH_FROM.exec(text1)
  let pair = m ? [m[2], m[1]] : null
  if (!pair) {
    m = BETWEEN.exec(text1) || FROM_TO.exec(text1)
    if (m) pair = [m[1], m[2]]
  }
  if (pair) {
    const from = keep(nameIn(pair[0]))
    const to = keep(nameIn(pair[1]))
    if (!placeOk(from) || !placeOk(to) || NOT_SOMEWHERE.test(from.toLowerCase()) || NOT_SOMEWHERE.test(to.toLowerCase())) return null
    if (from.split(' ').length > 5 || to.split(' ').length > 5) return null
    return out(to, `${from} to ${to}`, { min: named(to) ? LIKELY : KNOWN })
  }
  m = GO_TO.exec(text1)
  if (m) {
    const place = keep(m[1] || m[2])
    if (!placeOk(place)) return null
    // "directions to install node" is not a way somewhere.
    return named(place) ? out(place, place) : out(place, place, { sure: false, min: KNOWN })
  }
  m = GET_TO.exec(text1)
  if (m) {
    const place = keep(m[1])
    if (!placeOk(place)) return null
    if (named(place)) return out(place, place)
    if (LANDMARK.test(place.toLowerCase())) return out(place, place, { min: KNOWN })
    // "how to reach hampi": only a place called that ("how do I get to
    // grips with it" is not one).
    return text1.startsWith('how ') && !text1.startsWith('how far') && short(place) && place.split(' ').length <= 3
      ? out(place, place, { sure: false, min: LIKELY, exact: true })
      : null
  }
  m = WHERE_IS_IT.exec(text1)
  if (m) {
    const place = keep(m[1])
    if (placeOk(place) && place.split(' ').length <= 5 && !NOT_SOMEWHERE.test(place.toLowerCase())) {
      return named(place) ? out(place, place, { min: LIKELY }) : out(place, place, { sure: false, min: KNOWN })
    }
  }
  m = WHERE.exec(text1) || WHERE_OTHER.exec(text1)
  if (m && !DOING.test(text1)) {
    const rest = m[1]
    if (NOT_WHERE.test(rest)) return null
    const located = PLACE_TAIL.test(rest)
    const place = keep(rest)
    if (!placeOk(place)) return null
    if (located || named(place)) return out(place, place)
    // "where is pune", "where is the eiffel tower": likely a place, and
    // the map shows only when a well-known one is found. "where is the
    // remote" has only its words against it, so it is not searched for.
    const article = /^(?:the|a|an)\s/.test(rest)
    const words = place.split(' ').length
    if (words > 5 || NOT_SOMEWHERE.test(place.toLowerCase())) return null
    const sure = article ? LANDMARK.test(place.toLowerCase()) : words <= 3
    return out(place, place, { sure, min: KNOWN })
  }
  m = NEAR_WHAT.exec(text1)
  if (m) {
    const place = keep(nameIn(m[1]))
    if (!short(place) || /^(?:me|here|us|you|home|town)$/i.test(place)) return null
    if (named(place) || LANDMARK.test(place.toLowerCase())) return out(place, `things to do near ${place}`, { min: LIKELY })
    return null
  }
  m = DOING.exec(text1) || WORTH.exec(text1) || GOING.exec(text1)
  if (m) {
    const place = keep(nameIn(m[1]))
    if (!placeOk(place) || place.split(' ').length > 5 || NOT_SOMEWHERE.test(place.toLowerCase()) || /^(?:me|here|us|you|home|town)$/i.test(place)) return null
    return out(place, place, { min: named(place) ? LIKELY : KNOWN })
  }
  m = GOOD_IN.exec(text1)
  if (m) {
    const place = keep(nameIn(m[1]))
    if (!short(place) || /^(?:me|here|us|you|home|town)$/i.test(place)) return null
    return named(place) ? out(place, place, { min: LIKELY }) : out(place, place, { sure: false, min: KNOWN })
  }
  m = ITS_PLACE.exec(text1)
  if (m) {
    const place = keep(m[1])
    if (!short(place) || NOT_LOCATED.test(place.toLowerCase())) return null
    return named(place) ? out(place, place) : out(place, place, { sure: false, min: KNOWN })
  }
  // The whole question, not without "tell me".
  m = ABOUT.exec(lower)
  if (m) {
    const place = keep(nameIn(m[1]))
    if (named(place) && short(place) && place.split(' ').length <= 3) return out(place, place, { sure: false, min: WELL_KNOWN, area: true })
    return null
  }
  // Said where they are, with a name: a map of it, but the words alone
  // are no reason to search the web. As a reply to "where are you?", a
  // name in small letters or on its own counts too.
  m = I_AM_IN.exec(text1)
  if (m) {
    const place = keep(nameIn(m[1]))
    if (short(place) && place.split(' ').length <= 4 && (named(place) || reply)) return out(place, place, { sure: false, min: named(place) ? LIKELY : KNOWN })
    return null
  }
  if (reply) {
    const place = keep(nameIn(text1))
    if (named(place) && short(place) && place.split(' ').length <= 3 && /^[\p{L}\s.'-]+$/u.test(place) && !NOT_A_REPLY.test(place)) return out(place, place, { sure: false, min: LIKELY })
  }
  // From one place to another in a few words, with a word for the way:
  // "pune to mumbai distance", "Mumbai to Pune by train".
  m = PAIR.exec(text1)
  if (m && (m[1] || m[4])) {
    const from = keep(nameIn(m[2]))
    const to = keep(nameIn(m[3]))
    const ok = (p) => short(p) && p.length >= 3 && p.split(' ').length <= 3 && !BARE_NOT.test(p.toLowerCase()) && !WHEN.test(p.toLowerCase())
    if (ok(from) && ok(to)) return out(to, `${from} to ${to}`, { min: named(to) ? LIKELY : KNOWN })
  }
  // A name on its own, as typed in a search box ("Eiffel tower", "Goa",
  // "show me hampi"): a map only of a town or sight called just that
  // (placeFits, sight and exact). A sight's name, a place the person
  // asked to be shown, a trip ("Goa trip") or a reply to "where are you?"
  // in small letters ("pune") is enough at a lower bar than a name alone
  // ("Goa", "Jordan"), which is as often someone or something else. Only
  // "Show me Goa" and "Goa trip" are reasons to search the web.
  let bare = text1
  let trip = false
  for (let i = 0; i < 3; i++) {
    bare = bare.replace(TAIL, (tail) => {
      if (/(?:trip|itinerary|tour|travel guide|travel plan)$/.test(tail)) trip = true
      return ''
    })
  }
  bare = bare.trim()
  const place = keep(bare.replace(/^the /, ''))
  if (!asks && !/^an? /.test(bare) && place.length >= 3 && bareName(place)) {
    const lowerPlace = place.toLowerCase()
    // A sight's name, not the word for one ("tower") or a name that is
    // as often something else ("Amazon").
    const sightName = (LANDMARK.test(lowerPlace) || SIGHT_WORD.test(lowerPlace)) && (place.includes(' ') || ONE_WORD_SIGHT.test(lowerPlace))
    const capitals = named(place)
    const alone = { exact: true, sight: true }
    if (trip && capitals) return out(place, place, { min: LIKELY })
    if (trip) return TRIP_KIND.test(lowerPlace) ? null : out(place, place, { sure: false, min: KNOWN, ...alone })
    if (showMe) return out(place, place, { sure: capitals || sightName, min: capitals || sightName ? LIKELY : KNOWN, ...alone })
    if (reply) return out(place, place, { sure: false, min: KNOWN, ...alone })
    if (sightName) return out(place, place, { sure: false, min: LIKELY, ...alone })
    if (ON_ITS_OWN.test(place) && titled(place)) return out(place, place, { sure: false, min: WELL_KNOWN, ...alone })
  }
  return null
}

// A place called just what was asked, in small letters too ("hampi" is
// Hampi): this well known is enough, since no other word was meant. Most
// towns and sights people travel to are known less than a city.
const NAMED = 0.15
// Words that make a name a sight or an area, however little known: "koregaon
// park", "sinhagad fort". Not streets and roads, which every town has.
const SIGHT_WORD = /(?<![\p{L}\p{N}])(?:fort|fortress|palace|temple|castle|park|falls|waterfall|lake|beach|island|tower|bridge|museum|cathedral|basilica|mosque|shrine|monument|memorial|caves?|dam|gardens?|ghats?|peak|valley|wada|stupa|minar|mahal)(?![\p{L}\p{N}])/u

// A name as compared: no accents, case or punctuation, no "the" before it.
function plainName (text) {
  return String(text ?? '').normalize('NFKD').replace(/\p{M}+/gu, '').toLocaleLowerCase('en-US')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '')
}

/**
 * Whether the place found has the very name asked for, as its name or one
 * of its other names ("Alibaug" for Alibag, "Bombay" for Mumbai).
 * @param {{ place?: string } | null} asked askedForPlace's
 * @param {{ name?: string, names?: string[] } | null} found parseNominatim's
 */
export function namedAs (asked, found) {
  const want = plainName(asked?.place)
  if (!want || !found) return false
  const names = [found.name, ...(Array.isArray(found.names) ? found.names : [])]
  return names.some((name) => typeof name === 'string' && plainName(name) === want)
}

/**
 * Whether the place Nominatim found is one to show for what was asked: a
 * name that may be any word ("success", "remote") shows only when the
 * place found is well known, or has that very name.
 * @param {{ place?: string, min?: number, sure?: boolean, area?: boolean, sight?: boolean } | null} asked askedForPlace's
 * @param {{ importance?: number, category?: string, name?: string, names?: string[] } | null} found parseNominatim's
 */
export function placeFits (asked, found) {
  if (!asked || !found) return false
  const category = typeof found.category === 'string' ? found.category : ''
  // "tell me about Amazon" is not about a warehouse of that name.
  if (asked.area === true && !TOWN.test(category)) return false
  // "Apple" on its own is not a shop of that name.
  if (asked.sight === true && !SIGHT.test(category)) return false
  // A name on its own: only the place called that ("Goa", not "Goa
  // Velha").
  if (asked.exact === true && !namedAs(asked, found)) return false
  let min = Number.isFinite(asked.min) ? asked.min : 0
  // Words that say it is a place ("where is hampi") and a town of that
  // name: that town, well known or not. Phones leave names in small
  // letters, and many towns people ask about are not well known.
  if (asked.sure === true && TOWN.test(category)) min = Math.min(min, LIKELY)
  const importance = Number.isFinite(found.importance) ? found.importance : 0
  if (min <= 0 || importance >= min) return true
  // A sight of the name asked for counts however little known ("sinhagad
  // fort"); a street does not.
  const sightName = SIGHT_WORD.test(plainName(asked.place)) && category !== 'highway'
  if (asked.exact === true) return sightName
  // "where's lonavala": the town's station, known less than a city, but
  // the place of that name. Not when only a name with a capital would say
  // it is a place: "where is the remote" finds a village called Remote.
  if (asked.sure !== true && !/^\p{Lu}/u.test(String(asked.place ?? ''))) return false
  if (!namedAs(asked, found)) return false
  return importance >= NAMED || sightName
}

// The fields a place's names are in: its name, in any language, and its
// other, old, official and local names. Not short names ("CAT" is
// Catalonia), which are words of their own.
const NAME_KEY = /^(?:name|alt_name|old_name|official_name|int_name|loc_name)(?::[a-z]{2,3}(?:-[A-Za-z]{2,8})?)?$/
const MAX_NAMES = 120

/** The Nominatim request that finds a place: one result, as JSON. */
export function nominatimRequest (place) {
  const q = String(place ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_PLACE)
  return {
    // namedetails: the place's other names, to tell it is the one asked for.
    url: `${NOMINATIM_URL}?format=jsonv2&limit=1&namedetails=1&q=${encodeURIComponent(q)}`,
    method: 'GET',
    headers: { Accept: 'application/json' }
  }
}

function inRange (n, low, high) {
  return Number.isFinite(n) && n >= low && n <= high
}

// The names a place goes by (namedetails), for namedAs: each without
// control characters, a value with several split at ";".
function namesOf (details) {
  const names = new Set()
  if (!details || typeof details !== 'object' || Array.isArray(details)) return []
  for (const [key, value] of Object.entries(details).slice(0, 400)) {
    if (!NAME_KEY.test(key) || typeof value !== 'string') continue
    for (const part of value.slice(0, 600).split(';')) {
      let name = ''
      for (const ch of part) {
        const c = ch.codePointAt(0)
        name += c < 32 || (c >= 0x7f && c <= 0x9f) ? ' ' : ch
      }
      name = name.replace(/\s+/g, ' ').trim().slice(0, 120)
      if (name) names.add(name)
      if (names.size >= MAX_NAMES) return [...names]
    }
  }
  return [...names]
}

/**
 * The place in Nominatim's reply, or null.
 * @returns {{ lat: number, lon: number, name: string, label: string,
 *   bbox: [number, number, number, number] | null, importance: number,
 *   category: string, names: string[] } | null} bbox is
 *   [south, north, west, east]. names: the other names it goes by.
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
  // How well known the place is, 0 to 1 (placeFits).
  const importance = Number(hit.importance)
  // What kind of thing it is, as OpenStreetMap files it: 'place' and
  // 'boundary' are towns, regions and countries.
  const category = typeof hit.category === 'string' && /^[a-z_]{1,32}$/.test(hit.category) ? hit.category : ''
  return { lat, lon, name, label, bbox, importance: inRange(importance, 0, 1) ? importance : 0, category, names: namesOf(hit.namedetails) }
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

const IN_US = /^(?:united states(?: of america)?|usa|u\.?s\.?a?\.?)$/i

/**
 * What DuckDuckGo Maps searches when the map is clicked: the place's name
 * and its country ("Hampi, India", "Tour Eiffel, France"), or in the
 * United States its state ("Springfield, Illinois"), so it opens the place
 * found and not one of that name near the person. More of the address
 * sends it astray ("Hampi, Vijayanagara, India" finds a shop in
 * California). Places around one keep the words they were asked with,
 * with the country ("cafes near Shibuya, Japan"); the way from one place
 * to another stays as asked ("Pune to Mumbai").
 * @param {{ place: string, search: string }} asked askedForPlace's
 * @param {{ name?: string, label?: string } | null} found parseNominatim's
 */
export function mapsSearch (asked, found) {
  if (!asked) return ''
  // Postcodes, house numbers and counties say little to a map search
  // ("New York County" finds a shop of that name).
  const parts = String(found?.label || '').split(',').map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p && !/\d/.test(p) && !/\b(?:county|(?:sub)?district|municipality|prefecture|arrondissement|borough|ward|taluk|taluka|tehsil|mandal|subdivision|division)\b/i.test(p))
  const country = parts.length >= 2 ? parts[parts.length - 1] : ''
  const area = IN_US.test(country) && parts.length >= 3 ? parts[parts.length - 2] : country
  if (asked.search !== asked.place) {
    const search = String(asked.search || '')
    if (!/ near /i.test(search) || !area || plainName(search).endsWith(plainName(area))) return search
    return `${search}, ${area}`.slice(0, 200)
  }
  if (!area) return asked.place
  // The name Nominatim gives, or the address's first part when that is a
  // number ("10, Downing Street").
  const own = String(found?.name || '').replace(/\s+/g, ' ').trim()
  const name = /\p{L}/u.test(own) ? own : parts[0]
  // A state of the United States: with its country.
  const where = plainName(name) === plainName(area) ? country : area
  if (plainName(name) === plainName(where)) return asked.place
  return `${name}, ${where}`.slice(0, 200)
}
