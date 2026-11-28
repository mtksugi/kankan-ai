import { api, badge, esc, link } from './view.js';

const sources = {
  chatgpt: { scope: 'Codex の契約枠', links: [['Codex の利用状況', 'https://chatgpt.com/codex/settings/usage']] },
  claude: { scope: 'Claude の契約枠', links: [['Claude の利用状況', 'https://claude.ai/settings/usage']] },
  agy: { scope: 'Antigravity のモデル別利用枠',
    manual: 'ターミナルで agy を起動し、/usage を入力するとモデルグループごとの枠を確認できます。',
    links: [['/usage の開き方', 'https://antigravity.google/docs/cli/commands/usage']] },
  grok: { scope: 'Cursor 経由の Grok 利用枠', manual: '契約のダッシュボードで、残りの枠とリセット日を確認できます。',
    links: [['Cursor プランの Spending', 'https://cursor.com/dashboard/spending'], ['X Subscription の Usage', 'https://grok.com/dashboard']] }
};
const localTime = iso => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function meterView(meter, now) {
  if (meter.resetsAt && Date.parse(meter.resetsAt) <= now) {
    return `<li><span>${esc(meter.label)}</span><b>未取得</b><small>リセット予定を過ぎました。再取得してください。</small></li>`;
  }
  return `<li><span>${esc(meter.label)}</span><b>残り ${esc(meter.remaining)}%</b>
    <progress max="100" value="${esc(meter.remaining)}" aria-label="${esc(meter.label)} の残率"></progress>
    <small>${meter.resetsAt ? esc(localTime(meter.resetsAt)) + ' リセット予定' : 'リセット予定は未報告'}</small></li>`;
}

export function showUsage(page, providers) {
  const cards = new Map();
  page.innerHTML = `<section><a class="back" href="#/">← トップ</a><h1>利用枠</h1>
    <p class="intro">このMacで使う契約の残りを確認できます。</p><div class="usage-grid"></div></section>`;
  for (const provider of providers) {
    const source = sources[provider.id];
    if (!source) continue;
    const card = document.createElement('section');
    card.className = 'usage-card';
    card.innerHTML = `<header><h2>${badge(provider)}${esc(provider.name)}</h2>
      ${source.manual ? '' : '<button type="button" class="quiet">再取得</button>'}</header>
      <p class="usage-scope">${esc(source.scope)}</p><div class="usage-body" role="status"></div>
      <div class="usage-links">${source.links.map(([label, url]) => link(label + ' ↗', url)).join('')}</div>`;
    page.querySelector('.usage-grid').append(card);
    const body = card.querySelector('.usage-body');
    if (source.manual) {
      body.innerHTML = '<p><strong>公式画面で確認</strong></p><p>' + esc(source.manual) + '</p>';
      continue;
    }
    const state = { timer: null };
    cards.set(provider.id, state);
    const button = card.querySelector('button');
    button.setAttribute('aria-label', provider.name + ' の利用枠を再取得');
    function draw(snapshot) {
      const now = Date.now();
      body.innerHTML = (snapshot.meters.length ?
        '<ul>' + snapshot.meters.map(m => meterView(m, now)).join('') + '</ul>' : '<p>接続先から利用枠の報告はありません。</p>') +
        '<p class="usage-checked">取得 ' + esc(localTime(snapshot.checkedAt)) + '</p>';
      const resets = snapshot.meters.map(m => Date.parse(m.resetsAt)).filter(t => t > now);
      if (resets.length) state.timer = setTimeout(() => draw(snapshot), Math.min(Math.min(...resets) - now, 2_147_483_647));
    }
    async function refresh() {
      clearTimeout(state.timer);
      body.textContent = '照会中…';
      button.disabled = true;
      try {
        const snapshot = await api('usage/' + encodeURIComponent(provider.id));
        if (!card.isConnected) return;
        if (snapshot.status === 'ready') draw(snapshot);
        else body.textContent = '未取得。' + (snapshot.reason || '公式画面で確認できます。');
      } catch { body.textContent = '未取得。サーバーへの接続を確認して再取得してください。'; }
      finally { button.disabled = false; }
    }
    button.onclick = refresh;
    void refresh();
  }
  return () => { for (const state of cards.values()) clearTimeout(state.timer); };
}
