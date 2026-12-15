// Every benchmark, then its figures.
//
//   npm run bench                  everything: results in bench/results,
//                                  figures in bench/results/figures
//   npm run bench -- --quick       small sizes, to see that it all runs;
//                                  writes to a temporary folder
//   node bench/run.js [--quick] [--only scheduler,capacity,routing,messages,llama,real,sim,quality]
//                     [--out <dir>]
//
// scheduler  the scheduler on made-up networks of 10 to 100k peers, in memory
//            (scheduler.json)
// capacity   devices each model needs, from GGUF headers read off Hugging
//            Face with range requests: a few MB per model, never the weights;
//            for a mixture of experts also with each device's SSD
//            (capacity.json). Needs the internet.
// routing    model 'auto': lib/complexity.js on labelled prompts, and what
//            routing by it saves on a made-up mesh, in memory (routing.json)
// messages   frames per request on a local DHT testnet, UDP port 29100
//            (messages.json)
// llama      real llama.cpp on a testnet at port 29200: throughput, latency,
//            failure and recovery (throughput.json, latency.json,
//            failure.json). Runs only when PEER_LLM_LLAMA_DIR and
//            PEER_LLM_TEST_MODEL are set; see bench/llama.js. With
//            PEER_LLM_TEST_MTP_MODEL (and PEER_LLM_TEST_DRAFT_MODEL) also
//            guessing tokens ahead (speculative.json).
// sim        only with --only sim: meshes of 10 to 100 emulated devices on
//            peer-llm's own code, UDP port 29650 (sim-*.json); see
//            bench/sim/index.js. About an hour and a half.
//
// real       only with --only real: real llama.cpp at different distances,
//            a model no single device holds split over several, and answers
//            whose device is killed part way, on a testnet at port 29600
//            (real-distances.json, real-split.json, real-large.json,
//            real-recovery.json, each with a .md). Needs PEER_LLM_LLAMA_DIR,
//            and PEER_LLM_TEST_MODEL, PEER_LLM_SPLIT_MODEL or
//            PEER_LLM_LARGE_MODEL for its sections; see bench/real.js.
// quality    only with --only quality: how well models answer as PeerSky
//            asks them, in five areas, graded by code and a judge model
//            (quality.json, quality.md). Needs PEER_LLM_LLAMA_DIR and
//            PEER_LLM_QUALITY_MODELS, and the internet for its web
//            questions; see bench/quality/index.js.
//
// On an Apple M5 the full run took eight and a half minutes (llama seven
// and a half, capacity under a minute on a home connection). The quick run
// reads three models, one of them a mixture of experts.
//
// A benchmark that fails is reported and the others still run; the exit code
// says whether they all did. The figures are drawn from every result in the
// results folder, so one benchmark can be run again on its own. The run ends
// with one line per result.

import { run as scheduler, summarize as schedulerLine } from './scheduler.js'
import { run as capacity, summarize as capacityLine, MODELS } from './capacity.js'
import { run as routing, summarize as routingLine } from './routing.js'
import { run as messages, summarize as messagesLine } from './messages.js'
import { run as llama, summarize as llamaLines } from './llama.js'
import { run as real, summarize as realLines, save as saveReal } from './real.js'
import { run as sim, summarize as simLine } from './sim/index.js'
import { run as quality, summarize as qualityLine, save as saveQuality, modelFiles } from './quality/index.js'
import { draw } from './figures.js'
import { writeResult, outputs, args, isMain } from './common.js'

export const BENCHMARKS = ['scheduler', 'capacity', 'routing', 'messages', 'llama']
// Run only when --only names them: they take an hour, large models, or
// models chosen for them.
export const OPTIONAL = ['real', 'sim', 'quality']

const QUICK = {
  scheduler: { sizes: [10, 100, 1000, 10000] },
  capacity: { models: [...MODELS.slice(0, 2), MODELS.find((m) => m.label === 'Qwen3.5 35B-A3B')] },
  routing: { repeat: 20 },
  messages: { sizes: [2, 4, 8], repeat: 1 },
  llama: { runs: 1, tokens: 64, latencyTokens: 48, guessTokens: 48, rtts: [0, 5, 20], guessRtts: [0, 20], failures: 1 },
  real: { runs: 1, tokens: 32, rtts: [0, 20], splitRtts: [0], trials: 1, offTrials: 1 },
  quality: { quick: true }
}

// Resolves to { failed, summary, results, figures }: the benchmarks that
// failed, and one line per result, { scheduler: '...', throughput: '...' }.
export async function bench ({ quick = false, only = BENCHMARKS, out = null, log = () => {} } = {}) {
  const dirs = outputs({ quick, out })
  const sizes = (name) => (quick ? QUICK[name] : {})
  const failed = []
  const summary = {}
  const save = async (name, data) => log(`  wrote ${await writeResult(name, data, dirs.results)}`)
  // make() gives a line, or { name: line } for a benchmark with several
  // results. One that cannot be made does not undo the result.
  const describe = (name, make) => {
    try {
      const made = make()
      if (typeof made === 'string') summary[name] = made
      else Object.assign(summary, made)
    } catch (err) {
      summary[name] = `done, no summary (${err.message})`
    }
  }

  const step = async (name, fn) => {
    if (!only.includes(name)) return
    log(name)
    const t0 = Date.now()
    try {
      await fn()
      log(`  ${name}: ${((Date.now() - t0) / 1000).toFixed(0)} s`)
    } catch (err) {
      failed.push(name)
      summary[name] ??= `failed: ${String(err?.message ?? err).split('\n')[0]}`
      log(`  ${name} failed: ${err?.stack || err}`)
    }
  }

  await step('scheduler', async () => {
    const rows = scheduler(sizes('scheduler'))
    await save('scheduler.json', rows)
    describe('scheduler', () => schedulerLine(rows))
  })
  await step('capacity', async () => {
    const rows = await capacity({ ...sizes('capacity'), log: (line) => log('  ' + line) })
    await save('capacity.json', rows)
    describe('capacity', () => capacityLine(rows))
  })
  await step('routing', async () => {
    const result = routing({ ...sizes('routing'), log })
    await save('routing.json', result)
    describe('routing', () => routingLine(result))
  })
  await step('messages', async () => {
    const rows = await messages({ ...sizes('messages'), log })
    await save('messages.json', rows)
    describe('messages', () => messagesLine(rows))
  })
  await step('llama', async () => {
    const dir = process.env.PEER_LLM_LLAMA_DIR
    const model = process.env.PEER_LLM_TEST_MODEL
    if (!dir || !model) {
      summary.llama = 'skipped: set PEER_LLM_LLAMA_DIR and PEER_LLM_TEST_MODEL to run it'
      return log('  ' + summary.llama)
    }
    const results = await llama({ llama: dir, model, target: process.env.PEER_LLM_TEST_MTP_MODEL || null, draft: process.env.PEER_LLM_TEST_DRAFT_MODEL || null, ...sizes('llama'), log })
    for (const [name, data] of Object.entries(results)) await save(name + '.json', data)
    describe('llama', () => llamaLines(results))
    const errors = Object.entries(results.errors || {})
    for (const [name, error] of errors) summary[name] = `failed: ${error}`
    if (errors.length) {
      summary.llama = 'some sections failed'
      throw new Error(`${errors.map(([name]) => name).join(', ')} did not finish`)
    }
  })

  await step('real', async () => {
    const dir = process.env.PEER_LLM_LLAMA_DIR
    const models = { model: process.env.PEER_LLM_TEST_MODEL || null, splitModel: process.env.PEER_LLM_SPLIT_MODEL || null, largeModel: process.env.PEER_LLM_LARGE_MODEL || null }
    if (!dir || !Object.values(models).some(Boolean)) {
      summary.real = 'skipped: set PEER_LLM_LLAMA_DIR, and PEER_LLM_TEST_MODEL, PEER_LLM_SPLIT_MODEL or PEER_LLM_LARGE_MODEL, to run it'
      return log('  ' + summary.real)
    }
    const results = await real({ llama: dir, ...models, ...sizes('real'), log, onResult: async (name, data) => log(`  wrote ${await saveReal(name, data, dirs.results)}`) })
    describe('real', () => realLines(results))
    const errors = Object.entries(results.errors || {})
    for (const [name, error] of errors) summary[`real-${name}`] = `failed: ${error}`
    if (errors.length) {
      summary.real = 'some sections failed'
      throw new Error(`${errors.map(([name]) => name).join(', ')} did not finish`)
    }
  })

  await step('quality', async () => {
    const dir = process.env.PEER_LLM_LLAMA_DIR
    const models = modelFiles(process.env.PEER_LLM_QUALITY_MODELS)
    if (!dir || !models.length) {
      summary.quality = 'skipped: set PEER_LLM_LLAMA_DIR and PEER_LLM_QUALITY_MODELS to run it'
      return log('  ' + summary.quality)
    }
    const data = await quality({ llama: dir, models, judge: process.env.PEER_LLM_QUALITY_JUDGE || null, ...sizes('quality'), log })
    log(`  wrote ${await saveQuality(data, dirs.results)}`)
    describe('quality', () => qualityLine(data))
  })

  await step('sim', async () => {
    const { written, failed: simFailed } = await sim({ quick, out, log })
    summary.sim = simLine(written)
    if (simFailed.length) throw new Error(`${simFailed.join(', ')} did not finish`)
  })

  log('figures')
  await draw({ results: dirs.results, out: dirs.figures, log: (line) => log('  ' + line) })
  return { failed, summary, ...dirs }
}

if (isMain(import.meta.url)) {
  // The llama.cpp engines kill their processes when this one exits.
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  const opts = args()
  const only = typeof opts.only === 'string' ? opts.only.split(',').map((s) => s.trim()).filter(Boolean) : BENCHMARKS
  const unknown = only.filter((name) => !BENCHMARKS.includes(name) && !OPTIONAL.includes(name))
  if (unknown.length) {
    console.error(`No benchmark called ${unknown.join(', ')}: there are ${[...BENCHMARKS, ...OPTIONAL].join(', ')}`)
    process.exit(1)
  }
  const t0 = Date.now()
  const { failed, summary, results, figures } = await bench({ quick: !!opts.quick, only, out: opts.out, log: (line) => console.error(line) })
  console.error(`results in ${results}, figures in ${figures}`)
  console.error(`summary, ${((Date.now() - t0) / 60_000).toFixed(1)} min in all:`)
  for (const [name, line] of Object.entries(summary)) console.error(`  ${name}: ${line}`)
  if (failed.length) {
    console.error(`failed: ${failed.join(', ')}`)
    process.exitCode = 1
  }
}
