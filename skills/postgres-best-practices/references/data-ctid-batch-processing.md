---
title: Use CTID Range Scans Only for Full-Table Batch Jobs on Huge Static Tables
impact: LOW
impactDescription: Turns random heap I/O into sequential I/O for resumable full-table offline batch jobs
tags: ctid, tid-range-scan, batch-processing, large-tables, physical-io, checkpointing, pg19
---

## Use CTID Range Scans Only for Full-Table Batch Jobs on Huge Static Tables

`ctid` is the physical tuple address `(page, offset)` on disk. For a batch job reading **all or nearly all** rows of a **huge, I/O-bound, static** table (especially one keyed by random UUIDv4 where PK order causes random heap reads), scanning contiguous `ctid` ranges converts random I/O into sequential page reads (`Tid Range Scan` — which **PostgreSQL 19** can also parallelize!).

### Hard Preconditions — All Must Hold

1. **Zero concurrent writes / maintenance:** No concurrent `INSERT`/`UPDATE`/`DELETE`, no `VACUUM FULL` / `REPACK`. Any update moves a row's `ctid`, causing skipped or duplicated rows!
2. **Never store `ctid` as a durable business ID:** It is a physical slot address, not a logical identity.
3. **Full-table, I/O-bound workload:** Do not use for selective subsets or cached tables — a normal index scan or keyset pagination is safer and faster.
4. **Write output to a separate table** with idempotent `ON CONFLICT` writes; never mutate the source table mid-scan.

### Read & Checkpoint Pattern

```sql
-- Partition total pages (`pg_relation_size('work_item') / 8192`) into disjoint page ranges,
-- e.g., '(0,1)'..'(10000,0)', '(10000,1)'..'(20000,0)', and assign one range per worker.
SELECT ctid, id, data
FROM work_item
WHERE ctid >= $1::tid
  AND ctid <= $2::tid;

-- Write results idempotently to a separate table (never update `work_item` in place)
INSERT INTO work_item_result (work_item_id, result)
VALUES ($1, $2)
ON CONFLICT (work_item_id) DO UPDATE
  SET result = EXCLUDED.result
WHERE work_item_result.result IS DISTINCT FROM EXCLUDED.result;

-- Checkpoint last completed range boundary per worker for crash-resumable restarts
INSERT INTO batch_worker_checkpoint (job_name, worker_id, last_ctid, updated_at)
VALUES ('work_item_backfill', $1, $2::tid, now())
ON CONFLICT (job_name, worker_id) DO UPDATE
  SET last_ctid = EXCLUDED.last_ctid, updated_at = now();
```

### Verify Before Committing

Confirm `Tid Range Scan` (or `Parallel Tid Range Scan` on PG 19+) and a real drop in `shared read` latency vs a normal scan:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT ctid, id, data FROM work_item
WHERE ctid >= '(0,1)'::tid AND ctid <= '(1000,0)'::tid;
```

### PG 19 `tid_block()` / `tid_offset()` for Range Math

Before PG 19, extracting the block number meant text hacks like `(ctid::text::point)[0]::bigint`. **PG 19** adds `tid_block(tid)` and `tid_offset(tid)`:

```sql
-- PG 19+: progress of a worker = last finished block vs total blocks
SELECT tid_block(last_ctid) AS last_block,
       pg_relation_size('work_item') / current_setting('block_size')::int AS total_blocks
FROM batch_worker_checkpoint
WHERE job_name = 'work_item_backfill' AND worker_id = $1;

-- Pages that hold the most rows (spot skew before choosing range sizes)
SELECT tid_block(ctid) AS blk, count(*) FROM work_item GROUP BY 1 ORDER BY 2 DESC LIMIT 10;
```

On PG 15–18, use `(ctid::text::point)[0]::bigint` for the block and `(ctid::text::point)[1]::int` for the offset.

Reference: [System Columns (`ctid`)](https://www.postgresql.org/docs/current/ddl-system-columns.html), [PostgreSQL 19 Release Notes (`tid_block`/`tid_offset`)](https://www.postgresql.org/docs/current/release-19.html)
