---
title: Use Partial Indexes for Hot Subsets and Conditional Uniqueness
impact: HIGH
impactDescription: 5-20x smaller indexes, faster writes/reads, and conditional uniqueness enforcement
tags: indexes, partial-index, unique-partial, query-optimization, storage
---

## Use Partial Indexes for Hot Subsets and Conditional Uniqueness

A partial index includes only rows satisfying a `WHERE` predicate. When queries repeatedly target a small, stable subset (unprocessed jobs, active rows, non-null keys), a partial index shrinks storage, speeds scans, and eliminates index write overhead for all excluded rows.

**Incorrect (indexes millions of archived/deleted rows queries ignore):**

```sql
CREATE INDEX orders_created_idx ON orders (created_at);

SELECT id, total_cents FROM orders
WHERE status = 'pending'
ORDER BY created_at
LIMIT 50;
```

**Correct (indexes only the hot `pending` slice):**

```sql
CREATE INDEX CONCURRENTLY orders_pending_created_idx
  ON orders (created_at)
  WHERE status = 'pending';

-- Query MUST include the matching predicate so the planner can prove implication
SELECT id, total_cents FROM orders
WHERE status = 'pending'
ORDER BY created_at
LIMIT 50;
```

### High-Value Uses

```sql
-- 1. Soft-delete uniqueness (only one active row per email)
CREATE UNIQUE INDEX CONCURRENTLY users_active_email_uidx
  ON users (lower(email))
  WHERE deleted_at IS NULL;

-- 2. Sparse non-null external IDs (skip indexing millions of NULLs)
CREATE UNIQUE INDEX CONCURRENTLY invoices_stripe_id_uidx
  ON invoices (stripe_invoice_id)
  WHERE stripe_invoice_id IS NOT NULL;

-- 3. At-most-one default address per user (database-enforced invariant!)
CREATE UNIQUE INDEX CONCURRENTLY addresses_one_default_per_user_uidx
  ON addresses (user_id)
  WHERE is_default = true;
```

### Pitfalls to Avoid

- **Bound parameters cannot match constant partial predicates:** A query `WHERE status = $1` (even when `$1 = 'pending'`) **cannot** use `WHERE status = 'pending'` unless the planner builds a custom plan with that literal! Keep constant status predicates literal in SQL (e.g., `WHERE status = 'pending'` or `WHERE deleted_at IS NULL`).
- **Don't repeat the constant partial column in the index key:** For `WHERE status = 'pending'`, index `(created_at)` — not `(status, created_at)`.
- **HOT update note:** Columns referenced in a partial index's `WHERE` clause still prevent HOT updates when mutated.
- **Foreign keys and partial indexes:** A partial index with an arbitrary predicate (`WHERE status = 'active'`) **cannot** cover a foreign key, because the RI check `fk_col = $1` against the child doesn't imply that predicate. A `WHERE fk_col IS NOT NULL` partial index **can**: the strict `=` comparison implies `IS NOT NULL`, and it skips indexing NULL FKs. To confirm, check the plan of the RI check's shape: `EXPLAIN (GENERIC_PLAN) SELECT 1 FROM ONLY child WHERE fk_col = $1;` (PG 16+). Verified on PG 19: the parent-`DELETE` RI query `… WHERE $1 = fk_col FOR KEY SHARE` uses the `IS NOT NULL` partial index. See `schema-foreign-key-indexes.md`.

Reference: [Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
