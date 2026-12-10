---
title: Transaction Isolation, MVCC, Row Lock Modes, and Subtransactions
impact: HIGH
impactDescription: Prevents lost updates, write skew, FK lock contention, and cluster-wide SLRU stalls
tags: mvcc, isolation, serializable, repeatable-read, for-no-key-update, subtransactions, savepoint
---

## Transaction Isolation, MVCC, Row Lock Modes, and Subtransactions

PostgreSQL's MVCC prevents readers from blocking writers and writers from blocking readers, but misunderstanding isolation guarantees, row lock strength, or subtransactions causes silent data corruption or severe latency cliffs.

### 1. Choose the Right Isolation Level

| Isolation Level | Snapshot Scope | Prevented Anomalies | Still Possible |
|-----------------|----------------|---------------------|----------------|
| `READ COMMITTED` *(default)* | Fresh snapshot **per statement** | Dirty reads | Non-repeatable reads, phantom reads, lost updates (read-modify-write), read skew across statements. |
| `REPEATABLE READ` | One snapshot for the **entire transaction** | Dirty, non-repeatable, phantom reads, lost updates (raises `40001` on concurrent update of same row) | **Write skew** (two transactions read overlapping sets and update *disjoint* rows, breaking a cross-row invariant). |
| `SERIALIZABLE` (SSI) | Transaction snapshot + predicate locks (`SIReadLock`) | All anomalies, including write skew | Raises `SQLSTATE 40001` (`serialization_failure`) — **application MUST implement a bounded retry loop**. |

**Rules & Subtle Traps:**
- **`READ COMMITTED` lost updates & `UPDATE` re-evaluation (EvalPlanQual):** Reading a value (`SELECT balance ...`) and writing a computed result (`UPDATE ... SET balance = 1000 - 200`) silently drops concurrent updates. Fix via: (1) atomic SQL (`SET balance = balance - 200`), (2) `SELECT ... FOR NO KEY UPDATE` before computing, or (3) `REPEATABLE READ`/`SERIALIZABLE`. Also note: when a `READ COMMITTED` `UPDATE`/`DELETE` blocks on a row locked by another transaction, once the lock releases Postgres **re-evaluates `WHERE` against the newly committed row** — if the row no longer matches (e.g., `status` changed from `'pending'` to `'processing'`), it silently skips the row (`UPDATE 0`).
- **Multi-row invariants & mixing isolation levels:** For multi-row invariants where two transactions modify disjoint rows (e.g., "at least one doctor on call", "sum of allocations ≤ budget"), use `SERIALIZABLE` with a `40001` retry loop — or lock a shared parent aggregate row (`SELECT 1 FROM budgets WHERE id = $1 FOR NO KEY UPDATE`). **Never mix isolation levels on the same invariant:** if Tx A runs `SERIALIZABLE` while Tx B runs `READ COMMITTED`, SSI cannot guarantee serializable outcomes; **every participating transaction** must run `SERIALIZABLE`.
- **Long snapshots:** Never leave `REPEATABLE READ` / `SERIALIZABLE` transactions open across slow external calls; long-lived snapshots block `VACUUM` globally, hold SSI predicate-lock memory, and raise conflict rates.

### 1b. Production Retry Pattern for `40001` (`serialization_failure`) & `40P01` (`deadlock_detected`)

Serialization failures (`40001`) under `REPEATABLE READ`/`SERIALIZABLE` and deadlocks (`40P01`) are normal concurrency signals, not bugs — applications must retry cleanly:

1. **Retry the entire top-level transaction** (never just the failed statement, and never a `SAVEPOINT` inside an open transaction).
2. **Re-run all reads and business logic** inside the retry loop — inputs read before the conflict may now be stale.
3. **Bound attempts with jittered exponential backoff** (e.g., max 5 retries, `delay = min(max_delay, base * 2^attempt)` with random jitter) and log retry rates / exhaustion.
4. **Emit zero external side effects before `COMMIT`** — HTTP calls, emails, or broker messages sent pre-commit will duplicate on retry (use a transactional outbox instead, `lock-short-transactions.md`).
5. **PL/pgSQL `EXCEPTION` blocks CANNOT retry a top-level `REPEATABLE READ`/`SERIALIZABLE` transaction:** catching `serialization_failure` in PL/pgSQL rolls back only the subtransaction, keeping the *same* stale top-level snapshot — and SSI failures can fire at `COMMIT`, outside the block. Encapsulate SQL in a `PROCEDURE` if helpful, but always own the top-level transaction and retry loop in the application client.

### 2. Use `FOR NO KEY UPDATE` Instead of `FOR UPDATE` When Keys Don't Change

**Subtle high-impact pitfall:** `SELECT ... FOR UPDATE` blocks concurrent `INSERT`/`UPDATE` on **child tables** referencing this row via a foreign key (because child writes acquire `FOR KEY SHARE` on the parent row).

```sql
-- Blocks concurrent INSERT INTO orders (customer_id) VALUES (42)!
SELECT * FROM customers WHERE id = 42 FOR UPDATE;

-- Correct when updating non-key columns (name, balance, status):
-- Still prevents concurrent updates/deletes to customer 42,
-- WITHOUT blocking new orders referencing customer 42!
SELECT * FROM customers WHERE id = 42 FOR NO KEY UPDATE;
```

Use `FOR UPDATE` only when you are going to `DELETE` the row or modify columns referenced by a unique/primary key. Complete row-lock conflict matrix: `lock-modes-contention.md`.

### 3. Avoid Excessive Subtransactions (`SAVEPOINT` / PL/pgSQL `EXCEPTION`)

Every `SAVEPOINT` (or PL/pgSQL `BEGIN ... EXCEPTION` block, or Django `transaction.atomic()` nested inside another transaction) allocates a subtransaction ID (subXID). Each backend caches at most **64 subXIDs** in its fast snapshot array (`PGPROC_MAX_CACHED_SUBXIDS`).

**The Subtrans SLRU Cliff:**
- Once a single session overflows 64 subtransactions *while* another long-running transaction or replica snapshot is open, PostgreSQL falls back to the shared `pg_subtrans` SLRU cache.
- Heavy concurrent visibility checks thrash `SubtransSLRU` locks, causing **sudden, cluster-wide CPU/latency collapse** affecting completely unrelated queries.

**Incorrect (SAVEPOINT per row in a loop):**

```sql
-- Inside a PL/pgSQL loop over 10,000 rows:
FOR rec IN SELECT * FROM staging LOOP
  BEGIN
    INSERT INTO target VALUES (rec.*);
  EXCEPTION WHEN unique_violation THEN
    -- Every loop iteration creates a subtransaction -> overflows 64!
  END;
END LOOP;
```

**Correct (set-based `ON CONFLICT` — zero subtransactions):**

```sql
INSERT INTO target SELECT * FROM staging
ON CONFLICT (id) DO NOTHING;
```

**Detect and mitigate:**

```sql
-- Sessions whose subtransaction cache overflowed (PG 16+)
SELECT pg_stat_get_backend_pid(b) AS pid, s.subxact_count, s.subxact_overflowed
FROM pg_stat_get_backend_idset() AS b,
     LATERAL pg_stat_get_backend_subxact(b) AS s
WHERE s.subxact_overflowed;

-- SLRU pressure: rising blks_read for 'subtransaction' = cache misses
SELECT name, blks_hit, blks_read FROM pg_stat_slru WHERE name = 'subtransaction';
```

Wait events `LWLock:SubtransSLRU` / `LWLock:SubtransBuffer` in `pg_stat_activity` confirm the cliff. **PG 17+** makes the SLRU caches configurable: `subtransaction_buffers`, `transaction_buffers`, `multixact_offset_buffers`, `multixact_member_buffers`, `notify_buffers`, `serializable_buffers`, `commit_timestamp_buffers` (server restart; `subtransaction_buffers`/`transaction_buffers` default to `shared_buffers/512`, 16 to 1024 blocks). A larger `subtransaction_buffers` softens the cliff; it is a **mitigation, not a fix**. Remove per-row savepoints and close long-running transactions.

### 4. Bound Transaction Lifetimes (PG 17+ `transaction_timeout`)

- `statement_timeout` bounds a single SQL statement.
- `idle_in_transaction_session_timeout` bounds idle pauses inside a transaction.
- **`transaction_timeout` (PG 17+)** bounds the **total wall-clock lifetime** of any transaction — even if the client keeps sending fast statements in a loop. Set it conservatively on OLTP roles (`ALTER ROLE app_login IN DATABASE mydb SET transaction_timeout = '30s';`) while allowing higher values on the migration login (`deploy_login`), and see `conn-idle-timeout.md` for the full layered set.

Full table/row lock conflict matrices, `NOWAIT`, optimistic `version` CAS, `READ ONLY DEFERRABLE` reports, and the blocking-tree query: `lock-modes-contention.md`.

Reference: [Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html), [Explicit Locking — Row-Level Locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS)
