---
title: Use Native Arrays With GIN Containment Operators — Never = ANY() With GIN
impact: MEDIUM
impactDescription: Avoids silent sequential scans on GIN-indexed arrays and draws a clean boundary vs join tables
tags: arrays, gin, array-ops, data-types, containment, pitfalls
---

## Use Native Arrays With GIN Containment Operators — Never `= ANY()` With GIN

A PostgreSQL array column fits a small, bounded list owned by a single row that needs no per-item metadata or foreign keys (e.g., short tag lists or flag sets). However, using the wrong query operator silently defeats a GIN index.

### Critical Pitfall: `= ANY(array_col)` CANNOT Use a GIN Index!

PostgreSQL's built-in GIN `array_ops` supports **only** `@>`, `<@`, `&&`, and `=`. It does **not** support `= ANY(array_col)`.

**Incorrect (forces a full `Seq Scan` even with a GIN index on `tags`!):**

```sql
CREATE INDEX CONCURRENTLY posts_tags_gin ON posts USING gin (tags);

SELECT * FROM posts WHERE 'postgresql' = ANY(tags);
-- Seq Scan on posts — GIN array_ops CANNOT accelerate `= ANY(tags)`!
```

**Correct (use `@>` containment or `&&` overlap to trigger Bitmap Index Scan on GIN):**

```sql
CREATE TABLE posts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tags text[] NOT NULL DEFAULT '{}'
);

CREATE INDEX CONCURRENTLY posts_tags_gin ON posts USING gin (tags);

-- Matches posts containing 'postgresql' — USES posts_tags_gin!
SELECT * FROM posts WHERE tags @> ARRAY['postgresql'];

-- Matches posts containing BOTH 'postgresql' AND 'indexing' — USES posts_tags_gin!
SELECT * FROM posts WHERE tags @> ARRAY['postgresql', 'indexing'];

-- Matches posts containing ANY of ['database', 'sql'] — USES posts_tags_gin!
SELECT * FROM posts WHERE tags && ARRAY['database', 'sql'];
```

### Additional Array Gotchas

- **Use `cardinality(tags)`, not `array_length(tags, 1)`:** `array_length('{}'::text[], 1)` returns **`NULL`** (breaking `WHERE array_length(tags, 1) = 0`), whereas `cardinality('{}'::text[])` cleanly returns **`0`**.
- **Deterministic aggregation, unnesting & PG 18+ helpers:** Always pass `ORDER BY` inside `array_agg(tag ORDER BY tag)` when deterministic output matters, and use `unnest(tags) WITH ORDINALITY AS t(tag, pos)` to preserve 1-based element order without relying on scan order. **PG 18+** adds native `array_sort(arr)` (sorts ascending/descending, optional `nulls_first`) and `array_reverse(arr)` without unnest/re-agg subqueries.
- **Know when to use a join table instead:** Switch to a normalized join table (`post_tags (post_id, tag_id)`) whenever elements need foreign-key validation, per-item metadata (timestamps, creator, ordering), global uniqueness/renaming, frequent `GROUP BY tag` analytics, or lists that grow large (mutating one element rewrites the whole array and hurts HOT/TOAST).
- **Int array speed:** For `integer[]` columns, `intarray` extension's `gin__int_ops` is more compact/faster than generic `array_ops` (does not allow `NULL` array elements).

Reference: [Arrays](https://www.postgresql.org/docs/current/arrays.html), [GIN Built-In Operator Classes](https://www.postgresql.org/docs/current/gin.html#GIN-BUILTIN-OPCLASSES)
