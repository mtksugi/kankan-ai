import { api } from './view.js';

// The CLI login belongs to this Mac. Keep the pending action available when
// switching conversations without holding on to a detached reply form.
let pending;
const waiting = 'ブラウザで認証し、この画面に戻ってください。';

function display(panel, message) {
  const button = panel.querySelector('[data-login]');
  const retry = panel.querySelector('[data-retry-thread]');
  panel.querySelector('span').textContent = message;
  button.textContent = pending ? 'キャンセル' : 'Claude にログイン';
  retry.disabled = !!pending;
}

async function startLogin(panel) {
  if (pending) {
    pending.abort();
    return;
  }
  pending = new AbortController();
  display(panel, waiting);
  let error;
  try {
    await api('claude/login', 'POST', {}, pending.signal);
  } catch (err) {
    error = pending.signal.aborted ? 'ログインをキャンセルしました。' :
      err instanceof TypeError ? 'サーバーへの接続を確認してください。' : err.message;
  } finally {
    pending = null;
  }
  const active = document.querySelector('.claude-login');
  if (!active) return;
  display(active, error || 'Claude にログインしました。');
  if (!error) {
    const button = active.querySelector('[data-login]');
    if (document.activeElement === button) active.querySelector('[data-retry-thread]').focus({ preventScroll: true });
    button.hidden = true;
    active.classList.add('connected');
  }
}

export function showClaudeLogin(status) {
  status.innerHTML = `<div class="issue claude-login">
    <span></span>
    <button type="button" class="text-action" data-login></button>
    <button type="button" class="text-action" data-retry-thread>もう一度試す</button>
  </div>`;
  const panel = status.firstElementChild;
  display(panel, pending ? waiting : 'Claude の認証を確認してください。');
  panel.querySelector('[data-login]').onclick = () => startLogin(panel);
}
