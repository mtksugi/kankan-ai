import { api, badge, esc } from './view.js';

export function answerModelLabel(model) {
  if (!model) return '';
  if (model.explicit) return model.requested;
  return model.rerouted || model.actual || model.session || (model.selfReported ? model.selfReported + ' （自己申告）' : '');
}

function renderModelRow(row, setting, { id, label, modelLabel = setting.name + ' のモデル', model, withEffort = false, changed, save, notify }) {
  const form = row.closest('form');
  const fallback = setting.defaultModel ? '接続の既定（' + setting.defaultModel + '）' : '接続先の既定';
  const choices = [...new Set([...setting.suggestions, ...(model ? [model] : [])])];
  row.innerHTML = `<label for="${id}">${label}</label>
    <div class="model-fields"><select id="${id}"><option value="">${esc(fallback)}</option>
    ${choices.map(choice => `<option value="${esc(choice)}">${esc(choice)}</option>`).join('')}
    <option value="@custom">モデルIDを入力…</option></select>
    <input aria-label="${esc(modelLabel)}ID" placeholder="モデルID" maxlength="128" autocomplete="off" spellcheck="false" hidden>
    ${withEffort ? `<label for="chatgpt-effort">推論の深さ</label>
      <select id="chatgpt-effort"><option value="">接続先の既定</option>
      ${setting.reasoningEfforts.map(level => `<option value="${esc(level)}">${esc(level)}</option>`).join('')}</select>` : ''}</div>
    <button class="quiet" type="submit" aria-label="${esc(withEffort ? setting.name + ' のモデルと推論の深さ' : modelLabel)}を保存">保存</button>`;
  const select = row.querySelector('select');
  const effort = row.querySelector('#chatgpt-effort');
  const input = row.querySelector('input');
  const button = row.querySelector('button');
  const value = () => (select.value === '@custom' ? input.value.trim() : select.value) || null;
  const effortValue = () => effort?.value || null;
  function sync() {
    input.hidden = select.value !== '@custom';
    button.disabled = !changed(value(), effortValue()) || (!input.hidden && !value());
  }
  select.value = model ?? '';
  if (effort) {
    effort.value = setting.reasoningEffort ?? '';
    effort.onchange = sync;
  }
  select.onchange = () => { sync(); if (!input.hidden) input.focus(); };
  input.oninput = sync;
  form.onsubmit = async event => {
    event.preventDefault();
    if (button.disabled || form.inert) return;
    form.inert = true;
    try {
      const saved = await save(value(), effortValue());
      if (saved.model && ![...select.options].some(option => option.value === saved.model)) {
        select.add(new Option(saved.model, saved.model), select.options.length - 1);
      }
      select.value = saved.model ?? '';
      sync();
    } catch (error) { notify(error.message); }
    finally { form.inert = false; }
  };
  sync();
}

export function showSettings(page, settings, notify, side) {
  page.innerHTML = `<section class="settings"><a class="back" href="#/">← トップ</a><h1>設定</h1>
    <h2>参加者の既定モデル</h2><p class="intro">変更は次の回答から適用されます。モデルIDを直接入力することもできます。</p>
    <div class="model-list"></div><h2 id="side-settings-title">ちょっと聞く</h2><p class="intro">ここで選んだモデルは、新しいテーマの命名にも使います。最初の投稿と添付から、一覧に表示する名前を付けます。</p>
    <form class="model-list" id="side-settings" aria-labelledby="side-settings-title"><div class="model-setting"><label for="side-provider">相手</label><div class="model-fields"><select id="side-provider">
    ${settings.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></div></div><div class="model-setting" id="side-model-row"></div></form></section>`;
  for (const setting of settings) {
    const withEffort = Boolean(setting.reasoningEfforts);
    const save = async (model, reasoningEffort) => {
      const saved = await api('settings/models/' + encodeURIComponent(setting.id), 'PATCH', { model, ...(withEffort && { reasoningEffort }) });
      setting.model = saved.model;
      if (withEffort) setting.reasoningEffort = saved.reasoningEffort;
      notify(setting.name + ' の設定を保存しました。');
      return saved;
    };
    const form = document.createElement('form');
    form.className = 'model-setting';
    page.querySelector('.model-list').append(form);
    renderModelRow(form, setting, { id: 'model-' + esc(setting.id), label: badge(setting) + esc(setting.name),
      model: setting.model, withEffort, changed: (model, effort) => model !== setting.model || (withEffort && effort !== setting.reasoningEffort), save, notify });
  }
  const box = page.querySelector('#side-settings');
  const provider = box.querySelector('select');
  provider.value = side.providerId;
  function drawSide() {
    const setting = settings.find(s => s.id === provider.value);
    if (!setting) return;
    const save = async model => {
      side = await api('settings/side', 'PATCH', { providerId: setting.id, model });
      notify('ちょっと聞くの設定を保存しました。');
      return side;
    };
    renderModelRow(box.querySelector('#side-model-row'), setting, { id: 'side-model', label: 'モデル', modelLabel: 'ちょっと聞くのモデル', model: setting.id === side.providerId ? side.model : null,
      changed: model => side.providerId !== setting.id || model !== side.model, save, notify });
  }
  provider.onchange = drawSide;
  drawSide();
}
