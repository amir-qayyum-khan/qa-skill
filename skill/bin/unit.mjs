// Steps 4c/6b: plan and run the unit tests qa-unit writes.
//   prove — one test per high/medium review finding; a failing test confirms the bug.
//   fill  — tests for the feature's lowest-coverage files.
// Usage: node unit.mjs <runDir> plan prove|fill   writes unit/<mode>.plan.json for qa-unit
//        node unit.mjs <runDir> run prove|fill    runs unit/<mode>.tests.json, writes unit/<mode>.json
// The script, not the agent, runs the tests and decides each result.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { loadConfig, runCmd, readJson, writeJson, isMain, toPosix, TEST_FILE } from '../lib/util.mjs';
import { countTests } from './checks.mjs';
import { loadRun } from './report.mjs';

const SEV_RANK = { high: 0, medium: 1 };
// Generated tests must be NEW files with a qa marker, so they can never overwrite an existing spec.
const SPEC_RE = { karma: /^src\/[\w./-]+\.qa\.spec\.ts$/, django: /^[\w/]+\/test_qa_\w+\.py$/ };
const RESULTS = {
  prove: { fail: 'confirmed', pass: 'not-reproduced', error: 'inconclusive' },
  fill: { pass: 'added', fail: 'fails', error: 'broken' },
};
const FILL_BELOW_PCT = 50;

/**
 * Pick the findings worth proving: high, then medium, in repos that have a unit runner.
 * @param {object[]} findings review findings {severity,file,line,title,why}
 * @param {{files:{repo,path}[]}} map
 * @param {{unit:object}} cfg
 * @returns {{id,repo,file,line,title,why}[]} at most cfg.unit.maxProve (default 5)
 */
export function planProve(findings, map, cfg) {
  const repoOf = new Map((map.files ?? []).map((f) => [f.path, f.repo]));
  const seen = new Set();
  return findings
    .filter((f) => f.severity in SEV_RANK && cfg.unit?.[repoOf.get(f.file)]?.kind && !TEST_FILE.test(f.file))
    .sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])
    .filter((f) => { const k = `${f.file}:${f.line}`; return !seen.has(k) && seen.add(k); })
    .slice(0, cfg.unit.maxProve ?? 5)
    .map((f, i) => ({ id: `P${i + 1}`, repo: repoOf.get(f.file), file: f.file, line: f.line, title: f.title, why: f.why }));
}

/**
 * Pick the lowest-coverage feature files for new tests.
 * @param {{status:string, files:{repo,path,pct}[]}|null} coverage coverage.json
 * @param {{unit:object}} cfg
 * @returns {{id,repo,file,pct}[]} files under FILL_BELOW_PCT, at most cfg.unit.maxFill (default 3)
 */
export function planFill(coverage, cfg) {
  if (coverage?.status !== 'done') return [];
  return coverage.files
    .filter((f) => f.pct < FILL_BELOW_PCT && cfg.unit?.[f.repo]?.kind)
    .sort((a, b) => a.pct - b.pct)
    .slice(0, cfg.unit.maxFill ?? 3)
    .map((f, i) => ({ id: `F${i + 1}`, repo: f.repo, file: f.path, pct: f.pct }));
}

/**
 * Did the test run pass, fail on an assertion, or not run at all?
 * @param {string} text stdout + stderr
 * @param {"karma"|"django"} kind
 * @returns {"pass"|"fail"|"error"} error for compile, import and test setup errors (not an assertion)
 */
export function classifyRun(text, kind) {
  const n = countTests(text);
  if (!n || n.total === 0) return 'error';
  if (kind === 'django') {
    const failed = text.match(/FAILED \(([^)]*)\)/)?.[1];
    if (!failed) return 'pass';
    return /failures=/.test(failed) ? 'fail' : 'error';
  }
  if (!n.failed) return 'pass';
  // Karma counts a broken TestBed as a failed test. Only a real assertion says anything about the bug.
  const setup = /NullInjectorError|No provider for|Component .* is not resolved/;
  return /\bExpected\b/.test(text) && !setup.test(text) ? 'fail' : 'error';
}

/**
 * Is an agent-written row safe to run? Rows come from an agent, so anything odd is dropped.
 * @param {*} row {id, repo, spec}
 * @param {{unit:object}} cfg
 * @returns {boolean}
 */
export function validRow(row, cfg) {
  const kind = cfg.unit?.[row?.repo]?.kind;
  return Boolean(kind && typeof row.id === 'string' && typeof row.spec === 'string' && !row.spec.includes('..') && SPEC_RE[kind]?.test(row.spec));
}

/**
 * Write the per-spec Karma entry file and tsconfig, in the pattern the project's own test:* scripts use.
 * @param {string} repoPath
 * @param {string} spec repo-relative, e.g. src/app/x/foo.qa.spec.ts
 * @returns {{main:string, tsconfig:string}} repo-relative paths
 */
export function scaffold(repoPath, spec) {
  const normSpec = toPosix(spec);
  const slug = basename(normSpec, '.qa.spec.ts');
  const main = `src/test-qa-${slug}.ts`;
  const tsconfig = `tsconfig.qa-${slug}.spec.json`;
  const importPath = `./${toPosix(relative('src', normSpec)).replace(/\.ts$/, '')}`;
  writeFileSync(join(repoPath, main), `/**
 * Karma entry for a test written by /qa (uncommitted). Run:
 * node ./node_modules/@angular/cli/bin/ng.js test --main=${main} --ts-config=${tsconfig} --browsers=ChromeHeadless --watch=false --include=${main}
 */
import 'zone.js/testing';
import { getTestBed } from '@angular/core/testing';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';

getTestBed().initTestEnvironment(BrowserDynamicTestingModule, platformBrowserDynamicTesting(), { teardown: { destroyAfterEach: false } });

import '${importPath}';
`);
  const files = [main, ...(existsSync(join(repoPath, 'src', 'polyfills.ts')) ? ['src/polyfills.ts'] : []), spec];
  writeFileSync(join(repoPath, tsconfig), `${JSON.stringify({ extends: './tsconfig.json', compilerOptions: { outDir: `./out-tsc/spec-qa-${slug}`, types: ['jasmine', 'node'] }, files, include: [] }, null, 2)}\n`);
  return { main, tsconfig };
}

/**
 * Run each test qa-unit wrote, one at a time (Karma builds and Django's test DB do not share well).
 * @param {string} runDir
 * @param {"prove"|"fill"} mode
 * @param {{repos:object, unit:object}} cfg
 * @returns {Promise<{status:string, reason?:string, items:object[]}>} also written to unit/<mode>.json
 */
export async function runUnit(runDir, mode, cfg) {
  const plan = readJson(join(runDir, 'unit', `${mode}.plan.json`), null);
  if (!Array.isArray(plan)) return { status: 'skipped', reason: `no ${mode} plan`, items: [] };
  const raw = readJson(join(runDir, 'unit', `${mode}.tests.json`), []);
  const rows = new Map((Array.isArray(raw) ? raw : []).filter((r) => validRow(r, cfg)).map((r) => [r.id, r]));
  const items = [];
  for (const p of plan) {
    const row = rows.get(p.id);
    if (!row || !existsSync(join(cfg.repos[row.repo].path, row.spec))) { items.push({ ...p, result: 'not-written' }); continue; }
    const u = cfg.unit[row.repo];
    const repoPath = cfg.repos[row.repo].path;
    const s = u.scaffold === 'angular' ? scaffold(repoPath, row.spec) : {};
    const fill = (a) => a.replaceAll('{spec}', row.spec).replaceAll('{main}', s.main ?? '').replaceAll('{tsconfig}', s.tsconfig ?? '')
      .replaceAll('{module}', row.spec.replace(/\.py$/, '').replaceAll('/', '.'));
    const r = await runCmd(u.cmd.map(fill), { cwd: repoPath, timeoutMs: u.timeoutMs ?? 600000, env: u.env });
    const text = `${r.stdout}\n${r.stderr}`;
    writeFileSync(join(runDir, 'unit', `${mode}-${p.id}.out`), text);
    const run = r.spawnError || r.timedOut ? 'error' : classifyRun(text, u.kind);
    items.push({ ...p, spec: row.spec, ...(s.main ? { scaffold: [s.main, s.tsconfig] } : {}), run, result: RESULTS[mode][run], ran: countTests(text) });
  }
  const out = { status: 'done', items };
  writeJson(join(runDir, 'unit', `${mode}.json`), out);
  return out;
}

if (isMain(import.meta.url)) {
  const [runDir, action, mode] = process.argv.slice(2);
  try {
    if (!RESULTS[mode] || !['plan', 'run'].includes(action)) throw new Error('usage: unit.mjs <runDir> plan|run prove|fill');
    const cfg = loadConfig(readJson(join(runDir, 'run.json')).project);
    mkdirSync(join(runDir, 'unit'), { recursive: true });
    if (action === 'plan') {
      const d = loadRun(runDir);
      const plan = mode === 'prove' ? planProve(d.findings, d.map, cfg) : planFill(d.coverage, cfg);
      writeJson(join(runDir, 'unit', `${mode}.plan.json`), plan);
      console.log(`${mode} plan: ${plan.length} item(s)${plan.length ? '' : ' — nothing to do, skip qa-unit'}`);
    } else {
      const r = await runUnit(runDir, mode, cfg);
      const counts = {};
      for (const i of r.items) counts[i.result] = (counts[i.result] ?? 0) + 1;
      console.log(`${mode} ${r.status}${r.reason ? `: ${r.reason}` : ''} · ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(' · ') || 'no items'}`);
    }
  } catch (e) {
    console.log(`unit error: ${e.message}`);
    process.exitCode = 1;
  }
}
