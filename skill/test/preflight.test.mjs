import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { authState, checkApp, checkUrl, graphState, ensureEnvE2e, checkVideoTools } from '../bin/preflight.mjs';

test('checkUrl is true when anything answers', async () => {
  const srv = createServer((_, res) => res.writeHead(404).end()).listen(0);
  await new Promise((r) => srv.once('listening', r));
  try {
    assert.equal(await checkUrl(`http://127.0.0.1:${srv.address().port}/`), true);
  } finally { srv.close(); }
});

test('checkUrl is false on a closed port', async () => {
  assert.equal(await checkUrl('http://127.0.0.1:1/', 500), false);
});

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'qa-pf-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(dir, 'a.txt'), '1');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  return { dir, head: git('rev-parse', 'HEAD') };
}

test('graphState is stale when the graph was built at another commit', async () => {
  const { dir } = tempRepo();
  mkdirSync(join(dir, 'g'));
  writeFileSync(join(dir, 'g/graph.json'), JSON.stringify({ built_at_commit: 'deadbeef' }));
  assert.equal((await graphState(dir, 'g/graph.json')).stale, true);
});

test('graphState is fresh when the graph matches HEAD', async () => {
  const { dir, head } = tempRepo();
  mkdirSync(join(dir, 'g'));
  writeFileSync(join(dir, 'g/graph.json'), JSON.stringify({ built_at_commit: head }));
  assert.deepEqual(await graphState(dir, 'g/graph.json'), { builtAt: head, head, stale: false });
});

test('graphState is stale when the graph file is missing', async () => {
  const { dir } = tempRepo();
  assert.equal((await graphState(dir, 'nope.json')).stale, true);
});

test('ensureEnvE2e copies the example when the env file is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-env-'));
  writeFileSync(join(dir, '.env.e2e.example'), 'E2E_ORG_ID=426\n');
  assert.equal(ensureEnvE2e(dir, '.env.e2e', '.env.e2e.example'), 'created');
  assert.equal(readFileSync(join(dir, '.env.e2e'), 'utf8'), 'E2E_ORG_ID=426\n');
  assert.equal(ensureEnvE2e(dir, '.env.e2e', '.env.e2e.example'), 'present');
});

test('ensureEnvE2e reports a missing example', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-env-'));
  assert.equal(ensureEnvE2e(dir, '.env.e2e', '.env.e2e.example'), 'missing-example');
  assert.equal(existsSync(join(dir, '.env.e2e')), false);
});

test('checkVideoTools detects missing and present video tools across platforms', () => {
  assert.deepEqual(checkVideoTools({ platform: 'linux', env: { PATH: '' } }), { agentBrowser: false, ffmpeg: false, ffprobe: false });

  const binDir = mkdtempSync(join(tmpdir(), 'qa-tools-'));
  writeFileSync(join(binDir, 'agent-browser.ps1'), '');
  writeFileSync(join(binDir, 'ffmpeg.exe'), '');
  assert.deepEqual(
    checkVideoTools({ platform: 'win32', env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
    { agentBrowser: true, ffmpeg: true, ffprobe: false },
  );
});

test('checkApp only checks configured URLs; an unset side is null, not down', async () => {
  const srv = createServer((_, res) => res.writeHead(200).end()).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  try {
    assert.deepEqual(await checkApp({ frontendUrl: url }), { backend: null, frontend: { url, up: true } });
    assert.deepEqual(await checkApp({ backendUrl: url, frontendUrl: '' }), { backend: { url, up: true }, frontend: null });
    const both = await checkApp({ backendUrl: 'http://127.0.0.1:1/', frontendUrl: url }, 500);
    assert.equal(both.backend.up, false);
    assert.equal(both.frontend.up, true);
  } finally { srv.close(); }
});

test('authState tells missing, empty and signed-in storage states apart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-auth-'));
  mkdirSync(join(dir, '.auth'));
  const f = '.auth/storageState.json';
  assert.equal(authState(dir, f), 'missing');
  writeFileSync(join(dir, f), JSON.stringify({ cookies: [], origins: [] }));
  assert.equal(authState(dir, f), 'empty');
  writeFileSync(join(dir, f), JSON.stringify({ cookies: [], origins: [{ origin: 'http://x', localStorage: [] }] }));
  assert.equal(authState(dir, f), 'empty');
  writeFileSync(join(dir, f), JSON.stringify({ cookies: [], origins: [{ origin: 'http://x', localStorage: [{ name: 't', value: '1' }] }] }));
  assert.equal(authState(dir, f), 'ok');
  writeFileSync(join(dir, f), JSON.stringify({ cookies: [{ name: 's', value: '1' }], origins: [] }));
  assert.equal(authState(dir, f), 'ok');
});

test('authState counts a saved sessionStorage login as signed in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-auth-ss-'));
  mkdirSync(join(dir, '.auth'));
  const f = '.auth/storageState.json';
  writeFileSync(join(dir, f), JSON.stringify({ cookies: [], origins: [] }));
  writeFileSync(join(dir, '.auth/sessionStorage.json'), '{}');
  assert.equal(authState(dir, f), 'empty');
  writeFileSync(join(dir, '.auth/sessionStorage.json'), JSON.stringify({ 'http://x': { samluser: '{"UserSessionKey":"k"}' } }));
  assert.equal(authState(dir, f), 'ok');
});

test('playwrightState says missing when @playwright/test cannot be resolved from the e2e folder', async () => {
  const { playwrightState } = await import('../bin/preflight.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'qa-pwstate-'));
  assert.equal(playwrightState(dir), 'missing');
  mkdirSync(join(dir, 'node_modules/@playwright/test'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/@playwright/test/package.json'), '{"name":"@playwright/test"}');
  assert.equal(playwrightState(dir), 'ok');
});
