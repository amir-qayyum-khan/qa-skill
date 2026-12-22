// Step 4b: line coverage of the feature's own files, from the lcov files the unit test checks left in <runDir>/coverage/<repo>/.
// Usage: node coverage.mjs <runDir>   writes coverage.json
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, runCmd, readJson, writeJson, isMain, stripRepoPrefix, toPosix, TEST_FILE } from '../lib/util.mjs';

const CODE_LANGS = ['ts', 'py'];

/**
 * Merge lcov texts into hits per line per file. The same file from several suites keeps the highest count.
 * @param {string[]} texts lcov file contents
 * @returns {Map<string, Map<number, number>>} source path as written in lcov → line → hits
 */
export function parseLcov(texts) {
  const out = new Map();
  for (const text of texts) {
    let lines = null;
    for (const row of text.split('\n')) {
      if (row.startsWith('SF:')) {
        const f = row.slice(3).trim();
        if (!out.has(f)) out.set(f, new Map());
        lines = out.get(f);
      } else if (row.startsWith('DA:') && lines) {
        const [l, h] = row.slice(3).split(',').map(Number);
        lines.set(l, Math.max(lines.get(l) ?? 0, h));
      }
    }
  }
  return out;
}

/**
 * Hits per line for one repo file, whatever path form lcov used (relative, ./relative or absolute).
 * @param {Map<string, Map<number,number>>} data parseLcov result for the repo
 * @param {string} path repo-relative
 * @param {string} repoPath absolute repo path
 * @returns {Map<number,number>|undefined}
 */
export function fileHits(data, path, repoPath, platform = process.platform) {
  const target = toPosix(path);
  return [...data].find(([p]) => stripRepoPrefix(p, repoPath, platform) === target)?.[1];
}

/**
 * parseLcov of every lcov file under <runDir>/coverage/<repo>/, per repo; repos with no files are left out.
 * @param {string} runDir
 * @param {string[]} repos
 * @returns {Record<string, Map<string, Map<number,number>>>}
 */
export function readLcov(runDir, repos) {
  const byRepo = {};
  for (const repo of repos) {
    const found = lcovFiles(join(runDir, 'coverage', repo));
    if (found.length) byRepo[repo] = parseLcov(found.map((f) => readFileSync(f, 'utf8')));
  }
  return byRepo;
}

const pctOf = (hit, lines) => (lines ? Math.round((hit / lines) * 100) : null);

/**
 * Coverage of each mapped code file.
 * @param {{files:{repo,path,lang}[]}} map
 * @param {Record<string, Map<string, Map<number,number>>>} byRepo parseLcov result per repo; a repo with no data is skipped
 * @param {Record<string,string>} repoPaths repo name → absolute path, to turn absolute lcov paths into repo-relative ones
 * @returns {{files:{repo,path,lines,hit,pct,loaded}[], total:{lines,hit,pct}}}
 */
export function featureCoverage(map, byRepo, repoPaths) {
  const files = [];
  for (const f of map.files ?? []) {
    const data = byRepo[f.repo];
    if (!data || !CODE_LANGS.includes(f.lang) || TEST_FILE.test(f.path)) continue;
    const hits = fileHits(data, f.path, repoPaths[f.repo]);
    // Karma only instruments files a spec imports, so "missing" means no test loads the file.
    if (!hits) { files.push({ repo: f.repo, path: f.path, lines: 0, hit: 0, pct: 0, loaded: false }); continue; }
    const hit = [...hits.values()].filter((h) => h > 0).length;
    files.push({ repo: f.repo, path: f.path, lines: hits.size, hit, pct: pctOf(hit, hits.size), loaded: true });
  }
  const lines = files.reduce((n, f) => n + f.lines, 0);
  const hit = files.reduce((n, f) => n + f.hit, 0);
  return { files, total: { lines, hit, pct: pctOf(hit, lines) } };
}

/** Every lcov.info / *.lcov under dir, at any depth. */
function lcovFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String)
    .filter((f) => f.endsWith('lcov.info') || f.endsWith('.lcov')).map((f) => join(dir, f));
}

/**
 * Convert raw coverage data where the config says how (e.g. Python's .coverage → lcov), then measure the feature.
 * @param {string} runDir
 * @param {{repos:object, coverage?:Record<string,{lcovCmd:string[]}>}} cfg
 * @param {object} map map.json
 * @returns {Promise<object>} coverage.json content
 */
export async function runCoverage(runDir, cfg, map) {
  // Convert commands run inside the repo, so a relative runDir would point at the wrong place.
  runDir = resolve(runDir);
  const notes = [];
  for (const [repo, c] of Object.entries(cfg.coverage ?? {})) {
    if (!existsSync(join(runDir, 'coverage', repo)) || !c.lcovCmd) continue;
    const r = await runCmd(c.lcovCmd.map((a) => a.replaceAll('{runDir}', runDir)), { cwd: cfg.repos[repo]?.path, timeoutMs: 300000 });
    if (r.code !== 0) notes.push(`${repo}: ${(r.spawnError ?? r.stderr.trim().split('\n').at(-1)) || `exit ${r.code}`}`);
  }
  const byRepo = readLcov(runDir, Object.keys(cfg.repos));
  if (!Object.keys(byRepo).length) return { status: 'skipped', reason: notes.join('; ') || 'no coverage data (unit tests did not run)', files: [], total: null };
  const repoPaths = Object.fromEntries(Object.entries(cfg.repos).map(([k, v]) => [k, v.path]));
  return { status: 'done', ...(notes.length ? { reason: notes.join('; ') } : {}), ...featureCoverage(map, byRepo, repoPaths) };
}

if (isMain(import.meta.url)) {
  try {
    const runDir = process.argv[2];
    const cfg = loadConfig(readJson(join(runDir, 'run.json')).project);
    const r = await runCoverage(runDir, cfg, readJson(join(runDir, 'map.json')));
    writeJson(join(runDir, 'coverage.json'), r);
    const unloaded = r.files.filter((f) => !f.loaded).length;
    console.log(r.status === 'done' ? `coverage ${r.total.pct ?? '—'}% of ${r.files.length} files · ${unloaded} not loaded by any test${r.reason ? ` · ${r.reason}` : ''}` : `coverage ${r.status}: ${r.reason}`);
  } catch (e) {
    console.log(`coverage error: ${e.message}`);
    process.exitCode = 1;
  }
}
