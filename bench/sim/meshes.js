// Emulated meshes: which devices, where they are, and which model files
// each one keeps.

import { TYPES, typeOf, drawMix } from './devices.js'
import { unit } from './links.js'
import { loadModels } from './models.js'
import { lendOf } from './device.js'

const SHORT = {
  'iphone-13-mini': 'iphone13mini',
  'iphone-16': 'iphone16',
  'android-mid': 'android',
  'android-high': 'androidpro',
  'macbook-air-m5': 'm5air',
  'mac-mini-m1': 'm1mini',
  'macbook-pro-m4-pro': 'm4pro',
  'mac-studio-m4-max': 'studio',
  'laptop-rtx-4060': 'rtx4060',
  'desktop-rtx-4070': 'rtx4070',
  'desktop-rtx-4090': 'rtx4090',
  'laptop-cpu': 'cpulaptop',
  'raspberry-pi-5': 'pi5'
}

// The model files a device keeps: every device the small model, and the
// models it runs alone. A "hub" keeps large ones too, to split them with
// the others: a computer with an 8 GB GPU or more, a CPU laptop, a Mac of
// 32 GB or more, each files of up to 250 GB; the Mac Studio and the 24 GB
// GPU desktop any size. Phones, Pis and 8 GB Macs keep only what they run
// alone.
export function heldBy (typeId, { models = loadModels(), planOnly = false, giant = false } = {}) {
  const type = typeOf(typeId)
  const lend = lendOf(type)
  const hub = !type.phone && type.group !== 'pi' && type.memory >= 16 * 1024 ** 3
  const big = typeId === 'mac-studio-m4-max' || typeId === 'desktop-rtx-4090'
  const out = []
  for (const m of Object.values(models)) {
    // Models for plans only are never run, so only meshes that plan them
    // keep their files.
    if (m.only === 'check' || (m.only === 'plan' && !planOnly) || (m.only === 'giant' && !giant)) continue
    if (m.key === 'qwen-0.8b' || lend >= m.need || (hub && (big || m.fileBytes <= 250e9))) out.push(m.key)
  }
  return out
}

// Shuffled the same way every run.
function shuffle (list, seed) {
  return list.map((x, i) => ({ x, k: unit(`${seed}:${i}`) })).sort((a, b) => a.k - b.k).map((e) => e.x)
}

// A mesh of devices of `types` (type ids, in order), placed:
//   home   one home, one Wi-Fi
//   city   homes of `homeSize` in one city
//   far    homes of `homeSize`, each in its own city, in one region
//   world  homes of `homeSize`, spread over four regions
// `first`: type ids that come first and stay together in the first home
// (the device that asks, say). Returns [{ name, type, place, held }].
export function placeDevices (types, { layout = 'city', homeSize = 5, seed = 1, first = [], planOnly = false, giant = false } = {}) {
  const rest = types.slice()
  for (const t of first) rest.splice(rest.indexOf(t), 1)
  const ordered = [...first, ...shuffle(rest, seed)]
  const counts = {}
  const out = []
  ordered.forEach((type, i) => {
    counts[type] = (counts[type] || 0) + 1
    const homeNo = layout === 'home' ? 0 : Math.floor(i / homeSize)
    const city = layout === 'home' || layout === 'city' ? 'c0' : `c${homeNo}`
    const region = layout === 'world' ? `r${homeNo % 4}` : 'r0'
    out.push({ name: `${SHORT[type]}-${counts[type]}`, type, place: { home: `h${homeNo}`, city, region }, held: heldBy(type, { planOnly, giant }) })
  })
  return out
}

export function mesh (size, mix, opts = {}) {
  const types = drawMix(size, mix)
  // The device that asks is always there: one iPhone 13 mini first.
  const first = opts.first ?? ['iphone-13-mini']
  for (const t of first) if (!types.includes(t)) types[types.length - 1] = t
  return placeDevices(types, { ...opts, first })
}

export function countTypes (devices) {
  const out = {}
  for (const d of devices) out[d.type] = (out[d.type] || 0) + 1
  return out
}

export { TYPES }
