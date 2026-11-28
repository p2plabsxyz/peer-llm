// A tool's arguments, checked against its JSON schema before the tool runs.
//
// A model writes the arguments, and what it read may have told it what to
// write, so nothing reaches a tool unchecked: the types, what is required,
// the bounds, and no argument the schema does not name. Only a small part
// of JSON Schema is read, and a schema that uses anything else is refused
// when the tool is given to an agent, so no rule in a schema goes unchecked.
// Every string and list needs a bound.

const MAX_DEPTH = 6
const MAX_PROPERTIES = 32
const MAX_ENUM = 64
// The longest name of a property and the longest value of an enum.
const MAX_NAME = 64
// llama.cpp turns a schema into a grammar, and the mesh refuses a length or
// item bound over this (lib/body.js). The model is shown bounds up to it;
// larger ones are still checked here.
const MAX_SHOWN_BOUND = 256

const KEYWORDS = {
  string: new Set(['type', 'description', 'enum', 'minLength', 'maxLength']),
  number: new Set(['type', 'description', 'enum', 'minimum', 'maximum']),
  integer: new Set(['type', 'description', 'enum', 'minimum', 'maximum']),
  boolean: new Set(['type', 'description']),
  array: new Set(['type', 'description', 'items', 'minItems', 'maxItems']),
  object: new Set(['type', 'description', 'properties', 'required', 'additionalProperties'])
}

function plain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function count (v) {
  return Number.isInteger(v) && v >= 0
}

function bad (path, message) {
  return new TypeError(`Tool schema${path ? ' at ' + path : ''}: ${message}`)
}

/**
 * Throws a TypeError unless `schema` is one this file can check in full: an
 * object of named properties, each a string, number, integer, boolean, list
 * or object, with bounds on every string and list.
 */
export function checkSchema (schema, path = '', depth = 0) {
  if (!plain(schema)) throw bad(path, 'it must be an object')
  if (depth > MAX_DEPTH) throw bad(path, 'it is nested too deeply')
  const keys = KEYWORDS[schema.type]
  if (!keys) throw bad(path, 'type must be string, number, integer, boolean, array or object')
  if (depth === 0 && schema.type !== 'object') throw bad(path, 'a tool takes an object')
  for (const key of Object.keys(schema)) if (!keys.has(key)) throw bad(path, `"${key}" is not supported for a ${schema.type}`)
  if ('description' in schema && typeof schema.description !== 'string') throw bad(path, 'description must be text')
  if ('enum' in schema) {
    const ok = Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= MAX_ENUM &&
      schema.enum.every((v) => schema.type === 'string' ? typeof v === 'string' && v.length <= MAX_NAME : Number.isFinite(v))
    if (!ok) throw bad(path, `enum must list 1 to ${MAX_ENUM} values of its type`)
  }
  if (schema.type === 'string') {
    if ('minLength' in schema && !count(schema.minLength)) throw bad(path, 'minLength must be a whole number')
    if (!schema.enum && !count(schema.maxLength)) throw bad(path, 'a string needs maxLength')
    if (count(schema.maxLength) && schema.minLength > schema.maxLength) throw bad(path, 'minLength is over maxLength')
  } else if (schema.type === 'number' || schema.type === 'integer') {
    for (const key of ['minimum', 'maximum']) if (key in schema && !Number.isFinite(schema[key])) throw bad(path, `${key} must be a number`)
    if (schema.minimum > schema.maximum) throw bad(path, 'minimum is over maximum')
  } else if (schema.type === 'array') {
    if (!count(schema.maxItems)) throw bad(path, 'a list needs maxItems')
    if ('minItems' in schema && (!count(schema.minItems) || schema.minItems > schema.maxItems)) throw bad(path, 'minItems must be a whole number, at most maxItems')
    checkSchema(schema.items, path + '[]', depth + 1)
  } else if (schema.type === 'object') {
    const props = schema.properties === undefined ? {} : schema.properties
    if (!plain(props)) throw bad(path, 'properties must be an object')
    const names = Object.keys(props)
    if (names.length > MAX_PROPERTIES) throw bad(path, `at most ${MAX_PROPERTIES} properties`)
    for (const name of names) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > MAX_NAME || name === '__proto__') throw bad(path, `"${name}" is not a usable property name`)
      checkSchema(props[name], path ? `${path}.${name}` : name, depth + 1)
    }
    if ('required' in schema && !(Array.isArray(schema.required) && schema.required.every((r) => typeof r === 'string' && Object.hasOwn(props, r)))) {
      throw bad(path, 'required must list properties of this object')
    }
    if ('additionalProperties' in schema && schema.additionalProperties !== false) throw bad(path, 'additionalProperties can only be false')
  }
}

/**
 * The schema as the model is shown it: the same rules, with no bound the
 * mesh would refuse (a text of 20 000 characters at most is checked here,
 * and not by llama.cpp's grammar), and no property beyond the named ones.
 */
export function modelSchema (schema) {
  const out = { type: schema.type }
  if (typeof schema.description === 'string') out.description = schema.description
  if (schema.enum) out.enum = [...schema.enum]
  for (const key of ['minimum', 'maximum']) if (key in schema) out[key] = schema[key]
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) if (key in schema && schema[key] <= MAX_SHOWN_BOUND) out[key] = schema[key]
  if (schema.type === 'array') out.items = modelSchema(schema.items)
  if (schema.type === 'object') {
    out.properties = {}
    for (const [name, prop] of Object.entries(schema.properties || {})) out.properties[name] = modelSchema(prop)
    out.required = [...(schema.required || [])]
    out.additionalProperties = false
  }
  return out
}

function describe (path) {
  return path ? `"${path}"` : 'The arguments'
}

// What is wrong with the arguments, in one line for the model.
class Problem {
  constructor (text) {
    this.text = text
  }
}

// One value against its schema. Returns the value to use (a copy with only
// what the schema names), or throws a Problem that says what is wrong.
function check (schema, value, path) {
  const what = describe(path)
  if (schema.type === 'string') {
    if (typeof value !== 'string') throw new Problem(`${what} must be text`)
    if (schema.enum) {
      if (!schema.enum.includes(value)) throw new Problem(`${what} must be one of: ${schema.enum.join(', ')}`)
      return value
    }
    if (value.length > schema.maxLength) throw new Problem(`${what} is too long: at most ${schema.maxLength} characters`)
    if (count(schema.minLength) && value.length < schema.minLength) throw new Problem(schema.minLength === 1 ? `${what} is empty` : `${what} is too short: at least ${schema.minLength} characters`)
    return value
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) throw new Problem(`${what} must be a ${schema.type === 'integer' ? 'whole number' : 'number'}`)
    if (schema.enum && !schema.enum.includes(value)) throw new Problem(`${what} must be one of: ${schema.enum.join(', ')}`)
    if (Number.isFinite(schema.minimum) && value < schema.minimum) throw new Problem(`${what} must be at least ${schema.minimum}`)
    if (Number.isFinite(schema.maximum) && value > schema.maximum) throw new Problem(`${what} must be at most ${schema.maximum}`)
    return value
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Problem(`${what} must be true or false`)
    return value
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Problem(`${what} must be a list`)
    if (value.length > schema.maxItems) throw new Problem(`${what} has too many items: at most ${schema.maxItems}`)
    if (count(schema.minItems) && value.length < schema.minItems) throw new Problem(`${what} needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`)
    return value.map((item, i) => check(schema.items, item, `${path}[${i}]`))
  }
  if (!plain(value)) throw new Problem(`${what} must be an object`)
  const props = schema.properties || {}
  const out = {}
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(props, key)) throw new Problem(`${describe((path ? path + '.' : '') + key.slice(0, MAX_NAME))} is not an argument of this tool`)
  }
  for (const [name, prop] of Object.entries(props)) {
    const given = Object.hasOwn(value, name) ? value[name] : undefined
    // A model often writes null for what it leaves out.
    if (given === undefined || given === null) {
      if ((schema.required || []).includes(name)) throw new Problem(`${describe((path ? path + '.' : '') + name)} is missing`)
      continue
    }
    out[name] = check(prop, given, path ? `${path}.${name}` : name)
  }
  return out
}

/**
 * Checks arguments against a schema that passed checkSchema.
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 *   value: a copy that holds only what the schema names. error: one short
 *   line for the model, so it can try again.
 */
export function checkArguments (schema, value) {
  try {
    return { ok: true, value: check(schema, value, '') }
  } catch (problem) {
    if (problem instanceof Problem) return { ok: false, error: problem.text }
    throw problem
  }
}
