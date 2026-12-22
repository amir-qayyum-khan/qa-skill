// Track, inspect, archive, keep, or safely delete non-config task files created during a /qa run.
// Usage: node files.mjs <runDir|latest> record|list|bundle|keep|clean [targets...] [--apply] [--include-run] [--force-modified] [--stage] [--out <dir>]
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { QA_ROOT, isMain, loadConfig, readJson, resolveProject, stripRepoPrefix, toPosix, writeJson } from '../lib/util.mjs';

const PROTECTED_BASENAMES = new Set([
  'qa.config.json', 'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'tsconfig.json',
  'claude.md', 'agents.md', 'gemini.md', 'readme.md', '.gitignore', '.gitattributes',
  'playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs',
  'global-setup.ts', 'global-setup.js', 'global-setup.mjs', 'global-setup.cjs',
]);

const PROTECTED_SEGMENTS = new Set(['.git', 'node_modules', '.auth', 'fixtures']);
const QA_OWNED_DIRS = ['skill', 'skills', 'agents', 'scripts', 'projects'].map((d) => resolve(QA_ROOT, d));

function isInside(absPath, rootDir) {
  const a = resolve(absPath);
  const r = resolve(rootDir);
  if (process.platform === 'win32') return a.toLowerCase().startsWith((r + sep).toLowerCase());
  return a.startsWith(r + sep);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function gitSync(repoPath, args) {
  return spawnSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
}

// Generated unit tests and their Karma files, wherever they land.
const QA_PATTERNS = ['**/*.qa.spec.ts', '**/test_qa_*.py', '**/test-qa-*.ts', '**/tsconfig.qa-*.spec.json'].map((p) => `:(glob)${p}`);

/** Repo-relative catalog files of a feature: its catalog and the catalog README next to it. */
function catalogPaths(cfg, feature, repoPath) {
  const catalog = cfg?.features?.[feature]?.catalog;
  if (!catalog || !cfg.e2e?.dir) return [];
  const abs = resolve(cfg.e2e.dir, catalog);
  return [abs, join(dirname(abs), 'README.md')].filter((p) => isInside(p, repoPath)).map((p) => stripRepoPrefix(p, repoPath));
}

/**
 * Untracked files of one repo. The run's baseline and `record` both use this, so they always see the same files.
 * With `ignored`, git-ignored files that /qa could have written for this feature are listed too.
 * @param {object} cfg
 * @param {string} feature
 * @param {string} repoPath
 * @param {{ignored?:boolean}} [opts]
 * @returns {string[]|null} null when git fails: an empty list would make every existing file look generated
 */
export function listUntracked(cfg, feature, repoPath, { ignored = true } = {}) {
  const list = (args) => {
    // -z: without it git quotes non-ASCII names, and those files are never tracked.
    const r = gitSync(repoPath, ['ls-files', '-z', '--others', ...args]);
    return r.status === 0 ? r.stdout.split('\0').filter(Boolean).map(toPosix) : null;
  };
  const plain = list(['--exclude-standard']);
  if (!plain) return null;
  if (!ignored) return plain.sort();
  const spec = specDirRelativeToRepo(cfg, feature, repoPath);
  const extra = list(['--exclude=node_modules', '--', ...QA_PATTERNS, ...(spec ? [spec] : []), ...catalogPaths(cfg, feature, repoPath)]);
  return extra ? [...new Set([...plain, ...extra])].sort() : null;
}

function specDirRelativeToRepo(cfg, feature, repoPath) {
  const specDir = cfg?.features?.[feature]?.specDir;
  if (!cfg?.e2e?.dir || !specDir) return null;
  const absSpec = resolve(cfg.e2e.dir, specDir);
  if (!isInside(absSpec, repoPath) && resolve(absSpec) !== resolve(repoPath)) return null;
  return toPosix(relative(resolve(repoPath), absSpec)).replace(/^\/+|\/+$/g, '');
}

/**
 * True when a relative path is configuration, env, auth, fixture, knowledge, or invalid/escaping.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isProtectedPath(relPath) {
  const p = toPosix(String(relPath ?? '')).trim();
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return true;
  const parts = p.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || PROTECTED_SEGMENTS.has(seg.toLowerCase()))) return true;
  const base = parts.at(-1).toLowerCase();
  if (PROTECTED_BASENAMES.has(base) || base.startsWith('.env')) return true;
  if (/^projects\/[^/]+\/knowledge\//i.test(p) || /(^|\/)catalog\/readme\.md$/i.test(p)) return true;
  return false;
}

/**
 * Classify a task-generated file; returns null for app code, configs, or unrelated files.
 * @param {string} relPath
 * @param {{specDirRel?:string|null}} [opts]
 * @returns {'unit-qa-spec'|'karma-scaffold'|'e2e-spec'|null}
 */
export function classifyTaskFile(relPath, { specDirRel } = {}) {
  const p = toPosix(String(relPath ?? '')).trim();
  if (isProtectedPath(p)) return null;
  if (/(^|\/)[^/]+\.qa\.spec\.ts$/i.test(p) || /(^|\/)test_qa_[^/]+\.py$/i.test(p)) return 'unit-qa-spec';
  if (/(^|\/)test-qa-[^/]+\.ts$/i.test(p) || /(^|\/)tsconfig\.qa-[^/]+\.spec\.json$/i.test(p)) return 'karma-scaffold';
  if (specDirRel) {
    const sd = toPosix(specDirRel).replace(/^\/+|\/+$/g, '');
    if (sd && p.startsWith(`${sd}/`) && /\.(spec|test)\.[jt]sx?$/i.test(p)) return 'e2e-spec';
  }
  return null;
}

/**
 * Record task-generated untracked files into `<runDir>/created.json` (plus modified tracked catalog files).
 * @param {string} runDir
 * @param {{cfg?:object}} [opts]
 * @returns {object} manifest written to created.json
 */
export function recordCreatedFiles(runDir, { cfg } = {}) {
  const run = readJson(join(runDir, 'run.json'));
  const config = cfg ?? loadConfig(run.project);
  const prev = readJson(join(runDir, 'created.json'), { files: [] });
  const prevKept = new Set((prev.files ?? []).filter((f) => f.kept).map((f) => `${f.repo}:${f.path}`));

  const files = [];
  const modifiedTracked = [];
  const newDocs = [];
  const skippedRepos = [];

  for (const [repoName, repo] of Object.entries(config.repos ?? {})) {
    const repoPath = repo?.path;
    if (!repoPath || !existsSync(repoPath)) continue;
    // null = git failed at the start, so there is no telling which files were already there.
    // The same when the run has no baseline at all for this repo.
    // Also a baseline holding git-quoted names (written before `ls-files -z`): it would not match today's listing.
    const before = run.baselineUntracked?.[repoName];
    const current = !Array.isArray(before) || before.some((p) => String(p).startsWith('"')) ? null
      // Older runs have no ignored files in their baseline, so ignored files are not looked at for them.
      : listUntracked(config, run.feature, repoPath, { ignored: run.baselineIgnored === true });
    if (!current) { skippedRepos.push(repoName); continue; }
    const baseline = new Set(run.baselineUntracked[repoName].map((p) => toPosix(p)));
    const specDirRel = specDirRelativeToRepo(config, run.feature, repoPath);

    for (const rel of current) {
      if (baseline.has(rel)) continue;
      const kind = classifyTaskFile(rel, { specDirRel });
      if (!kind) continue;
      const abs = resolve(repoPath, rel);
      if (!isInside(abs, repoPath) || !existsSync(abs)) continue;
      files.push({
        repo: repoName,
        path: rel,
        kind,
        sha256: sha256(abs),
        kept: prevKept.has(`${repoName}:${rel}`),
      });
    }

    // Catalog text is reported and bundled, never cleaned.
    for (const rel of catalogPaths(config, run.feature, repoPath)) {
      if (current.includes(rel)) {
        if (!baseline.has(rel)) newDocs.push({ repo: repoName, path: rel });
        continue;
      }
      const st = gitSync(repoPath, ['status', '--porcelain', '--', rel]);
      if (st.status === 0 && st.stdout.trim() && !/^(\?\?|!!)/.test(st.stdout)) modifiedTracked.push({ repo: repoName, path: rel });
    }
  }

  const manifest = {
    project: run.project,
    feature: run.feature,
    recordedAt: new Date().toISOString(),
    files,
    modifiedTracked,
    newDocs,
    skippedRepos,
  };
  writeJson(join(runDir, 'created.json'), manifest);
  return manifest;
}

/**
 * Inspect `<runDir>/created.json` against all 6 safety guardrails.
 * @param {string} runDir
 * @param {{cfg?:object}} [opts]
 */
export function inspectCreatedFiles(runDir, { cfg } = {}) {
  const manifestPath = join(runDir, 'created.json');
  if (!existsSync(manifestPath)) {
    return { manifestMissing: true, runDir, items: [], modifiedTracked: [] };
  }
  const run = readJson(join(runDir, 'run.json'), {});
  const manifest = readJson(manifestPath, { files: [], modifiedTracked: [] });
  const config = cfg ?? (run.project ? loadConfig(run.project) : { repos: {}, features: {} });

  const items = (manifest.files ?? []).map((entry) => {
    const repoPath = config.repos?.[entry.repo]?.path;
    const rel = toPosix(entry.path);
    const specDirRel = repoPath ? specDirRelativeToRepo(config, manifest.feature ?? run.feature, repoPath) : null;
    if (!repoPath) return { ...entry, path: rel, status: 'refused-protected' };
    const abs = resolve(repoPath, rel);
    if (!isInside(abs, repoPath) || QA_OWNED_DIRS.some((d) => isInside(abs, d) || resolve(abs) === d)) {
      return { ...entry, path: rel, abs, status: 'refused-protected' };
    }
    if (!existsSync(abs)) return { ...entry, path: rel, abs, status: 'already-removed' };
    if (isProtectedPath(rel) || !classifyTaskFile(rel, { specDirRel })) {
      return { ...entry, path: rel, abs, status: 'refused-protected' };
    }
    const tracked = gitSync(repoPath, ['ls-files', '--error-unmatch', '--', rel]);
    if (tracked.status === 0) return { ...entry, path: rel, abs, status: 'tracked-in-git' };
    if (entry.kept) return { ...entry, path: rel, abs, status: 'kept' };
    if (sha256(abs) !== entry.sha256) return { ...entry, path: rel, abs, status: 'modified-by-user' };
    return { ...entry, path: rel, abs, status: 'cleanable' };
  });

  return {
    manifestMissing: false,
    runDir,
    items,
    modifiedTracked: manifest.modifiedTracked ?? [],
    newDocs: manifest.newDocs ?? [],
    skippedRepos: manifest.skippedRepos ?? [],
  };
}

/**
 * Copy task-generated files and catalog diff into `<outDir>` for archiving or sharing.
 * @param {string} runDir
 * @param {{outDir?:string, cfg?:object}} [opts]
 */
export function bundleCreatedFiles(runDir, { outDir = join(runDir, 'bundle'), cfg } = {}) {
  const inspected = inspectCreatedFiles(runDir, { cfg });
  const run = readJson(join(runDir, 'run.json'), {});
  const config = cfg ?? (run.project ? loadConfig(run.project) : { repos: {} });
  const copied = [];

  for (const item of inspected.items) {
    if (!item.abs || !existsSync(item.abs)) continue;
    const dest = join(outDir, 'files', item.repo, item.path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(item.abs, dest);
    copied.push(`${item.repo}:${item.path}`);
  }

  for (const doc of inspected.newDocs ?? []) {
    const repoPath = config.repos?.[doc.repo]?.path;
    if (!repoPath || !existsSync(join(repoPath, doc.path))) continue;
    const dest = join(outDir, 'files', doc.repo, doc.path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(repoPath, doc.path), dest);
    copied.push(`${doc.repo}:${doc.path}`);
  }

  let patchText = '';
  for (const mod of inspected.modifiedTracked) {
    const repoPath = config.repos?.[mod.repo]?.path;
    if (!repoPath) continue;
    const diff = gitSync(repoPath, ['diff', '--', mod.path]);
    if (diff.status === 0 && diff.stdout) patchText += diff.stdout;
  }

  mkdirSync(outDir, { recursive: true });
  let patchPath = null;
  if (patchText) {
    patchPath = join(outDir, 'catalog.patch');
    writeFileSync(patchPath, patchText);
  }
  writeJson(join(outDir, 'manifest.json'), {
    bundledAt: new Date().toISOString(),
    runDir,
    copied,
    items: inspected.items.map(({ abs: _abs, ...rest }) => rest),
    modifiedTracked: inspected.modifiedTracked,
    newDocs: inspected.newDocs,
  });
  return { outDir, copied, patchPath };
}

/**
 * Mark matching task files as `kept: true` (and optionally `git add` them).
 * @param {string} runDir
 * @param {string[]} targets paths, `repo:path`, or `['all']`
 * @param {{stage?:boolean, cfg?:object}} [opts]
 */
export function keepCreatedFiles(runDir, targets, { stage = false, cfg } = {}) {
  const manifestPath = join(runDir, 'created.json');
  const manifest = readJson(manifestPath);
  const run = readJson(join(runDir, 'run.json'), {});
  const config = cfg ?? (run.project ? loadConfig(run.project) : { repos: {} });
  const targetSet = new Set((targets ?? []).map((t) => toPosix(t)));
  const all = targetSet.has('all');

  const kept = [];
  const staged = [];
  for (const f of manifest.files ?? []) {
    const key = `${f.repo}:${toPosix(f.path)}`;
    if (all || targetSet.has(toPosix(f.path)) || targetSet.has(key)) {
      f.kept = true;
      kept.push(key);
      if (stage) {
        const repoPath = config.repos?.[f.repo]?.path;
        if (repoPath && existsSync(resolve(repoPath, f.path))) {
          const r = gitSync(repoPath, ['add', '-f', '--', `:(literal)${f.path}`]);
          if (r.status === 0) staged.push(key);
        }
      }
    }
  }
  writeJson(manifestPath, manifest);
  return { kept, staged };
}

/**
 * Preview or delete only safe, untracked, unmodified task-generated files.
 * @param {string} runDir
 * @param {{apply?:boolean, includeRun?:boolean, forceModified?:boolean, runsRoot?:string, cfg?:object}} [opts]
 */
export function cleanCreatedFiles(runDir, {
  apply = false,
  includeRun = false,
  forceModified = false,
  runsRoot = join(QA_ROOT, 'runs'),
  cfg,
} = {}) {
  const inspected = inspectCreatedFiles(runDir, { cfg });
  const toDelete = [];
  const skipped = [];

  for (const item of inspected.items) {
    if (item.status === 'cleanable' || (forceModified && item.status === 'modified-by-user')) {
      toDelete.push(item);
    } else {
      skipped.push(item);
    }
  }

  if (!apply) {
    return { applied: false, manifestMissing: inspected.manifestMissing, toDelete, skipped, deleted: [], runDirRemoved: false };
  }

  const deleted = [];
  for (const item of toDelete) {
    if (item.abs && existsSync(item.abs)) {
      rmSync(item.abs, { force: true });
      deleted.push(item.path);
    }
  }

  let runDirRemoved = false;
  if (includeRun && isInside(runDir, runsRoot) && resolve(runDir) !== resolve(runsRoot)) {
    rmSync(runDir, { recursive: true, force: true });
    runDirRemoved = true;
  }

  return { applied: true, manifestMissing: inspected.manifestMissing, toDelete, skipped, deleted, runDirRemoved };
}

/**
 * Find the latest run folder for the project owning `cwd`.
 * @param {string} cwd
 * @param {{runsRoot?:string}} [opts]
 * @returns {string}
 */
export function latestRunDir(cwd, { runsRoot = join(QA_ROOT, 'runs') } = {}) {
  const project = resolveProject(cwd);
  const projectRuns = join(runsRoot, project);
  if (!existsSync(projectRuns)) throw new Error(`No runs found for ${project}`);
  const candidates = [];
  for (const feat of readdirSync(projectRuns, { withFileTypes: true })) {
    if (!feat.isDirectory()) continue;
    const featDir = join(projectRuns, feat.name);
    for (const runEntry of readdirSync(featDir, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue;
      const dir = join(featDir, runEntry.name);
      const runJson = readJson(join(dir, 'run.json'), null);
      if (runJson) candidates.push({ dir, startedAt: runJson.startedAt ?? runEntry.name });
    }
  }
  candidates.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  if (!candidates.length) throw new Error(`No runs found for ${project}`);
  return candidates[0].dir;
}

if (isMain(import.meta.url)) {
  const [target, cmd, ...rest] = process.argv.slice(2);
  try {
    if (!target || !cmd) {
      console.log('usage: files.mjs <runDir|latest> record|list|bundle|keep|clean [flags]');
      process.exitCode = 1;
    } else {
      const runDir = target === 'latest' ? latestRunDir(process.cwd()) : target;
      if (cmd === 'record') {
        const m = recordCreatedFiles(runDir);
        console.log(`recorded ${m.files.length} task file(s), ${m.modifiedTracked.length} modified catalog file(s)${m.newDocs.length ? `, ${m.newDocs.length} new catalog file(s)` : ''}${m.skippedRepos.length ? ` · NOT recorded (no file list from the start of the run): ${m.skippedRepos.join(', ')}` : ''}`);
      } else if (cmd === 'list') {
        const r = inspectCreatedFiles(runDir);
        if (r.manifestMissing) console.log('no created.json manifest in run folder');
        for (const i of r.items) console.log(`[${i.status}] (${i.kind}) ${i.repo}:${i.path}`);
        for (const m of r.modifiedTracked) console.log(`[modified-tracked] ${m.repo}:${m.path}`);
        for (const m of r.newDocs ?? []) console.log(`[new-catalog] ${m.repo}:${m.path}`);
        if (r.skippedRepos?.length) console.log(`not recorded (no file list from the start of the run): ${r.skippedRepos.join(', ')}`);
      } else if (cmd === 'bundle') {
        const outIdx = rest.indexOf('--out');
        const outDir = outIdx >= 0 ? rest[outIdx + 1] : undefined;
        const b = bundleCreatedFiles(runDir, { outDir });
        console.log(`bundled ${b.copied.length} file(s) to ${b.outDir}${b.patchPath ? ` + ${basename(b.patchPath)}` : ''}`);
      } else if (cmd === 'keep') {
        const stage = rest.includes('--stage');
        const targets = rest.filter((a) => !a.startsWith('-'));
        const k = keepCreatedFiles(runDir, targets.length ? targets : ['all'], { stage });
        console.log(`kept ${k.kept.length} file(s)${k.staged.length ? `, staged ${k.staged.length}` : ''}`);
      } else if (cmd === 'clean') {
        const apply = rest.includes('--apply');
        const includeRun = rest.includes('--include-run');
        const forceModified = rest.includes('--force-modified');
        const c = cleanCreatedFiles(runDir, { apply, includeRun, forceModified });
        if (!apply) {
          console.log(`dry-run: ${c.toDelete.length} cleanable, ${c.skipped.length} skipped (pass --apply to delete)`);
          for (const i of c.toDelete) console.log(`  would delete: ${i.repo}:${i.path}`);
          for (const i of c.skipped) console.log(`  skip (${i.status}): ${i.repo}:${i.path}`);
        } else {
          console.log(`cleaned ${c.deleted.length} file(s), skipped ${c.skipped.length}${c.runDirRemoved ? ', removed run folder' : ''}`);
        }
      } else {
        console.log(`unknown subcommand: ${cmd}`);
        process.exitCode = 1;
      }
    }
  } catch (e) {
    console.log(`files error: ${e.message}`);
    process.exitCode = 1;
  }
}
