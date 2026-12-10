<p align="center">
  <img src="assets/banner.svg" alt="PostgreSQL Best Practices — Evidence-driven PostgreSQL 15–19 Agent Skill" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/PyModel/postgres-skill/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/PyModel/postgres-skill/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://agentskills.io"><img alt="Agent Skills Compatible" src="https://img.shields.io/badge/Agent%20Skills-Compatible-38bdf8" /></a>
  <a href="https://skills.sh/PyModel/postgres-skill"><img alt="skills.sh" src="https://skills.sh/b/PyModel/postgres-skill" /></a>
  <img alt="PostgreSQL 15–19" src="https://img.shields.io/badge/PostgreSQL-15%E2%80%9319-336791?logo=postgresql&logoColor=white" />
  <img alt="References" src="https://img.shields.io/badge/references-58-34d399" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/dependencies-0-22d3ee" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-fbbf24" /></a>
</p>

<p align="center">
  One unified, evidence-driven <strong>PostgreSQL 15–19</strong> skill for AI coding agents — 58 focused references loaded on demand across schema design, indexing, query plans, MVCC/WAL/AIO internals, locking, RLS/TLS security, zero-downtime migrations, partitioning, replication/CDC, backup/PITR, and optional PlanetScale Postgres ops.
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

Zero-dependency CLI (`bin/postgres-skill.mjs`) that copies the skill into canonical `~/.agents/skills/postgres-best-practices` (or `./.agents/skills/` with `-p`) and links detected agent directories (`claude-code`, `codex`, `cursor`, `pi`, `antigravity`, `opencode`, `cline`, `windsurf`, `copilot`, `omp`) via safe relative symlinks without ever overwriting real directories:

```bash
npx -y github:PyModel/postgres-skill install -g
npx -y github:PyModel/postgres-skill update -g     # SHA-256 digest check & link repair
npx -y github:PyModel/postgres-skill check -g
npx -y github:PyModel/postgres-skill uninstall -g
```

## What's Inside (`v2.3.0`)

The agent loads `SKILL.md` (three workflows, strict SQL contract, PG 15–19 capability matrix, hard refusals, and reference index) and pulls in only the specific reference file needed for the task.

| Pillar | Refs | Coverage |
| :--- | ---: | :--- |
| **1. Building** | 22 | Relational modeling (3NF/BCNF, OLTP vs star/SCD-2), keys (`bigint` identity, PG 18 `uuidv7()`), types/collations, FK indexes, constraints (`NOT VALID`, `NULLS NOT DISTINCT`, `NOT ENFORCED`, temporal `WITHOUT OVERLAPS`), batching/`COPY`/upserts/`MERGE`/PG 19 `ON CONFLICT DO SELECT`, JSONB/`JSON_TABLE`, arrays, full-text search, triggers/`NOTIFY`, extensions, parameterized queries, RLS, roles, SCRAM/OAuth 2.0/TLS/SNI. |
| **2. Optimizing** | 29 | `PGDATA`/8 KB pages/hint bits/MVCC/MultiXacts/HOT/TOAST internals, planner nodes & extended stats, composite/partial/covering/expression/GIN/GiST/BRIN/Hash/pgvector indexes, HOT protection & invalid/duplicate index audits, window functions & CTEs, CTID batching, lock matrices/isolation/subtransaction SLRU/deadlocks/`SKIP LOCKED`/advisory locks, PgBouncer & `work_mem` sizing, `EXPLAIN (ANALYZE, BUFFERS, IO)`, `pg_stat_statements`, VACUUM/XID wraparound/PG 19 `REPACK (CONCURRENTLY)`, AIO (`io_min/max_workers`), WAL/checkpoints & host OS signals. |
| **3. Migrating & Ops** | 7 | Zero-downtime lock-safe DDL (`SET LOCAL lock_timeout`, expand/contract), declarative partitioning (`ATTACH`/`DETACH CONCURRENTLY`), `pg_upgrade` & `glibc`/ICU collation safety (`amcheck`), physical streaming HA & PG 19 `WAIT FOR LSN`, logical replication/CDC/PG 19 sequences, physical/incremental backups & PITR drills, and optional PlanetScale Postgres ops. |

## Strict SQL & Safety Contract

- **`SET LOCAL`** only inside explicit `BEGIN ... COMMIT` or `DO $$` blocks.
- **`CONCURRENTLY`**, `VACUUM`, `ALTER SYSTEM`, and `CREATE DATABASE` never inside transaction blocks.
- **Evidence first:** ground index, query, and config changes in `EXPLAIN (ANALYZE, BUFFERS)` and `pg_stat_statements`; state write/HOT/lock tradeoffs and exact rollback DDL.
- **Human confirmation** required before dropping indexes/partitions, terminating backends, deleting branches, or resetting stats.

## Repository Layout

```text
postgres-skill/
├── assets/banner.svg                      # Vector hero banner
├── bin/postgres-skill.mjs                 # Zero-dependency npx installer & updater
├── skills/postgres-best-practices/
│   ├── SKILL.md                           # Workflows, PG 15–19 matrix, SQL contract & index
│   └── references/                        # 58 focused topic files loaded on demand
├── scripts/check_skill.py                 # Integrity, SQL contract & <=1000-line CI gate
├── test/cli.test.mjs                      # Node test suite for npx installer/updater
├── skills.sh.json                         # skills.sh catalog manifest
└── package.json                           # npx/npm manifest (@pymodel/postgres-skill)
```

## Verify Locally

```bash
node --check bin/postgres-skill.mjs
node --test test/cli.test.mjs
python3 scripts/check_skill.py
```

## Origin & License

Consolidated into one canonical PostgreSQL 15–19 skill combining our evidence-driven Postgres engineering guide, verified unique practices from [neondatabase/postgres-skills](https://github.com/neondatabase/postgres-skills) (with upstream PG 18/19 syntax corrections), and operational/PlanetScale Postgres coverage originally forked from [planetscale/database-skills](https://github.com/planetscale/database-skills), all re-verified against official PostgreSQL 15–19 documentation.

MIT licensed — see [LICENSE](LICENSE).
