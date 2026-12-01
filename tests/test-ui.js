import test from 'node:test';
import assert from 'node:assert/strict';
import { answerModelLabel } from '../public/model-settings.js';
import { appendQuote, messageBodyText, quotesAfterEdit, replyParts } from '../public/quotes.js';
import { articleUrls, imageUrl, markdown, replyPreview, safeUrl, selectedSource } from '../public/view.js';

test('answer headers show the reported model only when the answer has one', () => {
  assert.equal(answerModelLabel({ requested: 'alias', actual: 'reported-snapshot' }), 'reported-snapshot');
  assert.equal(answerModelLabel({ requested: 'alias', actual: null }), '');
  assert.equal(answerModelLabel(undefined), '');
});

test('article inputs accept Japanese prose, deduplicate URLs, and retain balanced parentheses', () => {
  assert.deepEqual(articleUrls('読む（https://example.com/wiki/A_(B)）。 https://example.com/wiki/A_(B)'),
    ['https://example.com/wiki/A_(B)']);
});

test('model formatting never turns raw HTML or script URLs into executable markup', () => {
  const rendered = markdown('## メモ\n**引用** と [資料](https://example.com)\n<img src=x onerror=alert(1)>\n[攻撃](javascript:alert(1))');
  assert.match(rendered, /<strong>引用<\/strong>/);
  assert.match(rendered, /href="https:\/\/example.com\/"/);
  assert.doesNotMatch(rendered, /<img|href="javascript:/);
  assert.equal(safeUrl('file:///etc/passwd'), '');
  assert.equal(imageUrl({ type: 'image/svg+xml', data: 'AAAA' }), '');
  assert.equal(imageUrl({ type: 'image/gif', data: 'AAAA' }), '');
  assert.equal(imageUrl({ type: 'image/webp', data: 'AAAA' }), 'data:image/webp;base64,AAAA');
});

test('formatted selections resolve to an exact slice of the original reply', () => {
  const source = '## 思ったこと\r\nまず **この視点** と [資料](https://example.com)。\n次の話題です。';
  const html = markdown(source, true);
  const spans = [...html.matchAll(/<span data-offset="(\d+)">([^<&]+)<\/span>/g)]
    .map(([, offset, text]) => ({ dataset: { offset }, firstChild: { length: text.length, text } }));
  const a = spans.findIndex(s => s.firstChild.text === 'この視点');
  const b = spans.findIndex(s => s.firstChild.text === '次の話題です。');
  const inside = new Set(spans.slice(a,b + 1).map(s => s.firstChild));
  const range = { intersectsNode: node => inside.has(node), startContainer: spans[a].firstChild, startOffset: 1, endContainer: spans[b].firstChild, endOffset: 3 };
  assert.equal(selectedSource({ querySelectorAll: () => spans }, range, source), 'の視点** と [資料](https://example.com)。\n次の話');
});

test('overview keeps the first reply anchored through failures and later partial responses', () => {
  const thread = { messages: [{ role: 'assistant', text: '' }, { role: 'user', text: 'もっと' }, { role: 'assistant', text: '次の返事' }, { role: 'assistant', text: '' }] };
  assert.deepEqual(replyPreview(thread), { first: '', latest: '次の返事' });
  thread.messages[0].text = '最初の返事';
  assert.deepEqual(replyPreview(thread), { first: '最初の返事', latest: '次の返事' });
});

test('multiple quotes append after existing prose and keep their source offsets through surrounding edits', () => {
  const first = { messageId: 'a1', text: 'first line\nsecond line' };
  const second = { messageId: 'a2', text: '別の観点' };
  let draft = appendQuote({ text: 'まず一言。', quotes: [] }, first);
  draft.text += 'ここに賛成。';
  draft = appendQuote(draft, second);
  draft.text += 'もう少し聞きたい。';
  const extra = '追加の一行。\n';
  const shifted = quotesAfterEdit(draft.text, extra + draft.text, draft.quotes);
  const parts = replyParts(extra + draft.text, shifted);
  assert.deepEqual(parts.map(p => p.quote?.messageId || p.text.trim()), ['追加の一行。\nまず一言。', 'a1', 'ここに賛成。', 'a2', 'もう少し聞きたい。']);
  const editedQuote = draft.text.replace('first line', 'edited');
  assert.deepEqual(quotesAfterEdit(draft.text, editedQuote, draft.quotes).map(q => q.messageId), ['a2']);
});

test('copying a message preserves original paragraphs and includes a separately stored legacy quote once', () => {
  const text = 'まず一段落。\n\n次の段落です。\n続きです。';
  assert.equal(messageBodyText({ text }), text);
  const quote = { messageId: 'a', text: '一行目\n二行目' };
  const reply = appendQuote({ text, quotes: [] }, quote);
  assert.equal(messageBodyText(reply), reply.text);
  assert.equal(messageBodyText({ text, quote }), '> 一行目\n> 二行目\n\n' + text);
});
