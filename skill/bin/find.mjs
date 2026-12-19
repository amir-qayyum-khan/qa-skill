// Find which code a feature description points to, cheaply: graph first, git grep as fallback.
// Usage: node find.mjs <cwd> <description words…>
// Prints at most ~25 lines: `graph:` lines from graphify, or `grep:` lines ranked by keyword hits.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig, resolveProject, runCmd, isMain } from '../lib/util.mjs';

const STOP = new Set(['the', 'and', 'for', 'with', 'page', 'screen', 'feature', 'that', 'this', 'from', 'when', 'user', 'users', 'how', 'what', 'where', 'shown', 'show', 'works']);

/**
 * Pull search keywords out of a description.
 * @param {string} text what the user typed
 * @returns {string[]} lowercase words, 3+ letters, without filler, max 6
 */
export function keywords(text) {
  const w = text.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 2 && !STOP.has(x));
  return [...new Set(w)].slice(0, 6);
}

/**
 * Rank folders by how many keyword-matching files they hold.
 * @param {[string, number][]} files [file path, number of distinct keywords it matches]
 * @returns {string[]} lines "<folder> (<n> files)" best first, max 8
 */
export function rankFolders(files) {
  const by = new Map();
  for (const [f, hits] of files) {
    const dir = dirname(f);
    const cur = by.get(dir) ?? { n: 0, score: 0 };
    by.set(dir, { n: cur.n + 1, score: cur.score + hits });
  }
  return [...by].sort((a, b) => b[1].score - a[1].score || b[1].n - a[1].n).slice(0, 8).map(([d, v]) => `${d} (${v.n} files)`);
}

/**
 * Count graphify NODE lines per source file.
 * @param {string} out graphify query output
 * @returns {string[]} lines "<file> (<n> hits)" best first, max 8; empty when no NODE lines
 */
export function graphFiles(out) {
  const by = new Map();
  for (const m of out.matchAll(/^NODE .*?\[src=(\S+)/gm)) by.set(m[1], (by.get(m[1]) ?? 0) + 1);
  return [...by].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([f, n]) => `${f} (${n} hits)`);
}

async function grepRepo(repoPath, words) {
  const hits = new Map();
  for (const w of words) {
    const r = await runCmd(['git', '-C', repoPath, 'grep', '-il', '-I', '-e', w, '--', ':!*.lock', ':!*.json', ':!*.md', ':!*.svg'], { timeoutMs: 20000 });
    if (r.code !== 0) continue;
    for (const f of r.stdout.split(/\r?\n/).filter(Boolean)) hits.set(f, (hits.get(f) ?? 0) + 1);
  }
  return rankFolders([...hits]);
}

if (isMain(import.meta.url)) {
  const [cwd, ...rest] = process.argv.slice(2);
  const text = rest.join(' ');
  const words = keywords(text);
  const cfg = loadConfig(resolveProject(cwd));
  for (const [name, repo] of Object.entries(cfg.repos ?? {})) {
    if (!repo.path || !existsSync(repo.path)) continue;
    if (existsSync(join(repo.path, repo.graph ?? 'graphify-out/graph.json'))) {
      const r = await runCmd(['graphify', 'query', words.join(' ') || text, '--budget', '800'], { cwd: repo.path, timeoutMs: 60000 });
      if (r.code === 0 && r.stdout.trim()) {
        const files = graphFiles(r.stdout);
        if (files.length) {
          console.log(`graph: ${name}`);
          for (const f of files) console.log(`  ${f}`);
          continue;
        }
      }
    }
    const folders = await grepRepo(repo.path, words);
    console.log(`grep: ${name} (keywords: ${words.join(', ')})`);
    for (const f of folders) console.log(`  ${f}`);
  }
}
