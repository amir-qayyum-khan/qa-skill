// Step 6: reuse review findings for chunks whose code, rules, prompts and model did not change.
// Usage: node reviewcache.mjs <runDir> restore <model-label>   before dispatching qa-review
//        node reviewcache.mjs <runDir> save                    after plain.mjs
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { QA_ROOT, projectsDir, loadConfig, readJson, writeJson, isMain } from '../lib/util.mjs';

/**
 * @param {string} chunkText code with line numbers, so moved code gets a new key
 * @param {string[]} inputs rules files and review prompts
 * @param {string} model
 * @returns {string} sha256 hex
 */
export function reviewKey(chunkText, inputs, model) {
  const hash = createHash('sha256');
  // Length prefixes keep ("ab","c") and ("a","bc") apart.
  for (const part of [model, chunkText, ...inputs]) hash.update(`${part.length}:`).update(part);
  return hash.digest('hex');
}

const findingsPath = (runDir, id) => join(runDir, 'findings', `${id}.json`);

/**
 * Write cached findings into the run, and remember every chunk's key for save().
 * @param {string} runDir
 * @param {{model:string, cacheFile:string, inputs:string[]}} opts
 * @returns {{hits:string[], misses:string[]}} chunk ids
 */
export function restore(runDir, { model, cacheFile, inputs }) {
  const refresh = readJson(join(runDir, 'run.json')).flags?.includes('--refresh-review');
  const cache = refresh ? {} : readJson(cacheFile, {});
  const keys = {};
  const out = { hits: [], misses: [] };
  for (const { id } of readJson(join(runDir, 'chunks', 'index.json')).chunks) {
    keys[id] = reviewKey(readFileSync(join(runDir, 'chunks', `${id}.txt`), 'utf8'), inputs, model);
    // plain.mjs merges whatever is here, so an earlier attempt's rewrite would land on these findings.
    rmSync(join(runDir, 'plain', `${id}.json`), { force: true });
    if (Array.isArray(cache[keys[id]])) {
      mkdirSync(join(runDir, 'findings'), { recursive: true });
      writeJson(findingsPath(runDir, id), cache[keys[id]]);
      out.hits.push(id);
    } else {
      // Left over from an earlier attempt in this run folder, it would be saved under the new code's key.
      rmSync(findingsPath(runDir, id), { force: true });
      out.misses.push(id);
    }
  }
  writeJson(join(runDir, 'reviewcache.json'), keys);
  return out;
}

/**
 * Replace the cache with this run's finished reviews, so it cannot grow without bound.
 * @param {string} runDir
 * @param {{cacheFile:string}} opts
 * @returns {number} entries stored
 */
export function save(runDir, { cacheFile }) {
  const keys = readJson(join(runDir, 'reviewcache.json'), null);
  if (!keys) return 0;
  const cache = {};
  for (const [id, key] of Object.entries(keys)) {
    let findings = null;
    try { findings = readJson(findingsPath(runDir, id), null); } catch { /* invalid JSON: review it again */ }
    // `orig` is added by plain.mjs, so without it the plain-language rewrite is still missing.
    if (Array.isArray(findings) && findings.every((f) => f?.orig)) cache[key] = findings;
  }
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeJson(cacheFile, cache);
  return Object.keys(cache).length;
}

if (isMain(import.meta.url)) {
  const [runDir, command, model] = process.argv.slice(2);
  try {
    const run = readJson(join(runDir, 'run.json'));
    const cacheFile = join(projectsDir(), run.project, 'knowledge', `${run.feature}.reviews.json`);
    if (command === 'restore' && model) {
      const cfg = loadConfig(run.project);
      const inputs = [...cfg.rulesFiles.map((f) => resolve(cfg.root, f)), join(QA_ROOT, 'agents', 'qa-review.md'), join(QA_ROOT, 'agents', 'qa-plain.md')]
        .map((f) => existsSync(f) ? readFileSync(f, 'utf8') : '');
      const { hits, misses } = restore(runDir, { model, cacheFile, inputs });
      console.log(`review cache: ${hits.length} reused · review: ${misses.join(' ') || 'none'}`);
    } else if (command === 'save') {
      console.log(`review cache: ${save(runDir, { cacheFile })} saved`);
    } else {
      throw new Error('usage: reviewcache.mjs <runDir> restore <model-label> | save');
    }
  } catch (e) {
    console.log(`review cache error: ${e.message}`);
    process.exitCode = 1;
  }
}
