<p align="center">
  <img src="assets/banner.svg" alt="PostgreSQL Best Practices — Evidence-driven PostgreSQL 15–19 Agent Skill" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/PyModel/postgres-skill/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/PyModel/postgres-skill/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://agentskills.io"><img alt="Agent Skills Compatible" src="https://img.shields.io/badge/Agent%20Skills-Compatible-38bdf8" /></a>
  <a href="https://skills.sh/PyModel/postgres-skill"><img alt="skills.sh" src="https://skills.sh/b/PyModel/postgres-skill" /></a>
  <img alt="PostgreSQL 15–19" src="https://img.shields.io/badge/PostgreSQL-15%E2%80%9319-336791?logo=postgresql&logoColor=white" />
  <img alt="References" src="https://img.shields.io/badge/references-65-34d399" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/dependencies-0-22d3ee" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-fbbf24" /></a>
</p>

<p align="center">
  One unified, evidence-driven <strong>PostgreSQL 15–19</strong> skill for AI coding agents — 65 focused references loaded on demand across schema design, indexing, query plans, MVCC/WAL/AIO internals, locking, RLS/TLS security, zero-downtime migrations, partitioning, replication/CDC, backup/PITR, and optional PlanetScale Postgres ops.
</p>

---

## Install & Update

### Via `skills.sh` CLI (Recommended)

```bash
# Install globally across detected coding agents
npx skills add PyModel/postgres-skill -g

# Install into the current project only
npx skills add PyModel/postgres-skill

# Update all skills.sh-managed installs
npx skills update -g
```

### Via Bundled `npx` Installer & Updater

Zero-dependency CLI (`bin/postgres-skill.mjs`) that copies the skill into canonical `~/.agents/skills/postgres-best-practices` (or `./.agents/skills/` with `-p`) and links detected agent directories (`claude-code`, `codex`, `cursor`, `pi`, `antigravity`, `opencode`, `cline`, `windsurf`, `copilot`, `omp`) with relative symlinks. Preview changes with `--dry-run`:

```bash
npx -y github:PyModel/postgres-skill install -g
npx -y github:PyModel/postgres-skill update -g     # SHA-256 digest check & link repair
npx -y github:PyModel/postgres-skill check -g
npx -y github:PyModel/postgres-skill uninstall -g
```

Use `check --strict --json -a codex,cursor` for automation. Its exit code is nonzero for a missing, modified, outdated or foreign tree, or a missing/conflicting selected link. Plain `check` is informational. `uninstall -a NAME` removes managed auxiliary links and keeps the common skill. Agents reading the canonical directory directly can still discover it. Unfiltered uninstall removes the owned installation in the selected scope. An explicit agent filter must name at least one agent.

The bundled installer recognizes its package metadata and content digest. Before publishing, it checks the requested destinations and any managed legacy links scheduled for removal. If cleanup fails after publication, the CLI reports the affected path and keeps the update. Resolve the reported error and rerun the update to finish cleanup. `--replace` explicitly backs up a modified or differently managed canonical tree. `--force` applies to conflicting agent symlinks. Use one manager per installation. The previous tree remains under `.agents/.postgres-skill-previous-*/previous`. After an interrupted replacement, check the PID in `.agents/.postgres-skill.lock` and verify that no installer is active. Inspect the staged and previous trees, restore the matching previous tree if the canonical path is absent, then clear the stale lock and rerun strict health checks.

### Discovery coverage

| Surface | Global | Project | Verification |
| --- | --- | --- | --- |
| Antigravity App, CLI and IDE | `~/.gemini/config/skills` | `.agents/skills` | Path checks and native Antigravity CLI strict plugin validation. Interactive App and IDE loading untested. |
| Codex and Pi | Canonical or agent link | Canonical or agent link | Native discovery in isolated global and project homes |
| Other bundled agent aliases | See CLI mappings | See CLI mappings | Filesystem link checks. Native loading untested. |

## Using the skill

[Start with the operation and evidence contract](skills/postgres-best-practices/SKILL.md). The [topic index](skills/postgres-best-practices/references/reference-index.md) and [version matrix](skills/postgres-best-practices/references/version-capabilities.md) load on demand. The optional [POS Rail Design B profile](skills/postgres-best-practices/references/pos-rail-design-b.md) links fleet operations, online backfills, Go transactions and external effects.

## Verification

```bash
npm run check
npm test
python3 scripts/test_recipes.py --major 18
```

The first command checks packaging, reference coverage, the core's 24,000-byte preload limit, the 1,000-line cap and structural SQL patterns. The database suite needs Docker and the Goose CLI (CI uses v3.30.2). It starts a disposable PostgreSQL server on loopback, extracts marked examples from Markdown and checks their stated outcomes. The [manifest](test/recipes.json) gives versions, assumptions, transaction boundaries and commands. Templates, fragments and anti-patterns are reported as NOT RUN. Unmarked examples have no execution claim.

CI covers PostgreSQL 15–19, the minimum Node 20.0.0 runtime, Node 24, the npm tarball, and an independent skills.sh installation from its packaged contents. Production traffic, deployment and interactive agent sessions require separate verification.

## Origin & License

Consolidated into one canonical PostgreSQL 15–19 skill combining our evidence-driven Postgres engineering guide, verified unique practices from [neondatabase/postgres-skills](https://github.com/neondatabase/postgres-skills) (with upstream PG 18/19 syntax corrections), and operational/PlanetScale Postgres coverage originally forked from [planetscale/database-skills](https://github.com/planetscale/database-skills), all re-verified against official PostgreSQL 15–19 documentation.

MIT licensed — see [LICENSE](LICENSE).
