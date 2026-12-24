import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addPathFeature, featuresForPath, resolveFeature, closestFeatures, parseArgs, startRun } from '../bin/start.mjs';
import { readJson } from '../lib/util.mjs';

const FIXTURE_PROJECTS = fileURLToPath(new URL('./fixtures/projects', import.meta.url));

const features = { 'working-tab': { aliases: ['wt', 'working tab'] }, heading: { aliases: ['headings'] } };

test('resolveFeature matches the key, an alias, or a spaced alias, case-insensitively', () => {
  assert.equal(resolveFeature('working-tab', features), 'working-tab');
  assert.equal(resolveFeature('WT', features), 'working-tab');
  assert.equal(resolveFeature('working tab', features), 'working-tab');
  assert.equal(resolveFeature('Headings', features), 'heading');
  assert.equal(resolveFeature('scenario', features), null);
});

test('closestFeatures ranks by shared words in key, aliases and description', () => {
  const f = { billing: { aliases: ['invoices'], description: 'monthly invoice and payment screens' }, checkout: { aliases: ['cart'] } };
  assert.deepEqual(closestFeatures('the payment page', f), ['billing']);
  assert.deepEqual(closestFeatures('shopping cart flow', f), ['checkout']);
  assert.deepEqual(closestFeatures('login', f), []);
});

test('featuresForPath matches only a folder a feature lists exactly', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-p-'));
  mkdirSync(join(root, 'src/a/deep'), { recursive: true });
  const f = { a: { paths: ['src/a'] } };
  assert.deepEqual(featuresForPath('src/a', root, f, root), ['a']);
  assert.deepEqual(featuresForPath('src/a/deep', root, f, root), []);
  assert.deepEqual(featuresForPath('nope', root, f, root), []);
});

test('addPathFeature saves a folder as its own feature and keeps <root>', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-p-'));
  const cfgPath = join(root, 'qa.config.json');
  writeFileSync(cfgPath, JSON.stringify({ features: { 'src-a': {} } }));
  assert.equal(addPathFeature(cfgPath, join(root, 'src/a'), root), 'src-a-2');
  const saved = JSON.parse(readFileSync(cfgPath, 'utf8')).features['src-a-2'];
  assert.deepEqual(saved.paths, ['<root>/src/a']);
});

test('parseArgs reads the feature words and every flag', () => {
  assert.deepEqual(parseArgs(['working', 'tab', '--only', 'quality,review', '--target', 'stage', '--load-writes', '--cases', 'a.csv']), {
    feature: 'working tab', only: 'quality,review', target: 'stage', cases: 'a.csv', loadWrites: true, refreshMap: false,
    flags: ['--only', 'quality,review', '--target', 'stage', '--load-writes', '--cases', 'a.csv'] });
  assert.equal(parseArgs(['heading']).target, 'local');
});

test('parseArgs refuses a target other than local or stage', () => {
  assert.throws(() => parseArgs(['heading', '--target', 'https://x.com']), /local or stage/);
});

test('startRun creates the run folder and run.json for the sample project', async () => {
  const runsRoot = mkdtempSync(join(tmpdir(), 'qa-runs-'));
  process.env.QA_PROJECTS_DIR = FIXTURE_PROJECTS;
  try {
    const r = await startRun('/tmp/qa-sample/frontend', ['bill', '--only', 'quality'], { runsRoot, knowledgeDir: mkdtempSync(join(tmpdir(), 'qa-kn-')) });
    assert.equal(r.project, 'sample');
    assert.equal(r.feature, 'billing');
    assert.ok(r.runDir.startsWith(join(runsRoot, 'sample', 'billing')));
    const run = readJson(join(r.runDir, 'run.json'));
    assert.equal(run.target, 'local');
    assert.deepEqual(run.flags, ['--only', 'quality']);
    assert.ok(existsSync(join(r.runDir, 'run.json')));
    assert.equal(r.mapFresh, false);
    assert.ok(r.qaRoot && existsSync(join(r.qaRoot, 'skill', 'bin', 'start.mjs')));
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('startRun lists the known features when the name is unknown', async () => {
  process.env.QA_PROJECTS_DIR = FIXTURE_PROJECTS;
  try {
    await assert.rejects(startRun('/tmp/qa-sample', ['nope'], { runsRoot: tmpdir() }), /Unknown feature "nope". Known: billing, checkout/);
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('startRun reuses a cached map whose files have no new commits', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'qa-start-git-'));
  const projectsDir = join(dir, 'projects');
  const fe = join(dir, 'repo-fe');
  mkdirSync(join(projectsDir, 'sample'), { recursive: true });
  mkdirSync(join(fe, 'src'), { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', fe, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).trim();
  git('init');
  const filePath = 'src/billing.ts';
  writeFileSync(join(fe, filePath), 'export const total = 1;\n');
  git('add', filePath);
  git('commit', '-qm', 'init');
  const sha = git('log', '-1', '--format=%H', '--', filePath);

  writeFileSync(join(projectsDir, 'sample', 'qa.config.json'), JSON.stringify({
    name: 'sample',
    root: fe,
    rulesFiles: [],
    repos: { frontend: { path: fe, graph: 'graph.json' } },
    app: { backendUrl: 'http://127.0.0.1:8000', frontendUrl: 'http://127.0.0.1:4200' },
    e2e: { dir: join(fe, 'e2e'), envFile: '.env.e2e' },
    checks: [],
    load: {},
    features: { billing: { aliases: [] } },
  }));

  const knowledgeDir = mkdtempSync(join(tmpdir(), 'qa-kn-'));
  writeFileSync(join(knowledgeDir, 'billing.map.json'), JSON.stringify({ files: [{ repo: 'frontend', path: filePath }], heads: { frontend: sha } }));
  writeFileSync(join(fe, 'src', 'preexisting-untracked.ts'), '// keep me\n');

  process.env.QA_PROJECTS_DIR = projectsDir;
  try {
    const r = await startRun(fe, ['billing'], { runsRoot: mkdtempSync(join(tmpdir(), 'qa-runs-')), knowledgeDir });
    assert.equal(r.mapFresh, true);
    assert.deepEqual(readJson(join(r.runDir, 'map.json')).heads, { frontend: sha });
    assert.deepEqual(readJson(join(r.runDir, 'run.json')).baselineUntracked, { frontend: ['src/preexisting-untracked.ts'] });
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('--mutation is a flag, not part of the feature name', () => {
  const a = parseArgs(['working', 'tab', '--mutation']);
  assert.equal(a.feature, 'working tab');
  assert.deepEqual(a.flags, ['--mutation']);
});

test('--council is a flag, not part of the feature name', () => {
  const a = parseArgs(['heading', '--council']);
  assert.equal(a.feature, 'heading');
  assert.deepEqual(a.flags, ['--council']);
});

test('find.mjs keywords drop filler and rankFolders orders by hits', async () => {
  const { keywords, rankFolders } = await import('../bin/find.mjs');
  assert.deepEqual(keywords('the invoice payment page for users'), ['invoice', 'payment']);
  assert.deepEqual(rankFolders([['a/x.ts', 1], ['b/y.ts', 2], ['b/z.ts', 2]]), ['b (2 files)', 'a (1 files)']);
});

test('graphFiles counts NODE hits per source file and ignores other lines', async () => {
  const { graphFiles } = await import('../bin/find.mjs');
  const out = 'Graph: x\n[!] TRUNCATED\nNODE a() [src=src/a.ts loc=L1 community=1]\nNODE b() [src=src/a.ts loc=L2 community=1]\nNODE c [src=src/c.ts loc=L1]\nEDGE a --x--> b at=src/a.ts:L1\n';
  assert.deepEqual(graphFiles(out), ['src/a.ts (2 hits)', 'src/c.ts (1 hits)']);
  assert.deepEqual(graphFiles('nothing'), []);
});

test('addPathFeature names the key after the last two path segments', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-p-'));
  const cfgPath = join(root, 'qa.config.json');
  writeFileSync(cfgPath, JSON.stringify({ features: {} }));
  assert.equal(addPathFeature(cfgPath, join(root, 'src/app/pages/forecasts/org-forecasts'), root), 'forecasts-org-forecasts');
});

test('startRun turns a folder into a saved feature, then reuses it', async () => {
  const projects = mkdtempSync(join(tmpdir(), 'qa-pr-'));
  const root = mkdtempSync(join(tmpdir(), 'qa-root-'));
  mkdirSync(join(projects, 'p'), { recursive: true });
  mkdirSync(join(root, 'frontend/src/billing'), { recursive: true });
  const base = JSON.parse(readFileSync(join(FIXTURE_PROJECTS, 'sample', 'qa.config.json'), 'utf8'));
  base.root = root;
  base.repos = { frontend: { path: '<root>/frontend', graph: 'graphify-out/graph.json' } };
  base.e2e.dir = '<root>/frontend/e2e';
  base.features = {};
  writeFileSync(join(projects, 'p', 'qa.config.json'), JSON.stringify(base));
  process.env.QA_PROJECTS_DIR = projects;
  const opts = { runsRoot: mkdtempSync(join(tmpdir(), 'qa-runs-')), knowledgeDir: mkdtempSync(join(tmpdir(), 'qa-kn-')) };
  try {
    const a = await startRun(join(root, 'frontend'), ['src/billing'], opts);
    assert.equal(a.feature, 'src-billing');
    const saved = JSON.parse(readFileSync(join(projects, 'p', 'qa.config.json'), 'utf8')).features['src-billing'];
    assert.deepEqual(saved.paths, ['<root>/frontend/src/billing']);
    const b = await startRun(join(root, 'frontend'), ['src/billing'], opts);
    assert.equal(b.feature, 'src-billing');
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('playwrightCli runs cli.js directly when node_modules/.bin is missing', async () => {
  const { playwrightCli } = await import('../bin/preflight.mjs');
  const e2e = mkdtempSync(join(tmpdir(), 'qa-pw-'));
  mkdirSync(join(e2e, 'node_modules/@playwright/test'), { recursive: true });
  writeFileSync(join(e2e, 'node_modules/@playwright/test/package.json'), '{"name":"@playwright/test","version":"1.0.0"}');
  writeFileSync(join(e2e, 'node_modules/@playwright/test/cli.js'), '');
  assert.deepEqual(playwrightCli(e2e, 'npx playwright'), ['node', join(e2e, 'node_modules/@playwright/test/cli.js')]);
  assert.deepEqual(playwrightCli(e2e, 'yarn playwright'), ['yarn', 'playwright']);
  mkdirSync(join(e2e, 'node_modules/.bin'));
  writeFileSync(join(e2e, 'node_modules/.bin/playwright'), '');
  assert.deepEqual(playwrightCli(e2e, 'npx playwright'), ['npx', 'playwright']);
});

test('a repo missing at start gets no baseline, not an empty one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-gone-'));
  const gone = join(dir, 'gone');
  mkdirSync(join(dir, 'projects', 'gone'), { recursive: true });
  writeFileSync(join(dir, 'projects', 'gone', 'qa.config.json'), JSON.stringify({
    name: 'gone', root: gone, rulesFiles: [], repos: { app: { path: gone } }, app: { frontendUrl: 'http://localhost:4200' },
    e2e: { dir: join(gone, 'e2e'), envFile: '.env.e2e' }, checks: [], load: {}, features: { billing: {} },
  }));
  process.env.QA_PROJECTS_DIR = join(dir, 'projects');
  try {
    const r = await startRun(gone, ['billing'], { runsRoot: join(dir, 'runs'), knowledgeDir: join(dir, 'kn') });
    assert.deepEqual(readJson(join(r.runDir, 'run.json')).baselineUntracked, { app: null });
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('--deep is a flag, not part of the feature name', () => {
  const a = parseArgs(['checkout', '--deep']);
  assert.equal(a.feature, 'checkout');
  assert.deepEqual(a.flags, ['--deep']);
});

test('--refresh-review is a flag, not part of the feature name', () => {
  assert.equal(parseArgs(['checkout', '--refresh-review']).feature, 'checkout');
});
