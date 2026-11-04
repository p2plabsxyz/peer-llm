// One device in a process of its own, for tests that need meshes on separate
// event loops, as they are on separate machines:
//
//   node mesh-child.js <bootstrap JSON> <code> <name> [flush]
//
// It joins the mesh with the code and says what happens on stdout, one JSON
// line each: "joined" with when the join started, "flushed" once its swarm
// has announced (with flush), and "linked" once it sees another device with
// an advert and a round trip. It closes when stdin ends.

import { Mesh } from '../../lib/mesh.js'
import { MemoryStorage } from '../../lib/storage.js'

const [bootstrap, code, name, flush] = process.argv.slice(2)

function say (event, extra = {}) {
  process.stdout.write(JSON.stringify({ event, at: Date.now(), ...extra }) + '\n')
}

const mesh = new Mesh({ storage: new MemoryStorage(), bootstrap: JSON.parse(bootstrap), lan: false, name })
mesh.on('warning', () => {})
let closing = null
const close = () => {
  if (!closing) closing = mesh.close().finally(() => process.exit(0))
  return closing
}
process.stdin.on('data', () => {})
process.stdin.on('end', close)
process.stdin.on('error', close)

await mesh.ready()
let linked = false
const check = () => {
  if (linked || !mesh.peers().some((p) => p.memory && p.rtt !== null)) return
  linked = true
  clearInterval(timer)
  say('linked')
}
const timer = setInterval(check, 10)
mesh.on('update', check)

const at = Date.now()
await mesh.join(code)
say('joined', { at, id: mesh.id })
if (flush === 'flush') {
  await mesh.private.swarm.flush()
  say('flushed')
}
