// A device whose LAN port another program holds, in a process of its own:
//
//   node lan-in-use.js <port>
//
// It holds the port itself, joins a mesh (so the LAN cannot open), closes
// the mesh and lets go of the port. Each step is a JSON line on stdout. With
// nothing left running, the process then ends on its own, which the test
// waits for. A system that lets a second socket bind a port one holds opens
// the LAN anyway, and says so.

import dgram from 'node:dgram'
import { Mesh } from '../../lib/mesh.js'
import { MemoryStorage } from '../../lib/storage.js'
import { MemoryAdapter } from './memory-adapter.js'

const port = Number(process.argv[2])
const say = (event, extra = {}) => process.stdout.write(JSON.stringify({ event, ...extra }) + '\n')

const holder = dgram.createSocket('udp4')
await new Promise((resolve) => holder.bind(port, '127.0.0.1', resolve))
say('holding')

const mesh = new Mesh({
  storage: new MemoryStorage(),
  bootstrap: [],
  lan: { host: '127.0.0.1', port, allowLoopback: true, adapter: new MemoryAdapter(new Set()) }
})
// Every warning goes to stderr too, so a test that waits in vain says why.
mesh.on('warning', (err) => process.stderr.write(`warning: ${err?.code || ''} ${err?.message}\n`))
const refused = new Promise((resolve) => mesh.on('warning', (err) => { if (/in use/.test(err?.message)) resolve(err) }))
await mesh.ready()
await mesh.create('home')
say('created')
let waiting = true
const opened = (async () => {
  while (!mesh.private?.lan) {
    if (!waiting) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
})()
const err = await Promise.race([refused, opened])
waiting = false
if (err) say('refused', { message: err.message })
else say('opened')
await mesh.close()
holder.close()
say('closed')
