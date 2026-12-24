// Step 5b: film each manual case. qa-film drives agent-browser through the steps and records them.
// Usage:
//   node film.mjs <runDir|latest> prepare [--all] [--ids a,b]   fresh login + videos/plan.json; cases already filmed ok get skip:true unless --all
//   node film.mjs <runDir|latest> where      print the run folder (latest = newest run for this project)
//   node film.mjs session <runDir> <session>   put the saved sessionStorage login into the open page (apps that keep their login there)
//   node film.mjs <runDir> login             fresh login only (the token lasts 15 min; run before each case)
//   node film.mjs caption <session> <text>   show a caption bar on the page being recorded
//   node film.mjs before <session> <caption>        caption, short pause, then print the page snapshot
//   node film.mjs after <session> [<caption>]       pause after an action, then an optional caption and a pause to read it
//   node film.mjs <runDir> mark <stem> done|partial|failed [step] [note]   record how a case went
//   node film.mjs <runDir> images            switch this run to screenshots when the recorder fails
//   node film.mjs <runDir> collect           check every video, scale to the plan's size, write videos/index.json
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { latestRunDir } from './files.mjs';
import { loginE2e } from './preflight.mjs';
import { loadConfig, readJson, writeJson, isMain, buildSpawnSpec, resolveBin, e2eBaseUrl, sharedServer } from '../lib/util.mjs';

function runSyncCross(cmd, opts = {}) {
  const spec = buildSpawnSpec(cmd, { env: opts.env ?? process.env });
  return spawnSync(spec.bin, spec.args, { shell: spec.shell, windowsVerbatimArguments: spec.windowsVerbatimArguments, ...opts });
}

const DEFAULTS = { width: 1280, height: 720 };

/**
 * The browser commands around one action of a step, batched so qa-film spends one turn instead of three.
 * @param {string} session agent-browser session
 * @param {'before'|'after'} phase
 * @param {string} [text] caption
 * @param {Function} [run] spawns a command; tests replace it
 * @returns {string} the snapshot (before), else ''
 * @throws {Error} at the first command that fails, so the later ones do not run
 */
export function filmStep(session, phase, text, run = runSyncCross) {
  const browser = (...args) => {
    const r = run(['agent-browser', '--session', session, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`agent-browser ${args[0]}: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
    return r.stdout ?? '';
  };
  const caption = () => browser('eval', captionJs(text.replaceAll('\\n', '\n')));
  if (phase === 'before') {
    caption();
    browser('wait', '600');
    return browser('snapshot', '-i');
  }
  browser('wait', '800');
  if (text) {
    caption();
    browser('wait', '1500');
  }
  return '';
}

/**
 * JavaScript that shows `text` in a fixed caption bar at the bottom of the page (created on first use,
 * so it survives SPA navigation and comes back after a full reload).
 * @param {string} text
 * @returns {string} script for `agent-browser eval`
 */
export function captionJs(text) {
  return `(() => { let d = document.getElementById('qa-film-caption'); if (!d) { d = document.createElement('div'); d.id = 'qa-film-caption'; d.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:rgba(17,24,39,.9);color:#fff;font:600 18px/1.45 system-ui,sans-serif;padding:12px 20px;pointer-events:none;white-space:pre-line'; document.body.appendChild(d); } d.textContent = ${JSON.stringify(text)}; return 'ok'; })()`;
}

/**
 * JavaScript that copies saved sessionStorage entries for the page's origin into the page and reloads once.
 * Playwright's storageState does not hold sessionStorage, so agent-browser's --state cannot restore it.
 * @param {Record<string, Record<string,string>>} saved origin -> {key: value}, from .auth/sessionStorage.json
 * @returns {string} script for `agent-browser eval`
 */
export function sessionJs(saved) {
  return `(() => { const m = (${JSON.stringify(saved)})[location.origin]; if (!m) return 'none'; let n = 0; for (const [k, v] of Object.entries(m)) if (sessionStorage.getItem(k) === null) { sessionStorage.setItem(k, v); n++; } if (n) setTimeout(() => location.reload(), 0); return 'restored ' + n; })()`;
}

/**
 * One video per manual case, or (`film.video: false`) one screenshot per step.
 * @param {object[]} cases cases.json
 * @param {object} cfg project config (optional `film: {width, height, video}`)
 * @returns {{width:number, height:number, mode:'video'|'images', items:{id,title,session,video}[]}}
 */
export function planFilm(cases, cfg) {
  const { width, height } = { ...DEFAULTS, ...cfg.film };
  const items = cases.filter((c) => c?.type === 'manual' && c.id).map((c) => {
    const safe = String(c.id).replace(/[^\w.-]+/g, '-');
    return { id: c.id, title: c.title, session: `film-${safe}`, video: `videos/${safe}.mp4` };
  });
  // On a shared server the film must not save, book, send or delete anything.
  const shared = sharedServer(cfg);
  return { width, height, mode: cfg.film?.video === false ? 'images' : 'video', shared, items };
}

/**
 * Switch a run's plan to screenshots, for when the recorder itself fails on this machine.
 * @param {string} runDir
 * @returns {object} the updated plan
 */
export function useImages(runDir) {
  const file = join(runDir, 'videos', 'plan.json');
  const plan = readJson(file);
  if (!plan) throw new Error('no videos/plan.json: run prepare first');
  plan.mode = 'images';
  writeJson(file, plan);
  return plan;
}

/**
 * Copy of a Playwright storageState with lastActivity set to now, so the app does not log out as idle.
 * @param {object} state
 * @param {number} now ms
 * @returns {object}
 */
export function freshState(state, now) {
  const out = structuredClone(state);
  for (const o of out.origins ?? []) for (const x of o.localStorage ?? []) if (x.name === 'lastActivity') x.value = String(now);
  return out;
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The URL to film. The configured one wins (the first saved origin can be a separate sign-in site), except when
 * the login was saved under another name for this machine (localhost vs 127.0.0.1): the browser would open logged out.
 * @param {string} configured e2eBaseUrl(cfg), may be ""
 * @param {string[]} saved origins the login was saved for
 * @returns {string}
 */
export function appUrl(configured, saved) {
  if (!configured) return saved[0] || 'http://localhost:3000';
  if (!URL.canParse(configured)) return configured;
  const want = new URL(configured);
  if (!LOOPBACK.includes(want.hostname) || saved.includes(want.origin)) return configured;
  const twin = saved.filter((o) => URL.canParse(o)).map((o) => new URL(o))
    .find((u) => LOOPBACK.includes(u.hostname) && u.protocol === want.protocol && u.port === want.port);
  return twin ? twin.origin : configured;
}

/** {width, height, duration} of a video, or null when ffprobe cannot read it. */
function probe(path, env = process.env) {
  const r = runSyncCross(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path], { encoding: 'utf8', env });
  try {
    const j = JSON.parse(r.stdout);
    const s = j.streams?.[0];
    return s ? { width: s.width, height: s.height, duration: Math.round(Number(j.format?.duration) || 0) } : null;
  } catch { return null; }
}

/** Re-encode to `height` (width kept in ratio) in place. Returns the new size, or the old one if ffmpeg fails. */
function scale(path, height, info, env = process.env) {
  const tmp = `${path}.scaled.mp4`;
  const r = runSyncCross(['ffmpeg', '-v', 'error', '-y', '-i', path, '-vf', `scale=-2:${height}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp], { env });
  if (r.status !== 0) { rmSync(tmp, { force: true }); return info; }
  renameSync(tmp, path);
  return probe(path, env) ?? info;
}

const STATUSES = ['done', 'partial', 'failed'];

/**
 * Write videos/<stem>.json for one case, so qa-film never hand-writes JSON (quotes in a note broke it).
 * @param {string} runDir
 * @param {string} stem video file name without .mp4
 * @param {'done'|'partial'|'failed'} status
 * @param {string|number} [stoppedAt] step number where it stopped
 * @param {string} [note] one plain sentence
 */
export function markFilm(runDir, stem, status, stoppedAt, note) {
  if (!stem || stem !== basename(stem)) throw new Error(`bad case name: ${stem}`);
  if (!STATUSES.includes(status)) throw new Error(`status must be ${STATUSES.join('|')}`);
  // "done" with no recording would hide a failed recorder until the report shows an empty case.
  const plan = readJson(join(runDir, 'videos', 'plan.json'), null);
  if (status === 'done' && plan && plan.mode !== 'images'
    && ![`${stem}.mp4`, `${stem}-a.mp4`, `${stem}-b.mp4`].some((n) => existsSync(join(runDir, 'videos', n)) && statSync(join(runDir, 'videos', n)).size > 0)) {
    throw new Error(`no video file videos/${stem}.mp4: the recording failed. Fix it and run the case again; do not mark it done`);
  }
  const n = Number(stoppedAt);
  writeJson(join(runDir, 'videos', `${stem}.json`), { status, ...(stoppedAt !== undefined && Number.isFinite(n) ? { stoppedAt: n } : {}), ...(note ? { note } : {}) });
}

/** videos/<stem>-step-N.png files in step order, as report entries. */
function stepImages(runDir, stem) {
  const n = (f) => Number(f.slice(`${stem}-step-`.length, -'.png'.length));
  return readdirSync(join(runDir, 'videos'))
    .filter((f) => f.startsWith(`${stem}-step-`) && /^\d+$/.test(String(n(f))) && f.endsWith('.png') && statSync(join(runDir, 'videos', f)).size > 0)
    .sort((a, b) => n(a) - n(b)).map((f) => ({ href: `videos/${f}`, step: n(f) }));
}

/**
 * Check what qa-film recorded and write videos/index.json for the report. Deletes the saved login copy.
 * In images mode (plan.mode) it gathers each case's step screenshots instead of videos.

 * Reads videos/<stem>.json from markFilm, and finds <stem>.mp4, or <stem>-a.mp4 and <stem>-b.mp4 for two browsers.
 * @param {string} runDir
 * @returns {{items:{id,status,stoppedAt?,note?,files:{href,width,height,duration}[]}[]}}
 */
export function collectFilm(runDir, { env = process.env } = {}) {
  const plan = readJson(join(runDir, 'videos', 'plan.json'), { items: [] });
  rmSync(join(runDir, 'videos', '.state.json'), { force: true });
  const hasFfprobe = Boolean(resolveBin('ffprobe', { env }));
  const hasFfmpeg = Boolean(resolveBin('ffmpeg', { env }));
  const images = plan.mode === 'images';
  const items = plan.items.map((p) => {
    const stem = basename(p.video, '.mp4');
    if (images) {
      const meta = readJson(join(runDir, 'videos', `${stem}.json`), {});
      const shots = stepImages(runDir, stem);
      const status = !shots.length ? 'missing' : STATUSES.includes(meta.status) ? meta.status : 'done';
      return { id: p.id, status, ...(meta.stoppedAt ? { stoppedAt: meta.stoppedAt } : {}), ...(meta.note ? { note: String(meta.note) } : {}), files: [], images: shots };
    }
    const metaPath = join(runDir, 'videos', `${stem}.json`);
    // An unreadable status file must not pass as "done": the case may have stopped early.
    const meta = readJson(metaPath, null) ?? (existsSync(metaPath) ? { status: 'partial', note: 'The recorder\'s status file could not be read' } : {});
    // basename() keeps an agent-written name inside videos/.
    const names = (Array.isArray(meta.files) && meta.files.length ? meta.files : [`${stem}.mp4`, `${stem}-a.mp4`, `${stem}-b.mp4`]).map(String);
    const files = names.filter((n) => n === basename(n) && n.endsWith('.mp4') && existsSync(join(runDir, 'videos', n))).flatMap((n) => {
      const path = join(runDir, 'videos', n);
      if (statSync(path).size === 0) return [];
      if (!hasFfprobe) {
        return [{ href: `videos/${n}`, width: plan.width ?? DEFAULTS.width, height: plan.height ?? DEFAULTS.height, duration: null }];
      }
      let info = probe(path, env);
      if (!info) return [];
      if (info.height !== plan.height && hasFfmpeg) info = scale(path, plan.height, info, env);
      return [{ href: `videos/${n}`, ...info }];
    });
    const status = !files.length ? 'missing' : STATUSES.includes(meta.status) ? meta.status : 'done';
    return { id: p.id, status, ...(meta.stoppedAt ? { stoppedAt: meta.stoppedAt } : {}), ...(meta.note ? { note: String(meta.note) } : {}), files };
  });
  const missingTools = images ? [] : [!hasFfprobe && 'ffprobe', !hasFfmpeg && 'ffmpeg'].filter(Boolean);
  const warning = missingTools.length ? `${missingTools.join('/')} not installed — videos attached without probing or scaling` : undefined;
  const out = { width: plan.width, height: plan.height, mode: plan.mode ?? 'video', items, ...(warning ? { warning } : {}) };
  writeJson(join(runDir, 'videos', 'index.json'), out);
  return out;
}

/**
 * Log in again through the e2e global setup and write a fresh copy of the login for agent-browser.
 * The access token lasts 15 minutes, so qa-film calls this before every case.
 * @param {string} runDir
 * @param {object} [cfg] project config (loaded from run.json when omitted)
 * @returns {Promise<string>} the app's base URL
 */
export async function refreshLogin(runDir, cfg = loadConfig(readJson(join(runDir, 'run.json')).project)) {
  await loginE2e(cfg);
  const state = JSON.parse(readFileSync(join(cfg.e2e.dir, cfg.e2e.storageState), 'utf8'));
  mkdirSync(join(runDir, 'videos'), { recursive: true });
  writeFileSync(join(runDir, 'videos', '.state.json'), JSON.stringify(freshState(state, Date.now())), { mode: 0o600 });
  const session = readJson(join(cfg.e2e.dir, dirname(cfg.e2e.storageState), 'sessionStorage.json'), {});
  return appUrl(e2eBaseUrl(cfg), [...(state.origins ?? []).map((o) => o.origin), ...Object.keys(session ?? {})]);
}

/**
 * Fresh login plus videos/plan.json. Cases that already have a good recording are marked `skip` (so a rerun
 * films only what is missing, partial or failed), unless `all`. `ids` limits the run to those cases.
 * @param {string} runDir
 * @param {{all?:boolean, ids?:string[]}} [opts]
 * @returns {Promise<{plan:object, baseUrl:string}>}
 */
export async function prepareFilm(runDir, { all = false, ids } = {}) {
  const cfg = loadConfig(readJson(join(runDir, 'run.json')).project);
  const plan = planFilm(readJson(join(runDir, 'cases.json'), []), cfg);
  if (!plan.items.length) return { plan, baseUrl: '' };
  const prior = readJson(join(runDir, 'videos', 'index.json'), { items: [] }).items ?? [];
  const good = new Set(all ? [] : prior.filter((i) => i.status === 'done' && (i.files?.length || i.images?.length)).map((i) => i.id));
  for (const it of plan.items) if (good.has(it.id) || (ids && !ids.includes(it.id))) it.skip = true;
  if (plan.items.every((i) => i.skip)) return { plan, baseUrl: '' };
  const baseUrl = await refreshLogin(runDir, cfg);
  plan.shared = sharedServer(cfg, baseUrl);
  writeJson(join(runDir, 'videos', 'plan.json'), { ...plan, baseUrl });
  return { plan, baseUrl };
}

if (isMain(import.meta.url)) {
  const [a0, b, ...rest] = process.argv.slice(2);
  try {
    const a = a0 === 'latest' ? latestRunDir(process.cwd()) : a0;
    if (a === 'caption') {
      const r = runSyncCross(['agent-browser', '--session', b, 'eval', captionJs(rest.join(' ').replaceAll('\\n', '\n'))], { encoding: 'utf8' });
      console.log(r.status === 0 ? 'caption ok' : `caption error: ${(r.stderr || r.stdout).trim()}`);
      process.exitCode = r.status === 0 ? 0 : 1;
    } else if (a === 'before' || a === 'after') {
      if (a === 'before' && !rest.length) throw new Error('usage: film.mjs before <session> <caption>');
      console.log(filmStep(b, a, rest.join(' ') || undefined).trim() || `${a} ok`);
    } else if (a === 'session') {
      const cfg = loadConfig(readJson(join(b, 'run.json')).project);
      const saved = readJson(join(dirname(join(cfg.e2e.dir, cfg.e2e.storageState)), 'sessionStorage.json'), {});
      const r = runSyncCross(['agent-browser', '--session', rest[0], 'eval', sessionJs(saved)], { encoding: 'utf8' });
      console.log(r.status === 0 ? `session ${(r.stdout || '').trim()}` : `session error: ${(r.stderr || r.stdout).trim()}`);
      process.exitCode = r.status === 0 ? 0 : 1;
    } else if (b === 'where') {
      console.log(a);
    } else if (b === 'prepare') {
      const i = rest.indexOf('--ids');
      const { plan, baseUrl } = await prepareFilm(a, { all: rest.includes('--all'), ids: i >= 0 ? String(rest[i + 1] ?? '').split(',').filter(Boolean) : undefined });
      const todo = plan.items.filter((x) => !x.skip).length;
      if (plan.items.length && !todo) console.log(`film plan: all ${plan.items.length} cases already filmed (use --all to redo)`);
      else console.log(plan.items.length ? `film plan: ${todo} of ${plan.items.length} manual cases to film · ${plan.mode === 'images' ? 'screenshots, no video' : `${plan.width}x${plan.height}`} · ${baseUrl} · login ready${plan.shared ? ' · shared server' : ''}` : 'film plan: no manual cases');
    } else if (b === 'mark') {
      const [stem, status, stoppedAt, ...note] = rest;
      markFilm(a, stem, status, stoppedAt, note.join(' ') || undefined);
      console.log(`marked ${stem} ${status}`);
    } else if (b === 'images') {
      useImages(a);
      console.log('film mode: images (recorder failed, screenshots from now on)');
    } else if (b === 'login') {
      await refreshLogin(a);
      console.log('login ready');
    } else if (b === 'collect') {
      const { items } = collectFilm(a);
      const n = (s) => items.filter((i) => i.status === s).length;
      console.log(`film: ${n('done')} done · ${n('partial')} partial · ${n('failed')} failed · ${n('missing')} missing`);
    } else {
      console.log('usage: film.mjs <runDir> prepare|login|mark|collect · film.mjs caption|before|after <session> [text]');
      process.exitCode = 1;
    }
  } catch (e) {
    console.log(`film error: ${e.message}`);
    process.exitCode = 1;
  }
}
