import { randomBytes } from 'node:crypto';

export const newModelMarker = () => '[[KANKAN_MODEL_' + randomBytes(6).toString('hex') + ':';

export function modelInstruction(marker) {
  return 'まず通常どおり質問に答えてください。本文の後で、今回あなた自身が回答に使用したモデル名を確認してください。'
    + '分かる場合だけその名前を、正確な名前が不明なら UNKNOWN を使います。設定・過去の回答から推測しないでください。'
    + '最後に改行して ' + marker + 'モデル名]] の形式の1行を付けてください。「モデル名」を実際の名前か UNKNOWN に置き換え、コードブロックや説明を付けないでください。';
}

function modelFromLine(line) {
  if (line.length >= 130) return;
  const match = /^([\p{L}\p{N}][\p{L}\p{N} ._:/()+-]{0,95})\]\]`?\s*$/iu.exec(line);
  if (!match) return;
  const name = match[1].trim();
  if (/^model$|不明|分から|わから|わかりません|確認でき|非公開|未報告|未確認|モデル名/iu.test(name) || /\b(?:unknown|unavailable|unspecified|unreported|undisclosed|uncertain|unconfirmed|unable|cannot|not|none|n\/a|null|no access|no idea|idk|model[ _-]?(?:id|name)|do not know|dont know|unsure|no information)\b/iu.test(name)) return;
  return name;
}

// Hold only a possible marker prefix and the single line break before it. Body
// text streams immediately, including long Markdown lines that never end in a newline.
function safeBodyEnd(text, marker) {
  let end = text.length;
  for (let size = Math.min(marker.length - 1, text.length); size > 0; size--) {
    if (text.endsWith(marker.slice(0, size))) {
      end -= size;
      break;
    }
  }
  // Keep a possible Markdown inline wrapper until the next chunk identifies it.
  if (text[end - 1] === '`') end--;
  if (text[end - 1] === '\n') end--;
  if (text[end - 1] === '\r') end--;
  return end;
}

export async function* separateModelReport(chunks, marker, onModel) {
  let pending = '';
  let reportLine = null;
  let separator = '';
  let reported;
  let hasBody = false;
  let failure;
  try {
    for await (const chunk of chunks) {
      let input = pending + chunk;
      pending = '';
      let output = '';
      while (input) {
        if (reportLine !== null) {
          const end = input.indexOf('\n');
          const fragment = end < 0 ? input : input.slice(0, end);
          // Keep an oversized disclosure invalid without holding an unbounded line.
          reportLine += fragment.slice(0, Math.max(0, 130 - reportLine.length));
          if (end < 0) break;
          reported = modelFromLine(reportLine);
          reportLine = null;
          input = input.slice(end + 1);
          continue;
        }
        const markerAt = input.indexOf(marker);
        if (markerAt < 0) {
          const end = safeBodyEnd(input, marker);
          if (end) {
            output += separator + input.slice(0, end);
            separator = '';
          }
          pending = input.slice(end);
          break;
        }
        const before = input.slice(0, markerAt);
        const lineBreak = before.match(/(\r?\n)?`?$/u);
        output += separator + before.slice(0, lineBreak.index);
        separator = lineBreak[1] || '';
        input = input.slice(markerAt + marker.length);
        reportLine = '';
      }
      if (output) {
        hasBody ||= Boolean(output.trim());
        yield output;
      }
    }
  } catch (error) {
    failure = error;
  }
  if (reportLine !== null) reported = modelFromLine(reportLine);
  // Even a failed run keeps visible text that briefly looked like a marker prefix.
  const partialMarker = pending.trimStart().replace(/^`/u, '');
  const internal = partialMarker.startsWith('[[KANKAN_MODEL_') && marker.startsWith(partialMarker);
  if (pending && !internal) {
    hasBody ||= Boolean(pending.trim());
    yield separator + pending;
  }
  if (failure) throw failure;
  if (!hasBody) throw new Error('表示できる回答本文を取得できませんでした。');
  if (reported) onModel?.(reported, 'self-reported');
}
