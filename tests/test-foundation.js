import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { articleText, articleUrl, fetchArticle, isPublicAddress } from '../server/articles.js';
import { createApp } from '../server/http.js';
import { needsClaudeLogin } from '../public/provider-errors.js';
import { providerError } from '../server/providers/process.js';
import { availableLocalFiles } from '../server/providers/local-paths.js';
import { Store } from '../server/store.js';

async function listen(options) {
  const app = createApp(options);
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function api(path, body, { method = body ? 'POST' : 'GET', status = 200, headers = {} } = {}) {
    const response = await fetch(base + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value).slice(0, 500));
    return value;
  }
  return { ...app, base, api };
}

async function finished(api, id) {
  for (let i = 0; i < 60; i++) {
    const theme = await api('themes/' + id);
    if (theme.threads.every(thread => thread.status !== 'streaming')) return theme;
    await delay(10);
  }
  assert.fail('generation timed out');
}

test('theme and per-participant file grants persist with the submitted scope', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kankan-grants-')));
  const shared = join(dir, 'shared'), later = join(dir, 'later'), quoted = join(dir, 'quoted');
  await writeFile(shared, 'first');
  await writeFile(quoted, 'quotation');
  const calls = new Map();
  const providers = ['a','b'].map(id => ({id, name:id, async *generate(context) {
    calls.set(id, (await availableLocalFiles(context.localFiles)).map(file => file.path));
    yield quoted;
  }}));
  const options = {providers, dbPath:join(dir,'app.db')};
  let app = await listen(options);
  t.after(async () => { await app.close(); await rm(dir,{recursive:true,force:true}); });
  const {id} = await app.api('themes', {text:[shared,later].join('\n'), participants:['a']}, {status:201});
  const path = 'themes/' + id;
  const theme = await finished(app.api,id);
  assert.deepEqual(calls.get('a'), [shared]);
  await app.close();
  app = await listen(options);
  await rm(shared); await mkdir(shared);
  await writeFile(later, 'added after the first message');
  await app.api(path + '/threads', {participantId:'b'}, {status:201});
  await finished(app.api,id);
  assert.deepEqual(calls.get('b'), []);
  const source = theme.threads[0].messages[0];
  await app.api(path + '/threads/a/messages', {text:'> ' + quoted + '\n' + later,
    quotes:[{start:0,messageId:source.id,text:quoted}]}, {status:201});
  await finished(app.api,id);
  assert.deepEqual(calls.get('a'), [later]);
  await app.api(path + '/threads/b/messages', {text:'続き'}, {status:201});
  await finished(app.api,id);
  assert.deepEqual(calls.get('b'), []);
});

test('article URLs allow only public web addresses and their vetted DNS destinations', async () => {
  for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '100.127.0.1', '198.18.0.1', '::1', '::ffff:8.8.8.8', 'fd00::2', '2002::1', '2001:db8::2']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true);
  for (const input of ['file:///tmp/page', 'https://user@example.org', 'http://example.org:8080']) assert.throws(() => articleUrl(input));
  for (const input of ['http://[::1]/', 'http://0x7f000001/']) await assert.rejects(fetchArticle(input), /公開/);
});

test('saved article text favors the article and excludes navigation and scripts', () => {
  const markup = '<head><title>8坪 &amp; 今</title></head><main>関連情報<article><p>修理</p>' +
    '<script>secret()</script><p>と暮らし</p><footer>広告</footer></article></main>';
  assert.deepEqual(articleText(markup, 'site'), { title: '8坪 & 今', text: '修理\nと暮らし' });
});

const seed = {
  text: '最初の問い', articles: [{ url: 'https://example.org/story', title: '記事', text: '同じ本文' }],
  images: [{ name: 'shot.png', type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO3Z8ioAAAAASUVORK5CYII=' }],
};

test('same root and memory snapshot, private histories, quota isolation, quotes, retry, restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-test-'));
  const contexts = [];
  let fail = true;
  const providers = ['a', 'b', 'c'].map(id => ({
    id, name: id,
    async *generate(ctx) {
      contexts.push({ id, ...ctx });
      if (id === 'b' && fail) throw Object.assign(new Error('limit'), { code: 'quota' });
      yield '返事 ' + id;
      yield ' の続き';
    },
  }));
  const options = {
    providers, dbPath: join(dir, 'data.db'),
    learn({ db, themeId, participantId, messageId, text }) {
      db.prepare('INSERT OR IGNORE INTO memories VALUES (?,?,?,?,0)')
        .run('m-' + text, text, 'explicit', JSON.stringify([{ themeId, participantId, messageId, text }]));
    },
  };
  let app = await listen(options);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const first = await app.api('themes', { ...seed, participants: ['a', 'b'] }, { status: 201 });
  const path = 'themes/' + first.id;
  const initial = await finished(app.api, first.id);
  assert.deepEqual(initial.root, seed);
  assert.deepEqual(initial.threads.map(thread => thread.status), ['done', 'quota']);
  assert.deepEqual(contexts[0].memory, []);
  assert.deepEqual(contexts[0].history, []);
  await app.api(path + '/threads/b/messages', { text: '回答失敗後の別の問い' }, { status: 409 });
  fail = false;
  await app.api(path + '/threads/b/retry', {}, { status: 201 });
  await finished(app.api, first.id);
  await app.api(path + '/threads/b/messages', { text: '最初の返事の続き' }, { status: 201 });
  const recovered = await finished(app.api, first.id);
  assert.deepEqual(recovered.threads[1].messages.map(message => message.role), ['assistant', 'user', 'assistant']);
  const original = initial.threads[0].messages[0];
  const quote = { messageId: original.id, text: '返事' };
  await app.api(path + '/threads/b/messages', { text: '別の相手', quote }, { status: 400 });
  await app.api(path + '/threads/a/messages', { text: '秘密の続き', quote }, { status: 201 });
  await finished(app.api, first.id);
  await app.api(path + '/threads', { participantId: 'c' }, { status: 201 });
  const result = await finished(app.api, first.id);
  assert.deepEqual(result.threads[0].messages[1].quote, quote);
  assert.deepEqual(contexts.filter(ctx => ctx.id === 'a').at(-1).history.map(msg => msg.text), ['返事 a の続き', '秘密の続き']);
  assert.deepEqual(contexts.at(-1).root, seed);
  assert.deepEqual(contexts.at(-1).memory, []);
  assert.deepEqual(contexts.at(-1).history, []);
  await app.api(path + '/threads', { participantId: 'c' }, { status: 409 });
  const memories = await app.api('memories');
  assert.equal(memories.find(item => item.text === '秘密の続き').sources[0].messageId, result.threads[0].messages[1].id);
  const next = await app.api('themes', { text: '次', participants: ['b'] }, { status: 201 });
  await finished(app.api, next.id);
  assert.deepEqual(contexts.at(-1).memory, [{ text: seed.text, kind: 'explicit' }, { text: '最初の返事の続き', kind: 'explicit' }, { text: '秘密の続き', kind: 'explicit' }]);
  await app.close();
  app = await listen(options);
  assert.deepEqual(await app.api(path), result);
});

test('Claude login is local, single-flight, and never resends the failed post', async t => {
  let attempts = 0, calls = 0;
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const app = await listen({ dbPath: ':memory:', providers: [{
    id: 'claude', name: 'Claude', async *generate() {
      if (++attempts === 1) throw providerError('Claude', '401');
      yield '回答';
    }
  }], async login() {
    calls++;
    if (calls === 1) throw new Error('private login URL');
    started.resolve();
    await finish.promise;
  } });
  t.after(() => app.close());
  const { id } = await app.api('themes', { text: '質問', participants: ['claude'] }, { status: 201 });
  const thread = (await finished(app.api, id)).threads[0];
  assert.ok(needsClaudeLogin(thread));
  const path = 'claude/login', headers = { Origin: app.base };
  await app.api(path, undefined, { status: 404 });
  await app.api(path, {}, { status: 403 });
  await app.api(path, {}, { headers: { Origin: 'https://example.org' }, status: 403 });
  await app.api(path, { args: ['--console'] }, { headers, status: 400 });
  assert.equal(calls, 0);
  const failure = await app.api(path, {}, { headers, status: 502 });
  assert.doesNotMatch(failure.error, /private/);
  const login = app.api(path, {}, { headers });
  await started.promise;
  await app.api(path, {}, { headers, status: 409 });
  finish.resolve();
  assert.deepEqual(await login, { ok: true });
  assert.equal(calls, 2);
  assert.equal(attempts, 1);
  assert.deepEqual((await app.api('themes/' + id)).threads[0], thread);
  await app.api('themes/' + id + '/threads/claude/retry', {}, { status: 201 });
  assert.equal((await finished(app.api, id)).threads[0].status, 'done');
});

test('disconnecting the login request or closing the server cancels the CLI', { timeout: 5000 }, async t => {
  let started;
  const app = await listen({ dbPath: ':memory:', providers: [{ id: 'claude', name: 'Claude' }],
    async login(signal) {
      started.resolve(signal);
      await delay(60_000, null, { signal });
    }
  });
  t.after(() => app.close());
  for (const close of [false, true]) {
    started = Promise.withResolvers();
    const controller = new AbortController();
    const request = fetch(app.base + '/api/claude/login', {
      method: 'POST', headers: { Origin: app.base, 'Content-Type': 'application/json' },
      body: '{}', signal: controller.signal,
    }).catch(() => {});
    const signal = await started.promise;
    const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    if (close) await app.close();
    else controller.abort();
    await Promise.all([stopped, request]);
  }
});

test('refuses cross-origin requests, invalid participants and oversized or missing assets', async t => {
  const app = await listen({ dbPath: ':memory:', providers: [{ id: 'a', name: 'A' }] });
  t.after(() => app.close());
  await app.api('themes', {}, { status: 403, headers: { Origin: 'https://example.org' } });
  await app.api('themes', undefined, { status: 403, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  await app.api('themes', { text: 'hi', participants: ['a', 'unknown'] }, { status: 400 });
  await app.api('themes', { participants: ['a'] }, { status: 400 });
  await app.api('themes', { participants: ['a'], images: [{ name: 'x', type: 'image/png', data: 'YWJj' }] }, { status: 400 });
  assert.deepEqual(await app.api('themes'), []);
});

test('imports selected profile items atomically and shares them only with future themes', async t => {
  const contexts = [];
  const app = await listen({ dbPath: ':memory:', providers: [{
    id: 'a', name: 'A', async *generate(ctx) { contexts.push(ctx.memory); yield '返事'; }
  }] });
  t.after(() => app.close());
  const open = () => app.api('themes', { participants: ['a'], text: '空の観察' }, { status: 201 });
  const first = await open();
  const explicit = { kind: 'explicit', text: '散歩が趣味です。' };
  const inferred = { kind: 'inferred', text: '見慣れた景色の変化を見つけるのを楽しむようだ。' };
  await finished(app.api, first.id);
  for (const items of [[], [explicit, { kind: 'other', text: '誤った区分' }], [explicit, { ...explicit, text: '   ' }]]) {
    await app.api('memories', { items }, { status: 400 });
  }
  assert.deepEqual(await app.api('memories'), []);
  const batch = { items: [explicit, inferred, explicit] };
  const concurrent = await Promise.all([app.api('memories', batch), app.api('memories', batch)]);
  assert.deepEqual(concurrent.map(r => r.added).sort(), [0, 2]);
  assert.equal(contexts.length, 1);
  const [firstItem, secondItem] = await app.api('memories');
  assert.equal(firstItem.origin, 'imported');
  assert.equal(secondItem.origin, 'imported');
  assert.deepEqual(firstItem.sources, []);
  const changed = '朝の散歩が趣味です。';
  await app.api('memories/' + firstItem.id, { text: changed }, { method: 'PATCH' });
  assert.deepEqual(await app.api('memories', batch), { added: 0 });
  assert.deepEqual(await app.api('memories', { items: [{ ...explicit, text: changed }] }), { added: 0 });
  await app.api('themes/' + first.id + '/threads/a/messages', { text: 'もう一度' }, { status: 201 });
  await finished(app.api, first.id);
  assert.deepEqual(contexts.at(-1), []);
  await finished(app.api, (await open()).id);
  assert.deepEqual(contexts.at(-1), [{ ...explicit, text: changed }, inferred]);
  await app.api('memories/' + secondItem.id, undefined, { method: 'DELETE' });
  assert.deepEqual(await app.api('memories', { items: [inferred] }), { added: 1 });
});

test('memory edits, tombstones and recovery after an interrupted run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'db');
  const store = new Store(path);
  const { themeId } = store.createTheme(seed);
  store.addThread(themeId, 'a');
  assert.throws(() => new Store(path), /すでに起動/);
  assert.equal(store.thread(themeId, 'a').status, 'streaming');
  store.db.prepare('INSERT INTO memories VALUES (?,?,?,?,0)').run('memory', 'original', 'explicit', '[]');
  store.changeMemory('memory', 'edited');
  assert.equal(store.memories()[0].text, 'edited');
  store.changeMemory('memory', null);
  assert.deepEqual(store.memories(), []);
  store.db.close();
  const second = new Store(path);
  try {
    assert.equal(second.thread(themeId, 'a').status, 'error');
    second.retry(themeId, 'a');
    assert.equal(second.thread(themeId, 'a').status, 'streaming');
  } finally { second.db.close(); }
});

test('live updates expose partial replies; closing aborts an active run and SSE', async t => {
  let aborted = false;
  const provider = { id: 'a', name: 'A', async *generate({ signal }) {
    yield '先に';
    yield '読める';
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    aborted = true;
    signal.throwIfAborted();
  } };
  const app = await listen({ dbPath: ':memory:', providers: [provider] });
  t.after(() => app.close());
  const stream = await fetch(app.base + '/api/events');
  const reader = stream.body.getReader();
  await reader.read();
  const theme = await app.api('themes', { text: '開始', participants: ['a'] }, { status: 201 });
  const event = await reader.read();
  assert.match(new TextDecoder().decode(event.value), new RegExp(theme.id));
  await delay(100);
  const partial = await app.api('themes/' + theme.id + '?omitRoot=1');
  assert.equal(partial.root, undefined);
  assert.equal(partial.threads[0].messages[0].text, '先に読める');
  await app.api('themes/' + theme.id + '/threads/a/messages', { text: '返信' }, { status: 409 });
  await app.close();
  assert.equal(aborted, true);
  await reader.cancel().catch(() => {});
});

test('interleaved quote sources survive saving; only the author’s comments enter memory', () => {
  const store = new Store(':memory:');
  try {
    const { themeId } = store.createTheme({ text: '小さな庭について' });
    const source = store.addThread(themeId, 'a');
    const other = store.addThread(themeId, 'b');
    store.append(source, '春の桜。\n秋の紅葉。');
    store.append(other, '春の桜。');
    store.status(themeId, 'a', 'done');
    const text = '> 春の桜。\n\nどんな桜？\n\n> 秋の紅葉。\n\n木の名前は？';
    const quotes = [
      { start: 0, messageId: source, text: '春の桜。' },
      { start: text.indexOf('> 秋'), messageId: source, text: '秋の紅葉。' },
    ];
    assert.throws(() => store.reply(themeId, 'a', { text, quotes: [{ ...quotes[0], messageId: other }] }), /この相手/);
    assert.throws(() => store.reply(themeId, 'a', { text, quotes: quotes.toReversed() }), /一致/);
    const result = store.reply(themeId, 'a', { text, quotes });
    assert.match(result.text, /どんな桜？/);
    assert.match(result.text, /木の名前は？/);
    assert.doesNotMatch(result.text, /春の桜|秋の紅葉/);
    const saved = store.context(themeId, 'a', result.answerId).history.at(-1);
    assert.deepEqual(saved.quotes, quotes);
    assert.equal(saved.text, text);
  } finally { store.db.close(); }
});

test('new themes use the side model for an independent title and preserve manual edits or the fallback', async t => {
  const requests = [];
  let release;
  const app = await listen({ dbPath: ':memory:', providers: [
    { id: 'main', async *generate() { yield '通常の回答'; } },
    { id: 'side', defaultModel: 'default-side', async *generate(ctx) {
      requests.push(ctx);
      if (ctx.root.text === '生成失敗') throw new Error('offline');
      await new Promise(resolve => { release = resolve; });
      yield '庭の';
      yield '水やり';
    } },
  ] });
  t.after(() => { release?.(); return app.close(); });
  const create = text => app.api('themes', { ...seed, text, participants: ['main'] }, { status: 201 });
  const setSide = model => app.api('settings/side', { providerId: 'side', model }, { method: 'PATCH' });
  await setSide('quick');
  const first = await create('夏場の庭にはいつ水をやるといいですか？');
  assert.equal((await finished(app.api, first.id)).threads[0].messages[0].text, '通常の回答');
  const [ctx] = requests;
  assert.equal(ctx.model, 'quick');
  assert.equal(ctx.purpose, 'theme-title');
  assert.deepEqual(ctx.root, first.root);
  assert.deepEqual(ctx.memory, []);
  assert.deepEqual(ctx.history, []);
  release();
  assert.deepEqual(await app.api('themes'), [{ id: first.id, title: '庭の水やり' }]);
  assert.deepEqual((await app.api('themes/' + first.id)).root, first.root);
  await app.api('themes/' + first.id + '/threads/main/messages', { text: '続き' }, { status: 201 });
  assert.equal(requests.length, 1);

  await setSide(null);
  const second = await create('手動で命名');
  assert.equal(requests[1].model, 'default-side');
  await app.api('themes/' + second.id, { title: '自分のタイトル' }, { method: 'PATCH' });
  assert.equal(requests[1].signal.aborted, true);
  release();
  assert.equal((await app.api('themes/' + second.id)).title, '自分のタイトル');
  const failed = await create('生成失敗');
  const saved = await finished(app.api, failed.id);
  assert.equal(saved.title, '生成失敗');
  assert.equal(saved.threads[0].status, 'done');
});

test('renaming validates the title and persists it independently of the original post', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-title-'));
  const options = { dbPath: join(dir, 'data.db'), providers: [{ id: 'a', name: 'A', async *generate() { yield '返事'; } }] };
  let app = await listen(options);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const theme = await app.api('themes', { text: '投稿', participants: ['a'] }, { status: 201 });
  await finished(app.api, theme.id);
  for (const title of [' ', '複数\n行', 'a'.repeat(129)]) {
    await app.api('themes/' + theme.id, { title }, { method: 'PATCH', status: 400 });
  }
  await app.api('themes/missing', { title: '別テーマ' }, { method: 'PATCH', status: 404 });
  await app.api('themes/' + theme.id, { title: ' 変更後 ' }, { method: 'PATCH' });
  await app.close();
  app = await listen(options);
  assert.deepEqual(await app.api('themes'), [{ id: theme.id, title: '変更後' }]);
  assert.equal((await app.api('themes/' + theme.id)).root.text, '投稿');
});

test('deleting a theme cancels its generation and removes only its data and evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-remove-'));
  const dbPath = join(dir, 'data.db');
  let aborted = false;
  let entered;
  const running = new Promise(resolve => { entered = resolve; });
  const options = { dbPath, providers: [{ id: 'a', name: 'A', async *generate({ root, signal }) {
    if (root.text !== '削除する') { yield '元の回答'; return; }
    yield '途中';
    entered();
    await new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    yield '遅延した応答';
  } }], learn({ db, themeId, text }) {
    const source = { themeId, text };
    const row = db.prepare("SELECT sources FROM memories WHERE id='shared'").get();
    const sources = [...JSON.parse(row?.sources ?? '[]'), source];
    db.prepare(`INSERT INTO memories(id,text,kind,sources) VALUES('shared','共通メモ','explicit',?)
      ON CONFLICT(id) DO UPDATE SET sources=excluded.sources`).run(JSON.stringify(sources));
    db.prepare('INSERT INTO memory_observations VALUES(?,?,?)').run('shared', themeId, JSON.stringify(source));
  } };
  let app = await listen(options);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const kept = await app.api('themes', { text: '保持する', participants: ['a'] }, { status: 201 });
  const before = await finished(app.api, kept.id);
  const removed = await app.api('themes', { ...seed, text: '削除する', participants: ['a'] }, { status: 201 });
  await running;
  await app.api('themes/' + removed.id, undefined, { method: 'DELETE' });
  assert.equal(aborted, true);
  await app.api('themes/' + removed.id, undefined, { status: 404 });
  await app.api('themes/' + removed.id + '/threads', { participantId: 'a' }, { status: 404 });
  await app.close();
  const db = new Store(dbPath).db;
  try {
    const remaining = db.prepare('SELECT themeId FROM memory_observations').all();
    assert.deepEqual(remaining.map(ref => ref.themeId), [kept.id]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
  app = await listen(options);
  assert.deepEqual(await app.api('themes'), [{ id: kept.id, title: kept.title }]);
  assert.deepEqual(await app.api('themes/' + kept.id), before);
  const [memory] = await app.api('memories');
  assert.equal(memory.text, '共通メモ');
  assert.deepEqual(memory.sources, [{ themeId: kept.id, text: '保持する' }]);
});

test('provider settings persist, apply to future runs and leave pre-upgrade answers unlabelled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-models-'));
  const dbPath = join(dir, 'data.db');
  const legacy = new Store(dbPath);
  const { themeId } = legacy.createTheme({ text: '旧テーマ' });
  const firstId = legacy.addThread(themeId, 'chatgpt');
  legacy.append(firstId, '過去の回答');
  legacy.status(themeId, 'chatgpt', 'done');
  legacy.db.exec('DROP TABLE answer_models; DROP TABLE model_preferences; DROP TABLE reasoning_preferences; CREATE TABLE chatgpt_reasoning(id INTEGER PRIMARY KEY, effort TEXT); INSERT INTO chatgpt_reasoning VALUES(1, \'medium\')');
  legacy.db.close();
  const efforts = [];
  const provider = { id: 'chatgpt', name: 'ChatGPT', async *generate({ model, onModel, reasoningEffort }) {
    efforts.push(reasoningEffort);
    if (model === 'alias') onModel('actual-snapshot');
    yield model ?? 'default';
  } };
  let app = await listen({ dbPath, providers: [provider] });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const settings = 'settings/models/chatgpt';
  const set = (model, status = 200) => app.api(settings, { model }, { method: 'PATCH', status });
  const reply = async () => {
    await app.api('themes/' + themeId + '/threads/chatgpt/messages', { text: '続き' }, { status: 201 });
    return (await finished(app.api, themeId)).threads[0].messages;
  };
  const [initial] = await app.api('settings/models');
  assert.equal(initial.model, null);
  assert.equal(initial.reasoningEffort, 'medium');
  await set('--bad', 400);
  await app.api(settings, { model: 'alias', reasoningEffort: 'high' }, { method: 'PATCH' });
  await app.api(settings, { model: 'wrong', reasoningEffort: 'unknown' }, { method: 'PATCH', status: 400 });
  await app.close();
  app = await listen({ dbPath, providers: [provider] });
  assert.equal((await app.api('settings/models'))[0].model, 'alias');
  assert.equal((await app.api('settings/models'))[0].reasoningEffort, 'high');
  await reply();
  await set(null);
  const messages = await reply();
  assert.equal(messages[0].model, undefined);
  assert.deepEqual(messages[2].model, { requested: 'alias', explicit: true, actual: 'actual-snapshot' });
  assert.equal(messages[2].text, 'alias');
  assert.deepEqual(messages[4].model, { requested: null, actual: null });
  assert.equal(messages[4].text, 'default');
  await app.api(settings, { model: null, reasoningEffort: null }, { method: 'PATCH' });
  await reply();
  assert.deepEqual(efforts, ['high', 'high', null]);
});

test('side chats isolate the selected passage, history and model; deletion cancels the active response', async t => {
  const seen = [], learned = [];
  let cancelled = false;
  const app = await listen({ dbPath: ':memory:', learn: ({ text }) => learned.push(text), providers: [
    { id: 'chatgpt', name: 'ChatGPT', async *generate(ctx) {
      seen.push(ctx);
      if (ctx.history.at(-1)?.text === '待機') {
        await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
        cancelled = true;
      }
      yield '返事';
    } },
  ] });
  t.after(() => app.close());
  await app.api('settings/models/chatgpt', { model: 'main-model' }, { method: 'PATCH' });
  assert.deepEqual(await app.api('settings/side'), { providerId: 'chatgpt', model: null });
  await app.api('settings/side', { providerId: 'unknown', model: 'quick' }, { method: 'PATCH', status: 400 });
  await app.api('settings/side', { providerId: 'chatgpt', model: 'bad model' }, { method: 'PATCH', status: 400 });
  await app.api('settings/side', { providerId: 'chatgpt', model: 'quick' }, { method: 'PATCH' });
  const theme = await app.api('themes', { ...seed, participants: ['chatgpt'] }, { status: 201 });
  const before = await finished(app.api, theme.id);
  const path = 'themes/' + theme.id;
  const history = [{ role: 'user', text: '質問' }, { role: 'assistant', text: '説明' }, { role: 'user', text: 'もう少し' }];
  const body = { providerId: 'chatgpt', model: 'quick', passage: '一節', history, root: seed, memory: [{ text: 'メモ' }] };
  const side = data => fetch(app.base + '/api/' + path + '/side', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const reply = await side(body);
  assert.deepEqual((await reply.text()).trim().split('\n').map(s => JSON.parse(s)), [{ text: '返事' }, { done: true }]);
  const context = seen.at(-1);
  assert.deepEqual(context.history, history);
  assert.deepEqual(context.root, { text: '一節', articles: [], images: [] });
  assert.deepEqual(context.memory, []);
  assert.equal(context.model, 'quick');
  assert.deepEqual(await app.api(path), before);
  assert.deepEqual(learned, [seed.text]);
  const pending = await side({ ...body, model: null, history: [{ role: 'user', text: '待機' }] });
  assert.equal(seen.at(-1).model, null);
  await app.api(path, undefined, { method: 'DELETE' });
  assert.match(await pending.text(), /削除/);
  assert.equal(cancelled, true);
  assert.equal((await side(body)).status, 404);
});

test('a migrated answer keeps its provider metadata; self-reports follow a single answer across retry and restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-report-'));
  const path = join(dir, 'data.db');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const legacy = new Store(path);
  const {themeId} = legacy.createTheme({text:'質問'});
  const first = legacy.addThread(themeId, 'grok');
  legacy.db.exec(`
    DROP TABLE answer_models;
    CREATE TABLE answer_models (
      messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, requested TEXT, actual TEXT
    );
  `);
  const archivedChat = legacy.addThread(themeId, 'chatgpt');
  const insert = legacy.db.prepare('INSERT INTO answer_models VALUES (?,?,?)');
  insert.run(first, 'alias', 'old-snapshot');
  insert.run(archivedChat, 'chosen-before-upgrade', null);
  legacy.append(archivedChat, '当時の回答');
  legacy.status(themeId, 'chatgpt', 'done');
  legacy.append(first, '過去の回答');
  legacy.status(themeId, 'grok', 'done');
  legacy.db.close();
  let turn = 0;
  const provider = {id:'grok', name:'Grok', async *generate({onModel}) {
    turn++;
    if (turn === 1) onModel('Grok A', 'self-reported');
    if (turn === 2) {
      onModel('interrupted', 'self-reported');
      throw new Error('失敗');
    }
    if (turn === 3) onModel('Grok B', 'self-reported');
    yield '回答' + turn;
  }};
  let app = await listen({dbPath:path, providers:[provider]});
  t.after(() => app.close());
  const endpoint = 'themes/' + themeId + '/threads/grok/';
  async function respond() {
    await app.api(endpoint + 'messages', {text:'続き'}, {status:201});
    return (await finished(app.api, themeId)).threads[0];
  }
  const {messages} = await respond();
  assert.deepEqual(messages[0].model, { requested: 'alias', actual: 'old-snapshot' });
  const archived = (await app.api('themes/' + themeId)).threads.find(t => t.participantId === 'chatgpt');
  assert.deepEqual(archived.messages[0].model, { requested: 'chosen-before-upgrade', explicit: true, actual: null });
  assert.equal(messages[2].model.selfReported, 'Grok A');
  assert.equal((await respond()).status, 'error');
  await app.api(endpoint + 'retry', {}, {status:201});
  await finished(app.api,themeId);
  await respond();
  await app.close();
  app = await listen({dbPath:path, providers:[provider]});
  const restored = (await app.api('themes/' + themeId)).threads[0].messages.filter(m => m.role === 'assistant');
  assert.deepEqual(restored.map(m => m.model.selfReported), [undefined, 'Grok A', 'Grok B', undefined]);
  assert.deepEqual(restored.map(m => m.text), ['過去の回答', '回答1', '回答3', '回答4']);
});

test('each generation snapshots explicit selections, including retries and Grok’s implicit SDK default', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kankan-selected-'));
  const dbPath = join(dir, 'data.db');
  const ids = ['chatgpt', 'claude', 'agy', 'grok'];
  const selected = 'selected-at-send';
  const calls = [];
  const providers = ids.map(id => ({
    id, name: id, defaultModel: id === 'grok' ? selected : null,
    async *generate({ purpose, model, explicitModel, onModel }) {
      if (purpose === 'theme-title') { yield '短い名前'; return; }
      calls.push({ id, model, explicitModel });
      if (id === 'chatgpt' && !explicitModel) {
        onModel('thread-start-model', 'session');
        onModel('turn-routing-model', 'rerouted');
        if (calls.filter(c => c.id === id).length === 2) throw new Error('中断');
      }
      if (id === 'claude') onModel('claude-snapshot');
      if (id === 'grok' && !explicitModel) onModel('reported-grok', 'self-reported');
      yield '応答';
    },
  }));
  let app = await listen({ dbPath, providers });
  t.after(async () => { await app.close(); await rm(dir, {recursive:true, force:true}); });
  const set = (id, model) => app.api('settings/models/' + id, {model}, {method:'PATCH'});
  for (const id of ids) await set(id, selected);
  const {id: themeId} = await app.api('themes', {text:'質問', participants:ids}, {status:201});
  const turns = 'themes/' + themeId + '/threads/';
  await finished(app.api, themeId);
  assert.ok(ids.every(id => calls.some(c => c.id === id && c.explicitModel && c.model === selected)));
  for (const id of ids) {
    await set(id, null);
    await app.api(turns + id + '/messages', {text:'続き'}, {status:201});
  }
  const second = await finished(app.api, themeId);
  const chat = second.threads.find(t => t.participantId === 'chatgpt');
  assert.equal(chat.status, 'error');
  assert.deepEqual(chat.messages.at(-1).model, {
    requested: null, actual: null, session: 'thread-start-model', rerouted: 'turn-routing-model',
  });
  await set('chatgpt', 'new-on-retry');
  await app.api(turns + 'chatgpt/retry', {}, {status:201});
  await finished(app.api, themeId);
  await set('chatgpt', 'next-setting');
  await app.close();
  app = await listen({ dbPath, providers });
  const restored = await app.api('themes/' + themeId);
  const latest = Object.fromEntries(restored.threads.map(t => [t.participantId, t.messages.at(-1).model]));
  for (const thread of restored.threads) {
    assert.equal(thread.messages[0].model.requested, selected);
    assert.equal(thread.messages[0].model.explicit, true);
  }
  assert.deepEqual(latest.chatgpt, { requested: 'new-on-retry', explicit: true, actual: null });
  assert.deepEqual(latest.claude, { requested: null, actual: 'claude-snapshot' });
  assert.deepEqual(latest.grok, { requested: selected, actual: null, selfReported: 'reported-grok' });
  assert.deepEqual(latest.agy, { requested: null, actual: null });
});

test('participant effort settings are independent and Gemini records its requested variant', async t => {
  const seen = new Map();
  const providers = ['agy', 'grok', 'claude'].map(id => ({id, name:id, async *generate(ctx) {
    if (!ctx.purpose) seen.set(id, [ctx.model, ctx.reasoningEffort]);
    yield 'ok';
  }}));
  const app = await listen({dbPath:':memory:', providers});
  t.after(() => app.close());
  const set = (id, model, reasoningEffort, status = 200) =>
    app.api('settings/models/' + id, {model, reasoningEffort}, {method:'PATCH', status});
  await set('agy', 'gemini-4-neon-high', 'low');
  await set('agy', 'gemini-4-carbon', 'xhigh', 400);
  await set('agy', 'claude-opus-5-5-high', 'xhigh', 400);
  await set('agy', 'claude-sonnet-5-5', 'xhigh', 400);
  await set('claude', 'fable', 'max');
  await set('grok', 'grok-4.7', 'xhigh');
  await set('grok', 'grok-4.7', 'max', 400);
  const {id} = await app.api('themes', {text:'test', participants:providers.map(p => p.id)}, {status:201});
  const {threads} = await finished(app.api, id);
  assert.deepEqual(seen.get('agy'), ['gemini-4-neon-low','low']);
  assert.equal(threads.find(t => t.participantId === 'agy').messages[0].model.requested, 'gemini-4-neon-low');
  assert.deepEqual(seen.get('claude'), ['fable','max']);
  assert.deepEqual(seen.get('grok'), ['grok-4.7','xhigh']);
  await set('agy', null, null);
  assert.deepEqual((await app.api('settings/models')).map(s => s.reasoningEffort), [null,'xhigh','max']);
});
