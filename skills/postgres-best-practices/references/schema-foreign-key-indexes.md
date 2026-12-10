---
title: Index Foreign Key Columns Properly
impact: HIGH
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

### Find missing indexes and partial candidates

The first N B-tree keys must cover all N foreign key columns for this conservative diagnostic. INCLUDE columns do not count. A partial predicate needs an implication check against the RI lookup. Inspect the displayed predicate and plan: a test on an unrelated nullable column cannot cover all referencing rows.

<!-- recipe: fk-index -->
```sql
SELECT c.conrelid::regclass AS child, c.conname,
       coalesce(string_agg(pg_get_indexdef(i.indexrelid), E'\n')
         FILTER (WHERE i.indpred IS NOT NULL), 'no matching leading keys') AS review
FROM pg_constraint c
LEFT JOIN (
  SELECT i.* FROM pg_index i
  JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_am am ON am.oid = ic.relam
  WHERE i.indisvalid AND i.indisready AND am.amname IN ('btree','hash')
) i ON i.indrelid = c.conrelid AND i.indnkeyatts >= cardinality(c.conkey)
  AND (string_to_array(i.indkey::text, ' ')::smallint[])[1:cardinality(c.conkey)] @> c.conkey
WHERE c.contype = 'f' AND c.conparentid = 0
GROUP BY c.oid, c.conrelid, c.conname
HAVING count(i.indexrelid) FILTER (WHERE i.indpred IS NULL) = 0
ORDER BY c.conrelid, c.conname;
```

Check partition leaves individually if no parent index is attached. Verify opclass, collation and plan using the actual FK equality operators for nondefault types.

### When You May Skip an FK Index

Skip only when **all** of these hold: the child table is tiny (< a few pages), parent rows are never deleted or key-updated, and queries never filter or join by that FK column. Otherwise index it (preferring a composite index that also serves a frequent query, like `(customer_id, created_at DESC)`).

Which `ON DELETE` action to choose (`CASCADE` fan-out, `SET NULL (col)` PG 15+, `RESTRICT` vs `NO ACTION`) is covered in `schema-modeling-relationships.md`; deferrable FKs in `schema-constraints.md`.

Reference: [Foreign Keys](https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-FK), [pg_constraint](https://www.postgresql.org/docs/current/catalog-pg-constraint.html), [Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
