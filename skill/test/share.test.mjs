import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { shareReport } from '../bin/share.mjs';
import { readZipEntries } from '../lib/zip.mjs';

test('share zips the report, linked media and all videos, nothing else', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'share-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const run = join(tmp, 'r1');
  const put = (rel, text = 'x') => { mkdirSync(dirname(join(run, rel)), { recursive: true }); writeFileSync(join(run, rel), text); };
  assert.throws(() => shareReport(tmp), /no report/);

  put('run.json', JSON.stringify({ project: 'p', feature: 'a/b' }));
  put('index.html', '<a href="tests.html">t</a><link href="style.css"><img src="./shots/a&amp;b.png"><a href="./pw/t.zip">trace</a><a href="file:///etc/x">x</a><img src="../out.png">');
  put('tests.html', '<video src="./pw/v.webm"></video>');
  for (const f of ['style.css', 'shots/a&b.png', 'pw/v.webm', 'videos/unlinked.mp4', 'pw/t.zip', 'chunks/c1.txt']) put(f);
  writeFileSync(join(tmp, 'out.png'), 'x');

  const r = shareReport(run);
  assert.equal(r.out, join(run, 'p-a-b-r1.zip'));
  assert.deepEqual(readZipEntries(r.out), ['index.html', 'pw/v.webm', 'shots/a&b.png', 'style.css', 'tests.html', 'videos/unlinked.mp4'].map((f) => `r1/${f}`));
  assert.equal(r.videos, 2);
  assert.equal(r.traces, 1);
  assert.deepEqual(r.broken.sort(), ['../out.png', 'file:///etc/x']);
});
