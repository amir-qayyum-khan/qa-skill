#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { playwrightState } from '../skill/bin/preflight.mjs';
import { QA_ROOT, isMain, toPosix, writeJson } from '../skill/lib/util.mjs';

const PW_CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

const DEFAULT_FRONTEND_URL = 'http://127.0.0.1:4200';
const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8000/api/';

const envExample = (url) => `# Copy to .env.e2e and fill in real test credentials and seeded IDs.
# Never commit .env.e2e or .auth/storageState.json.
E2E_BASE_URL=${url}
# E2E_USERNAME also works when the login is a username, not an email.
E2E_USER_EMAIL=qa-tester@example.com
E2E_USER_PASSWORD=change-me
# Login form overrides (only if the automatic detection fails):
# E2E_LOGIN_URL=/login
# E2E_USER_SELECTOR=#username
# E2E_PASSWORD_SELECTOR=#password
# E2E_SUBMIT_SELECTOR=button.login
# Captcha, OTP or SSO: sign in by hand once in a visible browser; the login is then reused.
# E2E_LOGIN_MANUAL=1
E2E_ORG_ID=1
E2E_ITEM_ID=1
`;

const CATALOG_README = `# E2E Test Catalog

| Feature | Catalog | Spec Directory |
|---|---|---|
| Example | [example.md](./example.md) | \`specs/example\` |
`;

const starterPwConfig = (url) => `import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './specs',
  globalSetup: './global-setup',
  use: {
    baseURL: process.env.E2E_BASE_URL || '${url}',
    storageState: '.auth/storageState.json',
    video: 'retain-on-failure',
  },
});
`;

const template = (name, url) => readFileSync(join(QA_ROOT, 'skill', 'template', name), 'utf8').replaceAll('__URL__', url);

/**
 * Inspect `<projectDir>` for `frontend/` and `backend/` subdirectories to suggest repos and e2e path.
 * @param {string} projectDir
 * @returns {{repos:Record<string,{path:string,graph:string}>, e2eSubdir:string}}
 */
export function detectProjectLayout(projectDir) {
  const abs = resolve(projectDir);
  const hasFe = existsSync(join(abs, 'frontend'));
  const hasBe = existsSync(join(abs, 'backend'));
  if (hasFe && hasBe) {
    return {
      repos: {
        frontend: { path: '<root>/frontend', graph: 'graphify-out/graph.json' },
        backend: { path: '<root>/backend', graph: 'graphify-out/graph.json' },
      },
      e2eSubdir: 'frontend/e2e',
    };
  }
  if (hasFe) {
    return {
      repos: { frontend: { path: '<root>/frontend', graph: 'graphify-out/graph.json' } },
      e2eSubdir: 'frontend/e2e',
    };
  }
  return {
    repos: { app: { path: '<root>', graph: 'graphify-out/graph.json' } },
    e2eSubdir: 'e2e',
  };
}

function buildStarterConfig({ name, absProject, layout, relE2e, frontendUrl, backendUrl }) {
  const e2ePosix = toPosix(relE2e).replace(/^\/+|\/+$/g, '');
  return {
    name,
    root: absProject,
    rulesFiles: [],
    repos: layout.repos,
    app: {
      ...(backendUrl ? { backendUrl } : {}),
      ...(frontendUrl ? { frontendUrl } : {}),
      startCommands: [],
    },
    e2e: {
      dir: `<root>/${e2ePosix}`,
      cli: 'npx playwright',
      envFile: '.env.e2e',
      envExample: '.env.e2e.example',
      storageState: '.auth/storageState.json',
      rulesFiles: [],
    },
    checks: [],
    load: {
      local: { baseUrl: (backendUrl || DEFAULT_BACKEND_URL).replace(/\/+$/, ''), maxVus: 20, maxDuration: '60s' },
      stage: { baseUrl: 'https://api-stage.example.com/api', maxVus: 5, maxDuration: '30s' },
      vars: { org: '${E2E_ORG_ID}', itemId: '${E2E_ITEM_ID}' },
    },
    features: {
      example: {
        aliases: [],
        catalog: 'catalog/example.md',
        specDir: 'specs/example',
        docs: [],
      },
    },
  };
}

function updateGitignore(path, created, skipped) {
  const needed = ['.env.e2e', '.auth/'];
  if (!existsSync(path)) {
    writeFileSync(path, `${needed.join('\n')}\n`);
    created.push(path);
    return;
  }
  const existing = readFileSync(path, 'utf8');
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  const missing = needed.filter((entry) => !lines.includes(entry));
  if (!missing.length) {
    skipped.push(path);
    return;
  }
  const suffix = existing.endsWith('\n') || existing === '' ? '' : '\n';
  writeFileSync(path, `${existing}${suffix}${missing.join('\n')}\n`);
  created.push(`${path} (added ${missing.join(', ')})`);
}

/**
 * Install @playwright/test and Chromium into the e2e folder only. A package.json is created there first, so
 * npm never edits the app's own package.json further up the tree.
 * @returns {'installed'|'failed'}
 */
function installPlaywright(e2eDir, created) {
  const pkg = join(e2eDir, 'package.json');
  if (!existsSync(pkg)) { writeFileSync(pkg, '{\n  "name": "qa-e2e",\n  "private": true\n}\n'); created.push(pkg); }
  const run = (args) => spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, { cwd: e2eDir, stdio: 'inherit', shell: process.platform === 'win32' });
  const npm = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['i', '-D', '@playwright/test'], { cwd: e2eDir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (npm.status !== 0 || run(['playwright', 'install', 'chromium']).status !== 0) return 'failed';
  created.push(join(e2eDir, 'node_modules (Playwright + Chromium)'));
  return 'installed';
}

/**
 * Create missing e2e folders, `.env.e2e.example`, starter Playwright files (only if absent),
 * and `projects/<name>/qa.config.json` without overwriting any existing file.
 * `refreshLogin` also replaces an existing global-setup.ts with the current template.
 * @param {{projectDir:string, projectName?:string, projectsRoot?:string, e2eSubdir?:string, refreshLogin?:boolean}} opts
 * @returns {{projectName:string, projectDir:string, e2eDir:string, configPath:string, created:string[], skipped:string[]}}
 */
export function initProject({
  projectDir,
  projectName,
  projectsRoot = join(QA_ROOT, 'projects'),
  e2eSubdir,
  frontendUrl = DEFAULT_FRONTEND_URL,
  backendUrl = DEFAULT_BACKEND_URL,
  refreshLogin = false,
  install = false,
} = {}) {
  if (!frontendUrl && !backendUrl) throw new Error('Need at least one of frontendUrl or backendUrl');
  if (!projectDir) throw new Error('projectDir is required');
  const absProject = resolve(projectDir);
  if (!existsSync(absProject)) throw new Error(`Project directory does not exist: ${absProject}`);

  const layout = detectProjectLayout(absProject);
  const name = (projectName || basename(absProject)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  const relE2e = e2eSubdir || layout.e2eSubdir;
  const e2eDir = join(absProject, relE2e);

  const created = [];
  const skipped = [];

  const ensureDir = (dir) => {
    if (existsSync(dir)) { skipped.push(dir); return; }
    mkdirSync(dir, { recursive: true });
    created.push(dir);
  };
  const writeIfMissing = (file, content) => {
    if (existsSync(file)) { skipped.push(file); return; }
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
    created.push(file);
  };

  ensureDir(e2eDir);
  for (const sub of ['specs', 'catalog', 'fixtures', '.auth']) {
    ensureDir(join(e2eDir, sub));
  }

  writeIfMissing(join(e2eDir, '.env.e2e.example'), envExample(frontendUrl || DEFAULT_FRONTEND_URL));
  writeIfMissing(join(e2eDir, 'catalog', 'README.md'), CATALOG_README);
  updateGitignore(join(e2eDir, '.gitignore'), created, skipped);

  const hasPwConfig = PW_CONFIG_NAMES.some((f) => existsSync(join(e2eDir, f)));
  if (hasPwConfig) {
    skipped.push(`${join(e2eDir, 'playwright.config.*')} (existing Playwright config kept)`);
  } else {
    writeIfMissing(join(e2eDir, 'playwright.config.ts'), starterPwConfig(frontendUrl || DEFAULT_FRONTEND_URL));
    writeIfMissing(join(e2eDir, 'global-setup.ts'), template('global-setup.ts', frontendUrl || DEFAULT_FRONTEND_URL));
  }

  // Restores sessionStorage logins (storageState cannot). Harmless for apps that do not use it.
  writeIfMissing(join(e2eDir, 'fixtures', 'session.ts'), template('session-fixture.ts', ''));
  if (refreshLogin) {
    writeFileSync(join(e2eDir, 'global-setup.ts'), template('global-setup.ts', frontendUrl || DEFAULT_FRONTEND_URL));
    created.push(`${join(e2eDir, 'global-setup.ts')} (login script replaced)`);
  }

  let installed = 'skipped';
  if (install && playwrightState(e2eDir) === 'missing') installed = installPlaywright(e2eDir, created);

  const configPath = join(projectsRoot, name, 'qa.config.json');
  if (existsSync(configPath)) {
    skipped.push(configPath);
  } else {
    writeJson(configPath, buildStarterConfig({ name, absProject, layout, relE2e, frontendUrl, backendUrl }));
    created.push(configPath);
  }

  return { projectName: name, projectDir: absProject, e2eDir, configPath, created, skipped, installed };
}

function parseArgs(argv) {
  let projectDir = '';
  let projectName;
  let e2eSubdir;
  const urls = {};
  let noInstall = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' && argv[i + 1]) projectName = argv[++i];
    else if (a.startsWith('--name=')) projectName = a.slice('--name='.length);
    else if (a === '--e2e' && argv[i + 1]) e2eSubdir = argv[++i];
    else if (a.startsWith('--e2e=')) e2eSubdir = a.slice('--e2e='.length);
    else if (a === '--frontend-url' && argv[i + 1]) urls.frontendUrl = argv[++i];
    else if (a.startsWith('--frontend-url=')) urls.frontendUrl = a.slice('--frontend-url='.length);
    else if (a === '--backend-url' && argv[i + 1]) urls.backendUrl = argv[++i];
    else if (a.startsWith('--backend-url=')) urls.backendUrl = a.slice('--backend-url='.length);
    else if (a === '--refresh-login') urls.refreshLogin = true;
    else if (a === '--no-install') noInstall = true;
    else if (a === '--no-frontend') urls.frontendUrl = null;
    else if (a === '--no-backend') urls.backendUrl = null;
    else if (!a.startsWith('-')) projectDir ||= a;
  }
  return { projectDir: projectDir || process.cwd(), projectName, e2eSubdir, install: !noInstall, ...urls };
}

if (isMain(import.meta.url)) {
  try {
    const res = initProject(parseArgs(process.argv.slice(2)));
    console.log(`Initialized QA structure for "${res.projectName}" (${res.projectDir}):`);
    for (const p of res.created) console.log(`  + created: ${p}`);
    for (const p of res.skipped) console.log(`  = kept:    ${p}`);
    if (res.installed === 'failed') console.log('\nPlaywright install FAILED. In the e2e folder run: npm i -D @playwright/test && npx playwright install chromium');
    console.log('\nNext steps:');
    console.log(`  1. Copy ${join(res.e2eDir, '.env.e2e.example')} to ${join(res.e2eDir, '.env.e2e')} and fill in test credentials.`);
    console.log(`  2. Edit ${res.configPath} with your app URLs, checks, and features.`);
    console.log('  3. Run `/qa <feature>` from your project root.');
  } catch (e) {
    console.error(`init-project error: ${e.message}`);
    process.exitCode = 1;
  }
}
