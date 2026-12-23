---
name: qa-skill
description: Use when asked to set up or run automated QA on one feature of an app (/qa, /qa-init, /qa-video, /qa-files, /qa-zip): installs the qa skill suite, then maps the feature, runs lint, security and unit checks, writes and heals Playwright specs, runs a k6 load test, films manual cases and writes an HTML report.
summary: Feature QA suite for Claude Code, Cursor, Antigravity and Grok - maps a feature, runs checks and Playwright e2e, films manual cases, reviews the code, and writes a plain-language HTML report. Asks you when it does not know how your app works.
version: 1.0.0
tags:
  - qa
  - testing
  - playwright
  - code-review
  - e2e
use_cases:
  - Run end-to-end QA on one feature of your app and get an HTML report
  - Generate and self-heal Playwright specs for a feature
  - Record captioned walkthrough videos of manual test cases
  - Re-film only the missing videos of the last run
---

# QA skill suite

This folder holds the whole suite: the `/qa` skill, its helper scripts and its subagents. Install it once, then use the four commands.

## Install (once)

1. From this folder run `node install.mjs`. It links `qa`, `qa-init`, `qa-video`, `qa-files`, `qa-zip` and the subagents into Claude Code, Cursor, Antigravity and Grok (it copies them when links are not allowed).
2. Run `node scripts/setup-prereqs.mjs` to see which video tools are missing. Add `--install` to install them.
3. Reload your agent so the new commands show up.

Needs Node.js 24 or newer and Git. Playwright is installed into your project's `e2e/` folder by `/qa-init`. `agent-browser`, `ffmpeg` and `ffprobe` are only needed for walkthrough videos; set `"film": { "video": false }` in the project config to use screenshots instead.

## Use

- `/qa-init` in your project creates the `e2e/` folder and `qa.config.json`.
- Put a test login in `e2e/.env.e2e` (copy `.env.e2e.example`).
- `/qa <feature>` runs the whole flow. If it cannot tell how to reach your feature, which account to use or what data must exist, it asks you and remembers the answers.
- `/qa-video` re-films only the missing walkthrough videos of the latest run.
- `/qa-files` lists, bundles or deletes the files `/qa` generated.
- `/qa-zip` zips the latest report with its screenshots and videos for sharing.

Full documentation: `README.md` in this folder.

## Hard rules

- Never edit application code and never commit.
- Never run real credentials against a shared server; set `"app": { "testEnv": true }` only for servers where creating test data is fine.
- Load tests against a non-local server need the user's explicit yes.
