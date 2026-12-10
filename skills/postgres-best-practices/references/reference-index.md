## PostgreSQL reference index

### Pillar 1: Building — Schema, Modeling, Features & Security (22 Files)

| File | Read when… |
|------|------------|
| [schema-design-system.md](schema-design-system.md) | Designing core relational architecture, anti-patterns (polymorphic/EAV/soft deletes), multi-tenant `(tenant_id, id)` keys, `VIRTUAL` vs `STORED` generated columns, or temporal `WITHOUT OVERLAPS`. |
| [schema-modeling-relationships.md](schema-modeling-relationships.md) | Normalizing (FDs, 1NF→BCNF), modeling `1:1`/`1:N`/`M:N` bridge tables, ERD conventions, FK `ON DELETE`/`SET NULL (cols)` actions, or OLTP vs OLAP star/snowflake/SCD-2 design. |
| [schema-data-types.md](schema-data-types.md) | Selecting column types (`bigint`, `text`, `timestamptz` vs wall-clock `timestamp`, `numeric`, ICU collations, alignment, TOAST `lz4`). |
| [schema-primary-keys.md](schema-primary-keys.md) | Choosing `bigint` identity vs PG 18+ `uuidv7()` vs composite PKs, or managing `SEQUENCE CACHE`, exhaustion monitoring, and `setval`. |
| [schema-foreign-key-indexes.md](schema-foreign-key-indexes.md) | Indexing FKs and running the accurate missing-FK-index diagnostic (incl. `IS NOT NULL` partial FKs and `conparentid = 0`). |
| [schema-constraints.md](schema-constraints.md) | Writing idempotent/concurrent constraints (`USING INDEX`, `NOT VALID`, `NULLS NOT DISTINCT`), `DEFERRABLE` + `SET CONSTRAINTS`, or `NOT ENFORCED`. |
| [schema-custom-types.md](schema-custom-types.md) | Choosing lookup tables vs `CHECK` vs `ENUM`, `DOMAIN`, ranges/multiranges, `inet`/`cidr` (PG 19 GiST `inet_ops`), `hstore`, or composite types. |
| [schema-lowercase-identifiers.md](schema-lowercase-identifiers.md) | Avoiding mixed-case quoting bugs, reserved words, and 63-byte `NAMEDATALEN` silent truncation. |
| [data-n-plus-one.md](data-n-plus-one.md) | Replacing N+1 loops with `= ANY($1::type[])`, `JOIN` (avoiding cartesian fan-out), or libpq/driver wire pipelining. |
| [data-pagination.md](data-pagination.md) | Building keyset pagination (incl. mixed sort directions, NULL traps, `LIMIT N + 1` instead of `COUNT(*)`). |
| [data-batch-inserts.md](data-batch-inserts.md) | Bulk loading via `UNNEST`, `VALUES`, or `COPY` (`ON_ERROR ignore`/`set_null`, `REJECT_LIMIT`, `HEADER n`, `FORMAT json`), unlogged staging, table-swap `LIKE` caveats, or chunked `UPDATE`/`DELETE` batching. |
| [data-upsert.md](data-upsert.md) | Writing atomic `ON CONFLICT` (`IS DISTINCT FROM`, non-deferrable/exclusion arbiter rules, avoiding `xmax = 0`), `MERGE ... RETURNING`, `OLD`/`NEW`, or PG 19 `ON CONFLICT DO SELECT`. |
| [advanced-jsonb.md](advanced-jsonb.md) | Indexing `jsonb` (`jsonb_ops` vs `jsonb_path_ops`), subscripting/operators, avoiding TOAST update rewrite bloat, or using PG 17+ `JSON_TABLE()` / SQL/JSON. |
| [advanced-arrays.md](advanced-arrays.md) | Indexing arrays (`@>` / `&&` — never `= ANY()` with GIN), `cardinality()`, PG 18+ `array_sort()`/`array_reverse()`, or deciding arrays vs join tables. |
| [advanced-full-text-search.md](advanced-full-text-search.md) | Building `STORED` `tsvector` (trigger + backfill on live tables!), `websearch_to_tsquery`, `pg_trgm`, GIN `fastupdate`, and PG 18/19 stemmer/locale reindexing. |
| [advanced-functions-triggers-notify.md](advanced-functions-triggers-notify.md) | Writing functions vs procedures (`CALL`/`COMMIT`), volatility/`PARALLEL`/`LEAKPROOF`, `BEGIN ATOMIC`, row/statement/event triggers, or `LISTEN`/`NOTIFY` vs outbox. |
| [advanced-extensions.md](advanced-extensions.md) | Evaluating extensions (`pg_stat_statements`, `auto_explain`, `btree_gist` PG 19 upgrade fix, `postgres_fdw`, `amcheck`, `pgstattuple`, `pgvector`, `pg_partman`, `hypopg`, `pg_plan_advice`). |
| [security-parameterized-queries.md](security-parameterized-queries.md) | Eliminating SQL injection in values (`$1`) and dynamic identifiers (`format('%I', ...)` / allowlists). |
| [security-rls-basics.md](security-rls-basics.md) | Implementing multi-tenant RLS, `PERMISSIVE` vs `RESTRICTIVE` policies, `FORCE RLS` vs superusers/`BYPASSRLS`, `SET LOCAL` under pooling, `WITH CHECK`, and `security_invoker` views. |
| [security-rls-performance.md](security-rls-performance.md) | Caching uncorrelated InitPlan lookups in RLS, safe `SECURITY DEFINER` helpers, `LEAKPROOF` pushdown, and `SET ROLE` `EXPLAIN`. |
| [security-privileges.md](security-privileges.md) | Applying least-privilege roles (`app_migrator`/`app_runtime`/`app_readonly`), `MAINTAIN` & predefined roles, `ALTER DEFAULT PRIVILEGES`, and `search_path` hardening. |
| [security-authentication-tls.md](security-authentication-tls.md) | Configuring `pg_hba.conf`, MD5→`scram-sha-256` & channel binding, OAuth 2.0 (PG 18+), TLS `sslmode=verify-full`, and PG 19 SNI `pg_hosts.conf`. |

### Pillar 2: Optimizing — Internals, Indexing, Execution, Locking & Connections (29 Files)

| File | Read when… |
|------|------------|
| [internals-storage-mvcc.md](internals-storage-mvcc.md) | Understanding `PGDATA`, `pg_catalog`, OID/`relfilenode`, `template0`/`template1`, `search_path` hijack, `UNLOGGED`/`TEMP`, system cols, 8 KB pages/hint bits/VM/FSM, MVCC, MultiXacts, HOT pruning, or TOAST modes. |
| [query-plan-nodes-joins.md](query-plan-nodes-joins.md) | Understanding CBO costs, `pg_stats`/`default_statistics_target`, scan/join/sort nodes (lossy Bitmap Heap, `Memoize`, `Incremental Sort`, Top-N), GEQO/`join_collapse_limit`, partitionwise/PG 19 eager agg, or parallel query. |
| [query-pitfalls-and-stats.md](query-pitfalls-and-stats.md) | Fixing misestimates (`CREATE STATISTICS`), `NOT IN` NULL traps (incl. PG 19 anti-join), sargability, `OR`→`UNION ALL`, `LATERAL` Top-N, `plan_cache_mode`, `jit`, or `pg_plan_advice`. |
| [query-missing-indexes.md](query-missing-indexes.md) | Diagnosing `Seq Scan` on `WHERE`/`JOIN` filters and running the pre-index checklist. |
| [query-index-types.md](query-index-types.md) | Choosing B-tree (`text_pattern_ops`), GIN, GiST (+ `btree_gist`), SP-GiST, BRIN (`minmax_multi`/`bloom`, correlation), Hash, parallel builds (B-tree/BRIN/GIN), or `CLUSTER`/`REPACK USING INDEX`. |
| [query-composite-indexes.md](query-composite-indexes.md) | Ordering multi-column B-tree keys (Equality → Range/Sort), mixed sort directions, and PG 18+ B-tree Skip Scan limits. |
| [query-partial-indexes.md](query-partial-indexes.md) | Indexing hot subsets, conditional `UNIQUE` invariants, bound-param implication traps, and `IS NOT NULL` partial FK nuances. |
| [query-covering-indexes.md](query-covering-indexes.md) | Using `INCLUDE` for `Index Only Scan`, keeping `Heap Fetches: 0`, and avoiding HOT breakage. |
| [query-expression-indexes.md](query-expression-indexes.md) | Indexing computed predicates, `IMMUTABLE` rules, expression statistics, and avoiding `VIRTUAL` generated cols. |
| [query-low-cardinality.md](query-low-cardinality.md) | Replacing standalone boolean/status indexes with partial or Skip-Scan-friendly composite indexes. |
| [query-index-maintenance-hot.md](query-index-maintenance-hot.md) | Protecting HOT updates (`fillfactor`), dropping `INVALID` indexes, auditing unused indexes (`last_idx_scan`, `indisreplident`), tuning GIN `fastupdate`, or online rebuilds. |
| [advanced-vector-search.md](advanced-vector-search.md) | Implementing `pgvector` (`vector`/`halfvec`/`bit`/`sparsevec`), tuning HNSW vs IVFFlat, filtered iterative scans, binary quantization + rerank, and recall testing. |
| [advanced-window-functions-cte.md](advanced-window-functions-cte.md) | Writing window analytics (PG 19 `IGNORE NULLS`, gaps-and-islands, `date_bin`, `generate_series`), cycle-safe recursive CTEs (`CYCLE` + depth cap), `[NOT] MATERIALIZED` fences, and `REFRESH MATERIALIZED VIEW CONCURRENTLY`. |
| [data-ctid-batch-processing.md](data-ctid-batch-processing.md) | Running resumable full-table sequential I/O batch jobs on huge static tables (incl. PG 19 parallel TID scans & `tid_block()`/`tid_offset()`). |
| [lock-modes-contention.md](lock-modes-contention.md) | Checking the 8 table lock & row-lock conflict matrices, `NOWAIT`, optimistic `version` CAS vs pessimistic, `LWLock`/`Buffer` wait events, `pg_blocking_pids()` tree, `pg_stat_lock`, or `READ ONLY DEFERRABLE`. |
| [lock-isolation-and-mvcc.md](lock-isolation-and-mvcc.md) | Choosing isolation levels (`READ COMMITTED` EvalPlanQual/`REPEATABLE READ`/`SERIALIZABLE`), `40001`/`40P01` app retry rules, `FOR NO KEY UPDATE` vs `FOR UPDATE`, or preventing >64 subtransaction SLRU stalls. |
| [lock-short-transactions.md](lock-short-transactions.md) | Moving external HTTP/API I/O out of transactions and scoping `lock_timeout`/`statement_timeout`/`transaction_timeout`. |
| [lock-deadlock-prevention.md](lock-deadlock-prevention.md) | Enforcing deterministic `ORDER BY ... FOR NO KEY UPDATE` lock ordering across updates and batch upserts. |
| [lock-skip-locked.md](lock-skip-locked.md) | Building `FOR UPDATE SKIP LOCKED` job queues with partial indexes, expired-lease reclaim, and aggressive autovacuum. |
| [lock-advisory.md](lock-advisory.md) | Using 64-bit `hashtextextended` / two-int advisory locks and `pg_advisory_xact_lock` safely under transaction pooling. |
| [conn-pooling.md](conn-pooling.md) | Sizing connection pools for NVMe/cloud/AIO, PgBouncer config & `SHOW POOLS` admin console, transaction vs session mode, app-pool stacking, and routing DDL to direct port 5432. |
| [conn-limits.md](conn-limits.md) | Computing `max_connections` and `work_mem` from RAM, active concurrency, parallel workers, and `hash_mem_multiplier`. |
| [conn-idle-timeout.md](conn-idle-timeout.md) | Setting `idle_in_transaction_session_timeout`, `transaction_timeout` (PG 17+), direct-only `idle_session_timeout`, and pooler timeouts. |
| [conn-prepared-statements.md](conn-prepared-statements.md) | Enabling PgBouncer 1.21+ `max_prepared_statements` in transaction mode and avoiding 6th-execution generic-plan cliffs (`plan_cache_mode`). |
| [monitor-explain-analyze.md](monitor-explain-analyze.md) | Reading `EXPLAIN (ANALYZE, BUFFERS)` plans, PG 16–19 options (`GENERIC_PLAN`, `SERIALIZE`, `MEMORY`, `WAL`, `IO`, `PLAN_ADVICE`), and safe DML/RLS profiling. |
| [monitor-pg-stat-statements.md](monitor-pg-stat-statements.md) | Configuring `shared_preload_libraries`/`track_io_timing` and querying top time, temp spills, and I/O in `pg_stat_statements`. |
| [monitor-vacuum-analyze.md](monitor-vacuum-analyze.md) | Preventing XID/MultiXact wraparound, clearing vacuum blockers, tuning autovacuum (PG 17–19), measuring bloat (`pgstattuple`), and running PG 19 `REPACK (CONCURRENTLY)`. |
| [monitor-connection-memory.md](monitor-connection-memory.md) | Auditing `shared_buffers`, `effective_cache_size`, `random_page_cost`, `huge_pages`, `pg_stat_io`, `pg_aios`, `pg_stat_wal`, and `pg_buffercache`. |
| [monitor-modern-postgres-tuning.md](monitor-modern-postgres-tuning.md) | Tuning PG 18/19 AIO (`io_method`, `io_min/max_workers`), `jit`, checkpoints, `bgwriter`, FPI/`wal_compression`, `synchronous_commit`, ring buffers, and `auto_explain`. |

### Pillar 3: Migrating — Zero-Downtime DDL, Partitioning, Upgrades, Replication & Recovery (7 Files)

| File | Read when… |
|------|------------|
| [schema-zero-downtime-migrations.md](schema-zero-downtime-migrations.md) | Authoring lock-safe DDL, avoiding lock queues, transactional vs non-transactional DDL, expand/contract, or configuring Flyway/Goose/Atlas/pgroll/Rails/Django/squawk. |
| [schema-partitioning.md](schema-partitioning.md) | Designing `RANGE`/`LIST`/`HASH` partitions, zero-downtime `ATTACH PARTITION` (pre-`CHECK` + concurrent indexes), `DETACH CONCURRENTLY`, or runtime pruning. |
| [ops-major-upgrades-collation.md](ops-major-upgrades-collation.md) | Planning `pg_upgrade` (`--check`/`--link`/`--clone`/`--swap`), `pg_dump`/`pg_restore`, PG 19 blockers, post-upgrade stats, or OS `glibc`/ICU collation drift + `amcheck`. |
| [replication-physical-ha.md](replication-physical-ha.md) | Running streaming replicas, bounding replication slots, tuning `hot_standby_feedback` vs cancels, sync quorums (`FIRST`/`ANY`), PG 19 `WAIT FOR LSN`, Patroni, `pg_rewind`, or PG 17 failover slots. |
| [replication-logical-cdc.md](replication-logical-cdc.md) | Configuring `PUBLICATION`/`SUBSCRIPTION`, `REPLICA IDENTITY`, PG 19 `ALL SEQUENCES`/`EXCEPT`/`effective_wal_level`, `pg_createsubscriber`, blue/green upgrades, Debezium/pgcopydb/pgloader, or Citus. |
| [ops-backup-pitr.md](ops-backup-pitr.md) | Designing physical backup & RPO/RTO, `pg_dump`/`pg_restore` formats & PG 18 `--statistics`, WAL archiving, PG 17 incremental backups (`summarize_wal` + `pg_combinebackup`), pgBackRest/WAL-G/Barman/pg_probackup, PITR targets, timelines, post-restore checks, and restore drills. |
| [ops-planetscale.md](ops-planetscale.md) | Deploying or troubleshooting on PlanetScale Postgres (local/dedicated PgBouncer `\|pool`, `sslnegotiation=direct`, extensions, MCP tools, `pscale` CLI & Insights API). |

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


### Operational playbooks

- [version-capabilities.md](version-capabilities.md)
- [online-backfills.md](online-backfills.md)
- [pos-rail-design-b.md](pos-rail-design-b.md)
- [external-effects.md](external-effects.md)
- [go-pgx-sqlc.md](go-pgx-sqlc.md)
- [fleet-operations.md](fleet-operations.md)
