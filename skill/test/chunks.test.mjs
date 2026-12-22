import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planChunks, buildChunks } from '../bin/chunks.mjs';

const sum = (a, s, e) => a.slice(s - 1, e).reduce((n, x) => n + x, 0);

function covered(chunks, lineCount) {
  const seen = new Array(lineCount + 1).fill(0);
  for (const c of chunks) for (let l = c.startLine; l <= c.endLine; l++) seen[l]++;
  return seen.slice(1).every((n) => n === 1);
}

test('three 8k symbols pack into 16k + 8k', () => {
  const lt = new Array(300).fill(80);
  const syms = [{ label: 'a', line: 1 }, { label: 'b', line: 101 }, { label: 'c', line: 201 }];
  const c = planChunks(300, syms, 20000, lt);
  assert.deepEqual(c.map((x) => [x.startLine, x.endLine, sum(lt, x.startLine, x.endLine)]), [[1, 200, 16000], [201, 300, 8000]]);
  assert.deepEqual(c[0].symbols, ['a', 'b']);
});

test('one 50k symbol splits into 3 chunks of at most 20k', () => {
  const lt = new Array(500).fill(100);
  const c = planChunks(500, [{ label: 'big', line: 1 }], 20000, lt);
  assert.equal(c.length, 3);
  assert.ok(c.every((x) => sum(lt, x.startLine, x.endLine) <= 20000));
  assert.ok(covered(c, 500));
});

test('a file with no symbols under the limit is one chunk', () => {
  const lt = new Array(100).fill(50);
  assert.deepEqual(planChunks(100, [], 20000, lt), [{ startLine: 1, endLine: 100, symbols: [] }]);
});

test('every line lands in exactly one chunk, header lines before the first symbol included', () => {
  const lt = Array.from({ length: 1000 }, (_, i) => (i * 37) % 90 + 1);
  const syms = [{ label: 'x', line: 40 }, { label: 'y', line: 41 }, { label: 'z', line: 600 }, { label: 'dup', line: 600 }];
  const c = planChunks(1000, syms, 5000, lt);
  assert.ok(covered(c, 1000));
  assert.ok(c.every((x) => sum(lt, x.startLine, x.endLine) <= 5000));
});

test('buildChunks writes numbered text and an index; small files of one repo share a chunk', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-ch-'));
  const run = mkdtempSync(join(tmpdir(), 'qa-run-'));
  writeFileSync(join(repo, 'a.ts'), 'function a() {}\nfunction b() {}\n');
  writeFileSync(join(repo, 'b.py'), 'x = 1\n');
  writeFileSync(join(repo, 'c.scss'), '.x{}\n');
  mkdirSync(join(repo, 'g'));
  writeFileSync(join(repo, 'g/graph.json'), JSON.stringify({ nodes: [
    { label: 'a()', source_file: 'a.ts', source_location: 'L1' }, { label: 'b()', source_file: 'a.ts', source_location: 'L2' }] }));
  const map = { files: [{ repo: 'app', path: 'a.ts', lang: 'ts' }, { repo: 'app', path: 'b.py', lang: 'py' }, { repo: 'app', path: 'c.scss', lang: 'other' }] };
  const index = buildChunks(map, { app: { path: repo, graph: 'g/graph.json' } }, run, 20000);
  assert.equal(index.chunks.length, 1);
  assert.deepEqual(index.chunks[0].files, ['a.ts', 'b.py']);
  assert.deepEqual(index.chunks[0].symbols, ['a()', 'b()']);
  const text = readFileSync(join(run, 'chunks', 'c001.txt'), 'utf8');
  assert.match(text, /^\/\/ app:a\.ts L1-2\n1: function a\(\) \{\}\n2: function b\(\) \{\}\n/);
  assert.match(text, /\/\/ app:b\.py L1-1\n1: x = 1/);
  assert.ok(index.estimateTokens > 0);
});

test('a file with a symbols list is reviewed only at those methods', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-ch-'));
  const run = mkdtempSync(join(tmpdir(), 'qa-run-'));
  const lines = ['import x;', 'class Big {', '  one() {', '    return 1;', '  }', '  heading() {', '    return 2;', '  }', '  three() {', '    return 3;', '  }', '}'];
  writeFileSync(join(repo, 'big.ts'), lines.join('\n') + '\n');
  mkdirSync(join(repo, 'g'));
  writeFileSync(join(repo, 'g/graph.json'), JSON.stringify({ nodes: [
    { label: 'Big', source_file: 'big.ts', source_location: 'L2' }, { label: '.one()', source_file: 'big.ts', source_location: 'L3' },
    { label: '.heading()', source_file: 'big.ts', source_location: 'L6' }, { label: '.three()', source_file: 'big.ts', source_location: 'L9' }] }));
  const map = { files: [{ repo: 'app', path: 'big.ts', lang: 'ts', symbols: ['heading'] }] };
  const index = buildChunks(map, { app: { path: repo, graph: 'g/graph.json' } }, run, 20000);
  assert.equal(index.chunks.length, 1);
  assert.deepEqual([index.chunks[0].startLine, index.chunks[0].endLine, index.chunks[0].symbols], [6, 8, ['.heading()']]);
  const text = readFileSync(join(run, 'chunks', 'c001.txt'), 'utf8');
  assert.match(text, /^\/\/ app:big\.ts L6-8\n6:   heading\(\) \{/);
  assert.ok(!text.includes('return 1') && !text.includes('return 3'));
});

test('symbols that match nothing fall back to the whole file', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-ch-'));
  const run = mkdtempSync(join(tmpdir(), 'qa-run-'));
  writeFileSync(join(repo, 'a.ts'), 'const a = 1;\nconst b = 2;\n');
  const index = buildChunks({ files: [{ repo: 'app', path: 'a.ts', lang: 'ts', symbols: ['nothing'] }] }, { app: { path: repo, graph: 'none.json' } }, run, 20000);
  assert.deepEqual([index.chunks[0].startLine, index.chunks[0].endLine], [1, 2]);
});

test('JavaScript files are chunked for review', () => {
  const repo = mkdtempSync(join(tmpdir(), 'qa-ch-js-'));
  const run = mkdtempSync(join(tmpdir(), 'qa-ch-run-'));
  writeFileSync(join(repo, 'a.js'), 'function a() {}\n');
  const map = { files: [{ repo: 'app', path: 'a.js', lang: 'js' }] };
  const index = buildChunks(map, { app: { path: repo, graph: 'none.json' } }, run, 20000);
  assert.deepEqual(index.chunks[0].files, ['a.js']);
});

test('a source file in an unsupported language makes no chunk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-ch-vue-'));
  writeFileSync(join(dir, 'a.vue'), '<template></template>\n');
  const idx = buildChunks({ files: [{ repo: 'app', path: 'a.vue', lang: 'unsupported' }] }, { app: { path: dir, graph: 'g.json' } }, dir);
  assert.deepEqual(idx.chunks, []);
});
