import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'postgres-skill.mjs');

function runCli(args, env = {}, cwd = ROOT) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('list reports postgres-best-practices metadata with the packaged references and --help prints skills.sh usage', () => {
  const res = runCli(['list', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const meta = JSON.parse(res.stdout);
  assert.equal(meta.name, 'postgres-best-practices');
  assert.equal(meta.version, '2.3.0');
  assert.equal(meta.refCount, fs.readdirSync(path.join(ROOT, meta.path, 'references')).filter(f => f.endsWith('.md')).length);

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /npx skills add PyModel\/postgres-skill/);
  assert.match(help.stdout, /\bupdate\b/);
});

test('install, check, update, and uninstall lifecycle works with relative symlinks', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-home-'));
  try {
    const agentDirs = ['.claude/skills', '.cursor/skills', '.pi/agent/skills'];
    for (const rel of agentDirs) fs.mkdirSync(path.join(tmpHome, rel), { recursive: true });

    const first = runCli(['install', '-g'], { HOME: tmpHome });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /installed\s+postgres-best-practices/);

    const second = runCli(['install', '-g'], { HOME: tmpHome });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /up-to-date\s+postgres-best-practices/);

    for (const rel of agentDirs) {
      const link = path.join(tmpHome, rel, 'postgres-best-practices');
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
      const target = fs.readlinkSync(link);
      assert.equal(path.isAbsolute(target), false);
      assert.match(target, /\.agents\/skills\/postgres-best-practices$/);
      assert.match(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8'), /version: "2\.3\.0"/);
    }

    const ok = runCli(['check', '-g'], { HOME: tmpHome });
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /ok\s+postgres-best-practices/);

    const installedMd = path.join(tmpHome, '.agents/skills/postgres-best-practices/SKILL.md');
    fs.appendFileSync(installedMd, '\n<!-- stale -->\n');

    const stale = runCli(['check', '-g'], { HOME: tmpHome });
    assert.equal(stale.status, 0);
    assert.match(stale.stdout, /modified\s+postgres-best-practices/);

    assert.notEqual(runCli(['update', '-g'], { HOME: tmpHome }).status, 0);
    const upd = runCli(['update', '-g', '--replace'], { HOME: tmpHome });
    assert.equal(upd.status, 0, upd.stderr);
    assert.match(upd.stdout, /updated\s+postgres-best-practices/);
    assert.doesNotMatch(fs.readFileSync(installedMd, 'utf8'), /<!-- stale -->/);

    const uninst = runCli(['uninstall', '-g'], { HOME: tmpHome });
    assert.equal(uninst.status, 0, uninst.stderr);
    assert.equal(fs.existsSync(path.join(tmpHome, '.agents/skills/postgres-best-practices')), false);
    assert.equal(fs.existsSync(path.join(tmpHome, '.claude/skills/postgres-best-practices')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('install refuses to overwrite an existing real directory in an agent skills folder', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-guard-'));
  try {
    const realDir = path.join(tmpHome, '.claude/skills/postgres-best-practices');
    fs.mkdirSync(realDir, { recursive: true });
    const sentinel = path.join(realDir, 'keep.txt');
    fs.writeFileSync(sentinel, 'do-not-delete', 'utf8');

    const res = runCli(['install', '-g', '-a', 'claude-code'], { HOME: tmpHome });
    assert.notEqual(res.status, 0);
    assert.equal(fs.existsSync(path.join(tmpHome, '.agents/skills/postgres-best-practices')), false);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('install --project writes ./.agents/skills and project agent symlinks', () => {
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-proj-'));
  try {
    const res = runCli(['install', '--project'], {}, tmpProj);
    assert.equal(res.status, 0, res.stderr);
    const link = path.join(tmpProj, '.claude/skills/postgres-best-practices');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(link, 'SKILL.md')), true);
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('scoped health, ownership and filtered unlink', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sandbox = { HOME: root };
  const cli = (...args) => runCli(args, sandbox);
  const name = 'postgres-best-practices';
  const dest = path.join(root, '.agents', 'skills', name);
  const check = (...agents) => cli('check', '--strict', '--json', '-a', agents.join(','));
  assert.equal(check('codex').status, 1);
  assert.equal(JSON.parse(check('codex').stdout).canonical, 'absent');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'mine'), 'local content');
  assert.equal(cli('install', '-a', 'codex').status, 1);
  assert.equal(fs.readFileSync(path.join(dest, 'mine'), 'utf8'), 'local content');
  assert.equal(cli('install', '-a', 'codex,cursor', '--replace').status, 0);
  const backups = fs.readdirSync(path.join(root, '.agents')).filter(s => s.startsWith('.postgres-skill-previous-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(root, '.agents', backups[0], 'previous', 'mine'), 'utf8'), 'local content');
  assert.equal(cli('uninstall', '-a', 'cursor').status, 0);
  assert.equal(check('codex').status, 0);
  assert.equal(check('cursor').status, 1);
  const cursor = path.join(root, '.cursor', 'skills', name);
  const foreign = path.join(root, 'foreign');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'SKILL.md'), 'different skill');
  fs.symlinkSync(foreign, cursor);
  assert.equal(JSON.parse(check('cursor').stdout).agents.cursor, 'wrong-target');
  assert.equal(cli('update', '-a', 'cursor').status, 1);
});

test('interruption retains recoverable tree and blocks concurrent writes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-crash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manager = path.join(root, '.agents');
  const dest = path.join(manager, 'skills', 'postgres-best-practices');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'local'), 'retain');
  const hook = path.join(root, 'interrupt.cjs');
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (from.endsWith('/next') && to.endsWith('/postgres-best-practices')) process.exit(77);
      return rename(from, to);
    };
  `);
  const args = ['install', '--replace', '-a', 'codex'];
  assert.equal(runCli(args, { HOME: root, NODE_OPTIONS: '--require=' + JSON.stringify(hook) }).status, 77);
  assert.equal(fs.existsSync(dest), false);
  const backup = fs.readdirSync(manager).find(s => s.startsWith('.postgres-skill-previous-'));
  const previous = path.join(manager, backup, 'previous');
  assert.equal(fs.readFileSync(path.join(previous, 'local'), 'utf8'), 'retain');
  assert.equal(runCli(args, { HOME: root }).status, 1);
  fs.renameSync(previous, dest);
  fs.unlinkSync(path.join(manager, '.postgres-skill.lock'));
  assert.equal(runCli(args, { HOME: root }).status, 0);
});

test('legacy discovery, scope separation and preflight on shared installs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const cli = (...args) => runCli(args, { HOME: root }, project);
  const name = 'postgres-best-practices';
  const dest = path.join(root, '.agents/skills', name);
  for (const old of ['.gemini/antigravity/skills', '.windsurf/skills']) {
    const dir = path.join(root, old);
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(path.relative(dir, dest), path.join(dir, name));
  }
  assert.equal(cli('update').status, 0);
  assert.equal(cli('check', '--strict', '-a', 'antigravity,windsurf').status, 0);
  assert.equal(fs.readdirSync(path.join(root, '.gemini/antigravity/skills')).length, 0);
  assert.equal(fs.readdirSync(path.join(root, '.windsurf/skills')).length, 0);
  assert.equal(cli('install', '-p', '-a', 'codex').status, 0);
  assert.equal(cli('uninstall', '-p').status, 0);
  assert.equal(cli('check', '-g', '-a', 'antigravity', '--strict').status, 0);
  const local = path.join(dest, 'SKILL.md');
  fs.appendFileSync(local, 'local change');
  const before = fs.readFileSync(local);
  fs.mkdirSync(path.join(root, '.claude/skills', name), { recursive: true });
  assert.equal(cli('update', '--replace', '-a', 'claude-code').status, 1);
  assert.deepEqual(fs.readFileSync(local), before);
  assert.deepEqual(fs.readFileSync(path.join(root, '.gemini/config/skills', name, 'SKILL.md')), before);
});

test('outdated owner updates only after every requested link passes preflight', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-outdated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = path.join(root, 'old');
  for (const rel of ['skills', 'bin', 'package.json']) {
    fs.cpSync(path.join(ROOT, rel), path.join(old, rel), { recursive: true });
  }
  const name = 'postgres-best-practices';
  fs.appendFileSync(path.join(old, 'skills', name, 'SKILL.md'), '\nold distribution\n');
  const home = path.join(root, 'home');
  const env = { ...process.env, HOME: home };
  execFileSync(process.execPath, [path.join(old, 'bin/postgres-skill.mjs'), 'install', '-a', 'codex'], { env });
  const cli = (...args) => runCli(args, { HOME: home });
  const check = () => cli('check', '-a', 'codex', '--strict', '--json');
  const before = check();
  assert.equal(before.status, 1);
  assert.equal(JSON.parse(before.stdout).canonical, 'outdated');
  fs.mkdirSync(path.join(home, '.cursor/skills', name), { recursive: true });
  assert.equal(cli('update', '-a', 'codex,cursor').status, 1);
  assert.deepEqual(check(), before);
  assert.match(fs.readFileSync(path.join(home, '.codex/skills', name, 'SKILL.md'), 'utf8'), /old distribution/);
  assert.equal(cli('update', '-a', 'codex').status, 0);
  assert.equal(check().status, 0);
});

test('uninstall preserves the source directory when the entire skills shelf is linked', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-shelf-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = path.join(root, 'checkout');
  for (const rel of ['skills', 'bin', 'package.json']) {
    fs.cpSync(path.join(ROOT, rel), path.join(copy, rel), { recursive: true });
  }
  const manager = path.join(root, '.agents');
  fs.mkdirSync(manager);
  fs.symlinkSync(path.join(copy, 'skills'), path.join(manager, 'skills'));
  const args = { env: { ...process.env, HOME: root } };
  const cli = path.join(copy, 'bin/postgres-skill.mjs');
  execFileSync(process.execPath, [cli, 'install', '-a', 'codex'], args);
  execFileSync(process.execPath, [cli, 'uninstall'], args);
  assert.equal(fs.existsSync(path.join(copy, 'skills/postgres-best-practices/SKILL.md')), true);
  assert.deepEqual(fs.readdirSync(path.join(root, '.codex/skills')), []);
});

test('an explicitly empty agent selection cannot widen uninstall scope', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-filter-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = (...args) => runCli(args, { HOME: home });
  assert.equal(cli('install', '-a', 'codex,cursor').status, 0);
  for (const value of [' ', ',,']) {
    for (const mode of [[], ['--dry-run']]) {
      const result = cli('uninstall', ...mode, '--agent', value);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /agent/i);
      assert.doesNotMatch(result.stdout, /unlink|remove/);
      assert.equal(cli('check', '--strict', '-a', 'codex,cursor').status, 0);
    }
  }
});

test('update checks managed legacy removals before publishing and reports late cleanup failures', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-legacy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = (args, env = {}) => runCli(args, { HOME: home, ...env });
  const name = 'postgres-best-practices';
  const legacy = path.join(home, '.gemini/antigravity/skills');
  const link = path.join(legacy, name);
  const dest = path.join(home, '.agents/skills', name);
  const installed = path.join(dest, 'SKILL.md');
  assert.equal(cli(['install', '-a', 'antigravity']).status, 0);
  fs.appendFileSync(installed, '\nkeep until preflight succeeds\n');
  const before = fs.readFileSync(installed);
  fs.mkdirSync(legacy, { recursive: true });
  fs.symlinkSync(path.relative(legacy, dest), link);
  // Inject the same permission error before or after publication, including on root CI.
  const hook = path.join(home, 'deny-legacy.cjs');
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const op = process.env.FAIL_AT;
    const original = fs[op];
    fs[op] = function (p, ...args) {
      if (p === process.env.DENIED_PATH) throw Object.assign(new Error('read-only legacy directory'), { code: 'EACCES' });
      return original.call(this, p, ...args);
    };
  `);
  const update = ['update', '-a', 'antigravity', '--replace'];
  const deny = (op, denied) => cli(update, { NODE_OPTIONS: '--require=' + JSON.stringify(hook), FAIL_AT: op, DENIED_PATH: denied });
  assert.notEqual(deny('accessSync', legacy).status, 0);
  assert.deepEqual(fs.readFileSync(installed), before);
  assert.equal(fs.readdirSync(path.join(home, '.agents')).some(p => p.startsWith('.postgres-skill-previous-')), false);
  const late = deny('unlinkSync', link);
  assert.equal(late.status, 0);
  assert.match(late.stderr, /legacy cleanup pending/);
  assert.ok(late.stderr.includes(link));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(cli(['check', '--strict', '-a', 'antigravity']).status, 0);
  assert.equal(cli(update).status, 0);
  assert.equal(fs.existsSync(link), false);
});
