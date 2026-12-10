---
title: Size max_connections and work_mem from Real RAM and Concurrency
impact: CRITICAL
impactDescription: Prevents OOM kills, swap storms, and connection-exhaustion outages
tags: connections, max-connections, limits, stability, work-mem, hash-mem-multiplier
---

## Size `max_connections` and `work_mem` from Real RAM and Concurrency

Raising `max_connections` blindly to silence `"too many clients already"` trades a connection error for OOM kills and severe throughput collapse. Memory consumption multiplies across **active connections × concurrent sort/hash nodes × parallel workers**.

**Incorrect (blindly high `max_connections` + wrong worst-case `work_mem` math):**

```sql
-- 4 GB RAM instance with max_connections = 500 and work_mem = '16MB':
-- A single query with 4 hash/sort nodes + 2 parallel workers can allocate >128 MB!
-- Just 20 concurrent such queries OOM-kill Postgres.
```

**Correct (modest backend cap behind a pooler + realistic memory math):**

```sql
-- Keep max_connections bounded; let PgBouncer/pooler absorb client fan-out
ALTER SYSTEM SET max_connections = 100;
ALTER SYSTEM SET reserved_connections = 5;  -- PG 16+: reserves slots for pg_use_reserved_connections

-- Estimate peak work memory using:
--   active_connections * avg_sort_hash_nodes * (1 + max_parallel_workers_per_gather) * work_mem * hash_mem_multiplier
-- Note: hash_mem_multiplier defaults to 2.0, so Hash Join / HashAggregate may use 2x work_mem!
ALTER SYSTEM SET work_mem = '8MB';
-- For occasional large reporting queries, raise work_mem per-session/role — NOT globally:
-- SET LOCAL work_mem = '128MB';
```

### Check Live Connection & Spill Evidence Before Changing Settings

```sql
-- 1. Current connections vs configured ceiling and reserved slots
SELECT count(*) AS current_connections,
       current_setting('max_connections')::int AS max_connections,
       current_setting('superuser_reserved_connections')::int AS superuser_reserved,
       current_setting('reserved_connections')::int AS reserved_connections   -- PG 16+
FROM pg_stat_activity;

-- 2. Live connection states
SELECT state, wait_event_type, count(*)
FROM pg_stat_activity
GROUP BY state, wait_event_type
ORDER BY count DESC;

-- 3. Temp file spills indicating work_mem pressure
SELECT datname, temp_files, pg_size_pretty(temp_bytes) AS temp_size
FROM pg_stat_database
WHERE datname = current_database();
```

Note that `work_mem` and `temp_buffers` are **not** fixed per-backend baseline allocations: `work_mem` can be claimed multiple times per query (one per sort/hash node × parallel workers × `hash_mem_multiplier`), whereas `temp_buffers` is allocated lazily only when a session creates temporary tables. Raise global `work_mem` only after fixing missing indexes and unnecessary sorts, and prefer per-role (`ALTER ROLE analytics_login IN DATABASE mydb SET work_mem = '64MB';`) or per-transaction `SET LOCAL work_mem` overrides for OLAP queries.

Reference: [Connections and Authentication](https://www.postgresql.org/docs/current/runtime-config-connection.html), [Resource Consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html)
