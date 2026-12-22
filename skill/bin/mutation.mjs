// Step 4d (only with --mutation): sampled mutation testing. Flip one operator on a covered line, rerun the
// feature's unit tests, and see whether they notice. Runs in a copy of each repo; the real repo is never touched.
// Usage: node mutation.mjs <runDir>   writes mutation.json
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig, runCmd, readJson, writeJson, isMain, TEST_FILE } from '../lib/util.mjs';
import { countTests } from './checks.mjs';
import { readLcov, fileHits } from './coverage.mjs';

// [pattern, replacement, label, languages]. Spaces around operators keep generics and arrows (Map<a, b>, =>) out.
const OPS = [
  [/ === /, ' !== ', '=== → !==', 'ts'], [/ !== /, ' === ', '!== → ===', 'ts'],
  [/ == /, ' != ', '== → !=', 'ts py'], [/ != /, ' == ', '!= → ==', 'ts py'],
  [/ && /, ' || ', '&& → ||', 'ts'], [/ \|\| /, ' && ', '|| → &&', 'ts'],
  [/ and /, ' or ', 'and → or', 'py'], [/ or /, ' and ', 'or → and', 'py'],
  [/\btrue\b/, 'false', 'true → false', 'ts'], [/\bfalse\b/, 'true', 'false → true', 'ts'],
  [/\bTrue\b/, 'False', 'True → False', 'py'], [/\bFalse\b/, 'True', 'False → True', 'py'],
  [/ >= /, ' > ', '>= → >', 'ts py'], [/ <= /, ' < ', '<= → <', 'ts py'],
  [/ > /, ' >= ', '> → >=', 'ts py'], [/ < /, ' <= ', '< → <=', 'ts py'],
  [/ \+ /, ' - ', '+ → -', 'ts py'],
];
const SKIP_LINE = /^\s*(\/\/|\/\*|\*|#|import\b|from\s+\S+\s+import\b|export\s.*\sfrom\s)/;

/**
 * One mutant of a source line: the first operator in OPS that the line has.
 * @param {string} text the line
 * @param {"ts"|"py"} lang
 * @returns {{mutant:string, op:string}|null} null for comments, imports and lines with nothing to flip
 */
export function mutateLine(text, lang) {
  if (SKIP_LINE.test(text)) return null;
  for (const [re, to, op, langs] of OPS) {
    if (langs.split(' ').includes(lang) && re.test(text)) return { mutant: text.replace(re, to), op };
  }
  return null;
}

/**
 * Choose up to `max` mutants, evenly spaced over all covered, mutable lines (same input → same picks).
 * @param {{repo,path,lang,text:string,covered:Set<number>}[]} files
 * @param {number} max
 * @returns {{repo,path,line,op,original,mutant}[]}
 */
export function pickMutants(files, max) {
  const all = [];
  for (const f of files) {
    const lines = f.text.split('\n');
    for (const n of [...f.covered].sort((a, b) => a - b)) {
      const m = lines[n - 1] === undefined ? null : mutateLine(lines[n - 1], f.lang);
      if (m) all.push({ repo: f.repo, path: f.path, line: n, op: m.op, original: lines[n - 1], mutant: m.mutant });
    }
  }
  if (all.length <= max) return all;
  return Array.from({ length: max }, (_, i) => all[Math.floor((i * all.length) / max)]);
}

/**
 * Copy a repo's tracked and non-ignored untracked files using git + Node (zero bash/tar).
 * Gitignored things the app needs (node_modules, .env) are linked from the config's `link` list.
 * @param {string} repoPath
 * @param {string} dest
 * @param {string[]} [links]
 * @param {{platform?:string}} [opts]
 * @returns {Promise<string|null>} error text, or null when the copy is ready
 */
export async function copyRepo(repoPath, dest, links = [], { platform = process.platform } = {}) {
  mkdirSync(dest, { recursive: true });
  const list = await runCmd(['git', '-C', repoPath, 'ls-files', '-c', '-o', '--exclude-standard', '-z'], { timeoutMs: 60000 });
  if (list.code !== 0) return `copy failed: ${(list.stderr || list.stdout).trim().split('\n')[0] || list.spawnError || 'git ls-files failed'}`;
  for (const f of list.stdout.split('\0').filter(Boolean)) {
    const src = join(repoPath, f);
    if (!existsSync(src)) continue;
    const dst = join(dest, f);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { verbatimSymlinks: true });
  }
  for (const l of links) {
    const src = join(repoPath, l);
    const dst = join(dest, l);
    if (!existsSync(src) || existsSync(dst)) continue;
    if (platform === 'win32') {
      const isDir = lstatSync(src).isDirectory();
      try {
        symlinkSync(src, dst, isDir ? 'junction' : 'file');
      } catch (err) {
        if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
        cpSync(src, dst, { recursive: isDir });
      }
    } else {
      symlinkSync(src, dst);
    }
  }
  return null;
}

/**
 * Run a repo's mapped unit tests in the copy, stopping at the first one that does not pass.
 * @returns {Promise<{outcome:"pass"|"fail"|"error", last:string}>} error = nothing ran (compile/import error)
 */
async function runTests(m, tests, cwd) {
  const groups = m.perTest ? tests.map((t) => [t]) : [tests];
  for (const g of groups) {
    const args = m.cmd.flatMap((a) => (a === '{testModules}' ? g.map((t) => t.replace(/\.py$/, '').replaceAll('/', '.')) : [a.replaceAll('{test}', g[0])]));
    const r = await runCmd(args, { cwd, timeoutMs: m.timeoutMs ?? 600000, env: m.env });
    const text = `${r.stdout}\n${r.stderr}`;
    // A mutant that hangs the tests is caught by them, the way Stryker counts timeouts.
    if (r.timedOut) return { outcome: 'fail', last: 'timed out' };
    const n = countTests(text);
    if (!n) return { outcome: 'error', last: text.trim().split('\n').at(-1) ?? '' };
    if (n.failed) return { outcome: 'fail', last: '' };
  }
  return { outcome: 'pass', last: '' };
}

/**
 * Sample mutants on covered feature lines and run the unit tests against each.
 * @param {string} runDir
 * @param {{repos:object, mutation:{maxMutants?:number, [repo:string]:object}}} cfg mutation.<repo> = {kind, cmd, perTest?, env?, link?}
 * @param {{files:{repo,path,lang}[], unitTests:Record<string,string[]>}} map
 * @returns {Promise<object>} mutation.json content
 */
export async function runMutation(runDir, cfg, map) {
  const repos = Object.keys(cfg.repos).filter((r) => cfg.mutation?.[r]?.cmd && map.unitTests?.[r]?.length);
  const byRepo = readLcov(runDir, repos);
  const files = (map.files ?? []).filter((f) => byRepo[f.repo] && ['ts', 'py'].includes(f.lang) && !TEST_FILE.test(f.path)).flatMap((f) => {
    const hits = fileHits(byRepo[f.repo], f.path, cfg.repos[f.repo].path);
    const covered = new Set([...(hits ?? [])].filter(([, h]) => h > 0).map(([l]) => l));
    return covered.size ? [{ ...f, covered, text: readFileSync(join(cfg.repos[f.repo].path, f.path), 'utf8') }] : [];
  });
  const mutants = pickMutants(files, cfg.mutation?.maxMutants ?? 8);
  if (!mutants.length) return { status: 'skipped', reason: 'no covered lines to mutate (coverage did not run)', survived: [] };

  let killed = 0, invalid = 0;
  const survived = [];
  const notes = [];
  for (const repo of [...new Set(mutants.map((m) => m.repo))]) {
    const m = cfg.mutation[repo];
    // The copy lives in the system temp folder: the run folder may sit on a disk without symlinks (NTFS/exFAT),
    // and the copy needs them (tracked symlinks, the node_modules link).
    const copy = mkdtempSync(join(tmpdir(), `qa-mut-copy-${repo}-`));
    try {
      const err = await copyRepo(cfg.repos[repo].path, copy, m.link);
      if (err) { notes.push(`${repo}: ${err}`); continue; }
      const base = await runTests(m, map.unitTests[repo], copy);
      if (base.outcome !== 'pass') { notes.push(`${repo}: baseline fails in copy${base.last ? ` (${base.last.slice(0, 120)})` : ''}`); continue; }
      for (const mu of mutants.filter((x) => x.repo === repo)) {
        const file = join(copy, mu.path);
        const original = readFileSync(file, 'utf8');
        const eol = original.includes('\r\n') ? '\r\n' : '\n';
        const lines = original.split(/\r?\n/);
        lines[mu.line - 1] = mu.mutant;
        writeFileSync(file, lines.join(eol));
        const r = await runTests(m, map.unitTests[repo], copy);
        writeFileSync(file, original);
        if (r.outcome === 'fail') killed++;
        else if (r.outcome === 'pass') survived.push(mu);
        else invalid++;
      }
    } finally {
      // The copy can be large (a whole frontend); only the result is worth keeping.
      rmSync(copy, { recursive: true, force: true });
    }
  }
  const valid = killed + survived.length;
  if (!valid && notes.length) return { status: 'skipped', reason: notes.join('; '), survived: [] };
  return { status: 'done', ...(notes.length ? { reason: notes.join('; ') } : {}), total: mutants.length, killed, survived, invalid, score: valid ? killed / valid : null };
}

if (isMain(import.meta.url)) {
  try {
    const runDir = process.argv[2];
    const run = readJson(join(runDir, 'run.json'));
    const r = (run.flags ?? []).includes('--mutation')
      ? await runMutation(runDir, loadConfig(run.project), readJson(join(runDir, 'map.json')))
      : { status: 'skipped', reason: 'not selected (use --mutation)', survived: [] };
    writeJson(join(runDir, 'mutation.json'), r);
    console.log(r.status === 'done'
      ? `mutation score ${r.score === null ? '—' : `${Math.round(r.score * 100)}%`} · ${r.killed} killed · ${r.survived.length} survived · ${r.invalid} invalid${r.reason ? ` · ${r.reason}` : ''}`
      : `mutation ${r.status}: ${r.reason}`);
  } catch (e) {
    console.log(`mutation error: ${e.message}`);
    process.exitCode = 1;
  }
}
