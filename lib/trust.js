// Trust is an input to scheduling, not a property of the network (paper
// Section 8). Members of a private mesh get full trust. Public peers start in
// the middle and move with what they do: answers raise their score slowly,
// failures lower it quickly.
//
// Pass your own provider to a Mesh as `trust: (node) => number` to use
// organisational identity, attestation or anything else.

export const PUBLIC_START = 0.5
export const FLOOR = 0.05
export const CEILING = 0.95
export const MAX_TRACKED = 4096
// Node ids are 64 hex characters; anything much longer is not one.
const MAX_ID = 128

function inBounds (score) {
  return typeof score === 'number' && score >= FLOOR && score <= CEILING
}

function isId (id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID
}

export class Reputation {
  constructor ({ start = PUBLIC_START } = {}) {
    // A stranger never starts trusted, nor below the floor.
    this.start = Number.isFinite(start) ? Math.min(CEILING, Math.max(FLOOR, start)) : PUBLIC_START
    this.scores = new Map()
  }

  get (node) {
    if (!node) return 0
    if (node.scope === 'private' || node.self) return 1
    const score = this.scores.get(node.id)
    return score === undefined ? this.start : score
  }

  record (id, outcome) {
    if (!isId(id)) return
    let score = this.scores.get(id)
    if (score === undefined) score = this.start
    if (outcome === 'success') score += (CEILING - score) * 0.1
    else if (outcome === 'failure' || outcome === 'timeout') score -= (score - FLOOR) * 0.3
    else return
    // Keep the most recent peers; Map iteration order is insertion order.
    this.scores.delete(id)
    this.scores.set(id, score)
    if (this.scores.size > MAX_TRACKED) this.scores.delete(this.scores.keys().next().value)
  }

  toJSON () {
    return Object.fromEntries(this.scores)
  }

  // Scores saved by toJSON, oldest first. What this device recorded since it
  // started is newer, so it wins and stays the most recent.
  load (saved) {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return
    const merged = new Map()
    for (const [id, score] of Object.entries(saved)) {
      if (isId(id) && inBounds(score) && !this.scores.has(id)) merged.set(id, score)
    }
    for (const [id, score] of this.scores) merged.set(id, score)
    // A saved file is input too: keep the newest entries.
    for (const id of merged.keys()) {
      if (merged.size <= MAX_TRACKED) break
      merged.delete(id)
    }
    this.scores = merged
  }
}
