// Time limits in tests are set on a fast computer with nothing else running.
// On a slower computer, or one busy with other work, the same code takes
// longer without anything being wrong with it. slowdown() says how much
// slower this computer runs right now, from a fixed piece of work timed just
// before a check, so a limit can grow with it. A real slowdown in the code,
// say work that grows with the square of its input, is still many times over
// any limit and fails.

import { performance } from 'node:perf_hooks'

// The fastest the reference work ran on the computer the limits were set on
// (an M5 Mac), in milliseconds.
export const REFERENCE_MS = 3.4

// Work like the planner's and the word reader's: objects in arrays, a sort,
// a map, and a walk over a long string.
function reference () {
  const items = []
  for (let i = 0; i < 20_000; i++) items.push({ id: i, value: (i * 2654435761) % 1000003, name: 'n' + i })
  items.sort((a, b) => a.value - b.value)
  const byName = new Map()
  for (const item of items) byName.set(item.name, item.value)
  const text = 'the quick brown fox jumps over the lazy dog '.repeat(2_000)
  let spaces = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 32) spaces++
  return spaces + byName.size
}

/** How many times slower than the reference computer this one runs now, at least 1. */
export function slowdown (runs = 7) {
  reference()
  let best = Infinity
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    reference()
    best = Math.min(best, performance.now() - start)
  }
  return Math.max(1, best / REFERENCE_MS)
}
