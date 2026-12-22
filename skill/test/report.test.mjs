import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeReport, loadRun, verdict, renderPage, attachmentHref } from '../bin/report.mjs';

const PAGES = ['index', 'cases', 'tests', 'quality', 'performance', 'issues', 'manual'];

/** Copy a fixture run to a temp dir; Playwright writes absolute attachment paths, so fill them in. */
function fixtureRun(name) {
  const dir = mkdtempSync(join(tmpdir(), `qa-rep-${name}-`));
  cpSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), dir, { recursive: true });
  const pw = join(dir, 'pw', 'results.json');
  if (existsSync(pw)) writeFileSync(pw, readFileSync(pw, 'utf8').replaceAll('__RUN__', dir));
  return dir;
}
const page = (dir, p) => readFileSync(join(dir, `${p}.html`), 'utf8');

test('a full run writes all seven pages and the stylesheet', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  for (const p of PAGES) assert.ok(existsSync(join(dir, `${p}.html`)), p);
  assert.ok(existsSync(join(dir, 'style.css')));
});

test('the summary lists the top finding, high first', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  const idx = page(dir, 'index');
  assert.match(idx, /MJ overwritten when PP toggled/);
  assert.ok(idx.indexOf('MJ overwritten') < idx.indexOf('alert(1)'), 'high before medium');
});

test('no page shows people\'s names or the run cost', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  for (const p of PAGES) {
    const h = page(dir, p);
    assert.doesNotMatch(h, /Sara Khan|Bo Li/, p);
    assert.doesNotMatch(h, /Run cost|claude-opus|tokens/, p);
  }
});

test('untrusted text is escaped on every page', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  for (const p of PAGES) {
    const html = page(dir, p);
    assert.ok(!html.includes('<script>alert(1)</script>'), `raw script on ${p}`);
    assert.ok(!html.includes('<b>90</b>'), `raw tag on ${p}`);
  }
  assert.match(page(dir, 'issues'), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('screenshots link relative to the run folder and inline bodies are saved as files', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  const t = page(dir, 'tests');
  assert.match(t, /href="\.\/pw\/artifacts\/wt-pp\/step-1\.png"/);
  assert.match(t, /<img[^>]+loading="lazy"/);
  assert.match(t, /href="\.\/shots\/[^"]+\.png"/);
  assert.match(t, /app-bug/);
});

test('cases show their source and status from the Playwright results', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  const c = page(dir, 'cases');
  assert.match(c, /supplied/);
  const row = (title, st) => new RegExp(`${title}</span> <span class="st st-${st}">`);
  assert.match(c, row('PP toggles to MJ', 'pass'));
  assert.match(c, row('Closing balance equals opening plus movements', 'fail'));
  assert.match(c, row('Grid looks right in dark mode', 'manual'));
});

test('app down: tests and performance say Not run with the reason', () => {
  const dir = fixtureRun('run-app-down');
  writeReport(dir);
  for (const p of ['tests', 'performance']) {
    assert.match(page(dir, p), /Not run/, p);
    assert.match(page(dir, p), /backend not reachable/, p);
  }
});

test('verdict is incomplete when e2e did not run, fail when something failed', () => {
  assert.equal(verdict(loadRun(fixtureRun('run-app-down'))), 'incomplete');
  assert.equal(verdict(loadRun(fixtureRun('run-full'))), 'fail');
});

test('renderPage marks the active page and links the stylesheet', () => {
  const html = renderPage('QA · x', 'issues', '<p>hi</p>');
  assert.match(html, /<link rel="stylesheet" href="style\.css">/);
  assert.match(html, /<a href="issues\.html" aria-current="page">/);
  assert.match(html, /<meta name="viewport"/);
});

const passing = { suites: [{ specs: [{ title: 't', tests: [{ status: 'expected', results: [] }] }] }] };
const base = (o = {}) => ({ run: { flags: [] }, preflight: null, map: {}, checks: { steps: [{ name: 'lint', status: 'pass' }] }, cases: [], pw: passing, heal: [],
  load: null, chunks: { chunks: [{ id: 'c001' }] }, findings: [], findingsFiles: 1, cost: null, ...o });

test('a run that tested nothing is not a pass', () => {
  assert.equal(verdict(base()), 'pass');
  const skipped = { suites: [{ specs: [{ title: 't', tests: [{ status: 'skipped', results: [] }] }] }] };
  for (const o of [
    { pw: { suites: [] } },
    { pw: skipped },
    { pw: { ...passing, errors: [{ message: 'Error: login failed' }] } },
    { checks: { steps: [] } },
    { chunks: { chunks: [] }, findingsFiles: 0 },
    { map: { files: [{ path: 'a.vue', lang: 'unsupported' }] } },
  ]) assert.equal(verdict(base(o)), 'incomplete', JSON.stringify(o));
});

test('serious findings fail the verdict however the agent wrote them', () => {
  assert.equal(verdict(base({ council: { findings: [{ severity: 'P0' }] } })), 'fail');
  const dir = fixtureRun('run-app-down');
  rmSync(join(dir, 'findings'), { recursive: true, force: true });
  mkdirSync(join(dir, 'findings'));
  writeFileSync(join(dir, 'findings', 'c001.json'), '[{"severity":"High"},{"severity":"critical"},{"severity":"LOW"}]');
  writeFileSync(join(dir, 'findings', 'c002.json'), '[{,');
  const d = loadRun(dir);
  assert.deepEqual(d.findings.map((f) => f.severity), ['high', 'high', 'low']);
  assert.equal(d.findingsFiles, 1);
  assert.equal(verdict(d), 'fail');
});

test('a case that failed in one browser stays failed when another passed', () => {
  const dir = fixtureRun('run-full');
  const spec = (status) => ({ title: 'same', file: 'a.spec.ts', tests: [{ status, results: [] }] });
  writeFileSync(join(dir, 'pw', 'results.json'), JSON.stringify({ suites: [{ specs: [spec('unexpected'), spec('expected')] }] }));
  writeFileSync(join(dir, 'cases.json'), JSON.stringify([{ id: 'X', title: 'Same', type: 'auto', testTitle: 'same', spec: 'specs/x/a.spec.ts' }]));
  writeReport(dir);
  assert.match(page(dir, 'cases'), /Same<\/span> <span class="st st-fail">/);
});

test('verdict is incomplete when checks never ran', () => {
  assert.equal(verdict(base({ checks: null })), 'incomplete');
});

test('verdict is incomplete when some review chunks have no findings file', () => {
  assert.equal(verdict(base({ chunks: { chunks: [{ id: 'c001' }, { id: 'c002' }] }, findingsFiles: 1 })), 'incomplete');
  assert.equal(verdict(base({ chunks: null })), 'incomplete');
});

test('steps left out with --only do not make the verdict incomplete', () => {
  assert.equal(verdict(base({ run: { flags: ['--only', 'tests'] }, checks: null, chunks: null })), 'pass');
});

test('a missing .env.e2e is the not-run reason for e2e', () => {
  const dir = fixtureRun('run-app-down');
  writeFileSync(join(dir, 'preflight.json'), JSON.stringify({ backend: { up: true }, frontend: { up: true }, envE2e: 'missing-example', graph: {}, startCommands: [] }));
  writeReport(dir);
  assert.match(page(dir, 'tests'), /Not run<\/strong> — e2e\/\.env\.e2e missing/);
  assert.match(page(dir, 'index'), /\.env\.e2e/);
});

test('malformed agent output does not stop the report', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'heal.json'), JSON.stringify([{ testTitle: 'CB = OB + movements' }]));
  writeFileSync(join(dir, 'cases.json'), JSON.stringify([{ id: 'X', title: 'm', type: 'manual', steps: 'one step' }, null]));
  writeFileSync(join(dir, 'findings', 'c002.json'), JSON.stringify({ not: 'an array' }));
  writeReport(dir);
  assert.match(page(dir, 'manual'), /one step/);
});

test('attachment links are always ./-relative so a file name cannot become a URL scheme', () => {
  const dir = fixtureRun('run-full');
  const pw = join(dir, 'pw', 'results.json');
  writeFileSync(pw, readFileSync(pw, 'utf8').replace('wt-pp/step-1.png', 'javascript:alert(1).png'));
  writeReport(dir);
  assert.match(page(dir, 'tests'), /href="\.\/pw\/artifacts\/javascript:alert\(1\)\.png"/);
});

test('external attachment paths use valid file:// URLs via pathToFileURL', () => {
  const dir = fixtureRun('run-full');
  const pw = join(dir, 'pw', 'results.json');
  const ext = join(tmpdir(), 'external path', 'step 1.png');
  writeFileSync(pw, readFileSync(pw, 'utf8').replace(join(dir, 'pw', 'artifacts', 'wt-pp', 'step-1.png'), ext));
  writeReport(dir);
  assert.ok(page(dir, 'tests').includes(`href="${pathToFileURL(ext).href}"`));
});

test('tests page lists coverage lowest first and flags files no test loads', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'coverage.json'), JSON.stringify({ status: 'done', total: { lines: 10, hit: 8, pct: 80 }, files: [
    { repo: 'frontend', path: 'src/high.ts', lines: 10, hit: 8, pct: 80, loaded: true },
    { repo: 'frontend', path: 'src/none.ts', lines: 0, hit: 0, pct: 0, loaded: false },
  ] }));
  writeReport(dir);
  const t = page(dir, 'tests');
  assert.ok(t.indexOf('src/none.ts') < t.indexOf('src/high.ts'));
  assert.match(t, /no test loads it/);
  assert.match(page(dir, 'index'), /80%<\/b><span>line coverage/);
});

test('unit table shows passed over total tests', () => {
  const dir = fixtureRun('run-full');
  const checks = JSON.parse(readFileSync(join(dir, 'checks.json'), 'utf8'));
  checks.steps.push({ name: 'karma', status: 'fail', unit: true, counts: { error: 1, warning: 0, info: 0 }, top: [], ran: { total: 26, failed: 2 } });
  writeFileSync(join(dir, 'checks.json'), JSON.stringify(checks));
  writeReport(dir);
  assert.match(page(dir, 'tests'), /24 \/ 26/);
});

test('coverage that did not run says why', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  assert.match(page(dir, 'tests'), /Coverage<\/h2><p class="notrun"><strong>Not run<\/strong> — coverage step did not run/);
});

test('a finding proved by a unit test carries a badge and the proof section lists the test', () => {
  const dir = fixtureRun('run-full');
  mkdirSync(join(dir, 'unit'), { recursive: true });
  writeFileSync(join(dir, 'unit', 'prove.json'), JSON.stringify({ status: 'done', items: [
    { id: 'P1', file: 'src/wt.service.ts', line: 40, title: '<script>alert(1)</script>', spec: 'src/wt.qa.spec.ts', run: 'fail', result: 'confirmed' },
  ] }));
  writeReport(dir);
  const i = page(dir, 'issues');
  assert.match(i, /st-confirmed">confirmed by test/);
  assert.match(i, /<h2>Proof by unit test<\/h2>/);
  assert.match(i, /src\/wt\.qa\.spec\.ts/);
  assert.doesNotMatch(i, /<script>alert/);
});

test('tests page lists new unit tests with their result', () => {
  const dir = fixtureRun('run-full');
  mkdirSync(join(dir, 'unit'), { recursive: true });
  writeFileSync(join(dir, 'unit', 'fill.json'), JSON.stringify({ status: 'done', items: [
    { id: 'F1', file: 'src/a.ts', pct: 0, spec: 'src/a.qa.spec.ts', result: 'added', ran: { total: 4, failed: 0 } },
    { id: 'F2', file: 'src/b.ts', pct: 10, result: 'not-written' },
  ] }));
  writeReport(dir);
  const t = page(dir, 'tests');
  assert.match(t, /<h2>New unit tests \(uncommitted\)<\/h2>/);
  assert.match(t, /src\/a\.qa\.spec\.ts/);
  assert.match(t, /st-added">added/);
});

test('summary compares with the last run and marks what got worse', () => {
  const dir = fixtureRun('run-full');
  const base = { unit: { total: 30, failed: 0 }, coveragePct: 70, findings: 5, high: 1, confirmed: null, e2ePass: 2, e2eFail: 0, mutationScore: null };
  writeFileSync(join(dir, 'trend.json'), JSON.stringify({
    prev: { ...base, runId: '20261120-1000' },
    cur: { ...base, runId: '20261121-1000', coveragePct: 65, findings: 3 },
  }));
  writeReport(dir);
  const i = page(dir, 'index');
  assert.match(i, /<h2>Since last run \(20261120-1000\)<\/h2>/);
  assert.match(i, /Line coverage<\/td><td>70%<\/td><td>65%<\/td><td><span class="st st-worse">−5/);
  assert.match(i, /Review findings<\/td><td>5<\/td><td>3<\/td><td><span class="st st-better">−2/);
});

test('first run has no comparison table', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'trend.json'), JSON.stringify({ prev: null, cur: { runId: 'x' } }));
  writeReport(dir);
  assert.doesNotMatch(page(dir, 'index'), /Since last run/);
});

test('tests page shows the mutation score and the mutants that survived', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'mutation.json'), JSON.stringify({ status: 'done', total: 3, killed: 2, invalid: 0, score: 2 / 3, survived: [
    { repo: 'frontend', path: 'src/a.ts', line: 7, op: '=== → !==', original: 'if (a === b) {', mutant: 'if (a !== b) {' },
  ] }));
  writeReport(dir);
  const t = page(dir, 'tests');
  assert.match(t, /<h2>Mutation \(sampled\)<\/h2>/);
  assert.match(t, /67%/);
  assert.match(t, /src\/a\.ts:7/);
});

test('mutation without the flag says how to turn it on', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  assert.match(page(dir, 'tests'), /Mutation \(sampled\)<\/h2><p class="notrun"><strong>Not run<\/strong> — not selected \(use --mutation\)/);
});

test('each case is a card with steps, expected result and the screenshots of its test', () => {
  const dir = fixtureRun('run-full');
  const cases = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'));
  cases[1].steps = ['Open the Working Tab', 'Change a movement'];
  cases[1].expected = 'Closing balance equals opening plus movements';
  writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases));
  writeReport(dir);
  const c = page(dir, 'cases');
  const card = c.slice(c.lastIndexOf('<details', c.indexOf('WT-2')), c.indexOf('WT-3'));
  assert.match(card, /<details class="case-card" open>/, 'failing case opens by itself');
  assert.match(card, /<ol class="steps"><li><span class="do">Open the Working Tab<\/span><\/li><li><span class="do">Change a movement<\/span><\/li><\/ol>/);
  assert.match(card, /Expected/);
  assert.match(card, /What went wrong/);
  assert.match(card, /<img src="[^"]+" alt="shot"/);
});

test('an automated case with no steps points to its spec', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  const c = page(dir, 'cases');
  assert.match(c.slice(c.indexOf('WT-1'), c.indexOf('WT-2')), /Steps were not written down for this case\. See <code>specs\/forecasts\/wt-pp\.spec\.ts<\/code>/);
});

test('a video attached to a test plays on its case card', () => {
  const dir = fixtureRun('run-full');
  const f = join(dir, 'pw', 'results.json');
  const pw = JSON.parse(readFileSync(f, 'utf8'));
  const walk = (s) => { for (const sp of s.specs ?? []) for (const t of sp.tests) if (sp.title === 'PP toggles to MJ') t.results.at(-1).attachments.push({ name: 'video', contentType: 'video/webm', path: join(dir, 'pw', 'v.webm') }); (s.suites ?? []).forEach(walk); };
  pw.suites.forEach(walk);
  writeFileSync(f, JSON.stringify(pw));
  writeReport(dir);
  assert.match(page(dir, 'cases'), /<video controls preload="metadata" src="\.\/pw\/v\.webm">/);
});

test('a test with a video shows the video instead of its screenshots', () => {
  const dir = fixtureRun('run-full');
  const f = join(dir, 'pw', 'results.json');
  const pw = JSON.parse(readFileSync(f, 'utf8'));
  const walk = (s) => { for (const sp of s.specs ?? []) for (const t of sp.tests) if (sp.title === 'PP toggles to MJ') t.results.at(-1).attachments.push({ name: 'video', contentType: 'video/webm', path: join(dir, 'pw', 'v.webm') }); (s.suites ?? []).forEach(walk); };
  pw.suites.forEach(walk);
  writeFileSync(f, JSON.stringify(pw));
  writeReport(dir);
  const t = page(dir, 'tests');
  assert.match(t, /<th>Video<\/th>/);
  const row = t.slice(t.indexOf('PP toggles to MJ'), t.indexOf('</tr>', t.indexOf('PP toggles to MJ')));
  assert.match(row, /<video controls preload="metadata" src="\.\/pw\/v\.webm">/);
  assert.doesNotMatch(row, /<img/);
  const c = page(dir, 'cases');
  const card = c.slice(c.lastIndexOf('<details class="case-card"', c.indexOf('v.webm')), c.indexOf('</details>', c.indexOf('v.webm')));
  assert.doesNotMatch(card, /<h4>Screenshots<\/h4>/);
});

test('terminal colour codes are stripped from error text', () => {
  const dir = fixtureRun('run-full');
  const f = join(dir, 'pw', 'results.json');
  writeFileSync(f, readFileSync(f, 'utf8').replace(/"message":"/, '"message":"\\u001b[31mred\\u001b[39m '));
  writeReport(dir);
  assert.doesNotMatch(page(dir, 'tests') + page(dir, 'cases'), /\u001b|\[31m/);
});

test('bullet lines in a finding render as a list', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'findings', 'c009.json'), JSON.stringify([{ severity: 'low', category: 'bug', file: 'a.ts', line: 1, title: 'T', why: 'When you save:\n- the grid reloads\n- totals reset', fix: 'Keep totals.' }]));
  writeReport(dir);
  assert.match(page(dir, 'issues'), /<p>When you save:<\/p><ul><li>the grid reloads<\/li><li>totals reset<\/li><\/ul>/);
});

test('case screenshots carry the step name, and a timeout is said in plain words', () => {
  const dir = fixtureRun('run-full');
  const f = join(dir, 'pw', 'results.json');
  writeFileSync(f, readFileSync(f, 'utf8').replace(/"message":"[^"]*"/, '"message":"Test timeout of 60000ms exceeded."'));
  writeReport(dir);
  const c = page(dir, 'cases');
  assert.match(c, /<figure><a href="[^"]+"><img [^>]*alt="shot"[^>]*><\/a><figcaption>shot<\/figcaption><\/figure>/);
  assert.match(c, /The test ran out of time after 60 s: a step never finished/);
});

test('backticked code in a finding renders as code, still escaped', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'findings', 'c009.json'), JSON.stringify([{ severity: 'low', category: 'bug', file: 'a.ts', line: 1, title: 'T', why: 'Calls `reconcile(<b>)` twice', fix: 'Call `x` once.' }]));
  writeReport(dir);
  assert.match(page(dir, 'issues'), /Calls <code>reconcile\(&lt;b&gt;\)<\/code> twice/);
});

test('manual cases show setup and each step with what you should see', () => {
  const dir = fixtureRun('run-full');
  const cases = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'));
  cases[2].setup = ['Log in as the e2e user', 'Pick the Excel org'];
  cases[2].steps = [{ action: 'Open the Working Tab', expected: 'The grid loads with <months>' }, 'Switch to dark mode'];
  writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases));
  writeReport(dir);
  for (const p of ['manual', 'cases']) {
    const h = page(dir, p);
    assert.match(h, /Before you start<\/h4><ul><li>Log in as the e2e user<\/li><li>Pick the Excel org<\/li><\/ul>/, p);
    assert.match(h, /<li><span class="do">Open the Working Tab<\/span><span class="see">You should see: The grid loads with &lt;months&gt;<\/span><\/li><li><span class="do">Switch to dark mode<\/span><\/li>/, p);
  }
  assert.match(page(dir, 'manual'), /<h4>Expected result<\/h4><p>All numbers readable<\/p>/);
});

test('step text renders backticked values as code', () => {
  const dir = fixtureRun('run-full');
  const cases = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'));
  cases[2].steps = [{ action: 'Type `Marketing`', expected: 'The box shows `Marketing`' }];
  writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases));
  writeReport(dir);
  assert.match(page(dir, 'manual'), /<span class="do">Type <code>Marketing<\/code><\/span><span class="see">You should see: The box shows <code>Marketing<\/code><\/span>/);
});

test('an endpoint no request reached shows as not reached, not fail', () => {
  const dir = fixtureRun('run-full');
  const f = join(dir, 'load.json');
  const l = JSON.parse(readFileSync(f, 'utf8'));
  l.endpoints.push({ method: 'GET', path: '/slow-tail', p50: null, p95: null, p99: null, errRate: null, rps: null, requests: 0 });
  writeFileSync(f, JSON.stringify(l));
  writeReport(dir);
  assert.match(page(dir, 'performance'), /\/slow-tail<\/code><\/td>(?:(?!<\/tr>)[\s\S])*st-not-reached">not reached/);
});

test('a manual case shows its walkthrough video, and where a partial one stopped', () => {
  const dir = fixtureRun('run-full');
  const id = JSON.parse(readFileSync(join(dir, 'cases.json'), 'utf8'))[2].id;
  mkdirSync(join(dir, 'videos'), { recursive: true });
  writeFileSync(join(dir, 'videos', 'index.json'), JSON.stringify({ width: 1280, height: 720, items: [
    { id, status: 'partial', stoppedAt: 3, note: 'The <Done> button was missing.', files: [{ href: 'videos/a.mp4', width: 1280, height: 720, duration: 41 }] }] }));
  writeReport(dir);
  for (const p of ['manual', 'cases']) {
    const h = page(dir, p);
    assert.match(h, /<video controls preload="metadata" src="videos\/a.mp4"><\/video>/, p);
    assert.match(h, /Stopped at step 3: The &lt;Done&gt; button was missing\. The video/, p);
  }
});

test('a manual case without a video shows no video block', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  assert.doesNotMatch(page(dir, 'manual'), /Walkthrough video/);
});

test('the council tab lists reviewers, verified findings, disagreements and dismissed claims', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'council.json'), JSON.stringify({
    scope: 'feature:heading',
    reviewers: [{ name: 'codex', model: 'gpt-6-astra high', status: 'ok' }, { name: 'gemini', model: 'Gemini 3.8 Flash (High)', status: 'failed', note: 'quota <b>' }],
    findings: [{ severity: 'P1', sources: ['codex', 'sec'], title: 'Save skips the org check', file: 'billing/rules.py', line: 42, why: 'Any user can save `x`.', fix: 'Check membership.' },
      { severity: 'P3', sources: ['rob'], title: 'Name not trimmed', file: 'a.ts', line: 1, why: 'w', fix: 'f' }],
    disagreements: ['Codex thought the cache was fine; perf did not.'],
    dismissed: [{ sources: ['gemini'], title: 'Missing null check', file: 'b.ts', line: 3, reason: 'Typed non-null.' }],
  }));
  writeReport(dir);
  const c = page(dir, 'council');
  assert.match(c, /href="council\.html" aria-current="page">Council review</);
  assert.match(c, /gpt-6-astra high/);
  assert.match(c, /quota &lt;b&gt;/);
  assert.match(c, /<span class="sev sev-high">P1<\/span>/);
  assert.match(c, /<span class="sev sev-low">P3<\/span>/);
  assert.match(c, /codex, sec/);
  assert.match(c, /<code>billing\/rules\.py:42<\/code>/);
  assert.match(c, /save <code>x<\/code>/);
  assert.ok(c.indexOf('Save skips') < c.indexOf('Name not trimmed'));
  assert.match(c, /Codex thought the cache was fine/);
  assert.match(c, /Missing null check[\s\S]*Typed non-null/);
});

test('the council tab says when no council review ran', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  assert.match(page(dir, 'council'), /Not run/);
});

test('attachmentHref handles Windows drive-letter casing inside runDir', () => {
  assert.equal(
    attachmentHref('C:\\Users\\Me\\run\\pw\\v.webm', 'c:\\Users\\Me\\run', 'win32'),
    './pw/v.webm',
  );
  assert.equal(
    attachmentHref('D:\\Other\\v.webm', 'c:\\Users\\Me\\run', 'win32'),
    'file:///D:/Other/v.webm',
  );
});

test('missing video tools in preflight show a notice on summary', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'preflight.json'), JSON.stringify({
    backend: { up: true }, frontend: { up: true }, envE2e: 'present', graph: {}, startCommands: [],
    tools: { agentBrowser: false, ffmpeg: false, ffprobe: false },
  }));
  writeReport(dir);
  const idx = page(dir, 'index');
  assert.match(idx, /class="notice"[\s\S]*agent-browser[\s\S]*ffmpeg[\s\S]*ffprobe/);
  assert.match(idx, /setup-prereqs\.mjs --install/);
});

test('tests page shows a notice when Playwright ran without any video attachments', () => {
  const dir = fixtureRun('run-full');
  writeReport(dir);
  const t = page(dir, 'tests');
  assert.match(t, /<p class="notice">No Playwright videos were attached[\s\S]*pw\.mjs/);
});

test('manual page shows notices when manual recordings or ffprobe/ffmpeg are missing without matching Walkthrough video', () => {
  const dir = fixtureRun('run-full');
  writeFileSync(join(dir, 'preflight.json'), JSON.stringify({
    backend: { up: true }, frontend: { up: true }, envE2e: 'present', graph: {}, startCommands: [],
    tools: { agentBrowser: false, ffmpeg: false, ffprobe: false },
  }));
  mkdirSync(join(dir, 'videos'), { recursive: true });
  writeFileSync(join(dir, 'videos', 'index.json'), JSON.stringify({
    width: 1280, height: 720, warning: 'ffprobe/ffmpeg not installed — videos attached without probing or scaling', items: [],
  }));
  writeReport(dir);
  const m = page(dir, 'manual');
  assert.match(m, /ffprobe\/ffmpeg not installed/);
  assert.match(m, /<p class="notice">[\s\S]*agent-browser/);
  assert.doesNotMatch(m, /Walkthrough video/);
});

test('unset sides are reported as not configured, never as not reachable', () => {
  const noBe = fixtureRun('run-full');
  const pf = JSON.parse(readFileSync(join(noBe, 'preflight.json'), 'utf8'));
  writeFileSync(join(noBe, 'preflight.json'), JSON.stringify({ ...pf, backend: null }));
  rmSync(join(noBe, 'load.json'), { force: true });
  writeReport(noBe);
  assert.match(page(noBe, 'performance'), /no backend configured/);
  assert.doesNotMatch(page(noBe, 'performance'), /backend not reachable/);

  const noFe = fixtureRun('run-full');
  writeFileSync(join(noFe, 'preflight.json'), JSON.stringify({ ...pf, frontend: null }));
  rmSync(join(noFe, 'pw'), { recursive: true, force: true });
  writeReport(noFe);
  assert.match(page(noFe, 'tests'), /no frontend configured/);
});

test('skipped checks and unreadable council results are not a pass', () => {
  assert.equal(verdict(base({ checks: { steps: [{ name: 'lint', status: 'skipped' }] } })), 'incomplete');
  for (const council of [null, [], { findings: 'none' }]) {
    assert.equal(verdict(base({ run: { flags: ['--council'] }, council })), 'incomplete', JSON.stringify(council));
  }
  assert.equal(verdict(base({ run: { flags: ['--council'] }, council: { findings: [] } })), 'pass');
});

test('council and review severities are read the same way', () => {
  for (const s of ['P0', 'p1 ', 'P1 - blocker', 'P0/P1', 'High', 'Critical']) {
    assert.equal(verdict(base({ council: { findings: [{ severity: s }] } })), 'fail', s);
  }
  for (const s of ['P2', 'P3', 'minor', 'Moderate', ' Low ']) {
    assert.equal(verdict(base({ council: { findings: [{ severity: s }] } })), 'pass', s);
  }
});
