---
title: Window Functions and CTEs
description: Running totals, rankings, and hierarchies in one query instead of application loops
tags: postgres, window-functions, cte, recursive-cte, analytics, materialized-view
---

# Window Functions and CTEs

Running totals, moving averages, rankings, and row-to-row comparisons belong in the query, not in an application loop over fetched rows.

```sql
SELECT
  product_id,
  sale_date,
  amount,
  SUM(amount) OVER (PARTITION BY product_id ORDER BY sale_date) AS running_total,
  AVG(amount) OVER (
    PARTITION BY product_id ORDER BY sale_date
    ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
  ) AS moving_avg,
  DENSE_RANK() OVER (
    PARTITION BY date_trunc('month', sale_date) ORDER BY amount DESC
  ) AS monthly_rank,
  LAG(amount, 1) OVER (PARTITION BY product_id ORDER BY sale_date) AS prev_amount
FROM sale;
```

Align an index with the `PARTITION BY` / `ORDER BY` columns where practical, and check `EXPLAIN (ANALYZE, BUFFERS)` for sort nodes spilling to disk (`Sort Method: external merge`) on large partitions.

## Recursive CTEs for Hierarchies

Category trees, org charts, dependency graphs:

```sql
WITH RECURSIVE category_tree AS (
  SELECT id, name, parent_id, 1 AS level
  FROM category
  WHERE parent_id IS NULL

  UNION ALL

  SELECT c.id, c.name, c.parent_id, ct.level + 1
  FROM category c
  JOIN category_tree ct ON c.parent_id = ct.id
)
SELECT * FROM category_tree ORDER BY level, name;
```

Index the join key (`category (parent_id)`) — a CTE does not remove the need for the same indexes a non-CTE version would use.

## CTE Materialization

Since PG 12 a CTE referenced once is inlined into the outer query like a subquery; one referenced more than once, or recursive, or with side effects, is materialized. Force either with `WITH x AS MATERIALIZED (...)` / `AS NOT MATERIALIZED (...)` when the planner picks wrong.

## Materialized Views

For expensive analytics recomputed often against a slowly changing base table, pre-aggregate into a materialized view and refresh on a schedule. `REFRESH MATERIALIZED VIEW CONCURRENTLY` (no read blocking) requires a unique index on the view.
