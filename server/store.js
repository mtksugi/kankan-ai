import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { imageTypes, inputErrors, maxArticles, maxImageBytes, maxImages, maxTextChars } from '../public/input-policy.js';
import { articleUrl } from './articles.js';

export function requireValue(value, message, status = 400) {
  if (!value) throw Object.assign(new Error(message), { status });
}

function string(value, max, label, optional = false) {
  requireValue(typeof value === 'string' && value.length <= max && (optional || value.trim()), label);
  return value;
}

function list(value, max, label) {
  requireValue(Array.isArray(value) && value.length <= max, label);
  return value;
}

function readRoot({ text = '', articles = [], images = [] }) {
  const root = {
    text: string(text, maxTextChars, `投稿は${maxTextChars.toLocaleString('ja-JP')}文字以内で入力してください。`, true).trim(),
    articles: list(articles, maxArticles, inputErrors.articles).map(article => {
      requireValue(article && typeof article === 'object', '記事を確認してください。');
      try { articleUrl(article.url); } catch { requireValue(false, '記事のURLを確認してください。'); }
      return {
        url: article.url,
        title: string(article.title, 500, '記事のタイトルを確認してください。', true),
        text: string(article.text, maxTextChars, '記事の本文を確認してください。'),
      };
    }),
    images: list(images, maxImages, inputErrors.images).map(image => {
      requireValue(image && imageTypes.includes(image.type), inputErrors.imageType);
      const name = string(image.name, 255, '画像の名前を確認してください。');
      const data = string(image.data, 4 * Math.ceil(maxImageBytes / 3), inputErrors.imageSize);
      requireValue(data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data), '画像の形式を確認してください。');
      const signature = Buffer.from(data.slice(0, 24), 'base64');
      const valid = {
        'image/png': signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        'image/jpeg': signature[0] === 255 && signature[1] === 216 && signature[2] === 255,
        'image/webp': signature.toString('ascii', 0, 4) === 'RIFF' && signature.toString('ascii', 8, 12) === 'WEBP',
      };
      requireValue(valid[image.type], '画像の内容と形式が一致しません。');
      return { name, type: image.type, data };
    }),
  };
  requireValue(root.images.reduce((bytes, image) => bytes + Buffer.byteLength(image.data, 'base64'), 0) <= maxImageBytes, inputErrors.imageSize);
  requireValue(root.text || root.articles.length || root.images.length, '文章、記事、画像のいずれかを入力してください。');
  return root;
}

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    // Hold ownership for the process lifetime before repairing interrupted threads.
    // SQLite releases the lock on close or process exit, even after a crash.
    try {
      this.db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; BEGIN EXCLUSIVE; COMMIT;');
    } catch (error) {
      this.db.close();
      if (error.errcode === 5) throw new Error('この保存先を使うKanKan AIがすでに起動しています。', { cause: error });
      throw error;
    }
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS themes (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, root TEXT NOT NULL, memory TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        themeId TEXT REFERENCES themes(id), participantId TEXT, status TEXT NOT NULL, error TEXT,
        PRIMARY KEY(themeId, participantId)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, themeId TEXT, participantId TEXT, role TEXT NOT NULL, text TEXT NOT NULL, quote TEXT,
        FOREIGN KEY(themeId, participantId) REFERENCES threads(themeId,participantId)
      );
      CREATE INDEX IF NOT EXISTS message_thread ON messages(themeId,participantId);
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL,
        sources TEXT NOT NULL DEFAULT '[]', suppressed INTEGER NOT NULL DEFAULT 0
      );
      UPDATE threads SET status='error', error='前回の生成が中断されました。' WHERE status='streaming';
    `);
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  memories() {
    return this.db.prepare('SELECT id,text,kind,sources FROM memories WHERE suppressed=0 ORDER BY rowid').all()
      .map(row => ({ ...row, sources: JSON.parse(row.sources) }));
  }

  changeMemory(id, text) {
    const edit = text === null
      ? this.db.prepare('UPDATE memories SET suppressed=1 WHERE id=? AND suppressed=0').run(id)
      : this.db.prepare('UPDATE memories SET text=? WHERE id=? AND suppressed=0')
        .run(string(text, 10_000, 'メモの内容を確認してください。').trim(), id);
    requireValue(edit.changes, 'メモが見つかりません。', 404);
  }

  createTheme(body) {
    const root = readRoot(body);
    const themeId = randomUUID();
    const title = Array.from((root.text || root.articles[0]?.title || root.images[0]?.name || '記事').replace(/\s+/g, ' ')).slice(0, 64).join('');
    // Only the profile itself is shared; evidence excerpts may belong to private threads.
    const memory = this.memories().map(({ text, kind }) => ({ text, kind }));
    this.db.prepare('INSERT INTO themes VALUES (?,?,?,?)').run(themeId, title, JSON.stringify(root), JSON.stringify(memory));
    return { themeId, text: root.text };
  }

  listThemes() {
    return this.db.prepare('SELECT id,title FROM themes ORDER BY rowid DESC').all();
  }

  themeRow(themeId, columns) {
    const row = this.db.prepare('SELECT ' + columns + ' FROM themes WHERE id=?').get(themeId);
    requireValue(row, 'テーマが見つかりません。', 404);
    return row;
  }

  thread(themeId, participantId) {
    const row = this.db.prepare('SELECT participantId,status,error FROM threads WHERE themeId=? AND participantId=?').get(themeId, participantId);
    requireValue(row, '会話が見つかりません。', 404);
    return row;
  }

  messages(themeId, participantId) {
    return this.db.prepare('SELECT id,role,text,quote FROM messages WHERE themeId=? AND participantId=? ORDER BY rowid').all(themeId, participantId)
      .map(({ quote, ...message }) => quote ? { ...message, quote: JSON.parse(quote) } : message);
  }

  theme(themeId, omitRoot = false) {
    const row = this.themeRow(themeId, omitRoot ? 'id,title' : 'id,title,root');
    if (!omitRoot) row.root = JSON.parse(row.root);
    row.threads = this.db.prepare('SELECT participantId,status,error FROM threads WHERE themeId=? ORDER BY rowid').all(themeId)
      .map(thread => ({ ...thread, messages: this.messages(themeId, thread.participantId) }));
    return row;
  }

  addThread(themeId, participantId) {
    this.themeRow(themeId, 'id');
    const inserted = this.db.prepare("INSERT OR IGNORE INTO threads VALUES (?,?,'streaming',NULL)").run(themeId, participantId);
    requireValue(inserted.changes, 'すでにテーマに参加しています。', 409);
    return this.addMessage(themeId, participantId, 'assistant', '');
  }

  addMessage(themeId, participantId, role, text, quote = null) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?)').run(id, themeId, participantId, role, text, quote && JSON.stringify(quote));
    return id;
  }

  reply(themeId, participantId, body) {
    const thread = this.thread(themeId, participantId);
    requireValue(thread.status !== 'streaming', '回答の完了を待ってください。', 409);
    const first = this.db.prepare("SELECT text FROM messages WHERE themeId=? AND participantId=? AND role='assistant' ORDER BY rowid LIMIT 1").get(themeId, participantId);
    requireValue(first?.text.trim(), '最初の回答を再試行してから返信してください。', 409);
    const text = string(body.text, maxTextChars, '返信を入力してください。').trim();
    let quote = null;
    if (body.quote != null) {
      const { messageId, text: excerpt } = body.quote;
      string(messageId, 64, '引用元を確認してください。');
      string(excerpt, maxTextChars, '引用する箇所を選んでください。');
      const source = this.db.prepare("SELECT text FROM messages WHERE id=? AND themeId=? AND participantId=? AND role='assistant'").get(messageId, themeId, participantId);
      requireValue(source?.text.includes(excerpt), '引用はこの相手の回答から選んでください。');
      quote = { messageId, text: excerpt };
    }
    const userId = this.addMessage(themeId, participantId, 'user', text, quote);
    const answerId = this.addMessage(themeId, participantId, 'assistant', '');
    this.status(themeId, participantId, 'streaming');
    return { answerId, userId, text };
  }

  retry(themeId, participantId) {
    const thread = this.thread(themeId, participantId);
    requireValue(['error', 'quota'].includes(thread.status), '再試行できるのは中断した回答だけです。', 409);
    const answer = this.db.prepare("SELECT id FROM messages WHERE themeId=? AND participantId=? AND role='assistant' ORDER BY rowid DESC LIMIT 1").get(themeId, participantId);
    this.db.prepare("UPDATE messages SET text='' WHERE id=?").run(answer.id);
    this.status(themeId, participantId, 'streaming');
    return answer.id;
  }

  context(themeId, participantId, answerId) {
    const { root, memory } = this.themeRow(themeId, 'root,memory');
    const history = this.messages(themeId, participantId).filter(msg => msg.id !== answerId && msg.text);
    return { root: JSON.parse(root), memory: JSON.parse(memory), history };
  }

  append(answerId, chunk) {
    this.db.prepare('UPDATE messages SET text=text||? WHERE id=?').run(chunk, answerId);
  }

  status(themeId, participantId, status, error = null) {
    this.db.prepare('UPDATE threads SET status=?,error=? WHERE themeId=? AND participantId=?').run(status, error, themeId, participantId);
  }
}
