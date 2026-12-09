// Step 6a: split the feature's files into review chunks along method boundaries, under a token cap.
// Usage: node chunks.mjs <runDir>   reads map.json, writes chunks/index.json and chunks/<id>.txt
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, readJson, writeJson, isMain } from '../lib/util.mjs';

export const MAX_TOKENS = 20000;
const REVIEWED = new Set(['ts', 'js', 'py', 'html']);

/** Rough token count for a numbered line ("123: code"). chars/4 is the plan's estimate rule. */
const lineCost = (text, n) => Math.ceil((text.length + String(n).length + 3) / 4);

/**
 * Plan chunks for one file.
 * Segments run from one symbol start to the line before the next; lines before the first symbol form
 * their own segment. Consecutive segments are packed greedily up to maxTokens; a segment that alone
 * exceeds the cap is cut at line boundaries.
 * @param {number} lineCount
 * @param {{label:string,line:number}[]} symbolStarts 1-based start lines (any order, duplicates allowed)
 * @param {number} maxTokens
 * @param {number[]} lineTokens tokens per line, index 0 = line 1
 * @returns {{startLine:number,endLine:number,symbols:string[]}[]} covering every line exactly once
 */
export function planChunks(lineCount, symbolStarts, maxTokens, lineTokens) {
  if (lineCount === 0) return [];
  const starts = [...new Set([1, ...symbolStarts.map((s) => s.line).filter((l) => l >= 1 && l <= lineCount)])].sort((a, b) => a - b);
  const segs = starts.map((s, i) => ({ start: s, end: (starts[i + 1] ?? lineCount + 1) - 1 }));
  const cost = (s, e) => { let n = 0; for (let l = s; l <= e; l++) n += lineTokens[l - 1]; return n; };

  // Cut any oversized segment into line runs that each fit (a single huge line stays alone).
  const pieces = [];
  for (const seg of segs) {
    let s = seg.start, n = 0;
    for (let l = seg.start; l <= seg.end; l++) {
      if (n + lineTokens[l - 1] > maxTokens && l > s) { pieces.push({ start: s, end: l - 1, n }); s = l; n = 0; }
      n += lineTokens[l - 1];
    }
    pieces.push({ start: s, end: seg.end, n });
  }

  // Greedy packing of consecutive pieces.
  const out = [];
  let cur = null;
  for (const p of pieces) {
    if (cur && cur.n + p.n <= maxTokens) { cur.end = p.end; cur.n += p.n; continue; }
    if (cur) out.push(cur);
    cur = { ...p };
  }
  out.push(cur);
  return out.map((c) => ({
    startLine: c.start,
    endLine: c.end,
    symbols: symbolStarts.filter((s) => s.line >= c.start && s.line <= c.end).map((s) => s.label),
  }));
}

/**
 * Symbol start lines for one file from a graphify graph.
 * @param {object} graph parsed graph.json
 * @param {string} path repo-relative file path
 * @returns {{label:string,line:number}[]}
 */
function symbolsFor(graph, path) {
  return (graph.nodes ?? [])
    .filter((n) => n.source_file === path && /^L\d+$/.test(n.source_location ?? ''))
    .map((n) => ({ label: n.label, line: Number(n.source_location.slice(1)) }));
}

/** "  .editPLDiv() " → "editpldiv" so the scout's names match graph labels. */
const norm = (s) => s.trim().replace(/^\./, '').replace(/\(\)$/, '').toLowerCase();

/**
 * Line ranges of the requested methods. A method runs from its start line to the line before the
 * next symbol in the file (any symbol), as in planChunks.
 * @param {{label:string,line:number}[]} syms all symbols of the file from the graph
 * @param {string[]|undefined} wanted method names from the map
 * @param {number} lineCount
 * @returns {{start:number,end:number,labels:string[]}[]} empty when nothing was asked or nothing matched
 */
function selectedSegments(syms, wanted, lineCount) {
  if (!wanted?.length || !syms.length) return [];
  const want = new Set(wanted.map(norm));
  const starts = [...new Set(syms.map((s) => s.line))].sort((a, b) => a - b);
  return starts.map((s, i) => ({ start: s, end: (starts[i + 1] ?? lineCount + 1) - 1, labels: syms.filter((x) => x.line === s).map((x) => x.label) }))
    .filter((seg) => seg.labels.some((l) => want.has(norm(l))));
}

/**
 * Write review chunks for every reviewable file in the map.
 * Whole small files of the same repo share one chunk while the total stays under the cap,
 * so many tiny files do not each cost a separate reviewer call.
 * @param {{files:{repo,path,lang}[]}} map
 * @param {Record<string,{path:string,graph:string}>} repos
 * @param {string} runDir
 * @param {number} [maxTokens=MAX_TOKENS]
 * @returns {{estimateTokens:number, chunks:object[]}} also written to chunks/index.json
 */
export function buildChunks(map, repos, runDir, maxTokens = MAX_TOKENS) {
  const graphs = {};
  const parts = [];
  for (const f of map.files.filter((x) => REVIEWED.has(x.lang))) {
    const repo = repos[f.repo];
    graphs[f.repo] ??= readJson(join(repo.path, repo.graph), { nodes: [] });
    const lines = readFileSync(join(repo.path, f.path), 'utf8').replace(/\n$/, '').split('\n');
    const lt = lines.map((t, i) => lineCost(t, i + 1));
    const syms = f.lang === 'html' ? [] : symbolsFor(graphs[f.repo], f.path);
    const part = (c, whole) => {
      let tokens = 0;
      for (let l = c.startLine; l <= c.endLine; l++) tokens += lt[l - 1];
      const body = lines.slice(c.startLine - 1, c.endLine).map((t, i) => `${c.startLine + i}: ${t}`).join('\n');
      parts.push({ repo: f.repo, path: f.path, ...c, tokens, whole, text: `// ${f.repo}:${f.path} L${c.startLine}-${c.endLine}\n${body}\n` });
    };
    const picked = selectedSegments(syms, f.symbols, lines.length);
    if (picked.length) {
      // Only the feature's methods; each one may still be cut if it alone exceeds the cap.
      for (const seg of picked) {
        const sub = planChunks(seg.end - seg.start + 1, [], maxTokens, lt.slice(seg.start - 1, seg.end));
        for (const c of sub) part({ startLine: c.startLine + seg.start - 1, endLine: c.endLine + seg.start - 1, symbols: seg.labels }, sub.length === 1);
      }
      continue;
    }
    const plan = planChunks(lines.length, syms, maxTokens, lt);
    for (const c of plan) part(c, plan.length === 1);
  }

  // Merge consecutive whole-file parts of the same repo while they fit.
  const chunks = [];
  for (const p of parts) {
    const last = chunks.at(-1);
    if (last?.whole && p.whole && last.repo === p.repo && last.tokens + p.tokens <= maxTokens) {
      last.files.push(p.path); last.symbols.push(...p.symbols); last.tokens += p.tokens; last.text += p.text;
      continue;
    }
    chunks.push({ ...p, files: [p.path] });
  }

  mkdirSync(join(runDir, 'chunks'), { recursive: true });
  const index = { estimateTokens: 0, chunks: [] };
  chunks.forEach((c, i) => {
    const id = `c${String(i + 1).padStart(3, '0')}`;
    writeFileSync(join(runDir, 'chunks', `${id}.txt`), c.text);
    index.estimateTokens += c.tokens;
    index.chunks.push({ id, repo: c.repo, path: c.path, startLine: c.startLine, endLine: c.endLine, symbols: c.symbols, tokens: c.tokens, files: c.files });
  });
  writeJson(join(runDir, 'chunks', 'index.json'), index);
  return index;
}

if (isMain(import.meta.url)) {
  try {
    const runDir = process.argv[2];
    const cfg = loadConfig(readJson(join(runDir, 'run.json')).project);
    const idx = buildChunks(readJson(join(runDir, 'map.json')), cfg.repos, runDir);
    console.log(`Review estimate: ${idx.estimateTokens} tokens in ${idx.chunks.length} chunks`);
  } catch (e) {
    console.log(`chunks error: ${e.message}`);
    process.exitCode = 1;
  }
}
