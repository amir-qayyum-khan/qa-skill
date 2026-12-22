import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isProtectedPath,
  classifyTaskFile,
  recordCreatedFiles,
  inspectCreatedFiles,
  bundleCreatedFiles,
  keepCreatedFiles,
  cleanCreatedFiles,
  listUntracked,
} from '../bin/files.mjs';
import { readJson, writeJson } from '../lib/util.mjs';

test('isProtectedPath blocks config, env, auth, fixtures, knowledge, and traversal paths', () => {
  for (const p of [
    '',
    '/abs/path.ts',
    '../escape.ts',
    'e2e/.env.e2e',
    'e2e/.env.e2e.example',
    'e2e/playwright.config.ts',
    'e2e/global-setup.ts',
    'e2e/fixtures/auth.ts',
    'e2e/.auth/storageState.json',
    'e2e/catalog/README.md',
    'projects/my-app/qa.config.json',
    'projects/my-app/knowledge/checkout.md',
    'package.json',
    'CLAUDE.md',
    '.gitignore',
  ]) {
    assert.equal(isProtectedPath(p), true, `expected ${p} to be protected`);
  }
  assert.equal(isProtectedPath('e2e/specs/checkout/gen.spec.ts'), false);
  assert.equal(isProtectedPath('src/app/a.qa.spec.ts'), false);
});

test('classifyTaskFile accepts only generated task files and rejects app/unrelated files', () => {
  assert.equal(classifyTaskFile('src/app/a.qa.spec.ts', { specDirRel: 'e2e/specs/checkout' }), 'unit-qa-spec');
  assert.equal(classifyTaskFile('billing/tests/test_qa_tax.py', { specDirRel: 'e2e/specs/checkout' }), 'unit-qa-spec');
  assert.equal(classifyTaskFile('src/test-qa-a.ts', { specDirRel: 'e2e/specs/checkout' }), 'karma-scaffold');
  assert.equal(classifyTaskFile('tsconfig.qa-a.spec.json', { specDirRel: 'e2e/specs/checkout' }), 'karma-scaffold');
  assert.equal(classifyTaskFile('e2e/specs/checkout/new-case.spec.ts', { specDirRel: 'e2e/specs/checkout' }), 'e2e-spec');
  assert.equal(classifyTaskFile('e2e/specs/other/new-case.spec.ts', { specDirRel: 'e2e/specs/checkout' }), null);
  assert.equal(classifyTaskFile('src/app/service.ts', { specDirRel: 'e2e/specs/checkout' }), null);
  assert.equal(classifyTaskFile('e2e/playwright.config.ts', { specDirRel: 'e2e/specs/checkout' }), null);
});

function makeGitProject() {
  const base = mkdtempSync(join(tmpdir(), 'qa-files-'));
  const repo = join(base, 'app');
  const runsRoot = join(base, 'runs');
  const runDir = join(runsRoot, 'demo', 'checkout', '20261209-1000');
  mkdirSync(join(repo, 'e2e', 'specs', 'checkout'), { recursive: true });
  mkdirSync(join(repo, 'e2e', 'catalog'), { recursive: true });
  mkdirSync(join(repo, 'e2e', 'fixtures'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(runDir, { recursive: true });

  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(repo, 'e2e', 'playwright.config.ts'), '// config\n');
  writeFileSync(join(repo, 'e2e', '.env.e2e'), 'E2E_ORG_ID=1\n');
  writeFileSync(join(repo, 'e2e', 'fixtures', 'auth.ts'), '// fixture\n');
  writeFileSync(join(repo, 'e2e', 'catalog', 'checkout.md'), '# Checkout\n');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const x = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'init');

  // Pre-existing untracked spec must NOT be touched by /qa-files
  writeFileSync(join(repo, 'e2e', 'specs', 'checkout', 'manual-draft.spec.ts'), '// developer draft\n');

  const cfg = {
    name: 'demo',
    root: repo,
    rulesFiles: [],
    repos: { app: { path: repo } },
    app: { backendUrl: 'http://127.0.0.1:8000', frontendUrl: 'http://localhost:4200' },
    e2e: { dir: join(repo, 'e2e'), envFile: '.env.e2e' },
    checks: [],
    load: {},
    features: { checkout: { aliases: [], catalog: 'catalog/checkout.md', specDir: 'specs/checkout' } },
  };
  writeJson(join(runDir, 'run.json'), {
    project: 'demo',
    feature: 'checkout',
    startedAt: '2026-12-09T10:00:00.000Z',
    baselineUntracked: { app: ['e2e/specs/checkout/manual-draft.spec.ts'] },
  });
  return { base, repo, runsRoot, runDir, cfg, git };
}

test('files workflow records, bundles, keeps, guards modified/tracked files, and cleans safely', () => {
  const { repo, runsRoot, runDir, cfg, git } = makeGitProject();

  // Simulate files created during /qa run
  const genE2e = join(repo, 'e2e', 'specs', 'checkout', 'generated.spec.ts');
  const genUnit = join(repo, 'src', 'app.qa.spec.ts');
  const genToKeep = join(repo, 'src', 'keep-me.qa.spec.ts');
  const genToCommit = join(repo, 'src', 'committed.qa.spec.ts');
  writeFileSync(genE2e, 'test("a", () => {});\n');
  writeFileSync(genUnit, 'describe("qa", () => {});\n');
  writeFileSync(genToKeep, 'describe("keep", () => {});\n');
  writeFileSync(genToCommit, 'describe("commit", () => {});\n');
  // Simulate catalog edit (tracked file)
  writeFileSync(join(repo, 'e2e', 'catalog', 'checkout.md'), '# Checkout\n- New case\n');

  const manifest = recordCreatedFiles(runDir, { cfg });
  assert.deepEqual(
    manifest.files.map((f) => f.path).sort(),
    [
      'e2e/specs/checkout/generated.spec.ts',
      'src/app.qa.spec.ts',
      'src/committed.qa.spec.ts',
      'src/keep-me.qa.spec.ts',
    ],
  );
  assert.deepEqual(manifest.modifiedTracked, [{ repo: 'app', path: 'e2e/catalog/checkout.md' }]);

  // Bundle copies files + manifest + catalog patch
  const bundle = bundleCreatedFiles(runDir, { cfg });
  assert.ok(existsSync(join(bundle.outDir, 'files', 'app', 'e2e', 'specs', 'checkout', 'generated.spec.ts')));
  assert.ok(existsSync(join(bundle.outDir, 'manifest.json')));
  assert.ok(bundle.patchPath && readFileSync(bundle.patchPath, 'utf8').includes('New case'));

  // User edits genUnit, commits genToCommit, and marks genToKeep as kept
  writeFileSync(genUnit, 'describe("qa", () => { /* user edited */ });\n');
  git('add', 'src/committed.qa.spec.ts');
  git('commit', '-qm', 'keep committed');
  keepCreatedFiles(runDir, ['src/keep-me.qa.spec.ts'], { cfg });

  const inspected = inspectCreatedFiles(runDir, { cfg });
  const statusByPath = Object.fromEntries(inspected.items.map((i) => [i.path, i.status]));
  assert.equal(statusByPath['e2e/specs/checkout/generated.spec.ts'], 'cleanable');
  assert.equal(statusByPath['src/app.qa.spec.ts'], 'modified-by-user');
  assert.equal(statusByPath['src/committed.qa.spec.ts'], 'tracked-in-git');
  assert.equal(statusByPath['src/keep-me.qa.spec.ts'], 'kept');

  // Dry-run deletes nothing
  const dry = cleanCreatedFiles(runDir, { apply: false, runsRoot, cfg });
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.toDelete.map((i) => i.path), ['e2e/specs/checkout/generated.spec.ts']);
  assert.ok(existsSync(genE2e));

  // Apply deletes ONLY cleanable file; leaves modified, committed, kept, pre-existing draft, and config untouched
  const applied = cleanCreatedFiles(runDir, { apply: true, runsRoot, cfg });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.deleted, ['e2e/specs/checkout/generated.spec.ts']);
  assert.equal(existsSync(genE2e), false);
  assert.equal(existsSync(genUnit), true);
  assert.equal(existsSync(genToCommit), true);
  assert.equal(existsSync(genToKeep), true);
  assert.equal(existsSync(join(repo, 'e2e', 'specs', 'checkout', 'manual-draft.spec.ts')), true);
  assert.equal(existsSync(join(repo, 'e2e', 'playwright.config.ts')), true);
  assert.equal(existsSync(join(repo, 'e2e', '.env.e2e')), true);
  assert.equal(existsSync(runDir), true);

  // includeRun removes runDir when inside runsRoot
  const withRun = cleanCreatedFiles(runDir, { apply: true, includeRun: true, runsRoot, cfg });
  assert.equal(withRun.runDirRemoved, true);
  assert.equal(existsSync(runDir), false);
});

test('cleanCreatedFiles refuses to remove runDir if outside runsRoot', () => {
  const base = mkdtempSync(join(tmpdir(), 'qa-files-outside-'));
  const outsideRun = join(base, 'not-runs');
  const runsRoot = join(base, 'runs');
  mkdirSync(outsideRun, { recursive: true });
  mkdirSync(runsRoot, { recursive: true });
  writeJson(join(outsideRun, 'run.json'), { project: 'x', feature: 'y', startedAt: '2026-12-09T10:00:00Z' });
  writeJson(join(outsideRun, 'created.json'), { files: [], modifiedTracked: [] });
  const cfg = { repos: {}, features: {} };
  const res = cleanCreatedFiles(outsideRun, { apply: true, includeRun: true, runsRoot, cfg });
  assert.equal(res.runDirRemoved, false);
  assert.equal(existsSync(outsideRun), true);
});

test('record sees ignored files, and a failed git listing never makes files cleanable', () => {
  const { repo, runDir, cfg } = makeGitProject();
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'e2e/specs/\ne2e/catalog/new.md\n');
  const feature = { ...cfg.features.checkout, catalog: 'catalog/new.md' };
  const config = { ...cfg, features: { checkout: feature } };
  const run = readJson(join(runDir, 'run.json'));
  const baseline = Object.fromEntries(Object.entries(config.repos).map(([n, r]) => [n, listUntracked(config, 'checkout', r.path)]));
  writeJson(join(runDir, 'run.json'), { ...run, baselineUntracked: baseline, baselineIgnored: true });
  writeFileSync(join(repo, 'e2e', 'specs', 'checkout', 'gen.spec.ts'), '// generated\n');
  writeFileSync(join(repo, 'e2e', 'catalog', 'new.md'), '# new\n');
  const m = recordCreatedFiles(runDir, { cfg: config });
  assert.deepEqual(m.files.map((f) => f.path), ['e2e/specs/checkout/gen.spec.ts']);
  assert.deepEqual(m.newDocs.map((f) => f.path), ['e2e/catalog/new.md']);

  writeJson(join(runDir, 'run.json'), { ...run, baselineUntracked: Object.fromEntries(Object.keys(config.repos).map((n) => [n, null])) });
  const failed = recordCreatedFiles(runDir, { cfg: config });
  assert.deepEqual([failed.files, failed.skippedRepos], [[], Object.keys(config.repos)]);
});

test('accented and ignored generated files are tracked and can be staged', () => {
  const { repo, runDir, cfg, git } = makeGitProject();
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'e2e/specs/\n');
  const run = readJson(join(runDir, 'run.json'));
  writeJson(join(runDir, 'run.json'), { ...run, baselineIgnored: true });
  writeFileSync(join(repo, 'e2e', 'specs', 'checkout', 'café.spec.ts'), '// generated\n');
  const rel = 'e2e/specs/checkout/café.spec.ts';
  assert.ok(recordCreatedFiles(runDir, { cfg }).files.some((f) => f.path === rel));
  assert.deepEqual(keepCreatedFiles(runDir, [rel], { stage: true, cfg }).staged, [`app:${rel}`]);
  assert.match(git('-c', 'core.quotepath=false', 'diff', '--cached', '--name-only'), /café/);
});

test('a baseline with git-quoted names never makes files cleanable', () => {
  const { repo, runDir, cfg } = makeGitProject();
  const run = readJson(join(runDir, 'run.json'));
  writeJson(join(runDir, 'run.json'), { ...run, baselineUntracked: { app: ['"caf/303/251.spec.ts"'] } });
  writeFileSync(join(repo, 'e2e', 'specs', 'checkout', 'café.spec.ts'), '// developer draft\n');
  const m = recordCreatedFiles(runDir, { cfg });
  assert.deepEqual([m.files, m.skippedRepos], [[], ['app']]);
});
