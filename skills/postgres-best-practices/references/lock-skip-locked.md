---
title: Use SKIP LOCKED for Non-Blocking Job Queues
impact: MEDIUM-HIGH
tags: skip-locked, queue, workers, concurrency, partial-index, autovacuum
---

## Use `SKIP LOCKED` for Non-Blocking Job Queues

When multiple workers pull from a job queue table, plain `SELECT ... FOR UPDATE` forces every worker after the first to wait on the same locked row — serializing the queue. `FOR UPDATE SKIP LOCKED` skips locked rows and hands each worker the next unclaimed job immediately.

**Incorrect (workers serialize waiting on row 1):**

```sql
BEGIN;
SELECT * FROM jobs WHERE status = 'pending' ORDER BY created_at LIMIT 1 FOR UPDATE;
```

**Correct (atomic claim with `SKIP LOCKED` + partial index + lease timeout):**

```sql
-- 1. Partial index keeps the pending queue tiny even with millions of completed jobs
CREATE INDEX CONCURRENTLY jobs_pending_run_at_idx
  ON jobs (run_at, id)
  WHERE status = 'pending';

-- 2. Single atomic statement claims a batch and releases the transaction immediately
UPDATE jobs
SET status = 'processing',
    worker_id = $1,
    locked_until = now() + interval '5 minutes',
    attempts = attempts + 1
WHERE id IN (
  SELECT id FROM jobs
  WHERE status = 'pending'
    AND run_at <= now()
  ORDER BY run_at, id
  LIMIT 10
  FOR UPDATE SKIP LOCKED
)
RETURNING *;
```

### Reclaim Expired Leases (crashed or stuck workers)

A worker that dies after claiming leaves rows in `processing` forever unless something reclaims them. Give the reclaim path its **own** partial index; the `pending` index above never contains `processing` rows.

```sql
-- Partial index covering only in-flight jobs (outside a transaction block; SHARE UPDATE EXCLUSIVE)
CREATE INDEX CONCURRENTLY jobs_processing_locked_until_idx
  ON jobs (locked_until)
  WHERE status = 'processing';
-- Rollback: DROP INDEX CONCURRENTLY jobs_processing_locked_until_idx;

-- Periodic sweeper (or fold into the claim query): return expired leases to the queue
UPDATE jobs
SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END,
    worker_id = NULL,
    locked_until = NULL,
    run_at = now() + interval '30 seconds'      -- small backoff before retry
WHERE id IN (
  SELECT id FROM jobs
  WHERE status = 'processing'
    AND locked_until < now()
  ORDER BY locked_until
  LIMIT 100
  FOR UPDATE SKIP LOCKED
)
RETURNING id, status, attempts;
```

- Long jobs must **heartbeat** (`UPDATE jobs SET locked_until = now() + interval '5 minutes' WHERE id = $1 AND worker_id = $2 AND attempts = $3 AND status = 'processing' AND locked_until > now()`) or the sweeper hands them to a second worker.
- Make completion conditional on ownership (`WHERE id = $1 AND worker_id = $2 AND attempts = $3 AND status = 'processing' AND locked_until > now()`); 0 rows means the lease was lost, so the job's side effects must be idempotent.
- Return and retain the incremented attempts value as the claim token. Never reset it on requeue. A stale attempt may finish after the same worker ID reclaimed the job. See external-effects.md for provider reconciliation.
- Cap `attempts` and move poison jobs to `failed` (or a dead-letter table) instead of retrying forever.

### Waking Workers: `LISTEN/NOTIFY` vs Polling

Polling with `SKIP LOCKED` every 1–5 s is simple and robust. `NOTIFY` (sent at commit) can wake idle workers sooner, but it is a hint, not a queue: notifications are lost while a listener is disconnected, and `LISTEN` needs a session-mode or direct connection. Keep the table as the source of truth (transactional outbox), and see `advanced-functions-triggers-notify.md` for NOTIFY semantics, limits, and commit-time contention.

### Queue Table Operational Must-Haves

- **Keep transactions short:** Commit the claim immediately, execute the job *outside* any DB transaction, then mark `completed`/`failed` in a second short transaction (`lock-short-transactions.md`). Use `locked_until` so a crashed worker's jobs are safely reclaimed.
- **Tune autovacuum aggressively on queue tables:** Queues update/delete rows constantly — set `autovacuum_vacuum_scale_factor = 0.01`, `fillfactor = 80`, and archive or purge completed rows regularly (or partition by time) so the table does not bloat.

Reference: [SELECT (`FOR UPDATE SKIP LOCKED`)](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
