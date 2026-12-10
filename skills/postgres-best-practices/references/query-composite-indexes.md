---
title: Order Composite Index Columns Using Equality-Range-Sort and PG 18+ Skip Scan
impact: HIGH
impactDescription: 5-10x faster multi-column queries and fewer redundant indexes
tags: indexes, composite-index, multi-column, skip-scan, sort-order, query-optimization
---

## Order Composite Index Columns Using Equality-Range-Sort and PG 18+ Skip Scan

When queries filter and sort on multiple columns together, a single well-ordered composite B-tree index beats separate single-column indexes (eliminating expensive `BitmapAnd` merges and explicit `Sort` nodes).

**Incorrect (separate indexes force bitmap merge + extra sort):**

```sql
CREATE INDEX orders_tenant_idx ON orders (tenant_id);
CREATE INDEX orders_status_idx ON orders (status);
CREATE INDEX orders_created_idx ON orders (created_at);

SELECT id, total_cents
FROM orders
WHERE tenant_id = $1 AND status = 'pending' AND created_at > $2
ORDER BY created_at DESC
LIMIT 20;
```

**Correct (single composite index ordered Equality → Range / Sort):**

```sql
CREATE INDEX CONCURRENTLY orders_tenant_status_created_idx
  ON orders (tenant_id, status, created_at DESC);
```

### Column Ordering Rules (ESR: Equality → Sort / Range)

1. **Equality predicates (`=`) first:** Put `tenant_id`, `customer_id`, `status` ahead of range columns. Among multiple equality columns, put the column queried standalone (or most commonly shared across queries) first so one index serves multiple query shapes.
2. **Sort or range column last:** Once a column uses a range predicate (`>`, `<`, `BETWEEN`), columns to its right cannot narrow the B-tree search range (they are only checked as index filters).
3. **Match `ORDER BY` direction & `NULLS` position:** For multi-column `ORDER BY a ASC, b DESC NULLS LAST`, match the exact direction and `NULLS FIRST/LAST` so Postgres can walk the index without a `Sort` node (Postgres can walk a single-column index backwards automatically, so `(created_at DESC)` serves both `ASC` and `DESC`, but **mixed multi-column directions** must match exact or exact-inverse!).
4. **`IN (...)` / `= ANY(...)`:** Starting in **PG 17**, B-tree multi-value `ScalarArrayOpExpr` scans are significantly faster and avoid repeated tree descents when keys sit on adjacent leaf pages — still, placing `=` columns before large `IN (...)` lists keeps scans tighter.

### PG 18+ B-Tree Skip Scan Nuance

Historically, omitting the leading column of `(status, created_at DESC)` made the index unusable. **PostgreSQL 18+** introduced **B-tree Skip Scan**, which dynamically steps through distinct values of omitted leading column(s):

- **Works well when:** The omitted leading column has **very low cardinality** (e.g., `status` with 4 values, or `is_archived` boolean) — one composite index `(status, created_at DESC)` can serve both `WHERE status = 'open' AND created_at > $1` and `WHERE created_at > $1` alone! Check `Index Searches` in `EXPLAIN (ANALYZE, BUFFERS)` (PG 18+) to confirm few distinct jumps.
- **Still fails when:** The omitted leading column has **high cardinality** (e.g., millions of `customer_id` values) — skipping millions of prefixes costs more than a `Seq Scan`, so you still need a dedicated index leading with the queried column.

### Watch for Correlated Column Misestimates & Partial Ordering

A composite index does **not** automatically teach the planner that two columns are correlated (e.g., `status = 'cancelled'` + `refund_id IS NOT NULL`). If `EXPLAIN (ANALYZE, BUFFERS)` shows estimated rows far off from actual rows, add `CREATE STATISTICS` (`query-pitfalls-and-stats.md`). When a query sorts on extra trailing columns beyond the index prefix, verify whether the planner uses `Incremental Sort` instead of a full sort (`query-plan-nodes-joins.md`).

Reference: [Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)
