---
title: Inspect Connection, Memory, and I/O Metrics Before Tuning
impact: MEDIUM
impactDescription: Prevents counter-productive config guesswork and aligns memory knobs to OLTP vs OLAP
tags: monitoring, memory, work-mem, shared-buffers, effective-cache-size, pg-stat-io
---

## Inspect Connection, Memory, and I/O Metrics Before Tuning

Raising `shared_buffers` or `work_mem` blindly often degrades performance by starving OS page cache or causing OOM kills. Always inspect active concurrency, buffer/IO stats, and `EXPLAIN (ANALYZE, BUFFERS)` before changing a single GUC.

```sql
-- 1. Current connection load and wait events
SELECT state, wait_event_type, wait_event, count(*)
FROM pg_stat_activity
GROUP BY state, wait_event_type, wait_event
ORDER BY count DESC;

-- 2. Inspect key memory & planner knobs
SELECT name, setting, unit, source
FROM pg_settings
WHERE name IN (
  'max_connections', 'shared_buffers', 'effective_cache_size',
  'work_mem', 'hash_mem_multiplier', 'maintenance_work_mem',
  'random_page_cost', 'effective_io_concurrency'
);

-- 3. Inspect I/O patterns by backend type & context (PostgreSQL 16+)
SELECT backend_type, object, context, reads, hits, evictions, extends
FROM pg_stat_io
WHERE reads > 0 OR evictions > 0
ORDER BY reads DESC
LIMIT 15;
-- PG 18+: read_bytes / write_bytes / extend_bytes replace op_bytes, and WAL I/O rows
-- (object = 'wal') appear here; track_wal_io_timing now feeds pg_stat_io timings.

-- 4. Table & index buffer cache hit rates (target > 99% for OLTP working sets)
SELECT 'table' AS kind,
       sum(heap_blks_hit) AS hits, sum(heap_blks_read) AS reads,
       round(100.0 * sum(heap_blks_hit) / NULLIF(sum(heap_blks_hit + heap_blks_read), 0), 2) AS hit_pct
FROM pg_statio_user_tables
UNION ALL
SELECT 'index' AS kind,
       sum(idx_blks_hit), sum(idx_blks_read),
       round(100.0 * sum(idx_blks_hit) / NULLIF(sum(idx_blks_hit + idx_blks_read), 0), 2)
FROM pg_statio_user_indexes;

-- Compare total user data footprint against configured shared_buffers
SELECT pg_size_pretty(sum(pg_total_relation_size(relid))) AS total_data_size,
       pg_size_pretty(pg_size_bytes(current_setting('shared_buffers'))) AS shared_buffers
FROM pg_stat_user_tables;
```

### Buffer, WAL, and AIO Telemetry

```sql
-- Shared buffer usage at a glance (pg_buffercache extension; PG 16+ summary functions)
CREATE EXTENSION IF NOT EXISTS pg_buffercache;
SELECT * FROM pg_buffercache_summary();       -- buffers_used, buffers_unused, buffers_dirty, buffers_pinned, usagecount_avg
SELECT * FROM pg_buffercache_usage_counts();  -- distribution of clock-sweep usage counts

-- Which relations occupy shared_buffers (scans every buffer: run off-peak, not in a tight loop)
SELECT c.relname, count(*) AS buffers, pg_size_pretty(count(*) * 8192) AS size
FROM pg_buffercache b
JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
 AND b.reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
GROUP BY c.relname ORDER BY buffers DESC LIMIT 20;

-- WAL generation (PG 18 removed wal_write/wal_sync/*_time here -> see pg_stat_io;
-- PG 19 adds wal_fpi_bytes)
SELECT wal_records, wal_fpi, pg_size_pretty(wal_bytes) AS wal_bytes,
       wal_buffers_full, stats_reset
       -- , pg_size_pretty(wal_fpi_bytes) AS fpi_bytes   -- PG 19+
FROM pg_stat_wal;

-- Current WAL directory footprint on disk (watch for runaway growth from stuck slots/archiving)
SELECT count(*) AS wal_files, pg_size_pretty(sum(size)) AS wal_dir_size
FROM pg_ls_waldir();

-- In-flight asynchronous I/O handles (PG 18+; superuser or pg_read_all_stats; mostly for deep debugging)
SELECT pid, state, operation, length, target_desc, result FROM pg_aios;
```

- **`pg_buffercache` versions:** `pg_buffercache_evict()` is PG 17. `pg_buffercache_evict_relation()`/`_evict_all()` are PG 18. `pg_buffercache_os_pages()` (NUMA) and `pg_buffercache_mark_dirty*()` are PG 19. Eviction and mark-dirty are test tools, never production tuning.
- **High `wal_fpi` share of records** right after checkpoints means full-page images dominate WAL. Lengthen `checkpoint_timeout`/`max_wal_size` or enable `wal_compression` (`monitor-modern-postgres-tuning.md`).
- **`wal_buffers_full` climbing** means backends are writing WAL themselves. Raise `wal_buffers` (default `-1` auto-sizes to 1/32 of `shared_buffers`, capped at one WAL segment, typically 16MB; a manual setting can go higher).

### Huge Pages for Large `shared_buffers`

With `shared_buffers` of 8 GB or more on Linux, page-table overhead and TLB misses become measurable. `huge_pages = try` (the default) silently falls back to 4 kB pages when none are reserved. Set **`huge_pages = on`** so a misconfiguration fails loudly at startup instead:

```sql
-- Ask the stopped/offline server how many huge pages it needs (PG 15+):
--   postgres -D "$PGDATA" -C shared_memory_size_in_huge_pages
SHOW shared_memory_size_in_huge_pages;  -- also readable on a running server
SHOW huge_pages_status;                 -- PG 17+: on / off / unknown
-- Then reserve vm.nr_hugepages >= that value (sysctl), set huge_pages = on, restart.
```

Disable Transparent Huge Pages (THP) for PostgreSQL hosts. THP is a different mechanism and causes latency stalls.

### Ground Rules for Memory & Cost Knobs

- **`shared_buffers`:** Start at **~25% of total RAM** (leave the rest for OS page cache, backend memory, and `work_mem`). Going above ~40% frequently hurts via double-buffering and checkpoint write spikes unless proven by benchmarks. Requires a **server restart** (`effective_cache_size` should be updated alongside it to ~75% of RAM).
  - **When to raise:** OLTP table/index cache hit rate consistently <99%, hot queries show heavy `shared read` in `EXPLAIN (ANALYZE, BUFFERS)`, and the host has free RAM without swapping.
  - **When NOT to raise:** low hit rate caused by missing indexes / full table scans (fix the query/index first), host is already RAM-constrained, or hit rate is already ≥99%.
- **`effective_cache_size`:** **Allocates zero RAM** — it is purely a planner hint telling Postgres how much total cache (`shared_buffers` + OS page cache, typically 50–75% of RAM) is likely available so it favors index scans appropriately.
- **`work_mem`:** Per sort/hash operator, per parallel worker, per connection (`hash_mem_multiplier` defaults to `2.0`). Keep global `work_mem` conservative for OLTP and raise per-role or `SET LOCAL` for OLAP queries (`conn-limits.md`).
- **`maintenance_work_mem` vs `autovacuum_work_mem`:** `maintenance_work_mem` can safely be higher (e.g. `512MB`–`2GB`) for infrequent manual `CREATE INDEX`/`VACUUM`, but cap background workers with `autovacuum_work_mem` so `autovacuum_max_workers × maintenance_work_mem` cannot trigger an OOM spike.
- **`random_page_cost`:** Default `4.0` assumes spinning HDDs! On SSD/NVMe/cloud volumes, lowering to **`1.1`–`1.5`** prevents the planner from unfairly rejecting valid index scans in favor of `Seq Scan`.
- **Fix the query first:** Inspect access paths and row estimates before attributing a slowdown to memory. Change one knob at a time and verify via `EXPLAIN (ANALYZE, BUFFERS)`.

### Host-Level OS Signals, Logging Baseline & Stats Safety

PostgreSQL views cannot report OS saturation — monitor host metrics alongside DB views (or use `pg_activity` for interactive top-like inspection):

- **Memory / OOM:** Any sustained swap degrades latency sharply; check kernel OOM kills via `dmesg -T | grep -i "killed process"`.
- **CPU & Storage:** VM CPU steal >10%, `iostat -x` showing `%util = 100%` or `await > 10ms`, disk >80% (warning) / >90% (critical — `VACUUM` and writes risk failure), and inode exhaustion (`df -i`).
- **Logging baseline:** Set `log_min_duration_statement` (OLTP `500ms`–`2s`, analytics `30s`–`60s`), `log_checkpoints = on` (default PG 15+), `log_lock_waits = on` (default PG 19+), and `log_temp_files = 0` (or a small MB threshold) to catch spills early.
- **Stats resets:** Cumulative stats survive clean restarts (PG 15+); check `stats_reset` before trusting zero-scan verdicts, prefer external metric snapshots over resetting, and **verify authorization covers the scope before calling `pg_stat_reset()` or `pg_stat_statements_reset()`**.

Reference: [Resource Consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html), [pg_stat_io](https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-IO-VIEW), [pg_buffercache](https://www.postgresql.org/docs/current/pgbuffercache.html), [pg_aios (PG 18)](https://www.postgresql.org/docs/current/view-pg-aios.html), [Huge Pages](https://www.postgresql.org/docs/current/kernel-resources.html#LINUX-HUGE-PAGES)
