---
title: Manage VACUUM, Autovacuum, XID Wraparound, and Online Bloat Reclamation
impact: HIGH
impactDescription: Prevents catastrophic XID wraparound shutdowns, stale-stats plan regressions, and table bloat
tags: vacuum, analyze, autovacuum, xid-wraparound, bloat, repack, tidstore, pg17, pg18, pg19
---

## Manage `VACUUM`, Autovacuum, XID Wraparound, and Online Bloat Reclamation

PostgreSQL MVCC marks updated/deleted tuples dead until `VACUUM` removes them, updates the visibility map (needed for Index-Only Scans), refreshes planner statistics (`ANALYZE`), and **freezes old Transaction IDs (XIDs)** to prevent wraparound shutdown.

### 1. Monitor XID Wraparound & Vacuum Blockers (Prevent Catastrophic Outages)

If `age(datfrozenxid)` approaches 2 billion (`autovacuum_freeze_max_age` default 200M triggers anti-wraparound autovacuum; hard stop at ~2.1B refuses ALL writes!), the database shuts down writes until emergency vacuum completes.

```sql
-- 1. Check oldest unfrozen XID age per database and table (alert well before 1B!)
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2147483647, 1) AS pct_to_wraparound
FROM pg_database
ORDER BY xid_age DESC;

SELECT s.schemaname, s.relname, age(c.relfrozenxid) AS xid_age,
       s.n_live_tup, s.n_dead_tup,
       round(100.0 * s.n_dead_tup / NULLIF(s.n_live_tup, 0), 1) AS dead_pct,
       s.last_autovacuum, s.last_autoanalyze
FROM pg_stat_user_tables s
JOIN pg_class c ON c.oid = s.relid
ORDER BY xid_age DESC
LIMIT 15;
-- dead_pct > 20% with rising n_dead_tup indicates autovacuum is falling behind on that table.

-- 2. Find what is pinning xmin and BLOCKING VACUUM from reclaiming dead tuples!
SELECT pid, usename, state, backend_xmin, now() - xact_start AS xact_age, left(query, 80)
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 10;

-- Also check abandoned replication slots & forgotten 2PC prepared transactions!
SELECT slot_name, active, xmin, catalog_xmin FROM pg_replication_slots;
SELECT gid, prepared, owner, database FROM pg_prepared_xacts;
```

**PG 19:** the server starts warning clients and the log when XID **or** MultiXact wraparound is less than **100 million** away (was 40M). Treat any such warning as an incident.

### 1b. MultiXact Wraparound (FK-Heavy and `FOR SHARE` Workloads)

Every FK check and `FOR SHARE`/`FOR KEY SHARE` lock that overlaps another locker creates a **MultiXact** (`internals-storage-mvcc.md`). PG 19 made multixact *members* 64-bit, but **MultiXact IDs are still 32-bit**. Monitor `mxid_age` like `age(datfrozenxid)`. Aggressive autovacuum starts at `autovacuum_multixact_freeze_max_age` (default 400M), and also when members exceed about 2B entries (about 10 GB in `pg_multixact/members`).

```sql
SELECT datname, mxid_age(datminmxid) AS mxid_age FROM pg_database ORDER BY 2 DESC;

SELECT c.oid::regclass AS table_name, mxid_age(c.relminmxid) AS mxid_age
FROM pg_class c WHERE c.relkind IN ('r', 'm', 't')
ORDER BY 2 DESC LIMIT 15;

-- PG 19+: live multixact usage (NULLs unless you have pg_read_all_stats)
SELECT num_mxids, num_members, pg_size_pretty(members_size) AS members_size, oldest_multixact
FROM pg_get_multixact_stats();
```

MXID exhaustion blocks only writes that need a new MultiXact (row locks). Replication slots don't hold back multixact cleanup; old transactions do.

### 2. Tune Autovacuum for High-Churn & Very Large Tables

Default `autovacuum_vacuum_scale_factor = 0.2` (20%) means a 100M-row table accumulates **20 million dead tuples** before autovacuum even starts!

```sql
-- Per-table tuning for high-churn tables
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.02,   -- trigger at 2% dead tuples
  autovacuum_analyze_scale_factor = 0.01,  -- refresh stats at 1% row changes
  autovacuum_vacuum_cost_limit = 1000      -- let hot table vacuum faster
);

-- PG 18+: Cap the dead-tuple threshold globally so giant tables don't wait for 20M+ dead rows!
-- ALTER SYSTEM SET autovacuum_vacuum_max_threshold = 10000000;

-- PG 18+: Reserve worker slots at startup so autovacuum_max_workers can be adjusted via reload
-- ALTER SYSTEM SET autovacuum_worker_slots = 16;          -- restart required
-- ALTER SYSTEM SET autovacuum_max_workers = 6;            -- reloadable up to autovacuum_worker_slots (PG 18+)
-- Note: raise autovacuum_vacuum_cost_limit proportionally so each worker isn't starved of I/O budget.

-- PG 18+: Eager freezing amortizes freeze work across normal vacuums (default 0.03; raise on append-mostly tables)
-- ALTER TABLE events SET (vacuum_max_eager_freeze_failure_rate = 0.05);

-- PG 18+: Manual VACUUM/ANALYZE skips child partitions/inheritance children only with ONLY:
-- VACUUM ONLY events;   -- (default recurses into partitions/children)
-- PG 16+: Bound shared-buffer churn during manual VACUUM:
-- VACUUM (BUFFER_USAGE_LIMIT '256kB') orders;

-- PG 18+: Cumulative vacuum/analyze time counters in pg_stat_user_tables
SELECT schemaname, relname,
       total_vacuum_time, total_autovacuum_time,
       total_analyze_time, total_autoanalyze_time
FROM pg_stat_user_tables
WHERE total_autovacuum_time > 0
ORDER BY total_autovacuum_time DESC
LIMIT 10;

-- PG 19+: Enable parallel index vacuuming inside autovacuum!
-- ALTER SYSTEM SET autovacuum_max_parallel_workers = 4;
-- ALTER TABLE orders SET (autovacuum_parallel_workers = 4);

-- Watch active vacuum progress
SELECT relid::regclass AS table_name, phase, heap_blks_total, heap_blks_scanned, heap_blks_vacuumed,
       round(100.0 * heap_blks_vacuumed / NULLIF(heap_blks_total, 0), 1) AS pct_complete
FROM pg_stat_progress_vacuum;

-- PG 19+: why autovacuum will (or won't) pick a table next, and in what order
SELECT schemaname, relname, score, xid_score, mxid_score, vacuum_score,
       vacuum_insert_score, analyze_score, do_vacuum, do_analyze, for_wraparound
FROM pg_stat_autovacuum_scores
ORDER BY score DESC LIMIT 20;
```

- **PG 19 autovacuum scoring:** tables are processed in descending `score` order (the max of the component scores). Re-weight priorities with `autovacuum_freeze_score_weight`, `autovacuum_multixact_freeze_score_weight`, `autovacuum_vacuum_score_weight`, `autovacuum_vacuum_insert_score_weight`, and `autovacuum_analyze_score_weight`.
- **PG 19 shared parallel-vacuum cost limit:** the leader and parallel workers now share one `vacuum_cost_limit` budget. Before PG 19, each worker had its own, so parallel `VACUUM` with cost-based delay **may run slower after upgrading**. Raise the cost limit for that run if needed.
- **PG 19 visibility map:** ordinary table scans can now mark pages all-visible (previously only `VACUUM` and `COPY FREEZE` could). Index-Only Scans benefit sooner on read-mostly tables; it doesn't replace vacuum for freezing or dead-tuple removal.

*PG 17+ note:* `VACUUM` uses the new `TidStore` memory structure and is no longer silently capped at 1 GB when `maintenance_work_mem` / `autovacuum_work_mem` is set higher — reducing multi-pass index scans on huge tables.

### 3. Keep Planner Statistics Current

```sql
ANALYZE orders;                       -- immediately after bulk loads / backfills / PG 15–17 upgrades
ANALYZE orders (status, created_at);  -- targeted column refresh
-- Note: PG 18+ pg_upgrade preserves ordinary optimizer statistics, but NOT extended
-- statistics (CREATE STATISTICS objects). After a PG 18+ upgrade run (shell):
--   vacuumdb --all --analyze-in-stages --missing-stats-only   (fast minimal stats first)
--   vacuumdb --all --analyze-only                             (then refresh cumulative stats)
```

### 3b. Measure Bloat Before Reclaiming It (`pgstattuple`)

`pg_total_relation_size(relid)` minus `pg_relation_size(relid)` separates heap size from indexes + TOAST — useful for storage triage, **not** a bloat estimate. Estimates from `n_dead_tup` or bloat-guessing queries are often off by a lot. Measure directly:

```sql
-- Storage breakdown (heap vs indexes + TOAST — NOT a bloat estimate)
SELECT schemaname, relname,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       pg_size_pretty(pg_relation_size(relid)) AS heap_size,
       pg_size_pretty(pg_total_relation_size(relid) - pg_relation_size(relid)) AS index_and_toast_size
FROM pg_stat_user_tables
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 20;

CREATE EXTENSION IF NOT EXISTS pgstattuple;

-- Exact: full scan of the table (I/O heavy, so run off-peak or on a replica)
SELECT table_len, tuple_percent, dead_tuple_percent, free_percent
FROM pgstattuple('orders');

-- Approximate: skips all-visible pages via the visibility map (much cheaper)
SELECT table_len, approx_tuple_percent, dead_tuple_percent, approx_free_percent
FROM pgstattuple_approx('orders');

-- B-tree index health: low avg_leaf_density / high leaf_fragmentation => REINDEX CONCURRENTLY
SELECT avg_leaf_density, leaf_fragmentation FROM pgstatindex('orders_pkey');
```

High `free_percent` after VACUUM is reusable space, not a problem by itself. Rewrite (below) only when free space stays high **and** scans read many mostly empty pages.

### 4. Reclaim Severe Bloat Online (`REPACK (CONCURRENTLY)` vs `pg_repack`)

Regular `VACUUM` makes dead space reusable *inside* the table file, but rarely shrinks the OS file size. When severe bloat occurs:

- **Index bloat (PG 12+):** `REINDEX INDEX CONCURRENTLY index_name;` (online, safe).
- **Table + index bloat (PG 19+):** Native **`REPACK (CONCURRENTLY)`** replaces `VACUUM FULL` and `CLUSTER` online:

```sql
-- PostgreSQL 19+ (run outside a transaction block; monitor via pg_stat_progress_repack)
REPACK (CONCURRENTLY, ANALYZE) orders;
-- Optional clustering by index:
-- REPACK (CONCURRENTLY) orders USING INDEX orders_created_at_idx;
```

**`REPACK (CONCURRENTLY)` prerequisites & warnings (PG 19):**
- Requires a **PRIMARY KEY** or index-based replica identity, **no `INVALID` indexes**, `MAINTAIN` privilege, and `max_repack_replication_slots` headroom.
- **Not supported on partitioned parents** (repack individual leaf partitions), `UNLOGGED` tables, or materialized views.
- **Not MVCC-safe** for transactions holding a snapshot opened before repacking started.
- **Never use `REPACK` to prevent XID wraparound** — use `VACUUM` (which skips index cleanup under `vacuum_failsafe_age`).
- **PG 15–18:** Use the `pg_repack` extension; reserve `VACUUM FULL` strictly for offline maintenance windows (takes `ACCESS EXCLUSIVE` for the entire rewrite).

Reference: [Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html), [REPACK (PG 19)](https://www.postgresql.org/docs/current/sql-repack.html), [pgstattuple](https://www.postgresql.org/docs/current/pgstattuple.html), [pg_stat_autovacuum_scores (PG 19)](https://www.postgresql.org/docs/current/monitoring-stats.html), [vacuumdb](https://www.postgresql.org/docs/current/app-vacuumdb.html)
