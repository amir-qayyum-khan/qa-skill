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
