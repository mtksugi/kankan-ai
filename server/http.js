import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createUsageReader } from './usage.js';
import { fetchArticle } from './articles.js';
import { sideContext, streamSideReply } from './side-chat.js';
import { maxTitleChars } from '../public/input-policy.js';
import { captureLocalFiles } from './providers/local-paths.js';
import { loginClaude } from './providers/process.js';
import { readRoot, requireValue, Store } from './store.js';
import { effortLevels, requestedModel } from '../public/reasoning.js';

const publicDir = new URL('../public/', import.meta.url);
const staticTypes = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', woff2: 'font/woff2' };
const maxBody = 14 * 1024 ** 2;

function checkLocal(req) {
  const host = req.headers.host;
  const peer = req.socket.remoteAddress;
  requireValue(peer === '::1' || peer === '127.0.0.1' || peer === '::ffff:127.0.0.1', 'ローカル接続のみ利用できます。', 403);
  requireValue(/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host || ''), 'ホストが一致しません。', 403);
  const origin = req.headers.origin;
  requireValue(!origin || origin === 'http://' + host, '送信元が一致しません。', 403);
  requireValue(req.headers['sec-fetch-site'] !== 'cross-site', '送信元が一致しません。', 403);
}

async function jsonBody(req) {
  requireValue(/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''), 'JSONで送信してください。', 415);
  requireValue(Number(req.headers['content-length'] || 0) <= maxBody, '投稿が大きすぎます。', 413);
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    requireValue(size <= maxBody, '投稿が大きすぎます。', 413);
    parts.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { requireValue(false, 'JSONの形式を確認してください。'); }
  requireValue(body && typeof body === 'object' && !Array.isArray(body), 'JSONオブジェクトを送信してください。');
  return body;
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function staticAsset(path, res) {
  const asset = path === '/' ? 'index.html' : path.slice(1);
  const ext = asset.match(/^[\w-]+\.(html|js|css|svg|png|ico|woff2)$/)?.[1];
  requireValue(ext, 'ページが見つかりません。', 404);
  let content;
  try { content = await readFile(new URL(asset, publicDir)); }
  catch (error) {
    if (error.code === 'ENOENT') requireValue(false, 'ページが見つかりません。', 404);
    throw error;
  }
  res.writeHead(200, { 'Content-Type': staticTypes[ext] });
  res.end(content);
}

// Start with app.server.listen(port, '127.0.0.1'). await app.close() stops HTTP,
// disconnects EventSource clients, aborts generators, waits for them, and closes SQLite.
export function createApp({ dbPath, providers, learn = () => {}, usage = createUsageReader(), login = loginClaude }) {
  const store = new Store(dbPath);
  const byId = new Map(providers.map(provider => [provider.id, provider]));
  const clients = new Set();
  const runs = new Map();
  const loginKey = Symbol('claude-login');
  const dirty = new Set();
  const themeRemoved = new Error('テーマが削除されました。');
  let noticeTimer;
  let closing;

  function publish(type, data) {
    const event = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const client of clients) {
      if (client.writableLength > 128_000) client.destroy();
      else client.write(event);
    }
  }

  function announce(themeId) {
    dirty.add(themeId);
    if (noticeTimer) return;
    noticeTimer = setTimeout(() => {
      for (const themeId of dirty) publish('update', { themeId });
      dirty.clear();
      noticeTimer = null;
    }, 65);
  }

  function participant(id) {
    const provider = byId.get(id);
    requireValue(provider, '参加者を確認してください。');
    return provider;
  }

  function modelSetting(provider) {
    const model = store.preferredModel(provider.id);
    return { id: provider.id, name: provider.name, model,
      reasoningEffort: store.preferredEffort(provider.id), reasoningEfforts: effortLevels(provider.id, model),
      defaultModel: provider.defaultModel ?? null, suggestions: provider.suggestions ?? [] };
  }

  function launch(themeId, participantId, answerId) {
    const controller = new AbortController();
    const done = (async () => {
      let buffer = '';
      let lastFlush = 0;
      let pendingFlush;
      let received = false;
      const flush = () => {
        clearTimeout(pendingFlush);
        pendingFlush = null;
        if (!buffer || controller.signal.reason === themeRemoved) return;
        store.append(answerId, buffer);
        buffer = '';
        lastFlush = Date.now();
        announce(themeId);
      };
      try {
        const context = store.context(themeId, participantId, answerId);
        const provider = participant(participantId);
        const selected = store.preferredModel(participantId);
        const explicitModel = selected !== null;
        context.reasoningEffort = store.preferredEffort(participantId);
        const model = requestedModel(participantId, selected ?? provider.defaultModel ?? null, context.reasoningEffort);
        store.startAnswerModel(answerId, model, explicitModel);
        const onModel = (name, source) => {
          if (controller.signal.aborted) return;
          store.reportAnswerModel(answerId, name, source);
          announce(themeId);
        };
        for await (const chunk of provider.generate({ ...context, model, explicitModel, onModel, signal: controller.signal })) {
          controller.signal.throwIfAborted();
          if (!chunk) continue;
          requireValue(typeof chunk === 'string', '回答の形式が不正です。');
          buffer += chunk;
          received = true;
          const remaining = 65 - (Date.now() - lastFlush);
          if (remaining <= 0) flush();
          else pendingFlush ??= setTimeout(flush, remaining);
        }
        controller.signal.throwIfAborted();
        flush();
        requireValue(received, '回答が空でした。もう一度お試しください。');
        store.status(themeId, participantId, 'done');
      } catch (error) {
        flush();
        if (controller.signal.reason === themeRemoved) return;
        const quota = error.code === 'quota';
        store.status(themeId, participantId, quota ? 'quota' : 'error',
          quota ? '利用上限に達しました。' : String(error.message || '生成を完了できませんでした。').slice(0, 700));
      } finally {
        if (controller.signal.reason !== themeRemoved) announce(themeId);
      }
    })();
    runs.set(answerId, { controller, done, themeId });
    done.finally(() => runs.delete(answerId));
    announce(themeId);
  }

  function remember(themeId, participantId, messageId, text) {
    if (text) learn({ db: store.db, themeId, participantId, messageId, text });
  }

  function launchTitle({ id, root }) {
    const { providerId, model } = store.sideSetting();
    const provider = byId.get(providerId);
    if (!provider) return;
    const controller = new AbortController();
    const { signal } = controller;
    const done = (async () => {
      try {
        let title = '';
        const context = { purpose: 'theme-title', root, memory: [], history: [], model: model ?? provider.defaultModel ?? null, signal };
        for await (const chunk of provider.generate(context)) {
          signal.throwIfAborted();
          if (typeof chunk !== 'string') return;
          title += chunk;
          if (title.trim().length > maxTitleChars) return;
        }
        signal.throwIfAborted();
        publish('themes', store.renameTheme(id, title.trim()));
      } catch (error) {
        if (!signal.aborted) console.warn('テーマ名を生成できませんでした。', error.name);
      }
    })();
    runs.set(id, { controller, done, themeId: id });
    done.finally(() => runs.delete(id));
  }

  async function route(req, res) {
    checkLocal(req);
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    const themePath = path.match(/^\/api\/themes\/([\w-]+)$/);
    if (method === 'GET') {
      if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        res.on('close', () => clients.delete(res));
        return;
      }
      const usagePath = path.match(/^\/api\/usage\/([\w-]+)$/);
      if (usagePath) {
        const id = participant(usagePath[1]).id;
        return json(res, 200, await usage.get(id));
      }
      if (path === '/api/providers') return json(res, 200, providers.map(({ id, name }) => ({ id, name })));
      if (path === '/api/settings/side') return json(res, 200, store.sideSetting());
      if (path === '/api/settings/models') return json(res, 200, providers.map(modelSetting));
      if (path === '/api/memories') return json(res, 200, store.memories());
      if (path === '/api/themes') return json(res, 200, store.listThemes());
      if (themePath) return json(res, 200, store.theme(themePath[1], url.searchParams.get('omitRoot') === '1'));
      return staticAsset(path, res);
    }

    const body = method === 'POST' || method === 'PATCH' ? await jsonBody(req) : {};
    if (path === '/api/claude/login' && method === 'POST') {
      requireValue(req.headers.origin === 'http://' + req.headers.host, '送信元が一致しません。', 403);
      requireValue(byId.has('claude') && !Object.keys(body).length, 'ログインの指定を確認してください。');
      requireValue(!runs.has(loginKey), '別の画面でログイン中です。', 409);
      if (res.destroyed) return;
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60_000)]);
      const done = login(signal);
      runs.set(loginKey, { controller, done });
      try {
        await done;
        if (!res.destroyed) json(res, 200, { ok: true });
      } catch {
        if (res.destroyed) return;
        if (signal.aborted) return json(res, 504, { error: 'ログインがタイムアウトしました。' });
        return json(res, 502, { error: 'ログインできませんでした。Claude Code の設定を確認してください。' });
      } finally {
        runs.delete(loginKey);
      }
      return;
    }
    if (path === '/api/settings/side' && method === 'PATCH') {
      const provider = participant(body.providerId);
      store.setSideSetting(provider.id, body.model);
      return json(res, 200, store.sideSetting());
    }
    const side = path.match(/^\/api\/themes\/([\w-]+)\/side$/);
    if (side && method === 'POST') {
      const themeId = side[1];
      store.themeRow(themeId, 'id');
      const provider = participant(body.providerId);
      const context = sideContext(body);
      context.localFiles = await captureLocalFiles(context.history.at(-1).text);
      store.themeRow(themeId, 'id');
      const key = Symbol();
      const controller = new AbortController();
      const done = streamSideReply(res, provider, context, controller);
      runs.set(key, { controller, done, themeId });
      try { await done; } finally { runs.delete(key); }
      return;
    }
    const modelSettingPath = path.match(/^\/api\/settings\/models\/([\w-]+)$/);
    if (modelSettingPath && method === 'PATCH') {
      const provider = participant(modelSettingPath[1]);
      store.setPreferredModel(provider.id, body.model, body.reasoningEffort);
      return json(res, 200, modelSetting(provider));
    }
    if (themePath && method === 'DELETE') {
      const id = themePath[1];
      store.deleteTheme(id);
      for (const run of runs.values()) {
        if (run.themeId === id) run.controller.abort(themeRemoved);
      }
      dirty.delete(id);
      publish('themes', { id, deleted: true });
      return json(res, 200, { id });
    }
    if (themePath && method === 'PATCH') {
      const change = store.renameTheme(themePath[1], body.title);
      runs.get(change.id)?.controller.abort();
      publish('themes', change);
      return json(res, 200, change);
    }
    if (method === 'POST' && path === '/api/articles') {
      try { return json(res, 200, await fetchArticle(body.url)); }
      catch { return json(res, 422, { error: '記事を読み込めませんでした。本文を貼るか、スクリーンショットを添えてください。' }); }
    }

    if (method === 'POST' && path === '/api/themes') {
      requireValue(Array.isArray(body.participants) && body.participants.length && body.participants.length <= byId.size, '参加者を選んでください。');
      const ids = [...new Set(body.participants)];
      ids.forEach(participant);
      const root = readRoot(body);
      const files = await captureLocalFiles(root.text);
      const tasks = [];
      const themeId = store.transaction(() => {
        const { themeId, text } = store.createTheme(body, root);
        store.rememberFiles(themeId, '', files);
        for (const id of ids) tasks.push([themeId, id, store.addThread(themeId, id)]);
        remember(themeId, null, null, text);
        return themeId;
      });
      publish('themes', { id: themeId });
      for (const task of tasks) launch(...task);
      const theme = store.theme(themeId);
      launchTitle(theme);
      return json(res, 201, theme);
    }

    const thread = path.match(/^\/api\/themes\/([\w-]+)\/threads(?:\/([\w-]+)\/(messages|retry))?$/);
    if (method === 'POST' && thread) {
      const [, themeId, pathId, action] = thread;
      const id = pathId || body.participantId;
      participant(id);
      const prepared = action === 'messages' ? store.prepareReply(themeId, id, body) : null;
      const files = prepared ? await captureLocalFiles(prepared.authoredText) : [];
      const answerId = store.transaction(() => {
        if (!action) return store.addThread(themeId, id);
        if (action === 'retry') return store.retry(themeId, id);
        const reply = store.reply(themeId, id, body, prepared);
        store.rememberFiles(themeId, id, files);
        remember(themeId, id, reply.userId, reply.text);
        return reply.answerId;
      });
      launch(themeId, id, answerId);
      return json(res, 201, store.theme(themeId));
    }

    if (path === '/api/memories' && method === 'POST') {
      return json(res, 200, { added: store.importMemories(body.items) });
    }
    const memory = path.match(/^\/api\/memories\/([\w-]+)$/);
    if (memory && ['PATCH', 'DELETE'].includes(method)) {
      if (method === 'PATCH') requireValue(typeof body.text === 'string', 'メモの内容を確認してください。');
      store.changeMemory(memory[1], method === 'DELETE' ? null : body.text);
      return json(res, 200, { ok: true });
    }
    requireValue(false, 'ページが見つかりません。', 404);
  }

  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    route(req, res).catch(error => {
      if (res.destroyed || res.headersSent) return;
      if (!error.status) console.error('リクエスト処理に失敗しました。', error.name);
      json(res, error.status || 500, { error: error.status ? error.message : 'サーバーで処理を完了できませんでした。' });
    });
  });

  return {
    server,
    close() {
      if (closing) return closing;
      closing = (async () => {
        const stopped = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
        for (const client of clients) client.end();
        server.closeAllConnections();
        await usage.close();
        await stopped;
        for (const { controller } of runs.values()) controller.abort();
        await Promise.allSettled([...runs.values()].map(run => run.done));
        clearTimeout(noticeTimer);
        store.db.close();
      })();
      return closing;
    },
  };
}
