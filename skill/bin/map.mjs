// Step 2b: check the scout's feature map against the disk, add file sizes, authors and per-repo heads.
// Usage: node map.mjs <runDir>   reads map.raw.json, writes map.json
import { statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { loadConfig, runCmd, readJson, writeJson, isMain } from '../lib/util.mjs';

const LANGS = { '.ts': 'ts', '.tsx': 'ts', '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js', '.html': 'html', '.py': 'py' };

/**
 * Keep only map files that exist inside a configured repo. The scout is an LLM, so its paths are untrusted.
 * @param {{files?:{repo:string,path:string}[]}} raw scout output
 * @param {{repos:Record<string,{path:string}>}} config
 * @returns {{files:{repo,path,lang,bytes}[], rejected:{repo,path,reason}[]}} paths returned relative to the repo
 */
export function validateMap(raw, config) {
  const files = [], rejected = [], seen = new Set();
  for (const f of raw.files ?? []) {
    const repo = config.repos[f.repo];
    if (!repo) { rejected.push({ ...f, reason: 'unknown repo' }); continue; }
    const root = resolve(repo.path);
    const abs = resolve(root, f.path);
    // Reject ../ escapes and absolute paths that point outside the repo.
    if (!abs.startsWith(root + sep)) { rejected.push({ ...f, reason: 'outside repo' }); continue; }
    let st;
    try { st = statSync(abs); } catch { st = null; }
    if (!st?.isFile()) { rejected.push({ ...f, reason: 'not found' }); continue; }
    const path = relative(root, abs);
    if (seen.has(`${f.repo}:${path}`)) continue;
    seen.add(`${f.repo}:${path}`);
    // Optional method list: big shared files are reviewed only at the feature's methods.
    const symbols = Array.isArray(f.symbols) ? f.symbols.filter((s) => typeof s === 'string') : [];
    files.push({ repo: f.repo, path, lang: LANGS[extname(path)] ?? 'other', bytes: st.size, ...(symbols.length ? { symbols } : {}) });
  }
  return { files, rejected, unitTests: validateUnitTests(raw.unitTests, config, rejected) };
}

/**
 * Keep unit tests that really exist: a package.json script name, or a file inside the repo.
 * Invented names would fail as "missing script" and blame the author; "-x" entries would become tool flags.
 * @param {Record<string,string[]>|undefined} unitTests keyed by repo name
 * @param {{repos:Record<string,{path:string}>}} config
 * @param {object[]} rejected collects {repo, path, reason}
 * @returns {Record<string,string[]>}
 */
function validateUnitTests(unitTests, config, rejected) {
  const out = {};
  for (const [name, list] of Object.entries(unitTests ?? {})) {
    const repo = config.repos[name];
    const items = Array.isArray(list) ? list : [];
    if (!repo) { for (const t of items) rejected.push({ repo: name, path: String(t), reason: 'unknown repo' }); continue; }
    const root = resolve(repo.path);
    const scripts = readJson(join(root, 'package.json'), {}).scripts ?? {};
    out[name] = items.filter((t) => {
      const abs = typeof t === 'string' ? resolve(root, t) : '';
      const ok = typeof t === 'string' && !t.startsWith('-')
        && (Object.hasOwn(scripts, t) || (abs.startsWith(root + sep) && statSync(abs, { throwIfNoEntry: false })?.isFile()));
      if (!ok) rejected.push({ repo: name, path: String(t), reason: 'unknown test' });
      return ok;
    });
  }
  return out;
}

/**
 * Last commit that touched any of the given files in one repo.
 * @param {string} repoPath
 * @param {string[]} paths repo-relative
 * @returns {Promise<string|null>} sha, or null when git fails
 */
async function lastCommit(repoPath, paths) {
  const r = await runCmd(['git', '-C', repoPath, 'log', '-1', '--format=%H', '--', ...paths], { timeoutMs: 30000 });
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Is a cached feature map still valid? It is when no new commit has touched its files in any repo.
 * @param {string} knowledgeMapPath cached map.json (from knowledge/<feature>.map.json)
 * @param {{repos:Record<string,{path:string}>}} config
 * @returns {Promise<boolean>}
 */
export async function isMapFresh(knowledgeMapPath, config) {
  const cached = readJson(knowledgeMapPath, null);
  if (!cached?.heads || !cached.files?.length) return false;
  for (const [repo, sha] of Object.entries(cached.heads)) {
    if (!config.repos[repo]) return false;
    const paths = cached.files.filter((f) => f.repo === repo).map((f) => f.path);
    if ((await lastCommit(config.repos[repo].path, paths)) !== sha) return false;
  }
  return true;
}

/**
 * Count commits per author over the last 90 days for the mapped files, merged across repos.
 * @param {{repo:string,path:string}[]} files
 * @param {object} config
 * @returns {Promise<{name:string,commits:number}[]>} most commits first
 */
async function authors(files, config) {
  const counts = {};
  for (const repo of new Set(files.map((f) => f.repo))) {
    const paths = files.filter((f) => f.repo === repo).map((f) => f.path);
    const r = await runCmd(['git', '-C', config.repos[repo].path, 'log', '--since=90.days', '--format=%an', '--', ...paths], { timeoutMs: 30000 });
    for (const name of r.stdout.split('\n').filter(Boolean)) counts[name] = (counts[name] ?? 0) + 1;
  }
  return Object.entries(counts).map(([name, commits]) => ({ name, commits })).sort((a, b) => b.commits - a.commits);
}

/**
 * Build <runDir>/map.json from <runDir>/map.raw.json.
 * @param {string} runDir
 * @returns {Promise<object>} the map
 */
export async function buildMap(runDir) {
  const run = readJson(join(runDir, 'run.json'));
  const cfg = loadConfig(run.project);
  const raw = readJson(join(runDir, 'map.raw.json'));
  const { files, rejected, unitTests } = validateMap(raw, cfg);
  const heads = {};
  for (const repo of new Set(files.map((f) => f.repo))) {
    heads[repo] = await lastCommit(cfg.repos[repo].path, files.filter((f) => f.repo === repo).map((f) => f.path));
  }
  const map = { ...raw, feature: run.feature, files, rejected, unitTests, authors: await authors(files, cfg), heads };
  writeJson(join(runDir, 'map.json'), map);
  return map;
}

if (isMain(import.meta.url)) {
  try {
    const m = await buildMap(process.argv[2]);
    console.log(`map: ${m.files.length} files, ${m.rejected.length} rejected, ${m.endpoints?.length ?? 0} endpoints, author ${m.authors[0]?.name ?? 'unknown'}`);
  } catch (e) {
    console.log(`map error: ${e.message}`);
    process.exitCode = 1;
  }
}
