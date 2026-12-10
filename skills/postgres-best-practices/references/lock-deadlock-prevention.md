---
title: Prevent Deadlocks with Deterministic Lock Ordering
impact: MEDIUM-HIGH
impactDescription: Eliminates cyclic wait deadlocks across multi-row updates, upserts, and FK writes
tags: deadlocks, locking, transactions, ordering, for-no-key-update, upsert
---

## Prevent Deadlocks with Deterministic Lock Ordering

A deadlock occurs when two transactions acquire locks on the same resources in opposite orders (`A → B` vs `B → A`). PostgreSQL detects the cycle after `deadlock_timeout` (default 1 s) and aborts one transaction (`SQLSTATE 40P01`). The permanent fix is **strict, deterministic lock ordering** across every code path.

**Incorrect (opposite lock order — OR relying on an unordered single `UPDATE`):**

```sql
-- Deadlock #1: Tx A locks id=1 then id=2; Tx B locks id=2 then id=1

-- Deadlock #2 (SUBTLE TRAP): A single `UPDATE ... WHERE id IN (1, 2)` does NOT
-- guarantee lock order! Postgres locks rows in plan scan order (index vs heap order
-- can differ between concurrent queries or after HOT/heap updates).
UPDATE accounts
SET balance = balance + CASE id WHEN 1 THEN -100 WHEN 2 THEN 100 END
WHERE id IN (1, 2);
```

**Correct (explicitly lock rows in deterministic `ORDER BY id` order first):**

```sql
-- Supply two distinct existing IDs and a positive amount. Check both locks were acquired.
BEGIN;
SELECT id FROM accounts WHERE id IN ($1, $2) ORDER BY id FOR NO KEY UPDATE;
-- Consume the complete result before issuing the update on this transaction.
UPDATE accounts SET balance = balance + CASE id WHEN $1 THEN -$3 ELSE $3 END
WHERE id IN ($1, $2);
COMMIT;
```

### Other Common Deadlock Sources

- **Multi-row batch `INSERT ... ON CONFLICT DO UPDATE` or `UPDATE FROM VALUES`:** For existing targets, pre-lock their immutable keys as above on every writer path. Sorted VALUES alone cannot control an UPDATE join plan. New keys have no row to lock: order insert inputs consistently and bound whole-transaction retries for 40P01 and 40001. Include trigger and FK locks in the order.
- **Cross-table updates:** Always lock/update parent tables before child tables (or follow one canonical table order across the whole codebase).
- **Parent `FOR UPDATE` vs child `INSERT`:** Use `FOR NO KEY UPDATE` instead of `FOR UPDATE` when primary/unique key columns aren't changing (`lock-isolation-and-mvcc.md`).

### Monitor & Diagnose Deadlocks

```sql
-- Deadlock counts per database
SELECT datname, deadlocks FROM pg_stat_database WHERE deadlocks > 0;

-- PG 15–18: enable lock-wait logging to catch contention before it escalates to deadlocks.
-- PG 19+: log_lock_waits is already ON by default; just confirm it.
SHOW log_lock_waits;
ALTER SYSTEM SET log_lock_waits = on;      -- needed only on PG 15–18 (or if disabled)
ALTER SYSTEM SET deadlock_timeout = '1s';  -- also the threshold for lock-wait log lines
SELECT pg_reload_conf();
```

- Each deadlock is logged as `ERROR: deadlock detected` with both statements and pids; `log_lock_waits` adds "still waiting for … Process holding the lock" lines for waits longer than `deadlock_timeout`.
- Raising `deadlock_timeout` does not reduce deadlocks, it only delays detection; fix the ordering.
- PG 19 `pg_stat_lock` shows per-lock-type `waits`/`wait_time` trends cluster-wide.
- For a live pileup (not a deadlock), find the root blocker with the `pg_blocking_pids()` blocking-tree query in `lock-modes-contention.md`.
- Retry `40P01` in the app with jittered backoff; the victim transaction is fully rolled back.

Reference: [Deadlocks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-DEADLOCKS), [log_lock_waits](https://www.postgresql.org/docs/current/runtime-config-logging.html#GUC-LOG-LOCK-WAITS)
