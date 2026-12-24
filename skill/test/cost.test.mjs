import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sumUsage, priceUsage, costLine, transcriptFiles, slugFor } from '../bin/cost.mjs';

const line = (id, model, ts, u = {}) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model,
  usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5, ...u } } });

test('the same message id on several lines is counted once', () => {
  const lines = [line('m1', 'claude-opus-5-5', '2026-11-20T10:00:00Z'), line('m1', 'claude-opus-5-5', '2026-11-20T10:00:01Z'), line('m1', 'claude-opus-5-5', '2026-11-20T10:00:02Z')];
  assert.deepEqual(sumUsage(lines, '2026-11-20T09:00:00Z'), { 'claude-opus-5-5': { input: 10, cacheWrite: 100, cacheRead: 1000, output: 5 } });
});

test('entries before the run started are excluded and models are kept apart', () => {
  const lines = [line('old', 'claude-opus-5-5', '2026-11-20T08:00:00Z'), line('a', 'claude-opus-5-5', '2026-11-20T10:00:00Z'),
    line('b', 'claude-haiku-5-5', '2026-11-20T10:00:00Z', { output_tokens: 7 }), 'not json', JSON.stringify({ type: 'user', timestamp: '2026-11-20T10:00:00Z' })];
  const r = sumUsage(lines, '2026-11-20T09:00:00Z');
  assert.deepEqual(Object.keys(r).sort(), ['claude-haiku-5-5', 'claude-opus-5-5']);
  assert.equal(r['claude-opus-5-5'].input, 10);
  assert.equal(r['claude-haiku-5-5'].output, 7);
});

test('slugFor turns every /, \\, :, and . into -', () => {
  assert.equal(slugFor('/work/2026/sample-app/web'), '-work-2026-sample-app-web');
  assert.equal(slugFor('/home/a/my.app'), '-home-a-my-app');
  assert.equal(slugFor('C:\\Users\\Amir\\app.v1'), 'C--Users-Amir-app-v1');
});

function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'qa-home-'));
  const proj = join(home, '.claude', 'projects', '-w-dash');
  mkdirSync(join(proj, 'S1', 'subagents'), { recursive: true });
  writeFileSync(join(proj, 'S1.jsonl'), '');
  writeFileSync(join(proj, 'S1', 'subagents', 'agent-a.jsonl'), '');
  writeFileSync(join(proj, 'S2.jsonl'), '');
  return home;
}

test('with a session id only that session and its subagents are read', () => {
  const files = transcriptFiles({ home: fakeHome(), sessionId: 'S1', cwd: '/elsewhere' }).map((f) => f.split('/projects/')[1]).sort();
  assert.deepEqual(files, ['-w-dash/S1.jsonl', '-w-dash/S1/subagents/agent-a.jsonl']);
});

test('without a session id every session in the cwd project folder is read', () => {
  const files = transcriptFiles({ home: fakeHome(), cwd: '/w/dash' }).map((f) => f.split('/projects/')[1]).sort();
  assert.deepEqual(files, ['-w-dash/S1.jsonl', '-w-dash/S1/subagents/agent-a.jsonl', '-w-dash/S2.jsonl']);
});

const msg = (id, model, usage) => JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', message: { id, model, usage } });
const SINCE = '2026-12-01T00:00:00Z';

test('each cache write TTL and cache reads have their own price', () => {
  const r = priceUsage([msg('a', 'claude-sonnet-5-6', { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6,
    cache_creation_input_tokens: 2e6, cache_creation: { ephemeral_1h_input_tokens: 1e6, ephemeral_5m_input_tokens: 1e6 } })], SINCE);
  assert.equal(r.usd.toFixed(2), '18.60'); // 2 + 10 + 0.10 + 4 + 2.50
});

test('haiku switches price card above 100k prompt tokens', () => {
  assert.equal(priceUsage([msg('a', 'claude-haiku-5-5', { input_tokens: 100_000 })], SINCE).usd.toFixed(3), '0.010');
  assert.equal(priceUsage([msg('b', 'claude-haiku-5-5', { input_tokens: 100_001 })], SINCE).usd.toFixed(3), '0.050');
});

test('an unknown model is unpriced, not free', () => {
  const r = priceUsage([msg('a', 'mystery-1', { input_tokens: 10 })], SINCE);
  assert.equal(r.usdByModel['mystery-1'], null);
});

test('the cost line never reads as free when nothing is tracked or priced', () => {
  assert.equal(costLine({ byModel: {}, usdByModel: {}, usd: 0, totalTokens: 0 }), "cost: not tracked on this host (check the host's usage panel)");
  const t = { input: 10, cacheWrite: 0, cacheRead: 0, output: 0 };
  assert.equal(costLine({ byModel: { 'mystery-1': t }, usdByModel: { 'mystery-1': null }, usd: 0, totalTokens: 10 }), 'cost: unpriced · 10 tokens · mystery-1 10 (unpriced)');
});
