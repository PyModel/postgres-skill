---
title: Use Covering Indexes (INCLUDE) Selectively Without Breaking HOT Updates
impact: MEDIUM-HIGH
impactDescription: 2-5x faster hot read paths via Index-Only Scans when heap fetches stay near zero
tags: indexes, covering-index, include, index-only-scan, hot-updates, visibility-map
---

## Use Covering Indexes (`INCLUDE`) Selectively Without Breaking HOT Updates

`INCLUDE` stores extra payload columns in B-tree leaf pages without adding them to the search key (they aren't stored in upper B-tree branch pages and don't affect uniqueness). When every column a query reads exists in the key or `INCLUDE` list, Postgres can run an **Index-Only Scan** and skip reading table heap pages.

**Incorrect (index scan still requires random heap fetches for every row):**

```sql
CREATE INDEX users_email_idx ON users (email);

SELECT email, name, created_at FROM users WHERE email = $1;
```

**Correct (covering index enables Index-Only Scan):**

```sql
CREATE INDEX CONCURRENTLY users_email_covering_idx
  ON users (email) INCLUDE (name, created_at);

SELECT email, name, created_at FROM users WHERE email = $1;
```

You can also attach `INCLUDE` to a `UNIQUE` index so uniqueness applies only to the key columns while reads avoid the heap:

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_email_uidx
  ON users (email) INCLUDE (id, role);
```

### Critical Tradeoffs & Pitfalls

1. **`INCLUDE` columns STILL block HOT updates!** PostgreSQL cannot perform a Heap-Only Tuple (HOT) update whenever *any* column referenced by *any* index — including `INCLUDE` payload columns — changes (`query-index-maintenance-hot.md`). **Never put frequently updated columns** (like `last_seen_at`, `login_count`, `updated_at`) into `INCLUDE`.
2. **Index bloat & wider leaf pages:** Never copy wide `text` or `jsonb` columns into `INCLUDE`; bigger leaf entries shrink B-tree fan-out and increase buffer cache pressure.
3. **Visibility map requirement (`Heap Fetches`):** Postgres indexes do not store MVCC visibility. An Index-Only Scan skips the heap *only* for heap pages marked all-visible in the table's **visibility map** (`internals-storage-mvcc.md`, maintained by `VACUUM`). On write-heavy tables without aggressive autovacuum, `Index Only Scan` silently degrades into heap lookups (`query-plan-nodes-joins.md`).

### Verification

Confirm both `Index Only Scan` AND **`Heap Fetches: 0`** (or very low relative to `rows`) in `EXPLAIN (ANALYZE, BUFFERS)`:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT email, name, created_at FROM users WHERE email = $1;
-- Target: Index Only Scan using users_email_covering_idx ...
--         Heap Fetches: 0
```

If `Heap Fetches` is high, tune per-table autovacuum (`monitor-vacuum-analyze.md`) or re-evaluate whether the table changes too rapidly for a covering index to pay off.

Reference: [Index-Only Scans](https://www.postgresql.org/docs/current/indexes-index-only-scans.html), [Heap-Only Tuples](https://www.postgresql.org/docs/current/storage-hot.html)
