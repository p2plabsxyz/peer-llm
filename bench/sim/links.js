// The links between emulated devices: how far apart two devices are, and a
// delay line on every frame one sends the other, as on that link.
//
// Every device has a place: a home, in a city, in a region of the world.
// Two devices in one home share its Wi-Fi; in one city they reach each
// other across two homes' internet connections; in one region across a
// continent; otherwise across an ocean. Each pair gets a round trip drawn
// once from its class's range (seeded by the two ids, so a run is the same
// every time), and every frame either sends the other waits half of it.
//
// The home numbers are measured (bench/results/home/devices.json): pings of
// 7.5 to 10 ms between devices on one Wi-Fi, and a hop of a split costing
// 21.5 ms a token there. A ping on an idle link is shorter than the round
// trips a busy one gives a split's traffic, so the frames of a split's
// tunnels (TUNNEL_DATA, TUNNEL_ACK) wait TUNNEL_EXTRA more, fitted so the
// emulated split of the home results runs at their measured speed (see
// hopModel). The other classes are modeled from published round trips (see
// SOURCES), with the same extra, since those devices sit on home Wi-Fi too.
//
// A link also has a bandwidth: frames leave a device's uplink one after the
// other at its rate (one uplink for its Wi-Fi, one for its home's internet
// connection, as each device's own share). Frames on one connection always
// arrive in the order they were sent, as on the real stream.

import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { TYPES } from '../../lib/protocol.js'

export const SOURCES = Object.freeze({
  wifi: 'measured: pings of 7.5 to 10 ms (medians) between the MacBook, the Mac mini, the Pi and the iPhone on one home Wi-Fi, bench/results/home/devices.json',
  city: 'FCC, Measuring Broadband America: 17 to 28 ms average peak-period latency from a home to a nearby test server for fiber and cable; two homes in one city are about that apart',
  far: 'Verizon, IP latency statistics (October 2026): 33 ms average round trip across its North American backbone, plus the access network at both ends',
  world: 'Verizon, IP latency statistics (October 2026): 70 ms trans-Atlantic and 112 ms trans-Pacific averages across its backbone, plus the access network at both ends',
  bandwidth: 'fitted: 38 Mbit/s, what the measured split moved between two devices on one Wi-Fi as it read its prompt; used for every class, for activations and for loading a part of a model a device has not had before'
})

// Round trips in ms (low, high) for a pair of each class.
// mbps: what a split's tunnels moved between two devices on the home
// Wi-Fi, fitted on the measured split's prompt (the M1 split read 951
// prompt tokens in 2.04 s, where its two parts alone take 0.39 s: the rest
// is the activations, 7.8 MB both ways, at about 38 Mbit/s). It stands for
// every class: devices in other homes sit behind Wi-Fi too, and a home's
// upload is seldom faster.
export const CLASSES = Object.freeze({
  wifi: { label: 'same Wi-Fi', rtt: [7.5, 10], mbps: 38, how: 'measured' },
  city: { label: 'same city', rtt: [15, 25], mbps: 38, how: 'modeled' },
  far: { label: 'far apart (one continent)', rtt: [60, 100], mbps: 38, how: 'modeled' },
  world: { label: 'another continent', rtt: [120, 180], mbps: 38, how: 'modeled' }
})

// What llama.cpp's RPC does per hop of a split, per token, fitted on real
// llama.cpp on one machine (bench/results/throughput.json and
// latency.json): a fixed cost, and 1.19 round trips of the link. The
// tunnels' own cost comes from the real tunnels here.
export const HOP = Object.freeze({
  // ms: the split over llama.cpp's own TCP, less the device alone
  // (149.06 against 120.63 tokens/s over 2 devices, 105.43 over 3).
  fixed: 1.45,
  // Round trips per token: the slope of the time a token takes against the
  // round trip added, 0 to 50 ms (latency.json).
  roundTrips: 1.19
})

// One-way ms the frames of a split's tunnels wait on top of the link's
// round trip, fitted to the home split (see hopModel): 21.5 ms a hop at a
// 10 ms ping is 15.8 ms of round trip at 1.19 a token, with the fixed cost
// and the tunnels' 1.33 ms (throughput.json) out.
export const TUNNEL_EXTRA = 2.9

// The hop the model gives, ms per token: fixed + tunnels + 1.19 x (the
// ping's round trip + twice the tunnel extra), and a token's activations
// (`bytes`, each way) at the link's rate.
export function hopModel (rtt, { fixed = HOP.fixed, tunnel = 1.33, roundTrips = HOP.roundTrips, extra = TUNNEL_EXTRA, bytes = 0, mbps = CLASSES.wifi.mbps } = {}) {
  return fixed + tunnel + roundTrips * (rtt + 2 * extra) + 2 * (bytes * 8) / (mbps * 1000)
}

export function linkClass (a, b) {
  if (a.home === b.home) return 'wifi'
  if (a.city === b.city) return 'city'
  if (a.region === b.region) return 'far'
  return 'world'
}

// A number in [0, 1) from text, the same every run.
export function unit (text) {
  return createHash('sha256').update(text).digest().readUInt32BE(0) / 2 ** 32
}

// The round trip of a pair, in ms: in its class's range, the same whichever
// way round the pair is named.
export function pairRtt (idA, idB, cls) {
  const [lo, hi] = CLASSES[cls].rtt
  const key = idA < idB ? idA + idB : idB + idA
  return lo + (hi - lo) * unit(key)
}

const TUNNEL = new Set([TYPES.TUNNEL_DATA, TYPES.TUNNEL_ACK])

// A device's uplinks: frames leave one after the other at the link's rate.
export class Uplink {
  constructor (mbps) {
    this.bytesPerMs = (mbps * 1e6) / 8 / 1000
    this.free = 0
  }

  // When a frame of `bytes` handed over at `now` has left.
  take (bytes, now) {
    const start = Math.max(now, this.free)
    this.free = start + bytes / this.bytesPerMs
    return this.free
  }
}

// The frames of one connection, each due at max(the one before it, when
// it left the uplink + the one-way delay [+ the tunnel extra]): in order,
// as on the stream. Timers wake a millisecond early and the rest spins on
// setImmediate, as bench/net.js's DelayLine does.
export class LinkLine {
  constructor (send, { oneWay, extra = TUNNEL_EXTRA, uplink = null, stats = null }) {
    this.send = send
    this.oneWay = oneWay
    this.extra = extra
    this.uplink = uplink
    this.stats = stats
    this.queue = []
    this.last = 0
    this.timer = null
    this.immediate = null
    // A device that lost its power sends nothing more.
    this.dead = false
  }

  push (frame) {
    if (this.dead) return
    const now = performance.now()
    const left = this.uplink ? this.uplink.take(frame.byteLength, now) : now
    const extra = TUNNEL.has(frame[0]) ? this.extra : 0
    const due = Math.max(this.last, left + this.oneWay + extra)
    this.last = due
    this.queue.push({ frame, at: now, due })
    if (!this.timer && !this.immediate) this.arm()
  }

  arm () {
    const wait = this.queue[0].due - performance.now()
    if (wait > 1.5) this.timer = setTimeout(() => { this.timer = null; this.fire() }, wait - 1)
    else this.immediate = setImmediate(() => { this.immediate = null; this.fire() })
  }

  fire () {
    if (this.dead) return
    const now = performance.now()
    while (this.queue.length && this.queue[0].due <= now + 0.05) {
      const item = this.queue.shift()
      if (this.stats) {
        this.stats.frames++
        this.stats.late += Math.max(0, now - item.due)
      }
      this.send(item.frame)
    }
    if (this.queue.length) this.arm()
  }

  kill () {
    this.dead = true
    clearTimeout(this.timer)
    clearImmediate(this.immediate)
    this.timer = this.immediate = null
    this.queue = []
  }
}
