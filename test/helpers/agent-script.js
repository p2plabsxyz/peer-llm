// A stand-in for a Mesh in the agent tests: its chat() answers each turn
// from a script, and keeps every request it was sent.

// A route as the Mesh gives it for an agent's turn: with its mark.
export const ROUTE = Object.freeze({ mode: 'delegate', executor: 'a'.repeat(64), executorName: 'Studio', local: false, public: false, agent: true, stages: [], devices: [] })

function aborted () {
  return Object.assign(new Error('Stopped'), { code: 'ERR_ABORTED' })
}

/** A turn in which the model calls tools: [name, args, id?] each. */
export function calls (...list) {
  return {
    finish: 'tool_calls',
    deltas: list.map(([name, args, id], index) => ({
      tool_calls: [{ index, ...(id === undefined ? { id: `c${index}` } : id === null ? {} : { id }), type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }]
    }))
  }
}

/** A turn in which the model answers in words. */
export function says (text) {
  return { finish: 'stop', deltas: text.match(/\S+\s*/g).map((content) => ({ content })) }
}

/**
 * turns: a list of turns, or (request, n) => turn. A turn is { deltas,
 * finish, route?, events?, error?, hold? }: `error` is thrown in place of
 * an answer, `events` go out before the deltas as they are, and `hold` is a
 * promise the turn waits on after its route, until it settles or the
 * signal stops it. `route: null` sends no route at all, and `finalRoute`
 * is the route of the final event when it is another one. `before` are
 * events that come ahead of the route, and `between` ones after the first
 * delta.
 */
export function scripted (turns) {
  const requests = []
  return {
    requests,
    async * chat (request, { signal } = {}) {
      const n = requests.length
      requests.push(JSON.parse(JSON.stringify(request)))
      const turn = typeof turns === 'function' ? turns(request, n) : turns[n]
      if (!turn) throw new Error(`No turn ${n} in the script`)
      if (turn.error) throw turn.error
      const route = turn.route === null ? undefined : turn.route || ROUTE
      for (const event of turn.before || []) yield event
      if (route) yield { delta: {}, route }
      for (const event of turn.events || []) yield event
      if (turn.hold) {
        await new Promise((resolve, reject) => {
          if (signal?.aborted) return reject(aborted())
          signal?.addEventListener('abort', () => reject(aborted()), { once: true })
          turn.hold.then(resolve, reject)
        })
      }
      let first = true
      for (const delta of turn.deltas || []) {
        if (signal?.aborted) throw aborted()
        yield { delta }
        if (first) for (const event of turn.between || []) yield event
        first = false
      }
      if (turn.fail) throw turn.fail
      const last = 'finalRoute' in turn ? turn.finalRoute : route
      return { finish_reason: turn.finish || 'stop', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, ...(last ? { route: last } : {}) }
    }
  }
}

/** Reads a run to its end: every event, and what it returned or threw. */
export async function drain (run) {
  const events = []
  try {
    for (;;) {
      const { value, done } = await run.next()
      if (done) return { events, final: value, error: null }
      events.push(value)
    }
  } catch (error) {
    return { events, final: null, error }
  }
}

/** The steps of a run as they ended, without the asking and running ones. */
export function ended (events) {
  return events.filter((e) => e.step && !['asking', 'running'].includes(e.step.status)).map((e) => e.step)
}

/** The messages of the tool turns in a request, by call id. */
export function toolTurns (request) {
  return request.body.messages.filter((m) => m.role === 'tool')
}

/** A tool that reads: it gives back `text`, and counts its runs. */
export function reader (name, text = 'ok', extra = {}) {
  const tool = {
    name,
    description: `Reads ${name}.`,
    parameters: { type: 'object', properties: { what: { type: 'string', maxLength: 200 } } },
    writes: false,
    runs: [],
    async run (args) {
      tool.runs.push(args)
      return typeof text === 'function' ? text(args) : text
    },
    ...extra
  }
  return tool
}

/** A tool that writes into `store` (a Map): name -> text. */
export function writer (store, extra = {}) {
  const tool = {
    name: 'save',
    description: 'Saves a text under a name.',
    parameters: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 40 }, text: { type: 'string', maxLength: 2000 } }, required: ['name', 'text'] },
    writes: true,
    runs: [],
    describe: (args) => ({ kind: 'save', name: args.name, text: args.text, exists: store.has(args.name) }),
    async run (args) {
      tool.runs.push(args)
      store.set(args.name, args.text)
      return `Saved ${args.name}.`
    },
    ...extra
  }
  return tool
}
