import assert from 'node:assert/strict';
import test from 'node:test';
import { submitWithShortcut } from '../public/compose.js';

test('Ctrl+Enter submits once via the enabled composer and respects IME confirmation', () => {
  let count = 0;
  const button = { disabled: false };
  const target = {
    matches: () => true, closest: () => null, readOnly: false,
    form: { querySelector: () => button, requestSubmit: submitter => { assert.equal(submitter, button); count++; } },
  };
  const key = { key: 'Enter', ctrlKey: true, target, preventDefault() {} };
  for (const ignored of [{ ctrlKey: false }, { isComposing: true }, { keyCode: 229 }, { repeat: true }, { shiftKey: true }]) {
    submitWithShortcut({ ...key, ...ignored });
  }
  button.disabled = true;
  submitWithShortcut(key);
  assert.equal(count, 0);
  button.disabled = false;
  submitWithShortcut(key);
  assert.equal(count, 1);
});
