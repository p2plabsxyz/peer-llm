// Made by `npm run words` from the "make" lists in lib/words/*.json.
// Do not change it here: change the JSON and run that again.
//
// A list is the alternatives of a pattern, every word escaped, to go in
// (?:...) of a regular expression; a set is the words as they are.

export const GAP_NOT = Object.freeze(['von', 'vom', 'für', 'fur', 'über', 'uber', 'mit', 'zu', 'zum', 'zur', 'in', 'im', 'titel', 'beschreibung', 'to', 'of', 'for', 'about', 'on', 'with', 'list', 'name', 'de', 'del', 'para', 'sobre', 'con', 'en', 'lista', 'listado', 'título', 'titulo', 'nombre', 'descripción', 'descripcion', 'des', 'du', 'pour', 'sur', 'avec', 'liste', 'titre', 'nom', 'description', 'daftar', 'judul', 'lirik', 'deskripsi', 'di', 'della', 'delle', 'dei', 'per', 'su', 'elenco', 'titolo', 'descrizione', 'da', 'do', 'das', 'dos', 'com', 'em', 'nome', 'descrição', 'descricao', 'список', 'название', 'описание', 'текст', 'на', 'для', 'о', 'об', 'про', 'в', 'с', 'из'])
export const MUSIC = Object.freeze({ spaced: 'أغنية|موسيقى|l(?:ied|agu)|m(?:usi(?:k|c(?:|a)|que)|elod(?:y|ies)|úsica|üzik)|s(?:o(?:ngs?|undtracks?)|ing)|tunes?|b(?:eats?|ài hát)|jingles?|ringtones?|instrumentals?|hum|c(?:an(?:ci(?:on|ón)|zone)|hanson)|ग(?:ाना|ीत)|संगीत|песн\\p{L}*|музык\\p{L}*|şarkı|nhạc', unspaced: '曲を?|歌(?:って)?|노래|음악|音|乐|旋|律|唱' })
export const ar = Object.freeze({
  draw: 'ارسم(?:|ي|لي)|إرسم|أرسم',
  make: 'أ(?:نشئ|عطني)|ا(?:نشئ|صنع|ع(?:مل(?:|ي)|طني))|إ(?:نشئ|صنع)|ول(?:د|ّد)|صمم',
  image: 'صورة?|رسم(?:ة|ه)|شعار|لو(?:جو|حة)|أيقونة|ايقونة|خلفية',
  audio: 'أغ(?:نية|اني)|اغنية|م(?:وسيقى|قطع صوتي)|لحن|نغمة',
  sing: 'غن(?:|ي|ّي)'
})
export const de = Object.freeze({
  draw: 'zeichne|male',
  make: 'e(?:r(?:stelle?|zeuge?)|ntwirf)|g(?:e(?:neriere?|stalte)|ib mir)|mach(?:|e)|produziere',
  image: 'bild(?:|er)|foto(?:|s)|zeichnung|i(?:llustration|con)|logo|symbol|gemälde|po(?:rträt|ster)|hintergrundbild',
  audio: 'lied(?:|er)|s(?:ong|timme)|m(?:usik|elodie)|audio|klingelton|jingle',
  sing: 'sing(?:|e)'
})
export const en = Object.freeze({
  textWork: 'p(?:ro(?:mpts?|gram)|ython|lantuml|oem)|a(?:scii|pi|lgorithm)|t(?:ext art|ypescript|ikz|utorial)|s(?:vg|wift|cript|ql|teps)|html|c(?:ss|\\+\\+|#|o(?:de|mponent)|lass)|java(?:script)?|r(?:ust|e(?:act|gex))|golang|kotlin|function|mermaid|l(?:atex|yrics)|emoji|instructions',
  draw: 'd(?:raw|oodle)|paint|sketch',
  make: 'make|c(?:r(?:eate|aft)|ompose)|g(?:enerate|ive)|d(?:esign|o)|produce|render|build|whip up',
  image: 'i(?:mages?|llustrations?|cons?)|p(?:i(?:c(?:tures?|s|)|xel art)|hoto(?:s||graphs?)|aintings?|o(?:rtraits?|sters?))|d(?:rawings?|igital art|oodles?)|logos?|wa(?:llpapers?|tercolo(?:urs?|rs?))|a(?:rt(?:works?)?|vatars?)|s(?:ketch(?:es)?|tickers?|elfies?)|banners?|m(?:emes?|ockups?)|c(?:artoons?|omics?|lip(?: art|art))|render(?:s||ings?)|graphics?|thumbnails?|headshots?',
  audio: 'so(?:ngs?|und(?: effects?|s||tracks?))|m(?:usic|elod(?:y|ies)|p3s?)|tunes?|beats?|audio|voice(?:s||overs?|-overs?)|jingles?|r(?:ingtones?|ecordings?)|podcasts?|instrumentals?',
  sing: 'sing|hum',
  notModifier: Object.freeze(['of', 'for', 'about', 'to', 'from', 'in', 'on', 'with', 'by', 'at', 'this', 'that', 'these', 'those', 'it', 'its', 'description', 'descriptions', 'caption', 'captions', 'prompt', 'prompts', 'summary', 'title', 'titles', 'name', 'names', 'list', 'alt', 'text', 'word', 'words', 'poem', 'story', 'essay', 'code', 'script', 'function', 'program', 'website', 'app', 'page', 'article', 'report', 'review', 'plan', 'idea', 'ideas', 'question', 'questions', 'answer', 'table', 'chart', 'you', 'i', 'we', 'they', 'he', 'she', 'me', 'us', 'them', 'have', 'has', 'had', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'know', 'think', 'like', 'love', 'want', 'need', 'see', 'a', 'an', 'the', 'some', 'any', 'my', 'your', 'our', 'his', 'her', 'their', 'how', 'what', 'why', 'when', 'where', 'which', 'who']),
  notAfter: 'f(?:rames?|ormats?|ilters?)|b(?:o(?:oks?|ts?)|uttons?)|d(?:e(?:scriptions?|tect(?:ors?|ion)|cisions?)|rivers?|atasets?)|c(?:a(?:ptions?|r(?:ds?|ousels?)|lls?|bles?)|redits?|lass(?:ifi(?:cation|ers?)|es|)|o(?:m(?:press(?:ion|ors?)|mands?)|urses?|n(?:trols?|verters?))|h(?:o(?:rds?|ices?)|a(?:rts?|nnels?|t)))|p(?:ro(?:mpts?|cess(?:ing|ors?)|jects?)|l(?:a(?:y(?:lists?|ers?)|ns?)|ugins?)|a(?:ges?|rsers?)|ipelines?)|a(?:l(?:t|bums?)|p(?:ps?|is?)|nalysis|ssistants?|dvice|rguments?)|t(?:itles?|ags?|heory|eachers?|rivia|ools?)|names?|s(?:i(?:zes?|tes?)|e(?:arch|ttings?|rvers?)|h(?:eets?|ops?)|ystems?|t(?:ores?|rateg(?:y|ies))|liders?)|e(?:dit(?:ors?|ing)|xtensions?|ngines?)|vi(?:ewers?|deos?)|g(?:aller(?:y|ies)|en(?:erators?|res?)|rids?)|u(?:rls?|pload(?:ers?|s|))|l(?:i(?:nks?|cen(?:ces?|ses?)|sts?|brar(?:y|ies))|yrics|e(?:ssons?|vels?)|o(?:aders?|gic)|ayouts?)|re(?:co(?:gnition|mmendations?)|s(?:olution|izers?)|views?|asoning)|qu(?:ality|iz(?:zes)?)|m(?:odels?|essages?|a(?:il|nipulation)|ind)|websites?|i(?:deas?|nvestments?)|h(?:istory|osting)|judg(?:ements?|ments?)',
  drawNot: 'u(?:p(?:|on)|ml)|o(?:ut|n)|b(?:ack|lood|reath)|f(?:rom|ire|lowcharts?)|in(?:|t(?:o|erest)|spiration)|n(?:ear|umbers?|ames?)|a(?:ttention| (?:c(?:o(?:nclusion|mparison)|ard|rowd|hart)|parallel|line|b(?:reath|lank|ath)|di(?:stinction|agram)|salary|random|n(?:umber|ame)|winner|flowchart|graph|t(?:able|ree)|uml))|c(?:o(?:nclusions?|mparisons?)|ards?|r(?:owds|iticism)|harts?)|parallels?|l(?:essons?|ines?|ots)|t(?:he (?:line|curtains)|ables?|rees?)|s(?:traws|upport)|money|di(?:stinctions?|agrams?)|w(?:ater|inners?)|votes?|random|graphs?',
  sketchNot: 'out(?:|lines?)|up|a(?: (?:p(?:l(?:an|ot)|roposal)|draft|s(?:t(?:r(?:ategy|ucture)|ory)|olution|ummary|che(?:dule|ma))|timeline|roadmap|framework)|n (?:o(?:utline|verview)|idea|a(?:pproach|rchitecture|lgorithm)))|plans?|ideas?|drafts?',
  speech: 'sp(?:eech|oken (?:word|audio))|voice|a(?:udio|n mp3| mp3)|mp3',
  composeAudio: 'm(?:usic|elod(?:y|ies))|tunes?|beats?|soundtracks?|jingles?|instrumentals?'
})
export const es = Object.freeze({
  draw: 'dib(?:uja(?:|me|r)|úja(?:me|nos))|p(?:inta(?:|me|r)|íntame)',
  make: 'gen(?:era(?:|me|r)|érame)|cr(?:ea(?:|me|r)|éame)|ha(?:z(?:|me)|cer)|d(?:is(?:e(?:ña(?:|r)|name)|éñame)|ame)|produce',
  image: 'i(?:m(?:agen(?:|es)|ágenes)|lustraci(?:ón|on)|cono)|fo(?:to(?:|s|graf(?:ía|ia))|ndo de pantalla)|dibujo(?:|s)|logo(?:|tipo)|ícono|cuadro|retrato|p(?:óster|oster)',
  audio: 'canci(?:ón|on(?:|es))|m(?:úsica|usica|elod(?:ía|ia))|audio|voz|sonido|tono de llamada|jingle',
  sing: 'c(?:anta(?:|me|r)|ántame)'
})
export const fr = Object.freeze({
  draw: 'dessine(?:|-moi|z(?:|-moi)|r)|pein(?:s(?:|-moi)|dre)',
  make: 'g(?:én(?:ère(?:|-moi)|ére(?:z|r))|enere(?:|-moi|r))|c(?:r(?:ée(?:|-moi|z|r)|ee(?:|-moi|r))|on(?:çois|cois))|fa(?:i(?:s(?:|-moi)|tes(?:|-moi)|re)|brique)|produis|donne-moi',
  image: 'i(?:mage(?:|s)|llustration|c(?:ône|one))|p(?:hoto(?:|s)|ortrait)|dessin(?:|s)|logo|affiche|fond d\'écran',
  audio: 'chanson(?:|s)|m(?:usique|élodie|elodie)|audio|voix|son(?:|nerie)|jingle',
  sing: 'chante(?:|-moi|z|r)'
})
export const hi = Object.freeze({
  draw: 'ड्र(?:ॉ क(?:र(?:ो|ें)|ीजिए)|ा करो)',
  make: 'बना(?:ओ|इए|ए(?:ं|ँ)| द(?:ो|ीजिए|ें))|खींचो|जनरेट क(?:रो|ीजिए)|तैयार करो',
  image: 'चित्र|तस्वीर|फ(?:ोटो|़ोटो)|इमेज|छवि|लोगो|प(?:ेंटिंग|ोस्टर)|आइकन',
  audio: 'ग(?:ाना|ीत)|संगीत|म्यूज(?:़िक|िक)|ऑडियो|धुन',
  sing: 'गा(?:ना (?:गाओ|सुनाओ)|ओ| दो)'
})
export const id = Object.freeze({
  draw: 'lukis(?:|kan|lah)',
  make: 'b(?:uat(?:kan)?|ikin(?:|in))|hasilkan|ciptakan|rancang(?:|kan)|desainkan',
  image: 'gambar|foto|l(?:ogo|ukisan)|i(?:kon|lustrasi)|poster|wallpaper',
  audio: 'lagu|m(?:usik|elodi)|audio|nada dering|jingle',
  sing: 'nyanyikan(?:|lah)|bernyanyilah'
})
export const it = Object.freeze({
  draw: 'di(?:segna(?:|mi|re)|ping(?:i(?:|mi)|ere))',
  make: 'genera(?:|mi|re)|crea(?:|mi|re)|fa(?:i|mmi|re)|pro(?:getta|duci)|dammi',
  image: 'un\'i(?:mmagine|llustrazione|cona)|i(?:mmagin(?:e|i)|llustrazione|cona)|foto|disegn(?:o|i)|logo|ritratto|poster|sfondo',
  audio: 'canzon(?:e|i)|m(?:usica|elodia)|audio|voce|suon(?:o|eria)|jingle',
  sing: 'canta(?:|mi|re)'
})
export const ja = Object.freeze({
  make: '描(?:いて|け)|かいて|生成して|作(?:って|成して|れ|曲して)|つくって|デザインして',
  image: '絵|画像|イラスト|写真|ロゴ|アイコン|壁紙|ポスター|似顔絵',
  audio: '曲|歌|音(?:楽|声)|メロディー?|bgm|着信音',
  notAsk: '方法|どうやって|やり方|仕方|には|とは|説明|何|なに|ですか|歌詞|コード|プロンプト'
})
export const ko = Object.freeze({
  make: '생성해|만들어|디자인해|제작해|작곡해',
  image: '이미지|그림|사진|로고|아이콘|일러스트|배경화면|포스터|초상화',
  audio: '노래|음(?:악|성)|곡|오디오|멜로디|벨소리',
  notAsk: '어떻게|방법|뭐야|무엇|설명|가사|코드|프롬프트'
})
export const pt = Object.freeze({
  draw: 'desenh(?:e(?:|-me)|a(?:|r))|pinte',
  make: 'ger(?:e|a(?:|r))|cri(?:e|a(?:|r))|fa(?:ça|ca|zer)|me (?:fa(?:ça|ca)|crie|gere|d(?:ê|e))|produza',
  image: 'i(?:mage(?:m|ns)|lustra(?:ção|cao)|cone)|foto(?:|s|grafia)|desenho(?:|s)|logo(?:|tipo)|ícone|retrato|p(?:ôster|oster|apel de parede)',
  audio: 'm(?:úsica|usica|elodia)|can(?:ção|cao)|áudio|audio|voz|som|toque|jingle',
  sing: 'cant(?:e|a(?:|r))'
})
export const ru = Object.freeze({
  draw: 'нарис(?:уй(?:|те)|овать)|изобрази(?:|те)',
  make: 'с(?:генерир(?:уй(?:|те)|овать)|озда(?:й(?:|те)|ть)|дела(?:й(?:|те)|ть))|дай(?:|те)',
  image: 'и(?:зображени(?:е|я)|ллюстрацию|конку)|картинк(?:у|и|а)|фот(?:о(?:|графию)|ку)|рисунок|логотип|значок|по(?:ртрет|стер)|обои',
  audio: 'песн(?:ю|я)|м(?:узык(?:у|а)|елодию)|аудио|голос|рингтон|джингл',
  sing: 'сп(?:ой(?:|те)|еть)'
})
export const tr = Object.freeze({
  draw: 'çiz(?:|e(?:r misin|bilir misin)|in)',
  make: 'olu(?:ştur(?:|ur musun)|stur)|üret|uret|yap(?:|a(?:r mısın|bilir misin))|tasarla(?:|r mısın)',
  image: 'res(?:im|mi(?:|ni))|g(?:örsel(?:|i)|orsel)|foto(?:ğraf(?:|ı)|graf|)|logo(?:|su)|i(?:kon|llüstrasyon)|çizim',
  audio: 'şarkı(?:|sı)|sarki|m(?:üzik|uzik|elodi)|zil sesi',
  sing: 'şarkı söyle|sarki soyle'
})
export const vi = Object.freeze({
  draw: 'vẽ',
  make: 't(?:ạo(?: ra)?|hiết kế)|sinh',
  image: 'hình(?: ảnh|| nền)|ảnh|b(?:ức tranh|iểu tượng)|tranh|logo|chân dung',
  audio: 'b(?:ài hát|ản nhạc)|nhạc|gi(?:ọng nói|ai điệu)',
  sing: 'hát'
})
export const zh = Object.freeze({
  make: '生成|创(?:建|作)|創(?:建|作)|制作|製作|做|设计|設計|画|畫|来|來',
  image: '图(?:片|像|标)|圖(?:片|像|標)|照片|插(?:画|畫|图|圖)|头像|頭像|壁(?:纸|紙)|标志|標誌|logo|海(?:报|報)|画像|畫像|张(?:图|圖|画|畫)|張(?:图|圖|画|畫)|幅(?:图|圖|画|畫)',
  audio: '歌曲|首歌|支歌|音(?:乐|樂|频|頻)|语音|語音|旋律|铃声|鈴聲',
  notAsk: '怎(?:么|麼)|如何|什(?:么|麼)|为什么|為什麼|吗|嗎|描述|解(?:释|釋)|识别|識別|画家|畫家|动画|動畫|计(?:画|划)|計(?:畫|劃)|歌(?:词|詞)|代(?:码|碼)|提示(?:词|詞)|报告|報告|文章|总结|總結|列表|清(?:单|單)|表格|网站|網站|故事|诗|詩|名字|标题|標題'
})
