// What a chat message asks to be made: a picture, audio, or neither. A text
// model can't make either, so an app can answer such an ask itself (or send
// it to a picture or voice model) instead of letting a text model try.
//
// Plain JavaScript with no dependencies, for Node, Bare and React Native.
// Only asks are caught, never questions about pictures or sound: "draw a
// cat" and "can you make a logo?" are asks; "describe this image", "how do I
// draw a cat?" and "write a song about rain" (lyrics are text) are not. A
// miss only means the model answers as usual, so the patterns stay narrow.

export const MAKE_KINDS = Object.freeze(['image', 'audio'])

// The start of a message, and of each sentence or clause in it, is where an
// ask begins. Longer messages are read only that far.
const MAX_TEXT = 1000
const CLAUSE = /[.!?;:\n,。！？；：，、।؟]+/u

// Word edges that hold in every script: marks (Hindi vowel signs) count as
// part of a word.
const B = '(?<![\\p{L}\\p{M}\\p{N}])'
const E = '(?![\\p{L}\\p{M}\\p{N}])'
const rx = (source) => new RegExp(source, 'u')

// Words that make a clause about code, a prompt or text art: the model
// writes those, so they are never asks for a picture or sound.
const TEXT_WORK = rx(B + '(?:prompts?|ascii|text art|svg|html|css|javascript|typescript|python|java|rust|golang|react|swift|kotlin|c\\+\\+|c#|code|script|function|class|component|api|regex|sql|program|algorithm|mermaid|latex|tikz|plantuml|emoji|tutorial|steps|instructions|lyrics|poem)' + E)

// --- English ---

const EN_LEAD = /^(?:(?:hey|hi|hello|ok|okay|now|so|and|also|then|please|pls|plz|kindly|just|quickly|go ahead and|can you|could you|would you|will you|can u|could u|would u|i want you to|i'd like you to|i would like you to|i need you to|let's|lets|try to|try and)\s+)*/
const EN_IMAGE = rx('^(?:images?|pictures?|pics?|photos?|photographs?|drawings?|paintings?|illustrations?|logos?|icons?|wallpapers?|artworks?|art|portraits?|sketch(?:es)?|stickers?|posters?|banners?|avatars?|memes?|cartoons?|comics?|renders?|renderings?|graphics?|thumbnails?|selfies?|headshots?|mockups?|clip ?art|pixel art|digital art|watercolou?rs?|doodles?)' + E)
const EN_AUDIO = rx('^(?:songs?|music|tunes?|melod(?:y|ies)|beats?|audio|sound effects?|sounds?|voices?|voiceovers?|voice-overs?|jingles?|ringtones?|podcasts?|soundtracks?|recordings?|mp3s?|instrumentals?)' + E)
// Words that can stand between "a" and the thing made ("a cute watercolor
// picture"), unless they make it something else: "a description of this
// image", "do you have a picture".
const EN_NOT_MODIFIER = new Set(('of for about to from in on with by at this that these those it its description descriptions ' +
  'caption captions prompt prompts summary title titles name names list alt text word words poem story essay code script ' +
  'function program website app page article report review plan idea ideas question questions answer table chart ' +
  'you i we they he she me us them have has had is are was were be been do does did know think like love want need see ' +
  'a an the some any my your our his her their how what why when where which who').split(' '))
// After the thing: "a picture frame", "song ideas", "an audio player".
const EN_NOT_AFTER = rx('^(?:frames?|books?|descriptions?|captions?|prompts?|alt|titles?|names?|formats?|sizes?|editors?|viewers?|galler(?:y|ies)|urls?|links?|tags?|credits?|licen[cs]es?|albums?|recognition|classification|classifiers?|detectors?|detection|processing|compression|resolution|quality|search|models?|generators?|lyrics|lists?|playlists?|players?|apps?|websites?|sites?|pages?|ideas?|theory|lessons?|teachers?|recommendations?|reviews?|analysis|chords?|sheets?|genres?|history|charts?|videos?|assistants?|systems?|settings?|levels?|cards?|stores?|shops?|class(?:es)?|courses?|channels?|messages?|chat|calls?|mail|commands?|controls?|drivers?|cables?|quiz(?:zes)?|trivia|projects?|datasets?|pipelines?|parsers?|loaders?|uploaders?|uploads?|resizers?|converters?|compressors?|processors?|filters?|hosting|servers?|apis?|librar(?:y|ies)|tools?|plugins?|extensions?|bots?|engines?|buttons?|sliders?|carousels?|grids?|layouts?|editing|manipulation|decisions?|choices?|advice|judge?ments?|investments?|arguments?|reasoning|mind|logic|strateg(?:y|ies)|plans?)' + E)
// After draw or paint: not a picture. "draw up a plan", "draw a conclusion".
const EN_DRAW_NOT = rx('^(?:up|out|back|on|upon|from|in|into|near|attention|conclusions?|a conclusion|comparisons?|a comparison|parallels?|a parallel|lessons?|lines?|the line|a line|blood|breath|a breath|lots|straws|a blank|money|cards?|a card|inspiration|distinctions?|a distinction|the curtains|a bath|a salary|water|fire|a crowd|crowds|interest|criticism|support|votes?|a random|random|a number|numbers?|a winner|winners?|a name|names?|a diagram|diagrams?|a flowchart|flowcharts?|a chart|charts?|a graph|graphs?|a table|tables?|a tree|trees?|a uml|uml)' + E)
const EN_SKETCH_NOT = rx('^(?:out|up|a plan|plans?|an outline|outlines?|an idea|ideas?|a draft|drafts?|a proposal|a strategy|an approach|a solution|a summary|an overview|a timeline|a roadmap|a schedule|an architecture|a structure|a framework|an algorithm|a schema|a story|a plot)' + E)

const EN_DRAW = /^(draw|paint|sketch|doodle)(?:\s+(?:me|us|for me))?(?:\s+(.*))?$/
const EN_MAKE = /^(make|create|generate|design|produce|render|give|build|craft|whip up|do|compose)(?:\s+(?:me|us|for me|him|her|them))?\s+(.+)$/
const EN_SING = /^(?:sing|hum)(?:\s.*)?$/
const EN_ALOUD = /^(?:read|say|speak)(?:\s+.{1,60}?)?\s+(?:out loud|aloud)$/
const EN_CONVERT = /^(?:convert|turn|change|transform)\s+.{1,60}?\s+(?:to|into)\s+(?:an?\s+)?(.+)$/
const EN_SPEECH = /^(?:speech|spoken (?:word|audio)|voice|audio|an? mp3|mp3)(?:\s|$)/
const EN_TTS = /^(?:text[\s-]to[\s-]speech|tts)(?:\s|$)/
const EN_WANT = /^i(?:'d like|(?:\s+(?:really|just))?\s+(?:want|need|would like|wanna))\s+(?:you to\s+)?(.+)$/
// Only music words go with compose: "compose a song" may well be lyrics.
const COMPOSE_AUDIO = rx('^(?:music|melod(?:y|ies)|tunes?|beats?|soundtracks?|jingles?|instrumentals?)' + E)
// "the" and "my" point at something that exists: "make the logo bigger" is
// an edit, which goes to the model.
const DETERMINER = /^(?:a|an|some|one|two|three|four|five|a few|few|a couple of|couple of|another|new|\d{1,2})\s+/

// The kind of the thing at the start of `rest`, after at most three
// modifier words, or null.
function enThing (rest, verb = '') {
  let text = rest
  const det = DETERMINER.exec(text)
  if (verb === 'do' && !det) return null
  if (det) text = text.slice(det[0].length)
  for (let i = 0; i <= 3; i++) {
    const image = EN_IMAGE.exec(text)
    const audio = !image && EN_AUDIO.exec(text)
    const hit = image || audio
    if (hit) {
      if (EN_NOT_AFTER.test(text.slice(hit[0].length).trim())) return null
      if (verb === 'compose' && !(audio && COMPOSE_AUDIO.test(text))) return null
      return image ? 'image' : 'audio'
    }
    const word = /^([\p{L}\p{N}'-]+)\s+/u.exec(text)
    if (!word || EN_NOT_MODIFIER.has(word[1])) return null
    text = text.slice(word[0].length)
  }
  return null
}

function english (clause) {
  const text = clause.replace(EN_LEAD, '')
  if (!text) return null
  let m = EN_DRAW.exec(text)
  if (m) {
    const object = (m[2] || '').trim()
    if (m[1] === 'sketch' && EN_SKETCH_NOT.test(object)) return null
    if (EN_DRAW_NOT.test(object)) return null
    // "can you draw?" is an ask too: the answer says what this model can do.
    return 'image'
  }
  if (EN_SING.test(text) || EN_ALOUD.test(text) || EN_TTS.test(text)) return 'audio'
  m = EN_CONVERT.exec(text)
  if (m) return EN_SPEECH.test(m[1]) ? 'audio' : enThing(m[1])
  m = EN_MAKE.exec(text)
  if (m) return enThing(m[2], m[1])
  m = EN_WANT.exec(text)
  if (m) return enThing(m[1])
  return null
}

// --- Other languages: the usual ways to ask, at the start of a clause ---

// Words that may stand between the verb and the thing ("crea un bonito
// logo"), unless they turn it into something else: "haz una lista de
// canciones".
const GAP_NOT = new Set(('de del da do das dos di della delle dei des du von vom für fur über uber mit zu zum zur para pour per ' +
  'sobre sur su con avec com en em in im to of for about on with ' +
  'lista liste list listado elenco список название описание текст título titulo titre titel titolo nombre nom name nome ' +
  'descripción descripcion description beschreibung descrizione descrição descricao daftar judul lirik deskripsi ' +
  'на для о об про в с из').split(' '))

const OTHER = [
  // Spanish
  {
    lead: '(?:(?:por favor|puedes|podrías|podrias|me puedes|quiero que|hola|oye)\\s+)*',
    draw: '(?:dibuja|dibújame|dibujame|dibújanos|pinta|píntame|pintame|dibujar|pintar)',
    make: '(?:genera|genérame|generame|crea|créame|creame|haz|hazme|diseña|diséñame|disename|produce|dame|generar|crear|hacer|diseñar)',
    image: '(?:imagen|imágenes|imagenes|foto|fotos|fotografía|fotografia|dibujo|dibujos|ilustración|ilustracion|logo|logotipo|icono|ícono|cuadro|retrato|póster|poster|fondo de pantalla)',
    audio: '(?:canción|cancion|canciones|música|musica|melodía|melodia|audio|voz|sonido|tono de llamada|jingle)',
    sing: '(?:canta|cántame|cantame|cantar)'
  },
  // Portuguese
  {
    lead: '(?:(?:por favor|você pode|voce pode|pode|podes|poderia|quero que você|quero que voce|olá|ola|oi)\\s+)*',
    draw: '(?:desenhe|desenha|desenhe-me|pinte|desenhar)',
    make: '(?:gere|gera|crie|cria|faça|faca|me faça|me faca|me crie|me gere|produza|me dê|me de|gerar|criar|fazer)',
    image: '(?:imagem|imagens|foto|fotos|fotografia|desenho|desenhos|ilustração|ilustracao|logo|logotipo|ícone|icone|retrato|pôster|poster|papel de parede)',
    audio: '(?:música|musica|canção|cancao|áudio|audio|voz|som|melodia|toque|jingle)',
    sing: '(?:cante|canta|cantar)'
  },
  // French
  {
    lead: "(?:(?:s'il te plaît|s'il te plait|s'il vous plaît|s'il vous plait|stp|svp|peux-tu|pourrais-tu|pouvez-vous|tu peux|est-ce que tu peux|je veux que tu|bonjour|salut)\\s+)*",
    draw: '(?:dessine|dessine-moi|dessinez|dessinez-moi|peins|peins-moi|dessiner|peindre)',
    make: '(?:génère|genere|génère-moi|genere-moi|générez|crée|cree|crée-moi|cree-moi|créez|fais|fais-moi|faites|faites-moi|fabrique|conçois|concois|produis|donne-moi|générer|generer|créer|creer|faire)',
    image: "(?:image|images|photo|photos|dessin|dessins|illustration|logo|icône|icone|portrait|affiche|fond d'écran)",
    audio: '(?:chanson|chansons|musique|mélodie|melodie|audio|voix|son|sonnerie|jingle)',
    sing: '(?:chante|chante-moi|chantez|chanter)'
  },
  // German: "zeichne eine Katze", and "kannst du mir ein Bild von ... zeichnen?"
  {
    lead: '(?:(?:bitte|kannst du|könntest du|koenntest du|hallo|hey|mir)\\s+)*',
    draw: '(?:zeichne|male)',
    make: '(?:erstelle|erstell|erzeuge|erzeug|generiere|generier|mach|mache|gestalte|entwirf|produziere|gib mir)',
    image: '(?:bild|bilder|foto|fotos|zeichnung|illustration|logo|icon|symbol|gemälde|porträt|poster|hintergrundbild)',
    audio: '(?:lied|lieder|song|musik|melodie|audio|stimme|klingelton|jingle)',
    sing: '(?:sing|singe)',
    whole: rx('^(?:bitte\\s+)?(?:kannst|könntest|koenntest|würdest|wuerdest) du' + E + '.{0,80}?' + B + '(?:(bild|bilder|foto|zeichnung|logo|icon|gemälde|porträt|poster)|(lied|song|musik|melodie|audio))' + E + '.{0,60}' + B + '(?:zeichnen|malen|erstellen|erzeugen|generieren|machen|gestalten|entwerfen|komponieren|singen)$')
  },
  // Italian
  {
    lead: '(?:(?:per favore|puoi|potresti|mi puoi|voglio che tu|ciao)\\s+)*',
    draw: '(?:disegna|disegnami|dipingi|dipingimi|disegnare|dipingere)',
    make: '(?:genera|generami|crea|creami|fai|fammi|progetta|produci|dammi|generare|creare|fare)',
    image: "(?:un'immagine|immagine|immagini|foto|disegno|disegni|un'illustrazione|illustrazione|logo|un'icona|icona|ritratto|poster|sfondo)",
    audio: '(?:canzone|canzoni|musica|melodia|audio|voce|suono|suoneria|jingle)',
    sing: '(?:canta|cantami|cantare)'
  },
  // Russian
  {
    lead: '(?:(?:пожалуйста|можешь|можете|мог бы ты|не мог бы ты|привет)\\s+)*',
    draw: '(?:нарисуй|нарисуйте|изобрази|изобразите|нарисовать)',
    make: '(?:сгенерируй|сгенерируйте|создай|создайте|сделай|сделайте|дай|дайте|сгенерировать|создать|сделать)',
    image: '(?:изображение|изображения|картинку|картинки|картинка|фото|фотографию|фотку|рисунок|иллюстрацию|логотип|иконку|значок|портрет|постер|обои)',
    audio: '(?:песню|песня|музыку|музыка|мелодию|аудио|голос|рингтон|джингл)',
    sing: '(?:спой|спойте|спеть)'
  },
  // Turkish: the thing first, then the verb: "bir kedi çiz", "resim oluştur"
  {
    lead: '(?:(?:lütfen|lutfen|bana)\\s+)*',
    last: true,
    draw: '(?:çiz|çizer misin|çizebilir misin|çizin)',
    make: '(?:oluştur|olustur|oluşturur musun|üret|uret|yap|yapar mısın|yapabilir misin|tasarla|tasarlar mısın)',
    image: '(?:resim|resmi|resmini|görsel|görseli|gorsel|fotoğraf|fotoğrafı|fotograf|foto|logo|logosu|ikon|çizim|illüstrasyon)',
    audio: '(?:şarkı|şarkısı|sarki|müzik|muzik|melodi|zil sesi)',
    sing: '(?:şarkı söyle|sarki soyle)'
  },
  // Indonesian and Malay
  {
    lead: '(?:(?:tolong|bisakah kamu|bisa|bisakah anda|coba|mohon)\\s+)*',
    draw: '(?:lukis|lukiskan|lukislah)',
    make: '(?:buatkan|buat|bikin|bikinin|hasilkan|ciptakan|rancang|rancangkan|desainkan)',
    image: '(?:gambar|foto|logo|ikon|lukisan|ilustrasi|poster|wallpaper)',
    audio: '(?:lagu|musik|audio|melodi|nada dering|jingle)',
    sing: '(?:nyanyikan|nyanyikanlah|bernyanyilah)'
  },
  // Vietnamese
  {
    lead: '(?:(?:hãy|làm ơn|bạn có thể|bạn hãy|giúp tôi|cho tôi)\\s+)*',
    draw: '(?:vẽ)',
    make: '(?:tạo ra|tạo|thiết kế|sinh)',
    image: '(?:hình ảnh|hình|ảnh|bức tranh|tranh|logo|biểu tượng|hình nền|chân dung)',
    audio: '(?:bài hát|bản nhạc|nhạc|giọng nói|giai điệu)',
    sing: '(?:hát)'
  },
  // Arabic
  {
    lead: '(?:(?:من فضلك|لو سمحت|هل يمكنك|ممكن|أريدك أن|اريدك ان)\\s+)*',
    draw: '(?:ارسم|ارسمي|ارسملي|إرسم|أرسم)',
    make: '(?:أنشئ|انشئ|إنشئ|اصنع|إصنع|ولد|ولّد|صمم|اعمل|اعملي|أعطني|اعطني)',
    image: '(?:صورة|صور|رسمة|رسمه|شعار|لوجو|أيقونة|ايقونة|لوحة|خلفية)',
    audio: '(?:أغنية|اغنية|أغاني|موسيقى|مقطع صوتي|لحن|نغمة)',
    sing: '(?:غن|غني|غنّي)'
  },
  // Hindi: the verb comes last: "बिल्ली का चित्र बनाओ"
  {
    lead: '(?:(?:कृपया|प्लीज़|प्लीज)\\s+)*',
    last: true,
    draw: '(?:ड्रॉ करो|ड्रा करो|ड्रॉ कीजिए|ड्रॉ करें)',
    make: '(?:बनाओ|बनाइए|बनाएं|बनाएँ|बना दो|बना दीजिए|बना दें|खींचो|जनरेट करो|जनरेट कीजिए|तैयार करो)',
    image: '(?:चित्र|तस्वीर|फोटो|फ़ोटो|इमेज|छवि|लोगो|पेंटिंग|आइकन|पोस्टर)',
    audio: '(?:गाना|गीत|संगीत|म्यूज़िक|म्यूजिक|ऑडियो|धुन)',
    sing: '(?:गाना गाओ|गाना सुनाओ|गाओ|गा दो)'
  }
]

// Questions, which are about pictures or sound, never asks for them.
const QUESTION = rx('^(?:cómo|como|qué|que|por qué|porque|comment|pourquoi|quoi|wie|was|warum|come|perché|cosa|как|что|почему|зачем|nasıl|nasil|neden|bagaimana|apa|kenapa|mengapa|làm sao|thế nào|tại sao|كيف|ماذا|لماذا|कैसे|क्या|क्यों)' + E)
const QUESTION_INSIDE = rx(B + '(?:nasıl|nasil|nedir|कैसे|क्या|bagaimana|làm sao|thế nào)' + E)

// The verb, then at most three words that are not GAP_NOT, then the thing.
function verbThenThing (text, lang) {
  const m = rx('^' + lang.make + '\\s+((?:[^\\s]+\\s+){0,3}?)(?:(' + lang.image + ')|(' + lang.audio + '))' + E).exec(text)
  if (!m) return null
  if (m[1].split(/\s+/).some((w) => GAP_NOT.has(w))) return null
  return m[2] ? 'image' : 'audio'
}

function other (clause) {
  if (QUESTION.test(clause)) return null
  for (const lang of OTHER) {
    if (lang.whole) {
      const m = lang.whole.exec(clause)
      if (m) return m[1] ? 'image' : 'audio'
    }
    const text = clause.replace(rx('^' + lang.lead), '')
    if (lang.last) {
      if (QUESTION_INSIDE.test(text)) continue
      if (rx('^' + lang.sing + E).test(text) || rx(B + lang.sing + '$').test(text)) return 'audio'
      const thing = rx(B + '(?:(' + lang.image + ')|(' + lang.audio + '))' + E + '.{0,40}?' + B + lang.make + '$').exec(text)
      if (thing) return thing[1] ? 'image' : 'audio'
      if (rx(B + lang.draw + '$').test(text)) return 'image'
      continue
    }
    if (rx('^' + lang.sing + E).test(text)) return 'audio'
    if (rx('^' + lang.draw + E).test(text)) return 'image'
    const kind = verbThenThing(text, lang)
    if (kind) return kind
  }
  return null
}

// --- Chinese, Japanese, Korean: no spaces between words ---

const ZH_LEAD = '^(?:请|請|帮我|幫我|给我|給我|你能|你可以|可以|能不能|能|麻烦|麻煩)*'
const ZH_IMAGE = '(?:图片|圖片|图像|圖像|照片|插画|插畫|插图|插圖|头像|頭像|壁纸|壁紙|标志|標誌|图标|圖標|logo|海报|海報|画像|畫像|[张張幅][图圖画畫])'
const ZH_AUDIO = '(?:歌曲|[首支]歌|音乐|音樂|音频|音頻|语音|語音|旋律|铃声|鈴聲)'
const ZH_DRAW = rx(ZH_LEAD + '[画畫](?:一|个|個|只|隻|张|張|幅|出|下|条|條|朵|位|座|棵|匹|头|頭)')
const ZH_MAKE = rx(ZH_LEAD + '(?:生成|创建|創建|创作|創作|制作|製作|做|设计|設計|画|畫|来|來)[^，。？！,.?!]{0,12}?(?:(' + ZH_IMAGE + ')|(' + ZH_AUDIO + '))')
const ZH_SING = rx(ZH_LEAD + '唱(?:一首|首|一下|个|個)')
const ZH_NOT = /(?:怎么|怎麼|如何|什么|什麼|为什么|為什麼|吗|嗎|描述|解释|解釋|识别|識別|画家|畫家|动画|動畫|计画|計畫|歌词|歌詞|代码|代碼|提示词|提示詞|报告|報告|文章|总结|總結|列表|清单|清單|表格|计划|計劃|网站|網站|故事|诗|詩|名字|标题|標題)/

const JA_IMAGE = '(?:絵|画像|イラスト|写真|ロゴ|アイコン|壁紙|ポスター|似顔絵)'
const JA_AUDIO = '(?:曲|歌|音楽|音声|メロディー?|BGM|bgm|着信音)'
const JA_VERB = '(?:描いて|かいて|描け|生成して|作って|つくって|作成して|作れ|デザインして|作曲して)'
const JA_MAKE = rx('(?:(' + JA_IMAGE + ')|(' + JA_AUDIO + '))(?:[をがはも][^。？！?!]{0,8}?|\\s?)' + JA_VERB)
const JA_SING = /(?:歌って|うたって)(?:ください|ほしい|欲しい|くれ|$)/
const JA_NOT = /(?:方法|どうやって|やり方|仕方|には|とは|説明|何|なに|ですか|歌詞|コード|プロンプト)/

const KO_IMAGE = '(?:이미지|그림|사진|로고|아이콘|일러스트|배경화면|포스터|초상화)'
const KO_AUDIO = '(?:노래|음악|곡|오디오|음성|멜로디|벨소리)'
const KO_VERB = '(?:생성해|만들어|디자인해|제작해|작곡해)'
const KO_MAKE = rx('(?:(' + KO_IMAGE + ')|(' + KO_AUDIO + '))(?:[을를이가은는도]?\\s?(?:하나\\s?|좀\\s?)?)' + KO_VERB)
const KO_DRAW = /그려\s?(?:줘|주세요|줄래|줄 수 있어|봐)/
const KO_SING = /불러\s?(?:줘|주세요|줄래)/
const KO_NOT = /(?:어떻게|방법|뭐야|무엇|설명|가사|코드|프롬프트)/

function cjk (text) {
  if (!/[぀-ヿ㐀-鿿가-힯]/.test(text)) return null
  for (const clause of text.split(CLAUSE)) {
    const c = clause.trim()
    if (!c) continue
    if (!ZH_NOT.test(c)) {
      const m = ZH_MAKE.exec(c)
      if (m) return m[1] ? 'image' : 'audio'
      if (ZH_DRAW.test(c)) return 'image'
      if (ZH_SING.test(c)) return 'audio'
    }
    if (!JA_NOT.test(c)) {
      const m = JA_MAKE.exec(c)
      if (m) return m[1] ? 'image' : 'audio'
      if (JA_SING.test(c)) return 'audio'
    }
    if (!KO_NOT.test(c)) {
      const m = KO_MAKE.exec(c)
      if (m) return m[1] ? 'image' : 'audio'
      if (KO_DRAW.test(c)) return 'image'
      if (KO_SING.test(c)) return 'audio'
    }
  }
  return null
}

function normalize (text) {
  return String(text ?? '').slice(0, MAX_TEXT).normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[‘’`´]/g, "'").replace(/[“”«»„]/g, '"').replace(/[ \t\u00a0]+/g, ' ')
}

/**
 * What a chat message asks to be made.
 * @param {string} text The person's message.
 * @returns {'image' | 'audio' | null} 'image' for a picture (a drawing,
 *   photo, logo...), 'audio' for sound (a song, music, a voice, reading
 *   aloud), null for anything else, questions about pictures and sound
 *   included.
 */
export function askedToMake (text) {
  const all = normalize(text)
  if (!all.trim()) return null
  const asian = cjk(all)
  if (asian) return asian
  for (const raw of all.split(CLAUSE)) {
    const clause = raw.trim().replace(/^["'()[\]*_¿¡\s-]+|["'()[\]*_\s-]+$/g, '')
    if (!clause || TEXT_WORK.test(clause)) continue
    const kind = english(clause) || other(clause)
    if (kind) return kind
  }
  return null
}

// --- What to make ---

// The words of an ask that are the ask itself, in English: "can you draw",
// "generate an image of", "make me a picture of".
const ASK_HEAD = /^(?:(?:hey|hi|hello|ok|okay|please|pls|kindly|just|can you|could you|would you|will you|can u|i want you to|i'd like you to|i need you to|let's)\s+)*(?:(?:draw|paint|sketch|doodle|make|create|generate|design|produce|render|give|build|craft|do)\s+(?:me\s+|us\s+|for me\s+)?)?(?:(?:(?:a|an|some|one|the|\d+)\s+)?(?:(?:picture|image|photo|photograph|drawing|painting|illustration|render|rendering|artwork|pic)s?\s+(?:of|showing|with|that shows)\s+))?/i
const I_WANT_HEAD = /^i(?:'d like|(?:\s+(?:really|just))?\s+(?:want|need|would like|wanna))\s+(?:you to\s+)?(?:(?:(?:a|an|some)\s+)?(?:picture|image|photo|drawing|painting|illustration)s?\s+of\s+)?/i

/**
 * What to draw, from an ask for a picture: the person's words without the
 * ask. "Draw a cat in the snow" gives "a cat in the snow"; "generate an
 * image of a sunset" gives "a sunset"; "create a logo for my bakery" keeps
 * "a logo for my bakery". Asks in other languages are given whole.
 * @param {string} text
 * @returns {string}
 */
export function picturePrompt (text) {
  const raw = String(text ?? '').slice(0, MAX_TEXT).replace(/\s+/g, ' ').trim()
  let s = raw.replace(/[?!.]+$/, '').trim()
  // From the clause that asks, when the message starts with something else.
  const clauses = s.split(/(?<=[.!?;])\s+|,\s+(?=(?:can you|could you|please|draw|paint|sketch|make|create|generate|design)\b)/i)
  const asking = clauses.find((c) => askedToMake(c) === 'image')
  if (asking) s = asking.replace(/[?!.]+$/, '').trim()
  const cut = s.replace(I_WANT_HEAD, '').replace(ASK_HEAD, '').replace(/\s+please$/i, '').trim()
  return (cut.length >= 2 ? cut : s).slice(0, 500)
}

// Music, as against speech: a song, a tune, a beat. A voice model can
// read words aloud; it cannot make music.
const MUSIC = rx(B + '(?:songs?|music|tunes?|melod(?:y|ies)|beats?|jingles?|ringtones?|soundtracks?|instrumentals?|sing|hum|canci[oó]n|m[uú]sica|chanson|musique|lied|musik|canzone|песн\\p{L}*|музык\\p{L}*|şarkı|müzik|lagu|musik|bài hát|nhạc|أغنية|موسيقى|गाना|गीत|संगीत)' + E + '|[歌曲音乐旋律唱]|노래|음악|曲を|歌って')

/**
 * Which audio an ask is for: 'music' (a song, a tune) or 'speech' (reading
 * words aloud, a voice).
 * @param {string} text An ask askedToMake says is 'audio'.
 * @returns {'speech' | 'music'}
 */
export function audioKind (text) {
  return MUSIC.test(normalize(text)) ? 'music' : 'speech'
}

/**
 * The words an ask for speech wants read aloud, when it gives them: after a
 * colon, in quotes, or after "say". null when it means what came before
 * ("read this aloud", "turn that into audio").
 * @param {string} text
 * @returns {string | null}
 */
export function speechText (text) {
  const raw = String(text ?? '').slice(0, 20000).trim()
  const colon = /^[^:\n]{0,80}?(?:aloud|out loud|audio|speech|voice|mp3|read|say|speak)[^:\n]{0,40}:\s*([\s\S]+)$/i.exec(raw)
  if (colon && colon[1].trim()) return colon[1].trim()
  const quoted = /["“«]([^"”»]{2,})["”»]/.exec(raw)
  if (quoted) return quoted[1].trim()
  const say = /^(?:please\s+)?(?:say|read)\s+(?!(?:this|that|it|these|those|the (?:above|text|answer|last|previous)\b|out\b|aloud\b))([\s\S]{2,}?)\s+(?:out loud|aloud)[.!]?$/i.exec(raw)
  if (say) return say[1].trim()
  return null
}
