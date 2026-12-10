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

## Operating Principles & SQL Contract

- **Measure before tuning:** Ground query, index, and config changes in `EXPLAIN (ANALYZE, BUFFERS)` and `pg_stat_statements`.
- **Name the query for every index:** Justify each index by predicate/sort/join selectivity and its tax on writes, storage, HOT updates, and `VACUUM`.
- **Encode invariants in the schema:** Enforce PK/FK, `UNIQUE [NULLS NOT DISTINCT]`, `NOT NULL`, `CHECK`, domains, and exclusion/temporal constraints in PostgreSQL.
- **Keep production DDL lock-safe:** Bound every lock-taking DDL with `BEGIN; SET LOCAL lock_timeout = '2s'; ... COMMIT;`, split table scans (`NOT VALID` → separate-tx `VALIDATE`), and use `CONCURRENTLY` outside transaction blocks.
- **SQL contract (strict across all snippets):**
  1. `SET LOCAL` appears **only** inside an explicit `BEGIN ... COMMIT` or `DO $$` block (outside a tx it is a silent no-op).
  2. `CONCURRENTLY` (`CREATE`/`DROP`/`REINDEX INDEX`, `DETACH PARTITION`, `REPACK (CONCURRENTLY)`), `VACUUM`, `ALTER SYSTEM`, and `CREATE DATABASE` **never** run inside a transaction block.
  3. Every DDL states its lock mode and exact rollback; never put `ADD ... NOT VALID` and `VALIDATE CONSTRAINT` in the same migration transaction.
  4. Standardize roles: `app_migrator` (owner/DDL via `SET ROLE`), `app_runtime` (OLTP `NOBYPASSRLS`), `app_readonly`, `analytics_ro`.
- **Confirm destructive actions with a human:** Always confirm before dropping indexes, detaching or dropping partitions/tables, terminating backends (`pg_terminate_backend`), deleting branches, or resetting statistics (`pg_stat_reset` / `pg_stat_statements_reset`).
- **Bind all parameters & match versions:** Pass values via `$1`/`$2`, allowlist or `format('%I', ...)` identifiers, and check target PG major version against the Version Matrix before recommending PG 16–19 features.

## Workflows (Pick the Matching Path)

### Path A — Build: Schema, Modeling, Features & Security

1. **Capture workload & invariants** — PG version, row scale/growth, read/write ratio, top queries, multi-tenancy, retention, auth/isolation needs. Ask ≤3 focused questions if critical facts are missing; otherwise proceed with explicit assumptions.
2. **Model the relational core** — Normalize to 3NF/BCNF (`1:1`, `1:N`, `M:N` bridge tables); denormalize or build OLAP star/SCD-2 structures only with measured justification (`references/schema-modeling-relationships.md`, `references/schema-design-system.md`).
3. **Choose keys, types, constraints & security** — Select PK (`bigint` identity vs `uuidv7()`), index FKs, pick exact types/collations/ranges/generated columns, enforce least-privilege roles, RLS (`security_invoker` views), and SCRAM/OAuth/TLS (`references/security-authentication-tls.md`).
4. **Design the minimal index set** — Order composite keys Equality → Range/Sort, evaluate partial/covering/expression/vector indexes, and protect HOT updates (`references/query-index-maintenance-hot.md`).
5. **Plan lock-safe rollout** — Audit lock modes, `lock_timeout`, non-tx runner flags, and exact down migration (`references/schema-zero-downtime-migrations.md`).

### Path B — Optimize: Query, Internals, Locking & Tuning

1. **Collect evidence** — PG version, table/index sizes, `\d+`, read/write ratio, partitioned status, exact SQL, `EXPLAIN (ANALYZE, BUFFERS)` (as `app_runtime` if RLS applies), and top `pg_stat_statements` rows:

```sql
EXPLAIN (ANALYZE, BUFFERS) <query>;

SELECT queryid, calls,
       round(total_exec_time::numeric, 2) AS total_ms,
       round(mean_exec_time::numeric, 2)  AS mean_ms,
       rows,
       round(100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0), 1) AS hit_pct,
       left(query, 120) AS query
FROM pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 10;
```

2. **Diagnose root cause** — Read plan nodes (Seq Scan, row-estimate skew → `CREATE STATISTICS`, lossy Bitmap Heap, `Heap Fetches`, `Index Searches`, Memoize/Incremental Sort, disk spills), wait events (`pg_stat_activity`/`pg_locks`), bloat/vacuum/MultiXact health, and WAL/I/O telemetry (`references/query-plan-nodes-joins.md`, `references/internals-storage-mvcc.md`).
3. **Apply minimal root-cause fix** — Fix query shape, stats, or index before raising memory knobs; quantify write/HOT/lock/storage cost.
4. **Verify & ship rollback** — Rerun `EXPLAIN (ANALYZE, BUFFERS)` (rolled-back tx for DML), confirm buffer/time drop, and provide reverse DDL.

### Path C — Migrate, Upgrade, Replicate & Recover

1. **Inventory & pre-check** — Source/target PG versions, DB size, extensions, checksums, OS/glibc vs ICU collations, replication slots, and downtime budget. Run `pg_upgrade --check`, `amcheck`, and extension compatibility audits first (`references/ops-major-upgrades-collation.md`).
2. **Select strategy** — Lock-safe DDL expand/contract (`references/schema-zero-downtime-migrations.md`), partition `ATTACH`/`DETACH CONCURRENTLY` (`references/schema-partitioning.md`), `pg_upgrade` (`--clone`/`--link`/`--swap`) vs logical blue/green (`references/replication-logical-cdc.md`), physical HA (`references/replication-physical-ha.md`), or backup/PITR (`references/ops-backup-pitr.md`).
3. **Rehearse on a restored copy** — Verify timing, lock behavior, collation checks, and rollback path before touching production.
4. **Execute staged cutover & post-checks** — Run `vacuumdb --all --analyze-in-stages --missing-stats-only` (PG 18+) / `ANALYZE`, verify replication lag, sequence sync, plan stability, and collation versions.

## PostgreSQL Version Capability Matrix (PG 15–19)

PostgreSQL supports each major version for 5 years (always run the latest minor release; verify current minors at [postgresql.org/support/versioning](https://www.postgresql.org/support/versioning/)). **PG 14** reached EOL on Nov 12, 2026.

| Version | Supported Until | High-Impact Native Capabilities & Behavioral Shifts |
|---------|-----------------|-----------------------------------------------------|
| **PG 15** | Nov 2027 | `UNIQUE NULLS NOT DISTINCT`; `WITH (security_invoker = true)` views; `MERGE`; `public` `CREATE` revoked from `PUBLIC`; FK `SET NULL`/`SET DEFAULT (cols)`; logical `FOR TABLES IN SCHEMA`, row filters, column lists, `SKIP (lsn)` & `disable_on_error`; `archive_library`; `pg_basebackup --target=server:/path`. |
| **PG 16** | Nov 2028 | `EXPLAIN (GENERIC_PLAN)`; `pg_stat_io`; `last_idx_scan`; `reserved_connections`; `n_tup_newpage_upd`; **BRIN-only updates stay HOT**; `VACUUM (BUFFER_USAGE_LIMIT ...)`; logical decoding on standbys; `origin = none`; `pg_create_subscription`; `pg_buffercache_summary()`. |
| **PG 17** | Nov 2029 | `TidStore` vacuum memory (>1 GB cap lifted); `transaction_timeout`; `MAINTAIN` + `pg_maintain`; `JSON_TABLE()` & SQL/JSON; `MERGE ... RETURNING`; `COPY ON_ERROR ignore`; `uuid_extract_timestamp()`; faster B-tree `IN`/`= ANY`; parallel BRIN build; block-level incremental backups (`summarize_wal` + `pg_combinebackup`); `pg_upgrade --copy-file-range`; `pg_createsubscriber` & failover slots; `pg_stat_checkpointer`; SLRU `*_buffers` GUCs; `builtin` `C.UTF-8` provider; identity cols & exclusion constraints on partitioned tables; `login` event trigger. |
| **PG 18** | Nov 2030 | Native `uuidv7()` & `uuidv4()` alias; B-tree **Skip Scan**; AIO (`io_method = worker \| io_uring`, `pg_aios`, raised `effective_io_concurrency = 16`); `VIRTUAL` generated cols default (`NOT NULL`/`CHECK` allowed, not indexable — use `STORED`); `ADD CONSTRAINT ... NOT NULL col NOT VALID`; `NOT ENFORCED` CHECK/FK; temporal `WITHOUT OVERLAPS` / `PERIOD`; `RETURNING OLD`/`NEW`; `EXPLAIN ANALYZE` auto-`BUFFERS` + `Index Searches` + `Materialize`/`WindowAgg`/`CTE` memory + fractional rows + `Disabled`; optimizer self-join elimination, `DISTINCT` reordering, same-col `OR`→array & `IN (VALUES)`→`ANY`; parallel GIN build; OAuth 2.0 (`oauth` HBA + `oauth_validator_libraries`); MD5 deprecated; `LIKE` on nondeterministic collations + `casefold()`; `array_sort()`/`array_reverse()`; `pg_upgrade --swap` (destructive) + stats preserved (not extended stats → `vacuumdb --missing-stats-only`); `pg_dump --statistics`; `initdb` checksums on by default; `autovacuum_vacuum_max_threshold`, eager freezing (`vacuum_max_eager_freeze_failure_rate`), `autovacuum_worker_slots` + reloadable `autovacuum_max_workers`, `VACUUM ONLY`, `total_autovacuum_time`; `idle_replication_slot_timeout` & `publish_generated_columns = 'stored'`; `pg_stat_io` WAL rows (removed from `pg_stat_wal`); `pg_stat_statements` `parallel_workers_launched`; `gin_index_check()`; `log_lock_failures`; `PG_UNICODE_FAST`. |
| **PG 19** | Nov 2031 | `REPACK (CONCURRENTLY)`; `INSERT ... ON CONFLICT DO SELECT`; `WAIT FOR LSN`; **`jit = off` default**; `pg_plan_advice` / `pg_stash_advice` (`EXPLAIN (PLAN_ADVICE)` when loaded); auto-scaling AIO (`io_min/max_workers`; `io_workers` **removed**); `EXPLAIN (ANALYZE, IO)`; `default_toast_compression = lz4` (if built `--with-lz4`; existing TOAST not recompressed even by `REPACK`); **`max_locks_per_transaction` 64→128**; **`log_lock_waits = on` default**; `NOT IN` → anti-join when NULL-free; `enable_eager_aggregate`; parallel autovacuum + `pg_stat_autovacuum_scores` + shared parallel-vacuum cost limit; `pg_get_multixact_stats()` (64-bit members, **32-bit IDs still freeze**); `pg_stat_lock`; `Buffer` wait event renames; TLS SNI (`pg_hosts.conf`); RADIUS removed; `standard_conforming_strings` forced on; `effective_wal_level` auto-logical from `replica`; `FOR ALL SEQUENCES` / `REFRESH SEQUENCES` (on-demand, not streaming) & `EXCEPT`; `IGNORE NULLS` windows; `COPY ON_ERROR set_null` / `FORMAT json`; `tid_block()`/`tid_offset()` & parallel TID scans; `btree_gist` inet/cidr blocks `pg_upgrade` (use core GiST `inet_ops`). |

## Output Formats

- **Build (Path A):** `Requirements & Assumptions` · `Schema & Constraints` · `Indexing Plan (index → query → HOT/write cost)` · `Migration & Lock Safety` · `Verification & Rollback`.
- **Optimize (Path B):** `Workload` · `Evidence` · `Diagnosis` · `Recommendation` · `SQL` · `Tradeoffs (write/HOT/storage/lock)` · `Verification` · `Rollback`.
- **Migrate / Ops (Path C):** `Inventory & Pre-Checks` · `Staged Runbook & Lock/Downtime Budget` · `Verification` · `Rollback / Fallback`.

## Reference Index (58 Files — Read Before Advising)

### Pillar 1: Building — Schema, Modeling, Features & Security (22 Files)

| File | Read when… |
|------|------------|
| `references/schema-design-system.md` | Designing core relational architecture, anti-patterns (polymorphic/EAV/soft deletes), multi-tenant `(tenant_id, id)` keys, `VIRTUAL` vs `STORED` generated columns, or temporal `WITHOUT OVERLAPS`. |
| `references/schema-modeling-relationships.md` | Normalizing (FDs, 1NF→BCNF), modeling `1:1`/`1:N`/`M:N` bridge tables, ERD conventions, FK `ON DELETE`/`SET NULL (cols)` actions, or OLTP vs OLAP star/snowflake/SCD-2 design. |
| `references/schema-data-types.md` | Selecting column types (`bigint`, `text`, `timestamptz` vs wall-clock `timestamp`, `numeric`, ICU collations, alignment, TOAST `lz4`). |
| `references/schema-primary-keys.md` | Choosing `bigint` identity vs PG 18+ `uuidv7()` vs composite PKs, or managing `SEQUENCE CACHE`, exhaustion monitoring, and `setval`. |
| `references/schema-foreign-key-indexes.md` | Indexing FKs and running the accurate missing-FK-index diagnostic (incl. `IS NOT NULL` partial FKs and `conparentid = 0`). |
| `references/schema-constraints.md` | Writing idempotent/concurrent constraints (`USING INDEX`, `NOT VALID`, `NULLS NOT DISTINCT`), `DEFERRABLE` + `SET CONSTRAINTS`, or `NOT ENFORCED`. |
| `references/schema-custom-types.md` | Choosing lookup tables vs `CHECK` vs `ENUM`, `DOMAIN`, ranges/multiranges, `inet`/`cidr` (PG 19 GiST `inet_ops`), `hstore`, or composite types. |
| `references/schema-lowercase-identifiers.md` | Avoiding mixed-case quoting bugs, reserved words, and 63-byte `NAMEDATALEN` silent truncation. |
| `references/data-n-plus-one.md` | Replacing N+1 loops with `= ANY($1::type[])`, `JOIN` (avoiding cartesian fan-out), or libpq/driver wire pipelining. |
| `references/data-pagination.md` | Building keyset pagination (incl. mixed sort directions, NULL traps, `LIMIT N + 1` instead of `COUNT(*)`). |
| `references/data-batch-inserts.md` | Bulk loading via `UNNEST`, `VALUES`, or `COPY` (`ON_ERROR ignore`/`set_null`, `REJECT_LIMIT`, `HEADER n`, `FORMAT json`), unlogged staging, table-swap `LIKE` caveats, or chunked `UPDATE`/`DELETE` batching. |
| `references/data-upsert.md` | Writing atomic `ON CONFLICT` (`IS DISTINCT FROM`, non-deferrable/exclusion arbiter rules, avoiding `xmax = 0`), `MERGE ... RETURNING`, `OLD`/`NEW`, or PG 19 `ON CONFLICT DO SELECT`. |
| `references/advanced-jsonb.md` | Indexing `jsonb` (`jsonb_ops` vs `jsonb_path_ops`), subscripting/operators, avoiding TOAST update rewrite bloat, or using PG 17+ `JSON_TABLE()` / SQL/JSON. |
| `references/advanced-arrays.md` | Indexing arrays (`@>` / `&&` — never `= ANY()` with GIN), `cardinality()`, PG 18+ `array_sort()`/`array_reverse()`, or deciding arrays vs join tables. |
| `references/advanced-full-text-search.md` | Building `STORED` `tsvector` (trigger + backfill on live tables!), `websearch_to_tsquery`, `pg_trgm`, GIN `fastupdate`, and PG 18/19 stemmer/locale reindexing. |
| `references/advanced-functions-triggers-notify.md` | Writing functions vs procedures (`CALL`/`COMMIT`), volatility/`PARALLEL`/`LEAKPROOF`, `BEGIN ATOMIC`, row/statement/event triggers, or `LISTEN`/`NOTIFY` vs outbox. |
| `references/advanced-extensions.md` | Evaluating extensions (`pg_stat_statements`, `auto_explain`, `btree_gist` PG 19 upgrade fix, `postgres_fdw`, `amcheck`, `pgstattuple`, `pgvector`, `pg_partman`, `hypopg`, `pg_plan_advice`). |
| `references/security-parameterized-queries.md` | Eliminating SQL injection in values (`$1`) and dynamic identifiers (`format('%I', ...)` / allowlists). |
| `references/security-rls-basics.md` | Implementing multi-tenant RLS, `PERMISSIVE` vs `RESTRICTIVE` policies, `FORCE RLS` vs superusers/`BYPASSRLS`, `SET LOCAL` under pooling, `WITH CHECK`, and `security_invoker` views. |
| `references/security-rls-performance.md` | Caching uncorrelated InitPlan lookups in RLS, safe `SECURITY DEFINER` helpers, `LEAKPROOF` pushdown, and `SET ROLE` `EXPLAIN`. |
| `references/security-privileges.md` | Applying least-privilege roles (`app_migrator`/`app_runtime`/`app_readonly`), `MAINTAIN` & predefined roles, `ALTER DEFAULT PRIVILEGES`, and `search_path` hardening. |
| `references/security-authentication-tls.md` | Configuring `pg_hba.conf`, MD5→`scram-sha-256` & channel binding, OAuth 2.0 (PG 18+), TLS `sslmode=verify-full`, and PG 19 SNI `pg_hosts.conf`. |

### Pillar 2: Optimizing — Internals, Indexing, Execution, Locking & Connections (29 Files)

| File | Read when… |
|------|------------|
| `references/internals-storage-mvcc.md` | Understanding `PGDATA`, `pg_catalog`, OID/`relfilenode`, `template0`/`template1`, `search_path` hijack, `UNLOGGED`/`TEMP`, system cols, 8 KB pages/hint bits/VM/FSM, MVCC, MultiXacts, HOT pruning, or TOAST modes. |
| `references/query-plan-nodes-joins.md` | Understanding CBO costs, `pg_stats`/`default_statistics_target`, scan/join/sort nodes (lossy Bitmap Heap, `Memoize`, `Incremental Sort`, Top-N), GEQO/`join_collapse_limit`, partitionwise/PG 19 eager agg, or parallel query. |
| `references/query-pitfalls-and-stats.md` | Fixing misestimates (`CREATE STATISTICS`), `NOT IN` NULL traps (incl. PG 19 anti-join), sargability, `OR`→`UNION ALL`, `LATERAL` Top-N, `plan_cache_mode`, `jit`, or `pg_plan_advice`. |
| `references/query-missing-indexes.md` | Diagnosing `Seq Scan` on `WHERE`/`JOIN` filters and running the pre-index checklist. |
| `references/query-index-types.md` | Choosing B-tree (`text_pattern_ops`), GIN, GiST (+ `btree_gist`), SP-GiST, BRIN (`minmax_multi`/`bloom`, correlation), Hash, parallel builds (B-tree/BRIN/GIN), or `CLUSTER`/`REPACK USING INDEX`. |
| `references/query-composite-indexes.md` | Ordering multi-column B-tree keys (Equality → Range/Sort), mixed sort directions, and PG 18+ B-tree Skip Scan limits. |
| `references/query-partial-indexes.md` | Indexing hot subsets, conditional `UNIQUE` invariants, bound-param implication traps, and `IS NOT NULL` partial FK nuances. |
| `references/query-covering-indexes.md` | Using `INCLUDE` for `Index Only Scan`, keeping `Heap Fetches: 0`, and avoiding HOT breakage. |
| `references/query-expression-indexes.md` | Indexing computed predicates, `IMMUTABLE` rules, expression statistics, and avoiding `VIRTUAL` generated cols. |
| `references/query-low-cardinality.md` | Replacing standalone boolean/status indexes with partial or Skip-Scan-friendly composite indexes. |
| `references/query-index-maintenance-hot.md` | Protecting HOT updates (`fillfactor`), dropping `INVALID` indexes, auditing unused indexes (`last_idx_scan`, `indisreplident`), tuning GIN `fastupdate`, or online rebuilds. |
| `references/advanced-vector-search.md` | Implementing `pgvector` (`vector`/`halfvec`/`bit`/`sparsevec`), tuning HNSW vs IVFFlat, filtered iterative scans, binary quantization + rerank, and recall testing. |
| `references/advanced-window-functions-cte.md` | Writing window analytics (PG 19 `IGNORE NULLS`, gaps-and-islands, `date_bin`, `generate_series`), cycle-safe recursive CTEs (`CYCLE` + depth cap), `[NOT] MATERIALIZED` fences, and `REFRESH MATERIALIZED VIEW CONCURRENTLY`. |
| `references/data-ctid-batch-processing.md` | Running resumable full-table sequential I/O batch jobs on huge static tables (incl. PG 19 parallel TID scans & `tid_block()`/`tid_offset()`). |
| `references/lock-modes-contention.md` | Checking the 8 table lock & row-lock conflict matrices, `NOWAIT`, optimistic `version` CAS vs pessimistic, `LWLock`/`Buffer` wait events, `pg_blocking_pids()` tree, `pg_stat_lock`, or `READ ONLY DEFERRABLE`. |
| `references/lock-isolation-and-mvcc.md` | Choosing isolation levels (`READ COMMITTED` EvalPlanQual/`REPEATABLE READ`/`SERIALIZABLE`), `40001`/`40P01` app retry rules, `FOR NO KEY UPDATE` vs `FOR UPDATE`, or preventing >64 subtransaction SLRU stalls. |
| `references/lock-short-transactions.md` | Moving external HTTP/API I/O out of transactions and scoping `lock_timeout`/`statement_timeout`/`transaction_timeout`. |
| `references/lock-deadlock-prevention.md` | Enforcing deterministic `ORDER BY ... FOR NO KEY UPDATE` lock ordering across updates and batch upserts. |
| `references/lock-skip-locked.md` | Building `FOR UPDATE SKIP LOCKED` job queues with partial indexes, expired-lease reclaim, and aggressive autovacuum. |
| `references/lock-advisory.md` | Using 64-bit `hashtextextended` / two-int advisory locks and `pg_advisory_xact_lock` safely under transaction pooling. |
| `references/conn-pooling.md` | Sizing connection pools for NVMe/cloud/AIO, PgBouncer config & `SHOW POOLS` admin console, transaction vs session mode, app-pool stacking, and routing DDL to direct port 5432. |
| `references/conn-limits.md` | Computing `max_connections` and `work_mem` from RAM, active concurrency, parallel workers, and `hash_mem_multiplier`. |
| `references/conn-idle-timeout.md` | Setting `idle_in_transaction_session_timeout`, `transaction_timeout` (PG 17+), direct-only `idle_session_timeout`, and pooler timeouts. |
| `references/conn-prepared-statements.md` | Enabling PgBouncer 1.21+ `max_prepared_statements` in transaction mode and avoiding 6th-execution generic-plan cliffs (`plan_cache_mode`). |
| `references/monitor-explain-analyze.md` | Reading `EXPLAIN (ANALYZE, BUFFERS)` plans, PG 16–19 options (`GENERIC_PLAN`, `SERIALIZE`, `MEMORY`, `WAL`, `IO`, `PLAN_ADVICE`), and safe DML/RLS profiling. |
| `references/monitor-pg-stat-statements.md` | Configuring `shared_preload_libraries`/`track_io_timing` and querying top time, temp spills, and I/O in `pg_stat_statements`. |
| `references/monitor-vacuum-analyze.md` | Preventing XID/MultiXact wraparound, clearing vacuum blockers, tuning autovacuum (PG 17–19), measuring bloat (`pgstattuple`), and running PG 19 `REPACK (CONCURRENTLY)`. |
| `references/monitor-connection-memory.md` | Auditing `shared_buffers`, `effective_cache_size`, `random_page_cost`, `huge_pages`, `pg_stat_io`, `pg_aios`, `pg_stat_wal`, and `pg_buffercache`. |
| `references/monitor-modern-postgres-tuning.md` | Tuning PG 18/19 AIO (`io_method`, `io_min/max_workers`), `jit`, checkpoints, `bgwriter`, FPI/`wal_compression`, `synchronous_commit`, ring buffers, and `auto_explain`. |

### Pillar 3: Migrating — Zero-Downtime DDL, Partitioning, Upgrades, Replication & Recovery (7 Files)

| File | Read when… |
|------|------------|
| `references/schema-zero-downtime-migrations.md` | Authoring lock-safe DDL, avoiding lock queues, transactional vs non-transactional DDL, expand/contract, or configuring Flyway/Goose/Atlas/pgroll/Rails/Django/squawk. |
| `references/schema-partitioning.md` | Designing `RANGE`/`LIST`/`HASH` partitions, zero-downtime `ATTACH PARTITION` (pre-`CHECK` + concurrent indexes), `DETACH CONCURRENTLY`, or runtime pruning. |
| `references/ops-major-upgrades-collation.md` | Planning `pg_upgrade` (`--check`/`--link`/`--clone`/`--swap`), `pg_dump`/`pg_restore`, PG 19 blockers, post-upgrade stats, or OS `glibc`/ICU collation drift + `amcheck`. |
| `references/replication-physical-ha.md` | Running streaming replicas, bounding replication slots, tuning `hot_standby_feedback` vs cancels, sync quorums (`FIRST`/`ANY`), PG 19 `WAIT FOR LSN`, Patroni, `pg_rewind`, or PG 17 failover slots. |
| `references/replication-logical-cdc.md` | Configuring `PUBLICATION`/`SUBSCRIPTION`, `REPLICA IDENTITY`, PG 19 `ALL SEQUENCES`/`EXCEPT`/`effective_wal_level`, `pg_createsubscriber`, blue/green upgrades, Debezium/pgcopydb/pgloader, or Citus. |
| `references/ops-backup-pitr.md` | Designing physical backup & RPO/RTO, `pg_dump`/`pg_restore` formats & PG 18 `--statistics`, WAL archiving, PG 17 incremental backups (`summarize_wal` + `pg_combinebackup`), pgBackRest/WAL-G/Barman/pg_probackup, PITR targets, timelines, post-restore checks, and restore drills. |
| `references/ops-planetscale.md` | Deploying or troubleshooting on PlanetScale Postgres (local/dedicated PgBouncer `\|pool`, `sslnegotiation=direct`, extensions, MCP tools, `pscale` CLI & Insights API). |

## Index Type Quick Reference

| Type | Best for | Key Caveat |
|------|----------|------------|
| **B-tree** *(default)* | `=`, `<`/`>`, `BETWEEN`, `IN`/`= ANY`, `IS NULL`, `ORDER BY`, prefix `LIKE` (`text_pattern_ops`), JOIN/FK keys | Equality → Range/Sort order; PG 18+ Skip Scan helps only low-cardinality leading columns. |
| **GIN** | JSONB (`@>`, `@?`, `@@`, `?`), arrays (`@>`, `&&` — *not* `= ANY`), `tsvector`, `pg_trgm` | Slow writes; `fastupdate` pending-list flushes spike latency; parallel build PG 18+. |
| **GiST** | Ranges (`&&`, `@>`), PostGIS, KNN (`<->`), `inet_ops` (PG 19 default), exclusion & PG 18+ temporal keys | Needs `btree_gist` for scalar `=` + range `&&` (don't use `btree_gist` for `inet`/`cidr` on PG 19). |
| **SP-GiST** | Non-balanced trees: `inet`/`cidr`, quad-trees, radix text prefix | Specialized; verify operator class support first. |
| **BRIN** | Huge (>10 GB) append-only tables with `abs(pg_stats.correlation)` ≈ 1.0 | Useless after random updates/deletes; **does not block HOT updates (PG 16+)**; `minmax_multi`/`bloom` opclasses. |
| **Hash** | Strict equality (`=`) on wide scalars (long URLs/tokens) where sorting is never needed | No range, sort, unique, or multi-column support; benchmark vs B-tree. |
| **HNSW / IVFFlat** | `pgvector` ANN vector similarity (`vector` ≤2k, `halfvec` ≤4k, `bit` ≤64k dims) | Third-party extension; use iterative scans/partial indexes for filtered vector queries. |

## High-Impact Pitfalls to Flag Immediately

1. **`SET LOCAL lock_timeout` outside `BEGIN ... COMMIT`** — silently ignored (no-op), leaving unbounded lock waits (`references/schema-zero-downtime-migrations.md`).
2. **`ADD ... NOT VALID` + `VALIDATE CONSTRAINT` in one migration transaction** — holds `ACCESS EXCLUSIVE` across the full table scan; disable per-file tx wrapping or split files (`references/schema-zero-downtime-migrations.md`).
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
