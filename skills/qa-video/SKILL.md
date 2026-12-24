---
name: qa-video
description: Re-records only the walkthrough videos (or step screenshots) of the latest /qa run, without re-running the map, checks, tests, load or review, so it costs a fraction of a full run. Use when the user types /qa-video or asks to redo, retry or fix the videos.
---

# /qa-video — Re-film the manual cases of the last run

Reuses `cases.json` from an earlier `/qa` run and films only the cases that have no good recording yet (missing, partial or failed). No mapping, checks, Playwright, load or review, so only the `qa-film` agent spends tokens. Then it rebuilds the report.

## Steps

Resolve `$Q` to `<qaRoot>/skill/bin` (`~/.claude/skills/qa/bin`, `~/.cursor/skills/qa/bin` `~/.gemini/config/skills/qa/bin` or `~/.grok/skills/qa/bin`). Run from the project root. Arguments: optional `<runDir>` (default: the latest run), `--all` (redo every case), `--ids a,b` (only those cases).

1. `runDir` = `node $Q/film.mjs <runDir|latest> where`. If it fails, tell the user to run `/qa <feature>` once first.
2. `node $Q/preflight.mjs <runDir>` (one line). The app must be up (frontend URL in the config) and `agent-browser` installed; if not, say so and stop. Do not start the app yourself.
3. `node $Q/film.mjs <runDir> prepare [--all] [--ids ...]` (one line; it signs in again and writes `videos/plan.json`).
   - `all N cases already filmed`: tell the user, and offer `--all`. Stop.
   - `no manual cases`: say so and stop.
4. Dispatch **qa-film** with `runDir` and `qaRoot` (and `ids` if the user gave them). On Claude Code set `model: haiku`, or `sonnet` when the `film plan:` line ends with `shared server`. On Cursor set `model: composer-2.5` for a local app and none on a shared server. On Antigravity and a shared server, use a general subagent told to read `<qaRoot>/agents/qa-film.md`, not the named agent (it runs on the `flash` tier). On any other host set no model (the user's selected model is used). It skips items marked `skip`.
5. `node $Q/film.mjs <runDir> collect` (one line: done, partial, failed, missing), then `node $Q/report.mjs <runDir>`.
6. Reply in at most 4 lines: report path, the collect line, and for each case that is not `done` its id and reason (from `<runDir>/videos/<id>.json`). When `plan.json` has `"shared": true`, say that cases which need a save were stopped on purpose.

Never edit specs, cases or app code here. To turn videos off, set `"film": { "video": false }` in the project config: the same command then takes step screenshots instead.
