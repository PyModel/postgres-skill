---
title: Locking and Concurrency Patterns
description: Short transactions, deadlock prevention, SKIP LOCKED queues, advisory locks
tags: postgres, locking, transactions, deadlocks, skip-locked, advisory-locks, queues
---

# Locking and Concurrency

## Keep Transactions Short

Every lock a transaction acquires is held until commit or rollback. Slow non-database work (HTTP calls, long computation) inside a transaction blocks every other writer on those rows for the whole duration, and blocks VACUUM (`mvcc-transactions.md`).

```sql
-- Bad: external call while holding a row lock
BEGIN;
SELECT * FROM purchase WHERE id = 1 FOR UPDATE;
-- ... 2–5s HTTP call to a payment provider ...
UPDATE purchase SET status = 'paid' WHERE id = 1;
COMMIT;

-- Good: do slow work first, then a millisecond transaction
BEGIN;
UPDATE purchase SET status = 'paid', payment_id = $1
WHERE id = $2 AND status = 'pending'
RETURNING *;
COMMIT;
```

Backstops: `statement_timeout` (or `SET LOCAL statement_timeout = '5s'` per transaction), `idle_in_transaction_session_timeout` (30s–5min), `lock_timeout` before DDL (`migrations.md`).

## Deadlock Prevention

Two transactions acquiring the same locks in opposite order deadlock; Postgres aborts one after `deadlock_timeout` (default 1s). Always acquire row locks in a fixed order, or collapse the writes into one statement:

```sql
-- Lock in ID order regardless of transfer direction
BEGIN;
SELECT id FROM account WHERE id IN (1, 2) ORDER BY id FOR UPDATE;
UPDATE account SET balance = balance - 100 WHERE id = 1;
UPDATE account SET balance = balance + 100 WHERE id = 2;
COMMIT;

-- Or one atomic statement
UPDATE account
SET balance = balance + CASE id WHEN 1 THEN -100 WHEN 2 THEN 100 END
WHERE id IN (1, 2);
```

Monitor: `SELECT datname, deadlocks FROM pg_stat_database WHERE deadlocks > 0;` and enable `log_lock_waits = on`. Find blockers live with `pg_blocking_pids(pid)` against `pg_stat_activity`.

## SKIP LOCKED for Queues

Plain `FOR UPDATE` serializes workers pulling from the same job table. `SKIP LOCKED` lets each worker skip rows already claimed, and one atomic statement removes the SELECT-then-UPDATE race:

```sql
UPDATE job
SET status = 'processing', worker_id = $1, started_at = NOW()
WHERE id = (
  SELECT id FROM job
  WHERE status = 'pending'
  ORDER BY created_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING *;
```

Pair with a partial index: `CREATE INDEX CONCURRENTLY job_pending_idx ON job (created_at) WHERE status = 'pending';`

## Advisory Locks

For coordinating things that aren't rows (a job that must run exactly once, a cross-process mutex), use advisory locks instead of a dummy lock-row table:

```sql
-- Transaction-level: released automatically on COMMIT/ROLLBACK (preferred)
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('daily_report'));
-- ... work ...
COMMIT;

-- Non-blocking "run if free, otherwise skip"
SELECT pg_try_advisory_xact_lock(hashtext('daily_report'));

-- Session-level: held until pg_advisory_unlock() or disconnect
SELECT pg_advisory_lock(hashtext('report_generator'));
```

`hashtext()` is an undocumented internal function (stable in practice); the documented forms take a `bigint` key or two `int` keys. Session-level advisory locks do not work through transaction-mode pooling (PlanetScale PgBouncer, port 6432) — the lock stays on whichever backend happened to run it. Use `pg_advisory_xact_lock` on pooled connections, or a direct connection on 5432.
