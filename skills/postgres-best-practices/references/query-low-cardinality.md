---
title: Avoid Standalone Indexes on Low-Cardinality Columns
impact: MEDIUM
impactDescription: Eliminates ignored indexes, unnecessary write amplification, and HOT-update breakage
tags: indexes, cardinality, selectivity, boolean, partial-index, skip-scan, planner
---

## Avoid Standalone Indexes on Low-Cardinality Columns

A standalone B-tree index on a boolean or 3-value status column is rarely selective enough for the planner to choose — fetching 40–95% of rows via an index costs *more* random I/O than a `Seq Scan`. The index sits unused while slowing down every write and blocking HOT updates on that column.

**Incorrect (standalone boolean index ignored for majority value):**

```sql
CREATE INDEX users_active_idx ON users (active);
-- 95% of rows have active = true; planner picks Seq Scan for active = true,
-- while every UPDATE to `active` pays index write + bloat cost.
```

**Correct — pick the right replacement for the actual query:**

```sql
-- 1. Querying the RARE minority slice (e.g., 2% of rows are pending/inactive):
--    Use a partial index!
CREATE INDEX CONCURRENTLY orders_pending_created_idx
  ON orders (created_at)
  WHERE status = 'pending';

-- 2. Querying the majority slice PLUS a selective column:
--    Fold the filter into a partial index on the selective column:
CREATE INDEX CONCURRENTLY users_active_email_idx
  ON users (email)
  WHERE active = true;

-- 3. Queries filter (status, created_at) AND sometimes created_at alone (PG 18+):
--    A composite index with low-cardinality leading column works well with PG 18+ Skip Scan!
CREATE INDEX CONCURRENTLY orders_status_created_idx
  ON orders (status, created_at DESC);
```

### Decision Checklist Before Indexing Any Column

- **Skew check:** Inspect `pg_stats.most_common_vals` and `most_common_freqs` (`query-plan-nodes-joins.md`) — a column with 5 values where one value is 0.5% of rows *is* highly selective for that rare value (great candidate for a partial index!).
- **Deduplication note:** B-tree deduplication (PG 13+) keeps duplicate-heavy indexes smaller on disk, but it does **not** make a 50%-selectivity index scan faster than a sequential scan.
- **Never index every column speculatively:** Every extra index increases `INSERT`/`UPDATE`/`DELETE` WAL, blocks HOT updates when mutated, slows `VACUUM`, and multiplies across every partition of a partitioned table.

Reference: [Planner Statistics](https://www.postgresql.org/docs/current/planner-stats.html), [Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
