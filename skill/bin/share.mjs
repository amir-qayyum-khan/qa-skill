// Zip a run's report with its screenshots and videos, to send to someone else.
// Usage: node share.mjs <runDir|latest> [--out <file.zip>]
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { latestRunDir } from './files.mjs';
import { writeZip } from '../lib/zip.mjs';
import { isMain, readJson, toPosix } from '../lib/util.mjs';

const unescapeHtml = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
// Traces hold cookies, auth headers and typed passwords: never shared.
const TRACE_LINK = /<a href="[^"]*">trace<\/a>/g;

/**
 * Only an allowlist goes in: report pages, what they link to, and every video.
 * The rest of the run folder (source chunks, config, logs, traces) stays out.
 * @param {string} runDir
 * @param {{out?:string}} [opts]
 * @returns {{out:string, files:number, videos:number, bytes:number, traces:number, broken:string[]}}
 */
export function shareReport(runDir, { out } = {}) {
  const root = resolve(runDir);
  if (!existsSync(join(root, 'index.html'))) throw new Error(`no report in ${root}: run report.mjs on it first`);
  const run = readJson(join(root, 'run.json'), {});
  const top = basename(root);
  const isFile = (rel) => lstatSync(join(root, rel), { throwIfNoEntry: false })?.isFile() === true;
  const entries = new Map();
  const add = (rel, data) => entries.set(rel, { name: `${top}/${rel}`, data: data ?? readFileSync(join(root, rel)) });
  const broken = new Set();
  let traces = 0;

  for (const page of readdirSync(root).filter((f) => f.endsWith('.html'))) {
    const html = readFileSync(join(root, page), 'utf8').replace(TRACE_LINK, () => { traces++; return ''; });
    add(page, Buffer.from(html));
    for (const [, raw] of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
      const ref = unescapeHtml(raw);
      if (!ref || ref.startsWith('#') || /^(https?|mailto|data):/i.test(ref)) continue;
      const abs = resolve(root, ref);
      const rel = toPosix(relative(root, abs));
      // A file:// link or a path outside the run folder would not open on another machine.
      if (/^file:/i.test(ref) || !abs.startsWith(root + sep) || !isFile(rel)) broken.add(ref);
      else if (!rel.endsWith('.html') && !entries.has(rel)) add(rel);
    }
  }

  let videos = 0;
  for (const found of readdirSync(root, { recursive: true })) {
    const rel = toPosix(found);
    if (!/\.(webm|mp4)$/i.test(rel) || !isFile(rel)) continue;
    videos++;
    if (!entries.has(rel)) add(rel);
  }

  const name = [run.project, run.feature, top].filter(Boolean).join('-').replace(/[^\w.-]+/g, '-');
  const outPath = resolve(out ?? join(root, `${name}.zip`));
  writeZip(outPath, [...entries.values()]);
  return { out: outPath, files: entries.size, videos, bytes: lstatSync(outPath).size, traces, broken: [...broken] };
}

if (isMain(import.meta.url)) {
  const [target, ...rest] = process.argv.slice(2);
  try {
    if (!target) throw new Error('usage: share.mjs <runDir|latest> [--out <file.zip>]');
    const i = rest.indexOf('--out');
    const r = shareReport(target === 'latest' ? latestRunDir(process.cwd()) : target, { out: i >= 0 ? rest[i + 1] : undefined });
    console.log(`zip: ${r.out} · ${r.files} files, ${r.videos} videos, ${(r.bytes / 1048576).toFixed(1)} MB${r.traces ? ` · ${r.traces} trace link(s) left out` : ''}${r.broken.length ? ` · ${r.broken.length} broken link(s): ${r.broken.slice(0, 3).join(', ')}` : ''}`);
  } catch (e) {
    console.log(`share error: ${e.message}`);
    process.exitCode = 1;
  }
}
