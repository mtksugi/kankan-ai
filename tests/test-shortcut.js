import assert from 'node:assert/strict';
import test from 'node:test';
import { bindSubmitShortcut } from '../public/compose.js';

for (const [platform, modifier, other, aria, label] of [
  ['MacIntel', 'metaKey', 'ctrlKey', 'Meta+Enter', '⌘＋Enter'],
  ['Win32', 'ctrlKey', 'metaKey', 'Control+Enter', 'Ctrl＋Enter'],
  ['Linux', 'ctrlKey', 'metaKey', 'Control+Enter', 'Ctrl＋Enter'],
]) {
  test(platform + ' advertises and submits with its platform shortcut', () => {
    const button = { setAttribute(name, value) { assert.equal(name, 'aria-keyshortcuts'); assert.equal(value, aria); } };
    let submitted = 0, prevented = 0, keydown;
    const input = {
      addEventListener(name, fn) { assert.equal(name, 'keydown'); keydown = fn; },
      closest: () => null,
      form: { requestSubmit(submitter) { assert.equal(submitter, button); submitted++; } },
    };
    bindSubmitShortcut(input, button, platform);
    assert.equal(button.title, label + ' で送信');
    const key = { key: 'Enter', [modifier]: true, preventDefault() { prevented++; } };
    for (const ignored of [
      { [modifier]: false }, { [modifier]: false, [other]: true }, { [other]: true },
      { key: 'a' }, { isComposing: true }, { keyCode: 229 }, { repeat: true }, { shiftKey: true }, { altKey: true },
    ]) keydown({ ...key, ...ignored });
    button.disabled = true;
    keydown(key);
    assert.equal(submitted, 0);
    assert.equal(prevented, 0);
    button.disabled = false;
    keydown(key);
    assert.equal(submitted, 1);
    assert.equal(prevented, 1);
  });
}
