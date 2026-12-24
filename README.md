# qa-skill

[![Watch the intro video](https://img.youtube.com/vi/_MHtawuTyDw/hqdefault.jpg)](https://youtu.be/_MHtawuTyDw)

Intro video: https://youtu.be/_MHtawuTyDw
Website: https://site.swiftwf.com/

`qa-skill` runs QA on one feature of your app, on demand. It works inside **Claude Code**, **Cursor**, **Antigravity** and **Grok**. You type:

```text
/qa <feature> [--cases <path|sheet-url|paste>] [--only quality,tests,load,manual,review]
              [--target local|stage] [--load-writes] [--refresh-map] [--mutation] [--council]
              [--deep] [--refresh-review]
```

It adds five commands:
- **`/qa`** runs the full QA for a feature and builds an offline, 8-tab HTML report with embedded videos.
- **`/qa-init`** sets up your project once: it creates any missing `e2e/` folders, `.env.e2e.example` and `qa.config.json`, and installs Playwright.
- **`/qa-video`** redoes only the walkthrough videos of the latest run: the cases whose video is missing, partial or failed. It skips mapping, tests, load and review, so it costs far fewer tokens. `--all` redoes every case; `--ids addr-3,addr-4` redoes just those.
- **`/qa-files`** lists, archives (`bundle`), keeps (`keep`) or deletes (`clean`) the test files `/qa` generated. It never touches configs, `.env` files or committed code.
- **`/qa-zip`** zips the latest report with its screenshots and videos so you can send it to someone. Source code, configs and Playwright traces are left out.

## What `/qa` Does

When you run `/qa <feature>`, it:
- **Maps the feature** across your frontend and backend repositories.
- **Runs checks & unit tests** (lint, SAST, coverage, and optional sampled mutation testing).
- **Writes and runs Playwright E2E tests.** A new spec that fails is fixed automatically, once.
- **Records videos** of every Playwright E2E test (`.webm`) and captioned walkthrough videos (`.mp4`) for manual test cases.
- **Runs a k6 load test** on the feature's endpoints.
- **Reviews the code** chunk by chunk, proves high/medium findings with failing unit tests, and rewrites findings in plain English.
- **Leaves your code alone:** it never edits app code and never commits. New test files stay uncommitted so you can review them, or clean them up with `/qa-files`.

---

## Quickstart (Step by Step)

> **Short version — you do three things yourself:**
> 1. Run `node install.mjs` once, then restart your IDE.
> 2. Run `/qa-init` in your project. It sets up `e2e/` **and installs Playwright and Chromium for you**, so you don't run `npm i` yourself.
> 3. Copy `e2e/.env.e2e.example` to `e2e/.env.e2e` and fill in a real test login. Start your app, then run `/qa <feature>`.
>
> You need Node.js 24+, `git` and one of the three IDEs (details under [Requirements](#requirements--platform-support)).
>
> The login step handles email or username forms, and apps that keep the session in `sessionStorage`. If your app uses a captcha, OTP or SSO, set `E2E_LOGIN_MANUAL=1` in `.env.e2e` and sign in by hand once.
> If you don't want videos, add `"film": { "video": false }` to `qa.config.json`. The report then shows screenshots instead.

### Step 1 — Clone & install the skills

```bash
git clone https://github.com/amir-qayyum-khan/qa-skill.git
cd qa-skill
node install.mjs
```

- `node install.mjs` links **`qa`**, **`qa-init`**, **`qa-video`**, **`qa-files`**, and **`qa-zip`** plus the subagents into **Claude Code** (`~/.claude`), **Cursor** (`~/.cursor`), **Antigravity** (`~/.gemini/config/skills/`, with agents generated into `~/.gemini/config/agents/`), and **Grok** (`~/.grok/skills/`, skills only).
- To link only specific IDEs: `node install.mjs --clients claude,cursor,antigravity,grok`.
- To install the skills **and** scaffold a project folder at the same time:
  ```bash
  node install.mjs --project /path/to/your-app
  ```
- **Restart Claude Code / Cursor / Antigravity / Grok** once so it picks up the skills and agents.
- On Linux/macOS (and Windows with Developer Mode), edits in this repo apply live via symlinks/junctions; otherwise re-run `node install.mjs` after `git pull`. Antigravity agents are generated copies, so re-run it there on every platform.

### Step 2 — Check & install video prerequisites

Skip this step if you turned videos off.

```bash
node scripts/setup-prereqs.mjs            # Check what is installed
node scripts/setup-prereqs.mjs --install  # Install missing video tools (agent-browser, ffmpeg, ffprobe)
```

Restart your IDE or terminal after installing so `PATH` picks up the new tools.

### Step 3 — Set up your project folders & config (`/qa-init`)

> This step also installs `@playwright/test` and Chromium into `e2e/`. It gets its own `package.json`, and your app's `package.json` is never touched. The install can take a few minutes; pass `--no-install` to skip it.

From your project root inside Claude Code, Cursor, Antigravity, or Grok, run:

```text
/qa-init
```

Or from your terminal inside the `qa-skill` repo:

```bash
node scripts/init-project.mjs /path/to/your-app
# Options: --frontend-url <url> --backend-url <url> --no-frontend --no-backend (at least one side required)
#          --no-install (skip the Playwright install) --refresh-login (replace an old e2e/global-setup.ts)
```

`/qa-init` detects whether your project is a single repo or has `frontend/` and `backend/` folders. It creates only what is missing and never overwrites an existing file:
- `e2e/specs/`, `e2e/catalog/`, `e2e/fixtures/`, `e2e/.auth/`
- `e2e/.env.e2e.example`, `e2e/catalog/README.md`, and `e2e/.gitignore` (ignoring `.env.e2e` and `.auth/`)
- Playwright + Chromium installed into `e2e/` (own `package.json`; skip with `--no-install`)
- Starter `e2e/playwright.config.ts` and `e2e/global-setup.ts` (only if no `playwright.config.*` exists yet), and `e2e/fixtures/session.ts`
- `projects/<your-app>/qa.config.json` (gitignored inside `qa-skill`)

Then open `projects/<your-app>/qa.config.json` and fill in your real `app` URLs, `checks` and `features`.

A feature can also carry a one-line `description` (helps matching) and `paths` (folders or files that are the feature).

### Step 4 — Create `e2e/.env.e2e` & start your app

> **This is the one thing only you can do: give it real test credentials.** If the login fails, `/qa` warns `NOT SIGNED IN` and saves `e2e/.auth/login-failure.png` so you can see why.

Copy `e2e/.env.e2e.example` to `e2e/.env.e2e` and fill in the test credentials and seeded IDs. Then start your backend and frontend servers. ([More on `.env.e2e`](#e2e-setup-folder-structure--enve2e) below.)

### Step 5 — Run `/qa`

Open your **project root** in the IDE (if you have both a frontend and a backend, not just one of them). Run `/qa` with a feature key or alias from `qa.config.json`:

```text
/qa checkout
```

> Always pass a feature key or alias from your config, not a raw PR URL. That is how `start.mjs`, `pw.mjs` and `film.mjs` find your config and record videos.

### When `/qa` doesn't know something

If the skill can't tell how to reach your feature (which menu, which URL), which account to use, or what data must exist first, it does not guess. It asks you, up to 4 questions at a time, after it has read your code. Your answers are saved in `qa.config.json` under `flow.<feature>`, so you are asked once per feature. Questions you skip leave those cases as manual steps, and the report says why.

### Step 6 — Review the report & handle generated files (`/qa-files`)

- Open `runs/<project>/<feature>/<YYYYMMDD-HHMM>/index.html` in any browser. It works offline and has a dark mode.
- Run `/qa-files` in your IDE (or `node skill/bin/files.mjs latest list`) to review, archive, keep or safely delete the test files that run created.
- To share the report, run `/qa-zip` (or `node skill/bin/share.mjs latest`). The recipient unzips it and opens `index.html`.
- A video is missing or failed? Run `/qa-video` instead of the whole `/qa` again.

---

## Sharing a Report (`/qa-zip`)

Run `/qa-zip` in your project, or from a terminal:

```bash
node <qa-skill>/skill/bin/share.mjs latest                       # latest run of the project you are in
node <qa-skill>/skill/bin/share.mjs <runDir> --out report.zip    # a given run, a given file
```

The zip is written to the run folder as `<project>-<feature>-<runId>.zip`. The recipient unzips it and opens `index.html`.

- **Included:** the report pages, the screenshots and files they link to, and every video.
- **Left out:** source code, configs, logs and Playwright traces (they can hold logins).
- Videos and screenshots show real app data, so send it only to people allowed to see it. Videos can make it too large for email.

---

## Managing Task-Generated Files (`/qa-files`)

Every `/qa` run snapshots which untracked files already existed before it started, then records only the new task files it created (`*.qa.spec.ts`, `test_qa_*.py`, Karma scaffolds, and new specs in `specDir`) in `<runDir>/created.json`.

Use **`/qa-files`** (or `node skill/bin/files.mjs latest <command>`):

- **`list`** — Show every generated file and its status (`cleanable`, `modified-by-user`, `tracked-in-git`, `kept`), plus any modified tracked `catalog` files.
- **`bundle`** — Copy all generated files and a `catalog.patch` diff into `<runDir>/bundle/` so you can archive or share them before cleaning.
- **`keep <paths...|all> [--stage]`** — Mark files you want to keep so `clean` skips them (`--stage` also runs `git add`).
- **`clean` (dry-run by default)** — Previews what would be deleted vs skipped; pass `--apply` (only after confirming) to delete safe files, and `--include-run` to also delete that `<runDir>` folder.

### Built-in Safety Guardrails

`files.mjs clean` **refuses** to delete:
1. Any project or E2E config file (`qa.config.json`, `playwright.config.*`, `global-setup.*`, `e2e/.env*`, `e2e/.auth/`, `e2e/fixtures/`, `catalog/README.md`, `CLAUDE.md`, `AGENTS.md`, `package.json`, `.gitignore`).
2. Any pre-existing untracked file (for example, your own draft spec that existed before `/qa` ran).
3. Any committed or staged file (`tracked-in-git`).
4. Any generated file you edited after the `/qa` run (`modified-by-user`, skipped unless `--force-modified` is explicitly passed).
5. Any file marked `kept` via `keep`.
6. Anything outside the project repos or inside `qa-skill` itself.

---

## E2E Setup, Folder Structure & `.env.e2e`

Playwright E2E tests, load testing, and manual walkthrough filming all use the `e2e/` folder configured in `qa.config.json`:

```text
<root>/frontend/e2e/               ← e2e.dir (or <root>/e2e/ in single-repo apps)
├── playwright.config.ts           ← e2e.config (optional, defaults to playwright.config.ts)
├── global-setup.ts                ← signs in once per run and saves the login (email or username forms, custom buttons; captcha/OTP/SSO via manual mode)
│                                    (project with an older copy? node scripts/init-project.mjs --refresh-login)
├── fixtures/                      ← shared Playwright fixtures reused by generated specs
│   └── session.ts                 ← puts the sessionStorage login back; import { test, expect } from it
├── .env.e2e                       ← e2e.envFile (gitignored real test credentials & IDs)
├── .env.e2e.example               ← e2e.envExample (committed template without secrets)
├── .gitignore                     ← ignores .env.e2e and .auth/
├── .auth/
│   ├── storageState.json          ← e2e.storageState (written by global-setup.ts)
│   ├── sessionStorage.json        ← the sessionStorage part of the login (written by global-setup.ts)
│   └── login-failure.png          ← only after a failed login: what the page showed
├── CLAUDE.md                      ← e2e.rulesFiles (optional E2E rules for qa-cases)
├── catalog/
│   ├── README.md                  ← catalog index
│   └── checkout.md                ← features.checkout.catalog (manual & auto test cases)
└── specs/
    └── checkout/                  ← features.checkout.specDir (Playwright *.spec.ts files)
        └── checkout.spec.ts
```

### `.env.e2e` file format

`.env.e2e` uses standard `KEY=VALUE` lines (`#` comments and blank lines are ignored; surrounding quotes are stripped):

```dotenv
# Base URL and seeded test account
E2E_BASE_URL=http://127.0.0.1:4200
E2E_USER_EMAIL=qa-tester@example.com   # or E2E_USERNAME for username logins
E2E_USER_PASSWORD=your-test-password
# Only if the automatic login detection fails: E2E_LOGIN_URL, E2E_USER_SELECTOR, E2E_PASSWORD_SELECTOR, E2E_SUBMIT_SELECTOR
# Captcha / OTP / SSO: E2E_LOGIN_MANUAL=1 (a visible browser opens, you sign in once, the login is reused)

# Seeded IDs used by E2E specs and k6 load paths (e.g. /orgs/${E2E_ORG_ID}/items/${E2E_ITEM_ID})
E2E_ORG_ID=426
E2E_ITEM_ID=101
```

### How `.env.e2e` works during a `/qa` run

1. **Preflight check (`preflight.mjs`):**
   - `e2e/.env.e2e` exists → `present` (E2E and load run normally).
   - Missing, `.env.e2e.example` exists → copied to `.env.e2e` (`created`) and the agent asks once whether those values are real.
   - Both missing → `missing-example`; E2E and load are skipped and shown as **Not run** in the report.
2. **Expanding `${VAR}` in `qa.config.json`:**
   - Any `${VAR}` placeholder in `qa.config.json` (such as `"vars": { "org": "${E2E_ORG_ID}" }`) resolves from `e2e/.env.e2e` first, then process env (never store secrets in `qa.config.json`).
3. **Keep secrets out of git:**
   - `.env.e2e` and `.auth/storageState.json` must stay gitignored. Agents never print or commit credentials.

---

## Video Recording

Every full `/qa` run records videos and embeds them in the HTML report:

- **Automated Playwright E2E videos:** `pw.mjs` writes a temporary Playwright config that forces `video: 'on'` (default `1280x720`) across both top-level `use` and all `projects[].use` entries, attaching `.webm` recordings to the **Tests** and **Cases** tabs (then deletes the temp config).
- **Manual walkthrough videos:** `qa-film` + `film.mjs` drive `agent-browser` step by step to record captioned `720p` `.mp4` walkthroughs for manual test cases, embedded in the **Manually tested** and **Cases** tabs. If `ffprobe` or `ffmpeg` is missing, non-empty `.mp4` files are still attached unscaled and a notice appears in the report.
- **Custom resolution:** Add `"film": { "width": 1920, "height": 1080 }` to `qa.config.json` to override `1280x720`.
- **Videos off, screenshots instead:** add `"film": { "video": false }`. Playwright then takes a screenshot of every test, `qa-film` takes a screenshot of every manual step (with its caption), and the report shows the images. You no longer need `ffmpeg` or `ffprobe`; manual cases still need `agent-browser`.
- **Shared servers:** if your frontend or backend URL is not on your own machine, the walkthrough stops before any step that would create, save, book, send, pay or delete, and marks that case `partial`.
- **Shared servers, Playwright:** specs may save or delete data, so `/qa` asks for your yes before running them against a shared server.
- **Verdict:** PASS needs something to have run. No configured `checks`, no end-to-end test, a Playwright error or unsupported source files, every check skipped, or `--council` without readable results give INCOMPLETE, and the report says why.

**Test servers.** By default the filmed walkthrough never saves, books, sends or deletes anything when your app or API URL is not on your own machine. If that server is a test environment where creating data is fine, add `"app": { "testEnv": true }` to `qa.config.json`. Load tests keep their own safety rules and are not affected.

**Recorder fails.** If `agent-browser record` itself fails (for example "Recording encoder fell more than 500 ms behind capture"), `qa-film` switches that run to screenshots (`film.mjs <runDir> images`) instead of retrying.

### If videos are missing or failed

Don't rerun everything. Make sure the app is running and `agent-browser` is installed, then run **`/qa-video`**. It films only the cases that have no good video yet.

---

## Requirements & Platform Support

- **Operating systems:** **Linux, macOS, and Windows 11** (zero `bash`/`tar` dependencies).
  - *macOS / Windows Docker Desktop:* local k6 load tests automatically map `127.0.0.1` / `localhost` to `host.docker.internal`.
  - *macOS / Windows Karma:* set `CHROME_BIN` in `qa.config.json` to your local Chrome path (e.g. `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS, or `C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe` on Windows).
- **Core:** Claude Code, Cursor, Antigravity, or Grok; **Node.js 24+**; **`git`**.
- **Video recording prerequisites** (auto-installable via `node scripts/setup-prereqs.mjs --install`):
  - **All platforms (`agent-browser`):**
    ```bash
    npm install -g agent-browser && agent-browser install
    ```
  - **Windows 11 (`ffmpeg` + `ffprobe`):**
    ```powershell
    winget install Gyan.FFmpeg
    # or: choco install ffmpeg -y
    # or: scoop install ffmpeg
    ```
  - **macOS (`ffmpeg` + `ffprobe`):**
    ```bash
    brew install ffmpeg
    ```
  - **Linux (`ffmpeg` + `ffprobe`):**
    ```bash
    sudo apt-get install -y ffmpeg   # Debian / Ubuntu (or dnf install -y ffmpeg / pacman -S ffmpeg)
    ```
- **Optional (enabled per step):**
  - `graphify` on `PATH` — code graph queries (`qa-scout`) and method-level chunking (`chunks.mjs`)
  - Docker — `semgrep/semgrep` (SAST) and `grafana/k6` (load tests)
  - `ruff` and `bandit` on `PATH` — Python lint & security checks
  - Python `coverage` (backend coverage) and `openpyxl` (`--cases *.xlsx`)
  - External `review-council` skill — required only with `--council`
  - Google Drive MCP connector — required only when passing a Google Sheet URL to `--cases`

---

## Flags & Examples

```text
/qa "how invoices are paid"                     # A description: scans the project (graphify if present, else keyword grep), then you confirm the feature
/qa src/billing                                 # A folder or file: the whole folder is the feature (saved to qa.config.json)
/qa checkout                                    # Full run (map, checks, unit, E2E + videos, load, review, report)
/qa checkout --only tests,manual                # Run only Playwright E2E + manual walkthrough videos
/qa checkout --cases ./my-cases.csv             # Merge your own test cases (.md, .csv, .txt, .xlsx, Google Sheet, or paste)
/qa checkout --target stage                     # Load test staging after confirming the printed plan
/qa checkout --mutation --council               # Include sampled mutation testing and multi-reviewer council
```

| Flag | Meaning |
|---|---|
| `--cases <file>` | Your own test cases: `.md`, `.csv`, `.txt`, `.xlsx`, a Google Sheet link, or `paste`. Merged with the catalog and marked `supplied`. |
| `--only a,b` | Run only selected areas: `quality`, `tests`, `load`, `manual`, `review`. Map, report, and learning always run. |
| `--target stage` | Load test `stage` instead of `local`. Shows the plan and waits for your explicit `yes`. Any other target is refused. A `local` target whose URL is not on your own machine (a shared dev server, for example) is treated the same way. |
| `--load-writes` | Also load write endpoints (`PUT`/`POST`/…) on `local`. Off by default because they mutate seed data. Never allowed on `stage` or on a shared server. |
| `--refresh-map` | Ignore the cached feature map and map again. |
| `--mutation` | Run sampled mutation testing (8 one-operator changes on covered lines, in a temp copy of each repo). About 1–2 min per mutant. |
| `--council` | Run the external `review-council` skill over the whole feature after unit proof and add a Council review tab to the report. |
| `--deep` | On Claude Code, review the code with Opus instead of Sonnet. |
| `--refresh-review` | Review every chunk again. By default, findings are reused from `projects/<project>/knowledge/<feature>.reviews.json` when the code, rules files, review prompts and model label are unchanged. Use it after switching models on Cursor, Antigravity or Grok, which the scripts cannot see. |

---

## Current Stack Support

- **Static checks** (`checks` in `qa.config.json`) can run any tool that prints JSON (eslint, ruff, bandit, semgrep), JUnit XML, or exit codes.
- **Built-in unit-test proof/fill & coverage** target **Angular/Karma** (`*.qa.spec.ts`, lcov) and **Django/Python** (`test_qa_*.py`, `coverage` → lcov).
- **Feature mapping & chunking** read `.ts`, `.js`, `.html` and `.py` files.
- **Load test auth** reads a Bearer token from `localStorage.token` in Playwright's `storageState.json` and passes it to k6 through `QA_TOKEN` in the container environment (it is never written to `script.js`). An app that keeps its token only in `sessionStorage` has no such token, so its load test stops with "no auth token".

## Unit Testing

- **Coverage**: feature unit tests run with coverage enabled (Karma istanbul, Python `coverage`). The Tests page lists line coverage per feature file, lowest first, and flags files no test loads.
- **Proof**: for up to 5 high/medium review findings, `qa-unit` writes one minimal test asserting the correct behaviour. A script runs it: a failing test marks the finding **confirmed by test**; a passing one marks it **not reproduced**.
- **New tests**: for up to 3 feature files under 50% coverage, `qa-unit` writes tests (`*.qa.spec.ts` with Karma entry + tsconfig, or `test_qa_*.py`), left uncommitted.
- **Trend**: each run appends a line to `projects/<project>/knowledge/<feature>.trend.jsonl`, and the Summary page shows what changed since the last run.
- **Mutation** (`--mutation`): shows the mutation score and every mutant that survived (marking an assertion gap).

## Output & Memory

- **Report:** `runs/<project>/<feature>/<YYYYMMDD-HHMM>/index.html` (gitignored) with 8 static pages: **Summary**, **Cases**, **Tests**, **Quality**, **Performance**, **Issues**, **Council review**, and **Manually tested**.
- **Memory:** `projects/<project>/knowledge/<feature>.md`, `<feature>.map.json`, and `<feature>.trend.jsonl` store where the feature lives, flaky specs, confirmed bugs, and run metrics. When no mapped file has a new commit, the next run reuses the map and skips `qa-scout`.

## Cost

| Step | Who | Claude Code | Cursor, Antigravity, Grok |
|---|---|---|---|
| Map | `qa-scout` | Haiku | Cursor: Composer 2.5; Antigravity: Flash; Grok: your selected model |
| Lint, security, unit runs, Playwright, load, chunking, report | scripts | 0 model tokens | 0 model tokens |
| Test cases, specs, spec healing | `qa-cases` | Sonnet | your selected model |
| Unit tests (proof, new tests) | `qa-unit` | Sonnet | your selected model |
| Code review (≤ 20k tokens/chunk) | `qa-review` | Sonnet (Opus with `--deep`) | your selected model |
| Plain-language rewrite | `qa-plain` | Haiku | Cursor: Composer 2.5; Antigravity: Flash; Grok: your selected model |
| Manual walkthrough videos (720p `.mp4`) | `qa-film` | Haiku (Sonnet on a shared server) | Local app: Composer 2.5 (Cursor), Flash (Antigravity); else your selected model |

**Token tracking (`cost.mjs`):**
- **Claude Code:** Reads `~/.claude/projects/*.jsonl` and prints an estimated price and the exact tokens per model in the chat summary (never embedded in the HTML report): `cost: ~$<usd> · <tokens> tokens · <model> <tokens> ($<usd>)`. A model with no known price shows `(unpriced)`.
- **Cursor, Antigravity & Grok:** Prints `cost: not tracked on this host (check the host's usage panel)` and does not fail.

Tips:
- Start `/qa` in a fresh Sonnet session: the orchestrator re-reads its context on every turn.
- For routine runs use `--only quality` or `--only tests`; keep full runs for releases.
- Disable MCP connectors you don't need during QA runs; their tool definitions cost tokens on every call.
- If using Headroom proxy (`headroom proxy --port 8787`), set `export HEADROOM_BEACON=off` in `~/.bashrc` to disable anonymous telemetry.

## Standalone Skills

- **[`qa-report`](packages/qa-report/SKILL.md)** ([Install on Agensi](https://www.agensi.io/skills/qa-report-plain-language-code-review)) — Zero-dependency plain-language code & domain-rule reviewer maintained here as the single source of truth for direct install or marketplace packaging. Build the `.zip` with `node scripts/pack-skill.mjs qa-report`.

## Develop

```bash
node --test 'skill/test/*.test.mjs'
```

Design docs are in `docs/` (`prd.md`, `trd.md`, `appflow.md`, `ui-ux.md`).
