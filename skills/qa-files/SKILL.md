---
name: qa-files
description: Lists, bundles, keeps, or safely deletes non-config task files created by /qa (generated specs, unit proofs/fills) while protecting project configs, .env files, committed code, and user-edited files. Use when the user types /qa-files or asks to clean up or archive QA-generated files.
---

# /qa-files — Manage Task-Generated QA Files

Safely inspect, archive (`bundle`), keep (`keep`), or delete (`clean`) ONLY the untracked test files created by a `/qa` run — never touching project configs (`e2e/.env*`, `playwright.config.*`, `global-setup.*`, `fixtures/`, `qa.config.json`), committed files, or `qa-skill` itself.

## Hard Safety Rules

- **Always preview first:** Run `list` or dry-run `clean` (no `--apply`) and show the user the full table of files and statuses (`cleanable`, `modified-by-user`, `tracked-in-git`, `kept`, `modified-tracked` and `new-catalog`; catalog files are never deleted).
- **Explicit confirmation required:** NEVER run `clean --apply` or `--force-modified` until the user explicitly confirms in chat.
- **Never delete protected/config files:** Even if the user asks to clean up everything, only use `files.mjs`, which enforces the protected denylist and git-untracked checks.

## Commands

Resolve `$Q` to `<qaRoot>/skill/bin` (from `~/.claude/skills/qa/bin`, `~/.cursor/skills/qa/bin`, `~/.gemini/config/skills/qa/bin`, or `~/.grok/skills/qa/bin`). Use `latest` for the most recent run in `$PWD`, or pass `<runDir>`.

- **Inspect status:**
  `node $Q/files.mjs latest list`
- **Archive before cleaning (copies generated files + `catalog.patch` into `<runDir>/bundle/`):**
  `node $Q/files.mjs latest bundle`
- **Keep specific files (or `all`) so `clean` skips them (`--stage` also runs `git add`):**
  `node $Q/files.mjs latest keep <path...> [--stage]`
- **Dry-run cleanup (shows what would be deleted vs skipped):**
  `node $Q/files.mjs latest clean`
- **Apply cleanup (ONLY after user confirms):**
  `node $Q/files.mjs latest clean --apply [--include-run]`
  (Pass `--force-modified` ONLY if the user explicitly confirms deleting `modified-by-user` files.)
