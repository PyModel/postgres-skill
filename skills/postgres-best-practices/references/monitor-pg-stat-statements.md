---
title: Enable and Query pg_stat_statements for Workload Visibility
impact: MEDIUM-HIGH
impactDescription: Surfaces the real top CPU, latency, I/O, and temp-spill queries across production
tags: pg-stat-statements, monitoring, statistics, track-io-timing, performance
---

## Enable and Query `pg_stat_statements` for Workload Visibility

Without `pg_stat_statements`, optimization relies on guesswork. It aggregates normalized execution stats across every query shape, exposing both slow individual queries and high-frequency "death by a thousand cuts" queries.

### 1. Setup (Requires `shared_preload_libraries`)

`CREATE EXTENSION` alone fails if the library isn't preloaded in `postgresql.conf`:

```ini
# postgresql.conf (requires server restart once)
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.max = 10000
pg_stat_statements.track = 'top'
track_io_timing = on   # low overhead on modern Linux/cloud; exposes I/O wait time!
```

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
```

### 2. High-Signal Diagnostic Queries (PG 13+)

```sql
-- 1. Top total execution time in current database (biggest overall load)
SELECT queryid,
       calls,
       round(total_exec_time::numeric, 1) AS total_ms,
       round(mean_exec_time::numeric, 2)  AS mean_ms,
       round(stddev_exec_time::numeric, 2) AS stddev_ms,
       round((100.0 * total_exec_time / NULLIF(sum(total_exec_time) OVER (), 0))::numeric, 1) AS pct_total,
       rows,
       round(100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0), 1) AS hit_pct,
       left(query, 120) AS query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT 15;

-- 2. Slowest individual query shapes (mean latency, excluding one-off calls)
SELECT queryid, calls,
       round(mean_exec_time::numeric, 2)   AS mean_ms,
       round(min_exec_time::numeric, 2)    AS min_ms,
       round(max_exec_time::numeric, 2)    AS max_ms,
       round(stddev_exec_time::numeric, 2) AS stddev_ms,
       left(query, 120) AS query
FROM pg_stat_statements
WHERE calls >= 10
  AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY mean_exec_time DESC
LIMIT 15;

-- 3. Queries spilling sorts/hashes to temp disk (work_mem or missing sort index)
SELECT queryid, calls, temp_blks_written,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       left(query, 120) AS query
FROM pg_stat_statements
WHERE temp_blks_written > 0
  AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY temp_blks_written DESC
LIMIT 10;

-- 4. Worst I/O readers (requires track_io_timing = on; PG 17+ splits shared_blk_read_time)
SELECT queryid, calls, shared_blks_read,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       left(query, 120) AS query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY shared_blks_read DESC
LIMIT 10;

-- 5. Parallel worker starvation (PG 18+): launched < to_launch means max_parallel_workers is saturated
SELECT queryid, calls,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       parallel_workers_to_launch,
       parallel_workers_launched,
       left(query, 100) AS query
FROM pg_stat_statements
WHERE parallel_workers_to_launch > parallel_workers_launched
  AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY parallel_workers_to_launch - parallel_workers_launched DESC
LIMIT 10;
```

### Operational Hygiene

- **Avoid wiping global history unnecessarily:** Instead of `SELECT pg_stat_statements_reset();` (which erases every team's baselines and obscures `pg_stat_statements_info`), snapshot metrics on an interval or reset a single query after deploying a fix: `SELECT pg_stat_statements_reset(0, 0, <queryid>);`.
- **High `stddev_exec_time` relative to `mean_exec_time`:** Signals parameter-skewed plans (generic-plan cliff!), lock contention, or periodic GIN `fastupdate` flushes.
- **PG 17–18 additions:** `pg_stat_statements` splits `shared_blk_read_time` / `local_blk_read_time` (PG 17+) and adds `wal_buffers_full` plus **`parallel_workers_to_launch` / `parallel_workers_launched`** (PG 18+) — compare launched vs requested to spot `max_parallel_workers` starvation (`query-plan-nodes-joins.md`).

Reference: [pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html)
