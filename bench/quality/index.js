// The quality bench: how well PeerSky's AI answers, on real llama.cpp, with
// the settings, prompts and helpers its apps use. About fifty questions
// (questions.js) in five areas: plain questions in thirteen languages, web
// search, pictures, edits to a note, and memory within a chat. Each is
// asked `runs` times of each model. Code checks grade what code can see
// (checks.js); for the rest a judge model answers yes or no to one point at
// a time, at temperature 0.
//
//   PEER_LLM_LLAMA_DIR=<llama.cpp b12063 folder> \
//   PEER_LLM_QUALITY_MODELS=<gguf>[:<gguf>...] [PEER_LLM_QUALITY_JUDGE=<gguf>] \
//     node bench/quality/index.js [--quick] [--runs 3]
//       [--areas plain,web,pictures,edits,memory] [--out <dir>]
//
// or `node bench/run.js --only quality`. PEER_LLM_QUALITY_MODELS lists the
// models as PATH lists folders (";" between them on Windows). The judge is
// PEER_LLM_QUALITY_JUDGE, else the largest of them. A model reads pictures
// when its folder holds one vision projector (mmproj*.gguf) and no other
// model; one that does not has its picture questions not run. --quick asks
// one question of each area, once.
//
// Run i of a question asks with seed i, so a run again on the same machine
// and llama.cpp build gives the same answers. The web questions search once
// each (the first model writes the queries, as webSearch asks it to), a few
// seconds apart, and every model and run answers from those same pages.
// Writes quality.json and quality.md.

import fs from 'node:fs/promises'
import { rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LlamaEngine } from '../../lib/node/llama/engine.js'
import { ModelStore } from '../../lib/node/models/store.js'
import { kindOf, baseName } from '../../lib/node/models/names.js'
import { cleanChatBody } from '../../lib/body.js'
import { modelName, modelNames } from '../../lib/model-name.js'
import { hidePaths } from '../../lib/protocol.js'
import { webSearch, withToday, smallModel, messageText } from '../../lib/web/index.js'
import { makeFetchText } from '../../lib/cli/fetch.js'
import { QUESTIONS, AREAS, AREA_NAMES, turnsOf } from './questions.js'
import { noLoop, givenSources, judgeReply } from './checks.js'
import { PATHS, PATH_NAMES, editMessages, editTokens, placeEdit } from './edits.js'
import { picturePart } from './pictures.js'
import { writeResult, outputs, args, isMain, sleep } from '../common.js'

// As both apps run their models (desktop src/llm/mesh-settings.js, phone
// app/ai/llama-params.mjs).
export const CONTEXT = 8192
// A chat as AI Chat asks for one: temperature 0.7, up to 2048 tokens,
// thinking off (desktop src/llm/index.js; the phone leaves the temperature
// to the model's sampling below, 0.7 too, and its length to
// app/ai/llama-params.mjs, 2048). Plain questions, web search, pictures
// and memory.
export const CHAT = Object.freeze({ temperature: 0.7, max_tokens: 2048, chat_template_kwargs: Object.freeze({ enable_thinking: false }) })
// An edit as P2PMD asks for one (desktop src/pages/p2p/p2pmd/ai-generator.js,
// phone backend/p2pmd/server.mjs): up to 4096 tokens for the whole note,
// less for a part (edits.js), and no presence penalty, as it writes the
// note's own words again (EDIT_PRESENCE_PENALTY in P2PMD's ai-edit.js and
// the phone's backend/p2pmd/ai-edit.mjs, sent on by desktop src/llm/index.js
// and phone backend/ai/mesh.mjs).
export const EDIT = Object.freeze({ temperature: 0.6, presence_penalty: 0, max_tokens: 4096, chat_template_kwargs: Object.freeze({ enable_thinking: false }) })
// The judge: the likeliest words, and room for one of them.
export const JUDGE = Object.freeze({ temperature: 0, max_tokens: 8, chat_template_kwargs: Object.freeze({ enable_thinking: false }) })
// What both apps fill in where a request names nothing, by the model
// makers' cards (desktop src/llm/sampling.js, phone
// backend/ai/sampling.mjs): Qwen3.5 and the Qwen3.x after it, by the
// architecture in the header or by name. A request at temperature 0, as the
// web search's queries and the judge are, runs as it asks.
export const QWEN = Object.freeze({
  thinking: Object.freeze({ temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 1.5 }),
  answer: Object.freeze({ temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 })
})

/** The body with the model's own sampling where it names none, as the apps send it. */
export function withAppSampling (body, model) {
  const qwen = /^qwen35/i.test(model?.arch || '') || /qwen3\.[5-9]/i.test(model?.name || '')
  if (!qwen || body.temperature === 0) return body
  const set = body.chat_template_kwargs?.enable_thinking === true ? QWEN.thinking : QWEN.answer
  const out = { ...body }
  for (const [key, value] of Object.entries(set)) if (!(typeof out[key] === 'number' && Number.isFinite(out[key]))) out[key] = value
  return out
}

// The longest one answer may take, a 4096-token edit included.
const RUN_TIMEOUT = 10 * 60_000
// Between the starts of two web searches.
const SEARCH_GAP = 3000
// What the judge reads of an answer and of the pages it was written from.
const MAX_JUDGED = 6000
const MAX_SOURCES = 12_000
const LOOP = noLoop()

/** Model files from a PATH-like list. */
export function modelFiles (value, delimiter = path.delimiter) {
  return String(value || '').split(delimiter).map((s) => s.trim()).filter(Boolean)
}

/**
 * A model's vision projector: the one mmproj file in its folder, when no
 * other model is there that it could belong to. null for none.
 */
export async function projectorFor (file) {
  const dir = path.dirname(file)
  let names
  try {
    names = (await fs.readdir(dir)).filter((n) => /\.gguf$/i.test(n))
  } catch {
    return null
  }
  const projectors = names.filter((n) => kindOf(n) === 'mmproj')
  const own = baseName(path.basename(file))
  const others = names.filter((n) => kindOf(n) === 'model' && baseName(n) !== own)
  return projectors.length === 1 && others.length === 0 ? path.join(dir, projectors[0]) : null
}

// The store adds a projector with a download only; an imported model gets
// its own here, in the bench's own store's index, which the store checks
// again as it opens (cleanEntry in lib/node/models/store.js).
async function addProjectors (dir, projectors) {
  const file = path.join(dir, 'index.json')
  const index = JSON.parse(await fs.readFile(file, 'utf8'))
  for (const entry of index.models) {
    const mmproj = projectors.get(entry.id)
    if (mmproj) entry.extras = [{ kind: 'mmproj', path: mmproj, bytes: (await fs.stat(mmproj)).size, sha256: null }]
  }
  await fs.writeFile(file, JSON.stringify(index, null, 2) + '\n')
}

/** A short piece of an answer for the tables: one line, no paths. */
export function excerpt (text, max = 160) {
  const chars = Array.from(hidePaths(String(text ?? '')).replace(/\s+/g, ' ').trim())
  return chars.length > max ? chars.slice(0, max).join('') + '...' : chars.join('')
}

const cut = (text, max) => (text.length > max ? text.slice(0, max) + '\n[...]' : text)

/** What the judge is asked: one point about one answer. */
export function judgeMessages ({ question, answer, point, sources = '' }) {
  const parts = []
  if (sources) parts.push(`The search results the answer was written from:\n${cut(sources, MAX_SOURCES)}`)
  parts.push(`The question:\n${question}`, `The answer:\n${cut(String(answer), MAX_JUDGED)}`, `Is this true of the answer? ${point}`, 'Reply with one word: yes or no.')
  return [
    { role: 'system', content: 'You check answers. Reply with one word: yes or no.' },
    { role: 'user', content: parts.join('\n\n') }
  ]
}

/**
 * The models on one llama.cpp engine, in a store of their own in a
 * temporary folder: answers, web searches and grades. index.js runs it, and
 * promptfooconfig.js.
 */
export class Session {
  constructor ({ llama, files, judge = null, log = () => {}, date = new Date(), fetchText = null }) {
    if (!llama || !files?.length) throw new TypeError('The quality bench needs a llama.cpp folder and a model')
    this.llama = llama
    this.files = files
    this.judgeFile = judge
    this.log = log
    this.date = date
    this.fetchText = fetchText || makeFetchText()
    this.searches = new Map()
    this.lastSearch = 0
    this.searchMs = 0
  }

  async open () {
    this.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-llm-quality-'))
    const dir = this.dir
    // A run stopped with Ctrl-C leaves no folder behind.
    this.onexit = () => rmSync(dir, { recursive: true, force: true })
    process.once('exit', this.onexit)
    const storeDir = path.join(dir, 'models')
    const files = [...new Set([...this.files, ...(this.judgeFile ? [this.judgeFile] : [])])]
    const ids = new Map()
    const first = new ModelStore({ dir: storeDir })
    try {
      for (const file of files) {
        this.log(`  hashing ${path.basename(file)}`)
        ids.set(file, (await first.importFile(file)).id)
      }
    } finally {
      await first.close()
    }
    const projectors = new Map()
    for (const [file, id] of ids) {
      const mmproj = await projectorFor(file)
      if (mmproj) projectors.set(id, mmproj)
    }
    if (projectors.size) await addProjectors(storeDir, projectors)
    this.store = new ModelStore({ dir: storeDir })
    await this.store.ready()
    this.engine = new LlamaEngine({ binDir: this.llama, cacheDir: path.join(dir, 'cache'), store: this.store, contextLength: CONTEXT, parallel: 1, idleSleepSeconds: 0 })
    await this.engine.ready()
    const entries = files.map((file) => this.store.get(ids.get(file)))
    const labels = modelNames(entries)
    const described = entries.map((entry, i) => ({
      id: entry.id,
      label: labels[i],
      name: modelName(entry),
      quant: entry.quant,
      arch: entry.arch,
      bytes: entry.bytes,
      parameters: entry.parameters,
      pictures: !!this.store.extraPath(entry.id, 'mmproj')
    }))
    this.models = described.slice(0, new Set(this.files).size)
    this.judgeModel = this.judgeFile ? described[files.indexOf(this.judgeFile)] : [...this.models].sort((a, b) => (b.parameters || b.bytes) - (a.parameters || a.bytes))[0]
    const system = await this.engine.capabilities()
    this.machine = { platform: system.platform, gpu: system.devices.filter((d) => d.kind === 'gpu').map((d) => d.name), llama: { build: this.engine.info().build } }
  }

  async close () {
    await this.engine?.close()
    await this.store?.close()
    if (this.dir) {
      await fs.rm(this.dir, { recursive: true, force: true })
      process.removeListener('exit', this.onexit)
    }
  }

  // One reply: { text, finish }. The body goes through the filter a mesh
  // puts every request through (lib/body.js), as the apps' requests do.
  async complete (model, body) {
    const gen = this.engine.run(model.id, { kind: 'chat', body: cleanChatBody(body) }, { signal: AbortSignal.timeout(RUN_TIMEOUT) })
    let text = ''
    let final = null
    try {
      for (;;) {
        const step = await gen.next()
        if (step.done) {
          final = step.value
          break
        }
        const piece = step.value?.delta?.content
        if (typeof piece === 'string') text += piece
      }
    } finally {
      if (!final) await gen.return?.().catch(() => {})
    }
    return { text, finish: final?.finish_reason ?? null }
  }

  /**
   * A web question's search, once a run: { notRun } or { messages, given,
   * sources, queries, count }. given: the numbers of the sources the model
   * gets with their text; sources: the text the judge reads them in.
   */
  search (question) {
    if (!this.searches.has(question.id)) this.searches.set(question.id, this._search(question))
    return this.searches.get(question.id)
  }

  async _search (question) {
    const writer = this.models[0]
    const gap = this.lastSearch + SEARCH_GAP - Date.now()
    if (this.lastSearch && gap > 0) await sleep(gap)
    this.lastSearch = Date.now()
    // As the command line's chat asks for the search's queries.
    const chat = async (messages, { maxTokens = 64, temperature = 0 } = {}) => (await this.complete(writer, { messages, max_tokens: maxTokens, temperature, chat_template_kwargs: { enable_thinking: false } })).text
    let result
    try {
      result = await webSearch({ messages: [{ role: 'user', content: question.ask }], chat, fetchText: this.fetchText, date: this.date, small: smallModel({ params: writer.parameters, bytes: writer.bytes }) })
    } catch (err) {
      return { notRun: `the search failed: ${excerpt(err?.message ?? err, 120)}` }
    } finally {
      this.searchMs += Date.now() - this.lastSearch
    }
    const found = { queries: result.queries, count: result.sources.length, reason: result.reason }
    if (!result.searched) return { ...found, notRun: 'it was not searched' }
    if (result.reason && result.reason !== 'no-results') return { ...found, notRun: `the search did not answer (${result.reason})` }
    // A question with an answer on the web needs pages to be graded on.
    if (!result.sources.length && question.checks.some((c) => c.name === 'sources')) return { ...found, notRun: 'the search found nothing' }
    const given = givenSources(result.messages, result.sources)
    const sources = result.sources.length ? messageText([...result.messages].reverse().find((m) => m.role === 'user')) : ''
    return { ...found, messages: result.messages, given, sources }
  }

  /**
   * Run `run` of a question on a model, as PeerSky's apps would ask:
   * { text, finish, given, sources }, { notRun } or { error }.
   */
  async answer (model, question, run) {
    try {
      if (question.picture && !model.pictures) return { notRun: 'it reads no pictures here' }
      const ask = (base, messages) => this.complete(model, withAppSampling({ ...base, messages: withToday(messages, { date: this.date }), seed: run }, model))
      if (question.area === 'edits') {
        const reply = await ask({ ...EDIT, max_tokens: editTokens(question) }, editMessages(question))
        return { ...reply, note: placeEdit(question, reply.text) }
      }
      if (question.area === 'web') {
        const found = await this.search(question)
        if (found.notRun) return { notRun: found.notRun }
        return { ...(await ask(CHAT, found.messages)), given: found.given, sources: found.sources }
      }
      const messages = []
      const turns = turnsOf(question)
      for (const [i, turn] of turns.entries()) {
        // Text first, then the picture, as both apps send them.
        messages.push({ role: 'user', content: i === 0 && question.picture ? [{ type: 'text', text: turn }, picturePart(question.picture)] : turn })
        const reply = await ask(CHAT, messages)
        if (i === turns.length - 1) return reply
        messages.push({ role: 'assistant', content: reply.text })
      }
    } catch (err) {
      return { error: excerpt(err?.message ?? err, 200) }
    }
  }

  /** One judge point: { verdict: true, false or null (unclear), reply }. */
  async judge (question, text, point, sources = '') {
    const messages = judgeMessages({ question: turnsOf(question).join('\n'), answer: text, point, sources })
    const { text: reply } = await this.complete(this.judgeModel, { ...JUDGE, messages })
    return { verdict: judgeReply(reply), reply: excerpt(reply, 80) }
  }

  /**
   * An answer's grade: the code checks, the loop check first, then the
   * judge's points, to the first that fails. { ok, check, why, reply }.
   */
  async grade (question, answer) {
    if (answer.error) return { ok: false, check: 'error', why: answer.error }
    for (const check of [LOOP, ...question.checks]) {
      const result = check.test(answer)
      if (!result.ok) return { ok: false, check: check.name, why: result.why }
    }
    for (const point of question.points) {
      const { verdict, reply } = await this.judge(question, answer.text, point, answer.sources)
      if (verdict === null) return { ok: false, check: 'judge', why: `unclear reply to: ${point}`, reply }
      if (!verdict) return { ok: false, check: 'judge', why: `no to: ${point}` }
    }
    return { ok: true }
  }
}

const seconds = (ms) => Math.round(ms / 1000)
const sum = (values) => values.reduce((a, b) => a + b, 0)
const percent = (passed, runs) => (runs ? `${Math.round(passed / runs * 100)}%` : 'n/a')

/**
 * Every question of `areas`, `runs` times on each model, graded: what
 * quality.json holds.
 */
export async function run ({ llama, models, judge = null, quick = false, runs = quick ? 1 : 3, areas = AREAS, log = () => {}, date = new Date() } = {}) {
  const questions = QUESTIONS.filter((q) => areas.includes(q.area) && (!quick || q.quick))
  const session = new Session({ llama, files: models, judge, log, date })
  const t0 = Date.now()
  const times = { answers: {} }
  let graded
  try {
    await session.open()
    times.open = seconds(Date.now() - t0)
    log(`  judge: ${session.judgeModel.label}`)
    graded = session.models.map((model) => ({ model, questions: questions.map((question) => ({ question, answers: [] })) }))
    for (const { model, questions: asked } of graded) {
      const m0 = Date.now()
      log(`  ${model.label}: ${asked.length} questions, ${runs} run${runs === 1 ? '' : 's'} each${model.pictures ? ', with pictures' : ''}`)
      for (const q of asked) {
        const q0 = Date.now()
        for (let r = 1; r <= runs; r++) {
          const answer = await session.answer(model, q.question, r)
          q.answers.push(answer)
          if (answer.notRun) break
        }
        const notRun = q.answers[0]?.notRun
        log(`    ${q.question.id}: ${notRun ? `not run, ${notRun}` : `${seconds(Date.now() - q0)} s`}`)
      }
      times.answers[model.label] = seconds(Date.now() - m0)
    }
    times.search = seconds(session.searchMs)
    log(`  grading, judge ${session.judgeModel.label}`)
    const g0 = Date.now()
    for (const { questions: asked } of graded) {
      for (const q of asked) {
        for (const answer of q.answers) {
          if (answer.notRun) continue
          answer.grade = await session.grade(q.question, answer).catch((err) => ({ ok: false, check: 'error', why: excerpt(err?.message ?? err, 200) }))
        }
      }
    }
    times.grading = seconds(Date.now() - g0)
  } finally {
    await session.close()
  }
  times.total = seconds(Date.now() - t0)
  const searches = []
  for (const question of questions.filter((q) => q.area === 'web')) {
    const found = await session.searches.get(question.id)
    if (found) searches.push({ id: question.id, queries: found.queries ?? [], sources: found.count ?? 0, withText: found.given?.length ?? 0, reason: found.reason ?? null, ...(found.notRun ? { notRun: found.notRun } : {}) })
  }
  return report({ session, graded, runs, quick, date, times, searches })
}

// What one question did on one model.
function outcome (answers) {
  const notRun = answers.find((a) => a.notRun)?.notRun
  if (notRun) return { notRun }
  const failed = answers
    .map((answer, i) => ({ answer, run: i + 1 }))
    .filter(({ answer }) => !answer.grade?.ok)
    .map(({ answer, run }) => ({ run, check: answer.grade?.check ?? 'error', why: answer.grade?.why ?? '', ...(answer.grade?.reply !== undefined ? { reply: answer.grade.reply } : {}), excerpt: excerpt(answer.text) }))
  return { runs: answers.length, passed: answers.length - failed.length, ...(failed.length ? { failed } : {}) }
}

// The runs that passed of a group of questions.
function tally (all) {
  const ran = all.filter((q) => !q.answers[0]?.notRun)
  return { questions: all.length, notRun: all.length - ran.length, runs: sum(ran.map((q) => q.answers.length)), passed: sum(ran.map((q) => q.answers.filter((a) => a.grade?.ok).length)) }
}

// A model's tallies by `key` of the question, for the keys asked.
function tallies (questions, keys, keyOf) {
  const by = {}
  for (const key of keys) {
    const all = questions.filter((q) => keyOf(q.question) === key)
    if (all.length) by[key] = tally(all)
  }
  return by
}

function report ({ session, graded, runs, quick, date, times, searches }) {
  const areas = {}
  const paths = {}
  for (const { model, questions } of graded) {
    areas[model.label] = tallies(questions, AREAS, (q) => q.area)
    paths[model.label] = tallies(questions.filter((q) => q.question.area === 'edits'), PATHS, (q) => q.path)
  }
  const questions = graded[0].questions.map(({ question }, i) => ({
    id: question.id,
    area: question.area,
    ...(question.path ? { path: question.path } : {}),
    models: Object.fromEntries(graded.map(({ model, questions }) => [model.label, outcome(questions[i].answers)]))
  }))
  const unclear = []
  for (const { model, questions } of graded) {
    for (const { question, answers } of questions) {
      answers.forEach((a, i) => { if (a.grade?.reply !== undefined) unclear.push({ model: model.label, id: question.id, run: i + 1, reply: a.grade.reply }) })
    }
  }
  const { judgeModel: judge } = session
  return {
    date: date.toISOString(),
    machine: session.machine,
    contextLength: CONTEXT,
    runs,
    quick,
    settings: { chat: CHAT, edit: EDIT, judge: JUDGE, qwen: QWEN.answer, seeds: 'run i asks with seed i' },
    judge: { name: judge.name, quant: judge.quant },
    models: session.models.map(({ label, name, quant, bytes, parameters, pictures }) => ({ label, name, quant, bytes, parameters, pictures })),
    areas,
    paths,
    questions,
    searches,
    unclear,
    seconds: times
  }
}

/** One line for bench/run.js's summary. */
export function summarize (data) {
  const models = data.models.map((m) => {
    const all = Object.values(data.areas[m.label])
    return `${m.label} ${percent(sum(all.map((a) => a.passed)), sum(all.map((a) => a.runs)))}`
  })
  return `${models.join(', ')} of runs passed, ${data.runs} run${data.runs === 1 ? '' : 's'} a question, judge ${data.judge.name}`
}

const cell = (a) => (!a ? 'n/a' : a.notRun === a.questions ? 'not run' : `${a.passed}/${a.runs} (${percent(a.passed, a.runs)})${a.notRun ? `, ${a.notRun} not run` : ''}`)

/** quality.md: the pass rates, then each failed question. */
export function markdown (data) {
  const models = data.models.map((m) => `${m.name} (${m.quant})`)
  const s = data.settings
  const lines = [
    '# Quality',
    '',
    `${models.join(' and ')}, judged by ${data.judge.name} (${data.judge.quant}). llama.cpp b${data.machine?.llama?.build ?? '?'}, ${data.contextLength}-token context, on ${data.machine?.platform} (${(data.machine?.gpu || []).join(', ') || 'CPU'}), ${data.date.slice(0, 10)} (UTC). Each question asked ${data.runs === 1 ? 'once' : `${data.runs} times`} of each model${data.quick ? ' (a quick run: one question of each area)' : ''}, as PeerSky's apps ask: temperature ${s.chat.temperature} and up to ${s.chat.max_tokens} tokens for a chat, ${s.edit.temperature} and up to ${s.edit.max_tokens} for an edit of a whole note (less for a part), thinking off, and for Qwen3.5 top_p ${s.qwen.top_p}, top_k ${s.qwen.top_k}, min_p ${s.qwen.min_p} and presence penalty ${s.qwen.presence_penalty} for a chat, ${s.edit.presence_penalty} for an edit. ${data.seconds.total < 90 ? `${data.seconds.total} seconds` : `${Math.round(data.seconds.total / 60)} minutes`} in all.`,
    '',
    `| Area | Questions | ${data.models.map((m) => m.label).join(' | ')} |`,
    `| --- | --- | ${data.models.map(() => '---').join(' | ')} |`
  ]
  for (const area of AREAS) {
    const first = data.areas[data.models[0].label][area]
    if (!first) continue
    lines.push(`| ${AREA_NAMES[area]} | ${first.questions} | ${data.models.map((m) => cell(data.areas[m.label][area])).join(' | ')} |`)
  }
  const total = (label) => {
    const all = Object.values(data.areas[label])
    return { questions: sum(all.map((a) => a.questions)), runs: sum(all.map((a) => a.runs)), passed: sum(all.map((a) => a.passed)), notRun: sum(all.map((a) => a.notRun)) }
  }
  lines.push(`| All | ${total(data.models[0].label).questions} | ${data.models.map((m) => cell(total(m.label))).join(' | ')} |`)
  lines.push('', 'A cell counts the runs that passed: the code checks, then every point the judge was asked. A model that reads no pictures does not run the picture questions. See docs/benchmarks.md for how to read it.')
  const edits = data.paths?.[data.models[0].label] || {}
  if (Object.keys(edits).length) {
    lines.push('', '## Edits by path', '', 'How P2PMD 1.1.1 sends an edit: a new title with the note to write it from, a heading or a part of the note alone, or, when the ask does not say which part, the whole note (bench/quality/edits.js).', '')
    lines.push(`| Path | Questions | ${data.models.map((m) => m.label).join(' | ')} |`, `| --- | --- | ${data.models.map(() => '---').join(' | ')} |`)
    for (const path of PATHS) {
      if (edits[path]) lines.push(`| ${PATH_NAMES[path]}${path === 'note' ? ' (fallback)' : ''} | ${edits[path].questions} | ${data.models.map((m) => cell(data.paths[m.label][path])).join(' | ')} |`)
    }
  }
  lines.push('', '## Failed')
  for (const m of data.models) {
    const failed = data.questions.filter((q) => q.models[m.label]?.failed)
    lines.push('', `### ${m.label}`, '')
    if (!failed.length) lines.push('None.')
    for (const q of failed) {
      const r = q.models[m.label]
      const f = r.failed[0]
      lines.push(`- \`${q.id}\` ${r.passed}/${r.runs}${q.path ? ` (${PATH_NAMES[q.path].toLowerCase()})` : ''}. Run ${f.run}, ${f.check}: ${f.why}. "${f.excerpt}"`)
    }
  }
  lines.push('', '## Judge replies that were not yes or no', '')
  if (!data.unclear.length) lines.push('None.')
  for (const u of data.unclear) lines.push(`- ${u.model}, \`${u.id}\` run ${u.run}: "${u.reply}"`)
  return lines.join('\n') + '\n'
}

/** Writes quality.json and quality.md to `dir`; resolves with the JSON's path. */
export async function save (data, dir) {
  const file = await writeResult('quality.json', data, dir)
  await fs.writeFile(path.join(dir, 'quality.md'), markdown(data))
  return file
}

if (isMain(import.meta.url)) {
  // The llama.cpp engine kills its processes when this one exits.
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  const opts = args()
  const llama = process.env.PEER_LLM_LLAMA_DIR
  const models = modelFiles(process.env.PEER_LLM_QUALITY_MODELS)
  const areas = typeof opts.areas === 'string' ? opts.areas.split(',').map((a) => a.trim()).filter(Boolean) : AREAS
  const runs = opts.runs === undefined ? undefined : Number(opts.runs)
  if (!llama || !models.length) {
    console.error(`bench/quality needs PEER_LLM_LLAMA_DIR (a llama.cpp b12063 folder) and PEER_LLM_QUALITY_MODELS (GGUF files, separated by "${path.delimiter}")`)
    process.exit(1)
  }
  if (areas.some((a) => !AREAS.includes(a)) || (runs !== undefined && !(Number.isInteger(runs) && runs >= 1 && runs <= 10))) {
    console.error(`--areas takes ${AREAS.join(', ')}; --runs 1 to 10`)
    process.exit(1)
  }
  const quick = !!opts.quick
  const data = await run({ llama, models, judge: process.env.PEER_LLM_QUALITY_JUDGE || null, quick, ...(runs ? { runs } : {}), areas, log: (line) => console.error(line) })
  console.error(`  wrote ${await save(data, outputs({ quick, out: opts.out }).results)}`)
  console.error(summarize(data))
}
