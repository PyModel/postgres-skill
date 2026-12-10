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
const SKILLS_SH_CLI = 'skills@1.7.4';

const KNOWN_AGENTS = {
  'claude-code': '.claude/skills',
  antigravity: '.gemini/antigravity/skills',
  'antigravity-cli': '.gemini/antigravity-cli/skills',
  codex: '.codex/skills',
  cursor: '.cursor/skills',
  opencode: '.config/opencode/skills',
  cline: '.cline/skills',
  windsurf: '.windsurf/skills',
  copilot: '.copilot/skills',
  pi: '.pi/agent/skills',
  omp: '.omp/agent/skills',
};

const DEFAULT_FALLBACK_AGENTS = ['claude-code', 'codex', 'cursor', 'pi'];
const PROJECT_AGENTS = { 'claude-code': '.claude/skills', cursor: '.cursor/skills' };
const COPY_SKIP = new Set(['.git', '.DS_Store', '__pycache__', META_FILE]);

function getHome() {
  return process.env.HOME || os.homedir();
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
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
      if (COPY_SKIP.has(entry.name)) continue;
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
      }
    }
  }
  visit(dir, '');
  return hash.digest('hex').slice(0, 16);
}

function readMeta(dir) {
  const p = path.join(dir, META_FILE);
  if (!fs.existsSync(p)) return null;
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
      if (!rel) {
        console.error(`ERROR: Unknown agent "${agent}". Valid: ${Object.keys(KNOWN_AGENTS).join(', ')}`);
        process.exit(1);
      }
      dirs.set(agent, path.join(baseRoot, rel));
    }
    return dirs;
  }
  if (!isGlobal) {
    for (const [agent, rel] of Object.entries(PROJECT_AGENTS)) {
      dirs.set(agent, path.join(baseRoot, rel));
    }
    return dirs;
  }
  for (const [agent, rel] of Object.entries(KNOWN_AGENTS)) {
    const full = path.join(baseRoot, rel);
    if (fs.existsSync(full) || fs.existsSync(path.dirname(full))) dirs.set(agent, full);
  }
  if (dirs.size === 0) {
    for (const agent of DEFAULT_FALLBACK_AGENTS) {
      dirs.set(agent, path.join(baseRoot, KNOWN_AGENTS[agent]));
    }
  }
  return dirs;
}

function copySkillDir(destDir, skill, digest) {
  const staging = `${destDir}.tmp-${process.pid}-${Date.now()}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.cpSync(SKILL_SRC, staging, {
    recursive: true,
    force: true,
    filter: (src) => !COPY_SKIP.has(path.basename(src)),
  });
  const meta = {
    package: PKG_JSON.name,
    packageVersion: PKG_JSON.version,
    skill: skill.name,
    skillVersion: skill.version,
    digest,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(staging, META_FILE), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.renameSync(staging, destDir);
}

function installCanonical(canonicalBase, opts) {
  const skill = getSkillMeta();
  const dest = path.join(canonicalBase, SKILL_NAME);
  const st = lstatOrNull(dest);
  const srcDigest = sha256Tree(SKILL_SRC);

  if (opts.symlinkSource) {
    if (PKG_ROOT.includes(`${path.sep}_npx${path.sep}`) || PKG_ROOT.includes('/_npx/')) {
      console.error(`ERROR: --symlink-source refused from ephemeral _npx cache (${PKG_ROOT}).`);
      process.exit(1);
    }
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      console.error(`ERROR: Refusing to replace existing real directory: ${dest}`);
      process.exit(1);
    }
    if (opts.dryRun) {
      console.log(`[dry-run] symlink ${dest} -> ${SKILL_SRC}`);
      return { dest, status: 'linked-source', skill };
    }
    fs.mkdirSync(canonicalBase, { recursive: true });
    if (st) fs.unlinkSync(dest);
    fs.symlinkSync(SKILL_SRC, dest);
    return { dest, status: 'linked-source', skill };
  }

  if (st?.isSymbolicLink()) {
    const target = safeRealpath(dest);
    if (target === safeRealpath(SKILL_SRC)) {
      return { dest, status: 'linked-source', skill };
    }
    if (!opts.force) {
      console.error(`ERROR: Canonical path ${dest} is a symlink to ${target}. Pass --force to replace.`);
      process.exit(1);
    }
    if (!opts.dryRun) fs.unlinkSync(dest);
  }

  const prevDigest = st?.isDirectory() && !st.isSymbolicLink() ? sha256Tree(dest) : null;
  const status = !prevDigest ? 'installed' : prevDigest === srcDigest ? 'up-to-date' : 'updated';

  if (opts.dryRun) {
    console.log(`[dry-run] ${status} ${SKILL_NAME} (${skill.version}) -> ${dest}`);
    return { dest, status, skill };
  }
  if (status !== 'up-to-date' || !readMeta(dest)) {
    fs.mkdirSync(canonicalBase, { recursive: true });
    copySkillDir(dest, skill, srcDigest);
  }
  return { dest, status, skill };
}

function linkIntoAgentDir(canonicalDest, agentSkillsDir, opts) {
  if (safeRealpath(agentSkillsDir) === safeRealpath(path.dirname(canonicalDest))) {
    return { status: 'skipped-canonical' };
  }
  const linkPath = path.join(agentSkillsDir, SKILL_NAME);
  const relTarget = path.relative(agentSkillsDir, canonicalDest);
  const st = lstatOrNull(linkPath);

  if (st && !st.isSymbolicLink()) {
    console.error(`ERROR: Refusing to overwrite existing real path (not a symlink): ${linkPath}`);
    process.exit(1);
  }
  if (st?.isSymbolicLink()) {
    const existingRaw = fs.readlinkSync(linkPath);
    const resolvedExisting = path.resolve(agentSkillsDir, existingRaw);
    const pointsHere =
      resolvedExisting === path.resolve(canonicalDest) ||
      safeRealpath(linkPath) === safeRealpath(canonicalDest);
    if (!pointsHere && !opts.force) {
      console.error(`ERROR: Existing symlink ${linkPath} points to ${existingRaw} (not ${relTarget}). Pass --force to replace.`);
      process.exit(1);
    }
    if (pointsHere && existingRaw === relTarget && fs.existsSync(path.join(linkPath, 'SKILL.md'))) {
      return { status: 'unchanged', linkPath, relTarget };
    }
    if (opts.dryRun) {
      console.log(`[dry-run] relink ${linkPath} -> ${relTarget}`);
      return { status: 'linked', linkPath, relTarget };
    }
    fs.unlinkSync(linkPath);
  } else if (opts.dryRun) {
    console.log(`[dry-run] link ${linkPath} -> ${relTarget}`);
    return { status: 'linked', linkPath, relTarget };
  }

  fs.mkdirSync(agentSkillsDir, { recursive: true });
  fs.symlinkSync(relTarget, linkPath);
  if (!fs.existsSync(path.join(linkPath, 'SKILL.md'))) {
    console.error(`ERROR: Broken skill link (SKILL.md not readable): ${linkPath} -> ${relTarget}`);
    process.exit(1);
  }
  return { status: 'linked', linkPath, relTarget };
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
    else if (a === '--force') opts.force = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--pull') opts.pull = true;
    else if (a === '--skills-sh') opts.skillsSh = true;
    else if (a === '-a' || a === '--agent') {
      const val = args[++i];
      if (!val) { console.error('ERROR: Missing value for --agent'); process.exit(1); }
      opts.agents.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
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

function runInstall(args) {
  const opts = parseArgs(args);
  const baseRoot = opts.global ? getHome() : process.cwd();
  const canonicalBase = path.join(baseRoot, '.agents', 'skills');
  const agentDirs = detectAgentDirs(baseRoot, opts.global, opts.agents);
  const { dest, status, skill } = installCanonical(canonicalBase, opts);
  console.log(`${status.padEnd(13)} ${SKILL_NAME} (${skill.version}, ${skill.refCount} refs) -> ${dest}`);
  for (const [agent, dir] of agentDirs) {
    const res = linkIntoAgentDir(dest, dir, opts);
    if (res.status === 'linked') console.log(`  linked [${agent}]: ${res.linkPath} -> ${res.relTarget}`);
  }
  console.log('\nDone. Reload skills in open agent sessions (/reload-skills, /reload, or restart).');
}

function runUpdate(args) {
  const opts = parseArgs(args);
  const baseRoot = opts.global ? getHome() : process.cwd();
  const canonicalBase = path.join(baseRoot, '.agents', 'skills');
  const agentDirs = detectAgentDirs(baseRoot, opts.global, opts.agents);

  if (opts.pull && fs.existsSync(path.join(PKG_ROOT, '.git'))) {
    const gitArgs = ['-C', PKG_ROOT, 'pull', '--ff-only'];
    if (opts.dryRun) console.log(`[dry-run] git ${gitArgs.join(' ')}`);
    else {
      const res = spawnSync('git', gitArgs, { stdio: 'inherit' });
      if (res.status !== 0) process.exit(res.status ?? 1);
    }
  }

  const { dest, status, skill } = installCanonical(canonicalBase, opts);
  console.log(`${status.padEnd(13)} ${SKILL_NAME} (${skill.version}, ${skill.refCount} refs) -> ${dest}`);
  for (const [agent, dir] of agentDirs) {
    const res = linkIntoAgentDir(dest, dir, opts);
    if (res.status === 'linked') console.log(`  relinked [${agent}]: ${res.linkPath} -> ${res.relTarget}`);
  }

  if (opts.skillsSh) {
    const cmdArgs = ['-y', SKILLS_SH_CLI, 'update', '-g', '-p'];
    if (opts.dryRun) console.log(`[dry-run] npx ${cmdArgs.join(' ')}`);
    else {
      const res = spawnSync('npx', cmdArgs, { stdio: 'inherit' });
      if (res.status !== 0) process.exit(res.status ?? 1);
    }
  }
}

function runUninstall(args) {
  const opts = parseArgs(args);
  const baseRoot = opts.global ? getHome() : process.cwd();
  const canonical = path.join(baseRoot, '.agents', 'skills', SKILL_NAME);
  const agentDirs = detectAgentDirs(baseRoot, opts.global, opts.agents);
  const st = lstatOrNull(canonical);
  if (!st) {
    console.log(`absent        ${SKILL_NAME}`);
    return;
  }
  const meta = st.isDirectory() && !st.isSymbolicLink() ? readMeta(canonical) : null;
  const owned =
    meta?.package === PKG_JSON.name ||
    (st.isSymbolicLink() && safeRealpath(canonical).startsWith(safeRealpath(PKG_ROOT) + path.sep));
  if (!owned && !opts.force) {
    console.error(`ERROR: Refusing to remove ${canonical} (not installed by ${PKG_JSON.name}). Pass --force to override.`);
    process.exit(1);
  }
  for (const [agent, dir] of agentDirs) {
    const linkPath = path.join(dir, SKILL_NAME);
    const lst = lstatOrNull(linkPath);
    if (!lst?.isSymbolicLink()) continue;
    const firstHop = path.resolve(dir, fs.readlinkSync(linkPath));
    if (firstHop !== path.resolve(canonical)) continue;
    if (opts.dryRun) console.log(`[dry-run] unlink [${agent}] ${linkPath}`);
    else {
      fs.unlinkSync(linkPath);
      console.log(`unlinked      [${agent}] ${linkPath}`);
    }
  }
  if (opts.dryRun) console.log(`[dry-run] remove ${canonical}`);
  else {
    fs.rmSync(canonical, { recursive: true, force: true });
    console.log(`removed       ${canonical}`);
  }
}

function runCheck(args) {
  const opts = parseArgs(args);
  const skill = getSkillMeta();
  const baseRoot = opts.global ? getHome() : process.cwd();
  const canonical = path.join(baseRoot, '.agents', 'skills', SKILL_NAME);
  const st = lstatOrNull(canonical);
  if (!st || !fs.existsSync(path.join(canonical, 'SKILL.md'))) {
    console.log(`not installed ${SKILL_NAME}`);
    return;
  }
  const outdated = sha256Tree(SKILL_SRC) !== sha256Tree(canonical);
  console.log(
    outdated
      ? `outdated      ${SKILL_NAME} (run: npx -y github:PyModel/postgres-skill update -g)`
      : `ok            ${SKILL_NAME} (${skill.version}, ${skill.refCount} refs)`,
  );
  let broken = 0;
  for (const [agent, rel] of Object.entries(KNOWN_AGENTS)) {
    const dir = path.join(baseRoot, rel);
    if (!fs.existsSync(dir)) continue;
    const linkPath = path.join(dir, SKILL_NAME);
    const lst = lstatOrNull(linkPath);
    if (!lst) console.log(`  not linked  [${agent}]: ${linkPath}`);
    else if (!fs.existsSync(path.join(linkPath, 'SKILL.md'))) {
      console.error(`  BROKEN      [${agent}]: ${linkPath}`);
      broken++;
    }
  }
  if (broken > 0) process.exit(1);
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
  --skills-sh         With update: also run npx ${SKILLS_SH_CLI} update -g -p
  --force             Replace symlinks pointing elsewhere (never deletes real agent dirs)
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
else if (cmd === 'install') runInstall(argv.slice(1));
else runInstall(argv);
