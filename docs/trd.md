# QA Agent — TRD

## Approaches considered
| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | User-level `/qa` skill + subagents + one `qa.config.json` per project | Generic, cheap to change; per-machine install | **Picked** |
| B | Same, packaged as a plugin | Shareable, but packaging overhead before it's proven | Later, if teams adopt it |
| C | Playwright test agents only | Covers specs only — no quality, load, report | **Not used**: drives a live browser with a page snapshot per step, which is token-heavy for spec authoring |

## Design decisions
| Decision | Consequence |
|---|---|
| Whole feature every run | Scope = every file/method the feature map lists (frontend + backend). Big files are split by method using the graph's line ranges, never sent whole; chunks ≤ ~20k tokens each, reviewed by Sonnet (Opus with `--deep`) one at a time with only the domain rules + chunk in context. Token estimate (`chars/4`) is printed before the review starts. |
| Symlinked skills/agents in `~/.claude` | `install.mjs` links `skill/` and `agents/qa-*.md`; repo edits are live without reinstall. |
| Failure healing via `error-context.md` | Playwright writes `error-context.md` (page snapshot + error) for each failure; healing reads that file without driving a live browser. |
| Exact token accounting from transcripts | Transcripts (`~/.claude/projects/<proj>/<session>.jsonl` and `<session>/subagents/*.jsonl`) record model + usage per message. Headroom `/stats` adds global compression savings if running. |
| Graphify query + AST refresh | Scout uses `graphify query --budget 1500`; `graphify --update` runs when the graph is older than the repo's last commit (AST-only, no LLM cost). |
| Preflight checks | Checks app URLs, `e2e/.env.e2e`, and graph freshness; if the app is down, prints `startCommands` and runs only offline steps (static checks, unit tests, review). |
| Bearer token from Playwright `storageState` | `load.mjs` reads `localStorage.token` from `e2e/.auth/storageState.json` and passes it to k6 via `QA_TOKEN` env var (never written to `script.js` on disk). |
| Safe load defaults | k6 hits GET endpoints only unless `--load-writes` is passed (never allowed on `stage`). Stage runs require an explicit `--yes` after showing `--plan`. |
| Feature lookup | `start.mjs` accepts a key, an alias, a folder/file path or a free-text description. A path becomes a whole-folder feature saved to `qa.config.json` (`paths`, key = last two path segments). An unknown description goes to `find.mjs`, which runs `graphify query` per repo when a graph exists, else a keyword `git grep` ranked by folder, prints ≤25 lines, and the orchestrator confirms the feature with the developer before saving it. |
| Playwright command | Default `npx playwright`; if `node_modules/.bin` is missing (drives without symlinks) `playwrightCli()` runs `@playwright/test/cli.js` directly. |
| Feature config mapping | `qa.config.json → features` maps names/aliases to catalog file, spec folder, and doc folder. |
| Flexible `--cases` input | Accepts `.md`, `.csv`, `.txt`, `.xlsx` (via `xlsx2csv.py`), a Google Sheet link (Drive connector), or pasted text. |

## Parts
```
qa-agent/
  skill/
    SKILL.md            orchestrator: reads config, runs steps, keeps context small
    bin/                deterministic Node/Python scripts (zero LLM tokens)
    lib/util.mjs        shared config loader, command runner, JSON/HTML helpers
    template/           report stylesheet and Karma coverage wrapper
    test/               node:test suite and self-contained fixtures
  agents/
    qa-scout.md         model: haiku   — feature map
    qa-cases.md         model: sonnet  — test cases + Playwright specs
    qa-unit.md          model: sonnet  — proof and coverage-fill unit tests
    qa-review.md        model: sonnet  — weaknesses, logic, refactoring, perf
    qa-plain.md         model: haiku   — plain-language rewrite of findings
    qa-film.md          model: haiku   — captioned manual walkthrough videos
  projects/<project>/
    qa.config.json      repo paths, commands, URLs, load limits
    knowledge/<feature>.md   what the agent learned (shared via git)
  runs/<project>/<feature>/<date>/   run output + report (gitignored)
  install.mjs           links skill/ and agents/ into ~/.claude
  docs/                 design docs
```
- One repo serves every project; a new project = a new `projects/<name>/qa.config.json`.
- Generated test cases and specs land in the project's own e2e/unit suite and stay uncommitted for developer review.

## Model routing (token plan)
| Step | Who | Why this model |
|---|---|---|
| Feature map | `qa-scout` · **Haiku** | Lookup work: graphify query, grep, git log. Cheapest. |
| Tools (lint, tests, coverage, mutation, k6, semgrep) | `skill/bin/*.mjs` · **no LLM** | Deterministic; output goes to files, only counts reach the model. |
| Test cases + specs + unit tests | `qa-cases`, `qa-unit` · **Sonnet** | Writing code to existing fixtures/patterns. |
| Spec fix-up | `qa-cases` · **Sonnet** | Reads `error-context.md`; one retry per failing spec, then labels it app bug or spec bug. |
| Code review | `qa-review` · **Sonnet** (Opus with `--deep`) | Judgement on logic and domain rules; reads one ≤20k-token chunk at a time. |
| Plain-language rewrite | `qa-plain` · **Haiku** | Rewrites findings clearly without adding or dropping facts. |
| Manual walkthrough videos | `qa-film` · **Haiku** (Sonnet on a shared server) | Drives `agent-browser` for manual cases. |
| Report | `report.mjs` · **no LLM** | Static HTML generation from JSON. |
| Orchestration | main session | Only passes file paths between steps. |

## Token rules
- Agents exchange **file paths**, not file contents. Each subagent returns ≤ 15 lines; detail lives in the run directory.
- Graph first: `graphify query "<feature>" --budget 1500`; read source only for files the map lists.
- `knowledge/<feature>.map.json` is cached; a fresh map skips the scout when mapped files have no new commits.
- Tool output is summarised by scripts before any model sees it.

## Safety
- Load target is **local by default**. `stage` requires `--target stage` and user confirmation (`--yes`) after reviewing the plan. Any other URL is refused. Write endpoints are never allowed on `stage`.
- The agent writes only to the project's configured `e2e/` and new `*.qa.spec.ts` / `test_qa_*.py` unit tests, plus `projects/<p>/knowledge/` and `runs/`. Never commits, never edits app code.
- Graph refresh (`graphify --update`) is AST-only for code: no LLM tokens.
