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
  // Unformatted sentences can mention the same words as section headings.
  if (!/^(?:#{1,6}\s|\*\*|__|【|「)/.test(line)) {
    if (/^(?:自己申告|本人の発言|(?:私|僕|わたし|ぼく|本人|自分)(?:が)?(?:自分で|で|直接|明示的に)?(?:話した|語った|伝えた|言った|明言した|明示した)(?:こと|内容|事実))$/.test(title)) return 'explicit';
    if (/^(?:(?:会話|やり取り)から(?:の)?(?:そう見える|見える|うかがえる|読み取れる|にじみ出る|推測できる|推察できる)(?:こと|傾向|特徴|好み)|(?:(?:会話から|AI)の)?(?:推測|推察|推論))$/.test(title)) return 'inferred';
    return null;
  }
  if (/推測|推察|推論|そう見える|見えること|うかがえる|読み取れる|にじみ出る/.test(title)) return 'inferred';
  if (/自己申告|本人の発言|明言した|(?:自分|本人|私|僕|わたし|ぼく)(?:で|が)?(?:直接|明確に|明示的に)?(?:話した|語った|伝えた|言った|明示した)/.test(title)) return 'explicit';
  return null;
}

const listMarker = /^(?:[-*+・]|\d+[.)])\s+/;

export function memoryCandidates(source, selfAuthored = false) {
  const lines = source.trim().split(/\r\n?|\n/);
  if (selfAuthored) {
    return lines.map(raw => raw.trim().replace(listMarker, '').trim()).filter(Boolean)
      .map(text => ({ kind: 'explicit', text }));
  }
  if (/^```(?:markdown|md)?\s*$/i.test(lines[0]) && lines.at(-1).trim() === '```') {
    lines.shift();
    lines.pop();
  }

  const sections = [];
  let section, fence = null, previous = null;
  function startSection(kind) {
    section = { kind, bullets: [], prose: [] };
    sections.push(section);
    previous = null;
  }
  startSection('');
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      if (fence === null) fence = /^```(?:markdown|md)$/i.test(line) ? 'markdown' : 'code';
      else if (line === '```') fence = null;
      previous = null;
      continue;
    }
    if (fence === 'code') continue;
    const bullet = line.match(listMarker);
    // Numbered section labels can look like list items. Classify headings, never the contents of a bullet.
    const heading = /^\d+[.)]\s+/.test(line) || !bullet ? headingKind(line) : null;
    if (heading) {
      startSection(heading);
    } else if (bullet) {
      previous = { kind: section.kind, text: line.slice(bullet[0].length).trim() };
      section.bullets.push(previous);
    } else if (line && previous && /^\s+/.test(raw) && !/^#{1,6}\s/.test(line)) {
      previous.text += '\n' + line;
    } else {
      previous = null;
      if (/^#{1,2}\s/.test(line)) startSection('');
      else if (line && !/^#{3,6}\s|^(?:-{3,}|_{3,}|\*{3,})$/.test(line)) {
        section.prose.push({ kind: section.kind, text: line });
      }
    }
  }
  // In a structured AI reply, introductory and closing prose commonly surrounds the list.
  const structured = sections.some(part => part.kind || part.bullets.length);
  return sections.flatMap(part => {
    if (part.bullets.length) return part.bullets;
    return part.kind || !structured ? part.prose : [];
  });
}

export function bindMemoryImport(details, onSaved, notify) {
  details.innerHTML = `<summary>メモを取り込む</summary>
    <form class="memory-paste"><label for="memory-import-text">メモにしたい文章・AIの回答</label>
      <textarea id="memory-import-text" rows="5" aria-describedby="memory-import-hint" placeholder="朝の散歩が好きです。"></textarea>
      <p id="memory-import-hint">文章は1行ごとに候補になります。AIの回答は見出しと箇条書きも読み取ります。</p>
      <label class="memory-author"><input type="checkbox" name="selfAuthored">自分で書いた文章として取り込む</label>
      <button class="quiet">候補を確認</button><p role="status"></p></form>
    <form id="memory-candidates" hidden><p tabindex="-1" class="memory-review-title">共有したい項目を選んでください。 <button type="button" class="text-action" data-back>貼り付けに戻る</button></p>
      <div class="memory-import-actions">
        <div class="memory-selection"><span class="memory-total"></span>
          <button type="button" class="text-action" data-all>すべて選択</button>
          <button type="button" class="text-action" data-none>すべて解除</button></div>
        <button id="save-memory-items" class="primary">選んだ0件を登録</button>
        <p role="status"></p></div>
      <div class="memory-groups"></div></form>`;
  const paste = details.querySelector('.memory-paste');
  const input = paste.querySelector('textarea');
  const author = paste.elements.selfAuthored;
  const preview = details.querySelector('#memory-candidates');
  const groups = preview.querySelector('.memory-groups');
  const all = preview.querySelector('[data-all]');
  const none = preview.querySelector('[data-none]');
  const total = preview.querySelector('.memory-total');
  const save = preview.querySelector('.primary');
  const status = preview.querySelector('[role=status]');
  let lastSource = null, lastAuthor = false;

  function selection() {
    return [...groups.querySelectorAll('input:checked')].map(box => {
      const row = box.closest('.memory-choice');
      const kind = row.closest('fieldset').dataset.kind || row.querySelector('select').value;
      return { text: row.querySelector('.memory-choice-text').textContent, kind };
    });
  }
  function update() {
    const selected = selection();
    const count = groups.querySelectorAll('input').length;
    const needsKind = selected.some(item => !item.kind);
    total.textContent = `全${count}件`;
    all.disabled = selected.length === count;
    none.disabled = !selected.length;
    save.textContent = `選んだ${selected.length}件を登録`;
    save.disabled = !selected.length || needsKind;
    status.textContent = needsKind ? '分類が未確定の項目は、登録する分類を選んでください。' : '';
  }

  function selectAll(checked) {
    for (const box of groups.querySelectorAll('input')) box.checked = checked;
    update();
  }
  all.onclick = () => selectAll(true);
  none.onclick = () => selectAll(false);

  paste.onsubmit = event => {
    event.preventDefault();
    if (lastSource !== input.value || lastAuthor !== author.checked) {
      const items = memoryCandidates(input.value, author.checked);
      if (!items.length) {
        paste.querySelector('[role=status]').textContent = 'メモにしたい文章を入力してください。';
        input.focus();
        return;
      }
      groups.innerHTML = kinds.map(([kind, label]) => {
        const entries = items.filter(item => item.kind === kind);
        if (!entries.length) return '';
        return `<fieldset data-kind="${kind}"><legend>${label}</legend>${entries.map(item => `<div class="memory-choice">
          <label><input type="checkbox"><span class="memory-choice-text">${esc(item.text)}</span></label>
          ${kind ? '' : `<label class="memory-choice-kind">登録時の分類 <select><option value="">選んでください</option>
          ${kinds.filter(([key]) => key).map(([key, name]) => `<option value="${key}">${name}</option>`).join('')}</select></label>`}</div>`).join('')}</fieldset>`;
      }).join('');
      lastSource = input.value;
      lastAuthor = author.checked;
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
