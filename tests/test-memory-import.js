import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryCandidates } from '../public/memory-import.js';

test('a complete Markdown reply yields only bullet items with their original sections', () => {
  const text = [
    '```markdown', 'このようにまとめました。', '', '## 1. 僕が自分で話したこと', '',
    '- 鉢植えは窓辺に置いている。', '* 水やりの日を記録している。',
    '## 2. 会話からそう見えること', '### 観察と記録', '',
    '- 違いを比べるのが好きなようだ（若葉を見比べた）。', '', '最後にまとめます。', '```',
  ].join('\r\n');
  assert.deepEqual(memoryCandidates(text), [
    { kind: 'explicit', text: '鉢植えは窓辺に置いている。' },
    { kind: 'explicit', text: '水やりの日を記録している。' },
    { kind: 'inferred', text: '違いを比べるのが好きなようだ（若葉を見比べた）。' },
  ]);
});

test('recognizes headings from the guide, preserves wrapping and leaves unlabelled candidates for review', () => {
  const text = ['- 分類は未確定。', '1. **私が自分で話したこと**', '- 春には種をまく。', '  翌日から観察する。',
    '【会話から推測できる傾向】', '1. 色の変化に関心がありそう。', '', '```js', '- コードの例', '```', 'まとめ。'].join('\n');
  assert.deepEqual(memoryCandidates(text), [
    { kind: '', text: '分類は未確定。' },
    { kind: 'explicit', text: '春には種をまく。\n翌日から観察する。' },
    { kind: 'inferred', text: '色の変化に関心がありそう。' },
  ]);
  assert.deepEqual(memoryCandidates('前置き\n```markdown\n- 一つの候補\n```\nまとめ'), [{ kind: '', text: '一つの候補' }]);
  assert.deepEqual(memoryCandidates('要約のみ。'), []);
});
