import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'postgres-skill.mjs');

function runCli(args, env = {}, cwd = ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? '',
    };
  }
}

test('list reports postgres-best-practices v2.3.0 with 58 references and --help prints skills.sh usage', () => {
  const res = runCli(['list', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const meta = JSON.parse(res.stdout);
  assert.equal(meta.name, 'postgres-best-practices');
  assert.equal(meta.version, '2.3.0');
  assert.equal(meta.refCount, 58);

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
    assert.match(stale.stdout, /outdated\s+postgres-best-practices/);

    const upd = runCli(['update', '-g'], { HOME: tmpHome });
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
