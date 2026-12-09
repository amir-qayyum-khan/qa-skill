#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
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
E2E_USER_EMAIL=qa-tester@example.com
E2E_USER_PASSWORD=change-me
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

const starterGlobalSetup = (url) => `import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

// Starter Playwright globalSetup: signs in on EVERY run and saves .auth/storageState.json.
// Adjust the selectors below if your login form is not a plain email + password form.
try { process.loadEnvFile('.env.e2e'); } catch { /* .env.e2e is optional when the variables are already set */ }

export default async function globalSetup() {
  const email = process.env.E2E_USER_EMAIL;
  const password = process.env.E2E_USER_PASSWORD;
  if (!email || !password) {
    throw new Error('E2E_USER_EMAIL and E2E_USER_PASSWORD must be set (copy .env.e2e.example to .env.e2e).');
  }
  mkdirSync('.auth', { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(process.env.E2E_BASE_URL || '${url}');
    await page.locator('input[type="email"], input[name*="email" i], input[name*="user" i], input[type="text"]').first().fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('button[type="submit"], input[type="submit"]').first().click();
    await page.waitForLoadState('networkidle');
    if (await page.locator('input[type="password"]').first().isVisible().catch(() => false)) {
      throw new Error('Login failed: the password field is still visible. Check the credentials or adjust global-setup.ts.');
    }
    await page.context().storageState({ path: '.auth/storageState.json' });
  } finally {
    await browser.close();
  }
}
`;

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
 * Create missing e2e folders, `.env.e2e.example`, starter Playwright files (only if absent),
 * and `projects/<name>/qa.config.json` without overwriting any existing file.
 * @param {{projectDir:string, projectName?:string, projectsRoot?:string, e2eSubdir?:string}} opts
 * @returns {{projectName:string, projectDir:string, e2eDir:string, configPath:string, created:string[], skipped:string[]}}
 */
export function initProject({
  projectDir,
  projectName,
  projectsRoot = join(QA_ROOT, 'projects'),
  e2eSubdir,
  frontendUrl = DEFAULT_FRONTEND_URL,
  backendUrl = DEFAULT_BACKEND_URL,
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
    writeIfMissing(join(e2eDir, 'global-setup.ts'), starterGlobalSetup(frontendUrl || DEFAULT_FRONTEND_URL));
  }

  const configPath = join(projectsRoot, name, 'qa.config.json');
  if (existsSync(configPath)) {
    skipped.push(configPath);
  } else {
    writeJson(configPath, buildStarterConfig({ name, absProject, layout, relE2e, frontendUrl, backendUrl }));
    created.push(configPath);
  }

  return { projectName: name, projectDir: absProject, e2eDir, configPath, created, skipped };
}

function parseArgs(argv) {
  let projectDir = '';
  let projectName;
  let e2eSubdir;
  const urls = {};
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
    else if (a === '--no-frontend') urls.frontendUrl = null;
    else if (a === '--no-backend') urls.backendUrl = null;
    else if (!a.startsWith('-')) projectDir ||= a;
  }
  return { projectDir: projectDir || process.cwd(), projectName, e2eSubdir, ...urls };
}

if (isMain(import.meta.url)) {
  try {
    const res = initProject(parseArgs(process.argv.slice(2)));
    console.log(`Initialized QA structure for "${res.projectName}" (${res.projectDir}):`);
    for (const p of res.created) console.log(`  + created: ${p}`);
    for (const p of res.skipped) console.log(`  = kept:    ${p}`);
    console.log('\nNext steps:');
    console.log(`  1. Copy ${join(res.e2eDir, '.env.e2e.example')} to ${join(res.e2eDir, '.env.e2e')} and fill in test credentials.`);
    console.log(`  2. Edit ${res.configPath} with your app URLs, checks, and features.`);
    console.log('  3. Run `/qa <feature>` from your project root.');
  } catch (e) {
    console.error(`init-project error: ${e.message}`);
    process.exitCode = 1;
  }
}
