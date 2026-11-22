// The PeerSky bird, small: a round blue bird with a big eye, a dark wing and
// thin legs, drawn with half blocks so each row of text holds two rows of
// pixels. A theme colors it in its own highlights.

import { seg } from './style.js'

// s sky, b blue, w wing, e eye white, k pupil, y beak, l legs, . nothing.
const PIXELS = [
  '.....bbbbbb.....',
  '...bbssssseeb...',
  '..bssssseeeeeyy.',
  '.bsssssseekeb...',
  '.bsswssseeeeb...',
  'bbsswwssssssb...',
  '.bsswwwsssssb...',
  '.bswwwwsssssb...',
  '..bssssssssb....',
  '...bbssssbb.....',
  '.....bbbbb......',
  '......l.l.......'
]

// Its body and edge are PeerSky's blues, or the theme's highlights.
const COLOR = { s: 'body', b: 'edge', w: 'wing', e: 'white', k: 'pupil', y: 'beak', l: 'grey' }

// Without colors: the bird's shape, with its eye left open.
const SHAPE = { s: true, b: true, w: true, k: true, y: true, l: true, e: false }

export const BIRD_WIDTH = PIXELS[0].length
export const BIRD_HEIGHT = Math.ceil(PIXELS.length / 2)

// The bird as rows of segments, for a terminal with `depth` colors.
export function bird (depth) {
  const rows = []
  for (let y = 0; y < PIXELS.length; y += 2) {
    const top = PIXELS[y]
    const bottom = PIXELS[y + 1] || '.'.repeat(top.length)
    const row = []
    for (let x = 0; x < top.length; x++) {
      const t = top[x]
      const b = bottom[x]
      if (depth === 0) {
        const up = SHAPE[t] === true
        const down = SHAPE[b] === true
        row.push(seg(up && down ? '█' : up ? '▀' : down ? '▄' : ' '))
        continue
      }
      const tc = COLOR[t]
      const bc = COLOR[b]
      if (!tc && !bc) row.push(seg(' '))
      else if (tc && !bc) row.push(seg('▀', { fg: tc }))
      else if (!tc && bc) row.push(seg('▄', { fg: bc }))
      else if (tc === bc) row.push(seg('█', { fg: tc }))
      else row.push(seg('▀', { fg: tc, bg: bc }))
    }
    rows.push(row)
  }
  return rows
}
