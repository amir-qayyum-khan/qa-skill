# QA Agent — App flow

```
/qa <feature> [--cases <file>] [--only quality,tests,load,manual] [--target local|stage]
 │
 0. Preflight (no LLM) backend :8000 and frontend :4200 up? · e2e/.env.e2e present? · seed login works?
 │            down → print start commands, continue with steps that need no app (3 static, 6)
 1. Load      qa-agent/projects/<p>/qa.config.json · knowledge/<feature>.md · project CLAUDE.md
 │            (project picked by matching the current directory to config repo paths)
 │            graph older than last commit? → graphify --update (no LLM for code)
 2. Map       qa-scout (Haiku) → runs/.../map.json
 │            files, components, endpoints, models, existing tests, catalog file, authors
 │            (skipped when knowledge map is fresh)
 3. Checks    checks.mjs → runs/.../tools/*.out           ┐ run in
 │            lint · ruff · bandit · semgrep · existing tests  │ parallel
 4. Cases     qa-cases (Sonnet)                                │
 │            supplied cases + catalog + map → merged list     │
 │            writes new catalog bullets + Playwright specs    │
 │            + k6 script for the endpoints                    ┘
 5. Run       Playwright (feature specs, screenshots at key steps)
 │            failing spec → healer once → still failing: app bug or spec bug, labelled
 │            k6 → local; stage only with --target stage + a yes after showing the plan
 6. Review    qa-review (Sonnet) — feature files + tool summaries
 │            → findings.json: weakness, refactor, perf, domain-rule breaks
 7. Report    render-report.mjs → qa-agent/runs/<p>/<feature>/<date>/index.html (+ pages, screenshots)
 8. Learn     update qa-agent/projects/<p>/knowledge/<feature>.md (map, flaky spots, known bugs, run cost)
 │
 └ Reply: report path, pass/fail counts, top 3 issues, tokens used
```

Partial runs: `--only` skips steps; step 2 always runs (cached when possible).
Failures in one step never stop the others; the report shows the step as "not run" with the reason.
