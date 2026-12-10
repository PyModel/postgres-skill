---
title: Planner Cost Model, Statistics, Scan/Join/Sort Nodes, and Parallel Query
impact: HIGH
impactDescription: Lets you read any EXPLAIN plan node, know why the planner chose it, and apply the one fix that changes its choice
tags: planner, cost-model, pg-stats, statistics-target, seq-scan, index-scan, bitmap-heap-scan, lossy, nested-loop, memoize, hash-join, merge-join, incremental-sort, geqo, partitionwise, eager-aggregate, parallel-query, pg19
---

## Planner Cost Model, Statistics, Scan/Join/Sort Nodes, and Parallel Query

PostgreSQL's cost-based optimizer (CBO) estimates rows from statistics, prices every candidate plan in abstract cost units, and picks the cheapest. A bad plan almost always comes from a **bad row estimate** or **cost constants that don't match the hardware**. It's rarely a planner bug. Fix the input, not the symptom. Use `enable_*` switches only to diagnose, never as a permanent setting.

### 1. Cost Model Constants

| GUC | Default | Meaning / when to change |
|-----|---------|--------------------------|
| `seq_page_cost` | 1.0 | Baseline unit: one sequential page read |
| `random_page_cost` | 4.0 | Random page read. SSD/NVMe/cloud: `1.1`–`1.5`. Fully cached DB: equal to `seq_page_cost` |
| `cpu_tuple_cost` | 0.01 | Per row processed |
| `cpu_index_tuple_cost` | 0.005 | Per index entry |
| `cpu_operator_cost` | 0.0025 | Per operator/function call (raise a function's `COST` if it's expensive) |
| `effective_cache_size` | 4GB | **Allocates nothing.** Planner's guess of `shared_buffers` + OS cache (50–75% of RAM) |
| `parallel_setup_cost` / `parallel_tuple_cost` | 1000 / 0.1 | Price of launching workers and shipping rows to the leader |

Override per tablespace (`ALTER TABLESPACE … SET (random_page_cost = 1.1)`) or per role. `EXPLAIN` prints `cost=startup..total`. LIMIT plans favor low **startup** cost.

### 2. Statistics: `pg_statistic` / `pg_stats`

`ANALYZE` samples `300 × statistics_target` rows per table. `pg_stats` is the readable view (privilege-filtered) over `pg_statistic`:

| Column | Used for |
|--------|----------|
| `null_frac` | `IS NULL` selectivity |
| `n_distinct` | Positive = count. Negative = fraction of rows (`-1` = unique) |
| `most_common_vals` / `most_common_freqs` | Equality on skewed values |
| `histogram_bounds` | Range predicates on non-MCV values |
| `correlation` | Physical vs logical order (−1..1); drives index-scan cost and BRIN viability |

```sql
SELECT attname, null_frac, n_distinct, most_common_vals, correlation
FROM pg_stats WHERE tablename = 'orders' AND attname IN ('status', 'tenant_id');

-- Skewed or high-cardinality column underestimated? Raise its target (default_statistics_target = 100, max 10000)
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ALTER COLUMN tenant_id SET STATISTICS 1000;  -- SHARE UPDATE EXCLUSIVE
COMMIT;
ANALYZE orders (tenant_id);
-- Rollback: ALTER TABLE orders ALTER COLUMN tenant_id SET STATISTICS -1;  (back to default)
```

For correlated columns, use `CREATE STATISTICS` (`query-pitfalls-and-stats.md`).

### 3. Scan Catalogue

| Node | Chosen when | Signal → fix |
|------|-------------|--------------|
| `Seq Scan` | Large fraction of rows, or no usable index | High `Rows Removed by Filter` on a selective predicate → add or fix the index (`query-missing-indexes.md`) |
| `Index Scan` | Few rows, or ordered output | Many `loops` × random heap reads → consider covering index |
| `Index Only Scan` | All columns in the index and pages all-visible | High `Heap Fetches` → vacuum more often (`monitor-vacuum-analyze.md`) |
| `Bitmap Index Scan` → `Bitmap Heap Scan` | Medium selectivity; combines indexes via `BitmapAnd`/`BitmapOr` | See lossy note below |
| `Tid Scan` / `Tid Range Scan` | `ctid = …` / `ctid` ranges; **PG 19 can run Tid Range in parallel** | Batch jobs only (`data-ctid-batch-processing.md`) |
| `Function Scan`, `Values Scan`, `CTE Scan`, `Subquery Scan` | Set-returning functions, `VALUES`, materialized CTEs | `CTE Scan` hiding a filter → `NOT MATERIALIZED` (`advanced-window-functions-cte.md`) |

**Exact vs lossy bitmap heap scans:** the bitmap holds one bit per tuple while it fits in `work_mem`. Past that it degrades to one bit per **page** ("lossy"), and every row on those pages must be re-checked:

```text
Bitmap Heap Scan on events  (actual rows=48210 loops=1)
  Recheck Cond: (tenant_id = 42)
  Rows Removed by Index Recheck: 912334
  Heap Blocks: exact=1204 lossy=30188
```

`Recheck Cond` always appears in the plan. It costs CPU only when `lossy>0` or the index is inherently lossy (GiST, BRIN, trigram). Fix it with a more selective or covering index, or `SET LOCAL work_mem` for that query inside `BEGIN … COMMIT`.

### 4. Join Algorithms

| Join | Wins when | Watch for | Fix |
|------|-----------|-----------|-----|
| **Nested Loop** | Small outer side + indexed inner key; LIMIT queries | Outer estimate `rows=1` but actual 50k → 50k inner probes | Fix the estimate (`ANALYZE`, `CREATE STATISTICS`), index the inner key |
| **Nested Loop + `Memoize`** (PG 14+) | Outer side repeats the same inner keys | ANALYZE shows `Hits`/`Misses`/`Evictions`. Many evictions = cache too small (`work_mem × hash_mem_multiplier`) | PG 19 prints `Estimates: capacity=… distinct keys=… lookups=… hit percent=…` under Memoize, so compare the estimated hit percent with the actual `Hits`. PG 19 also allows Memoize for anti-joins with a unique inner side. `enable_memoize` (on) |
| **Hash Join** | Large unsorted inputs, equality keys | `Batches: >1` = spilled to disk | Raise `hash_mem_multiplier` (default 2.0) or `work_mem` for that query; make the build (inner) side smaller |
| **Merge Join** | Both inputs already sorted (index order) on equality keys; huge joins | Explicit `Sort` under both sides spilling | Index both join keys in matching order |

Semi/anti joins (`EXISTS`/`NOT EXISTS`) use the same three algorithms. **PG 19** also turns `NOT IN (subquery)` into an anti-join when it can prove no NULLs (`query-pitfalls-and-stats.md`).

### 5. Sort Variants (`Sort Method:` line)

| Method | Meaning | Fix |
|--------|---------|-----|
| `quicksort Memory: …` | In-memory sort | Fine |
| `top-N heapsort` | `ORDER BY … LIMIT n` keeps only n rows | Fine; an index on the order can remove it entirely |
| `external merge Disk: …` | Spilled past `work_mem` | Index matching `ORDER BY`, or raise `work_mem` per query |
| `Incremental Sort` (PG 13+) `Presorted Key: a` | Input already ordered by a prefix; sorts small groups | Great with LIMIT. `enable_incremental_sort` (on). PG 19 also considers it under Append/MergeAppend |

### 6. Join Order Search: Collapse Limits and GEQO

- `from_collapse_limit` = 8 and `join_collapse_limit` = 8: the planner reorders explicit `JOIN`s and subqueries up to this many items. `join_collapse_limit = 1` freezes the written join order (a diagnostic only).
- `geqo_threshold` = 12: with 12+ `FROM` items, the **genetic** optimizer takes over. Plans become non-deterministic and often worse. For 10+ table joins, prefer fewer joins (pre-aggregate, split the query), or raise the limits carefully per session and watch planning time.

### 7. Partitionwise, PG 18 Planner Wins, and PG 19 Eager Aggregation

- `enable_partitionwise_join` and `enable_partitionwise_aggregate` are **off by default** because they raise planning time and memory. Partitionwise join needs both tables partitioned identically, with the join covering all partition keys of matching types. Enable per session for analytics on co-partitioned tables, and expect `work_mem` per partition join.
- **PG 18 optimizer improvements:**
  - **Self-join elimination** (`enable_self_join_elimination`, default `on`): automatically drops redundant table self-joins.
  - **`DISTINCT` key reordering** (`enable_distinct_reordering`, default `on`): reorders `SELECT DISTINCT` keys to match an existing index and eliminate sorts.
  - **`IN (VALUES ...)` → `= ANY(...)`** and **same-column `OR` → array (`ScalarArrayOpExpr`)**: improves selectivity estimates and index scans on `WHERE x = 1 OR x = 2 OR x = 3`.
  - **Reduced partition planning memory** and broader partitionwise join eligibility across many partitions.
- **PG 19 eager aggregation** (`enable_eager_aggregate`, default **on**; `min_eager_agg_group_size` = 8) pushes partial aggregation below joins to shrink row counts. If a PG 19 upgrade changes an aggregate plan, toggle it per session to compare.

### 8. Parallel Query

```text
Gather  (workers planned: 2, launched: 2)        -- unordered merge of worker output
  -> Parallel Seq Scan on events ...
Gather Merge                                     -- preserves sort order from workers
  -> Sort -> Parallel Index Scan ...
Finalize Aggregate -> Gather -> Partial Aggregate -> Parallel Seq Scan
```

- Knobs: `max_parallel_workers_per_gather` (default 2), `max_parallel_workers` (8), `max_worker_processes`, `min_parallel_table_scan_size` (8MB), `min_parallel_index_scan_size` (512kB), per-table `ALTER TABLE … SET (parallel_workers = n)`.
- `launched < planned` means the worker pool is exhausted. Raise `max_parallel_workers` or reduce concurrency.
- **Parallelism is blocked when** the query writes data or locks rows (`CREATE TABLE AS`/`SELECT INTO` excepted), calls any `PARALLEL UNSAFE` function (the default for user functions; mark safe ones `PARALLEL SAFE`), runs in a cursor or a PL/pgSQL `FOR` loop that can suspend, or is already inside a parallel worker.
- OLTP rarely benefits, and many concurrent parallel queries multiply `work_mem` and CPU. Consider `max_parallel_workers_per_gather = 0` for the application login and enable parallel workers for the analytics login.

```sql
ALTER ROLE app_login IN DATABASE mydb SET max_parallel_workers_per_gather = 0;
ALTER ROLE analytics_login IN DATABASE mydb SET max_parallel_workers_per_gather = 4;
```

Reference: [Planner Cost Constants](https://www.postgresql.org/docs/current/runtime-config-query.html), [Statistics Used by the Planner](https://www.postgresql.org/docs/current/planner-stats.html), [Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html), [Explicit JOIN Clauses](https://www.postgresql.org/docs/current/explicit-joins.html), [GEQO](https://www.postgresql.org/docs/current/geqo.html), [Parallel Query](https://www.postgresql.org/docs/current/parallel-query.html), [pg_stats](https://www.postgresql.org/docs/current/view-pg-stats.html)
