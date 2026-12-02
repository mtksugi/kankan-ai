import { effortLevels } from './reasoning.js';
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
  row.innerHTML = `<label class="setting-name" for="${id}">${label}</label>
    <div class="model-fields model-choice"><label class="mobile-field-label" for="${id}">モデル</label>
    <select id="${id}" aria-label="${esc(modelLabel)}"><option value="">${esc(fallback)}</option>
    ${choices.map(choice => `<option value="${esc(choice)}">${esc(choice)}</option>`).join('')}
    <option value="@custom">モデルIDを入力…</option></select>
    <input aria-label="${esc(modelLabel)}ID" placeholder="モデルID" maxlength="128" autocomplete="off" spellcheck="false" hidden></div>
    ${withEffort ? `<div class="model-fields effort-choice"><label class="mobile-field-label" for="${id}-effort">推論の深さ</label>
      <select id="${id}-effort" aria-label="${esc(setting.name)} の推論の深さ"></select></div>` : ''}
    <button class="setting-save" type="submit" aria-label="${esc(withEffort ? setting.name + ' のモデルと推論の深さ' : modelLabel)}を保存">保存</button>`;
  const select = row.querySelector('select');
  const effort = row.querySelector('.effort-choice select');
  const input = row.querySelector('input');
  const button = row.querySelector('button');
  const value = () => (select.value === '@custom' ? input.value.trim() : select.value) || null;
  const effortValue = () => effort?.value || null;
  function updateEfforts(previous) {
    if (!effort) return;
    const levels = effortLevels(setting.id, value());
    effort.replaceChildren(new Option(levels.length ? '接続先の既定' : '指定不可', ''));
    for (const level of levels) effort.add(new Option(level, level));
    effort.value = levels.includes(previous) ? previous : '';
    effort.disabled = !levels.length;
  }
  function sync() {
    input.hidden = select.value !== '@custom';
    button.disabled = !changed(value(), effortValue()) || (!input.hidden && !value());
  }
  select.value = model ?? '';
  if (effort) {
    updateEfforts(setting.reasoningEffort);
    effort.onchange = sync;
  }
  select.onchange = () => { updateEfforts(effortValue()); sync(); if (!input.hidden) input.focus(); };
  input.oninput = () => { updateEfforts(effortValue()); sync(); };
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
    <h2>参加者の設定</h2><p class="intro">モデルと推論の深さは、次の回答から適用されます。</p>
    <div class="model-list participants"><div class="settings-columns" aria-hidden="true"><span>参加者</span><span>モデル</span><span>推論の深さ</span></div></div><h2 id="side-settings-title">ちょっと聞く</h2><p class="intro">新しいテーマの命名にも、ここで選んだモデルを使います。</p>
    <form class="model-list" id="side-settings" aria-labelledby="side-settings-title"><div class="model-setting"><label for="side-provider">相手</label><div class="model-fields"><select id="side-provider">
    ${settings.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></div></div><div class="model-setting" id="side-model-row"></div></form></section>`;
  for (const setting of settings) {
    const withEffort = Object.hasOwn(setting, 'reasoningEffort');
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
