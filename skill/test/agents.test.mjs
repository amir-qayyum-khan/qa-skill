import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..', '..');

test('agents pin no model, and Claude Code dispatch names a tier for each', () => {
  const line = readFileSync(join(root, 'skill', 'SKILL.md'), 'utf8').split('\n').find((l) => l.startsWith('- **Claude Code:** dispatch'));
  for (const f of readdirSync(join(root, 'agents'))) {
    assert.doesNotMatch(readFileSync(join(root, 'agents', f), 'utf8').split('---')[1], /^model:/m, f);
    assert.ok(line.includes(f.replace('.md', '')), f);
  }
});

test('dispatch lines name the tiers', () => {
  const lines = readFileSync(join(root, 'skill', 'SKILL.md'), 'utf8').split('\n');
  const claude = lines.find((l) => l.startsWith('- **Claude Code:** dispatch'));
  assert.match(claude, /`qa-scout`\/`qa-plain` → `haiku`/);
  assert.match(claude, /`qa-review` → `sonnet` \(`opus` with `--deep`\)/);
  assert.match(claude, /`qa-film` → `haiku` \(`sonnet` on a shared server\)/);
  assert.match(lines.find((l) => l.startsWith('- **Cursor:** dispatch')), /composer-2\.5/);
});
