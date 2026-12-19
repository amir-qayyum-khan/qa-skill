// Step 1: resolve project + feature, create the run folder, write run.json, record the cost baseline,
// and reuse the cached feature map when no mapped file has changed.
// Usage: node start.mjs <cwd> <feature words…> [--cases X] [--only a,b] [--target local|stage] [--load-writes] [--refresh-map] [--mutation] [--council]
// Prints a few key=value lines for the skill to read.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, isAbsolute, relative, basename } from 'node:path';
import { QA_ROOT, projectsDir, loadConfig, resolveProject, runCmd, toPosix, writeJson, isMain } from '../lib/util.mjs';
import { headroomRemoved } from './cost.mjs';
import { isMapFresh } from './map.mjs';

async function listUntracked(repoPath) {
  if (!repoPath || !existsSync(repoPath)) return [];
  const r = await runCmd(['git', '-C', repoPath, 'ls-files', '--others', '--exclude-standard'], { timeoutMs: 10000 });
  if (r.code !== 0) return [];
  return r.stdout.split(/\r?\n/).map((s) => toPosix(s.trim())).filter(Boolean).sort();
}

/**
 * Find the config key for a feature name or alias.
 * @param {string} name what the user typed
 * @param {Record<string,{aliases?:string[]}>} features config.features
 * @returns {string|null}
 */
export function resolveFeature(name, features) {
  const n = name.trim().toLowerCase();
  for (const [key, f] of Object.entries(features)) {
    if (key.toLowerCase() === n || (f.aliases ?? []).some((a) => a.toLowerCase() === n)) return key;
  }
  return null;
}

/**
 * Find features whose configured `paths` list this exact file or folder.
 * @param {string} text what the user typed; only an existing path counts
 * @param {string} cwd base for a relative path
 * @param {Record<string,{paths?:string[]}>} features config.features
 * @param {string} root project root from the config
 * @returns {string[]} feature keys, empty when text is not an existing path
 */
export function featuresForPath(text, cwd, features, root) {
  const t = text.trim();
  const abs = resolve(cwd, t);
  if (!t || !existsSync(abs)) return [];
  return Object.entries(features).filter(([, f]) => (f.paths ?? []).some((d) => resolve(root, d) === abs)).map(([k]) => k);
}

/**
 * Save a folder or file as its own feature in the raw qa.config.json (keeps `<root>` placeholders). The key is the last two path segments, with -2, -3… on a clash.
 * @param {string} configPath projects/<name>/qa.config.json
 * @param {string} abs absolute path of the folder or file
 * @param {string} root project root from the config
 * @returns {string} the new feature key
 */
export function addPathFeature(configPath, abs, root) {
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const rel = toPosix(relative(root, abs));
  const inRoot = rel && !rel.startsWith('..') && !isAbsolute(rel);
  const base = (inRoot ? rel.split('/').slice(-2).join('/') : basename(abs)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'folder';
  let key = base;
  for (let i = 2; raw.features[key]; i++) key = `${base}-${i}`;
  const stored = inRoot ? `<root>/${rel}` : toPosix(abs);
  raw.features[key] = { aliases: [], description: `Whole folder ${stored}`, paths: [stored], catalog: `catalog/${key}.md`, specDir: `specs/${key}`, docs: [] };
  writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
  return key;
}

/**
 * Rank features by how many words of the user's text appear in the key, aliases or description.
 * @param {string} text what the user typed (name or description)
 * @param {Record<string,{aliases?:string[], description?:string}>} features config.features
 * @returns {string[]} feature keys with at least one shared word, best first
 */
export function closestFeatures(text, features) {
  const words = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const want = new Set(words(text));
  return Object.entries(features)
    .map(([key, f]) => {
      const have = new Set(words([key, ...(f.aliases ?? []), f.description ?? ''].join(' ')));
      return [key, [...want].filter((w) => have.has(w)).length];
    })
    .filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

/**
 * Split /qa arguments into the feature name and flags.
 * @param {string[]} argv words after /qa
 * @returns {{feature:string, cases?:string, only?:string, target:string, loadWrites:boolean, refreshMap:boolean, flags:string[]}}
 * @throws {Error} when --target is not local or stage
 */
export function parseArgs(argv) {
  const words = [], flags = [];
  const out = { target: 'local', loadWrites: false, refreshMap: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cases' || a === '--only' || a === '--target') {
      out[a.slice(2)] = argv[i + 1];
      flags.push(a, argv[++i]);
    } else if (a === '--load-writes') { out.loadWrites = true; flags.push(a); }
    else if (a === '--refresh-map') { out.refreshMap = true; flags.push(a); }
    else if (a === '--mutation' || a === '--council') flags.push(a);
    else words.push(a);
  }
  if (out.target !== 'local' && out.target !== 'stage') throw new Error(`--target must be local or stage, got "${out.target}"`);
  return { feature: words.join(' '), ...out, flags };
}

/**
 * Create the run folder and run.json.
 * @param {string} cwd where /qa was run
 * @param {string[]} argv /qa arguments
 * @param {{runsRoot?:string, knowledgeDir?:string}} [opts] defaults: <QA_ROOT>/runs and projects/<p>/knowledge
 * @returns {Promise<{project, feature, runDir, configPath, knowledgePath, mapFresh:boolean}>}
 */
export async function startRun(cwd, argv, { runsRoot = join(QA_ROOT, 'runs'), knowledgeDir } = {}) {
  const args = parseArgs(argv);
  const project = resolveProject(cwd);
  let cfg = loadConfig(project);
  const configPath = join(projectsDir(), project, 'qa.config.json');
  let feature = resolveFeature(args.feature, cfg.features);
  if (!feature && args.feature.trim() && existsSync(resolve(cwd, args.feature.trim()))) {
    // A path is a whole-folder feature: reuse the one that lists it, else save a new one.
    const abs = resolve(cwd, args.feature.trim());
    feature = featuresForPath(args.feature, cwd, cfg.features, cfg.root)[0] ?? addPathFeature(configPath, abs, cfg.root);
    cfg = loadConfig(project);
  }
  if (!feature) {
    const close = closestFeatures(args.feature, cfg.features);
    throw new Error(`Unknown feature "${args.feature}". Known: ${Object.keys(cfg.features).join(', ')}` + (close.length ? `. Closest: ${close.slice(0, 3).join(', ')}` : ''));
  }

  const now = new Date();
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  let runDir = join(runsRoot, project, feature, stamp);
  // Two runs in the same minute get a suffix instead of sharing a folder.
  for (let i = 2; existsSync(runDir); i++) runDir = join(runsRoot, project, feature, `${stamp}-${i}`);
  const baselineUntracked = {};
  for (const [name, repo] of Object.entries(cfg.repos ?? {})) {
    baselineUntracked[name] = await listUntracked(repo.path);
  }
  mkdirSync(runDir, { recursive: true });
  writeJson(join(runDir, 'run.json'), {
    project, feature, startedAt: now.toISOString(), target: args.target, flags: args.flags, cwd,
    sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null, headroomStart: await headroomRemoved(),
    baselineUntracked,
  });

  knowledgeDir ??= join(QA_ROOT, 'projects', project, 'knowledge');
  const cachedMap = join(knowledgeDir, `${feature}.map.json`);
  const mapFresh = !args.refreshMap && await isMapFresh(cachedMap, cfg);
  if (mapFresh) copyFileSync(cachedMap, join(runDir, 'map.json'));
  return { project, feature, runDir, configPath, knowledgePath: join(knowledgeDir, `${feature}.md`), mapFresh, qaRoot: QA_ROOT };
}

if (isMain(import.meta.url)) {
  try {
    const r = await startRun(process.argv[2], process.argv.slice(3));
    for (const [k, v] of Object.entries(r)) console.log(`${k}=${v}`);
  } catch (e) {
    console.log(`start error: ${e.message}`);
    process.exitCode = 1;
  }
}
