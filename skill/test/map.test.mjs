import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateMap, isMapFresh, filesUnder, buildMap } from '../bin/map.mjs';

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'qa-map-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=Ann', '-c', 'user.email=a@a', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'b.py'), 'x = 1\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  return { dir, git };
}

test('validateMap keeps real files and rejects bad ones with exact reasons', () => {
  const { dir } = tempRepo();
  const raw = { files: [
    { repo: 'app', path: 'a.ts' },
    { repo: 'app', path: '../../etc/passwd' },
    { repo: 'app', path: 'missing.ts' },
    { repo: 'mobile', path: 'a.ts' },
  ] };
  const { files, rejected } = validateMap(raw, { repos: { app: { path: dir } } });
  assert.deepEqual(files, [{ repo: 'app', path: 'a.ts', lang: 'ts', bytes: 20 }]);
  assert.deepEqual(rejected.map((r) => r.reason), ['outside repo', 'not found', 'unknown repo']);
});

test('validateMap turns an absolute path inside the repo into a relative one', () => {
  const { dir } = tempRepo();
  const { files } = validateMap({ files: [{ repo: 'app', path: join(dir, 'b.py') }] }, { repos: { app: { path: dir } } });
  assert.deepEqual(files, [{ repo: 'app', path: 'b.py', lang: 'py', bytes: 6 }]);
});

test('isMapFresh is true until a commit touches a mapped file', async () => {
  const { dir, git } = tempRepo();
  const cfg = { repos: { app: { path: dir } } };
  const cache = join(dir, 'cached.map.json');
  writeFileSync(cache, JSON.stringify({ files: [{ repo: 'app', path: 'a.ts' }], heads: { app: git('log', '-1', '--format=%H', '--', 'a.ts') } }));
  assert.equal(await isMapFresh(cache, cfg), true);

  writeFileSync(join(dir, 'b.py'), 'x = 2\n');
  git('commit', '-qam', 'unrelated');
  assert.equal(await isMapFresh(cache, cfg), true);

  writeFileSync(join(dir, 'a.ts'), 'export const a = 2;\n');
  git('commit', '-qam', 'touch mapped');
  assert.equal(await isMapFresh(cache, cfg), false);
});

test('a folder feature lists every source file and goes stale when one is added', async () => {
  const { dir, git } = tempRepo();
  mkdirSync(join(dir, 'src', 'tests'), { recursive: true });
  for (const n of ['a.ts', 'a.spec.ts', 'v.vue', 's.scss', 'test-qa-a.ts', 'tests/t.py']) writeFileSync(join(dir, 'src', n), 'x\n');
  git('add', '.');
  git('commit', '-qm', 'src');
  const cfg = { root: dir, repos: { app: { path: dir } }, features: { f: { paths: [join(dir, 'src')] } } };
  const listed = await filesUnder(cfg.features.f.paths, cfg);
  assert.deepEqual(listed.map((f) => f.path).sort(), ['src/a.ts', 'src/v.vue']);
  assert.equal(validateMap({ files: listed }, cfg).files.find((f) => f.path.endsWith('.vue')).lang, 'unsupported');

  const cache = join(dir, 'cached.map.json');
  writeFileSync(cache, JSON.stringify({ files: listed, heads: { app: git('log', '-1', '--format=%H', '--', 'src/a.ts', 'src/v.vue') } }));
  assert.equal(await isMapFresh(cache, cfg, 'f'), true);
  writeFileSync(join(dir, 'src', 'new.ts'), 'x\n');
  assert.equal(await isMapFresh(cache, cfg, 'f'), false);
});

test('a folder git cannot list is an error, and its cached map is not fresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-nogit-'));
  mkdirSync(join(dir, 'src'));
  const cfg = { root: dir, repos: { app: { path: dir } }, features: { f: { paths: ['src'] } } };
  await assert.rejects(filesUnder(['src'], cfg), /git cannot list/);
  const cache = join(dir, 'cached.map.json');
  writeFileSync(cache, JSON.stringify({ files: [{ repo: 'app', path: 'src/a.ts' }], heads: {} }));
  assert.equal(await isMapFresh(cache, cfg, 'f'), false);
});

test('isMapFresh is false when there is no cached map', async () => {
  assert.equal(await isMapFresh('/nonexistent/x.map.json', { repos: {} }), false);
});

test('validateMap keeps a file symbols list and drops non-string entries', () => {
  const { dir } = tempRepo();
  const { files } = validateMap({ files: [{ repo: 'app', path: 'a.ts', symbols: ['.editPLDiv()', 7, 'savePl'] }] }, { repos: { app: { path: dir } } });
  assert.deepEqual(files[0].symbols, ['.editPLDiv()', 'savePl']);
});

test('validateMap keeps only unit tests that exist and rejects invented or flag-like ones', () => {
  const { dir } = tempRepo();
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { 'test:a': 'ng test' } }));
  writeFileSync(join(dir, 'test_b.py'), 'def test_x(): pass\n');
  const raw = { files: [], unitTests: { app: ['test:a', 'test:nope', '-p x', 'test_b.py', '../x.py'], mobile: ['t'] } };
  const { unitTests, rejected } = validateMap(raw, { repos: { app: { path: dir } } });
  assert.deepEqual(unitTests, { app: ['test:a', 'test_b.py'] });
  assert.deepEqual(rejected.map((r) => [r.path, r.reason]), [['test:nope', 'unknown test'], ['-p x', 'unknown test'], ['../x.py', 'unknown test'], ['t', 'unknown repo']]);
});

test('validateMap tags JavaScript files js so they are reviewed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-map-js-'));
  for (const n of ['a.js', 'b.jsx', 'c.mjs', 'd.cjs', 'e.tsx', 'f.scss']) writeFileSync(join(dir, n), 'x');
  const raw = { files: ['a.js', 'b.jsx', 'c.mjs', 'd.cjs', 'e.tsx', 'f.scss'].map((path) => ({ repo: 'app', path })) };
  const { files } = validateMap(raw, { repos: { app: { path: dir } } });
  assert.deepEqual(files.map((f) => f.lang), ['js', 'js', 'js', 'js', 'ts', 'other']);
});

test('a folder feature with no source files maps nothing, whatever the scout listed', async () => {
  const { dir, git } = tempRepo();
  mkdirSync(join(dir, 'styles'));
  writeFileSync(join(dir, 'styles', 'a.scss'), 'x\n');
  writeFileSync(join(dir, 'outside.ts'), 'x\n');
  git('add', '.');
  git('commit', '-qm', 'styles');
  const projects = mkdtempSync(join(tmpdir(), 'qa-pr-'));
  mkdirSync(join(projects, 'p'));
  writeFileSync(join(projects, 'p', 'qa.config.json'), JSON.stringify({ name: 'p', root: dir, rulesFiles: [], repos: { app: { path: dir } },
    app: { frontendUrl: 'http://localhost:4200' }, e2e: { dir: join(dir, 'e2e'), envFile: '.env.e2e' }, checks: [], load: {}, features: { f: { paths: ['styles'] } } }));
  const runDir = mkdtempSync(join(tmpdir(), 'qa-run-'));
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ project: 'p', feature: 'f' }));
  writeFileSync(join(runDir, 'map.raw.json'), JSON.stringify({ files: [{ repo: 'app', path: 'outside.ts' }] }));
  process.env.QA_PROJECTS_DIR = projects;
  try {
    assert.deepEqual((await buildMap(runDir)).files, []);
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});
