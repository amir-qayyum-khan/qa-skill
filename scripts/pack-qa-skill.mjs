#!/usr/bin/env node
// Builds dist/qa-skill.zip for marketplaces: the whole suite (install.mjs, skill/, agents/, skills/, scripts/)
// under packages/qa-skill/SKILL.md. Tests and images are left out; `~/.claude` becomes `$HOME/.claude`
// because the pack check rejects machine-specific paths.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packSkill } from './pack-skill.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STAGE = join(ROOT, 'dist', 'stage', 'qa-skill');
const TEXT = new Set(['.md', '.mjs', '.sh', '.ts', '.json', '']);

function fix(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) fix(p);
    else if (TEXT.has(extname(e.name))) {
      const s = readFileSync(p, 'utf8');
      const t = s.replaceAll('~/.claude', '$HOME/.claude');
      if (t !== s) writeFileSync(p, t);
    }
  }
}

rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
const skip = (src) => !/[\\/]skill[\\/]test$/.test(src) && !/\.(png|jpe?g|gif|webp|pdf)$/i.test(src);
for (const item of ['install.mjs', 'install.sh', 'LICENSE', 'README.md', 'agents', 'skill', 'skills', 'scripts/init-project.mjs', 'scripts/setup-prereqs.mjs']) {
  cpSync(join(ROOT, item), join(STAGE, item), { recursive: true, filter: skip });
}
cpSync(join(ROOT, 'packages', 'qa-skill', 'SKILL.md'), join(STAGE, 'SKILL.md'));
fix(STAGE);
const out = packSkill(STAGE, join(ROOT, 'dist', 'qa-skill.zip'));
console.log(`Packed qa-skill -> ${out.outZipPath} (${out.files.length} files, ${out.bytes} bytes)`);
