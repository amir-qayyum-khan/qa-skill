// Step 5: run the feature's Playwright specs with a video of every test (the project config keeps video only on failure).
// Usage: node pw.mjs <runDir> [--yes]   (--yes = the user approved running the specs against a shared server)
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { playwrightCli } from './preflight.mjs';
import { loadConfig, runCmd, readJson, isMain, sharedServer } from '../lib/util.mjs';

const VIDEO_CONFIG = '.qa-video.playwright.config.ts';

/**
 * TypeScript for a Playwright config that extends the project's own and records every test.
 * @param {string} baseFile the project's config file name, next to the new one
 * @param {{width:number, height:number}} size video size
 * @param {boolean} [videos] false = no video, a screenshot of every test instead (`film.video: false` in the config)
 * @returns {string}
 */
export function videoConfig(baseFile, { width, height }, videos = true) {
  if (!videos) {
    return `// Written by /qa for one Playwright run and deleted after it.
import base from ${JSON.stringify(`./${basename(baseFile).replace(/\.[cm]?[jt]s$/, '')}`)};
const shots = { video: 'off', screenshot: 'on' };
export default {
  ...base,
  use: { ...base.use, ...shots },
  ...(Array.isArray(base.projects)
    ? { projects: base.projects.map((p) => ({ ...p, use: { ...p.use, ...shots } })) }
    : {}),
};
`;
  }
  return `// Written by /qa for one Playwright run and deleted after it.
import base from ${JSON.stringify(`./${basename(baseFile).replace(/\.[cm]?[jt]s$/, '')}`)};
const video = { mode: 'on', size: { width: ${width}, height: ${height} } };
// Recording a video slows each test down, so the time limit grows by half.
export default {
  ...base,
  timeout: Math.round((base.timeout ?? 30000) * 1.5),
  use: { ...base.use, video },
  ...(Array.isArray(base.projects)
    ? { projects: base.projects.map((p) => ({ ...p, use: { ...p.use, video } })) }
    : {}),
};
`;
}

/**
 * Run `<specDir>` with the video config, the JSON reporter into <runDir>/pw/results.json and the log into pw/run.log.
 * The video config sits next to the project's config (so its relative paths still resolve) and is always removed.
 * @param {string} runDir
 * @param {object} cfg project config
 * @param {string} feature feature key
 * @param {{yes?:boolean}} [opts] yes = the user's explicit yes to run specs against a shared server
 * @returns {Promise<{code:number|null, tail:string}>} exit code and the log's last 3 lines
 */
export async function runPlaywright(runDir, cfg, feature, { yes = false } = {}) {
  if (!yes && sharedServer(cfg)) throw new Error('the app is on a shared server and the specs may save or delete data: needs an explicit yes (--yes)');
  const { width, height } = { width: 1280, height: 720, ...cfg.film };
  // Absolute, because Playwright runs from the e2e folder.
  const out = join(resolve(runDir), 'pw');
  mkdirSync(out, { recursive: true });
  // Results left by an earlier run must never be read as this run's.
  rmSync(join(out, 'results.json'), { force: true });
  const configPath = join(cfg.e2e.dir, VIDEO_CONFIG);
  writeFileSync(configPath, videoConfig(cfg.e2e.config ?? 'playwright.config.ts', { width, height }, cfg.film?.video !== false));
  try {
    const r = await runCmd([...playwrightCli(cfg.e2e.dir, cfg.e2e.cli), 'test',
      // Playwright reads this as a pattern: without the slash "specs/cart" also runs "specs/cart-rules".
      `${cfg.features[feature].specDir.replace(/\/+$/, '')}/`, '--config', configPath,
      '--reporter=json,list', `--output=${join(out, 'artifacts')}`],
    { cwd: cfg.e2e.dir, env: { PLAYWRIGHT_JSON_OUTPUT_FILE: join(out, 'results.json') }, timeoutMs: 3 * 3600000 });
    const log = r.stdout + r.stderr;
    writeFileSync(join(out, 'run.log'), log);
    return { code: r.code, tail: log.trim().split('\n').slice(-3).join('\n') };
  } finally {
    rmSync(configPath, { force: true });
  }
}

if (isMain(import.meta.url)) {
  const runDir = process.argv[2];
  try {
    const run = readJson(join(runDir, 'run.json'));
    const { tail } = await runPlaywright(runDir, loadConfig(run.project), run.feature, { yes: process.argv.includes('--yes') });
    console.log(tail);
  } catch (e) {
    console.log(`pw error: ${e.message}`);
    process.exitCode = 1;
  }
}
