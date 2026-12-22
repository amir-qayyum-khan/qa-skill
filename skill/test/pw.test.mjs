import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { videoConfig, runPlaywright } from '../bin/pw.mjs';

test('the video config extends the project config and records every test', () => {
  const c = videoConfig('playwright.config.ts', { width: 1280, height: 720 });
  assert.match(c, /import base from ['"]\.\/playwright\.config['"]/);
  assert.match(c, /\.\.\.base\.use/);
  assert.match(c, /mode: 'on'/);
  assert.match(c, /width: 1280, height: 720/);
  // Recording costs time, so the time limit grows by half (Playwright's default is 30 s).
  assert.match(c, /timeout: Math\.round\(\(base\.timeout \?\? 30000\) \* 1\.5\)/);
});

function fakeProject(exitCode) {
  const root = mkdtempSync(join(tmpdir(), 'qa-pw-'));
  const e2e = join(root, 'e2e');
  const runDir = join(root, 'run');
  mkdirSync(e2e); mkdirSync(runDir);
  // A stand-in CLI that records its arguments and whether the video config existed while it ran.
  writeFileSync(join(e2e, 'cli.mjs'), `import { writeFileSync, existsSync } from 'node:fs';
const a = process.argv.slice(2); const i = a.indexOf('--config');
writeFileSync('seen.json', JSON.stringify({ args: a, configExisted: existsSync(a[i + 1]), json: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE }));
console.log('1 passed'); process.exit(${exitCode});`);
  const cfg = { e2e: { dir: e2e, cli: 'node cli.mjs' }, features: { heading: { specDir: 'specs/headings' } }, film: { height: 1080, width: 1920 } };
  return { e2e, runDir, cfg };
}

test('runPlaywright runs the feature specs with the video config, then deletes it', async () => {
  const { e2e, runDir, cfg } = fakeProject(0);
  const r = await runPlaywright(runDir, cfg, 'heading');
  const seen = JSON.parse(readFileSync(join(e2e, 'seen.json'), 'utf8'));
  assert.equal(seen.configExisted, true);
  assert.equal(seen.args[1], 'specs/headings/');
  assert.ok(seen.args.includes(`--output=${join(runDir, 'pw', 'artifacts')}`));
  assert.equal(seen.json, join(runDir, 'pw', 'results.json'));
  assert.deepEqual(readdirSync(e2e).filter((f) => f.includes('qa-video')), []);
  assert.match(readFileSync(join(runDir, 'pw', 'run.log'), 'utf8'), /1 passed/);
  assert.match(r.tail, /1 passed/);
});

test('the video config is deleted even when tests fail', async () => {
  const { e2e, runDir, cfg } = fakeProject(1);
  const r = await runPlaywright(runDir, cfg, 'heading');
  assert.equal(r.code, 1);
  assert.deepEqual(readdirSync(e2e).filter((f) => f.includes('qa-video')), []);
  assert.ok(existsSync(join(runDir, 'pw', 'run.log')));
});

test('a relative run folder still gets the results, not the e2e folder', async () => {
  const { e2e, runDir, cfg } = fakeProject(0);
  await runPlaywright(relative(process.cwd(), runDir), cfg, 'heading');
  const seen = JSON.parse(readFileSync(join(e2e, 'seen.json'), 'utf8'));
  assert.equal(seen.json, join(runDir, 'pw', 'results.json'));
  assert.ok(seen.args.includes(`--output=${join(runDir, 'pw', 'artifacts')}`));
});

test('a shared server needs a yes, and old results never survive a crashed run', async () => {
  const { e2e, runDir, cfg } = fakeProject(1);
  const shared = { ...cfg, app: { frontendUrl: 'https://dev.example.com' } };
  await assert.rejects(runPlaywright(runDir, shared, 'heading'), /shared server/);
  assert.equal(existsSync(join(e2e, 'seen.json')), false);
  mkdirSync(join(runDir, 'pw'), { recursive: true });
  writeFileSync(join(runDir, 'pw', 'results.json'), '{}');
  await runPlaywright(runDir, shared, 'heading', { yes: true });
  assert.equal(existsSync(join(runDir, 'pw', 'results.json')), false);
});

test('the video config overrides video on every entry in base.projects while preserving project use options', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-pw-proj-'));
  writeFileSync(join(dir, 'playwright.config.mjs'), `export default {
    timeout: 20000,
    use: { baseURL: 'http://localhost:4200' },
    projects: [{ name: 'chromium', use: { video: 'retain-on-failure', viewport: { width: 800, height: 600 } } }],
  };\n`);
  const generated = videoConfig('playwright.config.mjs', { width: 1280, height: 720 }).replace('./playwright.config', './playwright.config.mjs');
  const genPath = join(dir, 'qa-video.mjs');
  writeFileSync(genPath, generated);
  const { default: merged } = await import(pathToFileURL(genPath).href);
  assert.equal(merged.timeout, 30000);
  assert.deepEqual(merged.use.video, { mode: 'on', size: { width: 1280, height: 720 } });
  assert.equal(merged.use.baseURL, 'http://localhost:4200');
  assert.deepEqual(merged.projects[0].use.video, { mode: 'on', size: { width: 1280, height: 720 } });
  assert.deepEqual(merged.projects[0].use.viewport, { width: 800, height: 600 });
});

test('with videos off the config records screenshots and no video, on top-level use and every project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-pw-off-'));
  writeFileSync(join(dir, 'playwright.config.mjs'), `export default { timeout: 20000, use: { video: 'on' }, projects: [{ name: 'c', use: { video: 'on', viewport: { width: 800, height: 600 } } }] };`);
  const gen = videoConfig('playwright.config.mjs', { width: 1280, height: 720 }, false).replace('./playwright.config', './playwright.config.mjs');
  assert.doesNotMatch(gen, /1\.5/);
  writeFileSync(join(dir, 'qa-off.mjs'), gen);
  const { default: merged } = await import(pathToFileURL(join(dir, 'qa-off.mjs')).href);
  assert.equal(merged.timeout, 20000);
  assert.deepEqual([merged.use.video, merged.use.screenshot], ['off', 'on']);
  assert.deepEqual([merged.projects[0].use.video, merged.projects[0].use.screenshot], ['off', 'on']);
  assert.deepEqual(merged.projects[0].use.viewport, { width: 800, height: 600 });
});
