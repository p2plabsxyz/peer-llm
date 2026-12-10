// Two devices that join one mesh a moment apart, each in its own process,
// meet within seconds, every time.
//
// On a small DHT hyperdht's server cannot tell its NAT type, gives up on the
// holepunch, and drops the stream, while the dialling side has already got
// through on the LAN shortcut and opened its socket (the handshake went over
// the DHT). That side then waits on a connection nothing answers. Separate
// processes, because in one the race goes the other way.

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createSecret, encodeInvite } from '../lib/secret.js'
import { testnet } from './helpers/net.js'

const CHILD = fileURLToPath(new URL('./helpers/mesh-child.js', import.meta.url))
const ROUNDS = 5
// From the second device's join to both seeing the other with an advert
// and a round trip.
const WITHIN = 4000

let net
// 3 DHT nodes on purpose: the small DHT where the race above happens.
before(async () => { net = await testnet(28510, 3) })
after(() => net.destroy())

// A device in its own process. next(event) resolves with that line, or
// rejects once `by` (a time) passes.
function device (t, name, code, flush = false) {
  const args = [CHILD, JSON.stringify(net.bootstrap), code, name]
  if (flush) args.push('flush')
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = []
  const waiting = new Set()
  let buffered = ''
  child.stdout.setEncoding('utf8').on('data', (d) => {
    buffered += d
    let i
    while ((i = buffered.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffered.slice(0, i)))
      buffered = buffered.slice(i + 1)
    }
    for (const fn of waiting) fn()
  })
  const exited = new Promise((resolve) => child.on('close', resolve))
  child.on('close', () => { for (const fn of waiting) fn() })
  t.after(() => {
    child.kill('SIGKILL')
    return exited
  })
  return {
    next (event, by = Date.now() + 20_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(done, Math.max(0, by - Date.now()))
        function done () {
          const line = lines.find((l) => l.event === event)
          if (!line && Date.now() < by && child.exitCode === null) return
          clearTimeout(timer)
          waiting.delete(done)
          if (line) resolve(line)
          else reject(new Error(`${name}: no ${event}`))
        }
        waiting.add(done)
        done()
      })
    },
    close () {
      child.stdin.end()
      return exited
    }
  }
}

test('devices joining one mesh a moment apart see each other within seconds, every time', { timeout: 60_000 }, async (t) => {
  const took = []
  for (let round = 1; round <= ROUNDS; round++) {
    const code = encodeInvite(createSecret())
    const a = device(t, 'A', code, true)
    await a.next('flushed')
    const b = device(t, 'B', code)
    const joined = await b.next('joined')
    // A little longer than WITHIN, so a late meeting shows as how late.
    const by = joined.at + WITHIN + 500
    const linked = await Promise.allSettled([a.next('linked', by), b.next('linked', by)])
    const late = linked.map((r) => (r.status === 'fulfilled' ? r.value.at - joined.at : null))
    assert.ok(late.every((ms) => ms !== null && ms <= WITHIN), `round ${round}: A saw B after ${late[0] ?? 'more than ' + (WITHIN + 500)} ms, B saw A after ${late[1] ?? 'more than ' + (WITHIN + 500)} ms`)
    took.push(Math.max(...late))
    await Promise.all([a.close(), b.close()])
  }
  t.diagnostic(`met after ${took.join(', ')} ms`)
})
