---
title: Use Expression Indexes for Computed Predicates and Case-Insensitive Lookups
impact: MEDIUM-HIGH
impactDescription: Enables index scans on function-wrapped predicates and extracted JSON paths
tags: indexes, expression-index, functional-index, immutable, statistics, query-optimization
---

## Use Expression Indexes for Computed Predicates and Case-Insensitive Lookups

Wrapping an indexed column in a function (`lower(email)`, `data #>> '{user,role}'`) hides the column from a plain B-tree index. Either rewrite the predicate to be sargable on the raw column (`query-pitfalls-and-stats.md`) or index the exact expression.

**Incorrect (function hides raw column index):**

```sql
CREATE INDEX users_email_idx ON users (email);

SELECT * FROM users WHERE lower(email) = lower($1);
-- Seq Scan — plain index on email does not match lower(email)
```

**Correct (expression index matching exact query shape):**

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_lower_email_uidx
  ON users (lower(email));

SELECT * FROM users WHERE lower(email) = lower($1);
```

### Common Valid Patterns

```sql
-- 1. Frequently filtered scalar JSONB path (far smaller & faster than full GIN for one path)
CREATE INDEX CONCURRENTLY events_user_role_idx
  ON events ((data #>> '{user,role}'));

SELECT * FROM events WHERE data #>> '{user,role}' = 'admin';

-- 2. Time-bucketed expression on timestamptz — MUST convert to UTC first so expression is IMMUTABLE!
CREATE INDEX CONCURRENTLY events_utc_day_idx
  ON events ((date_trunc('day', created_at AT TIME ZONE 'UTC')));
-- (Still prefer sargable range predicates on raw `created_at` whenever possible!)
```

### Critical Rules & Pitfalls

1. **Expression must be `IMMUTABLE`:** Functions depending on session timezone or locale fail with `functions in index expression must be marked IMMUTABLE` (e.g., `date_trunc('day', timestamptz_col)` is `STABLE`, whereas `date_trunc('day', timestamptz_col AT TIME ZONE 'UTC')` is `IMMUTABLE`; 1-arg `to_tsvector(text)` is `STABLE`, whereas 2-arg `to_tsvector('english', text)` is `IMMUTABLE`). Never lie by marking a `STABLE`/`VOLATILE` function `IMMUTABLE` — it silently corrupts the index!
2. **Exact syntactic match required:** An index on `lower(email)` will not serve `upper(email)` or `btrim(lower(email))`.
3. **Refresh statistics after creating expression indexes:** Run `ANALYZE table_name;` so PostgreSQL collects histograms and MCVs for the new expression (and consider `CREATE STATISTICS` on correlated expressions on PG 14+ or `ALTER INDEX ... ALTER COLUMN ... SET STATISTICS` for skewed expressions; see `query-plan-nodes-joins.md`).
4. **Cannot reference PG 18+ `VIRTUAL` generated columns:** Index the underlying base-column expression directly, or switch the generated column to `STORED`.
5. **Write & HOT cost:** The expression is recomputed on every `INSERT` and every `UPDATE` touching its input columns, and prevents HOT updates on those input columns.

Reference: [Indexes on Expressions](https://www.postgresql.org/docs/current/indexes-expressional.html)
