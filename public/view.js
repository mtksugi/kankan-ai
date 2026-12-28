import { imageTypes } from './input-policy.js';

// User text and model output are always escaped, including text that looks like HTML.
export function esc(value = '') {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function safeUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

export function link(label, href) {
  const url = safeUrl(href);
  return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
}

export function articleUrls(text) {
  return [...new Set((text.match(/https?:\/\/[^\s<>「」『』。、「」（）]+/g) || [])
    .map(url => url.replace(/[.,!?;:、。]+$/, '').replace(/\)+$/, match => {
      const open = (url.match(/\(/g) || []).length;
      const close = (url.match(/\)/g) || []).length;
      return match.slice(0, Math.max(0, match.length - Math.max(0, close - open)));
    })).filter(safeUrl))];
}

// Source offsets let a browser selection identify the exact original Markdown excerpt.
function literal(text, offset, track) {
  return track ? '<span data-offset="' + offset + '">' + esc(text) + '</span>' : esc(text);
}
function inline(text, offset, track, inCell = false) {
  const render = inCell ? tableLiteral : literal;
  const tokens = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)\)|https?:\/\/[^\s<>"「」『』。、）]+|\*\*([^*\n]+)\*\*/g;
  let html = '', at = 0;
  for (const match of text.matchAll(tokens)) {
    html += render(text.slice(at, match.index), offset + at, track);
    const [token, code, label, href, strong] = match;
    const start = offset + match.index;
    if (code) html += '<code>' + render(code, start + 1, track) + '</code>';
    else if (strong) html += '<strong>' + render(strong, start + 2, track) + '</strong>';
    else {
      const url = href || articleUrls(token)[0];
      const dest = safeUrl(inCell ? url?.replaceAll('\\|', '|') : url);
      if (!dest) html += render(token, start, track);
      else {
        html += '<a target="_blank" rel="noopener noreferrer" href="' + esc(dest) + '">' +
          render(label || url, start + (href ? 1 : 0), track) + '</a>';
        if (!href) html += render(token.slice(url.length), start + url.length, track);
      }
    }
    at = match.index + token.length;
  }
  return html + render(text.slice(at), offset + at, track);
}

// Escaped pipes remain selectable at their original offsets, including inside inline markup.
function tableLiteral(text, offset, track) {
  if (!text.includes('\\|')) return literal(text, offset, track);
  let html = '', start = 0;
  for (const match of text.matchAll(/\\\|/g)) {
    html += literal(text.slice(start, match.index), offset + start, track);
    start = match.index + 1;
  }
  return html + literal(text.slice(start), offset + start, track);
}

function tableCells(line, offset) {
  const cells = [];
  const trimmed = line.trim();
  let start = line.indexOf(trimmed);
  const end = start + trimmed.length;
  const append = stop => {
    const raw = line.slice(start, stop);
    const text = raw.trim();
    cells.push({ text, offset: offset + start + raw.indexOf(text) });
  };
  if (line[start] === '|') start++;
  let escaped = false;
  for (let i = start; i < end; i++) {
    if (line[i] === '|' && !escaped) {
      append(i);
      start = i + 1;
    }
    escaped = line[i] === '\\' && !escaped;
  }
  if (start < end) append(end);
  return cells;
}

function tableColumns(line, delimiter, offset) {
  if ((!line.includes('|') && !delimiter.includes('|')) || !/^ {0,3}[:|-][\t :|-]*$/.test(delimiter)) return null;
  const columns = tableCells(delimiter, 0);
  if (!columns.length || !columns.every(c => /^:?-+:?$/.test(c.text))) return null;
  const header = tableCells(line, offset);
  if (header.length !== columns.length) return null;
  // A literal escaped pipe in prose followed by a rule is not a table delimiter.
  if (header.length === 1 && header[0].text === line.trim() && !delimiter.includes('|')) return null;
  const alignments = columns.map(({ text }) => {
    if (text.startsWith(':')) return text.endsWith(':') ? 'center' : 'left';
    return text.endsWith(':') ? 'right' : '';
  });
  return { header, alignments };
}

function tableRow(cells, alignments, tag, track) {
  const entries = cells.slice(0, alignments.length).map(({ text, offset }, index) => {
    const align = alignments[index];
    const attrs = (tag === 'th' ? ' scope="col"' : '') + (align ? ' class="align-' + align + '"' : '');
    return '<' + tag + attrs + '>' + inline(text, offset, track, true) + '</' + tag + '>';
  });
  // Represent a run of missing values without multiplying the size of sparse tables.
  const missing = alignments.length - entries.length;
  if (missing) entries.push(missing === 1 ? '<td></td>' : '<td colspan="' + missing + '"></td>');
  return '<tr>' + entries.join('') + '</tr>';
}

export function markdown(text = '', track = false, joinLines = false) {
  const html = [];
  let codeStart = null, list = '', table = null;
  const paragraph = [];
  const closeParagraph = () => {
    if (paragraph.length) html.push('<p>' + paragraph.join('<br>') + '</p>');
    paragraph.length = 0;
  };
  const closeList = () => { if (list) html.push('</' + list + '>'); list = ''; };
  const closeTable = () => {
    if (table) html.push('</tbody></table></div>');
    table = null;
  };
  const closeCode = end => {
    const body = text.slice(codeStart, end).replace(/\r?\n$/, '');
    // Split code lines to preserve source positions across CRLF conversion in HTML.
    const lines = [...body.matchAll(/([^\r\n]*)(\r?\n|$)/g)].filter(m => m[0].length);
    html.push('<pre><code>' + lines.map(m => literal(m[1], codeStart + m.index, track) + (m[2] ? '\n' : '')).join('') + '</code></pre>');
    codeStart = null;
  };
  const lines = [...text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i], line = match[1], offset = match.index;
    if (/^\s*```/.test(line)) {
      closeTable();
      closeParagraph();
      closeList();
      if (codeStart === null) codeStart = offset + match[0].length;
      else closeCode(offset);
      continue;
    }
    if (codeStart !== null) continue;

    const rule = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
    const item = line.match(/^(\s*(?:(\d+)\.|[-*])\s+)(.+)/);
    const block = line.match(/^(#{1,6}\s+|>\s?)(.*)/);
    if (table && !rule && !item && !block && line.trim()) {
      html.push(tableRow(tableCells(line, offset), table, 'td', track));
      continue;
    }
    closeTable();
    if (rule) {
      closeParagraph();
      closeList();
      html.push('<hr>');
      continue;
    }
    if (item) {
      closeParagraph();
      const type = item[2] ? 'ol' : 'ul';
      if (list !== type) { closeList(); list = type; html.push('<' + type + '>'); }
      html.push('<li>' + inline(item[3], offset + item[1].length, track) + '</li>');
      continue;
    }
    closeList();
    if (block) {
      closeParagraph();
      const tag = block[1].startsWith('>') ? 'blockquote' : 'h3';
      html.push('<' + tag + '>' + inline(block[2], offset + block[1].length, track) + '</' + tag + '>');
    } else if (line.trim()) {
      const columns = tableColumns(line, lines[i + 1]?.[1] ?? '', offset);
      if (columns) {
        closeParagraph();
        table = columns.alignments;
        html.push('<div class="markdown-table" tabindex="0" role="group" aria-label="表"><table><thead>', tableRow(columns.header, table, 'th', track), '</thead><tbody>');
        i++;
        continue;
      }
      paragraph.push(inline(line, offset, track));
      if (!joinLines) closeParagraph();
    } else closeParagraph();
  }
  closeTable();
  closeList();
  closeParagraph();
  if (codeStart !== null) closeCode(text.length);
  return html.join('');
}

// User paragraphs follow their own blank lines, including inside the opening post.
export function userMarkdown(text) {
  return markdown(text, false, true);
}

export function selectedSource(block, range, source) {
  // Safari may report an element boundary when the selection begins or ends at a line break.
  let first = null, last = null;
  for (const span of block.querySelectorAll('[data-offset]')) {
    const node = span.firstChild;
    if (!node || !range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (end <= start) continue;
    const offset = Number(span.dataset.offset);
    first ??= offset + start;
    last = offset + end;
  }
  return first === null ? '' : source.slice(first, last);
}

export function excerpt(text = '') {
  return text.replace(/\[([^\]]+)\]\(https?:\/\/[^\s]+\)/g, '$1').replace(/^\s*#{1,6}\s+/gm, '').replace(/\*\*|```/g, '').trim();
}

export function replyPreview(thread) {
  const answers = thread.messages.filter(message => message.role === 'assistant');
  return {
    first: excerpt(answers[0]?.text),
    latest: excerpt(answers.slice(1).findLast(message => message.text)?.text),
  };
}

export function route(themeId, participantId, messageId) {
  return '#/theme/' + [themeId, participantId, messageId].filter(Boolean).map(encodeURIComponent).join('/');
}

export function badge(provider) {
  const symbols = { chatgpt: 'G', claude: '✳', agy: 'A', grok: '𝕏' };
  const key = Object.hasOwn(symbols, provider.id) ? provider.id : 'other';
  return `<span aria-hidden="true" class="badge ${key}">${esc(symbols[key] || provider.name.slice(0, 1))}</span>`;
}

export async function api(path, method = 'GET', data, signal) {
  const options = { method, signal };
  if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const response = await fetch('/api/' + path, options);
  if (response.status === 204) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || '読み込みに失敗しました。');
  return body;
}

export function imageUrl(image) {
  return imageTypes.includes(image.type) && /^[A-Za-z0-9+/=]+$/.test(image.data)
    ? 'data:' + image.type + ';base64,' + image.data : '';
}
