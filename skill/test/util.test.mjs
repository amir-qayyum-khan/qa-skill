import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveProject, esc, runCmd, toPosix, stripRepoPrefix, buildSpawnSpec, resolveBin, quoteCmdArg, isLocalUrl, sharedServer } from '../lib/util.mjs';

const FIXTURE_PROJECTS = fileURLToPath(new URL('./fixtures/projects', import.meta.url));

test('resolveProject finds sample from a nested directory', () => {
  process.env.QA_PROJECTS_DIR = FIXTURE_PROJECTS;
  try {
    assert.equal(resolveProject('/tmp/qa-sample/frontend/e2e'), 'sample');
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('resolveProject throws for a directory no project owns', () => {
  assert.throws(() => resolveProject('/tmp'), /No qa project/);
});

test('loadConfig names the missing required field', () => {
  process.env.QA_PROJECTS_DIR = FIXTURE_PROJECTS;
  try {
    assert.throws(() => loadConfig('demo'), { message: 'qa.config: missing features' });
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('loadConfig expands <root> in the sample config', () => {
  process.env.QA_PROJECTS_DIR = FIXTURE_PROJECTS;
  try {
    const cfg = loadConfig('sample');
    assert.equal(cfg.repos.frontend.path, '/tmp/qa-sample/frontend');
    assert.ok(!JSON.stringify(cfg).includes('<root>'));
  } finally {
    delete process.env.QA_PROJECTS_DIR;
  }
});

test('loadConfig safely expands env vars with quotes, backslashes, and newlines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-proj-'));
  const appRoot = join(dir, 'app');
  mkdirSync(join(dir, 'proj'), { recursive: true });
  mkdirSync(join(appRoot, 'e2e'), { recursive: true });
  writeFileSync(join(appRoot, 'e2e', '.env.e2e'), 'SPECIAL_VAL=\'a\\"b\\\\c\'\n');
  writeFileSync(join(dir, 'proj', 'qa.config.json'), JSON.stringify({
    name: 'proj',
    root: appRoot,
    rulesFiles: [],
    repos: { app: { path: '<root>' } },
    app: { backendUrl: 'http://127.0.0.1:8000', frontendUrl: 'http://127.0.0.1:4200' },
    e2e: { dir: '<root>/e2e', envFile: '.env.e2e' },
    checks: [],
    load: { vars: { special: '${SPECIAL_VAL}', multi: '${MULTI_VAL}' } },
    features: { checkout: { aliases: [] } },
  }));
  process.env.QA_PROJECTS_DIR = dir;
  process.env.MULTI_VAL = 'line1\nline2\\end"quote';
  try {
    const cfg = loadConfig('proj');
    assert.equal(cfg.load.vars.special, 'a\\"b\\\\c');
    assert.equal(cfg.load.vars.multi, 'line1\nline2\\end"quote');
  } finally {
    delete process.env.QA_PROJECTS_DIR;
    delete process.env.MULTI_VAL;
  }
});

test('esc escapes the five HTML characters', () => {
  assert.equal(esc('<script>&"\''), '&lt;script&gt;&amp;&quot;&#39;');
});

test('runCmd reports a missing binary instead of throwing', async () => {
  const r = await runCmd(['nonexistent-bin-xyz']);
  assert.ok(r.spawnError);
  assert.equal(r.code, null);
});

test('runCmd kills a command that runs past its timeout', async () => {
  const r = await runCmd([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 200 });
  assert.equal(r.timedOut, true);
});

test('isMain is false for a module imported by a test', async () => {
  const { isMain } = await import('../lib/util.mjs');
  assert.equal(isMain(import.meta.url.replace('util.test', 'other')), false);
});

test('runCmd timeout also stops grandchildren that hold the output open', async () => {
  const t0 = Date.now();
  const script = 'const { spawn } = require("child_process"); spawn(process.execPath, ["-e", "setTimeout(()=>{}, 6000)"], { stdio: "inherit" }); setTimeout(()=>{}, 6000);';
  const r = await runCmd([process.execPath, '-e', script], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test('toPosix and stripRepoPrefix normalize slashes and handle Windows drive case', () => {
  assert.equal(toPosix('src\\app\\foo.ts'), 'src/app/foo.ts');
  assert.equal(stripRepoPrefix('/repo/src/a.ts', '/repo', 'linux'), 'src/a.ts');
  assert.equal(stripRepoPrefix('./src/a.ts', '/repo', 'linux'), 'src/a.ts');
  assert.equal(stripRepoPrefix('c:\\Repo\\src\\a.ts', 'C:\\repo', 'win32'), 'src/a.ts');
  assert.equal(stripRepoPrefix('D:\\Other\\src\\a.ts', 'C:\\repo', 'win32'), 'D:/Other/src/a.ts');
});

test('buildSpawnSpec resolves .cmd/.bat shims on win32 and keeps shell false on POSIX', () => {
  const posix = buildSpawnSpec(['npx', 'playwright', 'test'], { platform: 'linux' });
  assert.deepEqual(posix, { bin: 'npx', args: ['playwright', 'test'], shell: false, detached: true, windowsVerbatimArguments: false });

  const binDir = mkdtempSync(join(tmpdir(), 'qa-winbin-'));
  writeFileSync(join(binDir, 'npx.cmd'), '@echo off\r\n');
  writeFileSync(join(binDir, 'git.exe'), '');

  const env = { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const cmdSpec = buildSpawnSpec(['npx', 'eslint'], { platform: 'win32', env });
  assert.equal(cmdSpec.bin, 'cmd.exe');
  assert.deepEqual(cmdSpec.args, ['/d', '/s', '/c', `"${`"${join(binDir, 'npx.cmd')}" eslint`}"`]);
  assert.equal(cmdSpec.shell, false);
  assert.equal(cmdSpec.detached, false);
  assert.equal(cmdSpec.windowsVerbatimArguments, true);

  const exeSpec = buildSpawnSpec(['git', 'status'], { platform: 'win32', env });
  assert.equal(exeSpec.bin, join(binDir, 'git.exe'));
  assert.deepEqual(exeSpec.args, ['status']);
  assert.equal(exeSpec.shell, false);
  assert.equal(exeSpec.detached, false);
  assert.equal(exeSpec.windowsVerbatimArguments, false);
});

test('buildSpawnSpec quotes Windows .cmd paths with spaces and JS metacharacters', () => {
  const base = mkdtempSync(join(tmpdir(), 'qa-winspace-'));
  const spaceDir = join(base, 'Program Files', 'nodejs');
  mkdirSync(spaceDir, { recursive: true });
  const npxCmd = join(spaceDir, 'npx.cmd');
  writeFileSync(npxCmd, '@echo off\r\n');

  const jsArg = '(() => { return "ok & 100%"; })()';
  const spec = buildSpawnSpec(['npx', 'eval', jsArg], { platform: 'win32', env: { PATH: spaceDir, PATHEXT: '.CMD' } });
  assert.equal(spec.bin, 'cmd.exe');
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.ok(spec.args[3].startsWith(`""${npxCmd}" eval `));
  assert.equal(quoteCmdArg('simple-arg.txt'), 'simple-arg.txt');
  const quoted = quoteCmdArg(jsArg);
  assert.ok(quoted.includes('^(') && quoted.includes('^&') && quoted.includes('^%'));
});

test('buildSpawnSpec falls back to powershell.exe for .ps1-only binaries on win32', () => {
  const binDir = mkdtempSync(join(tmpdir(), 'qa-winps1-'));
  const ps1 = join(binDir, 'agent-browser.ps1');
  writeFileSync(ps1, 'Write-Output "ok"\r\n');
  const spec = buildSpawnSpec(['agent-browser', '--session', 's1', 'eval', '1+1'], { platform: 'win32', env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } });
  assert.equal(spec.bin, 'powershell.exe');
  assert.deepEqual(spec.args, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '--session', 's1', 'eval', '1+1']);
  assert.equal(spec.shell, false);
  assert.equal(spec.windowsVerbatimArguments, false);
});

test('resolveBin finds executables on POSIX and win32 and returns null when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-bin-'));
  writeFileSync(join(dir, 'tool'), '#!/bin/sh\n');
  writeFileSync(join(dir, 'win-tool.exe'), '');
  writeFileSync(join(dir, 'shim.cmd'), '');
  writeFileSync(join(dir, 'script.ps1'), '');

  assert.equal(resolveBin('tool', { platform: 'linux', env: { PATH: dir } }), join(dir, 'tool'));
  assert.equal(resolveBin('missing-xyz', { platform: 'linux', env: { PATH: dir } }), null);
  assert.equal(resolveBin('win-tool', { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE;.CMD' } }), join(dir, 'win-tool.exe'));
  assert.equal(resolveBin('shim', { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE;.CMD' } }), join(dir, 'shim.cmd'));
  assert.equal(resolveBin('script', { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE;.CMD' } }), join(dir, 'script.ps1'));
  assert.equal(resolveBin('missing-xyz', { platform: 'win32', env: { PATH: dir } }), null);
});

test('loadConfig requires at least one of frontendUrl or backendUrl', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-app-req-'));
  const write = (app) => {
    mkdirSync(join(root, 'p'), { recursive: true });
    writeFileSync(join(root, 'p', 'qa.config.json'), JSON.stringify({
      name: 'p', root, rulesFiles: [], repos: {}, app, e2e: { dir: root, envFile: '.env.e2e' }, checks: [], load: {}, features: {},
    }));
  };
  process.env.QA_PROJECTS_DIR = root;
  try {
    write({ frontendUrl: 'http://127.0.0.1:4200' });
    assert.equal(loadConfig('p').app.frontendUrl, 'http://127.0.0.1:4200');
    write({ backendUrl: 'http://127.0.0.1:8000' });
    assert.equal(loadConfig('p').app.backendUrl, 'http://127.0.0.1:8000');
    write({ frontendUrl: '${NOPE_URL}', backendUrl: '' });
    assert.throws(() => loadConfig('p'), /at least one of app.frontendUrl or app.backendUrl/);
    write({});
    assert.throws(() => loadConfig('p'), /at least one of app.frontendUrl or app.backendUrl/);
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('resolveBin prefers name.cmd over npm\'s extensionless shell shim on Windows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-shim-'));
  writeFileSync(join(dir, 'agent-browser'), '#!/bin/sh');
  writeFileSync(join(dir, 'agent-browser.cmd'), '@echo off');
  assert.equal(resolveBin('agent-browser', { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE;.CMD' } }), join(dir, 'agent-browser.cmd'));
});

test('isLocalUrl is true only for this machine', () => {
  for (const u of ['http://127.0.0.1:8000/api', 'http://localhost:4200', 'http://[::1]:3000', 'http://app.localhost']) assert.equal(isLocalUrl(u), true, u);
  for (const u of ['https://shared-dev.example.com/api/', 'http://10.0.0.5', 'not a url', '']) assert.equal(isLocalUrl(u), false, u);
});

test('resolveProject picks the deepest project and names a broken config', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { resolveProject } = await import('../lib/util.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-res-'));
  const root = path.join(dir, 'mono');
  const add = (name, text) => { fs.mkdirSync(path.join(dir, 'projects', name), { recursive: true }); fs.writeFileSync(path.join(dir, 'projects', name, 'qa.config.json'), text); };
  const cfg = (r) => JSON.stringify({ name: 'x', root: r, rulesFiles: [], repos: {}, app: { frontendUrl: 'http://127.0.0.1:1' }, e2e: { dir: r, envFile: '.env' }, checks: [], load: {}, features: {} });
  const before = process.env.QA_PROJECTS_DIR;
  process.env.QA_PROJECTS_DIR = path.join(dir, 'projects');
  try {
    assert.throws(() => resolveProject(root), /^Error: No qa project/);
    add('aaa', cfg(root));
    add('app', cfg(path.join(root, 'app')));
    add('bad', '{,}');
    assert.equal(resolveProject(path.join(root, 'app')), 'app');
    assert.throws(() => resolveProject(path.join(dir, 'other')), /^Error: Broken qa\.config\.json.*bad:/);
  } finally {
    if (before === undefined) delete process.env.QA_PROJECTS_DIR; else process.env.QA_PROJECTS_DIR = before;
  }
});

test('an export line in the env file still trips the shared-server guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-env-'));
  writeFileSync(join(dir, '.env.e2e'), 'export E2E_BASE_URL=https://stage.example.com # stage\n');
  assert.equal(sharedServer({ app: { frontendUrl: 'http://localhost:4200' }, e2e: { dir, envFile: '.env.e2e' } }), true);
});
