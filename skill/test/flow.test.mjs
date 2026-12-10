import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingQuestions, saveAnswer } from '../bin/flow.mjs';

test('pendingQuestions drops answered and malformed entries', () => {
  const qs = [{ id: 'a', question: 'A?' }, { id: 'b', question: 'B?' }, { id: 'c' }, null];
  assert.deepEqual(pendingQuestions(qs, { a: { answer: 'x' } }).map((q) => q.id), ['b']);
  assert.deepEqual(pendingQuestions(undefined, {}), []);
});

test('saveAnswer stores the answer under flow.<feature>.<id> and keeps the rest', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-flow-'));
  mkdirSync(join(root, 'p'));
  writeFileSync(join(root, 'p', 'qa.config.json'), JSON.stringify({ name: 'p', keep: 1 }));
  process.env.QA_PROJECTS_DIR = root;
  saveAnswer('p', 'addr', 'open', 'How?', 'Menu > Bookings');
  const cfg = JSON.parse(readFileSync(join(root, 'p', 'qa.config.json'), 'utf8'));
  assert.equal(cfg.keep, 1);
  assert.deepEqual(cfg.flow.addr.open, { question: 'How?', answer: 'Menu > Bookings' });
});
