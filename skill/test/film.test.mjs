import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { captionJs, planFilm, freshState, collectFilm, markFilm, sessionJs, appUrl, filmStep } from '../bin/film.mjs';
import { readJson } from '../lib/util.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('a local config is still shared when the login opens another server', () => {
  const before = process.env.E2E_BASE_URL;
  process.env.E2E_BASE_URL = 'https://dev.shared.example.com';
  try {
    const cfg = { app: { frontendUrl: 'http://localhost:4200' } };
    assert.equal(planFilm([], cfg).shared, true);
    assert.equal(planFilm([], { app: { ...cfg.app, testEnv: true } }).shared, false);
  } finally {
    if (before === undefined) delete process.env.E2E_BASE_URL; else process.env.E2E_BASE_URL = before;
  }
});

test('the caption script is valid JavaScript for any step text', () => {
  for (const t of ['Click "Done"', "it's `x`\nnext", '</script><b>', '']) {
    const js = captionJs(t);
    assert.doesNotThrow(() => new Function(js), t);
    assert.ok(js.includes(JSON.stringify(t)));
    assert.doesNotMatch(js, /[\r\n]/, 'captionJs must be a single line for Windows .cmd/.ps1 safety');
  }
});

test('planFilm takes only manual cases, makes safe file names and defaults to 720p', () => {
  const cases = [{ id: 'H-01', type: 'auto' }, { id: 'H 05/x', title: 'Rename', type: 'manual', steps: ['a'] }, null];
  const p = planFilm(cases, {});
  assert.deepEqual([p.width, p.height], [1280, 720]);
  assert.deepEqual(p.items, [{ id: 'H 05/x', title: 'Rename', session: 'film-H-05-x', video: 'videos/H-05-x.mp4' }]);
  assert.equal(planFilm(cases, { film: { width: 1920, height: 1080 } }).height, 1080);
});

test('freshState marks the session active now and leaves the input alone', () => {
  const s = { cookies: [], origins: [{ origin: 'http://x', localStorage: [{ name: 'lastActivity', value: '1' }, { name: 'token', value: 't' }] }] };
  const out = freshState(s, 42);
  assert.equal(out.origins[0].localStorage[0].value, '42');
  assert.equal(out.origins[0].localStorage[1].value, 't');
  assert.equal(s.origins[0].localStorage[0].value, '1');
});

function filmRun() {
  const dir = mkdtempSync(join(tmpdir(), 'qa-film-'));
  mkdirSync(join(dir, 'videos'));
  writeFileSync(join(dir, 'videos', 'plan.json'), JSON.stringify({ width: 1280, height: 720, items: [
    { id: 'A', session: 'film-A', video: 'videos/A.mp4' }, { id: 'B', session: 'film-B', video: 'videos/B.mp4' }] }));
  writeFileSync(join(dir, 'videos', '.state.json'), '{}');
  return dir;
}

test('collect reports a missing video and removes the saved login', () => {
  const dir = filmRun();
  const r = collectFilm(dir);
  assert.deepEqual(r.items.map((i) => i.status), ['missing', 'missing']);
  assert.ok(!existsSync(join(dir, 'videos', '.state.json')));
  assert.deepEqual(readJson(join(dir, 'videos', 'index.json')).items.length, 2);
});

test('collect scales a video to 720p and keeps the agent\'s partial status', { skip: !hasFfmpeg }, () => {
  const dir = filmRun();
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', join(dir, 'videos', 'A.mp4')]);
  writeFileSync(join(dir, 'videos', 'A.json'), JSON.stringify({ status: 'partial', stoppedAt: 3, note: 'Done button missing' }));
  const a = collectFilm(dir).items[0];
  assert.deepEqual([a.status, a.stoppedAt, a.note], ['partial', 3, 'Done button missing']);
  assert.deepEqual([a.files[0].href, a.files[0].height], ['videos/A.mp4', 720]);
});

test('collect lists both recordings of a two-browser case', { skip: !hasFfmpeg }, () => {
  const dir = filmRun();
  for (const f of ['A-a.mp4', 'A-b.mp4']) spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', join(dir, 'videos', f)]);
  writeFileSync(join(dir, 'videos', 'A.json'), JSON.stringify({ status: 'done', files: ['A-a.mp4', 'A-b.mp4'] }));
  const a = collectFilm(dir).items[0];
  assert.equal(a.status, 'done');
  assert.deepEqual(a.files.map((f) => f.href), ['videos/A-a.mp4', 'videos/A-b.mp4']);
});

test('collect refuses file names that leave the videos folder', () => {
  const dir = filmRun();
  writeFileSync(join(dir, 'videos', 'A.json'), JSON.stringify({ status: 'done', files: ['../../etc/passwd'] }));
  assert.equal(collectFilm(dir).items[0].status, 'missing');
});

test('an unreadable status file is not reported as done', { skip: !hasFfmpeg }, () => {
  const dir = filmRun();
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', join(dir, 'videos', 'A.mp4')]);
  writeFileSync(join(dir, 'videos', 'A.json'), '{"status": "partial", "note": "error "x" shown"}');
  const a = collectFilm(dir).items[0];
  assert.equal(a.status, 'partial');
  assert.match(a.note, /could not be read/);
});

test('markFilm writes a status collect can read, quotes and all', { skip: !hasFfmpeg }, () => {
  const dir = filmRun();
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', join(dir, 'videos', 'A.mp4')]);
  markFilm(dir, 'A', 'partial', '13', 'The error "Heading name is required" showed');
  const a = collectFilm(dir).items[0];
  assert.deepEqual([a.status, a.stoppedAt, a.note], ['partial', 13, 'The error "Heading name is required" showed']);
  assert.throws(() => markFilm(dir, '../x', 'done'));
  assert.throws(() => markFilm(dir, 'A', 'great'));
});

test('collect finds the two browser recordings without a files list', { skip: !hasFfmpeg }, () => {
  const dir = filmRun();
  for (const f of ['A-a.mp4', 'A-b.mp4']) spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', join(dir, 'videos', f)]);
  markFilm(dir, 'A', 'done');
  assert.deepEqual(collectFilm(dir).items[0].files.map((f) => f.href), ['videos/A-a.mp4', 'videos/A-b.mp4']);
});

test('collect attaches non-empty videos and records a warning when ffprobe/ffmpeg are missing', () => {
  const dir = filmRun();
  writeFileSync(join(dir, 'videos', 'A.mp4'), 'fake-mp4-bytes');
  writeFileSync(join(dir, 'videos', 'B.mp4'), '');
  markFilm(dir, 'A', 'done');
  markFilm(dir, 'B', 'partial'); // an empty file: mark done would be refused
  const res = collectFilm(dir, { env: { PATH: '' } });
  assert.equal(res.items[0].status, 'done');
  assert.deepEqual(res.items[0].files, [{ href: 'videos/A.mp4', width: 1280, height: 720, duration: null }]);
  assert.equal(res.items[1].status, 'missing');
  assert.deepEqual(res.items[1].files, []);
  assert.match(res.warning ?? '', /ffprobe|ffmpeg/i);
  assert.equal(readJson(join(dir, 'videos', 'index.json')).warning, res.warning);
});

test('film.video:false plans images mode; collect gathers step screenshots in step order', () => {
  assert.equal(planFilm([], {}).mode, 'video');
  assert.equal(planFilm([], { film: { video: false } }).mode, 'images');
  const dir = mkdtempSync(join(tmpdir(), 'qa-film-img-'));
  mkdirSync(join(dir, 'videos'));
  writeFileSync(join(dir, 'videos', 'plan.json'), JSON.stringify({ width: 1280, height: 720, mode: 'images', items: [
    { id: 'A', session: 'film-A', video: 'videos/A.mp4' }, { id: 'B', session: 'film-B', video: 'videos/B.mp4' }] }));
  for (const n of [10, 2, 0]) writeFileSync(join(dir, 'videos', `A-step-${n}.png`), 'x');
  writeFileSync(join(dir, 'videos', 'A-step-x.png'), 'x');
  markFilm(dir, 'A', 'partial', '2', 'stopped');
  const r = collectFilm(dir);
  assert.deepEqual(r.items[0].images.map((i) => i.step), [0, 2, 10]);
  assert.equal(r.items[0].status, 'partial');
  assert.equal(r.items[1].status, 'missing');
  assert.equal(r.warning, undefined);
});

test('the session script restores only this origin, only missing keys, and is valid JavaScript', () => {
  const js = sessionJs({ 'http://a.test': { samluser: '{"k":"v\'q"}' } });
  const run = (origin, store) => new Function('location', 'sessionStorage', 'setTimeout', `return ${js}`)({ origin, reload() {} }, store, () => {});
  const store = new Map();
  const ss = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(run('http://b.test', ss), 'none');
  assert.equal(run('http://a.test', ss), 'restored 1');
  assert.equal(store.get('samluser'), '{"k":"v\'q"}');
  assert.equal(run('http://a.test', ss), 'restored 0');
});

test('mark done is refused when the video was never recorded, and planFilm flags shared servers', () => {
  const dir = filmRun();
  assert.throws(() => markFilm(dir, 'A', 'done'), /recording failed/);
  markFilm(dir, 'A', 'partial', '2', 'ok');
  writeFileSync(join(dir, 'videos', 'A.mp4'), 'x');
  markFilm(dir, 'A', 'done');
  assert.equal(planFilm([], { app: { frontendUrl: 'http://127.0.0.1:8080', backendUrl: 'https://shared-dev.example.com/api/' } }).shared, true);
  assert.equal(planFilm([], { app: { frontendUrl: 'http://127.0.0.1:8080', backendUrl: 'http://localhost:8000/api/' } }).shared, false);
});

test('prepareFilm skips cases that already have a good recording unless --all, and honours ids', async () => {
  const { prepareFilm } = await import('../bin/film.mjs');
  const root = mkdtempSync(join(tmpdir(), 'qa-prep-'));
  const projects = join(root, 'projects');
  const e2e = join(root, 'e2e');
  mkdirSync(join(projects, 'p'), { recursive: true });
  mkdirSync(join(e2e, '.auth'), { recursive: true });
  writeFileSync(join(e2e, 'cli.mjs'), `import {mkdirSync,writeFileSync} from 'node:fs'; mkdirSync('.auth',{recursive:true}); writeFileSync('.auth/storageState.json', JSON.stringify({origins:[{origin:'http://x',localStorage:[]}]}));`);
  writeFileSync(join(projects, 'p', 'qa.config.json'), JSON.stringify({ name: 'p', root, rulesFiles: [], repos: {}, app: { frontendUrl: 'http://127.0.0.1:1' }, e2e: { dir: e2e, cli: 'node cli.mjs', envFile: '.env.e2e', storageState: '.auth/storageState.json' }, checks: [], load: {}, features: {} }));
  process.env.QA_PROJECTS_DIR = projects;
  try {
    const dir = join(root, 'run');
    mkdirSync(join(dir, 'videos'), { recursive: true });
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ project: 'p' }));
    writeFileSync(join(dir, 'cases.json'), JSON.stringify([{ id: 'A', type: 'manual' }, { id: 'B', type: 'manual' }, { id: 'C', type: 'manual' }]));
    writeFileSync(join(dir, 'videos', 'index.json'), JSON.stringify({ items: [{ id: 'A', status: 'done', files: [{ href: 'videos/A.mp4' }] }, { id: 'B', status: 'partial', files: [{ href: 'videos/B.mp4' }] }] }));
    const skips = (p) => p.items.filter((i) => i.skip).map((i) => i.id);
    assert.deepEqual(skips((await prepareFilm(dir)).plan), ['A']);
    assert.deepEqual(skips((await prepareFilm(dir, { all: true })).plan), []);
    assert.deepEqual(skips((await prepareFilm(dir, { ids: ['C'] })).plan), ['A', 'B']);
    writeFileSync(join(dir, 'videos', 'index.json'), JSON.stringify({ items: ['A', 'B', 'C'].map((id) => ({ id, status: 'done', files: [{}] })) }));
    assert.equal((await prepareFilm(dir)).baseUrl, '', 'nothing to film: no login');
  } finally { delete process.env.QA_PROJECTS_DIR; }
});

test('planFilm: app.testEnv turns the shared-server guard off, and useImages flips the plan', async () => {
  const cfg = { app: { frontendUrl: 'http://127.0.0.1:8080', backendUrl: 'https://dev.example.com/api/' } };
  assert.equal(planFilm([], cfg).shared, true);
  assert.equal(planFilm([], { app: { ...cfg.app, testEnv: true } }).shared, false);
  const { useImages } = await import('../bin/film.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'qa-img-'));
  mkdirSync(join(dir, 'videos'));
  writeFileSync(join(dir, 'videos', 'plan.json'), JSON.stringify({ mode: 'video', items: [] }));
  assert.equal(useImages(dir).mode, 'images');
  assert.equal(readJson(join(dir, 'videos', 'plan.json')).mode, 'images');
});

test('film opens the loopback name the login was saved under', () => {
  assert.equal(appUrl('http://127.0.0.1:4200', ['http://localhost:4200']), 'http://localhost:4200');
  assert.equal(appUrl('http://localhost:4200', ['https://sso.example.com', 'http://localhost:4200']), 'http://localhost:4200');
  assert.equal(appUrl('http://127.0.0.1:4200', ['http://localhost:9000']), 'http://127.0.0.1:4200');
  assert.equal(appUrl('https://app.example.com', ['https://sso.example.com']), 'https://app.example.com');
  assert.equal(appUrl('', ['http://localhost:1']), 'http://localhost:1');
});

function recorder(status = 0) {
  const calls = [];
  const run = (cmd) => { calls.push(cmd.slice(3)); return { status, stdout: cmd[3] === 'snapshot' ? 'button @e1' : '', stderr: 'no browser' }; };
  return { calls, run };
}
const names = (calls) => calls.map((c) => c[0] === 'eval' ? 'eval' : c.join(' '));

test('before captions, waits and returns the snapshot', () => {
  const r = recorder();
  assert.equal(filmStep('s', 'before', 'Step 1/2: go', r.run), 'button @e1');
  assert.deepEqual(names(r.calls), ['eval', 'wait 600', 'snapshot -i']);
});

test('after waits, and captions only when given text', () => {
  const plain = recorder();
  filmStep('s', 'after', undefined, plain.run);
  assert.deepEqual(names(plain.calls), ['wait 800']);
  const captioned = recorder();
  filmStep('s', 'after', 'Should see: x', captioned.run);
  assert.deepEqual(names(captioned.calls), ['wait 800', 'eval', 'wait 1500']);
});

test('the first failing agent-browser command stops the batch', () => {
  const r = recorder(1);
  assert.throws(() => filmStep('s', 'before', 'x', r.run), /no browser/);
  assert.equal(r.calls.length, 1);
});
