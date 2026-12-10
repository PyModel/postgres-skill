---
title: Query Pitfalls, Planner Statistics, and Plan Stability
impact: CRITICAL
impactDescription: Eliminates silent SQL bugs, catastrophic row-estimate errors, and unindexable predicates
tags: statistics, create-statistics, sargable, not-in, lateral, plan-stability, jit, pitfalls
---

## Query Pitfalls, Planner Statistics, and Plan Stability

Even with the right indexes in place, query shape and planner statistics frequently push PostgreSQL into silent bugs or unnecessarily expensive plans.

### 1. Correlated Columns & Extended Statistics (`CREATE STATISTICS`)

PostgreSQL assumes columns are statistically independent (`P(A AND B) = P(A) * P(B)`). For correlated columns (`city = 'Austin' AND state = 'TX'`, or `tenant_id` + `category`), the planner severely underestimates row counts (`rows=1`, actual `rows=50000`) and chooses a catastrophic Nested Loop.

**Fix (multivariate extended statistics):**

```sql
CREATE STATISTICS orders_city_state_stats (dependencies, ndistinct, mcv)
  ON city, state FROM orders;
ANALYZE orders;
-- Verify in EXPLAIN (ANALYZE, BUFFERS) that estimated rows now match actual rows
```

PG 14+ also supports extended statistics on expressions, and **PG 19+** supports them on virtual generated columns. PG 18+ `pg_upgrade` carries ordinary column stats but **not** extended statistics, so run `vacuumdb --all --analyze-in-stages --missing-stats-only` after upgrading. For stats targets, `pg_stats` columns, and how estimates drive join choice, see `query-plan-nodes-joins.md`.

### 2. The `NOT IN (subquery)` NULL Trap

If the subquery in `NOT IN` returns **even a single `NULL`**, the entire predicate evaluates to `UNKNOWN` and the query returns **zero rows**. Before PG 19, `NOT IN` also always optimizes worse than an anti-join (a hashed or plain SubPlan filter). **PG 19** converts `NOT IN` into an Anti Join, but only when the planner can prove neither side yields NULLs (for example, `NOT NULL` columns). The NULL trap is semantic, so it survives every version. `NOT EXISTS` remains the portable, always-correct form.

**Incorrect (silent empty result on any NULL):**

```sql
SELECT * FROM users WHERE id NOT IN (SELECT user_id FROM banned_users);
```

**Correct (`NOT EXISTS` handles NULLs safely and uses Hash/Merge Anti Join):**

```sql
SELECT u.*
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM banned_users b WHERE b.user_id = u.id
);
```

### 3. Keep Predicates Sargable (Avoid Wrapping or Implicitly Casting Indexed Columns)

Wrapping an indexed column in a function, arithmetic, or implicit type/collation cast prevents normal B-tree index usage.

**Incorrect (forces Seq Scan):**

```sql
WHERE date_trunc('day', created_at) = '2026-06-01'
WHERE EXTRACT(YEAR FROM created_at) = 2026
WHERE price * 1.1 > 100
WHERE user_id = '123'         -- if user_id is text vs integer mismatch
WHERE coalesce(status, 'open') = 'open'
```

**Correct (index-friendly range / matched type):**

<!-- recipe: range-predicate -->
```sql
WHERE created_at >= '2026-06-01 00:00:00+00' AND created_at < '2026-06-02 00:00:00+00'
WHERE created_at >= '2026-01-01 00:00:00+00' AND created_at < '2027-01-01 00:00:00+00'
WHERE price > 100 / 1.1
WHERE user_id = 123
WHERE status = 'open' OR status IS NULL
```

### 4. `OR` Across Different Columns → `UNION ALL` (and Correlated `SubPlan` → `JOIN`)

`WHERE sender_id = $1 OR recipient_id = $1` often degrades into a Seq Scan or expensive BitmapOr, especially with `ORDER BY ... LIMIT`. Rewriting with `UNION ALL` (or `UNION` when a row can match both) lets each branch use its own composite index (note: **same-column** `OR` like `x = 1 OR x = 2 OR x = 3` is automatically transformed to `x = ANY(ARRAY[1,2,3])` in PG 18+, `query-plan-nodes-joins.md`):

<!-- recipe: message-union -->
```sql
(SELECT * FROM messages WHERE sender_id = $1 ORDER BY created_at DESC, id DESC LIMIT 20)
UNION ALL
(SELECT * FROM messages WHERE recipient_id = $1 AND sender_id IS DISTINCT FROM $1 ORDER BY created_at DESC, id DESC LIMIT 20)
ORDER BY created_at DESC, id DESC
LIMIT 20;

```

```sql
-- Correlated scalar SubPlan in SELECT list (executes once per outer row: `SubPlan ... loops=100000`)
-- Rewrite as a JOIN (or LATERAL for Top-N):
SELECT e.id, e.name, d.name AS dept_name
FROM employees e
LEFT JOIN departments d ON d.id = e.dept_id;
```

### 5. `EXISTS` Over `COUNT(*) > 0` & Avoid Unnecessary `SELECT *`

- **Existence check:** `SELECT EXISTS (SELECT 1 FROM orders WHERE customer_id = $1)` stops on the first matching row; `COUNT(*) > 0` scans every matching row.
- **`SELECT *`:** Blocks `Index Only Scan`, fetches unneeded `TOAST`ed columns, increases network serialization cost, and breaks callers on schema evolution. Project only needed columns.
- **Unfiltered `COUNT(*)`:** Under MVCC, Postgres must scan the table or visibility-mapped index. Use `LIMIT N + 1` for pagination `has_more`, or `pg_class.reltuples` for UI approximate counts.

### 6. `LATERAL` Joins for Top-N Per Group

When fetching the latest N items per parent (e.g., 3 newest orders for 20 active customers), `ROW_NUMBER() OVER (PARTITION BY ...)` often scans and sorts the entire child table. A `LATERAL` join performs 20 fast index lookups:

```sql
-- Requires composite index on orders (customer_id, created_at DESC)
SELECT c.id, o.*
FROM customers c
CROSS JOIN LATERAL (
  SELECT id, total_cents, created_at
  FROM orders o
  WHERE o.customer_id = c.id
  ORDER BY o.created_at DESC
  LIMIT 3
) o
WHERE c.id = ANY($1::bigint[]);
```

### 7. Plan Stability: `plan_cache_mode`, `jit`, and PG 19 `pg_plan_advice`

- **6th-execution generic plan cliff:** Prepared statements build custom plans for the first 5 executions, then may switch to a generic plan on execution #6 — devastating on skewed columns (`status = 'rare'`). Inspect with `EXPLAIN (GENERIC_PLAN)` (PG 16+) and override per role (`ALTER ROLE app_login IN DATABASE mydb SET plan_cache_mode = force_custom_plan;`) or per transaction (`BEGIN; SET LOCAL plan_cache_mode = force_custom_plan; …; COMMIT;`) if needed.
- **JIT compilation default flipped in PG 19:** PG 12–18 enabled `jit = on` by default, causing unexpected latency spikes on medium queries with many partitions/joins; **PG 19 sets `jit = off` by default**. On PG 15–18 OLTP, consider `jit = off`; on PG 19 OLAP, enable `SET jit = on;` selectively for heavy analytical queries.
- **PG 19 `pg_plan_advice` & `pg_stash_advice` (contrib modules, not core):** `EXPLAIN (PLAN_ADVICE)` exists **only after the module is loaded**, via `LOAD 'pg_plan_advice';` (one session), `session_preload_libraries` (new sessions), or `shared_preload_libraries` (restart). Without it, EXPLAIN rejects the option. Pin a plan with `SET pg_plan_advice.advice = '…';`. Use it to capture and pin critical execution plans when planner regressions show up after a major upgrade, instead of hacking SQL with `OFFSET 0` barriers.

Reference: [CREATE STATISTICS](https://www.postgresql.org/docs/current/sql-createstatistics.html), [Planner Statistics](https://www.postgresql.org/docs/current/planner-stats.html), [pg_plan_advice (PG 19)](https://www.postgresql.org/docs/current/pgplanadvice.html)
