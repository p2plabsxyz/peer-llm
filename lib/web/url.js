// Which addresses a web search may open. Search results come from anyone, so a
// result could point at this device, the router or another machine on the
// local network. Only public web pages on the usual ports are opened. Apps
// also check the addresses a name resolves to (isPublicAddress), and every
// redirect.

const LOCAL_NAMES = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|test|invalid|example|onion|arpa)$/i

// A web page this device may fetch for a search: http or https, no login in
// the address, the default port, and a public host name or address.
export function isPublicHttpUrl (value) {
  let url
  try {
    url = value instanceof URL ? value : new URL(String(value))
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (url.username || url.password) return false
  if (url.port && !((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80'))) return false
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) return false
  if (host.startsWith('[')) return isPublicAddress(host.slice(1, -1))
  if (isIPv4(host)) return isPublicAddress(host)
  // A single word ("router") is a local name; so are the reserved endings.
  if (!host.includes('.') || LOCAL_NAMES.test(host)) return false
  return true
}

function isIPv4 (host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
}

function ipv4Parts (address) {
  if (!isIPv4(address)) return null
  const parts = address.split('.').map(Number)
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null
}

function privateIPv4 ([a, b, c]) {
  return a === 0 || // this network
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier NAT
    (a === 169 && b === 254) || // link local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // protocol assignments, docs
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // docs
    (a === 203 && b === 0 && c === 113) || // docs
    a >= 224 // multicast and reserved
}

// The groups of an IPv6 address as numbers, with an embedded IPv4 address
// turned into its two groups. null when it is not one.
function ipv6Groups (address) {
  let text = String(address).toLowerCase()
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)
  if (v4) {
    const parts = ipv4Parts(v4[1])
    if (!parts) return null
    text = text.slice(0, -v4[1].length) + ((parts[0] << 8) | parts[1]).toString(16) + ':' + ((parts[2] << 8) | parts[3]).toString(16)
  }
  if (!/^[0-9a-f:]+$/.test(text)) return null
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.map((g) => parseInt(g, 16))
}

// Whether an address is on the public internet: not this device, the local
// network, a reserved range, or an IPv6 form of one of those.
export function isPublicAddress (address) {
  const v4 = ipv4Parts(String(address))
  if (v4) return !privateIPv4(v4)
  const g = ipv6Groups(address)
  if (!g) return false
  // Only global unicast (2000::/3) is public.
  if ((g[0] & 0xe000) !== 0x2000) {
    // ::ffff:a.b.c.d is an IPv4 address.
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return !privateIPv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])
    return false
  }
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false // docs
  if (g[0] === 0x2001 && g[1] === 0) return false // Teredo, which carries an IPv4 address
  if (g[0] === 0x2002) return false // 6to4, likewise
  if (g[0] === 0x2001 && g[1] < 0x200) return false // other protocol assignments
  return true
}
