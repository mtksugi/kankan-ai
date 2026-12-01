// start is a UTF-16 offset in the submitted textarea value, just like selectionStart.
export function quoteBlock(excerpt) {
  return excerpt.replace(/\r\n?/g, '\n').split('\n').map(line => '> ' + line).join('\n');
}

export function messageBodyText(message) {
  // Older replies stored the quoted passage separately from the typed text.
  if (message.quote) return [quoteBlock(message.quote.text), message.text].filter(Boolean).join('\n\n');
  return message.text;
}

export function appendQuote(draft, selected) {
  const separator = draft.text && !draft.text.endsWith('\n') ? '\n\n' : '';
  const start = draft.text.length + separator.length;
  return {
    text: draft.text + separator + quoteBlock(selected.text) + '\n\n',
    quotes: [...draft.quotes, { start, messageId: selected.messageId, text: selected.text }],
  };
}

// Move intact quotes with an edit or paste before them. An edited excerpt becomes
// ordinary Markdown instead of linking altered words back to an AI's reply.
export function quotesAfterEdit(before, after, quotes) {
  if (!quotes.length || before === after) return quotes;
  let left = 0;
  while (left < before.length && left < after.length && before[left] === after[left]) left++;
  let oldRight = before.length, newRight = after.length;
  while (oldRight > left && newRight > left && before[oldRight - 1] === after[newRight - 1]) {
    oldRight--;
    newRight--;
  }
  const kept = [];
  for (const quote of quotes) {
    if (quote.start + quoteBlock(quote.text).length <= left) kept.push(quote);
    else if (quote.start >= oldRight) kept.push({ ...quote, start: quote.start + newRight - oldRight });
  }
  return kept;
}

export function replyParts(text, quotes) {
  const parts = [];
  let cursor = 0;
  for (const quote of quotes) {
    if (quote.start > cursor) parts.push({ text: text.slice(cursor, quote.start) });
    parts.push({ quote });
    cursor = quote.start + quoteBlock(quote.text).length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts;
}
