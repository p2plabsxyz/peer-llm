import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkSchema, checkArguments, modelSchema } from '../lib/agent-schema.js'
import { cleanChatBody } from '../lib/body.js'

// A tool's arguments against its schema (lib/agent-schema.js).

const NOTE = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120, description: 'The name.' },
    text: { type: 'string', maxLength: 20000 },
    pin: { type: 'boolean' },
    level: { type: 'integer', minimum: 1, maximum: 5 },
    weight: { type: 'number', minimum: 0, maximum: 1 },
    kind: { type: 'string', enum: ['todo', 'idea'] },
    tags: { type: 'array', items: { type: 'string', maxLength: 20 }, minItems: 1, maxItems: 3 },
    place: { type: 'object', properties: { city: { type: 'string', maxLength: 40 } }, required: ['city'] }
  },
  required: ['name', 'text']
}

const error = (value, schema = NOTE) => {
  const out = checkArguments(schema, value)
  assert.equal(out.ok, false)
  return out.error
}

test('arguments that fit come back as a copy with only what the schema names', () => {
  checkSchema(NOTE)
  const given = { name: 'Plan', text: 'x', pin: true, level: 3, weight: 0.5, kind: 'idea', tags: ['a', 'b'], place: { city: 'Pune' } }
  const out = checkArguments(NOTE, given)
  assert.deepEqual(out, { ok: true, value: given })
  assert.notEqual(out.value, given)
  assert.notEqual(out.value.tags, given.tags)
  // What is left out, or null, is not there.
  assert.deepEqual(checkArguments(NOTE, { name: 'Plan', text: '', pin: null }).value, { name: 'Plan', text: '' })
})

test('the type, what is required, the bounds and the enum are all checked', () => {
  assert.equal(error({ text: 'x' }), '"name" is missing')
  assert.equal(error({ name: 'a', text: null }), '"text" is missing')
  assert.equal(error({ name: 7, text: 'x' }), '"name" must be text')
  assert.equal(error({ name: '', text: 'x' }), '"name" is empty')
  assert.equal(error({ name: 'n'.repeat(121), text: 'x' }), '"name" is too long: at most 120 characters')
  assert.equal(error({ name: 'a', text: 'x'.repeat(20001) }), '"text" is too long: at most 20000 characters')
  assert.equal(error({ name: 'a', text: 'x', pin: 'yes' }), '"pin" must be true or false')
  assert.equal(error({ name: 'a', text: 'x', level: 2.5 }), '"level" must be a whole number')
  assert.equal(error({ name: 'a', text: 'x', level: 6 }), '"level" must be at most 5')
  assert.equal(error({ name: 'a', text: 'x', level: 0 }), '"level" must be at least 1')
  assert.equal(error({ name: 'a', text: 'x', weight: NaN }), '"weight" must be a number')
  assert.equal(error({ name: 'a', text: 'x', weight: '0.5' }), '"weight" must be a number')
  assert.equal(error({ name: 'a', text: 'x', kind: 'other' }), '"kind" must be one of: todo, idea')
  assert.equal(error({ name: 'a', text: 'x', tags: 'a' }), '"tags" must be a list')
  assert.equal(error({ name: 'a', text: 'x', tags: [] }), '"tags" needs at least 1 item')
  assert.equal(error({ name: 'a', text: 'x', tags: ['a', 'b', 'c', 'd'] }), '"tags" has too many items: at most 3')
  assert.equal(error({ name: 'a', text: 'x', tags: ['a', 5] }), '"tags[1]" must be text')
  assert.equal(error({ name: 'a', text: 'x', place: {} }), '"place.city" is missing')
  assert.equal(error({ name: 'a', text: 'x', place: [] }), '"place" must be an object')
})

test('an argument the schema does not name is refused, at any depth, and so is anything that is not an object', () => {
  assert.equal(error({ name: 'a', text: 'x', path: '/etc/passwd' }), '"path" is not an argument of this tool')
  assert.equal(error({ name: 'a', text: 'x', place: { city: 'Pune', zip: 1 } }), '"place.zip" is not an argument of this tool')
  for (const value of [null, undefined, 'x', 7, true, [], [{ name: 'a', text: 'x' }]]) assert.equal(error(value), 'The arguments must be an object')
  // Names from the object's own keys only.
  const sneaky = JSON.parse('{"name":"a","text":"x","__proto__":{"pin":true}}')
  assert.equal(error(sneaky), '"__proto__" is not an argument of this tool')
  assert.equal(error({ name: 'a', text: 'x', constructor: 1 }), '"constructor" is not an argument of this tool')
  // A long name is cut in the message.
  assert.ok(error({ name: 'a', text: 'x', ['k'.repeat(500)]: 1 }).length < 120)
  // A tool with no arguments takes an empty object and nothing else.
  const none = { type: 'object', properties: {} }
  assert.deepEqual(checkArguments(none, {}), { ok: true, value: {} })
  assert.equal(error({ a: 1 }, none), '"a" is not an argument of this tool')
})

test('a schema that could not be checked in full is refused when the tool is made', () => {
  const refused = (schema, pattern) => assert.throws(() => checkSchema(schema), (err) => err instanceof TypeError && pattern.test(err.message))
  const props = (properties) => ({ type: 'object', properties })
  refused('x', /must be an object/)
  refused({ type: 'string', maxLength: 5 }, /a tool takes an object/)
  refused(props({ a: { type: 'string' } }), /at a: a string needs maxLength/)
  refused(props({ a: { type: 'array', items: { type: 'string', maxLength: 5 } } }), /a list needs maxItems/)
  refused(props({ a: { type: 'array', maxItems: 2 } }), /at a\[\]: it must be an object/)
  refused(props({ a: { type: 'string', maxLength: 5, pattern: '^a+$' } }), /"pattern" is not supported/)
  refused(props({ a: { type: 'string', maxLength: 5, format: 'uri' } }), /"format" is not supported/)
  refused(props({ a: { type: 'text' } }), /type must be/)
  refused(props({ a: { anyOf: [{ type: 'string' }] } }), /type must be/)
  refused(props({ a: { $ref: '#/x' } }), /type must be/)
  refused(props({ a: { type: 'integer', minimum: 5, maximum: 1 } }), /minimum is over maximum/)
  refused(props({ a: { type: 'string', minLength: 9, maxLength: 3 } }), /minLength is over maxLength/)
  refused(props({ a: { type: 'string', enum: [] } }), /enum must list/)
  refused(props({ a: { type: 'string', enum: [1] } }), /enum must list/)
  refused(props({ 'a b': { type: 'boolean' } }), /not a usable property name/)
  refused({ type: 'object', properties: { a: { type: 'boolean' } }, required: ['b'] }, /required must list properties/)
  refused({ type: 'object', properties: {}, additionalProperties: true }, /additionalProperties can only be false/)
  refused({ type: 'object', properties: {}, patternProperties: {} }, /"patternProperties" is not supported/)
  refused(props(Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['p' + i, { type: 'boolean' }]))), /at most 32 properties/)
  let deep = { type: 'boolean' }
  for (let i = 0; i < 8; i++) deep = props({ a: deep })
  refused(deep, /nested too deeply/)
})

test('the model is shown the same schema without a bound the mesh would refuse, and no other property', () => {
  const shown = modelSchema(NOTE)
  assert.equal(shown.additionalProperties, false)
  assert.deepEqual(shown.required, ['name', 'text'])
  assert.deepEqual(shown.properties.name, { type: 'string', description: 'The name.', minLength: 1, maxLength: 120 })
  // 20 000 characters is checked here, not by llama.cpp's grammar.
  assert.deepEqual(shown.properties.text, { type: 'string' })
  assert.deepEqual(shown.properties.tags, { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', maxLength: 20 } })
  assert.equal(shown.properties.place.additionalProperties, false)
  // The Mesh takes it as a tool's parameters.
  const body = cleanChatBody({ messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'write_note', parameters: shown } }] })
  assert.deepEqual(body.tools[0].function.parameters, shown)
  // The schema itself would be refused there.
  assert.throws(() => cleanChatBody({ messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'write_note', parameters: NOTE } }] }), /maxLength in a JSON schema is at most 256/)
})
