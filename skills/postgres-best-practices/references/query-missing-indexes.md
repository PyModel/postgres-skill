---
title: Add Targeted Indexes on Selective WHERE and JOIN Columns
impact: CRITICAL
tags: indexes, sequential-scan, query-optimization, joins, selectivity
---

## Add Targeted Indexes on Selective `WHERE` and `JOIN` Columns

Plan excerpts and timings below are illustrative. Capture the actual plan and parameters on the target workload.

Filtering or joining on an unindexed selective column forces a `Seq Scan`, whose I/O grows linearly with table size. Adding the right targeted index is the highest-leverage fix for slow OLTP lookups — provided you verify selectivity and avoid redundancy first.

**Incorrect (unindexed selective filter forces full scan):**

```sql
SELECT id, status, total_cents FROM orders WHERE customer_id = $1;
-- Seq Scan on orders (cost=0.00..25000.00 rows=42 width=32)
--   Filter: (customer_id = 123)
--   Rows Removed by Filter: 999958
```

**Correct (online index build serving exact predicate):**

```sql
CREATE INDEX CONCURRENTLY orders_customer_id_idx ON orders (customer_id);
-- Verify with EXPLAIN (ANALYZE, BUFFERS):
-- Index Scan using orders_customer_id_idx on orders ...
```

### Spot Missing Index Candidates From Live Stats

High `seq_tup_read` with low `idx_scan_pct` on non-trivial tables points directly at missing indexes (verify with `EXPLAIN (ANALYZE, BUFFERS)` before creating any index):

```sql
SELECT schemaname,
       relname AS table_name,
       seq_scan,
       seq_tup_read,
       idx_scan,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       round(100.0 * idx_scan / NULLIF(seq_scan + idx_scan, 0), 1) AS idx_scan_pct
FROM pg_stat_user_tables
WHERE seq_scan > 0
ORDER BY seq_tup_read DESC
LIMIT 20;
```

### Pre-Index Checklist (Run Before Every `CREATE INDEX`)

1. **Inspect existing indexes (`\d+ table_name`):** Can an existing composite index with the same leading column already serve this query, or be extended instead of adding a duplicate?
2. **Check selectivity:** If the predicate returns >5–15% of rows (exact cutoff depends on clustering/correlation and `random_page_cost`; see `query-plan-nodes-joins.md`), Postgres may rightly prefer a `Seq Scan` or `Bitmap Heap Scan`. See `query-low-cardinality.md` and `query-partial-indexes.md`.
3. **Check query shape for composite opportunity:** If the query filters by `customer_id = $1` AND sorts by `created_at DESC`, create `(customer_id, created_at DESC)` once rather than `(customer_id)` now and a second index later (`query-composite-indexes.md`).
4. **Check HOT & write cost:** Confirm how often the indexed column(s) are updated (`query-index-maintenance-hot.md`).
5. **Check partitioned status:** Never run `CREATE INDEX CONCURRENTLY` directly on a partitioned parent (`schema-partitioning.md`).
6. **Test without building (optional):** On large production replicas/staging, `hypopg` lets you verify planner adoption via `EXPLAIN` before spending I/O building the index.

Reference: [Indexes](https://www.postgresql.org/docs/current/indexes.html)
