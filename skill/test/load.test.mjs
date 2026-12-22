import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { guardTarget, fillPath, buildK6Script, readToken, planLoad, summarise, rewriteLocalUrlForDocker, dockerK6Args } from '../bin/load.mjs';

const cfg = { load: {
  local: { baseUrl: 'http://127.0.0.1:8000/api', maxVus: 20, maxDuration: '60s' },
  stage: { baseUrl: 'https://api-stage.example.com/api', maxVus: 5, maxDuration: '30s' },
  vars: { org: '426', empty: '' } } };

test('guardTarget refuses anything but local or stage', () => {
  assert.throws(() => guardTarget('https://evil.com', cfg), /local or stage/);
  assert.throws(() => guardTarget('prod', cfg), /local or stage/);
});

test('guardTarget returns the stage caps', () => {
  assert.deepEqual(guardTarget('stage', cfg), cfg.load.stage);
});

test('fillPath fills known variables and returns null for unknown or empty ones', () => {
  assert.equal(fillPath('/organisations/{org}/forecasts', { org: 426 }), '/organisations/426/forecasts');
  assert.equal(fillPath('/x/{measure}', {}), null);
  assert.equal(fillPath('/x/{empty}', { empty: '' }), null);
});

test('the k6 script hits every endpoint with the bearer token from env and the VU count', () => {
  const s = buildK6Script([{ method: 'GET', path: '/a/426' }, { method: 'GET', path: '/b' }], 'http://127.0.0.1:8000/api', 7, '10s');
  assert.ok(s.includes('http://127.0.0.1:8000/api/a/426'));
  assert.ok(s.includes('http://127.0.0.1:8000/api/b'));
  assert.ok(s.includes('Authorization: `Bearer ${TOKEN}`') || s.includes('Authorization: "Bearer " + TOKEN'));
  assert.ok(s.includes('__ENV.QA_TOKEN'));
  assert.ok(s.includes('vus: 7'));
  assert.ok(s.includes('handleSummary'));
});

test('readToken finds the token in any origin', () => {
  assert.equal(readToken(fileURLToPath(new URL('./fixtures/load/storageState.json', import.meta.url))), 'abc.def.ghi');
  assert.equal(readToken('/nonexistent.json'), null);
});

test('planLoad keeps GETs and skips writes and unfillable paths with exact reasons', () => {
  const eps = [{ method: 'GET', path: '/organisations/{org}/forecasts' }, { method: 'PUT', path: '/forecasts/1' }, { method: 'GET', path: '/m/{measure}' }];
  const p = planLoad(eps, cfg.load.vars, []);
  assert.deepEqual(p.run, [{ method: 'GET', path: '/organisations/426/forecasts' }]);
  assert.deepEqual(p.skipped, [{ path: '/forecasts/1', reason: 'write endpoint (use --load-writes)' }, { path: '/m/{measure}', reason: 'unknown path variable' }]);
  assert.equal(planLoad(eps, cfg.load.vars, ['--load-writes']).run.length, 2);
});

test('summarise reads per-endpoint percentiles, error rate and throughput', () => {
  const data = { metrics: {
    'http_req_duration{name:/a}': { values: { 'p(50)': 10, 'p(95)': 40, 'p(99)': 90 } },
    'http_req_failed{name:/a}': { values: { rate: 0.02 } },
    'http_reqs{name:/a}': { values: { rate: 33.3 } } } };
  assert.deepEqual(summarise(data, [{ method: 'GET', path: '/a' }]), [{ method: 'GET', path: '/a', p50: 10, p95: 40, p99: 90, errRate: 0.02, rps: 33.3, requests: null }]);
});

import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { runLoad } from '../bin/load.mjs';

function setupSampleProject() {
  const root = mkdtempSync(join(tmpdir(), 'qa-ld-proj-'));
  const projectsDir = join(root, 'projects');
  const e2eDir = join(root, 'e2e');
  mkdirSync(join(projectsDir, 'sample'), { recursive: true });
  mkdirSync(join(e2eDir, '.auth'), { recursive: true });
  writeFileSync(join(e2eDir, '.auth', 'storageState.json'), JSON.stringify({
    origins: [{ origin: 'http://localhost:4200', localStorage: [{ name: 'token', value: 'secret-test-token' }] }],
  }));
  writeFileSync(join(projectsDir, 'sample', 'qa.config.json'), JSON.stringify({
    name: 'sample',
    root,
    rulesFiles: [],
    repos: { app: { path: root, graph: 'graph.json' } },
    app: { backendUrl: 'http://127.0.0.1:8000/api/', frontendUrl: 'http://localhost:4200' },
    e2e: { dir: e2eDir, envFile: '.env.e2e', storageState: '.auth/storageState.json' },
    checks: [],
    load: {
      local: { baseUrl: 'http://127.0.0.1:8000/api', maxVus: 20, maxDuration: '60s' },
      stage: { baseUrl: 'https://api-stage.example.com/api', maxVus: 5, maxDuration: '30s' },
      vars: {},
    },
    features: { billing: { aliases: [] } },
  }));
  return projectsDir;
}

function stageRun(flags) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-ld-'));
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ project: 'sample', feature: 'billing', startedAt: '2026-11-20T00:00:00Z', target: 'stage', flags, cwd: '/x' }));
  writeFileSync(join(dir, 'map.json'), JSON.stringify({ endpoints: [{ method: 'GET', path: '/a' }, { method: 'PUT', path: '/b' }] }));
  return dir;
}

test('stage load refuses to run without an explicit yes', async () => {
  process.env.QA_PROJECTS_DIR = setupSampleProject();
  try {
    const r = await runLoad(stageRun(['--target', 'stage']), {});
    assert.deepEqual([r.status, r.reason], ['error', 'stage load needs an explicit yes (--yes)']);
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('stage load never sends write endpoints, even with --load-writes and a yes', async () => {
  process.env.QA_PROJECTS_DIR = setupSampleProject();
  try {
    const r = await runLoad(stageRun(['--target', 'stage', '--load-writes']), { yes: true });
    assert.deepEqual([r.status, r.reason], ['error', 'write endpoints are never load tested on stage']);
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('stage plan can still be shown without a yes', async () => {
  process.env.QA_PROJECTS_DIR = setupSampleProject();
  try {
    const r = await runLoad(stageRun(['--target', 'stage']), { planOnly: true });
    assert.equal(r.target, 'stage');
    assert.equal(r.vus, 5);
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('planLoad skips paths that do not start with /', () => {
  const p = planLoad([{ method: 'GET', path: '@evil.com/x' }], {}, []);
  assert.deepEqual(p.skipped, [{ path: '@evil.com/x', reason: 'invalid path' }]);
});

// A fake `docker` on PATH records its args and exits 1 without writing a summary.
function localRunWithFakeDocker() {
  const dir = mkdtempSync(join(tmpdir(), 'qa-ld-'));
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ project: 'sample', feature: 'billing', startedAt: '2026-11-20T00:00:00Z', target: 'local', flags: [], cwd: '/x' }));
  writeFileSync(join(dir, 'map.json'), JSON.stringify({ endpoints: [{ method: 'GET', path: '/a' }] }));
  const bin = mkdtempSync(join(tmpdir(), 'qa-bin-'));
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" > "${bin}/args"\nexit 1\n`, { mode: 0o755 });
  return { dir, bin };
}

test('a failed k6 run is an error even when an old summary.json is left from an earlier run', async () => {
  const { dir, bin } = localRunWithFakeDocker();
  mkdirSync(join(dir, 'load'));
  writeFileSync(join(dir, 'load', 'summary.json'), JSON.stringify({ metrics: {} }));
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  process.env.QA_PROJECTS_DIR = setupSampleProject();
  try {
    const r = await runLoad(dir, {});
    assert.equal(r.status, 'error');
    const script = readFileSync(join(dir, 'load', 'script.js'), 'utf8');
    assert.ok(!script.includes('secret-test-token'), 'token must not be written into script.js');
    const args = readFileSync(join(bin, 'args'), 'utf8');
    assert.ok(args.includes('-e QA_TOKEN'), args);
    assert.ok(!args.includes('secret-test-token'), 'token must not appear in docker argv');
  } finally {
    process.env.PATH = path;
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('a relative runDir still mounts an absolute folder into docker', async () => {
  const { dir, bin } = localRunWithFakeDocker();
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  process.env.QA_PROJECTS_DIR = setupSampleProject();
  try {
    await runLoad(relative(process.cwd(), dir), {});
    const vol = readFileSync(join(bin, 'args'), 'utf8').match(/-v (\S+):\/s/)[1];
    assert.ok(isAbsolute(vol), vol);
  } finally {
    process.env.PATH = path;
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('an endpoint that got no requests has no numbers, not zeros', () => {
  const data = { metrics: {
    'http_req_duration{name:/a}': { values: { 'p(50)': 0, 'p(95)': 0, 'p(99)': 0 } },
    'http_req_failed{name:/a}': { values: { rate: 0 } },
    'http_reqs{name:/a}': { values: { count: 0, rate: 0 } },
  } };
  const [e] = summarise(data, [{ method: 'GET', path: '/a' }]);
  assert.deepEqual([e.p50, e.p95, e.p99, e.errRate, e.rps, e.requests], [null, null, null, null, null, 0]);
});

test('rewriteLocalUrlForDocker rewrites 127.0.0.1 and localhost on macOS/Windows only', () => {
  assert.equal(rewriteLocalUrlForDocker('http://127.0.0.1:8000/api', 'linux'), 'http://127.0.0.1:8000/api');
  assert.equal(rewriteLocalUrlForDocker('http://127.0.0.1:8000/api', 'darwin'), 'http://host.docker.internal:8000/api');
  assert.equal(rewriteLocalUrlForDocker('http://localhost:8000/api', 'win32'), 'http://host.docker.internal:8000/api');
  assert.equal(rewriteLocalUrlForDocker('https://api-stage.example.com/api', 'win32'), 'https://api-stage.example.com/api');
});

test('dockerK6Args configures host network on Linux and omits uid/gid when unavailable', () => {
  const linuxArgs = dockerK6Args({ dir: '/x/load', target: 'local', platform: 'linux', uid: 1000, gid: 1000 });
  assert.ok(linuxArgs.includes('--network') && linuxArgs.includes('host'));
  assert.ok(linuxArgs.includes('--user') && linuxArgs.includes('1000:1000'));

  const winArgs = dockerK6Args({ dir: 'C:\\x\\load', target: 'local', platform: 'win32', uid: undefined, gid: undefined });
  assert.equal(winArgs.includes('--network'), false);
  assert.equal(winArgs.includes('--user'), false);
  assert.ok(winArgs.includes('C:\\x\\load:/s'));

  const macArgs = dockerK6Args({ dir: '/x/load', target: 'local', platform: 'darwin', uid: 501, gid: 20 });
  assert.equal(macArgs.includes('--network'), false);
  assert.ok(macArgs.includes('--user') && macArgs.includes('501:20'));
});

test('local load is skipped with a clear reason when no backend is configured', async () => {
  const projectsDir = setupSampleProject();
  const p = join(projectsDir, 'sample', 'qa.config.json');
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  delete cfg.app.backendUrl;
  writeFileSync(p, JSON.stringify(cfg));
  process.env.QA_PROJECTS_DIR = projectsDir;
  try {
    const dir = stageRun([]);
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ project: 'sample', feature: 'billing', startedAt: '2026-11-20T00:00:00Z', target: 'local', flags: [], cwd: '/x' }));
    const r = await runLoad(dir, {});
    assert.deepEqual([r.status, r.reason], ['skipped', 'no backend configured']);
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('a "local" target that points at a dev host needs a yes and never gets write endpoints', async () => {
  const projects = setupSampleProject();
  const f = join(projects, 'sample', 'qa.config.json');
  writeFileSync(f, readFileSync(f, 'utf8').replace('"baseUrl":"http://127.0.0.1:8000/api"', '"baseUrl":"https://shared-dev.example.com/api"'));
  process.env.QA_PROJECTS_DIR = projects;
  try {
    const dir = stageRun(['--target', 'local']);
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ project: 'sample', feature: 'billing', startedAt: '2026-11-20T00:00:00Z', target: 'local', flags: [], cwd: '/x' }));
    const r = await runLoad(dir, {});
    assert.equal(r.status, 'error');
    assert.match(r.reason, /shared server/);
    assert.equal((await runLoad(dir, { planOnly: true })).shared, true);
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('readToken falls back to a sessionStorage login', async () => {
  const fs = await import('node:fs');
  const { readToken } = await import('../bin/load.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'qa-tok-'));
  fs.writeFileSync(join(dir, 'storageState.json'), '{"origins":[]}');
  assert.equal(readToken(join(dir, 'storageState.json')), null);
  fs.writeFileSync(join(dir, 'sessionStorage.json'), '{"http://127.0.0.1":{"token":"abc"}}');
  assert.equal(readToken(join(dir, 'storageState.json')), 'abc');
});
