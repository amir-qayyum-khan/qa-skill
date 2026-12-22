// Step 0: is the app up, does e2e/.env.e2e exist, are the code graphs current? Writes preflight.json.
// Usage: node preflight.mjs <runDir>   (always exits 0)
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { loadConfig, runCmd, readJson, writeJson, isMain, resolveBin } from '../lib/util.mjs';

/**
 * Check whether a server answers at url. Any HTTP status counts as up.
 * @param {string} url
 * @param {number} [timeoutMs=3000]
 * @returns {Promise<boolean>} false on connection error or timeout
 */
export async function checkUrl(url, timeoutMs = 3000) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compare a graphify graph's build commit with the repo's HEAD.
 * @param {string} repoPath git repo root
 * @param {string} graphPath graph.json path relative to the repo
 * @returns {Promise<{builtAt:string|null, head:string|null, stale:boolean}>} stale when missing or different
 */
export async function graphState(repoPath, graphPath) {
  const builtAt = readJson(join(repoPath, graphPath), {}).built_at_commit ?? null;
  const r = await runCmd(['git', '-C', repoPath, 'rev-parse', 'HEAD'], { timeoutMs: 10000 });
  const head = r.code === 0 ? r.stdout.trim() : null;
  return { builtAt, head, stale: !builtAt || builtAt !== head };
}

/**
 * Make sure the e2e env file exists, copying the example on first run.
 * @param {string} dir e2e folder
 * @param {string} envFile e.g. ".env.e2e"
 * @param {string} envExample e.g. ".env.e2e.example"
 * @returns {"present"|"created"|"missing-example"}
 */
export function ensureEnvE2e(dir, envFile, envExample) {
  if (existsSync(join(dir, envFile))) return 'present';
  if (!existsSync(join(dir, envExample))) return 'missing-example';
  copyFileSync(join(dir, envExample), join(dir, envFile));
  return 'created';
}

/**
 * Check whether video recording tools are available on PATH.
 * @param {{platform?:string, env?:Record<string,string>}} [opts]
 * @returns {{agentBrowser:boolean, ffmpeg:boolean, ffprobe:boolean}}
 */
export function checkVideoTools(opts = {}) {
  return {
    agentBrowser: Boolean(resolveBin('agent-browser', opts)),
    ffmpeg: Boolean(resolveBin('ffmpeg', opts)),
    ffprobe: Boolean(resolveBin('ffprobe', opts)),
  };
}

/** Did global-setup save a sessionStorage login (apps that keep their session there) next to the storage state? */
const sessionSaved = (stateFile) => {
  try { return Object.keys(JSON.parse(readFileSync(join(dirname(stateFile), 'sessionStorage.json'), 'utf8'))).length > 0; } catch { return false; }
};

/**
 * Is the saved e2e login usable? 'missing' (no file), 'empty' (no cookies and no localStorage), or 'ok'.
 * @param {string} e2eDir
 * @param {string} storageState path relative to e2eDir
 * @returns {'missing'|'empty'|'ok'}
 */
export function authState(e2eDir, storageState) {
  const file = join(e2eDir, storageState);
  if (!existsSync(file)) return 'missing';
  try {
    const st = JSON.parse(readFileSync(file, 'utf8'));
    const has = (st.cookies?.length ?? 0) > 0 || (st.origins ?? []).some((o) => (o.localStorage?.length ?? 0) > 0);
    return has || sessionSaved(file) ? 'ok' : 'empty';
  } catch { return 'empty'; }
}

/** Can the e2e folder load @playwright/test? Without it global-setup, specs and the film login all fail. */
export const playwrightState = (e2eDir) => {
  try { createRequire(join(e2eDir, 'x.js')).resolve('@playwright/test/package.json'); return 'ok'; } catch { return 'missing'; }
};

/**
 * Command words that run Playwright in the e2e folder. The default `npx playwright` needs node_modules/.bin,
 * which npm cannot create on drives without symlinks (exFAT, NTFS mounts); then run the package's cli.js directly.
 * @param {string} e2eDir e2e folder
 * @param {string} cli configured command, e.g. "npx playwright"
 * @returns {string[]} command words
 */
export function playwrightCli(e2eDir, cli) {
  const words = cli.split(' ');
  if (cli !== 'npx playwright') return words;
  if (['playwright', 'playwright.cmd'].some((f) => existsSync(join(e2eDir, 'node_modules', '.bin', f)))) return words;
  try {
    const pkg = createRequire(join(e2eDir, 'x.js')).resolve('@playwright/test/package.json');
    const cliJs = join(dirname(pkg), 'cli.js');
    if (existsSync(cliJs)) return ['node', cliJs];
  } catch { /* not installed: keep the default so the error says so */ }
  return words;
}

/**
 * Log in again through the e2e global setup. A grep that matches no test still runs globalSetup, which saves a new login.
 * @param {object} cfg project config
 * @throws {Error} "login refresh failed: …"
 */
export async function loginE2e(cfg) {
  const r = await runCmd([...playwrightCli(cfg.e2e.dir, cfg.e2e.cli), 'test', '--grep', 'qa-film-refresh-login', '--pass-with-no-tests'], { cwd: cfg.e2e.dir, timeoutMs: 180000 });
  if (r.code !== 0) throw new Error(`login refresh failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
}

const state = (s) => (s ? (s.up ? 'up' : 'DOWN') : 'not configured');

/**
 * Check only the configured app URLs. An unset side is null (not configured), never "down".
 * @param {{frontendUrl?:string, backendUrl?:string}} app
 * @param {number} [timeoutMs]
 * @returns {Promise<{backend:?{url:string,up:boolean}, frontend:?{url:string,up:boolean}}>}
 */
export async function checkApp(app, timeoutMs) {
  const one = async (url) => (url ? { url, up: await checkUrl(url, timeoutMs) } : null);
  const [backend, frontend] = await Promise.all([one(app.backendUrl), one(app.frontendUrl)]);
  return { backend, frontend };
}

/**
 * Run every preflight check for the run's project and write <runDir>/preflight.json.
 * @param {string} runDir run directory holding run.json
 * @returns {Promise<object>} the preflight result
 */
export async function preflight(runDir) {
  const cfg = loadConfig(readJson(join(runDir, 'run.json')).project);
  const { backend, frontend } = await checkApp(cfg.app);
  const graph = {};
  for (const [name, repo] of Object.entries(cfg.repos)) graph[name] = await graphState(repo.path, repo.graph ?? 'graphify-out/graph.json');
  const result = {
    backend,
    frontend,
    envE2e: ensureEnvE2e(cfg.e2e.dir, cfg.e2e.envFile, cfg.e2e.envExample),
    playwright: playwrightState(cfg.e2e.dir),
    auth: authState(cfg.e2e.dir, cfg.e2e.storageState),
    graph,
    video: cfg.film?.video !== false,
    tools: checkVideoTools(),
    startCommands: [backend, frontend].every((s) => !s || s.up) ? [] : cfg.app.startCommands,
  };
  writeJson(join(runDir, 'preflight.json'), result);
  return result;
}

if (isMain(import.meta.url)) {
  try {
    const r = await preflight(process.argv[2]);
    const stale = Object.entries(r.graph).filter(([, g]) => g.stale).map(([n]) => n);
    const missingTools = [['agentBrowser', 'agent-browser'], ['ffmpeg', 'ffmpeg'], ['ffprobe', 'ffprobe']]
      .filter(([k]) => r.video !== false || k === 'agentBrowser')
      .filter(([k]) => !r.tools?.[k])
      .map(([, label]) => label);
    const authNote = r.auth === 'empty' ? ' · NOT SIGNED IN: .auth/ holds no login. Check E2E_USER_EMAIL/E2E_USER_PASSWORD, see e2e/.auth/login-failure.png, or set E2E_LOGIN_MANUAL=1 in .env.e2e (captcha/OTP/SSO). Old global-setup.ts? Run init-project.mjs --refresh-login' : '';
    const pwNote = r.playwright === 'missing' ? ' · PLAYWRIGHT NOT INSTALLED: run in e2e/: npm i -D @playwright/test && npx playwright install chromium' : '';
    const toolsNote = missingTools.length ? ` · missing video tools: ${missingTools.join(',')}` : '';
    console.log(`backend ${state(r.backend)} · frontend ${state(r.frontend)} · .env.e2e ${r.envE2e} · stale graphs: ${stale.join(',') || 'none'}${toolsNote}${pwNote}${authNote}`);
  } catch (e) {
    console.log(`preflight error: ${e.message}`);
  }
}
