---
name: qa
description: QA one feature of a project end to end - maps it, runs lint/security/unit tests, writes test cases and Playwright specs, runs e2e and a k6 load test, reviews the code chunk by chunk, and writes a multi-page HTML report for the feature's author. Use when the user types /qa, or asks to "QA this feature", "test feature X", or "run QA on <feature>".
---

# /qa — feature QA

`/qa <feature> [--cases <path|sheet-url|paste>] [--only quality,tests,load,manual,review] [--target local|stage] [--load-writes] [--refresh-map] [--mutation] [--council] [--deep] [--refresh-review]`

You are the orchestrator. Scripts and subagents do the work; you pass **file paths** between them.

## Hard rules
- Everything a person reads in the report (finding `why` and `fix`, case steps, notes) follows the humanize-writing rules, as written out in `agents/qa-plain.md`: start with what the user sees, then how the code causes it, keep every fact, file name and code token, add nothing, and no stock phrases.
- Never read source files, chunk files, tool output or the run's JSON in full in this session. Read only the one-line results scripts print and the ≤15-line agent replies. (Exception: `cases.json`/`checks.json` counts via `node -e` one-liners if you need a number.)
- Never commit, never edit app code. New specs and catalog lines stay uncommitted for the developer.
- A step that fails is recorded and skipped; continue with the next step. The report shows it as "Not run".
- `--target stage`: before any load runs, show the `load.mjs --plan` output and ask the user for an explicit yes. No yes → skip load.
- If a later step (heal, film) shows that the agents still do not know how to reach the feature, ask the developer instead of retrying: add the question to `<runDir>/questions.json` and ask it once, as above.
- Any destructive data step (e.g. `reset_e2e_org`) only after asking the user.

Script root `$Q` depends on your host (all point to the same `skill/bin` folder):
- **Claude Code:** `~/.claude/skills/qa/bin` (PowerShell: `$env:USERPROFILE\.claude\skills\qa\bin`)
- **Cursor:** `~/.cursor/skills/qa/bin` (PowerShell: `$env:USERPROFILE\.cursor\skills\qa\bin`)
- **Antigravity:** `~/.gemini/config/skills/qa/bin` (PowerShell: `$env:USERPROFILE\.gemini\config\skills\qa\bin`)
- **Grok:** `~/.grok/skills/qa/bin` (PowerShell: `$env:USERPROFILE\.grok\skills\qa\bin`)
- Step 1 (`start.mjs`) also prints `qaRoot=...`, so `<qaRoot>/skill/bin` and `<qaRoot>/agents/<name>.md` always work on any host.

## Subagent dispatch (Claude Code, Cursor, Antigravity, Grok)
- **Claude Code:** dispatch the named subagent and always set `model`: `qa-scout`/`qa-plain` → `haiku`, `qa-cases`/`qa-unit` → `sonnet`, `qa-review` → `sonnet` (`opus` with `--deep`), `qa-film` → `haiku` (`sonnet` on a shared server).
- **Cursor:** dispatch the named subagent. Set model `composer-2.5` for `qa-scout`, `qa-plain` and `qa-film` on a local app; never set a model for the rest (they run on the model the user selected). If the plan rejects `composer-2.5`, dispatch without one. Check the subagent task card for the model that ran: legacy request-based plans without Max Mode use Composer for every subagent.
- **Antigravity:** dispatch the named agent (`install.mjs` generates them, with their model tier). For a shared-server film use a general subagent on the inherited model instead. When the named agent is missing, do as for Grok.
- **Grok** (or any host without pre-registered agent names): dispatch a general subagent, tell it to read `<qaRoot>/agents/<name>.md` itself and follow it, and give it `qaRoot` and the step inputs. Never set or pin a model: it runs on the model the user selected.

## `--only`
Default is everything. With `--only`, run step 1–3 and 7–9 always, plus: `quality` → step 4 checks; `tests` → step 4 cases + step 5 Playwright; `load` → step 5 load; `manual` → step 4 cases + step 5 Film; `review` → step 6.

## Steps

1. **Start**: `node $Q/start.mjs "$PWD" <all /qa args>` (PowerShell: `node "$Q\start.mjs" "$PWD" ...`).
   It prints `runDir=`, `configPath=`, `knowledgePath=`, `feature=`, `mapFresh=`, `qaRoot=`.
   - On `Broken qa.config.json …`, show the line. If the broken project is this folder's, fix it or ask, and do not run `/qa-init`; if it is clearly another project's, `/qa-init` is fine.
   - On `No qa project for ...`, suggest running `/qa-init` (or `node <qaRoot>/scripts/init-project.mjs "$PWD"`).
   - On `start error: Unknown feature …` (or an empty feature), the user gave a name or a description that is not an exact feature key or alias. Never guess and never skip `start.mjs`. Identify it:
     0. A file or folder path as the feature (e.g. `/qa src/billing`) never reaches this error: `start.mjs` treats the whole folder as one feature, reusing the feature that lists it in `paths`, else saving a new one named after the folder. No questions needed; pass its `paths` to every step.
     1. If `Closest:` lists features, ask the user which one it is (options: each closest feature with its `description`/aliases from the config, plus "A different or new feature").
     2. If none fit, or the user says new: scan the project for their words before asking anything. Run `node $Q/find.mjs "$PWD" <their words>` (about 25 lines max). It uses `graphify query` when a repo has a graph, else a keyword `git grep` ranked by folder. Never read source files for this. Show the top candidate folders/files and ask the user to confirm or correct (question tool). Only if the scan finds nothing or they say no, ask follow-up questions, as many rounds as needed: what the user does in the UI and where it starts, which screens, endpoints or files it touches, and what is out of scope. Each new answer: rerun `find.mjs` with the new words.
     3. Once confirmed, add the feature to `projects/<name>/qa.config.json` (`aliases`, one-line `description`, `catalog`, `specDir`, `docs`), then rerun `start.mjs` with the new key. Editing the QA config is allowed; app code is not.

2. **Preflight**: `node $Q/preflight.mjs <runDir>` (one line). If it lists stale graphs, run `graphify <repo path> --update` for each (AST only, no LLM cost). If it reports `missing video tools: ...`, tell the user to run `node <qaRoot>/scripts/setup-prereqs.mjs --install` so walkthrough videos work. If backend or frontend is DOWN, tell the user the start commands (in `<runDir>/preflight.json`) once and carry on; e2e and load will be "Not run".

3. **Map**: if `mapFresh=true`, skip. Otherwise dispatch **qa-scout** with: runDir, configPath, the feature key with its aliases, `paths` and docs from the config (when `paths` is set, the feature is exactly those folders/files), knowledgePath. Then `node $Q/map.mjs <runDir>`.

4. **Checks + cases, in one message** (parallel):
   - Bash, `run_in_background: true`: `node $Q/checks.mjs <runDir>`
   - **qa-cases** with `mode: generate`, runDir, configPath, feature key, and `suppliedCases` if given:
     - `.md`/`.csv`/`.txt` path → pass it as is.
     - `.xlsx` → first `<xlsxPython from config> $Q/xlsx2csv.py <file> <runDir>/cases.supplied.csv`.
     - Google Sheet URL → read it with the Google Drive connector and save rows to `<runDir>/cases.supplied.csv`.
     - `paste` → ask the user to paste, then save it to `<runDir>/cases.supplied.md`.

   - When checks finish: `node $Q/coverage.mjs <runDir>` (one line: line coverage of the feature's files from the unit test runs).
   - **Mutation** (only with `--mutation`; after coverage, never in parallel with other unit test runs): `node $Q/mutation.mjs <runDir>` (one line: score, killed, survived). It takes about 1–2 min per mutant and runs in a copy of each repo.
   - **Fill**: `node $Q/unit.mjs <runDir> plan fill`. If it planned items, dispatch **qa-unit** with `mode: fill`, runDir and configPath, in parallel with step 5. Then run `node $Q/unit.mjs <runDir> run fill`.

   **Ask the developer** (right after the cases are written, before step 5): `node $Q/flow.mjs <runDir> pending` prints the questions the agents could not answer themselves (JSON; `[]` means nothing to ask). Ask them in one go with the question tool (at most 4; use each question's `options`, the user can always type another answer). For each answer run `node $Q/flow.mjs <runDir> save <id> <answer>`; it stores the answer in the project config, so the same question is never asked again for this feature. If any answer was given, dispatch **qa-cases** once more with `mode: generate` (it reads the answers and replaces the guessed `manual` cases with real steps and specs). If the user skips a question, carry on; those cases stay `manual` and the report says why.
5. **Run** (needs the app up and a usable `e2e/.env.e2e`; skip otherwise). Playwright, load and film run one after another, never in parallel: each signs in and rewrites the same `.auth` files.
   - `envE2e` in preflight.json: `present` → go on. `created` → ask the user once whether the copied values (user, password, org ids) are real; no → skip e2e and load. `missing-example` → skip (the report says why).
   - **Playwright (always run via `pw.mjs`):** `node $Q/pw.mjs <runDir>` (prints the log's last 3 lines). If it says the app is on a shared server, tell the user the specs may save or delete data there and ask for an explicit yes; with it, add `--yes` (also on the rerun), without it skip e2e. Never run `npx playwright test` directly — `pw.mjs` generates a temporary config that forces `video: 'on'` across all projects (size from `film` in the config, 720p by default; with `film.video: false` it forces `video: 'off'` and a screenshot of every test instead) and writes `pw/results.json` + `pw/run.log`, then deletes the temporary config afterwards.
   - Failures → **qa-cases** `mode: heal` with runDir, configPath, feature. If it fixed anything, rerun `node $Q/pw.mjs <runDir>` once (the whole specDir, so results.json stays complete).
   - Load: `node $Q/load.mjs <runDir> --plan`. Local with `shared: false` in the plan → `node $Q/load.mjs <runDir>`. If the plan says `shared: true` (the "local" URL is a dev/stage host, not this machine), treat it exactly like stage. Stage → show the plan, wait for the user's yes, then `node $Q/load.mjs <runDir> --yes`. Never add `--yes` without that yes. The script refuses stage without `--yes` and refuses write endpoints on stage.

   - **Film** (manual cases; needs the app up and `agent-browser` on PATH; after Playwright, never in parallel with it, because both log in): `node $Q/film.mjs <runDir> prepare` (one line; it logs in again and writes `videos/plan.json`). If it planned cases, dispatch **qa-film** (when `plan.json` says `shared: true` it must not save, book or delete anything; remind the user the walkthrough stops before such steps) with `runDir` and `qaRoot`. Always run `node $Q/film.mjs <runDir> collect` afterwards (one line: done, partial, failed, missing), even if `ffprobe`/`ffmpeg` are absent (unscaled `.mp4` files are still attached). Videos are 720p by default (`film: {width, height}` in the config to change it). `film: {video: false}` switches videos off: Playwright takes screenshots, `plan.json` has `mode: images`, qa-film screenshots every step, and the report shows images. Tell qa-film nothing extra: it reads the mode from `plan.json`. If preflight says PLAYWRIGHT NOT INSTALLED, run its command in `e2e/` first (it only adds `e2e/node_modules` and `e2e/package.json`), then rerun preflight. If preflight says NOT SIGNED IN, show the user its hint (credentials, `.auth/login-failure.png`, `E2E_LOGIN_MANUAL=1`, or `init-project.mjs --refresh-login` for an old `global-setup.ts`) before running e2e.

6. **Review**: `node $Q/chunks.mjs <runDir>` prints `Review estimate: N tokens in K chunks` — tell the user this line. Then `node $Q/reviewcache.mjs <runDir> restore <label>`, where the label is the review model (`sonnet`, or `opus` with `--deep`) on Claude Code, and `cursor`, `antigravity` or `grok` on those hosts. It prints `review cache: <n> reused · review: <ids>`: dispatch **qa-review** only for the listed ids (with `review: none`, dispatch neither **qa-review** nor **qa-plain**). On `review cache error`, dispatch every id in `<runDir>/chunks/index.json`. Dispatch **up to 4 per message**, with: `chunkPath=<runDir>/chunks/<id>.txt`, `rulesFiles=` the project rulesFiles (absolute, from the config root), `outPath=<runDir>/findings/<id>.json`.

   **Plain language** (after all review agents finish): dispatch **qa-plain** with runDir and the listed chunk ids only. It rewrites each finding's `why` and `fix` for people into `<runDir>/plain/`. Then run `node $Q/plain.mjs <runDir>` to merge them; it skips any file that does not line up and keeps the reviewer's wording under `orig`. Then run `node $Q/reviewcache.mjs <runDir> save`.

   **Prove** (after all review agents finish): `node $Q/unit.mjs <runDir> plan prove`. If it planned items, dispatch **qa-unit** with `mode: prove`, runDir and configPath. Then run `node $Q/unit.mjs <runDir> run prove`, which prints a line such as `2 confirmed · 1 not-reproduced`.

   **Council** (only with `--council`; after Prove): run the `review-council` skill on the whole feature, not a diff. Give every reviewer `cat <runDir>/chunks/*.txt` as the source bundle and a context file with the feature's purpose (from its docs). Verify each finding against the code, then write `<runDir>/council.json`: `{scope, reviewers:[{name, model, status: ok|failed, note}], findings:[{severity: P0-P3, sources:[codex|gemini|sec|perf|logic|reg|rob], title, file, line, why, fix}], disagreements:[text], dismissed:[{sources, title, file, line, reason}]}`. Write every `why` and `fix` by the rules in `agents/qa-plain.md`. The report's Council review tab shows it. Do not apply fixes; this is review only.

7. **Report**: `node $Q/cost.mjs <runDir>`, then `node $Q/trend.mjs <runDir>` (it adds this run to `<knowledge dir>/<feature>.trend.jsonl`), then `node $Q/report.mjs <runDir>`.

8. **Learn + Record created files**: copy `<runDir>/map.json` to `<knowledge dir>/<feature>.map.json`. Run `node $Q/files.mjs <runDir> record` so `<runDir>/created.json` snapshots every task-generated file for `/qa-files`. Update `<knowledgePath>` (create if missing), keeping it under 60 lines:
   - date, verdict, unit tests passed/total and coverage % (from the trend line), the run price and tokens per model (the `cost:` line as printed)
   - where the feature lives (one line per main file), endpoints
   - flaky specs and app bugs found (from heal.json outcomes), findings confirmed by a unit test, known false positives (including findings `not-reproduced` by a test)
   Edit only those sections; keep what earlier runs wrote unless it is now wrong.

9. **Reply** (short):
   - report path (`<runDir>/index.html`) and verdict, and that `/qa-zip` packs it for sharing
   - e2e pass/fail, unit test status, checks with errors
   - top 3 issues (title + file:line) — from `node -e` on findings, high first
   - the `cost:` line as printed (price and tokens per model)
   - unit: proof results (confirmed / not reproduced), new unit tests added, coverage %, mutation score if run
   - new uncommitted files to review: `git -C <repo> status --short` for each repo (e2e specs, `*.qa.spec.ts` + their `test-qa-*.ts`/`tsconfig.qa-*.spec.json`, `test_qa_*.py`), plus mention `/qa-files` to archive, keep, or safely clean up generated files.
