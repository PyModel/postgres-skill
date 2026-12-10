# Resumable backfills under live writes

Expand the schema and deploy a writer that maintains the derived value on *every* insert/update, including imports. Drain transactions and old writers that can still write only the old representation. Establish the high-water mark after that barrier. Sequence allocation order alone does not establish commit order. Keep reads compatible until reconciliation succeeds.

This example assumes positive immutable bigint IDs, non-null source text and a nullable derived column. NULL means pending. Only the dual writer may set a current value. For multiple source revisions use a source version and a conditional update against that version instead. Create a progress row per target and job, with a unique job name, last_id initially zero and high_id set once to coalesce(max(id),0). The runner repeats the following transaction. An empty range advances to high_id.

<!-- recipe: backfill -->
```sql
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';
WITH progress AS MATERIALIZED (
  SELECT last_id, high_id FROM backfill_jobs WHERE job = 'normalize' FOR UPDATE
), batch AS MATERIALIZED (
  SELECT t.id FROM items t, progress p
  WHERE t.id > p.last_id AND t.id <= p.high_id ORDER BY t.id LIMIT 500
), updated AS (
  UPDATE items t SET normalized = lower(t.source_text)
  FROM batch WHERE t.id = batch.id AND t.normalized IS NULL
)
UPDATE backfill_jobs j SET last_id = coalesce((SELECT max(id) FROM batch), j.high_id)
FROM progress WHERE j.job = 'normalize';
COMMIT;
```

Serialize each job's batches at READ COMMITTED. A restarted runner reads the committed checkpoint. The data update and cursor commit together. Skipping locked rows behind a monotonic cursor loses work. On a timeout roll back the batch; pause on replica lag, WAL growth, lock waits or latency beyond the rollout's agreed thresholds. Resume at the same checkpoint with a smaller batch or slower cadence. Report scanned range, missing progress row, remaining work and paused/failed targets separately.

Before switching reads verify key coverage, NULLs and business equivalence across the **whole** live table, including IDs beyond high_id. For this transformation count rows where normalized IS DISTINCT FROM lower(source_text). Investigate mismatches against the latest source before repairing. Keep progress outside Goose version history. Contract only after all supported readers/writers have moved.
