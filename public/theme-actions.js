import { api, esc } from './view.js';
import { maxTitleChars } from './input-policy.js';

export function themeActionsButton(theme) {
  return `<button type="button" class="theme-options" data-theme-options="${esc(theme.id)}" aria-label="${esc(theme.title)}の操作" title="テーマの操作">⋯</button>`;
}

export function bindThemeActions(history, findTheme, refresh, notify) {
  const dialog = document.querySelector('#theme-actions');
  const form = dialog.querySelector('form');
  const input = form.elements.title;
  input.maxLength = maxTitleChars;
  let target;

  history.addEventListener('click', event => {
    const button = event.target.closest('[data-theme-options]');
    if (!button) return;
    target = findTheme(button.dataset.themeOptions);
    if (!target) return;
    dialog.dataset.themeId = target.id;
    input.value = target.title;
    dialog.showModal();
    input.select();
  });
  form.elements.cancel.onclick = () => dialog.close();
  async function save(method, data) {
    if (form.inert) return;
    form.inert = true;
    try {
      await api('themes/' + encodeURIComponent(target.id), method, data);
      dialog.close();
      await refresh();
    } catch (err) { notify(err.message); }
    finally { form.inert = false; }
  }
  form.elements.removeTheme.onclick = () => {
    if (window.confirm(`「${target.title}」を削除しますか？ このテーマの投稿・添付・会話は復元できません。「僕について」のメモは残ります。`)) save('DELETE');
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (form.inert) return;
    const title = input.value.trim();
    if (!title) { input.setCustomValidity('タイトルを入力してください。'); input.reportValidity(); return; }
    save('PATCH', { title });
  };
  input.oninput = () => input.setCustomValidity('');
  dialog.onclose = () => {
    input.setCustomValidity('');
    const origin = history.querySelector(`[data-theme-options="${CSS.escape(target.id)}"]`);
    (origin || history.querySelector('a') || document.querySelector('.new-theme')).focus({ preventScroll: true });
  };
}
