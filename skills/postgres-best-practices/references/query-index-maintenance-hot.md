---
title: Index Maintenance, HOT Updates, and Bloat Control
impact: HIGH
tags: indexes, hot-updates, fillfactor, bloat, invalid-indexes, fastupdate, reindex, repack
---

## Index Maintenance, HOT Updates, and Bloat Control

Every index is a tax paid on every `INSERT`, `DELETE`, and non-HOT `UPDATE`. Managing index health is as important as creating indexes.

### 1. Protect Heap-Only Tuple (HOT) Updates

Normally, every `UPDATE` writes a new row version *and* inserts a new entry into **every** index on the table — even indexes on columns you didn't touch. PostgreSQL skips all index writes via a **HOT update** when both conditions hold:

1. **No indexed column changes** — including key columns, **`INCLUDE` columns**, expression-index inputs, and partial-index predicates (on **PG 16+** only summarizing indexes like `BRIN` are exempt; on PG 15 a BRIN-indexed column change also blocks HOT).
2. **Enough free space exists on the same 8 KB heap page** for the new tuple version.

**Practical impact:**
- Adding a frequently updated column (like `updated_at`, `login_count`, or `status`) to an `INCLUDE (...)` clause or an extra index **destroys HOT updates** across the entire table.
- On update-heavy tables, lower `fillfactor` (default 100%) to reserve intra-page free space for HOT updates:

```sql
ALTER TABLE accounts SET (fillfactor = 80);
-- Applies immediately to new pages; existing pages migrate over time
-- or immediately via REPACK (CONCURRENTLY) on PG 19+ / pg_repack.

-- Monitor HOT update ratio (aim high on update-heavy tables where key columns stay static)
-- n_tup_newpage_upd (PG 16+): non-HOT because the page was full -> lower fillfactor
SELECT relname,
       n_tup_upd,
       n_tup_hot_upd,
       n_tup_newpage_upd,
       round(100.0 * n_tup_hot_upd / NULLIF(n_tup_upd, 0), 1) AS hot_pct
FROM pg_stat_user_tables
WHERE n_tup_upd > 1000
ORDER BY n_tup_upd DESC;
```

### 2. Clean Up `INVALID` Indexes After Failed Concurrent Builds

If `CREATE INDEX CONCURRENTLY` fails (deadlock, unique violation, cancel), Postgres leaves an `INVALID` index in the catalogs. The planner **ignores** it, yet every write still pays to maintain it (and an invalid unique index may still enforce uniqueness!). **Trap:** re-running `CREATE INDEX CONCURRENTLY IF NOT EXISTS` silently succeeds as a no-op if an `INVALID` index with that name already exists — always check `NOT i.indisvalid` and drop the invalid index before recreating.

```sql
-- Find invalid indexes immediately after deployments/migrations
SELECT n.nspname AS schema_name,
       c.relname AS index_name,
       t.relname AS table_name
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE NOT i.indisvalid;

-- Recover by dropping and recreating, or reindexing concurrently
DROP INDEX CONCURRENTLY IF EXISTS schema_name.bad_index_name;
```

### 3. Audit Unused and Redundant Indexes Safely

Never blindly drop an index with `idx_scan = 0`. First:

- Exclude constraint-backed indexes (`PRIMARY KEY`, `UNIQUE`, `EXCLUDE`).
- Exclude **replica-identity** indexes (`indisreplident`), which logical replication needs.
- Check how long the counters have been accumulating: the database-level `stats_reset`, or the **per-index `stats_reset` (PG 19+)**.
- Check `last_idx_scan` (**PG 16+**) for the last time the index was actually used.
- Check read replicas. Usage stats are per-node, so an index unused on the primary may be critical on a reporting replica.

```sql
-- Unused non-constraint indexes (PG 16+ for last_idx_scan)
SELECT d.stats_reset AS db_stats_reset,
       -- s.stats_reset AS idx_stats_reset,   -- PG 19+: per-index reset time
       s.schemaname,
       s.relname AS table_name,
       s.indexrelname AS index_name,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS index_size,
       s.idx_scan,
       s.last_idx_scan
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
CROSS JOIN (SELECT stats_reset FROM pg_stat_database WHERE datname = current_database()) d
WHERE (s.idx_scan = 0 OR s.last_idx_scan < now() - interval '90 days')
  AND NOT i.indisprimary
  AND NOT i.indisunique
  AND NOT i.indisexclusion
  AND NOT i.indisreplident
  AND i.indisvalid
ORDER BY pg_relation_size(s.indexrelid) DESC;

-- Drop online, outside any transaction; rollback = CREATE INDEX CONCURRENTLY with the saved pg_get_indexdef()
-- SELECT pg_get_indexdef('schema_name.idx_name'::regclass);
-- DROP INDEX CONCURRENTLY schema_name.idx_name;

```

<!-- recipe: duplicate-index -->
```sql
-- Similar definitions to review, including constraint ownership and replica identity.
SELECT indrelid::regclass AS table_name,
       array_agg(format('%s (constraint=%s, replica_identity=%s)', indexrelid::regclass,
                 (SELECT string_agg(conname, ',') FROM pg_constraint WHERE conindid = indexrelid),
                 indisreplident) ORDER BY indexrelid) AS candidates,
       pg_size_pretty(sum(pg_relation_size(indexrelid))) AS combined_size
FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
WHERE indisvalid
GROUP BY ic.relam, indisunique, indnullsnotdistinct, indimmediate, indisexclusion, indnkeyatts, indrelid, indkey, indclass, indcollation, indoption,
         pg_get_expr(indpred, indrelid), pg_get_expr(indexprs, indrelid)
HAVING count(*) > 1
ORDER BY sum(pg_relation_size(indexrelid)) DESC;

```

Inspect each candidate with `pg_get_indexdef`, dependencies in both directions in `pg_depend`, partition attachments in `pg_inherits`, clustering, tablespace, storage options, and workload on every reader before proposing removal.

```sql
-- Redundant leading-prefix indexes: e.g. (a) is usually redundant with (a, b),
-- EXCEPT (a, b) is NOT redundant with (a, b, c) when you need compact Index-Only Scans on (a, b).
-- Always verify exact opclasses, collation, sort direction, INCLUDE, and partial WHERE before dropping!
```

### 4. GIN `fastupdate` Latency Spikes

GIN indexes buffer new entries in an unordered **pending list** (`fastupdate = on` by default) to speed up writes. When the pending list hits `gin_pending_list_limit` (default 4 MB), whichever client query happens to cross the threshold pays a sudden multi-second pause flushing it to the main tree — and searches must scan the entire pending list.

- **Fix for latency-sensitive OLTP:** Lower `gin_pending_list_limit` per index (e.g., `64kB`–`512kB`) or disable `fastupdate` (`WITH (fastupdate = off)`) when read latency matters more than burst write speed, and keep autovacuum frequent so background workers clean the pending list.

### 5. Reclaiming Severe Index and Table Bloat Online

- **Measure index bloat first:** `SELECT avg_leaf_density, leaf_fragmentation FROM pgstatindex('idx_name');` (`pgstattuple` extension, `monitor-vacuum-analyze.md`). Healthy B-tree leaf density is typically **80–90%+**; sustained **<70%** signals material bloat worth reclaiming.
- **Index bloat:** `REINDEX INDEX CONCURRENTLY idx_name;` (PG 12+, online, does not block reads or writes; requires space for a second copy of the index). Obtain authorization unless already granted before dropping unused/duplicate/invalid indexes.
- **Table + index bloat (PG 19+):** Native `REPACK (CONCURRENTLY) table_name;` (requires a PK or index-based replica identity, no `INVALID` indexes, non-partitioned table — run per leaf partition — and is not MVCC-safe for pre-existing snapshots).
- **Table + index bloat (PG 15–18):** Use the `pg_repack` extension; reserve `VACUUM FULL` strictly for offline maintenance windows.

Reference: [Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/current/storage-hot.html), [REINDEX](https://www.postgresql.org/docs/current/sql-reindex.html), [GIN Fast Update](https://www.postgresql.org/docs/current/gin.html)
