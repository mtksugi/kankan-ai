import { maxTextChars } from '../public/input-policy.js';
import { requireValue, validateModel } from './store.js';

// Build the provider input exclusively from the selected passage and side conversation.
export function sideContext({ passage, history, model }) {
  requireValue(typeof passage === 'string' && passage.trim() && passage.length <= maxTextChars, '選択した一節を確認してください。');
  requireValue(Array.isArray(history) && history.length % 2 === 1, '質問を入力してください。');
  validateModel(model);
  const messages = history.map((item, index) => {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    requireValue(item?.role === role && typeof item.text === 'string' && item.text.trim() &&
      (role === 'assistant' || item.text.length <= maxTextChars), 'サイドチャットの発言を確認してください。');
    return { role, text: item.text };
  });
  return { purpose: 'side-chat', root: { text: passage, images: [], articles: [] }, memory: [], history: messages, model };
}

export async function streamSideReply(res, provider, context, controller) {
  res.on('close', () => controller.abort());
  if (res.destroyed) controller.abort();
  const signal = controller.signal;
  const write = event => res.write(JSON.stringify(event) + '\n');
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  res.flushHeaders();
  try {
    signal.throwIfAborted();
    let answered = false;
    for await (const text of provider.generate({ ...context, model: context.model ?? provider.defaultModel ?? null, signal })) {
      signal.throwIfAborted();
      if (!text) continue;
      requireValue(typeof text === 'string', '回答の形式が不正です。');
      answered = true;
      write({ text });
    }
    signal.throwIfAborted();
    requireValue(answered, '回答が空でした。もう一度お試しください。');
    write({ done: true });
  } catch (error) {
    if (!res.destroyed) write({ error: String(error.message || '返事を取得できませんでした。').slice(0, 700) });
  } finally { res.end(); }
}
