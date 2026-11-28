import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdown, userMarkdown } from '../public/view.js';

test('single newlines and blank lines in a user post have distinct spacing', () => {
  assert.equal(userMarkdown('一行\r\n二行\n\n次の段落'), '<p>一行<br>二行</p><p>次の段落</p>');
  assert.equal(markdown('一行\n二行'), '<p>一行</p><p>二行</p>');
  assert.equal(userMarkdown('文章\n> 引用\n感想'), '<p>文章</p><blockquote>引用</blockquote><p>感想</p>');
  assert.equal(userMarkdown('文章\n- 一個\n- 二個\n終わり'), '<p>文章</p><ul><li>一個</li><li>二個</li></ul><p>終わり</p>');
});
