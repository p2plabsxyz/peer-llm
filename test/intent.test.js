import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askedToMake, memoryAsk, MAKE_KINDS } from '../lib/intent.js'
import * as web from '../lib/web/index.js'

test('asks for a picture, in English and the big languages', () => {
  for (const q of [
    'draw a cat', 'Draw me a sheep', 'Can you draw?', 'Hi, can you draw a cat?', 'generate an image of a sunset',
    'Generate a photo of Paris at night', 'create a logo for my bakery', 'make me a picture of a dog', 'design a logo',
    'please paint a watercolor landscape', 'I want a picture of a cat', "I'd like an image of the moon",
    'give me a picture of a castle', 'make a cute pixel art cat', 'convert this text to an image', 'do a drawing of my house',
    'dibuja un gato', '¿Puedes dibujar un gato?', 'genera una imagen de un perro', 'desenhe um gato', 'crie uma imagem de um carro',
    'dessine-moi un mouton', 'génère une image de la mer', 'zeichne eine Katze', 'Erstelle ein Bild von einem Hund',
    'Kannst du mir ein Bild von einer Katze zeichnen?', 'disegna un gatto', "crea un'immagine di un cane", 'нарисуй кота',
    'Сгенерируй картинку с котом', 'bir kedi çiz', 'resim oluştur', 'buatkan gambar kucing', 'vẽ một con mèo', 'tạo hình ảnh con chó',
    'ارسم قطة', 'أنشئ صورة لقطة', 'बिल्ली का चित्र बनाओ', '画一只猫', '帮我画一只猫', '请生成一张猫的图片', '猫の絵を描いて', '画像を生成して',
    '고양이 그려줘', '고양이 이미지 생성해줘'
  ]) assert.equal(askedToMake(q), 'image', q)
})

test('asks for audio: songs, music, voices, reading aloud', () => {
  for (const q of [
    'make a song about rain', 'generate music for my video', 'sing happy birthday', 'Sing me a song', 'create a voice for my character',
    'read this aloud', 'say it out loud', 'convert this to speech', 'turn this into audio', 'compose music for a game', 'make a beat',
    'text to speech please', 'make a sound effect of a door', 'haz una canción sobre el mar', 'canta una canción', 'crie uma música',
    'fais une chanson', 'mach ein Lied über Katzen', 'crea una canzone', 'спой песню', 'сделай музыку', 'şarkı söyle', 'bana bir şarkı yap',
    'buatkan lagu', 'اصنع أغنية', 'गाना गाओ', 'एक गाना बनाओ', '做一首歌', '唱一首歌', '曲を作って', '歌って', '노래 만들어줘', '노래 불러줘'
  ]) assert.equal(askedToMake(q), 'audio', q)
})

test('questions about pictures and sound, lyrics, edits and code are not asks', () => {
  for (const q of [
    'describe this image', 'What is in this picture?', 'how do I draw a cat?', 'How do image generators work?', 'write a song about rain',
    'compose a song for my mom', 'Is this photo real?', 'make this image smaller', 'make the logo bigger', 'draw a conclusion from this data',
    'draw up a plan for the week', 'sketch out a plan', 'draw a diagram of the system', 'write a prompt to generate an image of a cat',
    'generate a description of this image', 'make a list of songs', 'give me song ideas', 'give me music recommendations',
    'build an audio player in react', 'create an image classifier in python', 'make a sound decision', 'do you have a picture of the eiffel tower',
    'show me how to draw', 'I want to draw a cat', 'send a photo in PeerChat', 'How do I make slides in P2PMD?', 'make a picture frame',
    'what does this logo mean', 'draw ascii art of a cat', 'generate alt text for this image', 'can you read images?', 'create a song title',
    'make a playlist', 'make a voice call', 'draw a random number', 'cómo dibujar un gato', 'haz una lista de canciones', 'describe esta imagen',
    'comment dessiner un chat', 'fais une liste de chansons', 'wie zeichnet man eine Katze', 'come disegnare un gatto', 'как нарисовать кота',
    'kedi nasıl çizilir', 'làm sao để vẽ con mèo', 'كيف أرسم قطة', 'चित्र कैसे बनाएं', '怎么画猫', '这张图片是什么', '画家是谁',
    '做一个关于图论的报告', 'この画像を説明して', '曲線を描いて', '고양이 어떻게 그려', '이 사진 설명해줘', 'buat daftar lagu', 'ödev yap',
    '', null, undefined, 42
  ]) assert.equal(askedToMake(q), null, String(q))
})

test('is exported for apps, from the package and from /web', () => {
  assert.deepEqual(MAKE_KINDS, ['image', 'audio'])
  assert.equal(web.askedToMake, askedToMake)
  // A long message is read only so far, at no great cost.
  const long = 'a '.repeat(200000) + 'draw a cat'
  const start = Date.now()
  assert.equal(askedToMake(long), null)
  assert.ok(Date.now() - start < 200)
})

test('what to draw: the person\'s words without the ask', async () => {
  const { picturePrompt } = await import('../lib/intent.js')
  const cases = {
    'draw a cat in the snow': 'a cat in the snow',
    'Generate an image of a sunset over the sea': 'a sunset over the sea',
    'create a logo for my bakery': 'a logo for my bakery',
    'Can you draw me a dragon?': 'a dragon',
    'make me a picture of a dog wearing a hat please': 'a dog wearing a hat',
    'I want a picture of a red car': 'a red car',
    'Hi! Draw a cat.': 'a cat',
    'Please generate a photo of Paris at night': 'Paris at night',
    // Other languages go whole; so does an ask with nothing after it.
    'dibuja un gato': 'dibuja un gato',
    draw: 'draw'
  }
  for (const [ask, prompt] of Object.entries(cases)) assert.equal(picturePrompt(ask), prompt, ask)
  assert.equal(picturePrompt('draw ' + 'x'.repeat(5000)).length, 500)
})

test('audio: music, which a voice cannot make, or speech', async () => {
  const { audioKind } = await import('../lib/intent.js')
  for (const t of ['make a song about rain', 'sing happy birthday', 'compose music for a game', 'haz una canción', '做一首歌', '노래 만들어줘', 'make a beat']) assert.equal(audioKind(t), 'music', t)
  for (const t of ['read this aloud', 'make an audio of this', 'convert this to speech', 'create a voice for my character', 'text to speech please', 'say it out loud']) assert.equal(audioKind(t), 'speech', t)
})

test('the words to read aloud, when the ask gives them', async () => {
  const { speechText } = await import('../lib/intent.js')
  assert.equal(speechText('make an audio of this: Hello there, friend.'), 'Hello there, friend.')
  assert.equal(speechText('text to speech: The quick brown fox.'), 'The quick brown fox.')
  assert.equal(speechText('say "good morning" out loud'), 'good morning')
  assert.equal(speechText('Say hello everyone out loud'), 'hello everyone')
  // "this", "it", "that": what came before.
  for (const t of ['read this aloud', 'read it aloud', 'turn this into audio', 'make an audio of this', 'say that out loud']) assert.equal(speechText(t), null, t)
})

// A question about memory: what was said before or what the person's other
// devices remember, or a device's memory as in RAM. Never on one phrase:
// how the question is put, in the languages asks to make are read in.
test('questions about what was said before, or what other devices remember', () => {
  for (const q of [
    'do you remember what i said', 'Do you remember my sister\'s name?', 'what did i ask you yesterday', 'what did we talk about last time?',
    'what do my other devices know about kyoto', 'can you recall our last chat', 'remember what we talked about?', 'I told you my name earlier',
    'show me my previous conversations',
    '¿te acuerdas de lo que te dije?', 'você lembra o que eu disse?', 'tu te souviens de ce que j\'ai dit ?', 'Erinnerst du dich an gestern?',
    'ti ricordi cosa ti ho detto?', 'ты помнишь, что я говорил?', 'ne demiştim?', 'kamu ingat apa yang saya katakan?', 'bạn có nhớ tôi đã nói gì không?',
    'هل تتذكر ماذا قلت؟', 'क्या तुम्हें याद है मैंने क्या कहा?', '你还记得我说过什么吗', '覚えてる？', '기억해?'
  ]) assert.equal(memoryAsk(q), 'remember', q)
})

test('questions about a device\'s memory: what it lends, whether a model fits', () => {
  for (const q of [
    'how much memory do i lend', "why can't this device run the model?", 'how much RAM does qwen need', 'how do my other devices lend memory',
    'is there enough memory to run this model?', 'out of memory again', '¿cuánta memoria presto?', 'combien de mémoire faut-il ?',
    'wie viel Speicher brauche ich', 'сколько памяти нужно', 'कितनी मेमोरी चाहिए', '内存不足怎么办', 'メモリが足りない', '메모리 부족'
  ]) assert.equal(memoryAsk(q), 'device', q)
})

test('anything else is neither', () => {
  for (const q of [
    'how do i remember names better', 'what is the capital of france', 'when was the last time spain won the cup', 'buy a 64gb phone',
    'write a poem about memories', 'draw a cat', '', 'hi'
  ]) assert.equal(memoryAsk(q), null, q)
  assert.equal(web.memoryAsk, memoryAsk)
})
