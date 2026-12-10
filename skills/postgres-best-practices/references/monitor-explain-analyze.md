---
title: Use EXPLAIN (ANALYZE, BUFFERS) to Diagnose Slow Queries Accurately
impact: HIGH
impactDescription: Pinpoints the true I/O, estimation, index, or spill bottleneck before changing anything
tags: explain, analyze, buffers, diagnostics, query-plan, io, generic-plan, pg18, pg19
---

## Use `EXPLAIN (ANALYZE, BUFFERS)` to Diagnose Slow Queries Accurately

Plan excerpts and timings below are illustrative. Capture the actual plan and parameters on the target workload.

Plain `EXPLAIN` prints only the planner's *estimate*. `EXPLAIN (ANALYZE, BUFFERS)` executes the query and reports actual row counts, timings, and shared/temp buffer I/O. (Starting in **PostgreSQL 18**, `EXPLAIN ANALYZE` enables `BUFFERS` automatically; keep writing `(ANALYZE, BUFFERS)` explicitly so commands stay portable across PG 15–17.)

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, total_cents FROM orders
WHERE customer_id = 123 AND status = 'pending';

-- Seq Scan on orders  (cost=0.00..25000.00 rows=50 width=16)
--                     (actual time=0.015..450.123 rows=50.00 loops=1)
--   Filter: ((customer_id = 123) AND (status = 'pending'::text))
--   Rows Removed by Filter: 999950
--   Buffers: shared hit=5000 read=15000
-- Planning Time: 0.150 ms
-- Execution Time: 450.500 ms
```

### Diagnostic Plan Signals

| Signal in Plan | Root Cause & Next Step |
|----------------|------------------------|
| `Seq Scan` on large table with high `Rows Removed by Filter` | Missing, wrong-type, or non-sargable predicate blocking index use (`query-missing-indexes.md`, `query-pitfalls-and-stats.md`). |
| Huge gap between estimated `rows=` and `actual rows=` (10x–1000x off) | Stale stats (`ANALYZE`) or correlated columns needing `CREATE STATISTICS` (`query-pitfalls-and-stats.md`). |
| `Buffers: shared read` dominates `shared hit` | Cold cache or excessive page reads (I/O bound — reduce pages touched via better index before tuning memory). |
| `Index Only Scan` with high `Heap Fetches` | Visibility map lagging; tune per-table autovacuum (`query-covering-indexes.md`, `monitor-vacuum-analyze.md`). |
| `Index Searches: N` *(PG 18+)* high on a single Index Scan | Many B-tree descents (e.g., Skip Scan over high-cardinality prefix or large `IN` list) — check column order (`query-composite-indexes.md`). |
| `Sort Method: external merge Disk` or `Hash Batches: >1` | Spilling to temp disk — remove sort via index order, or raise `work_mem` selectively (`conn-limits.md`). |
| `Nested Loop` with huge `loops=` & wrong outer estimate | Bad row estimate on outer side, or missing index on inner join key. |
| High `JIT` compilation time *(PG 15–18)* | Disable `jit` for OLTP workloads (PG 19 disables `jit` by default). |
| `Heap Blocks: exact=… lossy=…` with `lossy > 0` on `Bitmap Heap Scan` | Bitmap exceeded `work_mem` and degraded to page granularity, so every row on lossy pages is rechecked (`Rows Removed by Index Recheck`). Use a more selective index, or raise `work_mem` for that query only: `BEGIN; SET LOCAL work_mem = '64MB'; …; COMMIT;` (`query-plan-nodes-joins.md`). |
| `Memoize` with high `Evictions`/`Misses` vs `Hits` | Cache too small or keys too distinct. PG 19 also prints an `Estimates: capacity=… distinct keys=… lookups=… hit percent=…` line, so compare the estimated hit percent with the actual hits (`query-plan-nodes-joins.md`). |
| `Incremental Sort` with `Presorted Key` | Usually good (index supplies a prefix order). If groups are huge or it spills, add the full sort key to the index (`query-plan-nodes-joins.md`). |
| `Gather`/`Gather Merge` with `Workers Launched` < `Workers Planned` | Parallel worker pool exhausted (`max_parallel_workers`, `max_worker_processes`). In OLTP, consider disabling parallelism for the app role (`query-plan-nodes-joins.md`). |

### High-Value Modern `EXPLAIN` Options

- `EXPLAIN (GENERIC_PLAN) SELECT ... WHERE id = $1;` *(PG 16+)* — inspects the generic plan without running the query.
- `EXPLAIN (ANALYZE, BUFFERS, WAL)` — shows WAL records, bytes, and full-page images (PG 19 adds FPI byte count) for write queries.
- `EXPLAIN (ANALYZE, BUFFERS, SERIALIZE)` *(PG 17+)* — measures TOAST decompression and wire-serialization time normally hidden by `EXPLAIN ANALYZE`.
- `EXPLAIN (ANALYZE, BUFFERS, MEMORY)` *(PG 17+)* — reports planner memory consumption (useful for heavily partitioned tables).
- `EXPLAIN (ANALYZE, BUFFERS, IO)` *(PG 19+)* — reports Asynchronous I/O subsystem activity.
- `EXPLAIN (PLAN_ADVICE)` *(PG 19+, **only after loading the `pg_plan_advice` contrib module** with `LOAD 'pg_plan_advice';`, `session_preload_libraries`, or `shared_preload_libraries`; it is not a core option)*: emits reproducible plan advice strings.
- **PG 18 `EXPLAIN` output upgrades:** auto-enables `BUFFERS` with `ANALYZE`, prints `Index Searches: N`, reports memory/disk usage on `Materialize`, `WindowAgg`, and `CTE Scan` nodes, prints fractional `rows=` averages (instead of integer rounding), and explicitly marks disabled nodes with `Disabled: true`.

**Timing overhead:** `EXPLAIN ANALYZE` reads the clock for every row of every node. On slow clock sources this inflates times. Use `EXPLAIN (ANALYZE, TIMING OFF)` for row counts only. **PG 19** cuts timing overhead and adds `timing_clock_source` (`auto` default; `system`; `tsc`; superuser-only). Check the overhead with `pg_test_timing`.

### Safety Rules When Profiling

1. **`EXPLAIN ANALYZE` executes `INSERT`/`UPDATE`/`DELETE`/`MERGE` for real!** (Plain `EXPLAIN` does not; standalone `ANALYZE table_name;` only gathers table statistics.) Wrap exploratory `EXPLAIN (ANALYZE, BUFFERS)` of write queries in a rolled-back transaction:

```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM sessions WHERE expires_at < now() - interval '30 days';
ROLLBACK;
```

2. **Test RLS queries as the runtime role:** Running `EXPLAIN` as a superuser bypasses RLS completely! Use `BEGIN; SET LOCAL ROLE app_runtime; SELECT set_config(...); EXPLAIN (ANALYZE, BUFFERS) ...; ROLLBACK;`.

Reference: [Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html), [EXPLAIN](https://www.postgresql.org/docs/current/sql-explain.html), [pg_plan_advice (PG 19)](https://www.postgresql.org/docs/current/pgplanadvice.html), [timing_clock_source (PG 19)](https://www.postgresql.org/docs/current/runtime-config-resource.html)
