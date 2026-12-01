import { api, articleUrls, badge, esc, imageUrl, link } from './view.js';

import { imageTypes, inputErrors, maxArticles, maxImageBytes, maxImages, maxTextChars } from './input-policy.js';

// Bind the advertised shortcut to the same submitter used by a button click.
export function bindSubmitShortcut(input, button, platform = navigator.userAgentData?.platform || navigator.platform) {
  const useCommand = /^(Mac|iPhone|iPad|iPod)/i.test(platform);
  button.setAttribute('aria-keyshortcuts', useCommand ? 'Meta+Enter' : 'Control+Enter');
  button.title = (useCommand ? '⌘＋Enter' : 'Ctrl＋Enter') + ' で送信';
  input.addEventListener('keydown', event => {
    const modifier = useCommand ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (event.key !== 'Enter' || !modifier || event.shiftKey || event.altKey || event.isComposing ||
        event.keyCode === 229 || event.repeat || event.defaultPrevented) return;
    if (button.disabled || input.readOnly || input.closest('[inert]')) return;
    event.preventDefault();
    input.form.requestSubmit(button);
  });
}

export function homeDraft() {
  return { text: '', articles: new Map(), images: [], participants: null, busy: false };
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('画像を読み込めませんでした。'));
    reader.onload = () => resolve({
      name: file.name || 'スクリーンショット', type: file.type,
      data: String(reader.result).split(',')[1], size: file.size,
    });
    reader.readAsDataURL(file);
  });
}

export function compose(page, providers, draft, onCreated, notify) {
  draft.participants ??= new Set(providers.map(p => p.id));
  page.innerHTML = `<section class="home">
    <div class="home-intro"><span class="hero-mark" aria-hidden="true">“</span><h1>今日は、何を話そう。</h1></div>
    <form class="new-post">
      <label class="field-label" for="theme-input">新しいテーマ</label>
      <div class="writing-box">
        <textarea id="theme-input" rows="6" maxlength="${maxTextChars}" placeholder="気になったこと、みんなに聞いてみたいこと…">${esc(draft.text)}</textarea>
        <div class="attach-tools"><label class="file-button"><span aria-hidden="true">＋</span> 画像を添付<input type="file" multiple accept="${imageTypes.join(',')}"></label><span class="input-hint">記事のURL・画像の貼り付けも可</span></div>
      </div>
      <div class="assets"></div>
      <fieldset class="participant-field"><legend>誰に聞く？</legend><div class="chips">${providers.map(p =>
        `<label class="chip"><input type="checkbox" value="${esc(p.id)}"${draft.participants.has(p.id) ? ' checked' : ''}>${badge(p)}<span>${esc(p.name)}</span><span class="tick" aria-hidden="true">✓</span></label>`
      ).join('')}</div>
        <p class="input-hint">テーマ名を付けるため、最初の投稿と添付は<a href="#/settings">「ちょっと聞く」のモデル</a>にも送ります。</p>
      </fieldset>
      <div class="submit-line"><button class="primary">テーマを送る <span aria-hidden="true">↗</span></button></div>
    </form></section>`;
  const form = page.querySelector('form');
  const input = form.querySelector('textarea');
  const assets = form.querySelector('.assets');
  const button = form.querySelector('.primary');
  bindSubmitShortcut(input, button);
  const fileInput = form.querySelector('[type=file]');
  let debounce;
  let readingImages = false;

  const refreshButton = () => {
    button.disabled = draft.busy || readingImages || !draft.participants.size || !(draft.text.trim() || draft.images.length);
    button.firstChild.textContent = draft.busy ? '送信中… ' : 'テーマを送る ';
  };
  function renderAssets() {
    if (!form.isConnected) return;
    assets.innerHTML = (draft.images.length ? '<div class="thumbs">' + draft.images.map((image, i) =>
      `<div class="thumb"><img alt="${esc(image.name)}" src="${imageUrl(image)}"><button data-remove="${i}" type="button" aria-label="画像を外す">×</button></div>`
    ).join('') + '</div>' : '') + [...draft.articles].map(([url, entry]) => {
      const action = entry.error ? `<p class="error">${esc(entry.error)} 本文または画像で補えます。</p>
        <textarea maxlength="${maxTextChars}" class="fallback" data-fallback="${esc(url)}" placeholder="記事本文を貼り付ける" aria-label="記事本文">${esc(entry.fallback || '')}</textarea>
        <div class="asset-actions"><button type="button" class="text-action" data-retry="${esc(url)}">再取得</button>
        <label><input type="checkbox" data-skip="${esc(url)}" ${entry.skip ? 'checked' : ''}> 本文なしで続ける</label></div>` : '';
      const preview = entry.value ? `<details><summary>取得した本文</summary><p>${esc(entry.value.text)}</p></details>` : '';
      return `<div class="article"><div class="asset-title">${link(entry.value?.title || new URL(url).hostname, url)}
        <span class="muted">${entry.value ? '取得済み' : entry.error ? '' : '取得中…'}</span></div>${action}${preview}</div>`;
    }).join('');
  }
  async function loadArticle(url, entry) {
    try { entry.value = await api('articles', 'POST', { url }); }
    catch (err) { entry.error = err.message; }

  }
  function renderWhenIdle() {
    // Rendering a completed preview must preserve an in-progress fallback edit on another article.
    if (form.contains(document.activeElement) && document.activeElement.matches('.fallback')) {
      document.activeElement.addEventListener('blur', renderAssets, { once: true });
    } else renderAssets();
  }
  async function syncArticles() {
    const urls = articleUrls(draft.text);
    for (const url of draft.articles.keys()) if (!urls.includes(url)) draft.articles.delete(url);
    for (const url of urls.slice(0, maxArticles)) {
      if (!draft.articles.has(url)) {
        const entry = {};
        draft.articles.set(url, entry);
        entry.loading = loadArticle(url, entry);
      }
    }
    renderWhenIdle();
    await Promise.all([...draft.articles.values()].map(entry => entry.loading));
    renderWhenIdle();
  }

  async function addFiles(files) {
    if (!files.length || draft.busy || readingImages) return;
    readingImages = true;
    refreshButton();
    try {
      if (files.some(file => !imageTypes.includes(file.type))) throw new Error(inputErrors.imageType);
      if (draft.images.length + files.length > maxImages) throw new Error(inputErrors.images);
      if ([...draft.images, ...files].reduce((total, image) => total + image.size, 0) > maxImageBytes) throw new Error(inputErrors.imageSize);
      draft.images.push(...await Promise.all(files.map(readImage)));
      renderAssets();
    } catch (err) { notify(err.message); }
    finally { readingImages = false; fileInput.value = ''; refreshButton(); }
  }
  fileInput.onchange = () => addFiles([...fileInput.files]);
  input.onpaste = event => {
    const files = [...event.clipboardData.files];
    if (files.length) { event.preventDefault(); addFiles(files); }
  };
  input.oninput = () => {
    draft.text = input.value;
    refreshButton();
    clearTimeout(debounce);
    debounce = setTimeout(() => { if (form.isConnected && !draft.busy) syncArticles(); }, 750);
  };
  form.onchange = event => {
    if (event.target.matches('.chip input')) {
      if (event.target.checked) draft.participants.add(event.target.value);
      else draft.participants.delete(event.target.value);
      refreshButton();
    }
    if (event.target.dataset.skip) draft.articles.get(event.target.dataset.skip).skip = event.target.checked;
  };
  assets.oninput = event => {
    if (event.target.dataset.fallback) draft.articles.get(event.target.dataset.fallback).fallback = event.target.value;
  };
  assets.onclick = event => {
    const control = event.target.closest('button');
    if (!control) return;
    if (control.dataset.remove !== undefined) {
      draft.images.splice(Number(control.dataset.remove), 1);
      renderAssets(); refreshButton();
    }
    if (control.dataset.retry) { draft.articles.delete(control.dataset.retry); syncArticles(); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (button.disabled) return;
    clearTimeout(debounce);
    draft.busy = true;
    form.inert = true;
    refreshButton();
    try {
      if (articleUrls(draft.text).length > maxArticles) throw new Error(inputErrors.articles);
      await syncArticles();
      const articles = [];
      for (const [url, entry] of draft.articles) {
        if (entry.value) articles.push(entry.value);
        else if (entry.fallback?.trim()) articles.push({ url, title: new URL(url).hostname, text: entry.fallback.trim() });
        else if (!entry.skip) throw new Error('取得できなかった記事に本文を追加するか、「本文なしで続ける」を選んでください。');
      }
      const images = draft.images.map(({ name, type, data }) => ({ name, type, data }));
      const theme = await api('themes', 'POST', { text: draft.text.trim(), articles, images, participants: [...draft.participants] });
      onCreated(theme, form.isConnected);
    } catch (err) { notify(err.message); }
    finally { draft.busy = false; form.inert = false; refreshButton(); }
  };
  refreshButton();
  syncArticles();
}
