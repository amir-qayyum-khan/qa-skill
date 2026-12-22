// Step 7b: turn the run folder's JSON files into a static, multi-page HTML report.
// Usage: node report.mjs <runDir>   writes index.html … manual.html and style.css into runDir
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJson, esc, isMain, QA_ROOT, toPosix } from '../lib/util.mjs';

const PAGES = [
  ['index', 'Summary'], ['cases', 'Cases'], ['tests', 'Tests'], ['quality', 'Quality'],
  ['performance', 'Performance'], ['issues', 'Issues'], ['council', 'Council review'], ['manual', 'Manually tested'],
];
const SEV_RANK = { high: 0, medium: 1, low: 2 };
// Agents write severities ("High", "P1 ", "critical"), so match the leading word; unknown words count as high.
const severity = (s) => {
  const v = String(s ?? '').trim().toLowerCase();
  if (/^(medium|moderate|p2)\b/.test(v)) return 'medium';
  return /^(low|minor|trivial|info|informational|nit|p3)\b/.test(v) ? 'low' : 'high';
};
// Simple pass/fail lines for the load table; the config has no per-endpoint targets yet.
const P95_LIMIT_MS = 1000;
const ERR_LIMIT = 0.01;

/**
 * Wrap a page body in the shared layout.
 * @param {string} title page heading (plain text, escaped here)
 * @param {string} active page key, e.g. "issues"
 * @param {string} body HTML already escaped by the caller
 * @returns {string} full HTML document
 */
export function renderPage(title, active, body) {
  const nav = PAGES.map(([k, label]) => `<a href="${k}.html"${k === active ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="style.css"></head>
<body><header><h1>${esc(title)}</h1><nav>${nav}</nav></header>
<main>${body}</main></body></html>
`;
}

/**
 * Read every run file. Each one is optional; a missing file means that step did not run.
 * @param {string} runDir
 * @returns {object} data used by every page
 */
export function loadRun(runDir) {
  const r = (f, fb = null) => readJson(join(runDir, f), fb);
  const findingsDir = join(runDir, 'findings');
  // Agents write these files, so anything that is not the expected shape is dropped instead of crashing the report.
  const objs = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const findingFiles = existsSync(findingsDir) ? readdirSync(findingsDir).filter((f) => f.endsWith('.json')) : [];
  // A file that does not parse to a list was not reviewed, not "reviewed with no findings".
  const lists = findingFiles.map((f) => readJson(join(findingsDir, f), null)).filter(Array.isArray);
  const findings = lists.flatMap(objs).map((f) => ({ ...f, severity: severity(f.severity) }));
  const prove = r('unit/prove.json');
  // Tag each finding with its unit-test proof; file + line + title identify a finding.
  const proofs = new Map(objs(prove?.items).map((p) => [`${p.file}:${p.line}:${p.title}`, p]));
  for (const f of findings) f.proof = proofs.get(`${f.file}:${f.line}:${f.title}`);
  return {
    runDir, run: r('run.json', {}), preflight: r('preflight.json'), map: r('map.json', {}), checks: r('checks.json'),
    cases: objs(r('cases.json', [])), pw: r('pw/results.json'), heal: objs(r('heal.json', [])), load: r('load.json'), findingsFiles: lists.length,
    chunks: r('chunks/index.json'), findings, cost: r('cost.json'), coverage: r('coverage.json'), prove, fill: r('unit/fill.json'), mutation: r('mutation.json'), trend: r('trend.json'),
    council: r('council.json'),
    filmMeta: r('videos/index.json'),
    film: new Map(objs(r('videos/index.json')?.items).map((v) => [v.id, v])),
  };
}

/**
 * Flatten Playwright's nested suites into one list of tests.
 * @param {object|null} pw Playwright JSON report
 * @returns {{title,file,line,status,duration,error,attachments}[]}
 */
export function pwTests(pw) {
  const out = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const last = t.results?.at(-1) ?? {};
        const status = { expected: 'pass', unexpected: 'fail', flaky: 'flaky', skipped: 'skipped' }[t.status] ?? t.status;
        out.push({ title: spec.title, file: spec.file, line: spec.line, status, duration: last.duration ?? 0,
          error: (last.error?.message ?? '').replace(/\u001b\[[0-9;]*m/g, ''), attachments: last.attachments ?? [] });
      }
    }
    (suite.suites ?? []).forEach(walk);
  };
  (pw?.suites ?? []).forEach(walk);
  return out;
}

/**
 * Why an area has no results. Backend/frontend down wins over --only because it is the actionable cause.
 * @param {object} d run data
 * @param {"e2e"|"load"} area
 * @returns {string}
 */
function notRunReason(d, area) {
  if (area === 'load' && d.preflight?.backend === null) return 'no backend configured';
  if (area === 'e2e' && d.preflight?.frontend === null) return 'no frontend configured';
  if (d.preflight?.backend?.up === false) return 'backend not reachable';
  if (area === 'e2e' && d.preflight?.frontend?.up === false) return 'frontend not reachable';
  if (area === 'e2e' && d.preflight?.envE2e === 'missing-example') return 'e2e/.env.e2e missing';
  if (!selected(d, area === 'e2e' ? 'tests' : 'load')) return 'not selected (--only)';
  if (area === 'load' && d.load?.reason) return d.load.reason;
  return 'no results';
}

/** Steps from checks.json, or [] when checks never ran. */
const stepsOf = (d) => (Array.isArray(d.checks?.steps) ? d.checks.steps : []);

/**
 * Was an area part of this run? Everything is, unless --only lists other areas.
 * @param {object} d run data
 * @param {string} area quality | tests | load | manual | review
 * @returns {boolean}
 */
function selected(d, area) {
  const flags = d.run?.flags ?? [];
  return !flags.includes('--only') || (flags[flags.indexOf('--only') + 1] ?? '').split(',').includes(area);
}

/** Mapped source files the review cannot read (see LANGS in map.mjs). */
const unreviewed = (d) => (d.map?.files ?? []).filter((f) => f.lang === 'unsupported');

/**
 * Why this run cannot be called a pass even when nothing failed: a step that never ran must not read as a pass.
 * @param {object} d data from loadRun
 * @returns {string[]} plain reasons, [] when everything selected really ran
 */
export function gaps(d) {
  const out = [];
  const steps = stepsOf(d);
  if (!d.pw) out.push('end-to-end tests did not run');
  else {
    if (d.pw.errors?.length) out.push(`Playwright reported an error: ${String(d.pw.errors[0]?.message ?? '').replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0]}`);
    if (!pwTests(d.pw).some((t) => t.status !== 'skipped')) out.push('no end-to-end test ran');
  }
  if (steps.some((s) => s.status === 'error')) out.push('a check tool failed to run');
  if (selected(d, 'quality') && !d.checks) out.push('checks did not run');
  else if (selected(d, 'quality') && !steps.length) out.push('no checks are configured (add them to "checks" in qa.config.json)');
  else if (selected(d, 'quality') && steps.every((s) => s.status === 'skipped')) out.push('every check was skipped');
  if ((d.run?.flags ?? []).includes('--council') && !Array.isArray(d.council?.findings)) out.push('the council review has no readable results');
  if (selected(d, 'review')) {
    const chunks = d.chunks?.chunks;
    if (!Array.isArray(chunks)) out.push('the code review did not run');
    else if (!chunks.length) out.push('there was no source code to review');
    else if ((d.findingsFiles ?? 0) < chunks.length) out.push('some parts of the code were not reviewed');
    if (unreviewed(d).length) out.push(`${unreviewed(d).length} source file(s) are in a language the review does not support`);
  }
  return out;
}

/**
 * Overall result.
 * @param {object} d data from loadRun
 * @returns {"pass"|"fail"|"incomplete"} fail beats incomplete; incomplete when gaps() finds anything
 */
export function verdict(d) {
  const failed = pwTests(d.pw).some((t) => t.status === 'fail') || stepsOf(d).some((s) => s.status === 'fail')
    || d.findings.some((f) => f.severity === 'high') || (Array.isArray(d.council?.findings) ? d.council.findings : []).some((f) => severity(f?.severity) === 'high');
  if (failed) return 'fail';
  return gaps(d).length ? 'incomplete' : 'pass';
}

/** All issues, ranked: review findings plus tool errors. */
function issues(d) {
  const fromTools = stepsOf(d).filter((s) => !s.unit).flatMap((s) => s.top.filter((t) => t.severity === 'error').map((t) => ({
    severity: 'medium', category: /semgrep|bandit/.test(s.name) ? 'security' : 'quality', file: t.file, line: t.line,
    title: `${t.rule}: ${t.message}`, why: `Reported by ${s.name}`, fix: '',
  })));
  return [...d.findings, ...fromTools].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity]);
}

const sev = (s) => `<span class="sev sev-${esc(s)}">${esc(String(s).toUpperCase())}</span>`;
const status = (v) => { const s = String(v ?? 'unknown'); return `<span class="st st-${esc(s.replace(/\s+/g, '-'))}">${esc(s)}</span>`; };
const notRun = (why) => `<p class="notrun"><strong>Not run</strong> — ${esc(why)}</p>`;
const table = (head, rows, cls = '') => rows.length
  ? `<div class="scroll"><table${cls ? ` class="${cls}"` : ''}><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr${r.sev ? ` data-sev="${esc(r.sev)}"` : ''}>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  : '<p class="muted">None.</p>';
const loc = (f, l) => `<code>${esc(f)}${l ? `:${esc(l)}` : ''}</code>`;
const ISSUE_HEAD = ['Severity', 'Category', 'Issue', 'Where', 'Why', 'Fix'];
const PROOF_LABEL = { confirmed: 'confirmed by test', 'not-reproduced': 'not reproduced', inconclusive: 'test inconclusive', 'not-written': 'no test written' };
const proofBadge = (p) => (PROOF_LABEL[p?.result] && p.result !== 'not-written' ? ` <span class="st st-${esc(p.result)}">${PROOF_LABEL[p.result]}</span>` : '');
/** Escape agent text, then turn `code` into <code>. Backticks survive esc(), so this cannot inject markup. */
const inline = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>');
/** Agent text as a lead paragraph plus a bullet list for lines starting with "- ". */
const prose = (t) => {
  const lines = String(t ?? '').split('\n');
  const items = lines.filter((l) => /^\s*- /.test(l)).map((l) => `<li>${inline(l.replace(/^\s*- /, ''))}</li>`).join('');
  const lead = lines.filter((l) => !/^\s*- /.test(l)).join(' ').trim();
  return (lead ? `<p>${inline(lead)}</p>` : '') + (items ? `<ul>${items}</ul>` : '');
};
const pSev = (p) => `<span class="sev sev-${severity(p)}">${esc(p)}</span>`;

/**
 * The Council review page: the /review-council synthesis saved as council.json.
 * @param {object|null} c {scope, reviewers[{name,model,status,note}], findings[{severity P0-P3,sources[],title,file,line,why,fix}], disagreements[], dismissed[{sources[],title,file,line,reason}]}
 * @returns {string} HTML
 */
function councilPage(c) {
  if (!c) return notRun('the council review did not run. Run /qa with --council to add it.');
  const findings = (Array.isArray(c.findings) ? c.findings.filter(Boolean) : []).sort((a, b) => String(a.severity).localeCompare(String(b.severity)));
  const by = (x) => esc([].concat(x.sources ?? []).join(', '));
  return `<p class="lead">${findings.length} findings from ${(c.reviewers ?? []).length} reviewers, each checked against the code${c.scope ? ` (${esc(c.scope)})` : ''}. Found by: sec = security, perf = performance, logic, reg = regression, rob = robustness.</p>
<h2>Findings</h2>${table(['Severity', 'Found by', 'Issue', 'Where', 'Why', 'Fix'], findings.map((f) => Object.assign([pSev(f.severity), by(f), esc(f.title), loc(f.file, f.line), prose(f.why), prose(f.fix)], { sev: severity(f.severity) })), 'issues')}
${(c.disagreements ?? []).length ? `<h2>Where reviewers disagreed</h2><ul>${c.disagreements.map((t) => `<li>${inline(t)}</li>`).join('')}</ul>` : ''}
<h2>Dismissed after checking the code</h2>${table(['Found by', 'Claim', 'Where', 'Why dismissed'], (c.dismissed ?? []).map((x) => [by(x), esc(x.title), loc(x.file, x.line), prose(x.reason)]))}
<h2>Reviewers</h2>${table(['Reviewer', 'Model', 'Status', 'Note'], (c.reviewers ?? []).map((r) => [esc(r.name), esc(r.model ?? ''), status(r.status), esc(r.note ?? '')]))}`;
}

const issueRow = (i) => Object.assign([sev(i.severity), esc(i.category), esc(i.title) + proofBadge(i.proof), loc(i.file, i.line), prose(i.why), prose(i.fix)], { sev: String(i.severity) });

// Trend rows: label, how to read the number, and whether a higher value is better.
const TREND = [
  ['Unit tests passed', (e) => (e.unit ? e.unit.total - e.unit.failed : null), true],
  ['Unit test failures', (e) => e.unit?.failed ?? null, false],
  ['Line coverage', (e) => e.coveragePct ?? null, true, '%'],
  ['Review findings', (e) => e.findings ?? null, false],
  ['High findings', (e) => e.high ?? null, false],
  ['Confirmed by test', (e) => e.confirmed ?? null, false],
  ['e2e pass', (e) => e.e2ePass ?? null, true],
  ['e2e fail', (e) => e.e2eFail ?? null, false],
  ['Mutation score', (e) => (e.mutationScore == null ? null : Math.round(e.mutationScore * 100)), true, '%'],
];

/**
 * "Since last run" table, or '' on a feature's first run.
 * @param {{prev:object|null, cur:object}|null} trend trend.json
 * @returns {string} HTML
 */
function trendTable(trend) {
  if (!trend?.prev || !trend.cur) return '';
  const rows = TREND.map(([label, get, higherBetter, unit = '']) => {
    const [a, b] = [get(trend.prev), get(trend.cur)];
    if (a === null && b === null) return null;
    const show = (v) => (v === null ? '—' : `${v}${unit}`);
    const diff = a !== null && b !== null ? b - a : null;
    const better = diff === null || diff === 0 ? null : (diff > 0) === higherBetter;
    const change = diff ? `<span class="st st-${better ? 'better' : 'worse'}">${diff > 0 ? '+' : '−'}${Math.abs(diff)}${unit}</span>` : '—';
    return [esc(label), show(a), show(b), change];
  }).filter(Boolean);
  return `<h2>Since last run (${esc(trend.prev.runId)})</h2>${table(['Metric', 'Last', 'Now', 'Change'], rows)}`;
}

/**
 * Build a safe href for an attachment path, keeping paths inside runDir relative and handling Windows casing.
 * @param {string} filePath
 * @param {string} runDir
 * @param {string} [platform]
 * @returns {string}
 */
export function attachmentHref(filePath, runDir, platform = process.platform) {
  const p = platform === 'win32' ? win32 : posix;
  const root = p.resolve(runDir);
  const abs = p.resolve(filePath);
  const inside = platform === 'win32'
    ? abs.toLowerCase().startsWith((root + p.sep).toLowerCase())
    : abs.startsWith(root + p.sep);
  if (inside) return `./${p.relative(root, abs).split(p.sep).join('/')}`;
  if (platform === 'win32') return `file:///${encodeURI(toPosix(abs).replace(/^\/+/, '')).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
  return pathToFileURL(abs).href;
}

/**
 * Give each image/trace attachment an href relative to the run folder; inline bodies are written to shots/.
 * @param {object[]} tests from pwTests
 * @param {string} runDir
 */
function linkAttachments(tests, runDir) {
  let n = 0;
  for (const t of tests) {
    for (const a of t.attachments) {
      if (a.path) {
        // "./" keeps a file named like "javascript:x" from turning into a URL scheme.
        a.href = attachmentHref(a.path, runDir);
      } else if (a.body && a.contentType?.startsWith('image/')) {
        mkdirSync(join(runDir, 'shots'), { recursive: true });
        a.href = `./shots/${++n}.png`;
        writeFileSync(join(runDir, a.href), Buffer.from(a.body, 'base64'));
      }
    }
  }
}

const figures = (atts) => atts.filter((a) => a.href && a.contentType?.startsWith('image/'))
  .map((a) => `<figure><a href="${esc(a.href)}"><img src="${esc(a.href)}" alt="${esc(a.name)}" loading="lazy"></a><figcaption>${esc(a.name)}</figcaption></figure>`).join('');

/** First line of a Playwright error, with the common timeout message said in plain words. */
function plainError(error) {
  const first = error.split('\n').find((l) => l.trim()) ?? '';
  const t = first.match(/Test timeout of (\d+)ms exceeded/);
  return t ? `The test ran out of time after ${Number(t[1]) / 1000} s: a step never finished. The screenshots and video show where it stopped.` : first;
}

const videos = (atts) => atts.filter((a) => a.href && a.contentType?.startsWith('video/'))
  .map((a) => `<video controls preload="metadata" src="${esc(a.href)}"></video>`).join('');

/**
 * The walkthrough video(s) qa-film recorded for a manual case (or, with videos off, one screenshot per step),
 * with a note when it stopped early.
 * @param {object|undefined} v entry from videos/index.json
 * @returns {string} HTML, or '' when there is nothing recorded
 */
const filmHtml = (v) => {
  const files = (v?.files ?? []).filter((f) => f?.href);
  const shots = (v?.images ?? []).filter((f) => f?.href);
  if (!files.length && !shots.length) return '';
  const stop = v.status === 'partial' || v.status === 'failed'
    ? `<p class="muted">Stopped at step ${esc(v.stoppedAt ?? '?')}${v.note ? `: ${esc(String(v.note).replace(/[.\s]+$/, ''))}` : ''}. The ${files.length ? 'video' : 'screenshots show'} ${files.length ? 'shows ' : ''}the steps up to there.</p>` : '';
  if (!files.length) {
    return `<h4>Screenshots</h4>${stop}<div class="shots">${shots.map((f) => `<figure><a href="${esc(f.href)}"><img src="${esc(f.href)}" alt="Step ${esc(f.step)}" loading="lazy"></a><figcaption>Step ${esc(f.step)}</figcaption></figure>`).join('')}</div>`;
  }
  const label = files.length > 1 ? (i) => `<p class="muted">Browser ${String.fromCharCode(65 + i)}</p>` : () => '';
  return `<h4>Walkthrough video</h4>${stop}${files.map((f, i) => `${label(i)}<video controls preload="metadata" src="${esc(f.href)}"></video>`).join('')}`;
};

/**
 * Numbered steps. A step is a string, or {action, expected} where expected is what the tester should see after it.
 * @param {(string|{action:string, expected?:string})[]} steps
 * @returns {string} HTML
 */
function stepList(steps) {
  const list = [].concat(steps ?? []).map((s) => (typeof s === 'string' ? { action: s } : s ?? {})).filter((s) => s.action);
  return `<ol class="steps">${list.map((s) => `<li><span class="do">${inline(s.action)}</span>${s.expected ? `<span class="see">You should see: ${inline(s.expected)}</span>` : ''}</li>`).join('')}</ol>`;
}

/** "Before you start" list from a case's setup (string or list), or ''. */
const setupHtml = (c) => {
  const items = [].concat(c.setup ?? []).filter(Boolean);
  return items.length ? `<h4>Before you start</h4><ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
};

/**
 * The Cases page: one card per case with its steps, the expected result and, for automated cases,
 * the screenshots and video its Playwright test recorded. Failing cases open by themselves.
 * @returns {string} HTML
 */
function caseCards(cases, testOf, heal, caseStatus, film = new Map()) {
  if (!cases.length) return '<p class="muted">No cases were written for this run.</p>';
  const auto = cases.filter((c) => c.type !== 'manual').length;
  const failing = cases.filter((c) => caseStatus(c) === 'fail').length;
  const intro = `<p class="lead">${cases.length} cases: ${auto} run by Playwright, ${cases.length - auto} to check by hand.${failing ? ` ${failing} failed and ${failing === 1 ? 'is' : 'are'} open below.` : ''} Click a case to see how to reproduce it.</p>`;
  return intro + cases.map((c) => {
    const st = caseStatus(c);
    const t = testOf(c);
    const h = heal.get(c.testTitle);
    const steps = [].concat(c.steps ?? []);
    const stepsHtml = steps.length
      ? stepList(steps)
      : `<p class="muted">Steps were not written down for this case. See <code>${esc(c.spec ?? '')}</code>.</p>`;
    const err = t?.error ? `<h4>What went wrong</h4><p>${esc(plainError(t.error))}</p><details><summary>Full error</summary><pre>${esc(t.error)}</pre></details>` : '';
    // A test's video replaces its screenshots; screenshots show only when there is no video.
    const media = !t ? '' : videos(t.attachments) ? `<h4>Video</h4>${videos(t.attachments)}`
      : figures(t.attachments) ? `<h4>Screenshots</h4><div class="shots">${figures(t.attachments)}</div>` : '';
    return `<details class="case-card"${st === 'fail' ? ' open' : ''}><summary><span class="cid">${esc(c.id)}</span> <span class="ctitle">${esc(c.title)}</span> ${status(st)}${h ? ` ${status(h.outcome)}` : ''} <small class="muted">${esc(c.source)} · ${c.type === 'manual' ? 'by hand' : 'Playwright'}</small></summary>
<div class="case-body">${setupHtml(c)}<h4>Steps</h4>${stepsHtml}${c.expected ? `<h4>Expected</h4><p>${esc(c.expected)}</p>` : ''}${err}${h?.note ? `<p class="muted">Note from the spec fixer: ${esc(h.note)}</p>` : ''}${media}${filmHtml(film.get(c.id))}${c.spec ? `<p class="muted">Spec: <code>${esc(c.spec)}</code></p>` : ''}</div></details>`;
  }).join('');
}

const thumbs = (atts) => atts.filter((a) => a.href && a.contentType?.startsWith('image/'))
  .map((a) => `<a href="${esc(a.href)}"><img src="${esc(a.href)}" alt="${esc(a.name)}" loading="lazy"></a>`).join('');
const traces = (atts) => atts.filter((a) => a.href && a.name === 'trace').map((a) => `<a href="${esc(a.href)}">trace</a>`).join(' ');

const WORST = { fail: 3, flaky: 2, pass: 1, skipped: 0 };

/**
 * The test run behind a case: same title, narrowed to the case's spec file when it matches, worst status first
 * (one title can run in several browsers or files).
 */
function caseTest(c, tests) {
  const same = tests.filter((t) => t.title === c.testTitle);
  const spec = toPosix(c.spec ?? '');
  const inSpec = same.filter((t) => t.file && spec && `/${spec}`.endsWith(`/${toPosix(t.file)}`));
  return (inSpec.length ? inSpec : same).sort((a, b) => (WORST[b.status] ?? 4) - (WORST[a.status] ?? 4))[0];
}

/** Build every page's body. */
function pages(d) {
  const tests = pwTests(d.pw);
  const testOf = (c) => caseTest(c, tests);
  const heal = new Map(d.heal.map((h) => [h.testTitle, h]));
  const all = issues(d);
  const loadDone = d.load?.status === 'done';
  const p95 = loadDone ? Math.max(...d.load.endpoints.map((e) => e.p95 ?? 0)) : null;
  const pass = tests.filter((t) => t.status === 'pass').length;
  const fail = tests.filter((t) => t.status === 'fail').length;
  const v = verdict(d);
  const units = stepsOf(d).filter((s) => s.unit);
  const tools = stepsOf(d).filter((s) => !s.unit);
  const covPct = d.coverage?.status === 'done' ? d.coverage.total?.pct ?? null : null;

  const unloaded = (d.coverage?.files ?? []).filter((f) => f.loaded === false).length;
  const notices = [];
  if (v === 'incomplete') notices.push(`Incomplete because: ${esc(gaps(d).join('; '))}.`);
  if (d.preflight?.startCommands?.length) notices.push(`App not fully up. Start it with:<pre>${esc(d.preflight.startCommands.join('\n'))}</pre>`);
  if (d.preflight?.envE2e === 'missing-example') notices.push('<code>e2e/.env.e2e</code> is missing and there is no example to copy — e2e cannot log in.');
  if (d.preflight?.envE2e === 'created') notices.push('<code>e2e/.env.e2e</code> was created from the example — check its values.');
  if (d.map.rejected?.length) notices.push(`${d.map.rejected.length} mapped path(s) were rejected as invalid.`);
  const missingVideoTools = d.preflight?.tools
    ? [['agentBrowser', 'agent-browser'], ['ffmpeg', 'ffmpeg'], ['ffprobe', 'ffprobe']]
      .filter(([k]) => d.preflight.video !== false || k === 'agentBrowser')
      .filter(([k]) => d.preflight.tools[k] === false)
      .map(([, label]) => label)
    : [];
  if (missingVideoTools.length) {
    notices.push(`Missing video recording tools (${esc(missingVideoTools.join(', '))}). Install them with <code>node scripts/setup-prereqs.mjs --install</code>.`);
  }

  const index = `
<p class="verdict v-${v}">Verdict: <strong>${v.toUpperCase()}</strong></p>
<div class="tiles">
  <div class="tile ${pass ? 't-pass' : ''}"><b>${pass}</b><span>e2e pass</span></div>
  <div class="tile ${fail ? 't-fail' : 't-pass'}"><b>${fail}</b><span>e2e fail</span></div>
  <div class="tile ${all.some((i) => i.severity === 'high') ? 't-fail' : 't-pass'}"><b>${all.filter((i) => i.severity === 'high').length}</b><span>high issues</span></div>
  <div class="tile"><b>${all.length}</b><span>issues in total</span></div>
  <div class="tile ${covPct === null ? '' : covPct >= 60 && !unloaded ? 't-pass' : 't-warn'}"><b>${covPct === null ? '—' : `${covPct}%`}</b><span>line coverage${unloaded ? ` · ${unloaded} of ${d.coverage.files.length} files not loaded` : ''}</span></div>
  <div class="tile ${p95 === null ? '' : p95 <= P95_LIMIT_MS ? 't-pass' : 't-warn'}"><b>${p95 === null ? '—' : `${Math.round(p95)} ms`}</b><span>worst p95</span></div>
</div>
${notices.map((n) => `<p class="notice">${n}</p>`).join('')}
${trendTable(d.trend)}
<h2>Top issues</h2>${table(ISSUE_HEAD, all.slice(0, 5).map(issueRow), 'issues')}`;

  const caseStatus = (c) => {
    if (c.type === 'manual') return 'manual';
    const t = testOf(c);
    return t ? t.status : 'not run';
  };
  linkAttachments(tests, d.runDir);
  const cases = caseCards(d.cases, testOf, heal, caseStatus, d.film);
  const e2e = d.pw ? table(['Test', 'Where', 'Status', 'Time', 'Error', 'Video'], tests.map((t) => [
    esc(t.title), loc(t.file, t.line), status(t.status) + (heal.get(t.title) ? ` ${status(heal.get(t.title).outcome)} <small>${esc(heal.get(t.title).note)}</small>` : ''),
    `${(t.duration / 1000).toFixed(1)} s`, t.error ? `<details><summary>error</summary><pre>${esc(t.error)}</pre></details>` : '', `${videos(t.attachments) || `<div class="thumbs">${thumbs(t.attachments)}</div>`}${traces(t.attachments)}`,
  ])) : notRun(notRunReason(d, 'e2e'));
  const unitTable = table(['Suite', 'Status', 'Tests passed', 'Failures', 'Detail'], units.map((s) => [
    esc(s.name), status(s.status), s.ran ? `${s.ran.total - s.ran.failed} / ${s.ran.total}` : '—', String(s.counts.error), esc(s.reason ?? s.top.map((t) => `${t.rule}: ${t.message}`).join(' · ')),
  ]));
  // Lowest coverage first: those files need tests most.
  const covFiles = [...(d.coverage?.files ?? [])].sort((a, b) => a.pct - b.pct);
  const covTable = d.coverage?.status === 'done'
    ? `<p>${d.coverage.total.pct ?? '—'}% of ${d.coverage.total.lines} instrumented lines in this feature's files are run by its unit tests.${d.coverage.reason ? ` Note: ${esc(d.coverage.reason)}` : ''}</p>${table(['File', 'Lines', 'Covered', 'Coverage', 'Note'], covFiles.map((f) => [
      loc(f.path), String(f.lines), String(f.hit), `<span class="bar"><i style="width:${Number(f.pct) || 0}%"></i></span> ${f.pct}%`, f.loaded ? '' : 'no test loads it',
    ]))}`
    : notRun(d.coverage?.reason ?? 'coverage step did not run');
  const fillItems = Array.isArray(d.fill?.items) ? d.fill.items : [];
  const fillTable = fillItems.length ? `<h2>New unit tests (uncommitted)</h2><p>Written for the files with the lowest coverage. Review them, then commit the ones you want to keep. A failing new test may have found a bug.</p>${table(['File', 'Coverage before', 'Test file', 'Tests', 'Result'], fillItems.map((f) => [
    loc(f.file), `${f.pct}%`, f.spec ? loc(f.spec) : '—', f.ran ? `${f.ran.total - f.ran.failed} / ${f.ran.total}` : '—', status(f.result),
  ]))}` : '';
  const mu = d.mutation;
  const mutation = mu?.status === 'done'
    ? `<p>Score <strong>${mu.score === null ? '—' : `${Math.round(mu.score * 100)}%`}</strong>: ${mu.killed} of ${mu.killed + mu.survived.length} sampled mutants were caught by the unit tests${mu.invalid ? ` (${mu.invalid} did not compile and are not counted)` : ''}. Each row below is a one-operator change to a covered line that no test noticed: a gap in the assertions.${mu.reason ? ` Note: ${esc(mu.reason)}` : ''}</p>${table(['Where', 'Change', 'Original', 'Mutant'], mu.survived.map((s) => [
      loc(s.path, s.line), esc(s.op), `<code>${esc(s.original.trim())}</code>`, `<code>${esc(s.mutant.trim())}</code>`,
    ]))}`
    : notRun(mu?.reason ?? 'not selected (use --mutation)');
  const hasPwVideo = tests.some((t) => t.attachments.some((a) => a.href && a.contentType?.startsWith('video/')));
  const pwNotice = d.pw && tests.length && !hasPwVideo && d.preflight?.video !== false
    ? '<p class="notice">No Playwright videos were attached in this run. Run E2E tests via <code>pw.mjs</code> so every test records video.</p>'
    : '';
  const testsPage = `<h2>End-to-end (Playwright)</h2>${pwNotice}${e2e}<h2>Unit tests</h2>${unitTable}<h2>Coverage</h2>${covTable}${fillTable}<h2>Mutation (sampled)</h2>${mutation}`;

  const toolsNote = d.checks ? '' : notRun(selected(d, 'quality') ? 'checks did not run' : 'not selected (--only)');
  const quality = `<h2>Tools</h2>${toolsNote}${table(['Tool', 'Status', 'Errors', 'Warnings', 'Note'], tools.map((s) => [
    esc(s.name), status(s.status), String(s.counts.error), String(s.counts.warning), esc(s.reason ?? ''),
  ]))}
${tools.filter((s) => s.top.length).map((s) => `<h3>${esc(s.name)}</h3>${table(['Severity', 'Rule', 'Message', 'Where'], s.top.map((t) => [esc(t.severity), `<code>${esc(t.rule)}</code>`, esc(t.message), loc(t.file, t.line)]))}`).join('')}
<h2>Refactoring and quality (review)</h2>${table(ISSUE_HEAD, d.findings.filter((f) => ['refactor', 'quality', 'performance'].includes(f.category)).sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity]).map(issueRow), 'issues')}`;

  const perf = loadDone ? `<p>Target ${esc(d.load.target)} (${esc(d.load.baseUrl)}) · ${esc(d.load.vus)} VUs · ${esc(d.load.duration)} · limits: p95 ≤ ${P95_LIMIT_MS} ms, errors &lt; ${ERR_LIMIT * 100}%. Each virtual user calls the endpoints in order, so "not reached" means slower endpoints used up the whole run.</p>
${table(['Endpoint', 'p50', 'p95', 'p99', 'Errors', 'Req/s', 'Result'], d.load.endpoints.map((e) => {
    const ok = (e.p95 ?? Infinity) <= P95_LIMIT_MS && (e.errRate ?? 1) < ERR_LIMIT;
    return [`<code>${esc(e.method)} ${esc(e.path)}</code>`, ...[e.p50, e.p95, e.p99].map((x) => (x === null ? '—' : `${Math.round(x)} ms`)),
      e.errRate === null ? '—' : `${(e.errRate * 100).toFixed(1)}%`, e.rps === null ? '—' : e.rps.toFixed(1), status(e.requests === 0 ? 'not reached' : ok ? 'pass' : 'fail')];
  }))}` : notRun(notRunReason(d, 'load'));
  const skipped = d.load?.skipped?.length ? `<h2>Skipped endpoints</h2>${table(['Endpoint', 'Reason'], d.load.skipped.map((s) => [`<code>${esc(s.path)}</code>`, esc(s.reason)]))}` : '';

  const sevCount = (k) => all.filter((i) => i.severity === k).length;
  const filters = `<div class="filters" role="group" aria-label="Filter by severity"><button type="button" data-f="all" aria-pressed="true">All ${all.length}</button>${['high', 'medium', 'low'].map((k) => `<button type="button" data-f="${k}" aria-pressed="false">${k} ${sevCount(k)}</button>`).join('')}</div>
<script>document.querySelectorAll('.filters button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.filters button').forEach(x=>x.setAttribute('aria-pressed',x===b));document.querySelectorAll('table.issues tbody tr').forEach(r=>{r.hidden=b.dataset.f!=='all'&&r.dataset.sev!==b.dataset.f})})</script>`;
  const proofItems = Array.isArray(d.prove?.items) ? d.prove.items : [];
  const proof = proofItems.length ? `<h2>Proof by unit test</h2><p>A test that asserts the correct behaviour was written for each finding below. A failing test confirms the bug. The test files are new and uncommitted.</p>${table(['ID', 'Finding', 'Where', 'Test', 'Result'], proofItems.map((p) => [
    esc(p.id), esc(p.title), loc(p.file, p.line), p.spec ? loc(p.spec) : '—', status(PROOF_LABEL[p.result] ?? p.result),
  ]), 'proof')}` : '';
  const issuesPage = (all.length ? filters + table(ISSUE_HEAD, all.map(issueRow), 'issues') : '<p class="muted">None.</p>') + proof;

  const manualCases = d.cases.filter((c) => c.type === 'manual');
  const hasManualVideo = manualCases.some((c) => [...(d.film.get(c.id)?.files ?? []), ...(d.film.get(c.id)?.images ?? [])].some((f) => f?.href));
  const manualNotices = [
    d.filmMeta?.warning ? `<p class="notice">${esc(d.filmMeta.warning)}</p>` : '',
    manualCases.length && !hasManualVideo
      ? `<p class="notice">No manual case recordings were attached (${d.preflight?.tools?.agentBrowser === false ? '<code>agent-browser</code> is not installed on PATH; install it with <code>node scripts/setup-prereqs.mjs --install</code>' : `the filming step (<code>film.mjs</code> / <code>qa-film</code>) did not run or produced no ${d.preflight?.video === false ? 'screenshots' : '.mp4 files'}`}).</p>`
      : '',
  ].join('');
  const manual = `${manualNotices}${manualCases.length ? `<p class="lead">${manualCases.length} cases to check by hand. Follow the steps in order; after each one, compare the screen with "You should see". Tick a case when it behaves as expected.</p>` + manualCases.map((c) => `<section class="case"><label><input type="checkbox"> <strong>${esc(c.id)}</strong> ${esc(c.title)}</label>
${setupHtml(c)}<h4>Steps</h4>${stepList(c.steps)}${c.expected ? `<h4>Expected result</h4><p>${esc(c.expected)}</p>` : ''}${filmHtml(d.film.get(c.id))}</section>`).join('') : '<p class="muted">No manual cases.</p>'}
<h2>Screenshots from automated runs</h2><div class="thumbs">${tests.map((t) => thumbs(t.attachments)).join('') || '<p class="muted">None.</p>'}</div>`;

  return { index, cases, tests: testsPage, quality, performance: perf + skipped, issues: issuesPage, council: councilPage(d.council), manual };
}

/**
 * Write all report pages and the stylesheet into the run folder.
 * @param {string} runDir
 * @returns {{verdict:string, path:string}}
 */
export function writeReport(runDir) {
  const d = loadRun(runDir);
  const head = `QA · ${d.run.feature ?? d.map.feature ?? 'feature'} · ${(d.run.startedAt ?? '').slice(0, 10)}`;
  const bodies = pages(d);
  for (const [k] of PAGES) writeFileSync(join(runDir, `${k}.html`), renderPage(head, k, bodies[k]));
  copyFileSync(join(QA_ROOT, 'skill', 'template', 'style.css'), join(runDir, 'style.css'));
  return { verdict: verdict(d), path: join(runDir, 'index.html') };
}

if (isMain(import.meta.url)) {
  try {
    const r = writeReport(process.argv[2]);
    console.log(`report: ${r.verdict} · ${r.path}`);
  } catch (e) {
    console.log(`report error: ${e.message}`);
    process.exitCode = 1;
  }
}
