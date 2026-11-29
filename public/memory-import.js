import { api, esc } from './view.js';

const kinds = [
  ['explicit', '本人の発言'],
  ['inferred', '会話からの推測'],
  ['', '分類を確認する候補'],
];

function headingKind(line) {
  const title = line.replace(/^#{1,6}\s*/, '').replace(/^[\d０-９]+[.)．、）]\s*/, '')
    .replace(/\*\*|__|[「」【】]/g, '').replace(/[：:]$/, '').trim();
  if (title.length > 65 || /[。！？!?]/.test(title)) return null;
  if (/推測|推察|推論|そう見える|見えること|うかがえる|読み取れる|にじみ出る/.test(title)) return 'inferred';
  if (/自己申告|本人の発言|明言した|(?:自分|本人|私|僕|わたし|ぼく)(?:で|が)?(?:直接|明確に|明示的に)?(?:話した|語った|伝えた|言った|明示した)/.test(title)) return 'explicit';
  return null;
}

export function memoryCandidates(source) {
  const lines = source.trim().split(/\r\n?|\n/);
  if (/^```(?:markdown|md)?\s*$/i.test(lines[0]) && lines.at(-1).trim() === '```') {
    lines.shift();
    lines.pop();
  }

  const items = [];
  let kind = '', fence = null, previous = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      if (fence === null) fence = /^```(?:markdown|md)$/i.test(line) ? 'markdown' : 'code';
      else if (line === '```') fence = null;
      previous = null;
      continue;
    }
    if (fence === 'code') continue;
    const bullet = line.match(/^(?:[-*+・]|\d+[.)])\s+(.+)/);
    // Numbered section labels can look like list items. Classify headings, never the contents of a bullet.
    const heading = /^\d+[.)]\s+/.test(line) || !bullet ? headingKind(line) : null;
    if (heading) {
      kind = heading;
      previous = null;
    } else if (bullet) {
      previous = { kind, text: bullet[1].trim() };
      items.push(previous);
    } else if (line && previous && /^\s+/.test(raw) && !/^#{1,6}\s/.test(line)) {
      previous.text += '\n' + line;
    } else {
      previous = null;
      if (/^#{1,2}\s/.test(line)) kind = '';
    }
  }
  return items;
}

export function bindMemoryImport(details, onSaved, notify) {
  details.innerHTML = `<summary>メモを取り込む</summary>
    <form class="memory-paste"><label for="memory-import-text">普段使っているAIの回答</label>
      <textarea id="memory-import-text" rows="5" placeholder="見出しと箇条書きをまとめて貼り付け"></textarea>
      <button class="quiet">候補を確認</button><p role="status"></p></form>
    <form id="memory-candidates" hidden><p tabindex="-1" class="memory-review-title">共有したい項目を選んでください。</p>
      <div class="memory-groups"></div>
      <div class="memory-import-actions"><button type="button" class="quiet" data-back>貼り付けに戻る</button>
        <button id="save-memory-items" class="primary">選んだ0件を登録</button></div><p role="status"></p></form>`;
  const paste = details.querySelector('.memory-paste');
  const input = paste.querySelector('textarea');
  const preview = details.querySelector('#memory-candidates');
  const groups = preview.querySelector('.memory-groups');
  const save = preview.querySelector('.primary');
  const status = preview.querySelector('[role=status]');
  let lastSource = null;

  function selection() {
    return [...groups.querySelectorAll('input:checked')].map(box => {
      const row = box.closest('.memory-choice');
      return { text: row.querySelector('.memory-choice-text').textContent, kind: row.querySelector('select').value };
    });
  }
  function update() {
    const selected = selection();
    save.textContent = `選んだ${selected.length}件を登録`;
    save.disabled = !selected.length || selected.some(item => !item.kind);
    status.textContent = selected.some(item => !item.kind) ? '選んだ項目の分類を指定してください。' : '';
  }

  paste.onsubmit = event => {
    event.preventDefault();
    if (lastSource !== input.value) {
      const items = memoryCandidates(input.value);
      if (!items.length) {
        paste.querySelector('[role=status]').textContent = '箇条書きが見つかりません。各項目の先頭に「- 」を付けてください。';
        input.focus();
        return;
      }
      groups.innerHTML = kinds.map(([kind, label]) => {
        const entries = items.filter(item => item.kind === kind);
        if (!entries.length) return '';
        return `<fieldset><legend>${label}</legend>${entries.map(item => `<div class="memory-choice">
          <label><input type="checkbox"><span class="memory-choice-text">${esc(item.text)}</span></label>
          <label class="memory-choice-kind">登録時の分類 <select>${kind ? '' : '<option value="">選んでください</option>'}
          ${kinds.filter(([key]) => key).map(([key, name]) => `<option value="${key}"${kind === key ? ' selected' : ''}>${name}</option>`).join('')}</select></label></div>`).join('')}</fieldset>`;
      }).join('');
      lastSource = input.value;
    }
    paste.querySelector('[role=status]').textContent = '';
    paste.hidden = true;
    preview.hidden = false;
    update();
    preview.querySelector('.memory-review-title').focus();
  };
  preview.onchange = update;
  preview.querySelector('[data-back]').onclick = () => {
    preview.hidden = true;
    paste.hidden = false;
    input.focus();
  };
  preview.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled || preview.inert) return;
    preview.inert = true;
    status.textContent = '登録中…';
    try {
      const { added } = await api('memories', 'POST', { items: selection() });
      await onSaved();
      if (!details.isConnected) return;
      paste.reset();
      lastSource = null;
      groups.replaceChildren();
      paste.hidden = false;
      preview.hidden = true;
      details.open = false;
      details.querySelector('summary').focus();
      notify(added ? `${added}件のメモを登録しました。` : '選んだメモはすでに登録されています。');
    } catch (err) {
      status.textContent = err.message;
    } finally { preview.inert = false; }
  };
}
