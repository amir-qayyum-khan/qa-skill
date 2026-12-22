// Shared helpers for every qa-skill script. Node built-ins only.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of the qa-skill repo root. */
export const QA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const REQUIRED = ['name', 'root', 'rulesFiles', 'repos', 'app', 'e2e', 'checks', 'load', 'features'];

/**
 * Directory holding one folder per project.
 * @returns {string} QA_PROJECTS_DIR when set (tests), else <QA_ROOT>/projects
 */
export function projectsDir() {
  return process.env.QA_PROJECTS_DIR || join(QA_ROOT, 'projects');
}

/**
 * Parse a KEY=VALUE env file. Blank lines and # comments are ignored; surrounding quotes are stripped.
 * @param {string} path env file path
 * @returns {Record<string,string>} parsed values, {} when the file is missing
 */
function readEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/**
 * Recursively transform all string values in a parsed JSON value without re-serializing JSON.
 * @param {*} val
 * @param {(s:string)=>string} fn
 * @returns {*}
 */
function mapStrings(val, fn) {
  if (typeof val === 'string') return fn(val);
  if (Array.isArray(val)) return val.map((item) => mapStrings(item, fn));
  if (val && typeof val === 'object') {
    return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, mapStrings(v, fn)]));
  }
  return val;
}

/**
 * Load and expand a project's qa.config.json.
 * `<root>` becomes config.root; `${VAR}` comes from the e2e env file, then process env, else "".
 * @param {string} project folder name under projects/
 * @returns {object} the expanded config
 * @throws {Error} "qa.config: missing <field>" when a required field is absent
 */
export function loadConfig(project) {
  const raw = JSON.parse(readFileSync(join(projectsDir(), project, 'qa.config.json'), 'utf8'));
  for (const field of REQUIRED) {
    if (raw[field] === undefined) throw new Error(`qa.config: missing ${field}`);
  }
  const withRoot = mapStrings(raw, (s) => s.replaceAll('<root>', raw.root));
  const env = { ...readEnvFile(join(withRoot.e2e.dir, withRoot.e2e.envFile)), ...process.env };
  // Unknown ${VAR} expands to "" so a missing value never reaches a URL as literal text.
  const cfg = mapStrings(withRoot, (s) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => env[k] ?? ''));
  if (!cfg.app?.frontendUrl && !cfg.app?.backendUrl) {
    throw new Error('qa.config: need at least one of app.frontendUrl or app.backendUrl');
  }
  return cfg;
}

/**
 * Convert Windows backslashes to POSIX forward slashes.
 * @param {string} p
 * @returns {string}
 */
export function toPosix(p) {
  return String(p).replaceAll('\\', '/');
}

/**
 * Strip a repo root prefix from a file path, returning a clean POSIX relative path.
 * @param {string} filePath
 * @param {string} repoPath
 * @param {string} [platform]
 * @returns {string}
 */
export function stripRepoPrefix(filePath, repoPath, platform = process.platform) {
  const f = toPosix(filePath);
  const r = toPosix(repoPath).replace(/\/+$/, '');
  const match = platform === 'win32'
    ? f.toLowerCase().startsWith(`${r.toLowerCase()}/`)
    : f.startsWith(`${r}/`);
  const stripped = match ? f.slice(r.length + 1) : f;
  return stripped.replace(/^\.\//, '');
}

/** Test and spec files: never measured, mutated, proved or reviewed as source. */
export const TEST_FILE = /\.spec\.ts$|(^|\/)tests?\/|(^|\/)test_[^/]*\.py$/;

/**
 * The URL the e2e login and specs open: E2E_BASE_URL (environment, then the e2e env file), else app.frontendUrl.
 * @param {object} cfg project config
 * @returns {string} "" when none is set
 */
export function e2eBaseUrl(cfg) {
  const file = cfg.e2e?.dir && cfg.e2e.envFile ? readEnvFile(join(cfg.e2e.dir, cfg.e2e.envFile)) : {};
  return process.env.E2E_BASE_URL || file.E2E_BASE_URL || cfg.app?.frontendUrl || '';
}

/**
 * Could a run change data that other people see? True when any app, API or opened URL is not on this machine,
 * unless the developer marked it a test environment (`app.testEnv: true`).
 * @param {object} cfg project config
 * @param {...string} opened other URLs about to be opened
 * @returns {boolean}
 */
export function sharedServer(cfg, ...opened) {
  return cfg.app?.testEnv !== true && [cfg.app?.frontendUrl, cfg.app?.backendUrl, e2eBaseUrl(cfg), ...opened].some((u) => u && !isLocalUrl(u));
}

/**
 * Find the project whose root or any repo path contains cwd.
 * @param {string} cwd directory the user ran /qa from
 * @returns {string} project name; the deepest matching path wins, so a nested project beats its parent
 * @throws {Error} "No qa project for <cwd>", or "Broken qa.config.json" when nothing matched and one cannot be read
 */
export function resolveProject(cwd) {
  const win = process.platform === 'win32';
  const norm = (p) => { const r = resolve(p); return win ? r.toLowerCase() : r; };
  const dir = norm(cwd);
  const inside = (base) => { const b = norm(base); return dir === b || dir.startsWith(b + sep); };
  let names = [];
  try { names = readdirSync(projectsDir()); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  let best = null, bestLength = -1;
  const broken = [];
  for (const name of names) {
    if (!existsSync(join(projectsDir(), name, 'qa.config.json'))) continue;
    let cfg;
    try { cfg = loadConfig(name); } catch (e) { broken.push(`${name}: ${e.message}`); continue; }
    for (const base of [cfg.root, ...Object.values(cfg.repos).map((r) => r.path)]) {
      if (inside(base) && norm(base).length > bestLength) { best = name; bestLength = norm(base).length; }
    }
  }
  if (best) return best;
  if (broken.length) throw new Error(`Broken qa.config.json and no other project matches ${cwd} — ${broken.join('; ')}`);
  throw new Error(`No qa project for ${cwd}`);
}

function isFile(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}

/**
 * Resolve a binary name or path across POSIX and Windows (.exe/.cmd/.bat/.ps1).
 * @param {string} name
 * @param {{platform?:string, env?:Record<string,string>}} [opts]
 * @returns {string|null}
 */
/**
 * Is this URL on the developer's own machine? Anything else (a dev/stage/prod host) is a shared server.
 * @param {string} url
 * @returns {boolean}
 */
export function isLocalUrl(url) {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return ['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(h) || h.endsWith('.localhost');
  } catch { return false; }
}

export function resolveBin(name, { platform = process.platform, env = process.env } = {}) {
  if (!name) return null;
  const hasPathSep = name.includes('/') || (platform === 'win32' && name.includes('\\'));
  if (platform !== 'win32') {
    if (hasPathSep) return isFile(name) ? name : null;
    const dirs = (env.PATH || '').split(':').filter(Boolean);
    for (const d of dirs) {
      const hit = join(d, name);
      if (isFile(hit)) return hit;
    }
    return null;
  }

  const hasExt = extname(name) !== '';
  const pathExts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = hasExt
    ? [name]
    // The bare name goes last: npm installs an extensionless shell script next to name.cmd, and Node cannot spawn it.
    : [...new Set([...pathExts.map((e) => name + e.toLowerCase()), ...pathExts.map((e) => name + e), `${name}.ps1`, `${name}.PS1`, name])];

  if (hasPathSep) return candidates.find(isFile) ?? null;
  const dirs = (env.PATH || env.Path || '').split(';').filter(Boolean);
  for (const d of dirs) {
    const hit = candidates.map((c) => join(d, c)).find(isFile);
    if (hit) return hit;
  }
  return null;
}

/**
 * Quote one argument for Windows `cmd.exe /d /s /c`.
 * @param {*} arg
 * @returns {string}
 */
export function quoteCmdArg(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:\\-]+$/.test(s)) return s;
  const quoted = `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(/([()[\]%!^"`<>&|;, *?])/g, '^$1');
}

/**
 * Resolve binary and spawn options across POSIX and Windows (.cmd/.bat/.ps1 shims).
 * @param {string[]} cmd
 * @param {{platform?:string, env?:Record<string,string>}} [opts]
 * @returns {{bin:string, args:string[], shell:boolean, detached:boolean, windowsVerbatimArguments:boolean}}
 */
export function buildSpawnSpec(cmd, { platform = process.platform, env = process.env } = {}) {
  const [rawBin, ...args] = cmd;
  if (platform !== 'win32') return { bin: rawBin, args, shell: false, detached: true, windowsVerbatimArguments: false };

  const resolved = resolveBin(rawBin, { platform, env }) ?? rawBin;
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const cmdLine = [`"${resolved}"`, ...args.map(quoteCmdArg)].join(' ');
    return {
      bin: env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
    };
  }
  if (/\.ps1$/i.test(resolved)) {
    return {
      bin: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
      shell: false,
      detached: false,
      windowsVerbatimArguments: false,
    };
  }
  return { bin: resolved, args, shell: false, detached: false, windowsVerbatimArguments: false };
}

/**
 * Run a command cleanly across POSIX and Windows. Never throws.
 * @param {string[]} cmd binary followed by its arguments
 * @param {{cwd?:string, timeoutMs?:number, env?:Record<string,string>}} [opts]
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, timedOut:boolean, spawnError?:string}>}
 */
export function runCmd(cmd, { cwd, timeoutMs = 600000, env } = {}) {
  return new Promise((done) => {
    let stdout = '', stderr = '', timedOut = false, settled = false;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); done(r); } };
    const mergedEnv = { ...process.env, ...env };
    const spec = buildSpawnSpec(cmd, { env: mergedEnv });
    // detached on POSIX: the child leads its own process group, so a timeout can kill grandchildren too
    // (npm → ng → karma → Chrome would otherwise keep stdout open and the call would never end).
    const child = spawn(spec.bin, spec.args, {
      cwd,
      env: mergedEnv,
      detached: spec.detached,
      shell: spec.shell,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') {
        if (child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      finish({ code: null, stdout, stderr, timedOut });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish({ code: null, stdout, stderr, timedOut, spawnError: e.message }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut }));
  });
}

/**
 * Read a JSON file.
 * @param {string} path
 * @param {*} [fallback] returned when the file is missing or invalid; when omitted the error is thrown
 * @returns {*} parsed value
 */
export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    if (fallback !== undefined) return fallback;
    throw e;
  }
}

/**
 * Write pretty JSON, creating parent folders.
 * @param {string} path
 * @param {*} obj
 * @returns {void}
 */
export function writeJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2) + '\n');
}

/**
 * True when the module at metaUrl is the script node was started with.
 * Compares real paths because scripts are usually run through the ~/.claude/skills/qa symlink.
 * @param {string} metaUrl the caller's import.meta.url
 * @returns {boolean}
 */
export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * HTML-escape text for safe insertion into a page.
 * @param {*} s any value; null/undefined become ""
 * @returns {string}
 */
export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
