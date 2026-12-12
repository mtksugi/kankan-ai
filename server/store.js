import { effortLevels } from '../public/reasoning.js';
import { quoteBlock, replyParts } from '../public/quotes.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { imageTypes, inputErrors, maxArticles, maxImageBytes, maxImages, maxTitleChars, maxTextChars } from '../public/input-policy.js';
import { articleUrl } from './articles.js';

export function requireValue(value, message, status = 400) {
  if (!value) throw Object.assign(new Error(message), { status });
}

export function validateModel(model) {
  if (model === null) return;
  requireValue(typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u.test(model),
      'モデルIDは128文字以内の半角英数字・ピリオド・ハイフン・下線・コロン・スラッシュで入力してください。');
}

function string(value, max, label, optional = false) {
  requireValue(typeof value === 'string' && value.length <= max && (optional || value.trim()), label);
  return value;
}

function list(value, max, label) {
  requireValue(Array.isArray(value) && value.length <= max, label);
  return value;
}

const importedPrefix = 'import-';
const maxMemoryChars = 10_000;

function importedMemoryId(kind, text) {
  // A stable id also makes a retried import safe after the user edits the entry.
  const digest = createHash('sha256').update(text.normalize('NFC')).digest('hex');
  return importedPrefix + kind + '-' + digest;
}

export function readRoot({ text = '', articles = [], images = [] }) {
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
      CREATE TABLE IF NOT EXISTS local_files (
        themeId TEXT NOT NULL REFERENCES themes(id) ON DELETE CASCADE, participantId TEXT NOT NULL,
        name TEXT NOT NULL, path TEXT NOT NULL, directory INTEGER NOT NULL,
        PRIMARY KEY(themeId, participantId, name)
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
      CREATE TABLE IF NOT EXISTS model_preferences (
        participantId TEXT PRIMARY KEY, model TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reasoning_preferences (
        participantId TEXT PRIMARY KEY, effort TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS side_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1), providerId TEXT NOT NULL, model TEXT
      );
      CREATE TABLE IF NOT EXISTS answer_models (
        messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, requested TEXT, actual TEXT, selfReported TEXT,
        explicit INTEGER NOT NULL DEFAULT 0, session TEXT, rerouted TEXT
      );
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL,
        sources TEXT NOT NULL DEFAULT '[]', suppressed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS memory_observations (
        memoryId TEXT NOT NULL, themeId TEXT NOT NULL, source TEXT NOT NULL,
        PRIMARY KEY(memoryId,themeId)
      );
      UPDATE threads SET status='error', error='前回の生成が中断されました。' WHERE status='streaming';
    `);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chatgpt_reasoning'").get()) {
      this.transaction(() => this.db.exec(`
        INSERT OR IGNORE INTO reasoning_preferences SELECT 'chatgpt',effort FROM chatgpt_reasoning;
        DROP TABLE chatgpt_reasoning;
      `));
    }
    const columns = this.db.prepare('PRAGMA table_info(answer_models)').all().map(column => column.name);
    if (!columns.includes('selfReported')) this.db.exec('ALTER TABLE answer_models ADD COLUMN selfReported TEXT');
    if (!columns.includes('explicit')) {
      // For these three providers, an unset preference previously sent no model.
      // Grok always sent one to the SDK, so its old rows cannot establish a user choice.
      this.transaction(() => this.db.exec(`
        ALTER TABLE answer_models ADD COLUMN explicit INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE answer_models ADD COLUMN session TEXT;
        ALTER TABLE answer_models ADD COLUMN rerouted TEXT;
        UPDATE answer_models SET explicit=1 WHERE requested IS NOT NULL AND messageId IN
          (SELECT id FROM messages WHERE participantId IN ('chatgpt','claude','agy'));
      `));
    }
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
      .map(row => ({ ...row, sources: JSON.parse(row.sources), origin: row.id.startsWith(importedPrefix) ? 'imported' : 'conversation' }));
  }

  importMemories(items) {
    requireValue(Array.isArray(items) && items.length > 0, '登録する項目を選んでください。');
    const selected = items.map(item => {
      requireValue(item?.kind === 'explicit' || item?.kind === 'inferred', 'メモの区分を確認してください。');
      const text = string(item.text, maxMemoryChars, 'メモは1項目1万文字以内で入力してください。').trim();
      return { kind: item.kind, text };
    });
    requireValue(selected.reduce((sum, item) => sum + item.text.length, 0) <= maxTextChars, '登録するメモは合計10万文字以内にしてください。');

    return this.transaction(() => {
      const existing = this.db.prepare('SELECT kind,text FROM memories WHERE suppressed=0').all();
      const known = new Set(existing.map(({ kind, text }) => importedMemoryId(kind, text)));
      const save = this.db.prepare(`INSERT INTO memories(id,text,kind) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET text=excluded.text,suppressed=0 WHERE memories.suppressed=1`);
      let added = 0;
      for (const { kind, text } of selected) {
        const id = importedMemoryId(kind, text);
        if (known.has(id)) continue;
        added += save.run(id, text, kind).changes;
        known.add(id);
      }
      return added;
    });
  }

  changeMemory(id, text) {
    const edit = text === null
      ? this.db.prepare('UPDATE memories SET suppressed=1 WHERE id=? AND suppressed=0').run(id)
      : this.db.prepare('UPDATE memories SET text=? WHERE id=? AND suppressed=0')
        .run(string(text, maxMemoryChars, 'メモの内容を確認してください。').trim(), id);
    requireValue(edit.changes, 'メモが見つかりません。', 404);
  }

  createTheme(body, root = readRoot(body)) {
    const themeId = randomUUID();
    const title = Array.from((root.text || root.articles[0]?.title || root.images[0]?.name || '記事').replace(/\s+/g, ' ')).slice(0, 64).join('');
    // Only the profile itself is shared; evidence excerpts may belong to private threads.
    const memory = this.memories().map(({ text, kind }) => ({ text, kind }));
    this.db.prepare('INSERT INTO themes VALUES (?,?,?,?)').run(themeId, title, JSON.stringify(root), JSON.stringify(memory));
    return { themeId, text: root.text };
  }

  deleteTheme(id) {
    this.transaction(() => {
      this.themeRow(id, 'id');
      this.db.prepare('DELETE FROM messages WHERE themeId=?').run(id);
      this.db.prepare('DELETE FROM threads WHERE themeId=?').run(id);
      this.db.prepare('DELETE FROM memory_observations WHERE themeId=?').run(id);
      // Keep the shared profile, including hand edits; remove excerpts of this conversation.
      this.db.prepare(`UPDATE memories SET sources=(
        SELECT json_group_array(json(value)) FROM json_each(memories.sources)
        WHERE json_extract(value, '$.themeId') IS NOT ?
      ) WHERE EXISTS (
        SELECT 1 FROM json_each(memories.sources) WHERE json_extract(value, '$.themeId')=?
      )`).run(id, id);
      this.db.prepare('DELETE FROM themes WHERE id=?').run(id);
    });
  }

  renameTheme(id, value) {
    const title = string(value, maxTitleChars, `タイトルは1〜${maxTitleChars}文字で入力してください。`).trim();
    requireValue(!/[\r\n]/.test(title), 'タイトルは1行で入力してください。');
    const edit = this.db.prepare('UPDATE themes SET title=? WHERE id=?').run(title, id);
    requireValue(edit.changes, 'テーマが見つかりません。', 404);
    return { id, title };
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

  sideSetting() {
    return this.db.prepare('SELECT providerId,model FROM side_settings WHERE id=1').get() || { providerId: 'chatgpt', model: null };
  }

  setSideSetting(providerId, model) {
    validateModel(model);
    this.db.prepare('INSERT INTO side_settings VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET providerId=excluded.providerId, model=excluded.model').run(providerId, model);
  }

  preferredModel(participantId) {
    return this.db.prepare('SELECT model FROM model_preferences WHERE participantId=?').get(participantId)?.model ?? null;
  }

  preferredEffort(participantId) {
    return this.db.prepare('SELECT effort FROM reasoning_preferences WHERE participantId=?').get(participantId)?.effort ?? null;
  }

  setPreferredModel(participantId, model, effort) {
    validateModel(model);
    const selectedEffort = effort === undefined ? this.preferredEffort(participantId) : effort;
    requireValue(selectedEffort === null || effortLevels(participantId, model).includes(selectedEffort), 'このモデルで利用できる推論の深さを選んでください。');
    this.transaction(() => {
      if (model === null) this.db.prepare('DELETE FROM model_preferences WHERE participantId=?').run(participantId);
      else this.db.prepare('INSERT INTO model_preferences VALUES (?,?) ON CONFLICT(participantId) DO UPDATE SET model=excluded.model').run(participantId, model);
      if (effort === undefined) return;
      if (effort === null) this.db.prepare('DELETE FROM reasoning_preferences WHERE participantId=?').run(participantId);
      else this.db.prepare('INSERT INTO reasoning_preferences VALUES (?,?) ON CONFLICT(participantId) DO UPDATE SET effort=excluded.effort').run(participantId, effort);
    });
  }

  startAnswerModel(answerId, requested, explicit) {
    this.db.prepare(`INSERT INTO answer_models(messageId,requested,explicit) VALUES (?,?,?)
      ON CONFLICT(messageId) DO UPDATE SET requested=excluded.requested, explicit=excluded.explicit,
        actual=NULL, selfReported=NULL, session=NULL, rerouted=NULL`).run(answerId, requested, Number(explicit));
  }

  reportAnswerModel(answerId, name, source) {
    if (typeof name === 'string' && name.trim() && name.length <= 256) {
      let column = 'actual';
      if (source === 'self-reported') column = 'selfReported';
      if (source === 'session' || source === 'rerouted') column = source;
      this.db.prepare('UPDATE answer_models SET ' + column + '=? WHERE messageId=?').run(name, answerId);
    }
  }

  messages(themeId, participantId) {
    return this.db.prepare(`SELECT m.id,m.role,m.text,m.quote,a.messageId,a.requested,a.actual,a.selfReported,a.explicit,a.session,a.rerouted FROM messages m
      LEFT JOIN answer_models a ON a.messageId=m.id WHERE m.themeId=? AND m.participantId=? ORDER BY m.rowid`).all(themeId, participantId)
      .map(({ quote, messageId, requested, actual, selfReported, explicit, session, rerouted, ...message }) => {
        if (messageId) {
          message.model = { requested, actual };
          if (explicit) message.model.explicit = true;
          if (session) message.model.session = session;
          if (rerouted) message.model.rerouted = rerouted;
          if (selfReported) message.model.selfReported = selfReported;
        }
        if (!quote) return message;
        const stored = JSON.parse(quote);
        return Array.isArray(stored) ? { ...message, quotes: stored } : { ...message, quote: stored };
      });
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

  prepareReply(themeId, participantId, body) {
    const thread = this.thread(themeId, participantId);
    requireValue(thread.status !== 'streaming', '回答の完了を待ってください。', 409);
    const first = this.db.prepare("SELECT text FROM messages WHERE themeId=? AND participantId=? AND role='assistant' ORDER BY rowid LIMIT 1").get(themeId, participantId);
    requireValue(first?.text.trim(), '最初の回答を再試行してから返信してください。', 409);
    const submittedText = string(body.text, maxTextChars, '返信を入力してください。');
    // Keep offsets relative to exactly the text the user edited and submitted.
    const text = body.quotes?.length ? submittedText : submittedText.trim();
    const sourceQuery = this.db.prepare("SELECT text FROM messages WHERE id=? AND themeId=? AND participantId=? AND role='assistant'");
    const sourceTexts = new Map();
    function validateQuote(value) {
      requireValue(value && typeof value === 'object', '引用元を確認してください。');
      const messageId = string(value.messageId, 64, '引用元を確認してください。');
      const excerpt = string(value.text, maxTextChars, '引用する箇所を選んでください。');
      if (!sourceTexts.has(messageId)) sourceTexts.set(messageId, sourceQuery.get(messageId, themeId, participantId)?.text);
      requireValue(sourceTexts.get(messageId)?.includes(excerpt), '引用はこの相手の回答から選んでください。');
      return { messageId, text: excerpt };
    }

    let savedQuote = null, authoredText = text;
    if (body.quotes !== undefined) {
      requireValue(Array.isArray(body.quotes) && body.quote == null, '引用の形式を確認してください。');
      let end = 0;
      const quotes = body.quotes.map(value => {
        const quote = validateQuote(value);
        const { start } = value;
        const block = quoteBlock(quote.text);
        requireValue(Number.isSafeInteger(start) && start >= end && text.startsWith(block, start), '返信文と引用箇所が一致しません。');
        end = start + block.length;
        return { ...quote, start };
      });
      if (quotes.length) {
        savedQuote = quotes;
        authoredText = replyParts(text, quotes).filter(part => !part.quote).map(part => part.text).join('\n').trim();
      }
    } else if (body.quote != null) {
      savedQuote = validateQuote(body.quote);
    }
    return {text, savedQuote, authoredText};
  }

  reply(themeId, participantId, body, prepared = this.prepareReply(themeId, participantId, body)) {
    // Filesystem resolution between validation and insertion can yield to another reply.
    requireValue(this.thread(themeId, participantId).status !== 'streaming', '回答の完了を待ってください。', 409);
    const {text, savedQuote, authoredText} = prepared;
    const userId = this.addMessage(themeId, participantId, 'user', text, savedQuote);
    const answerId = this.addMessage(themeId, participantId, 'assistant', '');
    this.status(themeId, participantId, 'streaming');
    return { answerId, userId, text: authoredText };
  }

  retry(themeId, participantId) {
    const thread = this.thread(themeId, participantId);
    requireValue(['error', 'quota'].includes(thread.status), '再試行できるのは中断した回答だけです。', 409);
    const answer = this.db.prepare("SELECT id FROM messages WHERE themeId=? AND participantId=? AND role='assistant' ORDER BY rowid DESC LIMIT 1").get(themeId, participantId);
    this.db.prepare("UPDATE messages SET text='' WHERE id=?").run(answer.id);
    this.status(themeId, participantId, 'streaming');
    return answer.id;
  }

  rememberFiles(themeId, participantId, files) {
    const insert = this.db.prepare(`INSERT INTO local_files VALUES(?,?,?,?,?)
      ON CONFLICT(themeId,participantId,name) DO UPDATE SET path=excluded.path,directory=excluded.directory`);
    for (const file of files) insert.run(themeId, participantId, file.name, file.path, Number(file.directory));
  }

  context(themeId, participantId, answerId) {
    const { root, memory } = this.themeRow(themeId, 'root,memory');
    const history = this.messages(themeId, participantId).filter(msg => msg.id !== answerId && msg.text);
    const localFiles = this.db.prepare(`SELECT DISTINCT name,path,directory FROM local_files
      WHERE themeId=? AND participantId IN ('',?)`).all(themeId, participantId)
      .map(file => ({...file, directory: Boolean(file.directory)}));
    return { root: JSON.parse(root), memory: JSON.parse(memory), history, localFiles };
  }

  append(answerId, chunk) {
    this.db.prepare('UPDATE messages SET text=text||? WHERE id=?').run(chunk, answerId);
  }

  status(themeId, participantId, status, error = null) {
    this.db.prepare('UPDATE threads SET status=?,error=? WHERE themeId=? AND participantId=?').run(status, error, themeId, participantId);
  }
}
