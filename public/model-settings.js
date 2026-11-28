import { api, badge, esc } from './view.js';

export function answerModelLabel(model) {
  if (!model) return 'モデル未記録';
  return '指定：' + (model.requested ?? '接続先の既定') + '　実モデル：' + (model.actual ?? '未報告');
}

export function showSettings(page, settings, notify) {
  page.innerHTML = `<section class="settings"><a class="back" href="#/">← トップ</a><h1>設定</h1>
    <h2>参加者の既定モデル</h2><p class="intro">変更は次の回答から適用されます。モデルIDを直接入力することもできます。</p>
    <div class="model-list"></div></section>`;
  for (const setting of settings) {
    const form = document.createElement('form');
    form.className = 'model-setting';
    const id = esc(setting.id);
    const fallback = setting.defaultModel ? '接続の既定（' + setting.defaultModel + '）' : '接続先の既定';
    const choices = [...new Set([...setting.suggestions, ...(setting.model ? [setting.model] : [])])];
    form.innerHTML = `<label for="model-${id}">${badge(setting)}${esc(setting.name)}</label>
      <div class="model-fields"><select id="model-${id}"><option value="">${esc(fallback)}</option>
      ${choices.map(model => `<option value="${esc(model)}">${esc(model)}</option>`).join('')}
      <option value="@custom">モデルIDを入力…</option></select>
      <input aria-label="${esc(setting.name)} のモデルID" placeholder="モデルID" maxlength="128" autocomplete="off" spellcheck="false" hidden></div>
      <button class="quiet" type="submit" aria-label="${esc(setting.name)} のモデルを保存">保存</button>`;
    const select = form.querySelector('select');
    const input = form.querySelector('input');
    const button = form.querySelector('button');
    const value = () => select.value === '@custom' ? input.value.trim() : select.value;
    function sync() {
      input.hidden = select.value !== '@custom';
      button.disabled = value() === (setting.model ?? '') || (!input.hidden && !value());
    }
    select.value = setting.model ?? '';
    select.onchange = () => { sync(); if (!input.hidden) input.focus(); };
    input.oninput = sync;
    form.onsubmit = async event => {
      event.preventDefault();
      if (button.disabled || form.inert) return;
      form.inert = true;
      try {
        const saved = await api('settings/models/' + encodeURIComponent(setting.id), 'PATCH', { model: value() || null });
        setting.model = saved.model;
        if (select.value === '@custom') {
          if (![...select.options].some(option => option.value === saved.model)) {
            select.add(new Option(saved.model, saved.model), select.options.length - 1);
          }
          select.value = saved.model;
        }
        sync();
        notify(setting.name + ' の既定モデルを保存しました。');
      } catch (error) { notify(error.message); }
      finally { form.inert = false; }
    };
    sync();
    page.querySelector('.model-list').append(form);
  }
}
