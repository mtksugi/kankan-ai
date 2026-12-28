import { appendQuote, messageBodyText, quotesAfterEdit, replyParts } from './quotes.js';
import { api, badge, esc, imageUrl, link, markdown, replyPreview, route, selectedSource, userMarkdown } from './view.js';
import { conversationText } from './conversation-copy.js';
import { maxTextChars } from './input-policy.js';
import { bindSubmitShortcut, compose, homeDraft } from './compose.js';

import { sideChat } from './side-chat.js';
import { showUsage } from './usage.js';
import { answerModelLabel, showSettings } from './model-settings.js';
import { bindMemoryImport } from './memory-import.js';
import { themeHistory } from './theme-actions.js';
import { needsClaudeLogin } from './provider-errors.js';
import { showClaudeLogin } from './claude-login.js';

const side = sideChat();
const page = document.querySelector('#page');
const history = document.querySelector('#history');
const breadcrumbs = document.querySelector('#breadcrumbs');
let providers = [];
let themes = [];
let draft = homeDraft();
let screen;
let current;
let closeUsage;
let revision = 0;
let noticeTimer;
const replyDrafts = new Map();
const readingPositions = new Map();
const participantNav = document.querySelector('#participants');
window.history.scrollRestoration = 'manual';
const provider = id => providers.find(p => p.id === id) || { id, name: id };
const endpoint = id => 'themes/' + encodeURIComponent(id);
const threadEndpoint = (id, p) => endpoint(id) + '/threads/' + encodeURIComponent(p);
function notify(text) {
  const box = document.querySelector('#notification');
  box.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { box.textContent = ''; }, 6500);
}
async function copyText(text, successMessage, onFailure) {
  try {
    await navigator.clipboard.writeText(text);
    notify(successMessage);
  } catch {
    if (onFailure) onFailure();
    else notify('コピーできませんでした。ブラウザのクリップボード権限を確認してください。');
  }
}

const renderHistory = themeHistory(history, refreshHistory, notify);
function updateHistory() {
  renderHistory(themes, screen?.id);
}
let historyVersion = 0;
async function refreshHistory() {
  const version = ++historyVersion;
  const next = await api('themes');
  if (version !== historyVersion) return;
  const remaining = new Set(next.map(t => t.id));
  for (const theme of themes) {
    if (remaining.has(theme.id)) continue;
    const prefix = route(theme.id) + '/';
    for (const key of replyDrafts.keys()) if (key.startsWith(prefix)) replyDrafts.delete(key);
    for (const source of page.querySelectorAll('.source')) {
      const href = source.getAttribute('href');
      if (href === route(theme.id) || href.startsWith(prefix)) {
        const details = source.parentElement;
        source.remove();
        if (!details.querySelector('.source')) details.append('元の発言はありません。');
      }
    }
  }
  themes = next;
  updateHistory();
  if (screen?.id && !remaining.has(screen.id)) {
    location.replace('#/');
    return;
  }
  const active = current && themes.find(theme => theme.id === current.id);
  if (active) {
    current.title = active.title;
    const heading = page.querySelector('[data-theme-title]');
    if (heading) heading.textContent = active.title;
  }
}

function addToHistory(theme) {
  if (!themes.some(t => t.id === theme.id)) {
    themes.unshift({ id: theme.id, title: theme.title });
    updateHistory();
  }
  // A title event can arrive while the POST response (including attachments) is in flight.
  refreshHistory().catch(err => notify(err.message));
}
function crumbs(label, href) {
  breadcrumbs.innerHTML = '<a href="#/">KanKan AI</a><span aria-hidden="true">/</span>' +
    (href ? `<a href="${href}">テーマ</a><span aria-hidden="true">/</span>` : '') + '<b>' + esc(label) + '</b>';
}
function parseRoute() {
  const [view, id, pid, messageId] = location.hash.slice(1).split('/').slice(1).map(decodeURIComponent);
  if (view === 'theme' && id) return { view, id, pid, messageId };
  return { view: ['memory', 'settings', 'usage'].includes(view) ? view : 'home' };
}

function copyButton(target, label) {
  const name = esc(label);
  return `<button type="button" class="quiet copy-button" data-copy="${target}" aria-label="${name}" title="${name}">
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v1"/>
      <rect x="5.5" y="5.5" width="9" height="9" rx="1.5"/>
    </svg></button>`;
}

function materials(root) {
  const articles = root.articles || [];
  const images = root.images || [];
  const body = `<div class="root-text prose">${userMarkdown(root.text)}</div>` +
    (root.text ? copyButton('root', '最初の質問をコピー') : '') +
    articles.map(a => `<div class="article"><div class="asset-title">${link(a.title || a.url, a.url)}</div>
      <details><summary>共有した本文</summary><p>${esc(a.text)}</p></details></div>`).join('') +
    (images.length ? '<div class="root-images">' + images.map(i =>
      `<img alt="${esc(i.name)}" src="${imageUrl(i)}">`).join('') + '</div>' : '');
  const counts = [articles.length ? '記事 ' + articles.length + '件' : '', images.length ? '画像 ' + images.length + '枚' : ''].filter(Boolean);
  return `<details class="root-summary"><summary>最初の投稿を見る${counts.length ? ' · ' + counts.join(' / ') : ''}</summary>${body}</details>`;
}

function overview(theme) {
  crumbs('テーマ');
  page.innerHTML = `<section class="overview"><a class="back" href="#/">← トップ</a><h1 data-theme-title>${esc(theme.title)}</h1>
    ${materials(theme.root)}
    <div class="section-head"><h2>みんなの返事</h2><div id="add-participant"></div></div>
    <div id="cards" class="cards"></div><div class="sr-only" role="status" id="card-status"></div></section>`;
  updateCards(theme);
}
function statusLabel(thread) {
  if (thread.status === 'quota') return '利用上限';
  if (thread.status === 'error') return '接続エラー';
  if (thread.status === 'streaming') return '生成中';
  return '';
}
function updateCards(theme) {
  const available = providers.filter(p => !theme.threads.some(t => t.participantId === p.id));
  const add = document.querySelector('#add-participant');
  const keys = available.map(p => p.id).join(',');
  if (add.dataset.keys !== keys) {
    add.dataset.keys = keys;
    add.innerHTML = available.length ? `<details class="add-menu"><summary>＋ 参加者を追加</summary><div>${available.map(p =>
      `<button type="button" data-add="${esc(p.id)}">${badge(p)}${esc(p.name)}</button>`).join('')}</div></details>` : '';
  }
  const cards = page.querySelector('#cards');
  const stateChanges = [];
  for (const thread of theme.threads) {
    const p = provider(thread.participantId);
    let card = document.getElementById('card-' + p.id);
    if (!card) {
      card = document.createElement('a');
      card.id = 'card-' + p.id;
      card.className = 'card';
      card.href = route(theme.id, p.id);
      cards.append(card);
    }
    const { first, latest } = replyPreview(thread);
    const status = statusLabel(thread);
    const failed = thread.status === 'error' || thread.status === 'quota';
    if (card.dataset.status !== thread.status) {
      card.dataset.status = thread.status;
      stateChanges.push(p.name + '：' + (status || '回答が届きました'));
    }
    const html = `<div class="card-head">${badge(p)}<b>${esc(p.name)}</b>${status && !failed ? '<small>' + esc(status) + '</small>' : ''}<i aria-hidden="true">↗</i></div>
      <div class="first-preview">${esc(first || (failed ? '' : '返事を待っています…'))}</div>
      ${failed ? '<div class="card-issue"><strong>' + esc(status) + '</strong><span>詳細・再試行 →</span></div>' : ''}${latest ? '<div class="latest"><small>続き</small>' + esc(latest) + '</div>' : ''}`;
    if (card._html !== html) { card.innerHTML = html; card._html = html; }
  }
  if (stateChanges.length) document.querySelector('#card-status').textContent = stateChanges.join('。');
}

function revealCurrentParticipant() {
  if (participantNav.hidden) return;
  const active = participantNav.querySelector('[aria-current]');
  if (!active) return;
  const bounds = participantNav.getBoundingClientRect();
  const link = active.getBoundingClientRect();
  const gutter = parseFloat(getComputedStyle(participantNav).paddingInlineStart);
  // Move the horizontal strip only; scrolling the link into view can also move the conversation.
  if (link.left < bounds.left + gutter) participantNav.scrollLeft += link.left - bounds.left - gutter;
  else if (link.right > bounds.right - gutter) participantNav.scrollLeft += link.right - bounds.right + gutter;
}
new ResizeObserver(revealCurrentParticipant).observe(participantNav);

function updateParticipantNav(theme, activeId) {
  const links = theme.threads.map(({ participantId }) => {
    const p = provider(participantId);
    return `<a href="${route(theme.id, p.id)}" ${activeId === p.id ? 'aria-current="page"' : ''}>${badge(p)}${esc(p.name)}</a>`;
  }).join('');
  if (participantNav._links !== links) {
    participantNav.innerHTML = links;
    participantNav._links = links;
  } else if (!participantNav.hidden) {
    // A streamed message leaves the participant list and its manual scroll position intact.
    return;
  }
  participantNav.hidden = false;
  revealCurrentParticipant();
}

function quoteDisplay(sourceId, raw) {
  const source = document.getElementById('message-' + sourceId);
  const start = source?._text?.indexOf(raw);
  if (start == null || start < 0) return raw;
  const end = start + raw.length;
  const range = document.createRange();
  let begun = false;
  for (const span of source.querySelectorAll('[data-offset]')) {
    const node = span.firstChild;
    const offset = Number(span.dataset.offset);
    if (!node || offset >= end || offset + node.length <= start) continue;
    if (!begun) { range.setStart(node, Math.max(0, start - offset)); begun = true; }
    range.setEnd(node, Math.min(end - offset, node.length));
  }
  return begun ? range.toString() : raw;
}

function showThread(theme, pid) {
  const t = theme.threads.find(t => t.participantId === pid);
  if (!t) throw new Error('このテーマにその参加者はいません。');
  const p = provider(pid);
  crumbs(p.name, route(theme.id));
  page.innerHTML = `<section class="conversation"><div class="section-head">
    <a class="back" href="${route(theme.id)}">← みんなの返事</a>
    <button type="button" class="text-action" data-copy-conversation>会話全体をコピー</button></div>
    <header class="conversation-head">${badge(p)}<div><h1>${esc(p.name)}</h1><p data-theme-title>${esc(theme.title)}</p></div></header>
    ${materials(theme.root)}<div id="messages"></div><div id="thread-state" role="status"></div>
    <form id="reply"><label for="reply-text">${esc(p.name)} に返信</label>
      <textarea id="reply-text" rows="3" placeholder="続きを話す…" maxlength="${maxTextChars}"></textarea>
      <div class="reply-tools"><span>一節を選んで返信に引用（⌥Q）・ちょっと聞く（⌥S）</span><button class="primary">返信する ↗</button></div>
    </form><div id="selection-actions" class="quote-action" role="group" aria-label="選択した一節の操作" hidden>
      <button type="button" id="quote-action" aria-keyshortcuts="Alt+Q">返信に引用</button>
      <button type="button" id="ask-side" aria-keyshortcuts="Alt+S">ちょっと聞く</button></div></section>`;
  page.querySelector('[data-copy-conversation]').onclick = () => {
    const thread = current.threads.find(thread => thread.participantId === pid);
    return copyText(conversationText(current.root, thread.messages, p.name), '会話全体をコピーしました。');
  };
  const form = page.querySelector('#reply');
  const text = form.querySelector('textarea');
  const send = form.querySelector('.primary');
  bindSubmitShortcut(text, send);
  const key = route(theme.id, pid);
  if (!replyDrafts.has(key)) replyDrafts.set(key, { text: '', quotes: [] });
  const reply = replyDrafts.get(key);
  text.value = reply.text;
  text.readOnly = !!reply.busy;
  text.oninput = () => {
    reply.quotes = quotesAfterEdit(reply.text, text.value, reply.quotes);
    reply.text = text.value;
    setSendState();
  };
  function setSendState() {
    const active = current.threads.find(t => t.participantId === pid);
    const missingFirst = ['quota','error'].includes(active?.status) && !active.messages.find(m => m.role === 'assistant')?.text;
    text.disabled = missingFirst;
    send.disabled = !!reply.busy || missingFirst || !reply.text.trim() || active?.status === 'streaming';
  }
  const quoteButton = page.querySelector('#quote-action');
  const menu = quoteButton.parentElement;
  menu.querySelector('#ask-side').onclick = () => {
    if (!menu._quote) return;
    const source = document.getElementById('message-' + menu._quote.messageId);
    if (source) side.open(theme.id, menu._quote.text, source, providers);
  };
  menu.onpointerdown = event => event.preventDefault();
  quoteButton.onclick = () => {
    if (!menu._quote || reply.busy) return;
    const next = appendQuote(reply, menu._quote);
    if (next.text.length > maxTextChars) return notify('引用を含む返信は10万文字以内で入力してください。');
    Object.assign(reply, next);
    text.value = reply.text;
    document.getSelection().removeAllRanges();
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
    text.scrollTop = text.scrollHeight;
    setSendState();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled) return;
    reply.busy = true;
    text.readOnly = true;
    setSendState();
    try {
      await api(threadEndpoint(theme.id, pid) + '/messages', 'POST', { text: reply.text, quotes: reply.quotes });
      reply.text = ''; reply.quotes = []; text.value = '';
      requestUpdate(theme.id);
    } catch (err) { notify(err.message); }
    finally { reply.busy = false; text.readOnly = false; if (form.isConnected) setSendState(); }
  };
  form._setSendState = setSendState;
  updateThread(theme, pid);
}
function updateThread(theme, pid) {
  const thread = theme.threads.find(t => t.participantId === pid);
  if (!thread) return;
  updateParticipantNav(theme, pid);
  const container = page.querySelector('#messages');
  const selected = document.getSelection();
  for (const message of thread.messages) {
    let node = document.getElementById('message-' + message.id);
    if (!node) {
      node = document.createElement('article');
      node.id = 'message-' + message.id;
      node.className = 'message ' + (message.role === 'user' ? 'from-user' : 'from-ai');
      node.dataset.message = message.id;
      node.tabIndex = -1;
      const copyLabel = message.role === 'user' ? '自分の返信をコピー' : provider(pid).name + 'の回答をコピー';
      node.innerHTML = `<div class="byline">${message.role === 'user' ? 'あなた' : badge(provider(pid)) + esc(provider(pid).name) + '<small class="answer-model"></small>'}</div>
        <div class="prose"></div>
        ${copyButton('message', copyLabel)}`;
      container.append(node);
    }
    node.querySelector('[data-copy="message"]').disabled = !(message.text || message.quote?.text);
    if (message.role === 'assistant') {
      const label = answerModelLabel(message.model);
      const metadata = node.querySelector('.answer-model');
      if (metadata.textContent !== label) metadata.textContent = label;
    }
    // Stable message elements preserve scroll position and selections while other AIs stream.
    if (node._text !== message.text && !(selected?.toString() && node.contains(selected.anchorNode))) {
      const parts = message.quotes ? replyParts(message.text, message.quotes) : [{ text: message.text }];
      if (message.quote) parts.unshift({ quote: message.quote }); // Stored by earlier versions.
      node.querySelector('.prose').innerHTML = parts.map(({ text, quote }) => {
        if (!quote) return message.role === 'user' ? userMarkdown(text) : markdown(text, true);
        return `<blockquote class="quoted"><a href="${route(theme.id,pid,quote.messageId)}" data-source="${esc(quote.messageId)}" title="引用元の返事へ">${esc(quoteDisplay(quote.messageId, quote.text))} ↗</a></blockquote>`;
      }).join('');
      node._text = message.text;
    }
  }
  const status = page.querySelector('#thread-state');
  const failed = ['error', 'quota'].includes(thread.status);
  const state = JSON.stringify([thread.status, thread.error, thread.messages.at(-1)?.id]);
  if (status.dataset.state !== state) {
    status.dataset.state = state;
    if (needsClaudeLogin(thread)) showClaudeLogin(status);
    else {
      status.innerHTML = failed ? `<div class="issue"><b>${statusLabel(thread)}</b> ${esc(thread.error || '')}
        <button type="button" class="text-action" data-retry-thread>もう一度試す</button></div>` :
        thread.status === 'streaming' ? '<p class="thinking">返事を生成中…</p>' : '';
    }
  }
  page.querySelector('#reply')._setSendState();
}

function selectQuote() {
  const button = document.querySelector('#selection-actions');
  if (!button) return;
  button.hidden = true;
  button._quote = null;
  const selection = document.getSelection();
  const text = selection?.toString().trim();
  if (!text || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  const block = selection.anchorNode?.parentElement?.closest('.from-ai .prose');
  if (!block || !block.contains(range.commonAncestorContainer)) return;
  const message = block.closest('.message');
  const quote = selectedSource(block, range, message._text || '');
  if (!quote.trim()) return;
  button._quote = { messageId: message.dataset.message, text: quote };
  const bounds = range.getBoundingClientRect();
  if (bounds.bottom < 0 || bounds.top > window.innerHeight) return;
  button.hidden = false;
  const x = Math.min(window.innerWidth - button.offsetWidth - 8, Math.max(8, bounds.left));
  const y = bounds.top >= button.offsetHeight + 10 ? bounds.top - button.offsetHeight - 6 : Math.min(window.innerHeight - button.offsetHeight - 6, bounds.bottom + 5);
  button.style.left = x + 'px';
  button.style.top = y + 'px';
}
document.addEventListener('selectionchange', () => {
  selectQuote();
  // If the last delta arrived during selection, update its source after release.
  if (!document.getSelection()?.toString() && current && screen?.pid && page.querySelector('#messages')) updateThread(current, screen.pid);
});
window.addEventListener('resize', selectQuote);
window.addEventListener('scroll', selectQuote, { passive: true });
document.addEventListener('keydown', event => {
  const button = document.querySelector('#selection-actions');
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && ['KeyQ', 'KeyS'].includes(event.code) && button && !button.hidden) {
    event.preventDefault(); button.querySelector(event.code === 'KeyQ' ? '#quote-action' : '#ask-side').click();
  }
});

function memoryView(memories) {
  crumbs('自分についてのメモ');
  page.innerHTML = `<section class="memories"><a class="back" href="#/">← トップ</a><h1>自分についてのメモ</h1>
    <p class="intro">新しいテーマを始めるとき、そのテーマの参加者に共有します。</p>
    <details class="memory-guide"><summary>メモの作り方</summary>
      <ol><li><p>普段使っているAIに、次の依頼文を貼り付けます。ChatGPTなら、メモリを有効にした通常のチャットを使います。</p>
        <blockquote id="memory-prompt">複数のAIと話すときに共有する「自分についてのメモ」を作りたいです。今参照できるメモリや過去の会話をもとに、初めて私と話すAIに知っておいてほしいことを、1項目1文の箇条書きにしてください。

私の関心や好み、どんな返事から話が広がったかも拾ってください。「私が自分で話したこと」と「会話から推測できる傾向」に分け、推測には覚えている範囲で根拠となるやり取りを一言添えてください。

私の背景や好みが伝わるメモにしてください。それぞれのAIの違う見方を楽しみたいので、意見や返事の仕方は各AIに任せます。</blockquote>
        <button type="button" class="text-action" id="copy-memory-prompt">依頼文をコピー</button></li>
      <li><p>この画面の「メモを取り込む」に回答を貼り付け、共有したい候補を選んで登録します。自分で書くときは「自分で書いた文章として取り込む」にチェックし、1行に1項目ずつ入力できます。</p></li></ol>
    </details><details id="memory-import"></details>
    <details class="memory-guide"><summary>会話からの自動記録について</summary>
      <p>最初の投稿や個別返信を送るたびに、このMacで自分の発言を日本語の定型表現と照合します。「私は散歩が好きです」のような自己申告は1回で記録します。「植物について知りたい」のように話題を読み取れる表現があり、別々の2テーマで同じ話題が見つかると、関心の傾向として記録します。</p></details>
    <div id="memory-list"></div></section>`;
  const prompt = page.querySelector('#memory-prompt');
  page.querySelector('#copy-memory-prompt').onclick = () => copyText(prompt.textContent, '依頼文をコピーしました。', () => {
    if (!prompt.isConnected) return;
    const range = document.createRange();
    range.selectNodeContents(prompt);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    notify('選択した依頼文をコピーしてください。');
  });
  const list = page.querySelector('#memory-list');
  const empty = () => { list.innerHTML = '<div class="empty-state">まだメモはありません。</div>'; };
  const shown = new Set();
  function appendMemory(memory) {
    shown.add(memory.id);
    const item = document.createElement('section');
    item.className = 'memory-item';
    function draw() {
      const sources = (memory.sources || []).filter(ref => themes.some(t => t.id === ref.themeId));
      item.innerHTML = `<div class="memory-head"><small>${memory.kind === 'inferred' ? '会話からの推測' : '本人の発言'}${memory.origin === 'imported' ? ' · 取り込み' : ''}</small>
        <button class="text-action" type="button" data-edit>編集</button></div>
        <p>${esc(memory.text)}</p>${memory.origin === 'imported' ? '' : `<details><summary>根拠になった発言</summary>${sources.length ? sources.map(s =>
          `<a class="source" href="${route(s.themeId, s.participantId, s.messageId)}">${esc(s.text || '元の投稿を開く')} ↗</a>`).join('') : '元の発言はありません。'}</details>`}`;
      item.querySelector('[data-edit]').onclick = edit;
    }
    function edit() {
      item.innerHTML = `<form><label>メモを編集<textarea required rows="3">${esc(memory.text)}</textarea></label><div class="memory-tools">
        <button class="text-action danger" type="button" data-delete>削除</button><button class="quiet" type="button" data-cancel>キャンセル</button>
        <button class="primary">保存</button></div></form>`;
      const form = item.querySelector('form');
      const input = item.querySelector('textarea');
      input.focus();
      item.querySelector('[data-cancel]').onclick = draw;
      item.querySelector('[data-delete]').onclick = async () => {
        if (!window.confirm('このメモを削除しますか？')) return;
        form.inert = true;
        try { await api('memories/' + encodeURIComponent(memory.id), 'DELETE'); shown.delete(memory.id); item.remove(); if (!list.children.length) empty(); }
        catch (err) { notify(err.message); form.inert = false; }
      };
      form.onsubmit = async event => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        form.inert = true;
        try { await api('memories/' + encodeURIComponent(memory.id), 'PATCH', { text }); memory.text = text; draw(); }
        catch (err) { notify(err.message); form.inert = false; }
      };
    }
    list.append(item); draw();
  }
  if (!memories.length) empty();
  memories.forEach(appendMemory);
  bindMemoryImport(page.querySelector('#memory-import'), async () => {
    const refreshed = await api('memories');
    if (!list.isConnected) return;
    if (refreshed.length) list.querySelector('.empty-state')?.remove();
    refreshed.filter(memory => !shown.has(memory.id)).forEach(appendMemory);
  }, notify);
}

async function navigate() {
  side.close(false);
  closeUsage?.();
  closeUsage = null;
  if (screen?.pid && current) readingPositions.set(route(screen.id, screen.pid), window.scrollY);
  const version = ++revision;
  const wasSwitching = participantNav.contains(document.activeElement);
  participantNav.hidden = true;
  current = null;
  closeThemeList();
  try {
    screen = parseRoute();
    for (const link of document.querySelectorAll('.sidebar-tools a')) {
      if (link.hash === '#/' + screen.view) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    updateHistory();
    if (screen.view === 'home') {
      crumbs('新しいテーマ');
      compose(page, providers, draft, (theme, reveal) => {
        draft = homeDraft(); addToHistory(theme);
        if (reveal) location.hash = route(theme.id);
        else if (screen?.view === 'home') navigate();
      }, notify);
    } else {
      page.innerHTML = '<p class="muted">読み込み中…</p>';
      if (screen.view === 'usage') {
        crumbs('利用枠');
        closeUsage = showUsage(page, providers);
      } else if (screen.view === 'settings') {
        const [settings, sideSetting] = await Promise.all([api('settings/models'), api('settings/side')]);
        if (version === revision) { crumbs('設定'); showSettings(page, settings, notify, sideSetting); }
      } else if (screen.view === 'memory') {
        const memories = await api('memories');
        if (version === revision) memoryView(memories);
      } else {
        const historyBeforeLoad = themes;
        const theme = await api(endpoint(screen.id));
        if (version !== revision) return;
        if (themes !== historyBeforeLoad) {
          theme.title = themes.find(item => item.id === theme.id)?.title ?? theme.title;
        }
        current = theme;
        if (screen.pid) showThread(theme, screen.pid);
        else overview(theme);
        if (wasSwitching && screen.pid) participantNav.querySelector('[aria-current]')?.focus({ preventScroll: true });
        const target = screen.messageId && document.getElementById('message-' + screen.messageId);
        if (target) target.scrollIntoView({ block: 'center' });
        else window.scrollTo(0, screen.pid ? readingPositions.get(route(theme.id, screen.pid)) || 0 : 0);
        if (theme.threads.some(t => t.status === 'streaming')) requestUpdate(theme.id);
      }
    }
  } catch (err) {
    if (version === revision) page.innerHTML = `<div class="issue">${esc(err.message)} <a href="#/">トップに戻る</a></div>`;
  }
}
let dirty = false;
let updating = false;
async function requestUpdate(themeId) {
  if (screen?.id !== themeId || !current) return;
  dirty = true;
  if (updating) return;
  updating = true;
  try {
    while (dirty && current) {
      dirty = false;
      const version = revision;
      const id = screen.id;
      const theme = await api(endpoint(id) + '?omitRoot=1');
      if (revision !== version) continue;
      current = { ...current, ...theme, root: theme.root || current.root };
      if (screen.pid) updateThread(current, screen.pid);
      else updateCards(current);
    }
  } catch (err) { notify(err.message); }
  finally { updating = false; }
}

page.addEventListener('click', async event => {
  if (event.target.closest('[data-copy="root"]')) {
    await copyText(current.root.text, '最初の質問をコピーしました。');
    return;
  }
  if (event.target.closest('[data-copy="message"]')) {
    const id = event.target.closest('[data-message]').dataset.message;
    const thread = current.threads.find(t => t.participantId === screen.pid);
    const message = thread.messages.find(m => m.id === id);
    if (message) await copyText(messageBodyText(message), '発言をコピーしました。');
    return;
  }
  const source = event.target.closest('[data-source]');
  if (source && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    const target = document.getElementById('message-' + source.dataset.source);
    if (target) { event.preventDefault(); target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'center' }); }
    return;
  }
  const control = event.target.closest('[data-add],[data-retry-thread]');
  if (!control || control.disabled || !current) return;
  const id = current.id;
  control.disabled = true;
  try {
    if (control.hasAttribute('data-add')) await api(endpoint(id) + '/threads', 'POST', { participantId: control.dataset.add });
    else {
      await api(threadEndpoint(id, screen.pid) + '/retry', 'POST', {});
      // Even a fast retry can end in the same authentication error.
      const status = control.closest('#thread-state');
      if (status) delete status.dataset.state;
    }
    requestUpdate(id);
  } catch (err) { notify(err.message); }
  finally { control.disabled = false; }
});
const sidebar = document.querySelector('#sidebar');
const navToggle = document.querySelector('#nav-toggle');
const narrowLayout = window.matchMedia('(max-width: 620px)');

function closeThemeList() {
  if (sidebar.matches(':popover-open')) sidebar.hidePopover();
}

function syncThemeListLayout() {
  const focused = document.activeElement;
  const inSidebar = sidebar.contains(focused);
  if (narrowLayout.matches) {
    sidebar.popover = 'auto';
    if (inSidebar) navToggle.focus({ preventScroll: true });
  } else {
    sidebar.removeAttribute('popover');
    if (inSidebar) focused.focus({ preventScroll: true });
    else if (focused === navToggle) sidebar.querySelector('.new-theme').focus({ preventScroll: true });
  }
}
syncThemeListLayout();
narrowLayout.addEventListener('change', syncThemeListLayout);
sidebar.addEventListener('toggle', event => {
  if (event.target !== sidebar || !sidebar.matches(':popover-open')) return;
  (history.querySelector('a[aria-current]') || history.querySelector('a') || sidebar.querySelector('.new-theme')).focus();
});
sidebar.addEventListener('click', event => {
  const link = event.target.closest('a[href^="#/"]');
  if (!link || !sidebar.matches(':popover-open') || event.defaultPrevented ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  closeThemeList();
  page.focus({ preventScroll: true });
});
async function start() {
  [providers, themes] = await Promise.all([api('providers'), api('themes')]);
  window.addEventListener('hashchange', navigate);
  await navigate();
  const events = new EventSource('/api/events');
  events.addEventListener('update', event => {
    const { themeId } = JSON.parse(event.data);
    requestUpdate(themeId);
  });
  // Reconcile changes made before the SSE connection opened, or while it was offline.
  const syncHistory = () => refreshHistory().catch(err => notify(err.message));
  events.addEventListener('themes', syncHistory);
  events.onopen = () => { syncHistory(); if (screen?.id) requestUpdate(screen.id); };
}
start().catch(err => { page.innerHTML = `<div class="issue">${esc(err.message)} <button class="text-action" id="reload">再読み込み</button></div>`; page.querySelector('#reload').onclick = () => location.reload(); });
