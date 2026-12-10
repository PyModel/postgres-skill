---
title: Index Foreign Key Columns Properly
impact: HIGH
impactDescription: 10-100x faster JOINs and eliminates full child-table scans on parent DELETE/UPDATE
tags: foreign-key, indexes, joins, schema, cascade, locks
---

## Index Foreign Key Columns Properly

PostgreSQL automatically indexes the referenced **primary/unique key** on the parent table, but it does **not** automatically index the referencing **foreign key** column(s) on the child table.

Without a matching leading index on the child table:
- Every `JOIN` on the foreign key scans the child table.
- Every `DELETE` (or PK `UPDATE`) on the parent table triggers a full sequential scan of the child table — **regardless of `ON DELETE` action** (`NO ACTION`, `RESTRICT`, `SET NULL`, or `CASCADE`) — holding locks on the parent row while scanning!

**Incorrect (unindexed foreign key):**

```sql
CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  total_cents bigint NOT NULL
);

DELETE FROM customers WHERE id = 123;  -- triggers Seq Scan of ALL of orders!
```

**Correct (indexed leading FK column):**

```sql
CREATE INDEX CONCURRENTLY orders_customer_id_idx ON orders (customer_id);   -- outside a transaction
-- Or fold into a composite index where customer_id leads:
-- CREATE INDEX CONCURRENTLY orders_customer_created_idx ON orders (customer_id, created_at DESC);
```

### Accurate Diagnostic Query: Find Foreign Keys Missing a Usable Index

Do **not** check `attnum = ANY(i.indkey)` (falsely matches non-leading columns, `INCLUDE` payload columns, `INVALID` indexes, and partial indexes), and do **not** slice `i.indkey::smallint[]` with `[1:N]` (`int2vector` is **0-based**, so `[1:N]` skips the first column!). Convert via `string_to_array` and verify `indisvalid`, the partial-index predicate, `indnkeyatts`, and access method (`btree`/`hash`).

Partial indexes: an arbitrary predicate (`WHERE status = 'open'`) can't serve the RI lookup, but `WHERE fk_col IS NOT NULL` **can** — the internal check `fk_col = $1` uses a strict operator, so it implies `IS NOT NULL` and the planner proves the index usable. Confirm with `EXPLAIN` of the child lookup (`SELECT 1 FROM child WHERE fk_col = 42`).

Partitioned tables: each partition gets a cloned FK row in `pg_constraint` with `conparentid` pointing at the parent constraint; filter `c.conparentid = 0` to report each FK once (the parent's partitioned index covers its partitions).

```sql
SELECT c.conrelid::regclass AS table_name,
       c.conname            AS fk_name,
       pg_get_constraintdef(c.oid) AS fk_definition,
       pg_size_pretty(pg_total_relation_size(c.conrelid)) AS table_size
FROM pg_constraint c
WHERE c.contype = 'f'
  AND c.conparentid = 0                 -- skip per-partition clones of a partitioned FK
  AND NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_am am ON am.oid = ic.relam
    WHERE i.indrelid = c.conrelid
      AND i.indisvalid                    -- a partitioned index is valid once every partition has one
      AND (i.indpred IS NULL              -- full index, or a pure "col IS NOT NULL" partial index
           OR pg_get_expr(i.indpred, i.indrelid) ~ '^\(*\w+ IS NOT NULL\)*( AND \(*\w+ IS NOT NULL\)*)*$')
      AND am.amname IN ('btree', 'hash')
      AND i.indnkeyatts >= cardinality(c.conkey)
      -- Leading key columns (1-based via string_to_array) cover all FK columns
      AND (string_to_array(i.indkey::text, ' ')::smallint[])[1:cardinality(c.conkey)] @> c.conkey
      AND c.conkey @> (string_to_array(i.indkey::text, ' ')::smallint[])[1:cardinality(c.conkey)]
  )
ORDER BY pg_total_relation_size(c.conrelid) DESC;
```

*The regex accepts predicates that only test `IS NOT NULL` on columns; it does not check that those columns are the FK columns, so eyeball any partial index it accepts.*

### When You May Skip an FK Index

Skip only when **all** of these hold: the child table is tiny (< a few pages), parent rows are never deleted or key-updated, and queries never filter or join by that FK column. Otherwise index it (preferring a composite index that also serves a frequent query, like `(customer_id, created_at DESC)`).

Which `ON DELETE` action to choose (`CASCADE` fan-out, `SET NULL (col)` PG 15+, `RESTRICT` vs `NO ACTION`) is covered in `schema-modeling-relationships.md`; deferrable FKs in `schema-constraints.md`.

Reference: [Foreign Keys](https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-FK), [pg_constraint](https://www.postgresql.org/docs/current/catalog-pg-constraint.html), [Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
