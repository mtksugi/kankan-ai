import { api, badge, esc, markdown, userMarkdown } from './view.js';
import { submitWithShortcut } from './compose.js';
import { maxTextChars } from './input-policy.js';

async function readReply(themeId, body, signal, append) {
  const response = await fetch('/api/themes/' + encodeURIComponent(themeId) + '/side', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal
  });
  if (!response.ok) throw new Error((await response.json()).error || '返事を取得できませんでした。');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('接続が切れました。もう一度送信してください。');
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        if (event.done) return;
        append(event.text);
      }
    }
  } finally { reader.releaseLock(); }
}

export function sideChat() {
  const dialog = document.querySelector('#side-chat');
  const form = dialog.querySelector('form');
  const input = form.elements.question;
  const send = form.querySelector('.primary');
  const status = dialog.querySelector('[role=status]');
  const log = dialog.querySelector('.side-log');
  const scroll = dialog.querySelector('.side-scroll');
  input.maxLength = maxTextChars;
  form.addEventListener('keydown', submitWithShortcut);
  let session;
  function sync() {
    input.readOnly = !!session?.busy;
    send.disabled = !session?.setting || session.busy || !input.value.trim();
  }
  function close(restore = true) {
    if (!session) return;
    const { controller, source, y } = session;
    session = null;
    controller?.abort();
    dialog.close();
    log.replaceChildren();
    input.value = '';
    if (restore && source.isConnected) {
      source.focus({ preventScroll: true });
      window.scrollTo(0, y);
    }
  }
  dialog.querySelector('.side-close').onclick = () => close();
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  window.addEventListener('pagehide', () => close(false));
  input.oninput = sync;
  function addMessage(name, className) {
    const node = document.createElement('section');
    node.className = 'side-turn ' + className;
    node.innerHTML = `<div class="byline">${esc(name)}</div><div class="prose"></div>`;
    log.append(node);
    return node;
  }
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled) return;
    const active = session;
    active.busy = true;
    const question = input.value.trim();
    const history = [...active.history, { role: 'user', text: question }];
    input.value = '';
    sync();
    const user = addMessage('あなた', 'from-user');
    user.querySelector('.prose').innerHTML = userMarkdown(question);
    const answer = addMessage(active.provider.name, 'side-answer');
    const prose = answer.querySelector('.prose');
    let text = '';
    status.textContent = '返事を待っています…';
    scroll.scrollTop = scroll.scrollHeight;
    try {
      await readReply(active.themeId, { ...active.setting, passage: active.passage, history }, active.controller.signal, chunk => {
        if (session !== active) return;
        const nearEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
        text += chunk;
        prose.append(document.createTextNode(chunk));
        if (nearEnd) scroll.scrollTop = scroll.scrollHeight;
      });
      if (session !== active) return;
      prose.innerHTML = markdown(text);
      active.history = [...history, { role: 'assistant', text }];
      status.textContent = '返事が届きました。';
    } catch (error) {
      if (session !== active) return;
      user.remove(); answer.remove();
      input.value = question;
      status.textContent = error.message;
    } finally {
      if (session === active) { active.busy = false; sync(); }
    }
  };
  async function open(themeId, passage, source, providers) {
    if (session) return;
    const active = { themeId, passage, source, y: window.scrollY, history: [], controller: new AbortController() };
    session = active;
    status.textContent = '設定を読み込み中…';
    const byline = dialog.querySelector('.side-provider');
    byline.replaceChildren();
    dialog.querySelector('.side-passage').textContent = passage;
    document.getSelection()?.removeAllRanges();
    sync();
    dialog.showModal();
    input.focus({ preventScroll: true });
    scroll.scrollTop = 0;
    try {
      const setting = await api('settings/side');
      if (session !== active) return;
      active.provider = providers.find(p => p.id === setting.providerId);
      if (!active.provider) throw new Error('設定でサイドチャットの相手を選んでください。');
      active.setting = setting;
      byline.innerHTML = badge(active.provider) + esc(active.provider.name) + '<span>' + esc(setting.model || '接続先の既定') + '</span>';
      status.textContent = '';
      sync();
    } catch (error) { if (session === active) status.textContent = error.message; }
  }
  return { open, close };
}
