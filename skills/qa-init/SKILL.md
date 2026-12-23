---
name: qa-init
description: Scaffolds a project's e2e folder structure (specs, catalog, fixtures, .auth, .env.e2e.example, starter Playwright config if missing) and starter qa.config.json without overwriting existing files. Use when the user asks to set up QA in a project or runs /qa-init.
---

# /qa-init — Project Setup

Set up the required `e2e/` directories, `.env.e2e.example`, and `projects/<name>/qa.config.json` in the current project safely (never overwrites existing files).

## Steps

1. Resolve the `qa-skill` root folder from whichever skill symlink exists:
   - Claude Code: `~/.claude/skills/qa/..` (PowerShell: `$env:USERPROFILE\.claude\skills\qa\..`)
   - Cursor: `~/.cursor/skills/qa/..` (PowerShell: `$env:USERPROFILE\.cursor\skills\qa\..`)
   - Grok: `~/.grok/skills/qa/..` (PowerShell: `$env:USERPROFILE\.grok\skills\qa\..`)
   - Antigravity: `~/.gemini/config/skills/qa/..` (PowerShell: `$env:USERPROFILE\.gemini\config\skills\qa\..`)

2. Get the app URLs. If the user did not give them, **ask before running** (never silently use defaults):
   - **Frontend (UI) URL** (e.g. `http://127.0.0.1:4200`), or "none" for a backend-only project.
   - **Backend URL** (e.g. `http://127.0.0.1:8000/api/`), or "none" for a UI-only project.
   - At least one is required. Prefer `127.0.0.1` over `localhost` (avoids IPv6 `::1` issues on Windows).

3. Run the project initializer in the project root:
   ```bash
   node <qaRoot>/scripts/init-project.mjs "$PWD"
   ```
   Add `--frontend-url <url>` / `--no-frontend` and `--backend-url <url>` / `--no-backend` from the answers above.
   (Other optional flags: `--name <project-name>`, `--e2e <relative-e2e-dir>`, `--refresh-login`, `--no-install`.)
   It also installs Playwright and Chromium into the e2e folder (its own `package.json`; the app's is not touched). That can take a few minutes. Pass `--no-install` to skip it.

4. Show the user what was created (`+ created`) vs kept (`= kept`), and ask them to:
   - Copy `<e2eDir>/.env.e2e.example` to `<e2eDir>/.env.e2e` and fill in real test credentials / seeded IDs.
   - Edit `projects/<name>/qa.config.json` to add their real features (`aliases`, `catalog`, `specDir`), and lint/unit checks (URLs live in `app.frontendUrl` / `app.backendUrl`).
   - Start the app and run `/qa <feature>`.
