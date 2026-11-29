import { api, esc, route } from './view.js';
import { maxTitleChars } from './input-policy.js';

function positionMenu(menu) {
  const trigger = menu.parentElement.querySelector('.theme-options').getBoundingClientRect();
  const bounds = menu.closest('#history').getBoundingClientRect();
  if (trigger.bottom <= Math.max(0, bounds.top) || trigger.top >= Math.min(innerHeight, bounds.bottom)) {
    menu.hidePopover();
    return;
  }
  const gap = 4, margin = 8;
  const left = Math.min(trigger.right - menu.offsetWidth, innerWidth - menu.offsetWidth - margin);
  const top = trigger.bottom + gap + menu.offsetHeight <= innerHeight - margin
    ? trigger.bottom + gap : trigger.top - gap - menu.offsetHeight;
  menu.style.left = Math.max(margin, left) + 'px';
  menu.style.top = Math.max(margin, top) + 'px';
}

function editTitle(row, title, restore, save) {
  const form = document.createElement('form');
  form.className = 'theme-rename';
  form.innerHTML = `<input name="title" aria-label="新しいテーマ名" required maxlength="${maxTitleChars}" autocomplete="off">
    <p role="alert"></p><div><button type="button" class="quiet" name="cancel">取消</button><button class="primary">保存</button></div>`;
  row.dataset.editing = '';
  row.append(form);
  const input = form.elements.title;
  input.value = title;
  input.focus({ preventScroll: true });
  input.select();
  const close = (returnFocus = form.contains(document.activeElement)) => {
    form.remove();
    delete row.dataset.editing;
    if (returnFocus) restore();
  };
  form.elements.cancel.onclick = () => { if (!input.readOnly) close(true); };
  // Some browsers dispatch the final Enter immediately after compositionend.
  let confirmingComposition = false;
  const skipCompositionSubmit = () => {
    confirmingComposition = true;
    setTimeout(() => { confirmingComposition = false; }, 0);
  };
  input.oncompositionend = skipCompositionSubmit;
  form.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229 || confirmingComposition) {
      if (event.key === 'Enter') skipCompositionSubmit();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!input.readOnly) close(true);
    }
  };
  const error = form.querySelector('[role=alert]');
  input.oninput = () => { input.setCustomValidity(''); error.textContent = ''; };
  form.onsubmit = async event => {
    event.preventDefault();
    if (confirmingComposition || input.readOnly) return;
    const value = input.value.trim();
    if (!value) { input.setCustomValidity('タイトルを入力してください。'); input.reportValidity(); return; }
    input.readOnly = true;
    form.setAttribute('aria-busy', 'true');
    error.textContent = '';
    try {
      if (value !== title) await save(value);
      close();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      input.readOnly = false;
      form.removeAttribute('aria-busy');
    }
  };
}

function createRow(id, refresh, notify) {
  const row = document.createElement('div');
  row.className = 'history-row';
  row.dataset.themeId = id;
  const menuId = 'theme-menu-' + esc(id);
  row.innerHTML = `<a href="${route(id)}"><span aria-hidden="true">◦</span><bdi></bdi></a>
    <button type="button" class="theme-options" title="テーマの操作" aria-haspopup="menu" aria-controls="${menuId}" aria-expanded="false" popovertarget="${menuId}">⋯</button>
    <div class="theme-menu" id="${menuId}" popover="auto" role="menu" aria-label="テーマの操作">
      <button type="button" role="menuitem" tabindex="-1" data-rename>名前を変更</button>
      <button type="button" role="menuitem" tabindex="-1" data-remove>削除</button>
    </div>`;
  const trigger = row.querySelector('.theme-options');
  const menu = row.querySelector('.theme-menu');
  const items = [...menu.children];
  const title = () => row.querySelector('bdi').textContent;
  const restore = () => trigger.focus({ preventScroll: true });
  let initialItem = items[0];
  menu.onbeforetoggle = event => trigger.setAttribute('aria-expanded', String(event.newState === 'open'));
  menu.ontoggle = event => {
    if (event.newState === 'open') {
      positionMenu(menu);
      initialItem.focus({ preventScroll: true });
      initialItem = items[0];
    }
  };
  trigger.onkeydown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      initialItem = event.key === 'ArrowUp' ? items.at(-1) : items[0];
      menu.showPopover({ source: trigger });
    }
  };
  menu.onkeydown = event => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      event.stopPropagation();
      menu.hidePopover();
      restore();
      return;
    }
    const moves = { ArrowDown: 1, ArrowUp: -1 };
    let index;
    if (Object.hasOwn(moves, event.key)) index = (items.indexOf(event.target) + moves[event.key] + items.length) % items.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = items.length - 1;
    else return;
    event.preventDefault();
    items[index].focus();
  };
  const path = 'themes/' + encodeURIComponent(id);
  items[0].onclick = () => {
    menu.hidePopover();
    editTitle(row, title(), restore, async value => {
      await api(path, 'PATCH', { title: value });
      await refresh();
    });
  };
  items[1].onclick = async () => {
    menu.hidePopover();
    restore();
    if (!window.confirm(`「${title()}」を削除しますか？ このテーマの投稿・添付・会話は復元できません。「自分についてのメモ」は残ります。`)) return;
    try { await api(path, 'DELETE'); await refresh(); }
    catch (err) { notify(err.message); }
  };
  return row;
}

export function themeHistory(history, refresh, notify) {
  const reposition = () => {
    const open = history.querySelector('.theme-menu:popover-open');
    if (open) positionMenu(open);
  };
  window.addEventListener('resize', reposition);
  document.addEventListener('scroll', reposition, { capture: true, passive: true });
  return (themes, currentId) => {
    const existing = new Map([...history.querySelectorAll('.history-row')].map(row => [row.dataset.themeId, row]));
    const remaining = new Set(themes.map(t => t.id));
    const focused = document.activeElement?.closest('.history-row');
    const lostFocus = focused && !remaining.has(focused.dataset.themeId);
    const nextIndex = lostFocus ? [...existing.values()].indexOf(focused) : -1;
    for (const [id, row] of existing) if (!remaining.has(id)) row.remove();
    if (!themes.length) history.innerHTML = '<p class="sidebar-empty">まだテーマはありません</p>';
    else history.querySelector('.sidebar-empty')?.remove();

    // Reuse the live row during SSE updates so an inline edit keeps its text, IME and focus.
    for (const [index, theme] of themes.entries()) {
      const row = existing.get(theme.id) || createRow(theme.id, refresh, notify);
      if (history.children[index] !== row) history.insertBefore(row, history.children[index] || null);
      const label = row.querySelector('bdi');
      if (label.textContent !== theme.title) {
        label.textContent = theme.title;
        row.querySelector('.theme-options').setAttribute('aria-label', theme.title + 'の操作');
      }
      const link = row.querySelector('a');
      if (currentId === theme.id) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (lostFocus) {
      const next = history.children[Math.min(nextIndex, themes.length - 1)];
      (next?.querySelector('a') || document.querySelector('.new-theme')).focus({ preventScroll: true });
    }
    reposition();
  };
}
