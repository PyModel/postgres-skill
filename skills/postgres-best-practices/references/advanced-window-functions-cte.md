---
title: Use Window Functions, Cycle-Safe Recursive CTEs, and Materialized Views Correctly
impact: MEDIUM
impactDescription: Replaces app loops with single-pass SQL while preventing infinite recursion and planner fences
tags: window-functions, cte, recursive-cte, cycle, materialized, materialized-view, analytics
---

## Use Window Functions, Cycle-Safe Recursive CTEs, and Materialized Views Correctly

### 1. Window Functions for Single-Pass Analytics

Compute running totals, moving averages, rankings, and lag/lead comparisons in one SQL pass instead of pulling rows into application loops:

```sql
SELECT
  product_id,
  sale_date,
  amount_cents,
  sum(amount_cents) OVER (PARTITION BY product_id ORDER BY sale_date) AS running_total,
  avg(amount_cents) OVER (
    PARTITION BY product_id ORDER BY sale_date
    ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
  ) AS moving_avg_3,
  lag(amount_cents, 1) OVER (PARTITION BY product_id ORDER BY sale_date) AS prev_amount
FROM sales
WHERE sale_date >= $1;
```

*Tip:* Align a composite index with `(product_id, sale_date)` to avoid expensive external sort spills. Know the ranking functions: `row_number()` (no ties), `rank()` (ties share rank, gaps after), `dense_rank()` (ties share rank, no gaps). **Frame gotcha for `last_value()`:** the default window frame with `ORDER BY` ends at `CURRENT ROW`, so specify `ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING` when you need the partition's true final value. For **Top-N per group** across a small set of parent keys, prefer a **`LATERAL` join** (`query-pitfalls-and-stats.md`) over `ROW_NUMBER() OVER (...)` so Postgres doesn't scan the entire child table.

### 1b. Gaps-and-Islands, Time Binning (`date_bin`), and Date Series Gap-Filling

```sql
-- Gaps and islands: streaks of 7+ consecutive login days per user
WITH numbered AS (
  SELECT user_id, login_date,
         login_date - (row_number() OVER (PARTITION BY user_id ORDER BY login_date))::int * interval '1 day' AS grp
  FROM daily_logins
)
SELECT user_id, min(login_date) AS streak_start, max(login_date) AS streak_end, count(*) AS days
FROM numbered
GROUP BY user_id, grp
HAVING count(*) >= 7;

-- Arbitrary uniform time buckets via date_bin() (PG 14+; date_trunc only supports unit boundaries)
SELECT date_bin('15 minutes', created_at, TIMESTAMPTZ '2026-01-01 00:00:00+00') AS bucket,
       count(*) AS orders
FROM orders
WHERE created_at >= $1
GROUP BY 1 ORDER BY 1;

-- Gap-filling missing days with generate_series() + LEFT JOIN
SELECT d::date AS day, coalesce(o.total_cents, 0) AS total_cents
FROM generate_series($1::date, $2::date, interval '1 day') AS d
LEFT JOIN (
  SELECT (created_at AT TIME ZONE 'UTC')::date AS day, sum(total_cents) AS total_cents
  FROM orders
  WHERE created_at >= $1::date AT TIME ZONE 'UTC' AND created_at < ($2::date + 1) AT TIME ZONE 'UTC'
  GROUP BY 1
) o ON o.day = d::date;
```

**PG 19 `IGNORE NULLS` / `RESPECT NULLS`:** `lead`, `lag`, `first_value`, `last_value`, and `nth_value` can skip NULLs. That replaces the old "last known value" self-join or `count()`-grouping trick for gap-filling sparse readings:

```sql
-- PG 19+: carry the last non-NULL reading forward
SELECT device_id, reading_at, temp_c,
       last_value(temp_c) IGNORE NULLS OVER (
         PARTITION BY device_id ORDER BY reading_at
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
       ) AS temp_c_filled,
       lag(temp_c) IGNORE NULLS OVER (PARTITION BY device_id ORDER BY reading_at) AS prev_non_null
FROM sensor_readings;
-- RESPECT NULLS is the default (pre-19 behavior).
```

On PG 15–18, emulate it: `count(temp_c) OVER (PARTITION BY device_id ORDER BY reading_at)` produces group ids, then `max(temp_c) OVER (PARTITION BY device_id, grp)`.

### 2. Always Guard Recursive CTEs Against Cycles and Runaway Depth

A recursive CTE over self-referential tables (`parent_id`) **loops infinitely until OOM or `statement_timeout`** if corrupted data creates a cycle (`A → B → A`). Always include PG 14+ `CYCLE` detection AND a depth cap:

```sql
-- Requires index on categories (parent_id)
WITH RECURSIVE category_tree AS (
  SELECT id, name, parent_id, 1 AS depth
  FROM categories
  WHERE parent_id IS NULL

  UNION ALL

  SELECT c.id, c.name, c.parent_id, ct.depth + 1
  FROM categories c
  JOIN category_tree ct ON c.parent_id = ct.id
  WHERE ct.depth < 20                  -- hard depth guardrail
) CYCLE id SET is_cycle USING path     -- PG 14+: stops immediately on any cycle!
SELECT id, name, parent_id, depth
FROM category_tree
WHERE NOT is_cycle
ORDER BY depth, name;
```

### 3. CTE Materialization Behavior (`[NOT] MATERIALIZED`)

Since PostgreSQL 12, a non-recursive CTE referenced **once** is **inlined** by default (allowing outer `WHERE` predicates to push into indexes), whereas a CTE referenced **more than once** is **materialized** once.

- Use `WITH cte AS MATERIALIZED (...)` intentionally when you want to evaluate an expensive calculation once or enforce a deliberate optimization fence.
- Use `WITH cte AS NOT MATERIALIZED (...)` if a multi-referenced CTE blocks outer predicate pushdown and re-evaluating per branch is cheaper.

### 4. Materialized Views for Repeated Heavy Aggregations

```sql
CREATE MATERIALIZED VIEW daily_sales_summary AS
  SELECT sale_date, product_id, sum(amount_cents) AS total_cents
  FROM sales
  GROUP BY sale_date, product_id;

-- REQUIRED for online non-blocking refresh: a UNIQUE index on plain column names,
-- covering all rows (no WHERE clause, no expressions)
CREATE UNIQUE INDEX daily_sales_summary_uidx ON daily_sales_summary (sale_date, product_id);

-- Refreshes without blocking concurrent SELECTs (takes higher CPU/temp space than blocking refresh)
REFRESH MATERIALIZED VIEW CONCURRENTLY daily_sales_summary;
```

- `CONCURRENTLY` fails with an error if no such index exists. A partial (`WHERE`) or expression unique index doesn't qualify.
- It diffs old vs new and applies changes as row-level writes. That's slower than a plain refresh when most rows change, and it creates dead tuples, so let autovacuum keep up.
- Only one refresh runs at a time per view. The first population (`WITH NO DATA` → data) can't be concurrent. Since PG 17, refresh requires the `MAINTAIN` privilege (or ownership).

Reference: [Window Functions](https://www.postgresql.org/docs/current/tutorial-window.html), [Window Function List](https://www.postgresql.org/docs/current/functions-window.html), [WITH Queries (CTEs)](https://www.postgresql.org/docs/current/queries-with.html), [REFRESH MATERIALIZED VIEW](https://www.postgresql.org/docs/current/sql-refreshmaterializedview.html)
