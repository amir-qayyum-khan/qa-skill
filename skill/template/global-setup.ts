import { chromium, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// Playwright globalSetup written by /qa-init. It signs in once per run and saves:
//   .auth/storageState.json     cookies + localStorage (Playwright reads this itself)
//   .auth/sessionStorage.json   sessionStorage, which storageState never keeps (restored by fixtures/session.ts)
// It finds the login form by shape (the text field before the password field, then a "log in" button, else Enter),
// so it works with username or email forms and with custom UI kits. Override anything in .env.e2e:
//   E2E_LOGIN_URL, E2E_USER_SELECTOR, E2E_PASSWORD_SELECTOR, E2E_SUBMIT_SELECTOR
//   E2E_LOGIN_MANUAL=1   sign in by hand in a visible browser (captcha, OTP, SSO); the login is then reused
try { process.loadEnvFile('.env.e2e'); } catch { /* optional when the variables are already set */ }

const STATE = '.auth/storageState.json';
const SESSION = '.auth/sessionStorage.json';
const env = process.env;
const baseUrl = env.E2E_BASE_URL || '__URL__';
const loginUrl = env.E2E_LOGIN_URL ? new URL(env.E2E_LOGIN_URL, baseUrl).href : baseUrl;
const PASSWORD = env.E2E_PASSWORD_SELECTOR || 'input[type="password"]';
const SUBMIT_NAME = /log\s?in|sign\s?in|submit|continue|next/i;

const hasSaved = () => {
  const read = (f: string) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
  const st = read(STATE);
  const ss = read(SESSION);
  return (st?.cookies?.length ?? 0) > 0 || (st?.origins ?? []).some((o: any) => o.localStorage?.length) || Object.keys(ss ?? {}).length > 0;
};

/** The visible text-like input nearest before the password field (username, email, phone, ...). */
async function userField(page: Page, passwordField: ReturnType<Page['locator']>) {
  if (env.E2E_USER_SELECTOR) return page.locator(env.E2E_USER_SELECTOR).first();
  const all = await passwordField.locator('xpath=preceding::input[not(@type) or @type="text" or @type="email" or @type="tel"]').all();
  for (const f of all.reverse()) if (await f.isVisible()) return f;
  throw new Error('No username field found before the password field. Set E2E_USER_SELECTOR in .env.e2e.');
}

async function errorText(page: Page) {
  const texts = await page.locator('[role="alert"], [class*="error" i], [class*="invalid" i], [class*="alert" i]').allInnerTexts().catch(() => []);
  return texts.map((t) => t.trim()).filter(Boolean).slice(0, 3).join(' | ');
}

async function save(page: Page) {
  await page.context().storageState({ path: STATE });
  const session = await page.evaluate(() => ({ [location.origin]: { ...sessionStorage } })).catch(() => ({}));
  const origin = Object.keys(session)[0];
  writeFileSync(SESSION, JSON.stringify(origin && Object.keys((session as any)[origin]).length ? session : {}));
}

export default async function globalSetup() {
  mkdirSync('.auth', { recursive: true });
  const manual = env.E2E_LOGIN_MANUAL === '1';
  if (manual && hasSaved()) return; // delete .auth/ to sign in again

  const user = env.E2E_USERNAME || env.E2E_USER_EMAIL;
  const password = env.E2E_USER_PASSWORD;
  if (!manual && (!user || !password)) {
    throw new Error('E2E_USER_EMAIL (or E2E_USERNAME) and E2E_USER_PASSWORD must be set (copy .env.e2e.example to .env.e2e), or set E2E_LOGIN_MANUAL=1.');
  }

  // A failed sign-in must not leave an old login behind for the specs to use.
  rmSync(STATE, { force: true });
  rmSync(SESSION, { force: true });
  const browser = await chromium.launch({ headless: !manual });
  try {
    const page = await browser.newPage();
    await page.goto(loginUrl);
    const pw = page.locator(PASSWORD).first();
    await pw.waitFor({ state: 'visible', timeout: 30000 });
    const pwHandle = await pw.elementHandle();
    const startUrl = page.url();
    // The login page going away (or the address changing) is the success signal.
    const left = () => Promise.any([
      page.waitForFunction((h) => !(h as Element).isConnected, pwHandle, { timeout: manual ? 300000 : 30000 }),
      page.waitForURL((u) => u.href !== startUrl, { timeout: manual ? 300000 : 30000 }),
    ]);

    if (manual) {
      console.log('E2E_LOGIN_MANUAL=1: sign in in the browser window. Waiting up to 5 minutes...');
      await left();
    } else {
      if (await page.locator('[id*="captcha" i], [class*="captcha" i], iframe[src*="recaptcha"]').first().isVisible().catch(() => false)) {
        throw new Error('The login page asks for a captcha. Set E2E_LOGIN_MANUAL=1 in .env.e2e and sign in once by hand.');
      }
      await (await userField(page, pw)).fill(user!);
      await pw.fill(password!);
      // One attempt only: repeated failures trigger captchas and account lockouts.
      const named = page.getByRole('button', { name: SUBMIT_NAME });
      const submit = env.E2E_SUBMIT_SELECTOR ? page.locator(env.E2E_SUBMIT_SELECTOR).first() : named.first();
      if ((env.E2E_SUBMIT_SELECTOR || (await named.count()) > 0) && (await submit.isVisible().catch(() => false))) await submit.click();
      else await pw.press('Enter');
      try {
        await left();
      } catch {
        await page.screenshot({ path: '.auth/login-failure.png' }).catch(() => {});
        const msg = await errorText(page);
        throw new Error(`Login did not complete within 30 s.${msg ? ` The page says: ${msg}.` : ''} See e2e/.auth/login-failure.png; check the credentials or set E2E_USER_SELECTOR / E2E_SUBMIT_SELECTOR.`);
      }
    }
    await page.waitForLoadState('load').catch(() => {});
    await save(page);
  } finally {
    await browser.close();
  }
}
