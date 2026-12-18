# Handoff and progress

Last updated: 2026-12-10. Everything described here is on `main`.

## What was done in this round

Goal: make the e2e login and the videos work on any project, not only the first one, and make videos optional.

- **Login.** The starter `e2e/global-setup.ts` (template: `skill/template/global-setup.ts`) finds the username or email field, a "log in" button or Enter, makes one attempt, and saves `.auth/storageState.json` plus `.auth/sessionStorage.json`. On failure it saves `.auth/login-failure.png` and prints the page's own error. `E2E_LOGIN_MANUAL=1` opens a visible browser for captcha, OTP or SSO. Selector overrides live in `.env.e2e`.
- **sessionStorage logins.** Playwright's `storageState` does not keep sessionStorage, and the first test project (SampleApp) keeps its session there. `fixtures/session.ts` (template: `skill/template/session-fixture.ts`) restores it in specs. `film.mjs session` restores it in `agent-browser`.
- **Setup is one command.** `scripts/init-project.mjs` installs `@playwright/test` and Chromium into `e2e/` with its own `package.json`. Flags: `--no-install`, `--refresh-login`. Preflight reports missing Playwright, an empty login, and the exact fix.
- **Videos off.** `"film": { "video": false }` in `qa.config.json`: Playwright takes screenshots, `qa-film` takes one screenshot per step, the report shows images, ffmpeg and ffprobe are not needed.
- **`/qa-video`.** New skill in `skills/qa-video/`. Re-films only the manual cases whose video is missing, partial or failed (`film.mjs prepare` marks good ones `skip`), then rebuilds the report. `--all`, `--ids a,b`.
- **Film fixes from the first real run.** `resolveBin` on Windows now prefers `name.cmd` over npm's extensionless shell shim (that was the `agent-browser` ENOENT). `film.mjs mark … done` is refused when no video file exists. When the app or API URL is not on this machine (`plan.shared`), the film must not save, book, send, pay or delete.
- **Load.** A `local` target whose URL is not local is treated as shared: needs `--yes`, never gets write endpoints.
- **Agent prompts.** `qa-cases` no longer guesses navigation (router URL, then translation-file labels, else make the case manual). Heal fixes every unverified label on the path.
- **README** rewritten for a new reader, with a short three-step summary at the top.

## State

- `main` is pushed. The installed copy at `~/.claude/qa-skill` is a git clone of `origin/main`; update it with `git pull` there, then `node install.mjs`.
- Tests: `node --test 'skill/test/*.test.mjs'`. On the author's Windows machine 38 tests fail, and they failed before this work too (short 8.3 temp paths in two init tests, docker/k6 and a few path tests). Every test added in this round passes.
- Verified end to end only against a fake login page (username field, untyped button outside the form, session in sessionStorage, bad password). Not yet re-verified against the real SampleApp app after the latest changes.

## Open items

1. **Cancel a test booking** (a client contact, booking and client reference IDs) on `shared-dev`. An earlier film run saved it. The shared-server guard now prevents a repeat.
2. **`openNewBooking` helper** in `SampleApp/e2e/specs/address/address.spec.ts` still clicks "Book menu" then "New Booking". The film agent saw that the Book menu opens the form directly, so the second click is probably wrong. Not edited.
3. **Load test auth** reads `localStorage.token` only. Apps that keep the token in sessionStorage stop with "no auth token".
4. **`obscura` MCP server** was added at user scope and fails to connect (`CONNECTION_CLOSED`). Remove with `claude mcp remove obscura --scope user` or debug `npx -y obscura-mcp`.
5. Re-run `/qa address` (or `/qa-video`) on SampleApp to confirm login, sessionStorage restore and videos on the real app. Needs `e2e/.env.e2e` with a real test login and the app on `127.0.0.1:8080`.
