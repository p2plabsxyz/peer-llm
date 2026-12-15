// The quality questions in promptfoo, for those who read results in its
// table or web view. The answers and grades come from the same code as
// bench/quality/index.js: this file only hands them over. promptfoo is not
// a dependency. With PEER_LLM_LLAMA_DIR and PEER_LLM_QUALITY_MODELS set
// (and PEER_LLM_QUALITY_JUDGE if wanted), from the repo's folder:
//
//   PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 \
//   npx promptfoo@0.128.0 eval -c bench/quality/promptfooconfig.js \
//     --repeat 3 --max-concurrency 1 --no-cache --no-share
//
// --filter-pattern '^edits-' or --filter-metadata area=web picks the
// questions. A picture question on a model with no projector shows as an
// error: it is not run, not failed.

import { QUESTIONS, turnsOf } from './questions.js'
import { Session, modelFiles } from './index.js'
import { nameOfModelFile } from '../../lib/model-name.js'

const llama = process.env.PEER_LLM_LLAMA_DIR
const files = [...new Set(modelFiles(process.env.PEER_LLM_QUALITY_MODELS))]
if (!llama || !files.length) throw new Error('Set PEER_LLM_LLAMA_DIR and PEER_LLM_QUALITY_MODELS to run the quality questions')

// One session for every model and the judge, opened by the first question.
// Its llama.cpp servers stop when promptfoo exits.
let opened = null
function session () {
  opened ??= (async () => {
    const s = new Session({ llama, files, judge: process.env.PEER_LLM_QUALITY_JUDGE || null })
    await s.open()
    return s
  })()
  return opened
}

const byId = new Map(QUESTIONS.map((q) => [q.id, q]))

function provider (file, i) {
  const { name, quant } = nameOfModelFile(file)
  return {
    label: name,
    id: () => `peer-llm:${name}${quant ? ` ${quant}` : ''}`,
    async callApi (prompt, context) {
      const question = byId.get(context?.vars?.id)
      if (!question) return { error: 'No such question' }
      const s = await session()
      const answer = await s.answer(s.models[i], question, (context.repeatIndex ?? 0) + 1)
      if (answer.notRun) return { error: `Not run: ${answer.notRun}` }
      if (answer.error) return { error: answer.error }
      // An edit's note as the answer left it, for its grade.
      return { output: answer.text, metadata: { finish: answer.finish, ...(answer.note !== undefined ? { note: answer.note } : {}) } }
    }
  }
}

async function grade (output, context) {
  const question = byId.get(context.vars.id)
  const s = await session()
  // A web answer's sources come from the one search its runs share.
  const found = question.area === 'web' ? await s.search(question) : {}
  const result = await s.grade(question, { text: output, finish: context.metadata?.finish ?? null, note: context.metadata?.note, given: found.given, sources: found.sources })
  return { pass: result.ok, score: result.ok ? 1 : 0, reason: result.ok ? 'Passed' : `${result.check}: ${result.why}` }
}

export default {
  description: 'peer-llm quality questions',
  prompts: ['{{ask}}'],
  providers: files.map(provider),
  defaultTest: { assert: [{ type: 'javascript', value: grade }] },
  tests: QUESTIONS.map((q) => ({ description: q.id, vars: { id: q.id, ask: turnsOf(q).join('\n') }, metadata: { area: q.area } })),
  evaluateOptions: { maxConcurrency: 1, repeat: 3, cache: false }
}
