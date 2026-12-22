// Step 5b: k6 load test on the feature's endpoints. Local by default; stage only when run.json says so.
// Usage: node load.mjs <runDir> [--plan] [--yes]   (--plan prints what would run; --yes = user approved a stage run)
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loginE2e, playwrightState } from './preflight.mjs';
import { loadConfig, runCmd, readJson, writeJson, isMain, isLocalUrl } from '../lib/util.mjs';

/**
 * Resolve the load target. Only the two configured names are allowed, never a raw URL.
 * @param {string} target "local" | "stage"
 * @param {{load:object}} config
 * @returns {{baseUrl:string, maxVus:number, maxDuration:string}}
 * @throws {Error} for any other target
 */
export function guardTarget(target, config) {
  if (target !== 'local' && target !== 'stage') throw new Error(`load target must be local or stage, got "${target}"`);
  return config.load[target];
}

/**
 * Fill {name} placeholders in an endpoint path.
 * @param {string} path e.g. "/organisations/{org}/forecasts"
 * @param {Record<string,string|number>} vars
 * @returns {string|null} null when any placeholder has no non-empty value
 */
export function fillPath(path, vars) {
  let missing = false;
  const out = path.replace(/\{(\w+)\}/g, (_, k) => {
    const v = vars[k];
    if (v === undefined || v === null || v === '') { missing = true; return ''; }
    return encodeURIComponent(String(v));
  });
  return missing ? null : out;
}

/**
 * Split endpoints into those to load and those skipped. Writes need --load-writes (they mutate seed data).
 * @param {{method:string,path:string}[]} endpoints
 * @param {Record<string,string>} vars
 * @param {string[]} flags run flags
 * @returns {{run:{method,path}[], skipped:{path,reason}[]}}
 */
export function planLoad(endpoints, vars, flags) {
  const run = [], skipped = [];
  for (const ep of endpoints) {
    const method = (ep.method || 'GET').toUpperCase();
    if (method !== 'GET' && !flags.includes('--load-writes')) { skipped.push({ path: ep.path, reason: 'write endpoint (use --load-writes)' }); continue; }
    // A path must start with "/" so it can never change the host of baseUrl (e.g. "@evil.com/x").
    if (typeof ep.path !== 'string' || !ep.path.startsWith('/')) { skipped.push({ path: String(ep.path), reason: 'invalid path' }); continue; }
    const path = fillPath(ep.path, vars);
    if (path === null) { skipped.push({ path: ep.path, reason: 'unknown path variable' }); continue; }
    run.push({ method, path });
  }
  return { run, skipped };
}

/**
 * Build the k6 script. Each endpoint gets a `name` tag and a no-op threshold so k6 reports its own percentiles.
 * Reads the Bearer token from `QA_TOKEN` in the k6 environment so no secret is written to disk.
 * @param {{method,path}[]} endpoints filled paths
 * @param {string} baseUrl
 * @param {number} vus
 * @param {string} duration e.g. "60s"
 * @returns {string} JavaScript for k6
 */
export function buildK6Script(endpoints, baseUrl, vus, duration) {
  const thresholds = {};
  for (const e of endpoints) {
    thresholds[`http_req_duration{name:${e.path}}`] = ['p(95)>=0'];
    thresholds[`http_req_failed{name:${e.path}}`] = ['rate>=0'];
    thresholds[`http_reqs{name:${e.path}}`] = ['count>=0'];
  }
  const reqs = endpoints.map((e) => ({ method: e.method, url: baseUrl.replace(/\/$/, '') + e.path, name: e.path }));
  return `import http from 'k6/http';
const TOKEN = __ENV.QA_TOKEN ?? '';
const REQS = ${JSON.stringify(reqs)};
export const options = {
  vus: ${vus},
  duration: ${JSON.stringify(duration)},
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
  thresholds: ${JSON.stringify(thresholds)},
};
export default function () {
  for (const r of REQS) {
    http.request(r.method, r.url, null, { headers: { Authorization: \`Bearer \${TOKEN}\` }, tags: { name: r.name } });
  }
}
export function handleSummary(data) {
  return { '/s/summary.json': JSON.stringify(data) };
}
`;
}

/**
 * Read the auth token Playwright's globalSetup saved (key "token" in localStorage or sessionStorage, any origin).
 * @param {string} storageStatePath
 * @returns {string|null}
 */
export function readToken(storageStatePath) {
  const s = readJson(storageStatePath, null);
  for (const o of s?.origins ?? []) {
    const t = o.localStorage?.find((x) => x.name === 'token')?.value;
    if (t) return t;
  }
  const session = readJson(join(dirname(storageStatePath), 'sessionStorage.json'), {});
  return Object.values(session ?? {}).map((v) => v?.token).find(Boolean) ?? null;
}

/**
 * Per-endpoint numbers from k6's handleSummary data.
 * @param {{metrics:object}} data
 * @param {{method,path}[]} endpoints
 * @returns {{method,path,p50,p95,p99,errRate,rps}[]}
 */
export function summarise(data, endpoints) {
  const m = (k, e) => data.metrics?.[`${k}{name:${e.path}}`]?.values ?? {};
  return endpoints.map((e) => {
    const requests = m('http_reqs', e).count ?? null;
    // k6 reports 0 ms for an endpoint no request reached (slower endpoints used up the run); that is "no data", not "fast".
    if (requests === 0) return { method: e.method, path: e.path, p50: null, p95: null, p99: null, errRate: null, rps: null, requests };
    return {
      method: e.method, path: e.path,
      p50: m('http_req_duration', e)['p(50)'] ?? null, p95: m('http_req_duration', e)['p(95)'] ?? null, p99: m('http_req_duration', e)['p(99)'] ?? null,
      errRate: m('http_req_failed', e).rate ?? null, rps: m('http_reqs', e).rate ?? null, requests,
    };
  });
}

/**
 * Rewrite localhost/127.0.0.1 URLs to host.docker.internal on macOS/Windows Docker Desktop.
 * @param {string} baseUrl
 * @param {string} [platform]
 * @returns {string}
 */
export function rewriteLocalUrlForDocker(baseUrl, platform = process.platform) {
  if (platform === 'linux') return baseUrl;
  const u = new URL(baseUrl);
  if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') u.hostname = 'host.docker.internal';
  return u.toString().replace(/\/$/, baseUrl.endsWith('/') ? '/' : '');
}

/**
 * Build cross-platform `docker` argv for grafana/k6.
 * @param {{dir:string, target?:string, platform?:string, uid?:number, gid?:number}} opts
 * @returns {string[]}
 */
export function dockerK6Args(opts) {
  const { dir, platform = process.platform } = opts;
  const uid = 'uid' in opts ? opts.uid : process.getuid?.();
  const gid = 'gid' in opts ? opts.gid : process.getgid?.();
  const args = ['run', '--rm'];
  if (platform === 'linux') args.push('--network', 'host');
  if (typeof uid === 'number' && typeof gid === 'number') args.push('--user', `${uid}:${gid}`);
  args.push('-e', 'QA_TOKEN', '-v', `${dir}:/s`, 'grafana/k6', 'run', '--quiet', '/s/script.js');
  return args;
}

/**
 * Plan and (unless planOnly) run the load test, writing <runDir>/load.json.
 * @param {string} runDir
 * Stage is shared: it needs yes=true (the user's explicit yes, passed as --yes) and never gets write endpoints.
 * @param {{planOnly?:boolean, yes?:boolean}} [opts]
 * @returns {Promise<object>} load.json content, or the plan when planOnly
 */
export async function runLoad(runDir, { planOnly = false, yes = false } = {}) {
  const run = readJson(join(runDir, 'run.json'));
  const cfg = loadConfig(run.project);
  const limits = guardTarget(run.target ?? 'local', cfg);
  const map = readJson(join(runDir, 'map.json'), { endpoints: [] });
  const { run: eps, skipped } = planLoad(map.endpoints ?? [], cfg.load.vars ?? {}, run.flags ?? []);
  const base = { target: run.target ?? 'local', baseUrl: limits.baseUrl, vus: limits.maxVus, duration: limits.maxDuration, endpoints: eps, skipped };
  base.shared = base.target === 'stage' || !isLocalUrl(limits.baseUrl);
  if (planOnly) return base;

  const write = (o) => { const r = { ...base, ...o }; writeJson(join(runDir, 'load.json'), r); return r; };
  // A "local" target that points at a dev/stage host is still someone else's server.
  const { shared } = base;
  if (shared && (run.flags ?? []).includes('--load-writes')) return write({ status: 'error', reason: `write endpoints are never load tested on ${base.target === 'stage' ? 'stage' : 'a shared server'}` });
  if (shared && !yes) return write({ status: 'error', reason: base.target === 'stage' ? 'stage load needs an explicit yes (--yes)' : `${limits.baseUrl} is a shared server, not this machine: load needs an explicit yes (--yes)` });
  if (base.target === 'local' && !cfg.app?.backendUrl) return write({ status: 'skipped', reason: 'no backend configured' });
  if (!eps.length) return write({ status: 'skipped', reason: 'no loadable endpoints in feature map' });
  if (base.target === 'local' && readJson(join(runDir, 'preflight.json'), {}).backend?.up === false) return write({ status: 'skipped', reason: 'backend not reachable' });
  // Tokens are short-lived and the Playwright run before this can be long, so log in again.
  // The global setup deletes the saved login before it signs in, so keep the old token in case that fails.
  const stateFile = join(cfg.e2e.dir, cfg.e2e.storageState);
  const saved = readToken(stateFile);
  let loginError = '';
  const frontendDown = readJson(join(runDir, 'preflight.json'), {}).frontend?.up === false;
  if (!frontendDown && playwrightState(cfg.e2e.dir) === 'ok') await loginE2e(cfg).catch((e) => { loginError = ` (${e.message})`; });
  const token = readToken(stateFile) ?? saved;
  if (!token) {
    const why = readJson(stateFile, null)?.cookies?.length
      ? 'no "token" in localStorage or sessionStorage: the load test sends a Bearer token and cannot use a cookie login'
      : 'no auth token: run e2e once to log in';
    return write({ status: 'error', reason: why + loginError });
  }

  // docker -v needs an absolute host path; a relative one is taken as a volume name.
  const dir = resolve(runDir, 'load');
  mkdirSync(dir, { recursive: true });
  // A summary left by an earlier run must never be read as this run's result.
  rmSync(join(dir, 'summary.json'), { force: true });
  const k6Url = base.target === 'local' ? rewriteLocalUrlForDocker(limits.baseUrl) : limits.baseUrl;
  writeFileSync(join(dir, 'script.js'), buildK6Script(eps, k6Url, limits.maxVus, limits.maxDuration));
  // Pass QA_TOKEN via env only; --user and --network host are added where supported (Linux).
  const r = await runCmd(['docker', ...dockerK6Args({ dir, target: base.target })], { timeoutMs: 15 * 60000, env: { QA_TOKEN: token } });
  writeFileSync(join(dir, 'k6.out'), r.stdout + r.stderr);
  const summary = readJson(join(dir, 'summary.json'), null);
  if (!summary) return write({ status: 'error', reason: r.spawnError ?? (r.timedOut ? 'k6 timed out' : `k6 failed: ${(r.stderr || r.stdout).trim().split('\n').at(-1)}`) });
  return write({ status: 'done', endpoints: summarise(summary, eps) });
}

if (isMain(import.meta.url)) {
  const planOnly = process.argv.includes('--plan');
  try {
    const r = await runLoad(process.argv[2], { planOnly, yes: process.argv.includes('--yes') });
    if (planOnly) {
      console.log(`target ${r.target} (${r.baseUrl}) · ${r.vus} VUs · ${r.duration}`);
      for (const e of r.endpoints) console.log(`  ${e.method} ${e.path}`);
      for (const s of r.skipped) console.log(`  skip ${s.path}: ${s.reason}`);
    } else {
      console.log(`load ${r.status}${r.reason ? `: ${r.reason}` : ''} · ${r.endpoints.length} endpoints`);
    }
  } catch (e) {
    console.log(`load error: ${e.message}`);
    process.exitCode = 1;
  }
}
