#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeZip } from '../skill/lib/zip.mjs';

export { readZipEntries } from '../skill/lib/zip.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const LOCAL_PATH_RE = /(?:~\/\.claude|\/home\/|\/Users\/|\/mnt\/)/;
const EXCLUDED_ROOT_FILES = new Set([
  'LISTING.md',
  'logo.png',
  'logo.jpg',
  'logo.jpeg',
  'logo.webp',
  'logo.svg',
  '.DS_Store',
]);
const FORBIDDEN_BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);

function unquoteScalar(val) {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse YAML frontmatter from a SKILL.md document.
 * Supports scalars, quoted values, inline arrays (`[a, b]`), and `- ` bullet lists.
 */
export function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('Missing YAML frontmatter at top of SKILL.md');
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    throw new Error('Unterminated YAML frontmatter block in SKILL.md');
  }

  const rawYaml = normalized.slice(4, endIdx);
  const afterFence = normalized.slice(endIdx + 4).replace(/^\n+/, '');
  const data = {};
  let currentListKey = null;

  for (const line of rawYaml.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch && currentListKey) {
      data[currentListKey].push(unquoteScalar(listMatch[1]));
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) {
      currentListKey = null;
      continue;
    }

    const [, key, rawVal] = kvMatch;
    const val = rawVal.trim();
    if (!val) {
      data[key] = [];
      currentListKey = key;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      data[key] = inner ? inner.split(',').map((item) => unquoteScalar(item)) : [];
      currentListKey = null;
    } else {
      data[key] = unquoteScalar(val);
      currentListKey = null;
    }
  }

  return { data, body: afterFence };
}

function collectFiles(rootDir, currentDir = rootDir) {
  const results = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const abs = join(currentDir, entry.name);
    const rel = relative(rootDir, abs).split('\\').join('/');
    if (!rel.includes('/')) {
      if (EXCLUDED_ROOT_FILES.has(entry.name) || entry.name.endsWith('.zip')) continue;
    } else if (entry.name === '.DS_Store') {
      continue;
    }

    if (entry.isDirectory()) {
      results.push(...collectFiles(rootDir, abs));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

/**
 * Validate a standalone skill directory against Agensi packaging requirements.
 */
export function validateSkillDir(skillDir) {
  const absDir = resolve(skillDir);
  const errors = [];
  const skillPath = join(absDir, 'SKILL.md');

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return { valid: false, errors: [`Skill directory not found: ${absDir}`], meta: {}, files: [] };
  }
  if (!existsSync(skillPath)) {
    return { valid: false, errors: ['Missing SKILL.md at skill root'], meta: {}, files: [] };
  }

  let meta = {};
  try {
    ({ data: meta } = parseFrontmatter(readFileSync(skillPath, 'utf8')));
  } catch (err) {
    errors.push(err.message);
  }

  if (typeof meta.name !== 'string' || !NAME_RE.test(meta.name)) {
    errors.push('Frontmatter `name` must be 1-64 chars of lowercase a-z, 0-9, and internal hyphens');
  }
  if (typeof meta.description !== 'string' || !meta.description.trim()) {
    errors.push('Frontmatter `description` is required');
  } else if (meta.description.length > 1024) {
    errors.push(`Frontmatter \`description\` exceeds 1024 chars (${meta.description.length})`);
  }

  const files = collectFiles(absDir);
  if (!files.includes('SKILL.md')) {
    errors.push('SKILL.md was not included in package file list');
  }

  for (const rel of files) {
    const ext = extname(rel).toLowerCase();
    if (FORBIDDEN_BINARY_EXTS.has(ext)) {
      errors.push(`Included file ${rel} has unsupported binary/document extension (${ext})`);
      continue;
    }
    const content = readFileSync(join(absDir, rel), 'utf8');
    const match = content.match(LOCAL_PATH_RE);
    if (match) {
      errors.push(`Included file ${rel} contains hardcoded local path (${match[0]})`);
    }
  }

  return { valid: errors.length === 0, errors, meta, files };
}

/**
 * Validate and build a `.zip` package for an Agensi skill directory.
 */
export function packSkill(skillDir, outZipPath) {
  const absDir = resolve(skillDir);
  const validation = validateSkillDir(absDir);
  if (!validation.valid) {
    throw new Error(`Invalid skill at ${absDir}:\n- ${validation.errors.join('\n- ')}`);
  }

  const absOut = resolve(outZipPath);
  mkdirSync(dirname(absOut), { recursive: true });
  if (existsSync(absOut)) unlinkSync(absOut);

  writeZip(absOut, validation.files.map((name) => ({ name, data: readFileSync(join(absDir, name)) })));
  const bytes = statSync(absOut).size;
  if (bytes > MAX_ZIP_BYTES) {
    unlinkSync(absOut);
    throw new Error(`Archive exceeds 50 MB limit (${bytes} bytes)`);
  }

  return { outZipPath: absOut, files: validation.files, bytes, meta: validation.meta };
}

function parseCliArgs(argv) {
  let target = null;
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      out = argv[++i];
    } else if (!argv[i].startsWith('-') && !target) {
      target = argv[i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
    }
  }
  if (!target) {
    throw new Error('Usage: node scripts/pack-skill.mjs <name-or-dir> [--out <path>]');
  }
  return { target, out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { target, out } = parseCliArgs(process.argv.slice(2));
  const skillDir = existsSync(resolve(target)) ? resolve(target) : join(REPO_ROOT, 'packages', target);
  const validation = validateSkillDir(skillDir);
  if (!validation.valid) {
    console.error(`Validation failed for ${skillDir}:\n- ${validation.errors.join('\n- ')}`);
    process.exit(1);
  }
  const outZip = out ? resolve(out) : join(REPO_ROOT, 'dist', `${validation.meta.name}.zip`);
  const result = packSkill(skillDir, outZip);
  console.log(`Packed ${result.meta.name} -> ${result.outZipPath} (${result.files.length} files, ${result.bytes} bytes)`);
}
