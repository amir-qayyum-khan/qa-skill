---
name: qa-zip
description: Zips the latest /qa report with its screenshots and videos so it can be shared with someone else. Use when the user types /qa-zip or asks to zip, export, send or share a QA report.
---

# /qa-zip: share a QA report

Resolve `$Q` to `<qaRoot>/skill/bin` (from `~/.claude/skills/qa/bin`, `~/.cursor/skills/qa/bin`, `~/.gemini/config/skills/qa/bin`, or `~/.grok/skills/qa/bin`).

Run `node $Q/share.mjs latest` from the project folder, or pass a `<runDir>` instead of `latest`. Add `--out <file.zip>` to choose where it goes.

Then tell the user:
- the zip path and size, and any broken links the command reported;
- the recipient unzips it and opens `index.html`;
- videos, screenshots and findings show real app data and code details, so send it only to people allowed to see them.

The zip holds the report pages, what they link to, and every video. Source chunks, configs, logs and Playwright traces (they can hold logins) are left out. Do not add them by hand, and do not upload the zip anywhere unless the user asks.
