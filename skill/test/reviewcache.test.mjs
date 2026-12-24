import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewKey, restore, save } from '../bin/reviewcache.mjs';

function fixture(chunks, flags = []) {
  const run = mkdtempSync(join(tmpdir(), 'qa-rc-'));
  mkdirSync(join(run, 'chunks'));
  mkdirSync(join(run, 'findings'));
  writeFileSync(join(run, 'run.json'), JSON.stringify({ flags }));
  writeFileSync(join(run, 'chunks', 'index.json'), JSON.stringify({ chunks: Object.keys(chunks).map((id) => ({ id })) }));
  for (const [id, text] of Object.entries(chunks)) writeFileSync(join(run, 'chunks', `${id}.txt`), text);
  return run;
}
const writeFindings = (run, id, list) => writeFileSync(join(run, 'findings', `${id}.json`), JSON.stringify(list));
const options = (run, extra = {}) => ({ model: 'sonnet', cacheFile: join(run, 'cache.json'), inputs: ['rules v1'], ...extra });

test('a saved review is restored, and only for identical code, rules and model', () => {
  const run = fixture({ c001: 'a', c002: 'b' });
  const opts = options(run);
  assert.deepEqual(restore(run, opts), { hits: [], misses: ['c001', 'c002'] });
  writeFindings(run, 'c001', [{ title: 't', orig: {} }]);
  writeFindings(run, 'c002', []);
  assert.equal(save(run, opts), 2);
  assert.deepEqual(restore(run, opts).hits, ['c001', 'c002']);
  assert.deepEqual(restore(run, { ...opts, inputs: ['rules v2'] }).hits, []);
  assert.deepEqual(restore(run, { ...opts, model: 'opus' }).hits, []);
});

test('the key does not move with a boundary between parts', () => {
  assert.notEqual(reviewKey('ab', ['c'], 'm'), reviewKey('a', ['bc'], 'm'));
});

test('missing, invalid or unrewritten findings are not cached', () => {
  const run = fixture({ c001: 'a', c002: 'b', c003: 'c' });
  const opts = options(run);
  restore(run, opts);
  writeFileSync(join(run, 'findings', 'c002.json'), '{not json');
  writeFindings(run, 'c003', [{ title: 'no orig' }]);
  assert.equal(save(run, opts), 0);
});

test('a stale findings file from an earlier attempt is removed, so it cannot be cached for new code', () => {
  const run = fixture({ c001: 'new code' });
  writeFindings(run, 'c001', []);
  restore(run, options(run));
  assert.equal(existsSync(join(run, 'findings', 'c001.json')), false);
  assert.equal(save(run, options(run)), 0);
});

test('save without a restore leaves the cache file alone', () => {
  const run = fixture({ c001: 'a' });
  const opts = options(run);
  writeFileSync(opts.cacheFile, '{"k":[]}');
  assert.equal(save(run, opts), 0);
  assert.equal(readFileSync(opts.cacheFile, 'utf8'), '{"k":[]}');
});

test('--refresh-review misses every chunk', () => {
  const run = fixture({ c001: 'a' });
  restore(run, options(run));
  writeFindings(run, 'c001', []);
  save(run, options(run));
  writeFileSync(join(run, 'run.json'), JSON.stringify({ flags: ['--refresh-review'] }));
  assert.deepEqual(restore(run, options(run)), { hits: [], misses: ['c001'] });
});

test('old plain-language rewrites are removed, so they cannot land on restored or new findings', () => {
  const run = fixture({ c001: 'a', c002: 'b' });
  restore(run, options(run));
  writeFindings(run, 'c001', []);
  save(run, options(run));
  mkdirSync(join(run, 'plain'), { recursive: true });
  for (const id of ['c001', 'c002']) writeFileSync(join(run, 'plain', `${id}.json`), '[]');
  assert.deepEqual(restore(run, options(run)), { hits: ['c001'], misses: ['c002'] });
  assert.equal(existsSync(join(run, 'plain', 'c001.json')), false);
  assert.equal(existsSync(join(run, 'plain', 'c002.json')), false);
});
