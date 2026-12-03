import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webNeed, needsNoWeb, askedToSearch, asksForFacts, asksAboutSelf, isQuestion, mayBeOutOfDate, smallModel } from '../lib/web/index.js'

const date = new Date(2026, 10, 18, 12)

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

// "What is 12 times 12? Answer in one line." got "144", then a line saying
// the answer may be out of date, and with web search on it was searched.
test('a sum is worked out, never searched: in words, with more to say, a root, a share', () => {
  for (const q of [
    'What is 12 times 12? Answer in one line.', 'what is two plus two', 'What is 144 / 12 + 3', 'how much is 9 divided by 3',
    'What is the square root of 144?', "What's half of 250?", 'what is 7 squared', 'What is 15% of 80? Explain.',
    'Is 17 multiplied by 23 more than 400?', 'twenty minus seven, please', '3 x 4 = ?'
  ]) {
    assert.equal(webNeed(q, { date }), 'no', q)
    assert.equal(asksForFacts(q), false, q)
    assert.equal(mayBeOutOfDate(q, { date }), false, q)
    assert.equal(isQuestion(q), false, q)
    assert.equal(needsNoWeb(q, { date }), true, q)
  }
  // A date, a score and 24/7 are no sums.
  for (const q of ['What happened on 2026-11-17?', 'Who won the match 3-1 last night?', 'Is the shop open 24/7?', 'What is the population of India in 2026?']) {
    assert.equal(webNeed(q, { date }), 'yes', q)
  }
  assert.equal(webNeed('search for 12 times 12', { date }), 'yes')
})

// "Say hello in French." turned web search on and searched for "Bonjour".
test('a word or phrase asked for in another language is a translation, however it is put', () => {
  for (const q of [
    'Say hello in French.', 'How do you say thank you in Japanese?', 'what is good morning in German?',
    'What does gracias mean in English?', 'how would you write my name in Hindi', 'Spell water in Dutch, please'
  ]) {
    assert.equal(webNeed(q, { date }), 'no', q)
    assert.equal(asksForFacts(q), false, q)
    assert.equal(mayBeOutOfDate(q, { date }), false, q)
    assert.equal(needsNoWeb(q, { date }), true, q)
  }
  // The language ends the sentence, and what changes still needs the web.
  assert.equal(webNeed('What is the weather in French Guiana?', { date }), 'yes')
  assert.equal(webNeed("what's the news in spanish", { date }), 'yes')
  assert.equal(webNeed('Say hello in French and tell me the weather in Paris', { date }), 'yes')
  assert.equal(webNeed('What is the capital of Germany?', { date }), 'maybe')
})

// "What do you know about me?" got "I know nothing about you" with a line
// saying the answer may be out of date, and with web search on its words
// were searched.
test('a question about the person who asks is never searched, and its answer is not out of date', () => {
  for (const q of [
    'What do you know about me?', 'What is my name?', 'Who am I?', 'Where do I live?', "What is my dog's name?",
    'What am I allergic to?', 'Do you remember me?', 'do you know my name', "What's my favorite color?",
    'Tell me about myself', 'who is my wife', 'how old am I', "hi, what's my name?", 'When is my birthday?',
    // Asked with "of my", or of a person they know: a small model was given
    // nothing of "My dog is called Biscuit" and said it could not know.
    'What is the name of my dog?', 'Do you know the name of my cat?', 'Where does my sister live?',
    'Which city does my sister Priya live in?', 'How old is my son?', "When is my mother's birthday?"
  ]) {
    assert.equal(asksAboutSelf(q), true, q)
    assert.equal(webNeed(q, { date }), 'no', q)
    assert.equal(asksForFacts(q), false, q)
    assert.equal(mayBeOutOfDate(q, { date }), false, q)
    assert.equal(isQuestion(q), false, q)
  }
  for (const q of [
    'What is my IP address?', 'Who is Tim Berners-Lee?', 'What do you know about Mars?', 'where do I find the settings',
    'what do I need for a cake', 'Do you know where I can buy a kettle?', 'What is my best option for a cheap flight?',
    'Where does my code crash?', 'How old is the universe?', 'What is the name of this song?', ''
  ]) assert.equal(asksAboutSelf(q), false, q)
  assert.equal(webNeed('search the web for what is known about me', { date }), 'yes')
})

// With web search on, "I am allergic to peanuts." was searched as "Priya
// Lisbon peanut", a query the model built from the chat before it.
test('what a person tells about themselves is not searched: it asks for nothing', () => {
  for (const q of [
    'I am allergic to peanuts.', 'My dog is called Biscuit and she is a beagle.', 'My name is Priya and I live in Lisbon.',
    'I work at a bakery and my boss is called Tom', 'also, I was born in 1990', 'I have two cats', "I'm a nurse", 'Call me Sam'
  ]) {
    assert.equal(webNeed(q, { date }), 'no', q)
    assert.equal(needsNoWeb(q, { date }), true, q)
    assert.equal(isQuestion(q), false, q)
  }
  // A question, or an ask put as a statement, is still for the model or the web.
  for (const q of ['I am looking for a plumber in Austin', 'I have a question about taxes', "I'm going to Paris next week", 'I feel sad today', 'I have a headache, what should I take?']) {
    assert.equal(webNeed(q, { date }), 'maybe', q)
  }
  assert.equal(webNeed('I need a cheap flight to Rome', { date }), 'yes')
  assert.equal(webNeed('I like pizza, where can I get one near me?', { date }), 'yes')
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

// Sent as a search, "Make a simple one-page website for a lemonade stand"
// brought site builders for sources, and "Now give only the code of the
// best way, in a code block." after an answer was searched too.
test('something to make in code, and a follow-up that starts with "now" or "ok", are not searched', () => {
  for (const q of [
    'Make a simple one-page website for a lemonade stand, with a button that counts cups sold.',
    'Build me a landing page for my bakery', 'make a todo app in html', 'Create a small game where a frog jumps over logs',
    'can you code me a calculator?', 'whip up a quick html page with my name on it',
    'Now give only the code of the best way, in a code block.', 'ok, now make it shorter', 'And then translate it to German'
  ]) {
    assert.equal(webNeed(q, { date }), 'no', q)
    assert.equal(needsNoWeb(q, { date }), true, q)
  }
  // Not an ask to make one, or one that needs the web all the same.
  for (const [q, need] of [
    ['which website has the best recipes?', 'maybe'], ['how do I build a website?', 'maybe'],
    ['build a gaming pc for 1000 dollars', 'maybe'], ['build a page for the app', 'maybe'],
    ['make sure the site example.com is up', 'yes'], ['ok what is the weather in Paris?', 'yes'],
    ['make an appointment with a dentist near me', 'yes']
  ]) assert.equal(webNeed(q, { date }), need, q)
  assert.equal(needsNoWeb('build an app that shows the weather in Pune', { date }), false)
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

test('a question for facts a model may have wrong or out of date', () => {
  for (const q of [
    'who is dana whitlock', 'Who is Dana Whitlock?', "who's the founder of example corp", 'what is the whitlock conjecture',
    "what's Example Corp", 'What was the Treaty of Example?', 'tell me about Example Corp', 'what do you know about dana whitlock',
    'what happened to example airlines', 'is the example bridge still open?', 'has the example puzzle been solved yet?',
    'Is Dana Whitlock still the CEO of Example Corp?', 'hi, who is dana whitlock?'
  ]) assert.equal(asksForFacts(q), true, q)
  for (const q of [
    'who are you', 'who made you?', 'who is your creator', 'what is your name', 'what is this?', 'what is it',
    'what is the best way to learn guitar', 'what is the difference between tcp and udp', 'what are some tips for sleep',
    'how does photosynthesis work', 'what is 2+2', 'Write a poem about who I am', 'what is a javascript closure', 'hi', 'thanks',
    'I feel sad today', 'Translate "who is there" into French', 'plan a birthday party', 'the bridge is still open'
  ]) assert.equal(asksForFacts(q), false, q)
})

test('a question, for a small model to search: not a statement, and nothing the web is ruled out for', () => {
  for (const q of ['how does photosynthesis work', 'why is the sky blue?', 'explain how tides work', 'when did the example bridge open', 'tell me about tides']) assert.equal(isQuestion(q), true, q)
  for (const q of ['I feel sad today', 'my cat is asleep', 'hi', 'who are you', 'Write a haiku about snow', 'what is 2+2', 'fix this python bug: TypeError', 'Translate good morning to French']) assert.equal(isQuestion(q), false, q)
})

test('an answer may be out of date without the web: words that need it, or a question for facts', () => {
  for (const q of ['who is dana whitlock', 'latest news about the Mars mission', 'is the example bridge still open?', 'What is the weather in Paris tomorrow?']) assert.equal(mayBeOutOfDate(q, { date }), true, q)
  for (const q of ['how does photosynthesis work', 'Write a haiku about snow', 'hi', 'what is 2+2', 'who are you']) assert.equal(mayBeOutOfDate(q, { date }), false, q)
})

test('a small model: up to 10B parameters, or a small file when the count is not known', () => {
  assert.equal(smallModel({ params: 752393024 }), true)
  assert.equal(smallModel({ params: 4e9, bytes: 99e9 }), true)
  assert.equal(smallModel({ params: 10e9 }), true)
  assert.equal(smallModel({ params: 32e9 }), false)
  assert.equal(smallModel({ bytes: 2.5e9 }), true)
  assert.equal(smallModel({ bytes: 20e9 }), false)
  for (const m of [null, undefined, {}, { params: 'big' }, { params: -1 }]) assert.equal(smallModel(m), false)
})

// "I want to book a flight from SF to LA": what is free and what it costs
// changes, and the web has the sites that do it.
test('asks to book or buy a trip, a stay or a seat need the web', () => {
  for (const q of [
    'i want to book a flight from SF to LA', 'book a table for two tonight', 'find me cheap hotels in lisbon', 'train tickets to boston',
    'i need a cheap flight to rome next week', 'cheap flights to tokyo', 'book a room', 'how do i book a flight', 'bus from pune to mumbai'
  ]) assert.equal(webNeed(q, { date }), 'yes', q)
  for (const q of ['read a good book', 'find the table in this file', 'a book about trains']) assert.notEqual(webNeed(q, { date }), 'yes', q)
  // Writing about one is still the model's own work.
  assert.equal(webNeed('write an email to book a table', { date }), 'no')
})
