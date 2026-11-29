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
});

test('ordinary lines yield distinct candidates without splitting sentences or assuming their author', () => {
  const source = ' 朝の散歩が好きです。雨でも歩きます。\r\n\r\n 音楽も好きです。';
  const expected = ['朝の散歩が好きです。雨でも歩きます。', '音楽も好きです。'];
  assert.deepEqual(memoryCandidates(source), expected.map(text => ({ kind: '', text })));
  assert.deepEqual(memoryCandidates(source, true), expected.map(text => ({ kind: 'explicit', text })));
  assert.deepEqual(memoryCandidates(' \n\t'), []);
  assert.deepEqual(memoryCandidates(' \n\t', true), []);
});

test('self-authored text accepts plain and list lines together and keeps the user’s own words', () => {
  const source = '駅まで歩く\n- 雨の日は本を読む。\n推測について考えるのが好き';
  assert.deepEqual(memoryCandidates(source, true).map(item => item.text), [
    '駅まで歩く', '雨の日は本を読む。', '推測について考えるのが好き',
  ]);
});

test('AI sections may contain unbulleted notes and formatted lists in the same response', () => {
  assert.deepEqual(memoryCandidates([
    '以下にまとめました。', '## 私が自分で話したこと', '朝は歩きます。', '### 仕事', '庭で草花を育てます。',
    '## 会話からの推測', '- 観察が好きなようです。', '', '以上です。',
  ].join('\n')), [
    { kind: 'explicit', text: '朝は歩きます。' },
    { kind: 'explicit', text: '庭で草花を育てます。' },
    { kind: 'inferred', text: '観察が好きなようです。' },
  ]);
  assert.deepEqual(memoryCandidates('## メモ\n---\n```js\n- 例\n```'), []);
});

test('plain sentences mentioning deduction survive even without sentence punctuation', () => {
  assert.deepEqual(memoryCandidates('推測しながら読むのが好き\n自己申告を大切にする'), [
    { kind: '', text: '推測しながら読むのが好き' }, { kind: '', text: '自己申告を大切にする' },
  ]);
  assert.deepEqual(memoryCandidates('私が自分で話したこと\n観察が好き\n会話からそう見えること\n形を比べる傾向がある'), [
    { kind: 'explicit', text: '観察が好き' }, { kind: 'inferred', text: '形を比べる傾向がある' },
  ]);
});
