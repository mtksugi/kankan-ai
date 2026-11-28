import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliEnvironment, providerError, runEvents } from './providers/process.js';

const line = message => JSON.stringify(message) + '\n';
const missingReport = 'このCLIから契約の利用枠を取得できませんでした。';
const meter = (label, used, reset) => {
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return null;
  const stamp = reset == null ? NaN : new Date(reset).getTime();
  return { label, remaining: Number((100 - used).toFixed(2)), resetsAt: Number.isFinite(stamp) ? new Date(stamp).toISOString() : null };
};

function duration(minutes, fallback) {
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + '日枠';
  if (minutes % 60 === 0) return minutes / 60 + '時間枠';
  return minutes + '分枠';
}

export function codexMeters(result) {
  const byId = result?.rateLimitsByLimitId;
  if (!result?.rateLimits && !byId) return null;
  const buckets = byId && Object.keys(byId).length ? Object.entries(byId) : [['Codex', result?.rateLimits]];
  const rows = [];
  for (const [id, bucket] of buckets) {
    for (const [i, key] of ['primary', 'secondary'].entries()) {
      const window = bucket?.[key];
      if (!window) continue;
      const label = (bucket.limitName || bucket.limitId || id) + ' · ' + duration(window.windowDurationMins, ['第1枠', '第2枠'][i]);
      const reset = Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : null;
      const row = meter(label, window.usedPercent, reset);
      if (row) rows.push(row);
    }
  }
  return rows;
}

export function claudeMeters(report) {
  const limits = report?.rate_limits?.limits;
  if (!Array.isArray(limits)) return null;
  const kinds = { session: 'セッション枠', weekly_all: '週間枠', weekly_scoped: '週間枠' };
  return limits.flatMap(limit => {
    if (!limit) return [];
    const label = [Object.hasOwn(kinds, limit.kind) ? kinds[limit.kind] : limit.kind || limit.group || '契約枠',
      limit.scope?.model?.display_name, limit.scope?.surface?.display_name].filter(Boolean).join(' · ');
    const row = meter(label, limit.percent, typeof limit.resets_at === 'string' ? limit.resets_at : null);
    return row ? [row] : [];
  });
}

async function codexUsage(common, signal) {
  const request = {
    ...common, name: 'Codex', command: 'codex', args: ['--no-daemon', '-c', 'forced_login_method="chatgpt"', 'app-server', '--listen', 'stdio://'],
    input: line({ id: 1, method: 'initialize', params: { clientInfo: { name: 'kankan_ai', title: 'KanKan AI', version: '0.1.0' } } }),
    nextInput(event) {
      if (event.id === 1 && event.result) return line({ method: 'initialized' }) +
        line({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
    }
  };
  for await (const event of runEvents(request, signal)) {
    if ((event.id === 1 || event.id === 2) && event.error) throw providerError('Codex', event.error.message);
    if (event.id === 2 && event.result) return codexMeters(event.result);
  }
  return null;
}

async function claudeUsage(common, signal) {
  const request = { ...common, name: 'Claude', command: 'claude',
    args: ['-p', '--safe-mode', '--restricted', '--strict-mcp-config', '--tools', '', '--no-chrome',
      '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '/usage'], input: '' };
  for await (const event of runEvents(request, signal)) {
    if (event.type === 'assistant' && Object.hasOwn(event, 'usage_report')) return claudeMeters(event.usage_report);
    if (event.type === 'result' && event.is_error) throw providerError('Claude', event.result);
  }
  return null;
}

async function readQuota(id, signal) {
  const cwd = await mkdtemp(join(tmpdir(), 'kankan-usage-'));
  try {
    const common = { cwd, env: cliEnvironment() };
    return await (id === 'chatgpt' ? codexUsage : claudeUsage)(common, signal);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// Share only in-flight lookups. The next refresh always reads a new snapshot.
export function createUsageReader(read = readQuota) {
  const active = new Map();
  const stop = new AbortController();
  return {
    get(id) {
      if (!['chatgpt', 'claude'].includes(id)) return Promise.resolve({ status: 'manual' });
      if (active.has(id)) return active.get(id);
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(25_000)]);
      const pending = (async () => {
        try {
          const meters = await read(id, signal);
          if (!meters) return { status: 'unavailable', reason: missingReport };
          return { status: 'ready', checkedAt: new Date().toISOString(), meters };
        } catch (error) {
          let reason = '契約枠を照会できませんでした。公式CLIの接続を確認してください。';
          if (signal.aborted) reason = '照会が時間内に完了しませんでした。';
          else if (error.code === 'auth') reason = '認証または権限を確認できません。公式CLIのログイン状態と契約を確認してください。';
          return { status: 'unavailable', reason };
        }
      })().finally(() => active.delete(id));
      active.set(id, pending);
      return pending;
    },
    async close() {
      stop.abort();
      await Promise.allSettled(active.values());
    }
  };
}
