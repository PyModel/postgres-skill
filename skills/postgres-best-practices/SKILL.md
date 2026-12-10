---
name: postgres-best-practices
description: "Evidence-driven PostgreSQL (15–19) engineering across building, optimizing, and migrating: relational schema and data modeling, indexing and pgvector, query planning and EXPLAIN, storage/MVCC/WAL/vacuum internals, locking and pooling, functions/triggers/NOTIFY, auth/TLS/RLS, zero-downtime DDL, partitioning, pg_upgrade and collation safety, physical/logical replication, CDC, backup/PITR, and optional PlanetScale Postgres ops. Use when designing schemas, writing or reviewing SQL/DDL/migrations, diagnosing slow queries or contention, tuning internals, configuring auth/RLS/pooling, or planning upgrades, replication, and recovery."
license: MIT
metadata:
  author: PyModel
  version: "2.3.0"
---

# PostgreSQL Best Practices

Evidence-driven PostgreSQL engineering across supported versions (**PostgreSQL 15–19**; 14 is EOL). Organized into three operational pillars — **Building**, **Optimizing**, and **Migrating** — covering all seven relational database domains. Every recommendation ties to a workload, invariant, tradeoff, verification check, and rollback.

## Start here

Record the target major, extensions, database, session and effective roles, table shape, workload and operation scope. Separate observed rows/plans/logs from your explanation and proposed change. Name the verification you ran, its result, what remains unrun and the recovery limit. Label example plans illustrative. Quantify a speedup only with a reproducible workload, before/after measurements and equivalent results.

Use the project's authorization and migration policy. Verify scope and recovery before a consequential operation; ask once if authority is missing. Use a disposable target for recipe checks. EXPLAIN ANALYZE executes the statement; rollback cannot undo every effect (sequences, external calls). Bind data values and allowlist identifiers. Test access through the real login and pool.

## Choose the operation

| Operation | Start with | Evidence to collect |
| --- | --- | --- |
| Design or review SQL | references/schema-design-system.md and references/reference-index.md | Keys, write paths, cardinalities, tenant boundaries and invariants |
| Diagnose performance | references/monitor-explain-analyze.md | Representative parameters, plan estimates vs actuals, buffers, waits, stats interval and write cost |
| Change a live schema | references/schema-zero-downtime-migrations.md | Runner, transaction boundary, locks, duration, compatible app versions and recovery |
| Backfill live data | references/online-backfills.md | Dual-write contract, stable keys, checkpoints, lag limit and final reconciliation |
| Upgrade binaries in place | references/ops-major-upgrades-collation.md | pg_upgrade --check, extension and collation compatibility, restorable backup |
| Replicate or switch writers | references/replication-logical-cdc.md and references/replication-physical-ha.md | Seed and slot continuity, fence, apply barrier, reconciliation and reverse handoff |
| Restore or recover | references/ops-backup-pitr.md | Backup lineage, archive continuity, target timeline, rehearsal and accepted writes |
| Work on POS Rail Design B | references/pos-rail-design-b.md | Explicit control/workspace target, project runner, supported B versions and verification scope |

Use references/version-capabilities.md for the PG 15–19 capability matrix. Load individual topics from references/reference-index.md. For Go callers use references/go-pgx-sqlc.md, for multi-database rollouts use references/fleet-operations.md, and for payment or worker retries use references/external-effects.md.

## SQL and recovery contract

- Bind transaction-local settings to the same transaction as the operation. Use a dedicated session for top-level maintenance requiring session settings.
- Keep ordinary migration DDL and history atomic. Split strong-lock acquisition and slow validation into separate migrations. Run concurrent index builds outside transaction blocks.
- State the lock, lock timeout, expected contention and recovery for each phase. A reverse DDL statement cannot recover deleted data.
- Use a runtime login without structural ownership or BYPASSRLS. Configure a trusted search path and bind authorization to the transaction or database as the project requires.
- Verify schema changes in the catalog and behavior through the caller. For performance changes report representative plans and write, storage, HOT and vacuum costs.

## High-Impact Pitfalls to Flag Immediately

1. **`SET LOCAL lock_timeout` outside `BEGIN ... COMMIT`** — silently ignored (no-op), leaving unbounded lock waits (`references/schema-zero-downtime-migrations.md`).
2. **`ADD ... NOT VALID` + `VALIDATE CONSTRAINT` in one migration transaction** — retains the add-phase lock across the validation scan (ACCESS EXCLUSIVE for CHECK, SHARE ROW EXCLUSIVE for an FK); split into two atomic migration files (`references/schema-zero-downtime-migrations.md`).
3. **`ADD COLUMN ... GENERATED ... STORED` or volatile `DEFAULT` on a live table** — rewrites the entire table under `ACCESS EXCLUSIVE` (`references/advanced-full-text-search.md`, `references/schema-zero-downtime-migrations.md`).
4. **`CREATE TABLE ... PARTITION OF` on a hot parent, or `CREATE INDEX CONCURRENTLY` on a partitioned parent** — takes `ACCESS EXCLUSIVE` / fails outright; use `ATTACH PARTITION` with pre-`CHECK` and per-partition concurrent builds (`references/schema-partitioning.md`).
5. **OS / `glibc` upgrade without `amcheck` + `REINDEX`** — silently corrupts `glibc`-collated B-tree indexes (`references/ops-major-upgrades-collation.md`).
6. **Unindexed foreign keys & over-indexing / `INCLUDE` killing HOT updates** — full child scans on parent deletes and write amplification on hot columns (`references/schema-foreign-key-indexes.md`, `references/query-index-maintenance-hot.md`).
7. **`= ANY(array_col)` expecting GIN** — GIN ignores `= ANY`; use `@>` or `&&` (`references/advanced-arrays.md`).
8. **Correlated function in RLS `USING`, or default views (`security_invoker = false`)** — per-row SubPlan stalls or silent RLS bypass (`references/security-rls-basics.md`, `references/security-rls-performance.md`).
9. **Session `SET`, `LISTEN`, or `pg_advisory_lock` through a transaction pooler** — leaks state/locks across tenants or breaks pub/sub (`references/conn-pooling.md`, `references/lock-advisory.md`).
10. **Subtransactions (>64 nested `SAVEPOINT`/PL/pgSQL `EXCEPTION`)** — overflows Subtrans SLRU and stalls the cluster (`references/lock-isolation-and-mvcc.md`).
11. **`hot_standby_feedback = on` on long-report standbys, abandoned slots, or `REPLICA IDENTITY FULL` on huge tables** — causes primary bloat, WAL disk exhaustion, or massive WAL amplification (`references/replication-physical-ha.md`, `references/replication-logical-cdc.md`).
12. **`sslmode=require` treated as MITM-safe, or `pg_dump` treated as a PITR backup strategy** — use `sslmode=verify-full` and physical base backups + WAL archiving (`references/security-authentication-tls.md`, `references/ops-backup-pitr.md`).

## Hard Refusals

Push back with the safe alternative rather than complying when asked to:

- Run non-concurrent index builds, table-rewriting DDL, or unbounded `ALTER TABLE` on a live production table without `BEGIN; SET LOCAL lock_timeout; ... COMMIT;` and explicit lock disclosure.
- Run `pg_upgrade --link` or `--swap` without `--check` and a verified restorable backup, or upgrade OS/`glibc` under a live cluster without an `amcheck` + `REINDEX` plan.
- Use `ctid` as a durable business ID, run CTID range batching under concurrent writes, or model core relational entities as an unindexed JSONB blob or EAV table.
- Rely on `FORCE ROW LEVEL SECURITY` to restrict superusers/`BYPASSRLS` roles, expose RLS tables via default (`security_invoker = false`) views, or run session-level `SET`/`pg_advisory_lock`/`LISTEN` over a transaction-mode pooler.
