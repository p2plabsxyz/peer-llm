import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webNeed, needsNoWeb, askedToSearch } from '../lib/web/index.js'

const date = new Date('2026-11-18')

test('a question that clearly needs the web: a search ask, a website, news, weather, prices, scores, hours, now', () => {
  for (const q of [
    'search for vegan recipes', 'look up the population of Tokyo', 'Can you search the web for cheap flights to Rome?',
    'what does example.com sell?', 'summarize https://example.com/post', 'What is the weather in Paris tomorrow?',
    'latest news about the Mars mission', 'What is the price of bitcoin?', 'who won the match last night?',
    'What are the opening hours of the British Museum?', 'Is the Louvre open on Monday?', 'cafes near Shibuya',
    'directions to Central Park', 'What is the latest version of Node.js?', 'What movies are out this week?',
    'when does the new Zelda come out?', 'hi, what is the weather like in London?', 'Who is the current prime minister of the UK?',
    'what are the best phones in 2026?'
  ]) assert.equal(webNeed(q, { date }), 'yes', q)
})

test('one that clearly does not: small talk, writing, translation, math and code', () => {
  for (const q of [
    'hi', 'Hello there!', 'thanks', 'how are you today?', 'Write a haiku about the first snow of winter.',
    'Translate "Where is the train station?" into Spanish, French and Japanese.',
    'Rewrite this to sound kinder: "You missed the deadline again."',
    'Help me write a short, friendly email asking to move a meeting to next week.',
    'Plan five simple vegetarian dinners for a week, with one shopping list.',
    'Suggest ten names for a small community library.', 'Make a packing checklist for a three-day hiking trip.',
    'Write a JavaScript function that removes duplicate items from an array, and explain it.',
    '12 * 7', 'what is 15% of 80?', 'solve x^2 - 4 = 0', 'fix this python bug: TypeError',
    'Turn this into a table: Alice 30 Paris, Bob 25 Berlin, Chen 35 Tokyo.', ''
  ]) assert.equal(webNeed(q, { date }), 'no', q)
})

test('a question about a place needs the web: where it is, the way there, what to do there', () => {
  for (const q of [
    'Where is the Eiffel Tower?', 'where is pune', 'show me Tokyo on a map', 'directions from Pune to Mumbai',
    'plan a hike near Seattle', 'Plan a 3 day trip to Goa', 'what to see in Kyoto', 'I am visiting Barcelona next week, what should I see?',
    'where should I eat in Rome', 'best time to visit Ladakh', "where's hampi", 'Take me to Paris', 'pune to mumbai distance',
    "What's near the Eiffel Tower?", 'Show me Goa'
  ]) assert.equal(webNeed(q, { date }), 'yes', q)
  // A sight's name on its own gets a map with web search on, but is no
  // reason to turn it on.
  for (const q of ['Eiffel tower', 'show me goa', 'Mumbai to Pune']) assert.equal(webNeed(q, { date }), 'maybe', q)
  assert.equal(webNeed('Goa trip', { date }), 'yes')
  // A plan for nowhere in particular is the model's own work.
  for (const q of ['plan a birthday party', 'Plan five simple vegetarian dinners for a week', 'write a poem about my trip to Paris']) assert.equal(webNeed(q, { date }), 'no', q)
})

test('a reply that names a place needs the web when it answers an ask about going out or away', () => {
  const about = 'Plan a day hike for me.'
  for (const q of ['Near Pune, this Sunday, I am a beginner', 'near pune this sunday', 'Pune', 'pune', 'somewhere near Manali']) {
    assert.equal(webNeed(q, { date, about }), 'yes', q)
    // On its own it is for the model to decide.
    assert.equal(webNeed(q, { date }), 'maybe', q)
  }
  // No place in the reply, or an ask that is not about going anywhere.
  for (const q of ['Yes', 'Tomorrow', 'sunday', 'two people, beginner', 'I am a beginner']) assert.equal(webNeed(q, { date, about }), 'maybe', q)
  assert.equal(webNeed('Pune', { date, about: 'Recommend a laptop for me' }), 'maybe')
  assert.equal(webNeed('good pizza in Brooklyn', { date }), 'yes')
  assert.equal(webNeed('tell me about Mumbai', { date }), 'maybe')
})

test('everything else is for the model to decide', () => {
  for (const q of [
    'What is the capital of France?', 'Explain how public-key encryption works, in simple words.', 'Who wrote Dune?',
    'How do I make slides in P2PMD?', 'tips for better sleep', 'where is the remote',
    // A word for now outside a question says nothing.
    'I feel sad today, any advice?'
  ]) assert.equal(webNeed(q, { date }), 'maybe', q)
  // Years count from last year on.
  assert.equal(webNeed('what happened in 2025?', { date }), 'yes')
  assert.equal(webNeed('what happened in 2008?', { date }), 'maybe')
})

test('sent as a search, writing, maths and code are left alone, unless their words ask for something that changes', () => {
  for (const q of [
    'Write a haiku about the first snow of winter.', 'Make me a plan to start running.', 'Translate good morning to French',
    'What is 17 times 23?', 'Write a JavaScript function that removes duplicate items from an array, and explain it.',
    'Write a poem about Paris', 'Hi there!'
  ]) assert.equal(needsNoWeb(q, { date }), true, q)
  for (const q of [
    // webNeed says 'no' for these, but they need the web.
    "Write a summary of today's news", 'Make a list of the latest iPhone models', 'write about the 2026 election',
    // And these were never 'no'.
    'search for haiku about snow', 'What is the capital of France?', 'How do I make slides in P2PMD?', 'Who won the match last night?'
  ]) assert.equal(needsNoWeb(q, { date }), false, q)
})

test('a message that asks in so many words to search the web, and one that does not', () => {
  for (const q of [
    'search the web for how to make a group in PeerChat', 'Search for PeerChat groups', 'can you look it up online?',
    'look up peersky on the web', 'please check online', 'hi, search the internet for P2PMD', 'what does the web say about Hyperdrive?'
  ]) assert.equal(askedToSearch(q), true, q)
  for (const q of [
    'how do I create a group in PeerChat?', 'how do I search my chats in PeerChat?', 'what is web search in AI Chat?',
    'summarize https://example.com/a', '', null
  ]) assert.equal(askedToSearch(q), false, String(q))
})
