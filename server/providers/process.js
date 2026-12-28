import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { authMessage } from '../../public/provider-errors.js';

// Passing an explicit environment avoids silently using separately billed API credentials.
export function cliEnvironment() {
  const allowed = ['PATH','HOME','LANG','LC_ALL','TMPDIR','USER','LOGNAME','SSL_CERT_FILE','SSL_CERT_DIR'];
  return Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key,process.env[key]]));
}

const MAX_EVENT_BYTES = 32 * 1024 * 1024;

export function providerError(name, diagnostic) {
  const detail = String(diagnostic);
  if (/authenticat|unauth|sign.?in|login|log in|api.?key|credential|permission.?denied|insufficient.?scope|forbidden|\b40[13]\b/i.test(detail)) {
    return Object.assign(new Error(authMessage(name)), { code: 'auth' });
  }
  if (/\b429\b|quota|rate.?limit|resource.exhausted|usage.limit|capacity.limit|credit.limit|out of.*credits|hit your.*limit/i.test(detail)) {
    return Object.assign(new Error(`${name} はいま利用上限に達しています。`), { code: 'quota' });
  }
  if (/model.*(?:unavailable|not found|not available|invalid)|bad model|unknown model/i.test(detail)) {
    return new Error(`${name} の指定モデルを利用できません。モデルと契約設定を確認してください。`);
  }
  // Diagnostics may contain prompts, local paths, or credentials.
  return new Error(`${name} との接続に失敗しました。公式クライアントのバージョンと利用状態を確認してください。`);
}

function stopGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export async function loginClaude(signal) {
  const cwd = await mkdtemp(join(tmpdir(), 'kankan-login-'));
  try {
    signal.throwIfAborted();
    // Claude opens the browser and handles the callback. Keep stdin open for
    // the CLI's prompt and discard all output, including authorization URLs.
    const child = spawn('claude', ['auth', 'login'], {
      cwd, env: cliEnvironment(), detached: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const stop = () => stopGroup(child);
    signal.addEventListener('abort', stop, { once: true });
    try {
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      signal.throwIfAborted();
      if (code !== 0) throw new Error('Claude login failed');
    } finally {
      signal.removeEventListener('abort', stop);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function* lines(stream) {
  let text = '';
  const decoder = new StringDecoder('utf8');
  for await (const buffer of stream) {
    text += decoder.write(buffer);
    let end;
    while ((end = text.indexOf('\n')) >= 0) {
      if (end > MAX_EVENT_BYTES) throw new Error('AIの応答イベントが大きすぎます。');
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      if (line.trim()) yield line;
    }
    if (text.length > MAX_EVENT_BYTES) throw new Error('AIの応答イベントが大きすぎます。');
  }
  text += decoder.end();
  if (text.trim()) yield text;
}

// All providers run as separate process groups so cancellation also stops SDK/CLI helpers.
export async function* runEvents({command, args, env, cwd, input, nextInput, name}, signal) {
  signal.throwIfAborted();
  const child = spawn(command, args, {cwd, env, detached: true, stdio: ['pipe','pipe','pipe']});
  let spawnError;
  let stderr = '';
  const closed = new Promise(resolve => {
    child.once('error', error => { spawnError = error; });
    child.once('close', code => resolve(code));
  });
  child.stderr.on('data', buffer => { stderr = (stderr + buffer.toString()).slice(-4096); });
  child.stdin.on('error', () => {}); // Early exit (including auth failures) can close stdin.
  const stop = () => stopGroup(child);
  signal.addEventListener('abort', stop, {once:true});
  if (nextInput) child.stdin.write(input);
  else child.stdin.end(input);
  try {
    for await (const line of lines(child.stdout)) {
      signal.throwIfAborted();
      let event;
      try { event = JSON.parse(line); }
      catch { throw providerError(name, line); }
      const reply = nextInput?.(event);
      if (reply) child.stdin.write(reply);
      yield event;
    }
    const code = await closed;
    signal.throwIfAborted();
    if (spawnError?.code === 'ENOENT') throw new Error(`${name} の接続コマンドが見つかりません。docs/providers.md の準備手順を確認してください。`);
    if (spawnError || code !== 0) throw providerError(name, stderr);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await closed;
  }
}
