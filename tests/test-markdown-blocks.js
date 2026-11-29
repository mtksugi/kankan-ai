import assert from 'node:assert/strict';
import test from 'node:test';
import { markdown, userMarkdown } from '../public/view.js';

test('rules separate paragraphs and lists, and fenced examples remain literal', () => {
  for (const render of [markdown, userMarkdown]) {
    assert.equal(render('本文\n---\n続き'), '<p>本文</p><hr><p>続き</p>');
    assert.equal(render('- 項目\n* * *\n___'), '<ul><li>項目</li></ul><hr><hr>');
    assert.equal(render('見積もり---概算\n\n--'), '<p>見積もり---概算</p><p>--</p>');
    const example = '---\n| 見出し |\n| --- |';
    assert.equal(render('```md\n' + example + '\n```'), '<pre><code>' + example + '</code></pre>');
  }
});

test('pipe tables render aligned headers and inline markup in user and assistant messages', () => {
  const source = '朝 | 昼 | 夜\r\n:--- | :-: | ---:\r\n**晴れ** | `a\\|b` | [予報](https://example.com)\r\n\r\n本文';
  for (const render of [markdown, userMarkdown]) {
    const html = render(source);
    assert.match(html, /<thead><tr><th scope="col" class="align-left">朝<\/th><th scope="col" class="align-center">昼<\/th><th scope="col" class="align-right">夜<\/th>/);
    assert.match(html, /<td class="align-left"><strong>晴れ<\/strong><\/td><td class="align-center"><code>a\|b<\/code><\/td>/);
    assert.match(html, /<td class="align-right"><a [^>]+href="https:\/\/example.com\/">予報<\/a>/);
    assert.match(html, /<\/tbody><\/table><\/div><p>本文<\/p>$/);
  }
});

test('only complete matching delimiter rows create a table, and data cells remain escaped', () => {
  assert.doesNotMatch(markdown('| a | b |\n| --- |'), /<table>/);
  assert.doesNotMatch(markdown('a\\|b\n---'), /<table>/);
  assert.doesNotMatch(markdown('a | b\n| -- | :'), /<table>/);
  assert.match(markdown('a | b\n| -- | :-'), /<table>/);
  const html = markdown('| 名前 | 値 |\n|---|---|\n|<img src=x>|[値](javascript:example)|extra|\n| 短い |\n> 補足');
  assert.doesNotMatch(html, /<img|href="javascript:|extra/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /<td>短い<\/td><td><\/td>/);
  assert.match(html, /<\/table><\/div><blockquote>補足<\/blockquote>/);
});

test('tracked text in a table maps to original positions across escapes, CRLF and inline markup', () => {
  const source = '| 🪴 | 月 |\r\n| --- | --- |\r\n| **春\\|夏** | [記録](https://example.com) |';
  const html = markdown(source, true);
  const visible = [];
  for (const [, offset, text] of html.matchAll(/<span data-offset="(\d+)">([^<]+)<\/span>/g)) {
    assert.equal(source.slice(+offset, +offset + text.length), text);
    visible.push(text);
  }
  assert.deepEqual(visible, ['🪴', '月', '春', '|夏', '記録']);
});
