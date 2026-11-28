import { maxTextChars } from '../public/input-policy.js';
// Article requests go directly to a checked DNS address, including after redirects.
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const excluded = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) excluded.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) excluded.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  if (isIP(address) === 4) return !excluded.check(address, 'ipv4');
  return isIP(address) === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

export function articleUrl(input) {
  if (typeof input !== 'string' || input.length > 4096) throw new Error('記事のURLを確認してください。');
  const url = URL.parse(input);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('公開されているHTTPまたはHTTPSの記事URLを指定してください。');
  }
  return url;
}

async function request(url, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const resolved = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await Promise.race([
      lookup(hostname, { all: true }),
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    ]);
  signal.throwIfAborted();
  if (!resolved.length || !resolved.every(({ address }) => isPublicAddress(address))) {
    throw new Error('公開されている記事のみ取得できます。');
  }
  const target = resolved[0];
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(url, {
      signal, agent: false, autoSelectFamily: false, family: target.family,
      lookup: (_host, options, callback) => options.all
        ? callback(null, [target])
        : callback(null, target.address, target.family),
      headers: { Accept: 'text/html,text/plain', 'Accept-Encoding': 'identity', 'User-Agent': 'KanKan-AI/1.0' },
    }, resolve);
    req.once('error', reject);
  });
}

function cleanText(text) {
  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return text.replace(/&(amp|quot|apos|lt|gt|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (match, token) => {
    if (token[0] !== '#') return entities[token.toLowerCase()];
    const number = token[1].toLowerCase() === 'x' ? parseInt(token.slice(2), 16) : Number(token.slice(1));
    return number <= 0x10ffff ? String.fromCodePoint(number) : match;
  }).replace(/[\t \u00a0]+/g, ' ').replace(/ *\n(?: *\n)* */g, '\n').trim();
}

// Extract visible text in one pass. Missing closing tags should not trigger
// a search across the whole document for every opening tag.
export function articleText(html, fallbackTitle) {
  const full = [], main = [], article = [], title = [];
  let inHead = false, inTitle = false, inMain = false, inArticle = false;
  let skipUntil = null;
  for (const [token] of html.matchAll(/<!--[\s\S]*?(?:-->|$)|<[^<>]{0,4096}>|[^<]+|</g)) {
    const tag = /^<(\/?)([\w:-]+)/.exec(token);
    if (tag) {
      const name = tag[2].toLowerCase();
      const open = !tag[1];
      if (skipUntil) {
        if (!open && name === skipUntil) skipUntil = null;
        continue;
      }
      if (open && ['script', 'style', 'noscript', 'nav', 'footer', 'header'].includes(name)) {
        skipUntil = name;
      } else if (name === 'head') inHead = open;
      else if (name === 'title') inTitle = open;
      else if (name === 'main') inMain = open;
      else if (name === 'article') inArticle = open;
      else if (['p', 'div', 'li', 'br', 'section', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(name)) {
        full.push('\n');
        if (inArticle) article.push('\n');
        if (inMain) main.push('\n');
      }
      continue;
    }
    if (skipUntil || token.startsWith('<')) continue;
    if (inTitle) title.push(token);
    if (inHead || inTitle) continue;
    full.push(token);
    if (inMain) main.push(token);
    if (inArticle) article.push(token);
  }
  return {
    title: (cleanText(title.join('')) || fallbackTitle).slice(0, 500),
    text: (cleanText(article.join('')) || cleanText(main.join('')) || cleanText(full.join(''))).slice(0, maxTextChars),
  };
}

export async function fetchArticle(input) {
  let url = articleUrl(input);
  const signal = AbortSignal.timeout(12_000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await request(url, signal);
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        url = articleUrl(new URL(response.headers.location, url).href);
        continue;
      }
      const type = response.headers['content-type'] || '';
      if (response.statusCode !== 200 || !/^(?:text\/(?:html|plain)|application\/xhtml\+xml)(?:;|$)/i.test(type)) {
        throw new Error('記事の本文を取得できませんでした。');
      }
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
        throw new Error('この記事のエンコードには対応していません。');
      }
      const parts = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > 2_000_000) throw new Error('記事が大きすぎます。');
        parts.push(chunk);
      }
      const bytesRead = Buffer.concat(parts);
      const charset = type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1]
        || bytesRead.subarray(0, 4096).toString('latin1').match(/<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i)?.[1]
        || 'utf-8';
      const body = new TextDecoder(charset).decode(bytesRead);
      const parsed = /^text\/plain/i.test(type)
        ? { title: url.hostname, text: body.trim().slice(0, maxTextChars) }
        : articleText(body, url.hostname);
      if (!parsed.text) throw new Error('記事の本文が空です。');
      return { url: url.href, ...parsed };
    } finally {
      response.destroy();
    }
  }
  throw new Error('記事の転送回数が上限を超えました。');
}
