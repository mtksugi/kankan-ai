import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { learn } from '../server/memory.js';

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  return {
    store,
    say(text, themeId = 'one', messageId = null) {
      learn({ db: store.db, text, themeId, participantId: messageId ? 'claude' : null, messageId });
    },
  };
}

test('records an explicit statement with the exact user-authored evidence and respects edits', t => {
  const { store, say } = fixture(t);
  say('僕はコーヒーが好き。');
  const [memory] = store.memories();
  assert.equal(memory.kind, 'explicit');
  assert.deepEqual(memory.sources, [{ themeId: 'one', participantId: null, messageId: null, text: '僕はコーヒーが好き。' }]);
  store.changeMemory(memory.id, '浅煎りのコーヒーをよく飲む。');
  say('僕はコーヒーが好き。', 'two', 'u2');
  assert.equal(store.memories()[0].text, '浅煎りのコーヒーをよく飲む。');
  assert.equal(store.memories()[0].sources.length, 2);
  store.changeMemory(memory.id, null);
  say('私はコーヒーが好きです。', 'three');
  assert.deepEqual(store.memories(), []);
});

test('does not turn quotations, links, questions or generalizations into a personality trait', t => {
  const { store, say } = fixture(t);
  say('人間は変化を嫌う。\n> 僕は探検が好き。\n「僕は魚が好き。」と彼が言っていた。');
  say('僕はコーヒーが好き？\n僕は今日だけは散歩が好き。\nhttps://example.org');
  assert.deepEqual(store.memories(), []);
});

test('infers repeated freely named interests across distinct themes and links to the supporting turns', t => {
  const { store, say } = fixture(t);
  say('哲学の観点から考えてみたい。');
  say('哲学について教えて。', 'one', 'u1');
  assert.deepEqual(store.memories(), []);
  say('哲学の立場ではどう考える？', 'two', 'u2');
  let [memory] = store.memories();
  assert.match(memory.text, /哲学/);
  assert.equal(memory.kind, 'inferred');
  assert.deepEqual(memory.sources.map(ref => ref.themeId), ['one', 'two']);
  assert.equal(memory.sources[1].messageId, 'u2');
  for (const theme of ['one', 'two']) say('レトロゲーム保存について知りたい。', theme);
  assert.ok(store.memories().some(item => item.text.startsWith('レトロゲーム保存')));
  store.changeMemory(memory.id, null);
  say('哲学について教えて。', 'three');
  assert.ok(store.memories().every(item => item.id !== memory.id));
});

test('learns a conversational self-description even when followed by an explanation', t => {
  const { store, say } = fixture(t);
  say('ぼくってさ、口下手だし、そんなに多くの言葉を簡単には紡げない。');
  assert.equal(store.memories()[0].text, '自分は口下手。');
});

test('importing an already recorded item preserves its conversation origin and source', t => {
  const { store, say } = fixture(t);
  say('私は水彩画が好きです。');
  const [automatic] = store.memories();
  assert.equal(automatic.origin, 'conversation');
  assert.equal(store.importMemories([{ kind: automatic.kind, text: automatic.text }]), 0);
  assert.deepEqual(store.memories(), [automatic]);
});
