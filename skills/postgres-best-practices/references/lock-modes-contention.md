---
title: Lock Modes, Conflict Matrices, Optimistic Concurrency, and Diagnosing Contention
impact: HIGH
impactDescription: Predicts which statements block each other, picks NOWAIT/SKIP LOCKED/lock_timeout/CAS correctly, and finds the root blocker in minutes
tags: locks, lock-modes, conflict-matrix, row-locks, nowait, optimistic-locking, xmin, wait-events, pg-blocking-pids, pg-stat-lock, max-locks-per-transaction
---

## Lock Modes, Conflict Matrices, Optimistic Concurrency, and Diagnosing Contention

Most "Postgres is slow" incidents on write-heavy systems are queues, not slow queries: one session holds a lock and everyone behind it waits. A lock request also waits behind *queued* requests, so one `ALTER TABLE` waiting for ACCESS EXCLUSIVE blocks every later `SELECT` on that table. You need to know which modes conflict, how to fail fast, and how to find the session at the root of the queue.

### ACID in one line each

| Property | Postgres mechanism |
|---|---|
| Atomicity | Commit status in `pg_xact` + WAL; aborted row versions are simply invisible |
| Consistency | Constraints (incl. `DEFERRABLE`), FKs, triggers, checked at statement or commit time |
| Isolation | MVCC snapshots + heavyweight/row locks + SSI predicate locks (`lock-isolation-and-mvcc.md`) |
| Durability | WAL flushed at commit; weakened by `synchronous_commit = off` (`monitor-modern-postgres-tuning.md`) |

Internals of tuple visibility: `internals-storage-mvcc.md`.

### 1. Table-level lock modes (8)

| # | Mode | Typical commands |
|---|---|---|
| 1 | ACCESS SHARE | `SELECT` |
| 2 | ROW SHARE | `SELECT … FOR UPDATE / NO KEY UPDATE / SHARE / KEY SHARE` |
| 3 | ROW EXCLUSIVE | `INSERT`, `UPDATE`, `DELETE`, `MERGE` |
| 4 | SHARE UPDATE EXCLUSIVE | `VACUUM` (not FULL), `ANALYZE`, `CREATE/REINDEX … CONCURRENTLY`, `CREATE STATISTICS`, `ALTER TABLE … VALIDATE CONSTRAINT`, `ATTACH PARTITION` (parent), `REPACK (CONCURRENTLY)` bulk phase (PG 19) |
| 5 | SHARE | `CREATE INDEX` (non-concurrent) |
| 6 | SHARE ROW EXCLUSIVE | `CREATE TRIGGER`, `ALTER TABLE … ADD FOREIGN KEY` (both tables) |
| 7 | EXCLUSIVE | `REFRESH MATERIALIZED VIEW CONCURRENTLY` |
| 8 | ACCESS EXCLUSIVE | `DROP`, `TRUNCATE`, `REINDEX` (plain), `VACUUM FULL`, `CLUSTER`, `REPACK` (plain), `REFRESH MATERIALIZED VIEW`, most `ALTER TABLE` forms, `LOCK TABLE` default |

Conflict matrix (X = the requested mode waits for the held mode):

| Requested ↓ / Held → | AS | RS | RE | SUE | S | SRE | E | AE |
|---|---|---|---|---|---|---|---|---|
| ACCESS SHARE | | | | | | | | X |
| ROW SHARE | | | | | | | X | X |
| ROW EXCLUSIVE | | | | | X | X | X | X |
| SHARE UPDATE EXCLUSIVE | | | | X | X | X | X | X |
| SHARE | | | X | X | | X | X | X |
| SHARE ROW EXCLUSIVE | | | X | X | X | X | X | X |
| EXCLUSIVE | | X | X | X | X | X | X | X |
| ACCESS EXCLUSIVE | X | X | X | X | X | X | X | X |

Read it as: plain `SELECT` only conflicts with ACCESS EXCLUSIVE; two `VACUUM`s on one table conflict with each other (SUE self-conflicts); `CREATE INDEX` blocks writers but not readers. A transaction never conflicts with its own locks. Locks are released only at transaction end. Lock-safe DDL recipes: `schema-zero-downtime-migrations.md`.

### 2. Row-level locks

| Requested ↓ / Held → | FOR KEY SHARE | FOR SHARE | FOR NO KEY UPDATE | FOR UPDATE |
|---|---|---|---|---|
| FOR KEY SHARE | | | | X |
| FOR SHARE | | | X | X |
| FOR NO KEY UPDATE | | X | X | X |
| FOR UPDATE | X | X | X | X |

- `UPDATE` of non-key columns takes FOR NO KEY UPDATE; `DELETE` or an `UPDATE` that changes a unique-indexed (key) column takes FOR UPDATE.
- FK checks on child writes take FOR KEY SHARE on the parent row, so parent `FOR UPDATE` blocks child inserts and `FOR NO KEY UPDATE` does not (`lock-isolation-and-mvcc.md`).
- Row locks live in the tuple header (multiple lockers → a MultiXact), not in the shared lock table, so locking a million rows does not exhaust `max_locks_per_transaction`. A session waiting on a row usually shows `wait_event = 'transactionid'` (it waits for the holder's transaction to end) or `'tuple'`.

### 3. Fail fast: `NOWAIT` vs `SKIP LOCKED` vs `lock_timeout`

| Tool | Behavior | Use for |
|---|---|---|
| `FOR UPDATE NOWAIT` / `LOCK TABLE … NOWAIT` | Error `55P03` immediately if the lock is taken | Interactive "someone else is editing" UX |
| `FOR UPDATE SKIP LOCKED` | Silently skips locked rows (inconsistent view by design) | Queues and work distribution (`lock-skip-locked.md`) |
| `lock_timeout` | Waits up to N, then error `55P03`; applies to every lock wait in the statement | DDL in migrations, OLTP backstop |

In `SELECT … FOR UPDATE`, `NOWAIT` and `SKIP LOCKED` apply to row locks only. The table-level ROW SHARE lock is still requested normally, so a queued ACCESS EXCLUSIVE still blocks them. `log_lock_failures` (PG 18+, default off) logs `NOWAIT` failures.

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN note text;   -- ACCESS EXCLUSIVE; 55P03 after 2 s instead of a pileup
COMMIT;
-- Rollback: ALTER TABLE orders DROP COLUMN note;  (same lock_timeout pattern)
```

### 4. Optimistic vs pessimistic concurrency

Pessimistic (`SELECT … FOR NO KEY UPDATE`, then `UPDATE`, same short tx) suits hot rows with frequent conflicts. Optimistic suits user edits that span HTTP requests: hold **no** lock while the user thinks, detect the conflict at write time.

**Incorrect (lost update: last writer silently wins):**

```sql
-- Both users loaded version 7 of the row 5 minutes ago
UPDATE documents SET body = $2 WHERE id = $1;
```

**Correct (compare-and-swap on a `version` column):**

```sql
-- One-time DDL: ACCESS EXCLUSIVE, metadata-only (constant default). Rollback: DROP COLUMN version.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE documents ADD COLUMN version integer NOT NULL DEFAULT 0;
COMMIT;

UPDATE documents
SET body = $2, version = version + 1
WHERE id = $1 AND version = $3          -- $3 = version the client read
RETURNING version;
-- 0 rows ⇒ someone else won: reload and retry, or return HTTP 409 Conflict.
```

`xmin` as an implicit version (`WHERE id = $1 AND xmin = $2::xid`) works without a column, with caveats:

- It changes on **every** update, including no-op `UPDATE … SET x = x`, and is shared by all rows written in one transaction (fine for per-row CAS).
- It is a 32-bit `xid` that wraps: compare for equality only, never order by it.
- It is not preserved by dump/restore or logical replication; never persist it as a long-term token.
- An explicit `version` column is clearer, portable across replicas, and survives migrations; prefer it.

### 5. Kinds of locks and reading wait events

| Kind | Protects | Visible as | Deadlock detection |
|---|---|---|---|
| Heavyweight lock | Tables, rows (via xid), advisory keys, relation extension | `pg_locks`; `wait_event_type = 'Lock'` (`relation`, `tuple`, `transactionid`, `advisory`, `extend`) | Yes |
| LWLock | Shared-memory structures | `LWLock` (`WALWrite`, `WALInsert`, `LockManager`, `BufferMapping`, `SubtransSLRU`) | No (held briefly) |
| Buffer content lock / pin | One 8 KB page | PG ≤18: `LWLock:BufferContent`, `BufferPin:BufferPin`. PG 19: type `Buffer` with `BufferShared`/`BufferExclusive`/`BufferShareExclusive`/`BufferCleanup` | No |
| Spinlock | Tiny critical sections | Not reported; shows up as CPU | No |

Other types: `IO` (`DataFileRead`: working set exceeds RAM), `IPC` (`SyncRep`: waiting for a synchronous standby), `Client` (`ClientRead`: app is slow to send). PG 19 renamed the buffer wait events; update dashboards that filter on `BufferPin` or `BufferContent`.

```sql
SELECT wait_event_type, wait_event, count(*)
FROM pg_stat_activity
WHERE state = 'active' AND wait_event IS NOT NULL
GROUP BY 1, 2 ORDER BY 3 DESC;
```

Signals: many `Lock:relation` → DDL or `LOCK TABLE` queue; `Lock:transactionid` → hot rows; `LWLock:WALWrite` → commit-bound, slow WAL disk; `LWLock:LockManager` → too many relations per query (partitions, indexes).

### 6. Find the root blocker (blocking tree)

```sql
WITH RECURSIVE blocked AS (
  SELECT pid, pg_blocking_pids(pid) AS blockers
  FROM pg_stat_activity
  WHERE cardinality(pg_blocking_pids(pid)) > 0
), tree AS (
  SELECT DISTINCT b AS pid, 0 AS depth, ARRAY[b] AS path   -- roots: blockers not themselves blocked
  FROM blocked, unnest(blockers) AS b
  WHERE b NOT IN (SELECT pid FROM blocked)
  UNION ALL
  SELECT bl.pid, t.depth + 1, t.path || bl.pid
  FROM tree t JOIN blocked bl ON t.pid = ANY (bl.blockers)
  WHERE bl.pid <> ALL (t.path)                              -- cycle guard
)
SELECT repeat('  ', t.depth) || t.pid AS pid_tree,
       a.usename, a.state, a.wait_event_type, a.wait_event,
       now() - a.xact_start AS xact_age, left(a.query, 80) AS query
FROM tree t LEFT JOIN pg_stat_activity a ON a.pid = t.pid
ORDER BY t.path;
```

- The depth-0 rows are the root blockers. Usually `idle in transaction` or a long migration. A pid of `0` means a prepared transaction (`pg_prepared_xacts`).
- `pg_blocking_pids()` takes the lock manager's shared state briefly; run it during incidents, not every second from a dashboard.
- Which object is awaited: `SELECT pid, locktype, mode, relation::regclass, waitstart FROM pg_locks WHERE NOT granted;`
- Resolve: `pg_cancel_backend(pid)` (graceful query cancel) before `pg_terminate_backend(pid)` (kill session) — always verify `pid != pg_backend_pid()`. Then fix the cause with timeouts (`conn-idle-timeout.md`).

### 7. Lock table sizing, PG 19 stats, and logging

- The shared lock table holds about `max_locks_per_transaction × (max_connections + max_prepared_transactions)` locked objects. Queries over many partitions/indexes, or `pg_dump` of many tables, fail with `out of shared memory` + "increase max_locks_per_transaction". Server restart required.
- **PG 19:** default raised from 64 to 128, and lock size allocation changed, so "settings must now be doubled to match their capacity in previous releases". A tuned `256` on PG 18 should become `512` on PG 19.
- **PG 19 `pg_stat_lock`:** one row per lock type with `waits`, `wait_time` (ms), `fastpath_exceeded`, `stats_reset`. Waits count only when acquired after waiting longer than `deadlock_timeout`. A growing `fastpath_exceeded` is a sign to raise `max_locks_per_transaction`. Reset with `pg_stat_reset_shared('lock')`.

```sql
SELECT locktype, waits, round(wait_time) AS wait_ms, fastpath_exceeded
FROM pg_stat_lock ORDER BY wait_time DESC;   -- PG 19+
```

- **`log_lock_waits` is on by default in PG 19** (off before): every wait longer than `deadlock_timeout` (default 1 s) is logged with holder and waiter pids. On PG 15–18 enable it explicitly (`lock-deadlock-prevention.md`).

### 8. Long reports without blocking or retries: `READ ONLY DEFERRABLE`

Under `SERIALIZABLE`, a long read-only report can still be cancelled with `40001` or cause writers to fail. `DEFERRABLE` waits once for a safe snapshot, then runs with no SSI overhead and no serialization failures:

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE;
SELECT region, sum(amount_cents) FROM payments GROUP BY region;
COMMIT;
```

It still holds a snapshot for its duration (blocks VACUUM cleanup), so run it as `analytics_ro` with a `statement_timeout`, or on a replica with `REPEATABLE READ` (SERIALIZABLE is not available on hot standbys).

### Pitfalls

- `LOCK TABLE t;` with no mode takes ACCESS EXCLUSIVE.
- Explicit `LOCK TABLE … IN SHARE MODE` followed by a write deadlocks with a peer doing the same; use SHARE ROW EXCLUSIVE, or take the strongest mode first.
- Retrying `55P03`/`40001`/`40P01` without jittered backoff turns a short queue into a thundering herd.
- Killing the waiting session instead of the root blocker frees nothing.

Reference: [Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html), [LOCK](https://www.postgresql.org/docs/current/sql-lock.html), [Wait Events](https://www.postgresql.org/docs/current/monitoring-stats.html#WAIT-EVENT-TABLE), [pg_stat_lock](https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-LOCK-VIEW), [pg_blocking_pids](https://www.postgresql.org/docs/current/functions-info.html), [Lock Management GUCs](https://www.postgresql.org/docs/current/runtime-config-locks.html)
