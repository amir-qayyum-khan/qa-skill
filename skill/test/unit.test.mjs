import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planProve, planFill, classifyRun, scaffold, runUnit, validRow } from '../bin/unit.mjs';

const map = { files: [
  { repo: 'frontend', path: 'src/a.ts', lang: 'ts' },
  { repo: 'backend', path: 'org/b.py', lang: 'py' },
  { repo: 'other', path: 'x.go', lang: 'go' },
] };
const cfg = { unit: { maxProve: 2, frontend: { kind: 'karma' }, backend: { kind: 'django' } } };
const f = (severity, file, line, title = `t${line}`) => ({ severity, file, line, title, why: 'w', category: 'bug' });

test('planProve takes high before medium, skips low, unknown repos and duplicates, and caps', () => {
  const plan = planProve([
    f('medium', 'src/a.ts', 5), f('low', 'src/a.ts', 1), f('high', 'org/b.py', 9),
    f('high', 'x.go', 2), f('high', 'org/b.py', 9), f('medium', 'src/a.ts', 7),
  ], map, cfg);
  assert.deepEqual(plan.map((p) => [p.id, p.repo, p.file, p.line]), [['P1', 'backend', 'org/b.py', 9], ['P2', 'frontend', 'src/a.ts', 5]]);
});

test('classifyRun tells a failing test from one that never ran', () => {
  assert.equal(classifyRun('TOTAL: 3 SUCCESS', 'karma'), 'pass');
  assert.equal(classifyRun('Expected 1 to equal 2.\nTOTAL: 1 FAILED, 2 SUCCESS', 'karma'), 'fail');
  // Angular only logs unknown elements, so that noise does not cancel a real assertion failure.
  assert.equal(classifyRun("NG0304: 'app-x' is not a known element\nExpected 1 to equal 2.\nTOTAL: 1 FAILED, 0 SUCCESS", 'karma'), 'fail');
  // A broken TestBed is not proof of a bug, even when an assertion fails after it.
  assert.equal(classifyRun('NullInjectorError: No provider for HttpClient!\nExpected undefined to be truthy.\nTOTAL: 1 FAILED, 0 SUCCESS', 'karma'), 'error');
  assert.equal(classifyRun("TypeError: Cannot read properties of undefined\nTOTAL: 1 FAILED, 0 SUCCESS", 'karma'), 'error');
  assert.equal(classifyRun('Error: src/a.qa.spec.ts:4:1 - error TS2304: Cannot find name', 'karma'), 'error');
  assert.equal(classifyRun('TOTAL: 0 SUCCESS', 'karma'), 'error');
  assert.equal(classifyRun('Ran 2 tests in 0.1s\n\nOK', 'django'), 'pass');
  assert.equal(classifyRun('Ran 2 tests in 0.1s\n\nFAILED (failures=1)', 'django'), 'fail');
  assert.equal(classifyRun('Ran 1 test in 0.1s\n\nFAILED (errors=1)', 'django'), 'error');
  assert.equal(classifyRun('ImportError: no module', 'django'), 'error');
});

test('validRow accepts only new qa test files inside the repo', () => {
  assert.ok(validRow({ id: 'P1', repo: 'frontend', spec: 'src/app/a.qa.spec.ts' }, cfg));
  assert.ok(validRow({ id: 'P1', repo: 'backend', spec: 'org/tests/test_qa_b.py' }, cfg));
  for (const spec of ['../x.qa.spec.ts', '/abs/src/a.qa.spec.ts', 'src/a.spec.ts', 'src/app/a.ts', 'org/tests/test_b.py'])
    assert.ok(!validRow({ id: 'P1', repo: spec.endsWith('.py') ? 'backend' : 'frontend', spec }, cfg), spec);
  assert.ok(!validRow({ id: 'P1', repo: 'nope', spec: 'src/a.qa.spec.ts' }, cfg));
  assert.ok(!validRow(null, cfg));
});

test('scaffold writes a Karma entry and tsconfig that import the spec', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-sc-'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'polyfills.ts'), '');
  const s = scaffold(repo, 'src/app/x/heading-sync.qa.spec.ts');
  assert.deepEqual(s, { main: 'src/test-qa-heading-sync.ts', tsconfig: 'tsconfig.qa-heading-sync.spec.json' });
  assert.match(readFileSync(join(repo, s.main), 'utf8'), /import '\.\/app\/x\/heading-sync\.qa\.spec';/);
  assert.deepEqual(JSON.parse(readFileSync(join(repo, s.tsconfig), 'utf8')).files, [s.main, 'src/polyfills.ts', 'src/app/x/heading-sync.qa.spec.ts']);
});

/** A run folder whose "tests" are node scripts that print a Karma total. */
function fakeRun(mode, rows, plan) {
  const runDir = mkdtempSync(join(tmpdir(), 'qa-un-'));
  const repo = mkdtempSync(join(tmpdir(), 'qa-repo-'));
  mkdirSync(join(runDir, 'unit'));
  writeFileSync(join(runDir, 'unit', `${mode}.plan.json`), JSON.stringify(plan));
  writeFileSync(join(runDir, 'unit', `${mode}.tests.json`), JSON.stringify(rows));
  const c = { repos: { frontend: { path: repo } }, unit: { frontend: { kind: 'karma', cmd: ['node', '-e', 'console.log(require("fs").readFileSync(process.argv[1],"utf8"))', '{spec}'] } } };
  return { runDir, repo, c };
}

test('runUnit turns test outcomes into prove results and keeps unwritten items', async () => {
  const plan = ['P1', 'P2', 'P3', 'P4'].map((id) => ({ id, repo: 'frontend', file: 'src/a.ts', line: 1, title: id }));
  const rows = [
    { id: 'P1', repo: 'frontend', spec: 'src/p1.qa.spec.ts' },
    { id: 'P2', repo: 'frontend', spec: 'src/p2.qa.spec.ts' },
    { id: 'P3', repo: 'frontend', spec: 'src/p3.qa.spec.ts' },
    { id: 'P9', repo: 'frontend', spec: '../evil.qa.spec.ts' },
    'garbage',
  ];
  const { runDir, repo, c } = fakeRun('prove', rows, plan);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'p1.qa.spec.ts'), 'Expected 1 to equal 2. TOTAL: 1 FAILED, 0 SUCCESS');
  writeFileSync(join(repo, 'src', 'p2.qa.spec.ts'), 'TOTAL: 1 SUCCESS');
  writeFileSync(join(repo, 'src', 'p3.qa.spec.ts'), 'error TS2304');
  const r = await runUnit(runDir, 'prove', c);
  assert.deepEqual(r.items.map((i) => [i.id, i.result]), [['P1', 'confirmed'], ['P2', 'not-reproduced'], ['P3', 'inconclusive'], ['P4', 'not-written']]);
  assert.ok(existsSync(join(runDir, 'unit', 'prove-P1.out')));
});

test('runUnit in fill mode reports added, fails and broken', async () => {
  const plan = ['F1', 'F2', 'F3'].map((id) => ({ id, repo: 'frontend', file: `src/${id}.ts`, pct: 0 }));
  const rows = plan.map((p) => ({ id: p.id, repo: 'frontend', spec: `src/${p.id}.qa.spec.ts` }));
  const { runDir, repo, c } = fakeRun('fill', rows, plan);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'F1.qa.spec.ts'), 'TOTAL: 4 SUCCESS');
  writeFileSync(join(repo, 'src', 'F2.qa.spec.ts'), 'Expected 1 to equal 2. TOTAL: 1 FAILED, 3 SUCCESS');
  writeFileSync(join(repo, 'src', 'F3.qa.spec.ts'), 'boom');
  const r = await runUnit(runDir, 'fill', c);
  assert.deepEqual(r.items.map((i) => [i.id, i.result, i.ran?.total ?? null]), [['F1', 'added', 4], ['F2', 'fails', 4], ['F3', 'broken', null]]);
});

test('runUnit with no tests file is skipped with a reason', async () => {
  const runDir = mkdtempSync(join(tmpdir(), 'qa-un-'));
  const r = await runUnit(runDir, 'prove', { repos: {}, unit: {} });
  assert.deepEqual([r.status, r.reason], ['skipped', 'no prove plan']);
});

test('planFill picks the lowest coverage under 50% in repos with a runner, capped', () => {
  const cov = { status: 'done', files: [
    { repo: 'frontend', path: 'a.ts', pct: 40 }, { repo: 'frontend', path: 'b.ts', pct: 0 },
    { repo: 'frontend', path: 'c.ts', pct: 50 }, { repo: 'other', path: 'd.go', pct: 0 },
    { repo: 'backend', path: 'e.py', pct: 10 }, { repo: 'backend', path: 'f.py', pct: 20 },
  ] };
  assert.deepEqual(planFill(cov, { unit: { ...cfg.unit, maxFill: 3 } }).map((p) => [p.id, p.file]), [['F1', 'b.ts'], ['F2', 'e.py'], ['F3', 'f.py']]);
});

test('planFill is empty when coverage did not run', () => {
  assert.deepEqual(planFill({ status: 'skipped', files: [] }, cfg), []);
  assert.deepEqual(planFill(null, cfg), []);
});

test('scaffold normalizes backslashes in spec import paths to POSIX slashes', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-sc-'));
  mkdirSync(join(repo, 'src'));
  const { main } = scaffold(repo, 'src\\app\\x\\foo.qa.spec.ts');
  assert.ok(readFileSync(join(repo, main), 'utf8').includes("import './app/x/foo.qa.spec';"));
});
