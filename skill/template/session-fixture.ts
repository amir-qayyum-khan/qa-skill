import { test as base, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

// Written by /qa-init. Playwright's storageState does not keep sessionStorage, and many apps keep their login
// there. global-setup.ts saves it to .auth/sessionStorage.json; this fixture puts it back before the app loads.
// Specs import { test, expect } from this file instead of '@playwright/test'.
const FILE = '.auth/sessionStorage.json';

export const test = base.extend({
  context: async ({ context }, use) => {
    if (existsSync(FILE)) {
      const saved = JSON.parse(readFileSync(FILE, 'utf8'));
      await context.addInitScript((all) => {
        const mine = all[location.origin];
        // Only fill keys that are missing, so an app that clears its own session (logout) is not overridden.
        if (mine) for (const [k, v] of Object.entries(mine)) if (sessionStorage.getItem(k) === null) sessionStorage.setItem(k, v as string);
      }, saved);
    }
    await use(context);
  },
});
export { expect };
