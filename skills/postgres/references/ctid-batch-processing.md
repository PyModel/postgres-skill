---
title: CTID Range Scans for Batch Jobs
description: Sequential physical I/O for full-table batch jobs on huge static tables
tags: postgres, ctid, batch-processing, large-tables, physical-io, checkpointing
---

# CTID Range Scans for Batch Jobs

`ctid` is a row's physical location (page, offset). When a batch job must touch **all or nearly all** rows of a **huge, static** table, reading by contiguous `ctid` ranges turns random heap I/O (index scan over scattered rows, especially with UUID keys) into sequential I/O.

This is a physical I/O optimization for full-table batch jobs only — not an indexing strategy and not a substitute for a normal index scan on a selective subset.

## Preconditions — all must hold

- Table is genuinely large (I/O-bound, does not fit in cache).
- Job processes all or most rows.
- Table is static for the duration: no concurrent inserts/updates/deletes, no `VACUUM FULL`, no table-rewriting DDL.
- Results go to a **separate** table; the source is never mutated mid-job.
- `EXPLAIN (ANALYZE, BUFFERS)` shows random heap reads — not CPU or network — as the bottleneck.

**Never use `ctid` as a durable identifier.** It changes on every UPDATE, DELETE, `VACUUM FULL`, `CLUSTER`, `pg_repack`, and some DDL. It identifies a physical slot, not a logical row. Do not run this against a table under concurrent write load.

## Pattern

```sql
-- Read one contiguous physical range
SELECT ctid, id, data
FROM work_item
WHERE ctid >= $1::TID AND ctid <= $2::TID
ORDER BY ctid;

-- Separate, insert-only result table with idempotent writes
CREATE TABLE work_item_result (
  work_item_id BIGINT PRIMARY KEY,
  result TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO work_item_result (work_item_id, result)
VALUES ($1, $2)
ON CONFLICT (work_item_id) DO UPDATE SET result = EXCLUDED.result;

-- Checkpoint per worker so a crashed job resumes where it stopped
CREATE TABLE batch_worker_checkpoint (
  job_name   TEXT NOT NULL,
  worker_id  INT NOT NULL,
  start_ctid TID NOT NULL,
  end_ctid   TID NOT NULL,
  last_ctid  TID,
  completed  BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_name, worker_id)
);
```

Workflow: split the table into non-overlapping `ctid` ranges (block count from `pg_relation_size(...) / current_setting('block_size')::int`), assign one range per worker, process in physical order, checkpoint `last_ctid` after each batch, resume from the checkpoint on restart. Workers never contend because ranges never overlap.

## Verify the Win First

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, data FROM work_item WHERE process_result IS NULL LIMIT 150000;

EXPLAIN (ANALYZE, BUFFERS)
SELECT ctid, id, data FROM work_item
WHERE ctid >= '(0,1)'::TID AND ctid <= '(1000,0)'::TID
ORDER BY ctid;
```

Compare execution time and `shared read` vs `hit`. If random I/O does not drop meaningfully, a normal index scan or `TABLESAMPLE` is simpler and should be preferred.
