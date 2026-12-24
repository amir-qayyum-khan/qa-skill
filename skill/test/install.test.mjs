import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installQa, toAntigravity, SUPPORTED_CLIENTS } from '../../install.mjs';

const agent = (name, tools) => `---\nname: ${name}\ndescription: Does ${name} things.\ntools: ${tools}\n---\nBody of ${name}.\n`;

function makeFixtureRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'qa-inst-repo-'));
  mkdirSync(join(repo, 'skill'), { recursive: true });
  mkdirSync(join(repo, 'skills', 'qa-init'), { recursive: true });
  mkdirSync(join(repo, 'skills', 'qa-files'), { recursive: true });
  mkdirSync(join(repo, 'agents'), { recursive: true });
  writeFileSync(join(repo, 'skill', 'SKILL.md'), '# qa\n');
  writeFileSync(join(repo, 'skills', 'qa-init', 'SKILL.md'), '# qa-init\n');
  writeFileSync(join(repo, 'skills', 'qa-files', 'SKILL.md'), '# qa-files\n');
  mkdirSync(join(repo, 'skills', 'qa-zip'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'qa-zip', 'SKILL.md'), '# qa-zip\n');
  writeFileSync(join(repo, 'agents', 'qa-review.md'), agent('qa-review', 'Read, Write'));
  writeFileSync(join(repo, 'agents', 'qa-plain.md'), agent('qa-plain', 'Read, Write, Glob'));
  writeFileSync(join(repo, 'agents', 'other.md'), '# ignore\n');
  return repo;
}

test('installQa symlinks skill and qa-*.md agents on POSIX and replaces stale links safely', () => {
  const repo = makeFixtureRepo();
  const home = mkdtempSync(join(tmpdir(), 'qa-inst-home-'));
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(home, '.claude', 'agents'), { recursive: true });
  // Stale/broken symlinks pointing at an old mount
  symlinkSync('/nonexistent/old/skill', join(home, '.claude', 'skills', 'qa'));
  symlinkSync('/nonexistent/old/qa-review.md', join(home, '.claude', 'agents', 'qa-review.md'));

  const res = installQa({ repoRoot: repo, homeDir: home, platform: 'linux' });

  assert.equal(res.skillDest, join(home, '.claude', 'skills', 'qa'));
  assert.equal(lstatSync(res.skillDest).isSymbolicLink(), true);
  assert.equal(readlinkSync(res.skillDest), join(repo, 'skill'));
  assert.deepEqual(res.linkedAgents.sort(), ['qa-plain.md', 'qa-review.md']);
  assert.deepEqual(res.copiedAgents, []);
  assert.equal(readlinkSync(join(home, '.claude', 'agents', 'qa-review.md')), join(repo, 'agents', 'qa-review.md'));
  assert.equal(existsSync(join(home, '.claude', 'agents', 'other.md')), false);
});

test('installQa uses directory junction on win32 and falls back to copy on EPERM for agent files', () => {
  const repo = makeFixtureRepo();
  const home = mkdtempSync(join(tmpdir(), 'qa-inst-win-'));
  const calls = [];
  const fakeLink = (src, dest, type) => {
    calls.push({ src, dest, type });
    if (type === 'file') {
      const err = new Error('operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
    symlinkSync(src, dest);
  };

  const res = installQa({ repoRoot: repo, homeDir: home, platform: 'win32', linkFile: fakeLink });

  assert.equal(calls[0].type, 'junction');
  assert.equal(calls[0].dest, join(home, '.claude', 'skills', 'qa'));
  assert.deepEqual(res.linkedAgents, []);
  assert.deepEqual(res.copiedAgents.sort(), ['qa-plain.md', 'qa-review.md']);
  assert.equal(readFileSync(join(home, '.claude', 'agents', 'qa-review.md'), 'utf8'), agent('qa-review', 'Read, Write'));
});

test('installQa installs into Claude, Cursor, Antigravity, and Grok by default', () => {
  assert.deepEqual(SUPPORTED_CLIENTS, ['claude', 'cursor', 'antigravity', 'grok']);
  const repo = makeFixtureRepo();
  const home = mkdtempSync(join(tmpdir(), 'qa-inst-all-'));

  const res = installQa({ repoRoot: repo, homeDir: home, platform: 'linux' });

  assert.deepEqual(res.results.map((r) => r.client), ['claude', 'cursor', 'antigravity', 'grok']);
  assert.equal(readlinkSync(join(home, '.claude', 'skills', 'qa')), join(repo, 'skill'));
  assert.equal(readlinkSync(join(home, '.claude', 'skills', 'qa-init')), join(repo, 'skills', 'qa-init'));
  assert.equal(readlinkSync(join(home, '.claude', 'skills', 'qa-files')), join(repo, 'skills', 'qa-files'));
  assert.equal(readlinkSync(join(home, '.claude', 'agents', 'qa-review.md')), join(repo, 'agents', 'qa-review.md'));
  assert.equal(readlinkSync(join(home, '.cursor', 'skills', 'qa')), join(repo, 'skill'));
  assert.equal(readlinkSync(join(home, '.cursor', 'skills', 'qa-init')), join(repo, 'skills', 'qa-init'));
  assert.equal(readlinkSync(join(home, '.cursor', 'skills', 'qa-files')), join(repo, 'skills', 'qa-files'));
  assert.equal(readlinkSync(join(home, '.cursor', 'agents', 'qa-review.md')), join(repo, 'agents', 'qa-review.md'));
  assert.equal(readlinkSync(join(home, '.gemini', 'config', 'skills', 'qa')), join(repo, 'skill'));
  assert.equal(readlinkSync(join(home, '.gemini', 'config', 'skills', 'qa-init')), join(repo, 'skills', 'qa-init'));
  assert.equal(readlinkSync(join(home, '.gemini', 'config', 'skills', 'qa-files')), join(repo, 'skills', 'qa-files'));
  assert.equal(readlinkSync(join(home, '.grok', 'skills', 'qa')), join(repo, 'skill'));
  assert.equal(readlinkSync(join(home, '.claude', 'skills', 'qa-zip')), join(repo, 'skills', 'qa-zip'));
  assert.equal(existsSync(join(home, '.grok', 'agents')), false);
});

test('installQa refuses to delete a real skill folder and changes nothing', () => {
  const repo = makeFixtureRepo();
  const home = mkdtempSync(join(tmpdir(), 'qa-inst-own-'));
  const own = join(home, '.cursor', 'skills', 'qa');
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'SKILL.md'), 'mine');
  assert.throws(() => installQa({ repoRoot: repo, homeDir: home, platform: 'linux' }), /not links/);
  assert.equal(readFileSync(join(own, 'SKILL.md'), 'utf8'), 'mine');
  assert.equal(existsSync(join(home, '.claude')), false);
});

test('installQa supports selecting specific clients and rejects unknown ones', () => {
  const repo = makeFixtureRepo();
  const home = mkdtempSync(join(tmpdir(), 'qa-inst-sel-'));

  const res = installQa({ repoRoot: repo, homeDir: home, platform: 'linux', clients: ['cursor', 'antigravity'] });

  assert.deepEqual(res.results.map((r) => r.client), ['cursor', 'antigravity']);
  assert.equal(existsSync(join(home, '.claude')), false);
  assert.equal(existsSync(join(home, '.cursor', 'skills', 'qa')), true);
  assert.equal(existsSync(join(home, '.cursor', 'agents', 'qa-plain.md')), true);
  assert.equal(existsSync(join(home, '.gemini', 'config', 'skills', 'qa')), true);
  assert.throws(() => installQa({ repoRoot: repo, homeDir: home, platform: 'linux', clients: ['unknown'] }), /unknown client/i);
});

test('toAntigravity maps the tools once each and keeps the body', () => {
  const out = toAntigravity(agent('qa-scout', 'Bash, Read, Grep, Glob'));
  assert.equal(out, '---\nname: qa-scout\ndescription: Does qa-scout things.\ntools:\n  - run_command\n  - manage_task\n  - read_file\nmodel: flash\nsubagent: true\nmainAgent: false\n---\n<!-- generated by qa install.mjs -->\nBody of qa-scout.\n');
});

test('toAntigravity refuses a tool it cannot map, and picks the model tier by agent', () => {
  assert.throws(() => toAntigravity(agent('qa-x', 'Read, WebFetch')), /WebFetch/);
  assert.match(toAntigravity(agent('qa-plain', 'Read')), /^model: flash$/m);
  assert.match(toAntigravity(agent('qa-film', 'Read')), /^model: flash$/m);
  assert.match(toAntigravity(agent('qa-review', 'Read')), /^model: inherit$/m);
});

for (const own of [['qa-review.md'], ['qa-review', 'agent.md']]) {
  test(`installQa refuses to replace the user's own Antigravity agent ${own.join('/')} and changes nothing`, () => {
    const repo = makeFixtureRepo();
    const home = mkdtempSync(join(tmpdir(), 'qa-inst-ag-'));
    const file = join(home, '.gemini', 'config', 'agents', ...own);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'mine');
    assert.throws(() => installQa({ repoRoot: repo, homeDir: home, platform: 'linux' }), /did not write/);
    assert.equal(readFileSync(file, 'utf8'), 'mine');
    assert.equal(existsSync(join(home, '.claude')), false);
  });
}

test('installQa generates Antigravity agents and can run again over its own files', () => {
  const repo = makeFixtureRepo();
  const home = mkdtempSync(join(tmpdir(), 'qa-inst-gen-'));
  const install = () => installQa({ repoRoot: repo, homeDir: home, platform: 'linux', clients: ['antigravity'] });
  install();
  const res = install();
  assert.deepEqual(res.results[0].generatedAgents, ['qa-plain.md', 'qa-review.md']);
  const file = join(home, '.gemini', 'config', 'agents', 'qa-review.md');
  assert.equal(lstatSync(file).isSymbolicLink(), false);
  assert.match(readFileSync(file, 'utf8'), /generated by qa install\.mjs/);
});
