#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');
const SKILL_NAME = 'postgres-best-practices';
const SKILL_SRC = path.join(PKG_ROOT, 'skills', SKILL_NAME);
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
const META_FILE = '.postgres-skill-meta.json';
const SKILLS_SH_CLI = 'skills@1.10.1';

const KNOWN_AGENTS = {
  'claude-code': '.claude/skills',
  antigravity: '.gemini/config/skills',
  'antigravity-ide': '.gemini/config/skills',
  'antigravity-cli': '.gemini/config/skills',
  codex: '.codex/skills',
  cursor: '.cursor/skills',
  opencode: '.config/opencode/skills',
  cline: '.cline/skills',
  windsurf: '.codeium/windsurf/skills',
  copilot: '.copilot/skills',
  pi: '.pi/agent/skills',
  omp: '.omp/agent/skills',
};

const LEGACY_DIRS = {
  antigravity: '.gemini/antigravity/skills',
  'antigravity-cli': '.gemini/antigravity-cli/skills',
};

const DEFAULT_FALLBACK_AGENTS = ['claude-code', 'codex', 'cursor', 'pi'];
const PROJECT_AGENTS = { windsurf: '.windsurf/skills', 'claude-code': '.claude/skills', cursor: '.cursor/skills',
  antigravity: '.agents/skills', 'antigravity-cli': '.agents/skills', 'antigravity-ide': '.agents/skills' };


function getHome() {
  return process.env.HOME || os.homedir();
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(safeRealpath(path.dirname(p)), path.basename(p));
  }
}

function getSkillMeta() {
  const md = fs.readFileSync(path.join(SKILL_SRC, 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '');
  const fm = md.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const version = fm.match(/^\s*version:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1]?.trim() ?? PKG_JSON.version;
  const description = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim() ?? PKG_JSON.description;
  const refCount = fs.readdirSync(path.join(SKILL_SRC, 'references')).filter((f) => f.endsWith('.md')).length;
  return { name: SKILL_NAME, version, description, refCount, path: `skills/${SKILL_NAME}` };
}

function sha256Tree(dir) {
  const hash = crypto.createHash('sha256');
  function visit(cur, prefix) {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!prefix && entry.name === META_FILE) continue;
      const full = path.join(cur, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`);
        visit(full, rel);
      } else if (entry.isSymbolicLink()) {
        hash.update(`L:${rel}->${fs.readlinkSync(full)}\n`);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}\n`);
        hash.update(fs.readFileSync(full));
        hash.update('\n');
      } else {
        hash.update(`S:${rel}\n`);
      }
    }
  }
  visit(dir, '');
  return hash.digest('hex').slice(0, 16);
}

function readMeta(dir) {
  const p = path.join(dir, META_FILE);
  if (!lstatOrNull(p)?.isFile()) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function detectAgentDirs(baseRoot, isGlobal, explicitAgents) {
  const dirs = new Map();
  const table = isGlobal ? KNOWN_AGENTS : { ...KNOWN_AGENTS, ...PROJECT_AGENTS };
  if (explicitAgents.length > 0) {
    for (const agent of explicitAgents) {
      const rel = table[agent];
      if (!Object.hasOwn(table, agent)) {
        console.error(`ERROR: Unknown agent "${agent}". Valid: ${Object.keys(KNOWN_AGENTS).join(', ')}`);
        process.exit(1);
      }
      dirs.set(agent, path.join(baseRoot, rel));
    }
    return dirs;
  }
  if (!isGlobal) {
    for (const [agent, rel] of Object.entries(PROJECT_AGENTS)) {
      if (agent === 'windsurf' && !fs.existsSync(path.join(baseRoot, '.windsurf'))) continue;
      dirs.set(agent, path.join(baseRoot, rel));
    }
    return dirs;
  }
  for (const [agent, rel] of Object.entries(KNOWN_AGENTS)) {
    const full = path.join(baseRoot, rel);
    const legacy = agent === 'windsurf' ? '.windsurf/skills' : LEGACY_DIRS[agent];
    if (fs.existsSync(full) || fs.existsSync(path.dirname(full)) || (legacy && fs.existsSync(path.join(baseRoot, legacy)))) dirs.set(agent, full);
  }
  if (dirs.size === 0) {
    for (const agent of DEFAULT_FALLBACK_AGENTS) {
      dirs.set(agent, path.join(baseRoot, KNOWN_AGENTS[agent]));
    }
  }
  return dirs;
}

function parseArgs(args) {
  const opts = {
    global: true,
    agents: [],
    symlinkSource: false,
    force: false,
    dryRun: false,
    json: false,
    pull: false,
    skillsSh: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-y' || a === '--yes' || a === '--all') continue;
    else if (a === '-g' || a === '--global') opts.global = true;
    else if (a === '-p' || a === '--project') opts.global = false;
    else if (a === '--symlink-source') opts.symlinkSource = true;
    else if (a === '--replace') opts.replace = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--pull') opts.pull = true;
    else if (a === '--skills-sh') opts.skillsSh = true;
    else if (a === '-a' || a === '--agent') {
      const val = args[++i];
      const names = (val ?? '').split(',').map(name => name.trim()).filter(Boolean);
      if (!names.length) { console.error('ERROR: Expected at least one name for --agent'); process.exit(1); }
      opts.agents.push(...names);
    } else if (a === '-h' || a === '--help') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`ERROR: Unknown option "${a}". Run with --help for usage.`);
      process.exit(1);
    }
  }
  return opts;
}

function targets(opts, all = false) {
  const base = opts.global ? getHome() : process.cwd();
  const manager = path.join(base, '.agents');
  const dest = path.join(manager, 'skills', SKILL_NAME);
  const agents = all ? Object.keys(KNOWN_AGENTS) : opts.agents;
  const dirs = detectAgentDirs(base, opts.global, agents);
  const legacyDirs = Object.entries(opts.global ? { ...LEGACY_DIRS, windsurf: '.windsurf/skills' } : LEGACY_DIRS)
    .filter(([agent]) => !opts.agents.length || opts.agents.includes(agent))
    .map(([, rel]) => path.join(base, rel));
  return { manager, dest, dirs, legacyDirs };
}

function canonicalState(dest, digest) {
  const st = lstatOrNull(dest);
  if (!st) return 'absent';
  if (safeRealpath(dest) === safeRealpath(SKILL_SRC)) return 'source';
  if (!st.isDirectory()) return 'foreign';
  const meta = readMeta(dest);
  if (meta?.package !== PKG_JSON.name || meta.skill !== SKILL_NAME) return 'foreign';
  const installed = sha256Tree(dest);
  if (meta.digest !== installed) return 'modified';
  return installed === digest ? 'ok' : 'outdated';
}

function linkState(dir, dest) {
  // Directory symlinks are common when several agents share their skill store.
  if (safeRealpath(dir) === safeRealpath(path.dirname(dest))) return 'canonical';
  const link = path.join(dir, SKILL_NAME);
  const st = lstatOrNull(link);
  if (!st) return 'missing';
  if (!st.isSymbolicLink()) return 'conflict';
  const firstHop = path.resolve(safeRealpath(dir), fs.readlinkSync(link));
  return firstHop === path.join(safeRealpath(path.dirname(dest)), SKILL_NAME) ? 'linked' : 'wrong-target';
}

function checkParents(dir, writable = false) {
  const st = lstatOrNull(dir);
  if (!st) return checkParents(path.dirname(dir), writable);
  if (!fs.statSync(dir).isDirectory()) throw new Error(`Expected directory at ${dir}`);
  if (writable) fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
}

function preflight(opts, target, digest) {
  checkParents(path.dirname(target.dest));
  const state = canonicalState(target.dest, digest);
  if ((state === 'modified' || state === 'foreign') && !opts.replace) {
    throw new Error(`Refusing ${state} canonical install: ${target.dest}. Use --replace to retain a backup and replace it.`);
  }
  if (opts.symlinkSource && PKG_ROOT.split(path.sep).includes('_npx')) {
    throw new Error('--symlink-source needs a persistent checkout.');
  }
  if (state !== 'source' && (state !== 'ok' || opts.symlinkSource)) {
    checkParents(path.dirname(target.dest), true);
  }
  for (const dir of target.dirs.values()) {
    checkParents(dir);
    const status = linkState(dir, target.dest);
    if (status === 'missing' || (status === 'wrong-target' && opts.force)) checkParents(dir, true);
    if (status === 'conflict' || (status === 'wrong-target' && !opts.force)) {
      throw new Error(`Agent path ${status}: ${path.join(dir, SKILL_NAME)}`);
    }
  }
  const activeDirs = new Set([...target.dirs.values()].map(safeRealpath));
  const legacyRemovals = target.legacyDirs.filter(dir =>
    !activeDirs.has(safeRealpath(dir)) && linkState(dir, target.dest) === 'linked');
  for (const dir of legacyRemovals) checkParents(dir, true);
  return { state, legacyRemovals };
}

function withLock(manager, fn) {
  fs.mkdirSync(manager, { recursive: true });
  const lock = path.join(manager, '.postgres-skill.lock');
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, String(process.pid));
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

function replaceCanonical(target, opts, skill, digest, state) {
  const { dest, manager } = target;
  const stage = fs.mkdtempSync(path.join(manager, '.postgres-skill-stage-'));
  const next = path.join(stage, 'next');
  let previous;
  try {
    if (opts.symlinkSource) fs.symlinkSync(SKILL_SRC, next);
    else {
      fs.cpSync(SKILL_SRC, next, { recursive: true, verbatimSymlinks: true });
      const meta = { package: PKG_JSON.name, packageVersion: PKG_JSON.version, skill: skill.name,
        skillVersion: skill.version, digest, updatedAt: new Date().toISOString() };
      fs.writeFileSync(path.join(next, META_FILE), JSON.stringify(meta, null, 2) + '\n');
      if (sha256Tree(next) !== digest) throw new Error('Staged skill failed its digest check.');
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (state !== 'absent') {
      previous = path.join(fs.mkdtempSync(path.join(manager, '.postgres-skill-previous-')), 'previous');
      fs.renameSync(dest, previous);
      console.log(`backup        ${previous}`);
    }
    try {
      fs.renameSync(next, dest);
    } catch (error) {
      if (previous && !lstatOrNull(dest)) fs.renameSync(previous, dest);
      throw error;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function install(opts) {
  const target = targets(opts);
  const skill = getSkillMeta();
  const digest = sha256Tree(SKILL_SRC);
  const plan = () => preflight(opts, target, digest);
  const write = () => {
    const { state, legacyRemovals } = plan();
    const replace = state !== 'source' && (state !== 'ok' || opts.symlinkSource);
    const status = replace ? (state === 'absent' ? 'installed' : 'updated') : 'up-to-date';
    if (replace && !opts.dryRun) replaceCanonical(target, opts, skill, digest, state);
    console.log(`${opts.dryRun ? '[dry-run] ' : ''}${status}  ${SKILL_NAME} -> ${target.dest}`);
    for (const [agent, dir] of target.dirs) {
      const current = linkState(dir, target.dest);
      if (current === 'linked' || current === 'canonical') continue;
      const link = path.join(dir, SKILL_NAME);
      const relative = path.relative(safeRealpath(dir), path.join(safeRealpath(path.dirname(target.dest)), SKILL_NAME));
      console.log(`  link [${agent}] ${link} -> ${relative}`);
      if (opts.dryRun) continue;
      fs.mkdirSync(dir, { recursive: true });
      if (current === 'wrong-target' && opts.force) fs.unlinkSync(link);
      fs.symlinkSync(relative, link);
    }
    for (const dir of legacyRemovals) {
      try {
        unlinkManaged(dir, target.dest, opts.dryRun);
      } catch (error) {
        console.warn(`Skill ${status}; legacy cleanup pending for ${path.join(dir, SKILL_NAME)}: ${error.message}. Rerun update after resolving the error.`);
      }
    }
  };
  if (opts.dryRun) return write();
  plan();
  withLock(target.manager, write);
}

function unlinkManaged(dir, dest, dryRun) {
  if (linkState(dir, dest) !== 'linked') return;
  const link = path.join(dir, SKILL_NAME);
  console.log(`unlink ${link}`);
  if (!dryRun) fs.unlinkSync(link);
}

function runUninstall(args) {
  const opts = parseArgs(args);
  const whole = opts.agents.length === 0;
  const target = targets(opts, whole);
  const perform = () => {
    const state = canonicalState(target.dest, sha256Tree(SKILL_SRC));
    if (whole && ['foreign', 'modified'].includes(state)) {
      throw new Error(`Preserving ${state} canonical tree. Move it to a backup yourself before removing.`);
    }
    for (const dir of [...target.dirs.values(), ...target.legacyDirs]) {
      unlinkManaged(dir, target.dest, opts.dryRun);
    }
    const checkout = state === 'source' && !lstatOrNull(target.dest).isSymbolicLink();
    if (whole && state !== 'absent' && !checkout) {
      console.log(`remove ${target.dest}`);
      if (!opts.dryRun) fs.rmSync(target.dest, { recursive: true });
    }
  };
  if (opts.dryRun || !lstatOrNull(target.manager)) return perform();
  withLock(target.manager, perform);
}

function runCheck(args) {
  const opts = parseArgs(args);
  const target = targets(opts);
  const canonical = canonicalState(target.dest, sha256Tree(SKILL_SRC));
  const agents = Object.fromEntries(Array.from(target.dirs, ([agent, dir]) => [agent, linkState(dir, target.dest)]));
  const healthy = ['ok', 'source'].includes(canonical) && Object.values(agents).every(s => ['canonical', 'linked'].includes(s));
  if (opts.json) console.log(JSON.stringify({ healthy, canonical, agents }));
  else {
    console.log(`${canonical}  ${SKILL_NAME}`);
    for (const [agent, state] of Object.entries(agents)) console.log(`  ${state} [${agent}]`);
  }
  if (opts.strict && !healthy) process.exitCode = 1;
}

function runUpdate(args) {
  const opts = parseArgs(args);
  if (opts.pull && fs.existsSync(path.join(PKG_ROOT, '.git'))) {
    const gitArgs = ['-C', PKG_ROOT, 'pull', '--ff-only'];
    if (opts.dryRun) console.log(`[dry-run] git ${gitArgs.join(' ')}`);
    else {
      const res = spawnSync('git', gitArgs, { stdio: 'inherit' });
      if (res.status !== 0) process.exit(res.status ?? 1);
    }
  }

  install(opts);
  if (opts.skillsSh) {
    const cmdArgs = ['-y', SKILLS_SH_CLI, 'update', ...(opts.global ? ['-g'] : [])];
    if (opts.dryRun) console.log(`[dry-run] npx ${cmdArgs.join(' ')}`);
    else {
      const res = spawnSync('npx', cmdArgs, { stdio: 'inherit' });
      if (res.status !== 0) process.exit(res.status ?? 1);
    }
  }
}

function printHelp() {
  const skill = getSkillMeta();
  console.log(`${PKG_JSON.name} v${skill.version} — PostgreSQL 15–19 Best Practices (${skill.refCount} refs)

Usage:
  npx -y github:PyModel/postgres-skill [command] [options]
  npx skills add PyModel/postgres-skill -g

Commands:
  install (default)   Install ${SKILL_NAME} into canonical .agents/skills and link agents
  update              Refresh installed skill (SHA-256 check) and repair agent symlinks
  uninstall           Remove skill and its agent symlinks
  check               Verify canonical install, freshness, and agent symlinks
  list                Show bundled skill metadata (--json)

Options:
  -g, --global        User-level (~/.agents/skills, default)
  -p, --project       Project-level (./.agents/skills)
  -a, --agent <list>  Target specific agent(s): ${Object.keys(KNOWN_AGENTS).join(', ')}
  --symlink-source    Symlink canonical path to local repo checkout (refused from _npx)
  --pull              With update: fast-forward git checkout before syncing
  --skills-sh         With update: also run npx ${SKILLS_SH_CLI} update in selected scope
  --force             Replace symlinks pointing elsewhere (never deletes real agent dirs)
  --replace           Back up and replace a foreign or modified canonical install
  --strict --json     Machine-readable check; exit 1 for any unhealthy target
  --dry-run           Preview planned actions without writing
  -h, --help          Show help
  -v, --version       Show version`);
}

const argv = process.argv.slice(2);
const cmd = argv[0];

if (cmd === '-h' || cmd === '--help') printHelp();
else if (cmd === '-v' || cmd === '--version') console.log(getSkillMeta().version);
else if (cmd === 'list') {
  const opts = parseArgs(argv.slice(1));
  const skill = getSkillMeta();
  if (opts.json) console.log(JSON.stringify(skill, null, 2));
  else console.log(`${skill.name} (${skill.version}, ${skill.refCount} refs) [${skill.path}]\n  ${skill.description}`);
} else if (cmd === 'update') runUpdate(argv.slice(1));
else if (cmd === 'uninstall' || cmd === 'remove') runUninstall(argv.slice(1));
else if (cmd === 'check') runCheck(argv.slice(1));
else if (cmd === 'install') install(parseArgs(argv.slice(1)));
else install(parseArgs(argv));
