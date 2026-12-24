# QA Cost Reduction Implementation Plan

**Goal:** Cut the token cost of a `/qa` run on Claude Code, Cursor and Antigravity without lowering report quality on the risky steps.

**Architecture:** Make cost measurable first (price-weighted `cost.mjs`). Then route cheap steps to cheap models per host, reuse review findings for unchanged code chunks, batch `qa-film` shell calls, and install real Antigravity agents.

**Tech Stack:** Node.js 24 ES modules, built-in modules only, `node:test`.

**Spec:** No separate spec file. The decisions below are the spec.

## Decisions

| Step | Claude Code | Cursor | Antigravity | Grok |
|---|---|---|---|---|
| `qa-scout`, `qa-plain` | `haiku` | `composer-2.5` | `flash` | user's model |
| `qa-film`, local app | `haiku` | `composer-2.5` | `flash` | user's model |
| `qa-film`, shared server | `sonnet` | user's model | inherit | user's model |
| `qa-cases`, `qa-unit` | `sonnet` | user's model | inherit | user's model |
| `qa-review` | `sonnet`, `opus` with `--deep` | user's model | inherit | user's model |

This reverses part of commit 508e474, which stopped setting models outside Claude Code.

## Global Constraints

- Node `.mjs`, built-in modules only, must work on Linux, macOS and Windows. No shell chaining (`&&`) in agent instructions: `qa-film` also runs under PowerShell.
- Full test run: `node --test 'skill/test/*.test.mjs'`.
- Agent files in `agents/` never carry `model:` frontmatter (enforced by `skill/test/agents.test.mjs`).
- No AI attribution in commits. Never commit `runs/` or `projects/<name>/` data.
- Create a branch before the first commit; the work starts on `main`.
- Antigravity tool names, from its Claude Code migration doc: `Read`/`Glob`/`Grep` to `read_file`, `Edit` to `edit_file`, `Write` to `write_file`, `Bash` to `run_command` and `manage_task`. An unknown tool name can hang a subagent.

## Review Focus

- A chunk's code is unchanged but a rules file changed: it must be reviewed again (Task 3).
- A review agent failed and wrote no findings, or wrote invalid JSON: nothing is cached (Task 3).
- A user has their own `~/.gemini/config/agents/qa-review.md`: install refuses and changes nothing (Task 5).
- A model has no known price, or the host writes no transcripts: output says unpriced or not tracked, never `$0` or `0 tokens` (Task 1).
- `agent-browser` fails inside a batched film command: non-zero exit, later commands do not run (Task 4).

---

### Task 0: Baseline (run by the user, costs tokens)

- [ ] After Task 1 and before Task 2, run one full `/qa <feature>` on Claude Code and keep the `cost:` line. Pick a feature you will run again after Task 4.

---

### Task 1: Price-weighted cost

**Files:**
- Modify: `skill/bin/cost.mjs`
- Test: `skill/test/cost.test.mjs`

**Interfaces:**
- Produces: `priceUsage(lines: string[], sinceIso: string): { usdByModel: Record<string, number|null>, usd: number }`. `usd` sums priced models only. `buildCost` adds `usdByModel` and `usd` to `cost.json`. `sumUsage` keeps its current return shape.

Prices in USD per million tokens, matched by model-id prefix. Each message (deduplicated by id, as in `sumUsage`) is priced on its own.

| Prefix | Input | Output | Cache read |
|---|---|---|---|
| `claude-opus-5-5`, `claude-opus-5-6` | 4 | 20 | 0.20 |
| `claude-sonnet-5-5`, `claude-sonnet-5-6` | 2 | 10 | 0.10 |
| `claude-haiku-5-5`, prompt up to 100,000 tokens | 0.10 | 0.50 | 0.01 |
| `claude-haiku-5-5`, prompt over 100,000 tokens | 0.50 | 2.50 | 0.05 |

Cache writes: `usage.cache_creation.ephemeral_1h_input_tokens` at 2x input, `ephemeral_5m_input_tokens` at 1.25x. Without the `cache_creation` object, price `cache_creation_input_tokens` at 1.25x. Prompt size is input + cache write + cache read.

- [ ] **Step 1: Write the failing tests**

```js
const msg = (id, model, usage) => JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', message: { id, model, usage } });
const SINCE = '2026-12-01T00:00:00Z';

test('each cache write TTL and cache reads have their own price', () => {
  const r = priceUsage([msg('a', 'claude-sonnet-5-6', { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6,
    cache_creation_input_tokens: 2e6, cache_creation: { ephemeral_1h_input_tokens: 1e6, ephemeral_5m_input_tokens: 1e6 } })], SINCE);
  assert.equal(r.usd.toFixed(2), '18.60'); // 2 + 10 + 0.10 + 4 + 2.50
});

test('haiku switches price card above 100k prompt tokens', () => {
  assert.equal(priceUsage([msg('a', 'claude-haiku-5-5', { input_tokens: 100_000 })], SINCE).usd.toFixed(3), '0.010');
  assert.equal(priceUsage([msg('b', 'claude-haiku-5-5', { input_tokens: 100_001 })], SINCE).usd.toFixed(3), '0.050');
});

test('an unknown model is unpriced, not free', () => {
  const r = priceUsage([msg('a', 'mystery-1', { input_tokens: 10 })], SINCE);
  assert.equal(r.usdByModel['mystery-1'], null);
});
```

- [ ] **Step 2:** `node --test skill/test/cost.test.mjs` fails: `priceUsage` is not exported.
- [ ] **Step 3:** Implement. The CLI line becomes `cost: ~$<usd> · <tokens> tokens · <model> <tokens> ($<usd>|unpriced) · …`. When `byModel` is empty it prints exactly `cost: not tracked on this host (check the host's usage panel)`.
- [ ] **Step 4:** Test passes. Update the README "Token tracking" bullets to match the two outputs.
- [ ] **Step 5:** Commit `Price QA run cost by model and token type`.

---

### Task 2: Model routing on Claude Code and Cursor

**Files:**
- Modify: `skill/SKILL.md` ("Subagent dispatch", steps 5 and 6, the usage line), `skills/qa-video/SKILL.md` (step 4), `skill/bin/film.mjs` (the `film plan:` line), `skill/bin/start.mjs` (`parseArgs`), `README.md` (Cost table and tips)
- Test: `skill/test/agents.test.mjs`, `skill/test/start.test.mjs`

**Interfaces:**
- Produces: `/qa --deep` flag, recorded in `run.json` `flags`. `film.mjs prepare` output ends with ` · shared server` when `plan.shared` is true.

- [ ] **Step 1: Write the failing tests**

```js
// agents.test.mjs
test('dispatch lines name the tiers', () => {
  const lines = readFileSync(join(root, 'skill', 'SKILL.md'), 'utf8').split('\n');
  const claude = lines.find((l) => l.startsWith('- **Claude Code:** dispatch'));
  assert.match(claude, /`qa-scout`\/`qa-plain` → `haiku`/);
  assert.match(claude, /`qa-review` → `sonnet` \(`opus` with `--deep`\)/);
  assert.match(claude, /`qa-film` → `haiku` \(`sonnet` on a shared server\)/);
  assert.match(lines.find((l) => l.startsWith('- **Cursor:**')), /composer-2\.5/);
});

// start.test.mjs
test('--deep is a flag, not part of the feature name', () => {
  const a = parseArgs(['checkout', '--deep']);
  assert.equal(a.feature, 'checkout');
  assert.deepEqual(a.flags, ['--deep']);
});
```

- [ ] **Step 2:** Run both files; both new tests fail.
- [ ] **Step 3:** Implement. Claude line: `qa-scout`/`qa-plain` → `haiku`, `qa-cases`/`qa-unit` → `sonnet`, `qa-review` → `sonnet` (`opus` with `--deep`), `qa-film` → `haiku` (`sonnet` on a shared server). Cursor line: set model `composer-2.5` for `qa-scout`, `qa-plain` and local `qa-film`; never set a model for the rest; if the plan rejects the model, dispatch without one. Add to it: check the subagent task card for the model that ran (legacy request-based plans without Max Mode use Composer for every subagent). `qa-video` step 4 follows the same film rule. README tips: start `/qa` in a fresh Sonnet session, and use `--only quality` or `--only tests` for routine runs.
- [ ] **Step 4:** Full test run passes.
- [ ] **Step 5:** Commit `Route cheap QA steps to cheaper models`.

---

### Task 3: Review cache

**Files:**
- Create: `skill/bin/reviewcache.mjs`, `skill/test/reviewcache.test.mjs`
- Modify: `skill/SKILL.md` (step 6), `skill/bin/start.mjs` (`parseArgs`), `README.md`
- Test: `skill/test/start.test.mjs`

**Interfaces:**
- Consumes: `chunks/index.json`, `chunks/<id>.txt`, `findings/<id>.json`, `run.json` (`project`, `feature`, `flags`), `loadConfig(project).rulesFiles` (resolve them the same way step 6 passes them to `qa-review`).
- Produces:
  - `reviewKey(chunkText: string, inputs: string[], model: string): string` (sha256 hex; each part length-prefixed so boundaries cannot collide)
  - `restore(runDir, { model, cacheFile, inputs }): { hits: string[], misses: string[] }`
  - `save(runDir, { cacheFile }): number` (entries stored)
  - CLI: `node reviewcache.mjs <runDir> restore <model-label>` prints `review cache: <n> reused · review: c002 c003` (or `· review: none`). `node reviewcache.mjs <runDir> save` prints `review cache: <n> saved`.

Design:
- `cacheFile` is `projects/<project>/knowledge/<feature>.reviews.json` (gitignored; findings quote user code).
- `inputs` are the contents of every rules file, `agents/qa-review.md` and `agents/qa-plain.md`.
- Key on content, never on chunk id (`c001` is positional). Chunk text carries line numbers, so moved code misses and cached `line` values stay correct.
- `restore` writes hits to `findings/<id>.json` and writes `<runDir>/reviewcache.json` (`{id: key}`) for `save` to read.
- `save` rewrites the cache file with this run's entries only, so it cannot grow without bound. An entry is stored only when `findings/<id>.json` parses to an array (`[]` included) and, if non-empty, every item has `orig` (the plain rewrite was merged).
- `--refresh-review` makes `restore` report every chunk as a miss.

- [ ] **Step 1: Write the failing tests** (fixture: a temp run folder with two chunks and one rules string)

```js
test('a saved review is restored, and only for identical code, rules and model', () => {
  const run = fixture({ c001: 'a', c002: 'b' });
  const opts = { model: 'sonnet', cacheFile: join(run, 'cache.json'), inputs: ['rules v1'] };
  assert.deepEqual(restore(run, opts), { hits: [], misses: ['c001', 'c002'] });
  writeFindings(run, 'c001', [{ title: 't', orig: {} }]);
  writeFindings(run, 'c002', []);
  assert.equal(save(run, opts), 2);
  assert.deepEqual(restore(run, opts).hits, ['c001', 'c002']);
  assert.deepEqual(restore(run, { ...opts, inputs: ['rules v2'] }).hits, []);
  assert.deepEqual(restore(run, { ...opts, model: 'opus' }).hits, []);
});

test('missing, invalid or unrewritten findings are not cached', () => {
  const run = fixture({ c001: 'a', c002: 'b', c003: 'c' });
  const opts = { model: 'sonnet', cacheFile: join(run, 'cache.json'), inputs: [] };
  restore(run, opts);
  writeFileSync(join(run, 'findings', 'c002.json'), '{not json');
  writeFindings(run, 'c003', [{ title: 'no orig' }]);
  assert.equal(save(run, opts), 0);
});
```

Plus: `--refresh-review` in `run.json` `flags` gives all misses, and `parseArgs(['checkout', '--refresh-review']).feature === 'checkout'`.

- [ ] **Step 2:** Run; fails on the missing module.
- [ ] **Step 3:** Implement. Register `--refresh-review` in `parseArgs`. In `SKILL.md` step 6: run `restore` first with the label of the review model (`sonnet`/`opus` on Claude Code; `antigravity`, `cursor` or `grok` elsewhere, since scripts cannot see the user's model), dispatch `qa-review` and `qa-plain` for the listed ids only, run `plain.mjs`, then `save`, then Prove. With `review: none`, dispatch neither agent. README: state what is cached, the bypass flag, and that changing models on a non-Claude host needs `--refresh-review`.
- [ ] **Step 4:** Full test run passes.
- [ ] **Step 5:** Commit `Reuse review findings for unchanged chunks`.

---

### Task 4: Batch `qa-film` commands

**Files:**
- Modify: `skill/bin/film.mjs`, `agents/qa-film.md` (steps 4 to 6)
- Test: `skill/test/film.test.mjs`

**Interfaces:**
- Produces:
  - `filmStep(session: string, phase: 'before'|'after', text: string|undefined, run = runSyncCross): string`
  - CLI `film.mjs before <session> <caption>`: caption, `wait 600`, `snapshot -i`; returns the snapshot.
  - CLI `film.mjs after <session> [<caption>]`: `wait 800`, then caption and `wait 1500` when a caption is given.
  - Both throw on the first non-zero `agent-browser` exit; the CLI prints `film error: …` and exits 1. `\n` in captions works as it does for `caption`.

- [ ] **Step 1: Write the failing tests** with a fake `run` that records `cmd` arrays: the `before` order is `eval`, `wait 600`, `snapshot -i`; `after` without text is only `wait 800`; `after` with text is `wait 800`, `eval`, `wait 1500`; a `run` returning `{ status: 1 }` on the first call makes `filmStep` throw after one call.
- [ ] **Step 2:** Run; fails.
- [ ] **Step 3:** Implement, then rewrite `qa-film.md` step 5 as: `before` with `"Step i/n: <action>"`, the direct `agent-browser` click or fill, then `after` (with `"Step i/n: <action>\nShould see: <expected>"` when the step has `expected`). Keep unchanged: images-mode screenshot points, "after a save or a reload, wait until the result is visible" (`agent-browser wait`, then `after`), one caption and no pauses for navigation-only steps, and every shared-server rule.
- [ ] **Step 4:** Full test run passes.
- [ ] **Step 5:** Commit `Batch film captions, waits and snapshots`.

---

### Task 5: Antigravity agents

**Files:**
- Modify: `install.mjs`, `skill/SKILL.md` (Antigravity dispatch line), `README.md`
- Test: `skill/test/install.test.mjs`

**Interfaces:**
- Produces: `toAntigravity(source: string): string` exported from `install.mjs`; antigravity `agentsDir` becomes `~/.gemini/config/agents`; result field `generatedAgents: string[]`.

Generated frontmatter: `name`, `description`, `tools` (mapped and deduplicated), `model` (`flash` for `qa-scout`, `qa-plain`, `qa-film`; else `inherit`), `subagent: true`, `mainAgent: false`. After the frontmatter, a marker line `<!-- generated by qa install.mjs -->`, then the source body unchanged.

- [ ] **Step 1: Write the failing tests:** a source with `tools: Bash, Read, Grep, Glob` yields exactly `run_command`, `manage_task`, `read_file`; an unmapped tool name throws; `qa-plain` gets `model: flash` and `qa-review` gets `model: inherit`; installing over an unmarked `qa-review.md` in the Antigravity agents folder throws and creates nothing for any client; installing twice over its own marked files succeeds.
- [ ] **Step 2:** Run; fails.
- [ ] **Step 3:** Implement. Extend the existing "taken" check to unmarked agent files before anything changes. Fixture agent files in the test need `name`, `description` and `tools` frontmatter. `SKILL.md`: Antigravity dispatches the named agent; for a shared-server film use a general subagent on the inherited model with `<qaRoot>/agents/qa-film.md`. Grok, and Antigravity when the named agent is missing: tell the subagent to read `<qaRoot>/agents/<name>.md` itself instead of passing its text. README: re-run `node install.mjs` after a pull, since these are copies.
- [ ] **Step 4:** Full test run passes.
- [ ] **Step 5: Smoke test in real Antigravity (user).** Install, run `/qa <feature> --only manual`. Pass when the agents appear in `/agents`, run without hanging, `qa-film` can drive the browser under the default command policy, and the subagents show the expected model. If it fails, fix tool names or policy before merging.
- [ ] **Step 6:** Commit `Install Antigravity agents with model tiers`.

---

### Task 6: Decide on `qa-plain` (user decision, no code)

- [ ] Show `orig` next to `why` and `fix` for the 11 findings in `runs/dash/headings/20261222-1803/findings/c001.json` and `c002.json`.
- [ ] Ask the user whether to keep `qa-plain`. Removing it would be a separate change.

---

## Done when

- [ ] Full test run passes.
- [ ] A second `/qa` on unchanged code prints `review: none`.
- [ ] The `cost:` line for the Task 0 feature is compared with the baseline and reported to the user.
