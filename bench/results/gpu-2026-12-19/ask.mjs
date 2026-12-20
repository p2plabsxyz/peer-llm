// Asks a peer-llm mesh from a device that runs no model, and measures each
// answer: time to the first token, tokens a second, where it ran, and what
// happened when a device failed part way.
//
//   MESH_CODE=aimesh1... MODEL=deepseek-v4-flash node ask.mjs
//
// MODEL        the model to ask (alias, name or id)
// MODE         auto, delegate or pipeline (left out: the mesh decides)
// RUNS         answers per prompt (5)
// TOKENS       tokens per answer (256)
// PROMPTS      short, long or short,long (short,long)
// LABEL        a word for this series, kept with every result
// OUT          a file to add one JSON line per answer to
// NAME         how this device shows in the mesh (the host name)
// KILL_AFTER   with KILL_CMD: run KILL_CMD once the answer has this many
// KILL_CMD     tokens, to stop a device part way through
// QUIET        1: do not print the answers
// TEMP         sampling temperature (0); above 0, each run has its own seed
import os from 'node:os'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { Mesh } from '@p2plabs/peer-llm'

const env = process.env
const code = env.MESH_CODE
if (!code) throw new Error('MESH_CODE is not set')
const model = env.MODEL
const runs = Number(env.RUNS || 5)
const tokens = Number(env.TOKENS || 256)
const prompts = (env.PROMPTS || 'short,long').split(',')
const label = env.LABEL || ''
const out = env.OUT || ''
const killAfter = Number(env.KILL_AFTER || 0)
const killCmd = env.KILL_CMD || ''

const t0 = Date.now()
const stamp = () => new Date().toISOString().slice(11, 23)
const log = (line) => process.stdout.write(`[${stamp()}] ${line}\n`)

// About 1,000 tokens of plain text for the long prompt.
const LONG = fs.readFileSync(new URL('./long-prompt.txt', import.meta.url), 'utf8')
const TEXT = {
  short: 'Explain in detail how a peer-to-peer network finds and connects two computers that are both behind home routers.',
  long: LONG + '\n\nSummarize the text above in detail, section by section.'
}

const mesh = new Mesh({
  name: env.NAME || os.hostname().replace(/\.local$/, ''),
  app: 'peer-llm-asker',
  share: { enabled: false, stage: false, memoryLimit: 0 },
  relay: false
})
await mesh.ready()
await mesh.join(code)
log(`joined the mesh as ${env.NAME || os.hostname()}, waiting for a device with ${model || 'a model'}`)

const want = (model || '').split(':')[0].toLowerCase()
const hasModel = (p) => (p.models || []).some((m) => !want || [m.id, m.alias, m.name].some((v) => typeof v === 'string' && v.toLowerCase().includes(want)))
for (let waited = 0; !mesh.peers().some(hasModel); waited += 500) {
  if (waited > 10 * 60_000) throw new Error('no device with the model after 10 minutes')
  await new Promise((resolve) => setTimeout(resolve, 500))
}
await new Promise((resolve) => setTimeout(resolve, 5000)) // round trips settle
for (const p of mesh.peers()) {
  log(`peer ${p.name || p.id.slice(0, 12)}: ${p.lan ? 'LAN' : p.via ? 'relayed' : 'internet'}, round trip ${Math.round(p.rtt)} ms, lends ${((p.memory?.lend ?? p.memory?.free ?? 0) / 2 ** 30).toFixed(0)} GB`)
}

async function ask (kind, n) {
  const body = {
    messages: [{ role: 'user', content: TEXT[kind] }],
    max_tokens: tokens,
    temperature: Number(env.TEMP || 0),
    // Greedy answers are the same at any seed; sampled ones get a seed per
    // run, so each run is another answer.
    seed: Number(env.TEMP || 0) > 0 ? 42 + n : 42,
    chat_template_kwargs: { enable_thinking: false }
  }
  const run = mesh.chat({ ...(model ? { model } : {}), ...(env.MODE ? { mode: env.MODE } : {}), body, timeout: 30 * 60_000 })
  const start = performance.now()
  let first = null
  let last = start
  let count = 0
  let gap = 0
  let killedAt = null
  let afterKill = null
  // The answer moved to another device after the stop, and its first token
  // from there.
  let movedAt = null
  let resumedAt = null
  let route = null
  const moves = []
  log(`${label} ${kind} #${n}: asking`)
  let res
  while (!(res = await run.next()).done) {
    const ev = res.value
    if (ev.route && !route) route = ev.route
    if (ev.recovered) {
      if (killedAt !== null && movedAt === null) movedAt = performance.now()
      moves.push({ ...ev.recovered, at: performance.now() - start })
      log(`answer moved: ${ev.recovered.fromName || ev.recovered.from} stopped after ${ev.recovered.afterTokens} tokens, ${ev.recovered.toName || ev.recovered.to} goes on`)
    }
    const text = ev.delta?.content || ''
    if (!text) continue
    const now = performance.now()
    if (first === null) {
      first = now
      log(`first token after ${((now - start) / 1000).toFixed(2)} s`)
    }
    if (killedAt !== null && afterKill === null) afterKill = now
    if (movedAt !== null && resumedAt === null) resumedAt = now
    gap = Math.max(gap, now - last)
    last = now
    count++
    if (env.QUIET !== '1') process.stdout.write(text)
    if (killCmd && killedAt === null && count >= killAfter) {
      killedAt = now
      process.stdout.write('\n')
      log(`stopping a device: ${killCmd}`)
      spawn('sh', ['-c', killCmd], { stdio: 'ignore', detached: true }).unref()
    }
  }
  const end = res.value || {}
  if (env.QUIET !== '1') process.stdout.write('\n')
  const done = performance.now()
  const completion = end.usage?.completion_tokens ?? count
  const result = {
    label,
    kind,
    run: n,
    at: new Date().toISOString(),
    promptTokens: end.usage?.prompt_tokens ?? null,
    completionTokens: completion,
    deltas: count,
    firstTokenS: first === null ? null : (first - start) / 1000,
    totalS: (done - start) / 1000,
    // Tokens a second while it writes: from the first token to the last.
    decodeTps: first !== null && last > first ? (count - 1) / ((last - first) / 1000) : null,
    llamaTps: end.timings?.predicted_per_second ?? null,
    promptTps: end.timings?.prompt_per_second ?? null,
    longestGapS: gap / 1000,
    finish: end.finish_reason ?? null,
    guesses: end.guesses ?? null,
    route: (end.route || route) && {
      devices: (end.route || route).devices?.map((d) => ({ name: d.name, self: d.self, layers: d.layers, gb: d.bytes && +(d.bytes / 2 ** 30).toFixed(1) })),
      served: (end.route || route).served ?? null,
      recovered: (end.route || route).recovered ?? null
    },
    moves,
    kill: killedAt === null ? null : { atS: (killedAt - start) / 1000, tokensBefore: killAfter, nextTokenAfterS: afterKill === null ? null : (afterKill - killedAt) / 1000, movedAfterS: movedAt === null ? null : (movedAt - killedAt) / 1000, resumedAfterS: resumedAt === null ? null : (resumedAt - killedAt) / 1000 }
  }
  log(`${label} ${kind} #${n}: ${result.completionTokens} tokens, first token ${result.firstTokenS?.toFixed(2)} s, ${result.decodeTps?.toFixed(1)} tokens/s (llama.cpp says ${result.llamaTps?.toFixed(1)})${result.guesses ? `, ${result.guesses.accepted} of ${result.guesses.drafted} guesses kept` : ''}${result.kill ? `, answer went on ${result.kill.resumedAfterS?.toFixed(1)} s after the stop` : ''}`)
  if (out) fs.appendFileSync(out, JSON.stringify(result) + '\n')
  return result
}

try {
  for (const kind of prompts) {
    for (let n = 1; n <= runs; n++) {
      try {
        await ask(kind, n)
      } catch (err) {
        log(`${label} ${kind} #${n} failed: ${err.code || ''} ${err.message}`)
        if (out) fs.appendFileSync(out, JSON.stringify({ label, kind, run: n, error: `${err.code || ''} ${err.message}` }) + '\n')
      }
    }
  }
} finally {
  log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s`)
  await mesh.close?.()
  process.exit(0)
}
