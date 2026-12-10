---
title: Use Keyset (Cursor) Pagination Correctly Instead of OFFSET
impact: MEDIUM-HIGH
impactDescription: Constant-time deep pagination without O(N) row scans or drifting pages
tags: pagination, cursor, keyset, offset, count, performance
---

## Use Keyset (Cursor) Pagination Correctly Instead of `OFFSET`

`OFFSET N` forces PostgreSQL to read, sort, and discard `N` rows before returning page rows. Page 10,000 reads 200,000+ rows, and concurrent inserts/deletes cause rows to appear twice or vanish across pages. Keyset pagination seeks directly into an index in O(log N + page_size).

**Incorrect (O(N) scan + expensive total `COUNT(*)`):**

```sql
SELECT * FROM products ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 199980;
SELECT count(*) FROM products;  -- full table/index scan on every page load!
```

**Correct — Same Sort Direction (Tuple Comparison):**

```sql
-- Requires index: CREATE INDEX CONCURRENTLY products_created_id_idx ON products (created_at DESC, id DESC);
-- Fetch LIMIT + 1 (21 rows) to compute `has_more` without COUNT(*)!
SELECT id, name, created_at
FROM products
WHERE (created_at, id) < ($1, $2)   -- both columns NOT NULL and same direction (DESC)
ORDER BY created_at DESC, id DESC
LIMIT 21;
```

### Critical Keyset Pagination Pitfalls

1. **Mixed sort directions CANNOT use tuple comparison `(a, b) > ($1, $2)`!**
   PostgreSQL tuple comparison applies the same operator (`>` or `<`) to every element. For mixed directions (`ORDER BY created_at DESC, id ASC`), expand the predicate and create a matching mixed-direction index:

```sql
-- Index MUST match exact mixed directions:
CREATE INDEX CONCURRENTLY products_created_desc_id_asc_idx
  ON products (created_at DESC, id ASC);

SELECT id, name, created_at
FROM products
WHERE (created_at < $1)
   OR (created_at = $1 AND id > $2)
ORDER BY created_at DESC, id ASC
LIMIT 21;
```

2. **Tie-breaker MUST be unique and `NOT NULL`:** Always include a unique `NOT NULL` column (typically the primary key `id`) as the final sort key so rows with identical timestamps are never skipped or duplicated.
3. **Nullable sort columns break tuple comparisons:** `(col, id) > ($1, $2)` evaluates to `UNKNOWN` when `col IS NULL` — rows with `NULL` vanish silently! Either enforce `NOT NULL`, paginate with explicit `IS NULL` branching, or coalesce into a `STORED` / indexed expression.
4. **Skip `COUNT(*)` on large tables:** Return `has_more` using `LIMIT page_size + 1`. If a UI strictly needs an approximate total count, read `pg_class.reltuples` (or `EXPLAIN (FORMAT JSON)` estimate for filtered queries) instead of running `COUNT(*)` on millions of rows.

Reference: [Row and Array Comparisons](https://www.postgresql.org/docs/current/functions-comparisons.html#ROW-WISE-COMPARISON)
