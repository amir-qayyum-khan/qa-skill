// Step 7a: tokens per model for this run, read from Claude Code's own transcripts, plus headroom's saving.
// Usage: node cost.mjs <runDir>   writes cost.json
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJson, writeJson, isMain } from '../lib/util.mjs';

const HEADROOM_STATS = 'http://127.0.0.1:8787/stats';

/**
 * Claude Code's folder name for a project directory.
 * @param {string} cwd
 * @returns {string} cwd with every "/", "\", ":", and "." replaced by "-"
 */
export function slugFor(cwd) {
  return cwd.replace(/[/\\:.]/g, '-');
}

/**
 * Sum token usage per model from transcript lines.
 * Streamed replies repeat the same message id on several lines; each id is counted once (its last line).
 * @param {string[]} lines JSONL lines
 * @param {string} sinceIso only entries at or after this time
 * @returns {Record<string,{input:number,cacheWrite:number,cacheRead:number,output:number}>}
 */
export function sumUsage(lines, sinceIso) {
  const out = {};
  for (const m of messages(lines, sinceIso)) {
    const t = (out[m.model ?? 'unknown'] ??= { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
    t.input += m.usage.input_tokens ?? 0;
    t.cacheWrite += m.usage.cache_creation_input_tokens ?? 0;
    t.cacheRead += m.usage.cache_read_input_tokens ?? 0;
    t.output += m.usage.output_tokens ?? 0;
  }
  return out;
}

function messages(lines, sinceIso) {
  const since = Date.parse(sinceIso);
  const byId = new Map();
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    const m = e?.message;
    if (!m?.usage || !m.id || Date.parse(e.timestamp) < since) continue;
    byId.set(m.id, m);
  }
  return byId.values();
}

// USD per million tokens, by model id prefix. A model missing here is reported as unpriced, never as free.
const PRICES = [
  [/^claude-opus-5-[56]/, { input: 4, output: 20, cacheRead: 0.20 }],
  [/^claude-sonnet-5-[56]/, { input: 2, output: 10, cacheRead: 0.10 }],
  [/^claude-haiku-5-5/, { input: 0.10, output: 0.50, cacheRead: 0.01, long: { input: 0.50, output: 2.50, cacheRead: 0.05 } }],
];
const LONG_PROMPT = 100_000;

/**
 * Price each message on its own, because a price card can depend on the prompt size.
 * @param {string[]} lines JSONL lines
 * @param {string} sinceIso only entries at or after this time
 * @returns {{usdByModel:Record<string,number|null>, usd:number}} usd sums the priced models only
 */
export function priceUsage(lines, sinceIso) {
  const usdByModel = {};
  let usd = 0;
  for (const m of messages(lines, sinceIso)) {
    const model = m.model ?? 'unknown';
    const card = PRICES.find(([re]) => re.test(model))?.[1];
    if (!card) { usdByModel[model] = null; continue; }
    const u = m.usage;
    const input = u.input_tokens ?? 0;
    const write = u.cache_creation_input_tokens ?? 0;
    const read = u.cache_read_input_tokens ?? 0;
    const p = card.long && input + write + read > LONG_PROMPT ? card.long : card;
    // Cache writes cost 1.25x input for 5 minutes and 2x for 1 hour.
    const writeUnits = u.cache_creation
      ? 1.25 * (u.cache_creation.ephemeral_5m_input_tokens ?? 0) + 2 * (u.cache_creation.ephemeral_1h_input_tokens ?? 0)
      : 1.25 * write;
    const cost = (p.input * (input + writeUnits) + p.cacheRead * read + p.output * (u.output_tokens ?? 0)) / 1e6;
    usdByModel[model] = (usdByModel[model] ?? 0) + cost;
    usd += cost;
  }
  return { usdByModel, usd };
}

const tokens = (t) => t.input + t.cacheWrite + t.cacheRead + t.output;

/**
 * The one-line summary printed in chat.
 * @param {{byModel:object, usdByModel:object, usd:number, totalTokens:number}} c
 * @returns {string}
 */
export function costLine(c) {
  if (!c.totalTokens) return "cost: not tracked on this host (check the host's usage panel)";
  const used = Object.entries(c.byModel).filter(([, t]) => tokens(t));
  const money = (m) => c.usdByModel[m] == null ? 'unpriced' : `$${c.usdByModel[m].toFixed(2)}`;
  const total = used.some(([m]) => c.usdByModel[m] != null) ? `~$${c.usd.toFixed(2)}` : 'unpriced';
  return [`cost: ${total}`, `${c.totalTokens} tokens`, ...used.map(([m, t]) => `${m} ${tokens(t)} (${money(m)})`)].join(' · ');
}

/**
 * Transcript files that belong to this run.
 * With a session id: that session's file and its subagents, in whichever project folder holds it.
 * Without one: every session in the cwd's project folder.
 * @param {{home?:string, sessionId?:string, cwd:string}} opts
 * @returns {string[]} absolute paths
 */
export function transcriptFiles({ home = homedir(), sessionId, cwd }) {
  const root = join(home, '.claude', 'projects');
  const subagents = (dir) => existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f)) : [];
  if (sessionId) {
    const proj = existsSync(root) ? readdirSync(root).find((p) => existsSync(join(root, p, `${sessionId}.jsonl`))) : null;
    if (!proj) return [];
    return [join(root, proj, `${sessionId}.jsonl`), ...subagents(join(root, proj, sessionId, 'subagents'))];
  }
  // shortcut: without CLAUDE_CODE_SESSION_ID every session in this project dir since startedAt is counted, so a parallel session inflates cost; only hit when the variable is missing.
  const dir = join(root, slugFor(cwd));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => [join(dir, f), ...subagents(join(dir, f.replace(/\.jsonl$/, ''), 'subagents'))]);
}

/**
 * Headroom's lifetime "tokens removed" counter.
 * @returns {Promise<number|null>} null when the proxy is not reachable
 */
export async function headroomRemoved() {
  try {
    const r = await fetch(HEADROOM_STATS, { signal: AbortSignal.timeout(3000) });
    const n = (await r.json())?.summary?.compression?.total_tokens_removed;
    return typeof n === 'number' ? n : null;
  } catch {
    return null;
  }
}

/**
 * Write <runDir>/cost.json.
 * @param {string} runDir
 * @returns {Promise<{byModel:object, totalTokens:number, usdByModel:object, usd:number, headroomSaved:number|null}>}
 */
export async function buildCost(runDir) {
  const run = readJson(join(runDir, 'run.json'));
  const files = transcriptFiles({ sessionId: run.sessionId ?? process.env.CLAUDE_CODE_SESSION_ID, cwd: run.cwd });
  const lines = files.flatMap((f) => readFileSync(f, 'utf8').split('\n'));
  const byModel = sumUsage(lines, run.startedAt);
  const totalTokens = Object.values(byModel).reduce((n, t) => n + tokens(t), 0);
  const end = await headroomRemoved();
  // Headroom restarts reset its counter; a negative delta means the start value is meaningless.
  const delta = end !== null && typeof run.headroomStart === 'number' ? end - run.headroomStart : null;
  const cost = { byModel, totalTokens, ...priceUsage(lines, run.startedAt), headroomSaved: delta !== null && delta >= 0 ? delta : null };
  writeJson(join(runDir, 'cost.json'), cost);
  return cost;
}

if (isMain(import.meta.url)) {
  const runDir = process.argv[2];
  try {
    const c = await buildCost(runDir);
    console.log(costLine(c));
  } catch (e) {
    console.log(`cost error: ${e.message}`);
    process.exitCode = 1;
  }
}
