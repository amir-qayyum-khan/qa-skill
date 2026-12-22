// Step 3: run the project's configured tools (lint, security, unit tests) on the feature's files.
// Usage: node checks.mjs <runDir>   reads map.json, writes checks.json and tools/<name>.out
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, runCmd, readJson, writeJson, isMain, QA_ROOT, stripRepoPrefix } from '../lib/util.mjs';

const RANK = { error: 0, warning: 1, info: 2 };
const TOP_N = 20;
// Ruff has no severity; these are flake8's "will crash or is surely wrong" groups.
const RUFF_ERRORS = /^(E9|F63|F7|F82)/;

/**
 * Turn a list of findings into the common result shape.
 * @param {{file,line,rule,message,severity}[]} items
 * @returns {{status:"pass"|"fail", counts:{error,warning,info}, top:object[]}} fail when any error
 */
function summarise(items) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const i of items) counts[i.severity]++;
  const top = [...items].sort((a, b) => RANK[a.severity] - RANK[b.severity] || String(a.file).localeCompare(String(b.file))).slice(0, TOP_N);
  return { status: counts.error ? 'fail' : 'pass', counts, top };
}

/** Decode the five XML entities. @param {string} s @returns {string} */
const unxml = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e]));

/**
 * Tool output parsers. Each takes (stdout, exitCode) and returns {status, counts, top}.
 * They throw when the output is not what the tool should print, so a crashed tool is never a pass.
 */
export const parsers = {
  eslint: (out) => summarise(JSON.parse(out).flatMap((f) => f.messages.map((m) => ({
    file: f.filePath, line: m.line ?? 0, rule: m.ruleId ?? 'parse', message: m.message, severity: m.severity === 2 ? 'error' : 'warning',
  })))),
  ruff: (out) => summarise(JSON.parse(out).map((v) => ({
    file: v.filename, line: v.location?.row ?? 0, rule: v.code ?? 'syntax', message: v.message, severity: RUFF_ERRORS.test(v.code ?? 'E9') ? 'error' : 'warning',
  }))),
  bandit: (out) => summarise(JSON.parse(out).results.map((r) => ({
    file: r.filename, line: r.line_number, rule: r.test_id, message: r.issue_text, severity: { HIGH: 'error', MEDIUM: 'warning' }[r.issue_severity] ?? 'info',
  }))),
  semgrep: (out) => summarise(JSON.parse(out).results.map((r) => ({
    file: r.path, line: r.start.line, rule: r.check_id, message: r.extra.message, severity: { ERROR: 'error', WARNING: 'warning' }[r.extra.severity] ?? 'info',
  }))),
  junit: (out) => {
    if (!/<testsuite/.test(out)) throw new Error('no <testsuite> in junit output');
    // A run that collected nothing proves nothing; never show it as a pass.
    if (!/<testcase\b/.test(out)) throw new Error('no tests collected');
    const items = [];
    // Each failing <testcase> holds a <failure> or <error> child with a message attribute.
    for (const m of out.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const bad = m[2]?.match(/<(failure|error)\b[^>]*?message="([^"]*)"/);
      if (!bad) continue;
      const attr = (k) => m[1].match(new RegExp(`\\b${k}="([^"]*)"`))?.[1] ?? '';
      items.push({ file: attr('file') || attr('classname'), line: Number(attr('line')) || 0, rule: unxml(attr('name')), message: unxml(bad[2]), severity: 'error' });
    }
    return summarise(items);
  },
  exit: (out, code) => code === 0
    ? summarise([])
    : summarise([{ file: '', line: 0, rule: 'exit', message: out.trim().split('\n').at(-1) || `exit code ${code}`, severity: 'error' }]),
};

/**
 * How many tests a Karma or Django run executed.
 * @param {string} text the run's stdout + stderr
 * @returns {{total:number, failed:number}|null} null when the output has no total (e.g. a compile error)
 */
export function countTests(text) {
  const k = text.match(/TOTAL: (?:(\d+) FAILED, )?(\d+) SUCCESS/);
  if (k) return { total: Number(k[1] ?? 0) + Number(k[2]), failed: Number(k[1] ?? 0) };
  const d = text.match(/Ran (\d+) tests?/);
  if (!d) return null;
  // Django: "FAILED (failures=2, errors=1)"; both count as failed tests.
  const f = text.match(/FAILED \(([^)]*)\)/)?.[1] ?? '';
  const failed = [...f.matchAll(/(?:failures|errors)=(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  return { total: Number(d[1]), failed };
}

/**
 * Replace {runDir}/{repoPath} inside args and spread {files}/{tests}/{testModules} into separate args.
 * @param {string[]} cmd
 * @param {{runDir:string, repoPath:string, files:string[], tests:string[], test?:string}} v
 * @returns {string[]}
 */
function expand(cmd, v) {
  return cmd.flatMap((a) => {
    if (a === '{files}') return v.files;
    if (a === '{tests}') return v.tests;
    // Django's runner only takes dotted modules: organisation/tests/test_x.py → organisation.tests.test_x
    if (a === '{testModules}') return v.tests.map((t) => t.replace(/\.py$/, '').replaceAll('/', '.'));
    return [a.replaceAll('{test}', v.test ?? '').replaceAll('{runDir}', v.runDir).replaceAll('{repoPath}', v.repoPath).replaceAll('{qaDir}', QA_ROOT)];
  });
}

/**
 * Run one command and parse it. Never throws.
 * @returns {Promise<{status, reason?, counts, top, raw?}>}
 */
async function runOne(check, args, ctx, label) {
  const empty = { counts: { error: 0, warning: 0, info: 0 }, top: [] };
  const env = check.env && Object.fromEntries(Object.entries(check.env).map(([k, v]) => [k, expand([v], ctx)[0]]));
  const r = await runCmd(args, { cwd: ctx.repoPath, timeoutMs: check.timeoutMs ?? 600000, env });
  if (r.spawnError) return { status: 'error', reason: `${args[0]}: ${r.spawnError}`, ...empty };
  if (r.timedOut) return { status: 'error', reason: `timed out after ${check.timeoutMs ?? 600000} ms`, ...empty };
  const raw = join(ctx.runDir, 'tools', `${label}.out`);
  mkdirSync(join(ctx.runDir, 'tools'), { recursive: true });
  writeFileSync(raw, r.stdout + (r.stderr ? `\n--- stderr ---\n${r.stderr}` : ''));
  let text = r.stdout;
  if (check.outputFile) {
    try { text = readFileSync(expand([check.outputFile], ctx)[0], 'utf8'); } catch { text = ''; }
  }
  try {
    const res = parsers[check.parser](text, r.code);
    // Report paths relative to the repo so the report and the reviewer agree on file names.
    for (const t of res.top) t.file = stripRepoPrefix(String(t.file), ctx.repoPath);
    return { ...res, raw, ran: countTests(`${r.stdout}\n${r.stderr}`) };
  } catch (e) {
    // Prefer the tool's own "Error:" line over banners like "Oops! Something went wrong!".
    const lines = `${r.stderr}\n${r.stdout}`.split('\n').map((l) => l.trim()).filter(Boolean);
    // Next best: a failing tool's last stderr line (e.g. "docker: Cannot connect…"), with its exit code.
    const lastErr = r.code ? r.stderr.trim().split('\n').at(-1) : '';
    const why = (lines.find((l) => /^\w*Error\b/.test(l)) ?? (lastErr ? `${lastErr} (exit ${r.code})` : e.message)).slice(0, 200);
    return { status: 'error', reason: `unreadable ${check.parser} output: ${why}`, ...empty, raw };
  }
}

/**
 * Run every configured check in parallel against the feature map.
 * @param {object[]} checks config.checks entries
 * @param {{files:{repo,path,lang}[], unitTests?:{frontend?:string[],backend?:string[]}}} map
 * @param {{runDir:string, repos:Record<string,{path:string}>}} opts
 * @returns {Promise<object[]>} one step per check, in config order
 */
export async function runChecks(checks, map, { runDir, repos }) {
  const steps = await Promise.all(checks.map(async (check) => {
    const base = { name: check.name, counts: { error: 0, warning: 0, info: 0 }, top: [] };
    const repoPath = repos[check.repo]?.path;
    if (!repoPath) return { ...base, status: 'error', reason: `unknown repo ${check.repo}` };
    const files = map.files.filter((f) => f.repo === check.repo && check.langs.includes(f.lang)).map((f) => f.path);
    const tests = check.tests ? map.unitTests?.[check.tests] ?? [] : [];
    if (check.needsFiles && !files.length) return { ...base, status: 'skipped', reason: `no ${check.langs.join('/')} files in feature` };
    if (check.tests && !tests.length) return { ...base, status: 'skipped', reason: `no ${check.tests} unit tests mapped` };
    const ctx = { runDir, repoPath, files, tests };
    // Coverage tools write here; coverage.mjs reads it after the checks.
    mkdirSync(join(runDir, 'coverage', check.repo), { recursive: true });
    if (!check.perTest) return { name: check.name, ...(await runOne(check, expand(check.cmd, ctx), ctx, check.name)) };

    // perTest: one run per mapped test; the worst status wins and findings are pooled.
    // One after another: each Karma run is its own build and browser.
    const runs = [];
    for (const [i, t] of tests.entries()) {
      const r = await runOne(check, expand(check.cmd, { ...ctx, test: t }), { ...ctx, test: t }, `${check.name}-${i + 1}`);
      runs.push({ ...r, top: r.top.map((x) => ({ ...x, rule: x.rule === 'exit' ? t : x.rule })) });
    }
    const worst = ['error', 'fail', 'pass'].find((s) => runs.some((r) => r.status === s));
    const merged = summarise(runs.flatMap((r) => r.top));
    for (const k of Object.keys(merged.counts)) merged.counts[k] = runs.reduce((n, r) => n + r.counts[k], 0);
    const reason = runs.filter((r) => r.reason).map((r) => r.reason).join('; ') || undefined;
    const counted = runs.map((r) => r.ran).filter(Boolean);
    const ran = counted.length ? counted.reduce((a, b) => ({ total: a.total + b.total, failed: a.failed + b.failed })) : null;
    return { name: check.name, status: worst, reason, counts: merged.counts, top: merged.top, ran };
  }));
  // Unit-test checks go on the report's tests page; the rest on the quality page.
  return steps.map((s, i) => ({ ...s, unit: Boolean(checks[i].tests) }));
}

if (isMain(import.meta.url)) {
  try {
    const runDir = process.argv[2];
    const cfg = loadConfig(readJson(join(runDir, 'run.json')).project);
    const steps = await runChecks(cfg.checks, readJson(join(runDir, 'map.json')), { runDir, repos: cfg.repos });
    writeJson(join(runDir, 'checks.json'), { steps });
    console.log(steps.map((s) => `${s.name}:${s.status}${s.counts.error ? `(${s.counts.error}E)` : ''}`).join(' '));
  } catch (e) {
    console.log(`checks error: ${e.message}`);
    process.exitCode = 1;
  }
}
