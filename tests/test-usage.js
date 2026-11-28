import test from 'node:test';
import assert from 'node:assert/strict';
import { codexMeters, claudeMeters, createUsageReader } from '../server/usage.js';
import { providerError } from '../server/providers/process.js';
import { meterView } from '../public/usage.js';

test('Codex windows preserve unknowns, omit sensitive fields and prefer multiple buckets over the legacy view', () => {
  const bucket = { limitId: 'alpha', primary: { windowDurationMins: 300, usedPercent: 10, resetsAt: 1000 },
    secondary: { usedPercent: 100, windowDurationMins: null, resetsAt: null }, credits: 'private' };
  const legacy = { rateLimits: bucket };
  const rows = codexMeters(legacy);
  assert.deepEqual(rows, [
    { label: 'alpha · 5時間枠', remaining: 90, resetsAt: new Date(1000000).toISOString() },
    { label: 'alpha · 第2枠', remaining: 0, resetsAt: null }
  ]);
  assert.equal(codexMeters({ ...legacy, rateLimitsByLimitId: { alpha: bucket, beta: { limitName: 'Beta', primary: { usedPercent: 0 } } } }).length, 3);
  assert.deepEqual(codexMeters({ rateLimits: { primary: { usedPercent: null } } }), []);
  assert.equal(codexMeters({}), null);
});

test('Claude official rows keep their scope and distinguish absent data from reported zero meters', () => {
  assert.equal(claudeMeters({ rate_limits: null }), null);
  assert.deepEqual(claudeMeters({ rate_limits: { limits: [] } }), []);
  assert.deepEqual(claudeMeters({ session: { total_cost_usd: 123 }, rate_limits: { limits: [
    { kind: 'weekly_scoped', percent: 23.2, scope: { model: { display_name: 'Sample' } }, resets_at: '2026-01-02T00:00:00Z' },
    { kind: 'session', percent: -1 }
  ] } }), [{ label: '週間枠 · Sample', remaining: 76.8, resetsAt: '2026-01-02T00:00:00.000Z' }]);
});

test('reset deadlines hide stale values and unknown reset dates remain explicit', () => {
  const row = { label: 'weekly <example>', remaining: 51, resetsAt: '2026-01-01T00:00:00Z' };
  const reset = Date.parse(row.resetsAt);
  assert.match(meterView(row, reset - 1), /残り 51%/);
  assert.doesNotMatch(meterView(row, reset), /51%|<example>/);
  assert.match(meterView(row, reset), /未取得/);
  assert.match(meterView({ ...row, resetsAt: null }, reset), /未報告/);
});

test('parallel lookups are independent, duplicate requests share work and shutdown cancels pending processes', async () => {
  let calls = 0;
  const reader = createUsageReader(async (id, signal) => {
    calls++;
    if (id === 'claude') return [];
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('private')), { once: true }));
  });
  const pending = reader.get('chatgpt');
  assert.equal(reader.get('chatgpt'), pending);
  assert.deepEqual(await reader.get('grok'), { status: 'manual' });
  assert.equal((await reader.get('claude')).status, 'ready');
  await reader.get('claude');
  assert.equal(calls, 3);
  await reader.close();
  assert.equal((await pending).status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(await pending), /private/);
});

test('reported auth failure, unavailable quota data and connection failures have distinct safe reasons', async () => {
  const cases = [
    [() => { throw providerError('Codex', '403 forbidden account/rateLimits/read private details'); }, /認証または権限/],
    [() => { throw providerError('Claude', 'connection failed private details'); }, /接続を確認/],
    [() => null, /このCLIから/]
  ];
  for (const [read, reason] of cases) {
    const reader = createUsageReader(read);
    const result = await reader.get('chatgpt');
    assert.equal(result.status, 'unavailable');
    assert.match(result.reason, reason);
    assert.doesNotMatch(result.reason, /private/);
    await reader.close();
  }
});
