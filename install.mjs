#!/usr/bin/env node
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));

export const SUPPORTED_CLIENTS = ['claude', 'cursor', 'antigravity', 'grok'];

function clientDirs(homeDir) {
  return {
    claude: { skillsDir: join(homeDir, '.claude', 'skills'), agentsDir: join(homeDir, '.claude', 'agents') },
    cursor: { skillsDir: join(homeDir, '.cursor', 'skills'), agentsDir: join(homeDir, '.cursor', 'agents') },
    antigravity: { skillsDir: join(homeDir, '.gemini', 'config', 'skills'), agentsDir: null },
    // No agents: ours name Claude tools, so Grok runs them through a general subagent.
    grok: { skillsDir: join(homeDir, '.grok', 'skills'), agentsDir: null },
  };
}

function removeExisting(dest) {
  const st = lstatSync(dest, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) { // also true for a Windows junction
    unlinkSync(dest);
  } else {
    rmSync(dest, { recursive: true, force: true });
  }
}

/**
 * Link (or copy on Windows without symlink privileges) the qa skill and agents into Claude Code, Cursor, Antigravity, and Grok.
 */
export function installQa({
  repoRoot = REPO_ROOT,
  homeDir = homedir(),
  platform = process.platform,
  clients = SUPPORTED_CLIENTS,
  linkFile = symlinkSync,
  copyFile = copyFileSync,
} = {}) {
  const dirsMap = clientDirs(homeDir);
  for (const c of clients) {
    if (!dirsMap[c]) throw new Error(`Unknown client "${c}". Supported: ${SUPPORTED_CLIENTS.join(', ')}`);
  }

  const absRepo = resolve(repoRoot);
  const skillSrc = join(absRepo, 'skill');
  const extraSkillsDir = join(absRepo, 'skills');
  const extraSkills = existsSync(extraSkillsDir)
    ? readdirSync(extraSkillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(extraSkillsDir, d.name, 'SKILL.md')))
      .map((d) => ({ name: d.name, src: join(extraSkillsDir, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const srcAgentsDir = join(absRepo, 'agents');
  const agentFiles = existsSync(srcAgentsDir)
    ? readdirSync(srcAgentsDir).filter((f) => /^qa-.*\.md$/.test(f)).sort()
    : [];

  // Checked for every client before anything changes: a real folder here is someone's own skill, not a link we made.
  const taken = clients.flatMap((c) => ['qa', ...extraSkills.map((s) => s.name)].map((n) => join(dirsMap[c].skillsDir, n)))
    .filter((dest) => { const st = lstatSync(dest, { throwIfNoEntry: false }); return st && !st.isSymbolicLink(); });
  if (taken.length) throw new Error(`not installing: these already exist and are not links. Move or delete them, then run again:\n  ${taken.join('\n  ')}`);

  const results = [];
  for (const client of clients) {
    const { skillsDir, agentsDir } = dirsMap[client];
    mkdirSync(skillsDir, { recursive: true });
    const skillDest = join(skillsDir, 'qa');
    removeExisting(skillDest);
    linkFile(skillSrc, skillDest, platform === 'win32' ? 'junction' : undefined);

    const linkedSkills = [{ name: 'qa', dest: skillDest, src: skillSrc }];
    for (const s of extraSkills) {
      const dest = join(skillsDir, s.name);
      removeExisting(dest);
      linkFile(s.src, dest, platform === 'win32' ? 'junction' : undefined);
      linkedSkills.push({ name: s.name, dest, src: s.src });
    }

    const linkedAgents = [];
    const copiedAgents = [];
    if (agentsDir) {
      mkdirSync(agentsDir, { recursive: true });
      for (const name of agentFiles) {
        const src = join(srcAgentsDir, name);
        const dest = join(agentsDir, name);
        removeExisting(dest);
        if (platform === 'win32') {
          try {
            linkFile(src, dest, 'file');
            linkedAgents.push(name);
          } catch (err) {
            if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
            copyFile(src, dest);
            copiedAgents.push(name);
          }
        } else {
          linkFile(src, dest);
          linkedAgents.push(name);
        }
      }
    }
    results.push({ client, skillDest, linkedSkills, agentsDir, linkedAgents, copiedAgents });
  }

  const primary = results.find((r) => r.client === 'claude') ?? results[0] ?? {
    skillDest: null, agentsDir: null, linkedAgents: [], copiedAgents: [],
  };
  return {
    skillDest: primary.skillDest,
    agentsDir: primary.agentsDir,
    linkedAgents: primary.linkedAgents,
    copiedAgents: primary.copiedAgents,
    skillSrc,
    srcAgentsDir,
    results,
  };
}

function parseCliArgs(argv) {
  let clients = SUPPORTED_CLIENTS;
  let projectDir = null;
  let projectName;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--clients' && argv[i + 1]) clients = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--clients=')) clients = a.slice('--clients='.length).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--project' && argv[i + 1]) projectDir = argv[++i];
    else if (a.startsWith('--project=')) projectDir = a.slice('--project='.length);
    else if (a === '--name' && argv[i + 1]) projectName = argv[++i];
    else if (a.startsWith('--name=')) projectName = a.slice('--name='.length);
  }
  return { clients, projectDir, projectName };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const cli = parseCliArgs(process.argv.slice(2));
  const res = installQa({ clients: cli.clients });
  let anyCopied = false;
  for (const r of res.results) {
    for (const s of r.linkedSkills) {
      console.log(`[${r.client}] linked ${s.dest} -> ${s.src}`);
    }
    for (const name of r.linkedAgents) {
      console.log(`[${r.client}] linked ${join(r.agentsDir, name)} -> ${join(res.srcAgentsDir, name)}`);
    }
    for (const name of r.copiedAgents) {
      anyCopied = true;
      console.log(`[${r.client}] copied ${join(r.agentsDir, name)} <- ${join(res.srcAgentsDir, name)}`);
    }
  }
  if (anyCopied) {
    console.log('note: Windows file symlinks require Developer Mode or Admin; re-run `node install.mjs` after pulling updates to refresh copied agent files.');
  }
  if (cli.projectDir) {
    const { initProject } = await import('./scripts/init-project.mjs');
    const proj = initProject({ projectDir: cli.projectDir, projectName: cli.projectName });
    console.log(`\n[project] initialized "${proj.projectName}" (${proj.projectDir}):`);
    for (const p of proj.created) console.log(`  + created: ${p}`);
    for (const p of proj.skipped) console.log(`  = kept:    ${p}`);
  }
}
