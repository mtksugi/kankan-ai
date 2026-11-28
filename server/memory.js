import { createHash } from 'node:crypto';

// Learning is local. Only user-authored prose is passed here, never assistant
// turns, fetched articles, image contents or the separate quote field.
const subject = /^(?:(?:ちなみに|実は|そもそも|あと|普段)[、,\s]*)?(?:僕|ぼく|ボク|私|わたし|自分|俺|おれ)(?:自身)?(?:は|ってさ?[、,]?|の(?:趣味|好み|仕事|専門)は)\s*/u;
const enduring = /(?:好き|苦手|得意|不得意|下手|専門|趣味|日課|嫌い|興味がある|関心がある|を好む|を好んでいる|が落ち着く|を大切にしている|を大事にしている|を重視している|を使っている|に住んでいる|で働いている|仕事をしている)(?:じゃない|ではない)?(?:なんです|です|なんだ|だよ|だ|かな|なんだよね|なんだよ|だと思う)?$/u;
const quotes = /```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)|^[ \t]*>[^\n]*|「[^」]*(?:」|$)|『[^』]*(?:』|$)|“[^”]*(?:”|$)|"[^"\n]*(?:"|$)|https?:\/\/[^\s「」]+/gmu;
const interest = /(?:[?？]|教えて|聞きたい|知りたい|読んでみたい|調べたい|考えたい|考えてみたい|どう考え|どう捉え|どう見る|掘り下げ|深掘り|気になる)/u;
const topicCue = /について|に関して|の(?:観点|視点|立場|切り口|考え方|話)|(?:から|で)(?:見[るれた]|考え)|と(?:結びつけ|つなげ)|(?:を|も)(?:少し|もう少し)?(?:掘り下げ|深掘り|知りたい|聞きたい)|(?:なら|では)(?=どう|どんな|どういう)|って(?=何|どう|どんな)/gu;
const segmenter = new Intl.Segmenter('ja', { granularity: 'word' });
const generic = /^(?:それ|これ|あれ|こと|もの|話|ところ|点|自分|相手|人間|今回|別|他|私|僕|みんな|出来事|質問|意見|こちら|記事|問題|内容|方法|考え方|回答|テーマ)$/u;
const topicPart = /^[\p{Script=Han}\p{Script=Katakana}ー\p{Script=Latin}\p{Number}+#]+$/u;

function key(kind, identity) {
  const normalized = identity.normalize('NFKC').toLowerCase().replace(/[\s、,.。]/g, '');
  return kind + '-' + createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}

function topics(sentence) {
  if (!interest.test(sentence)) return [];
  const result = new Set();
  for (const cue of sentence.matchAll(topicCue)) {
    const prefix = sentence.slice(0, cue.index).trimEnd();
    // ICU word boundaries keep compound nouns intact and stop at particles.
    const parts = [];
    for (const { segment } of Array.from(segmenter.segment(prefix)).reverse()) {
      if (!topicPart.test(segment)) break;
      parts.unshift(segment);
      if (parts.join('').length > 32) break;
    }
    const topic = parts.join('');
    if (topic.length >= 2 && topic.length <= 32 && !generic.test(topic)) result.add(topic);
  }
  return result;
}

function updateMemory(db, id, text, kind, source) {
  const row = db.prepare('SELECT sources,suppressed FROM memories WHERE id=?').get(id);
  if (row?.suppressed) return;
  const sources = row ? JSON.parse(row.sources) : [];
  if (!sources.some(ref => ref.themeId === source.themeId && ref.messageId === source.messageId)) {
    sources.push(source);
  }
  // An automatic observation may refresh provenance, never a hand-edited label.
  db.prepare(`INSERT INTO memories(id,text,kind,sources) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET sources=excluded.sources`)
    .run(id, text, kind, JSON.stringify(sources.slice(-12)));
}

function observeTopic(db, topic, source) {
  const id = key('inferred', topic);
  db.prepare('INSERT OR IGNORE INTO memory_observations(memoryId,themeId,source) VALUES(?,?,?)')
    .run(id, source.themeId, JSON.stringify(source));
  const observations = db.prepare('SELECT source FROM memory_observations WHERE memoryId=? ORDER BY rowid DESC LIMIT 2').all(id);
  if (observations.length < 2) return;
  const label = topic + 'について掘り下げて話すことがある。';
  for (const row of observations.reverse()) updateMemory(db, id, label, 'inferred', JSON.parse(row.source));
}

function selfDescription(sentence) {
  const match = subject.exec(sentence);
  if (!match || /[?？]|(?:今日|今回|いまだけ|今だけ|だったら|例えば|たとえば)/u.test(sentence)) return null;
  const body = sentence.slice(match[0].length);
  if (!body || /(?:と言った|って言った|と書いた|らしい|のだろう|そう思う人)/u.test(body)) return null;
  // A speaker may state a lasting preference and then explain it in the same sentence.
  const clause = body.split(/(?:だし|なので|だから)[、,]/u, 1)[0];
  const category = match[0].match(/の(趣味|好み|仕事|専門)は/u)?.[1];
  if (!enduring.test(clause) && !category) return null;
  const normalized = clause.replace(/(?:なんです|です|なんだよね|なんだよ|なんだ|だよ|だ)$/u, '');
  return {
    label: clause === body ? sentence + '。' : '自分は' + clause + '。',
    identity: (category || '') + normalized,
  };
}

export function learn({ db, themeId, participantId, messageId, text }) {
  if (typeof text !== 'string' || !text.trim()) return;
  db.exec(`CREATE TABLE IF NOT EXISTS memory_observations(
    memoryId TEXT NOT NULL, themeId TEXT NOT NULL, source TEXT NOT NULL,
    PRIMARY KEY(memoryId,themeId)
  )`);
  // Keep evidence verbatim and skip sentences containing a pasted quotation:
  // removing its words could silently turn "僕は『X』..." into another claim.
  const masked = text.slice(0, 100_000).replace(quotes, match => match.replace(/[^\n]/g, '\uFFFC'));
  const sentences = /[^。！？!?\r\n]+[。！？!?]?/gu;
  let observations = 0;
  for (const match of masked.matchAll(sentences)) {
    const sentence = match[0].trim();
    if (sentence.includes('\uFFFC') || !sentence || sentence.length > 320) continue;
    const prose = sentence.replace(/[。！？!]+$/u, '').trim();
    const source = { themeId, participantId, messageId, text: text.slice(match.index, match.index + match[0].length).trim() };
    const description = /[？?]$/u.test(sentence) ? null : selfDescription(prose);
    if (description) {
      updateMemory(db, key('explicit', description.identity), description.label, 'explicit', source);
      observations++;
    }
    for (const topic of topics(sentence)) {
      observeTopic(db, topic, source);
      observations++;
    }
    if (observations >= 12) break;
  }
}
