---
title: Keep Transactions Short and Free of External I/O
impact: MEDIUM-HIGH
impactDescription: 3-5x higher concurrency, prevents lock pileups and VACUUM stalls
tags: transactions, locking, contention, outbox, timeouts, performance
---

## Keep Transactions Short and Free of External I/O

Row locks, table locks, and MVCC snapshots are held until `COMMIT` or `ROLLBACK`. Making an HTTP call, rendering a PDF, or waiting on user input inside an open transaction blocks concurrent writers on those rows and prevents `VACUUM` from cleaning dead tuples database-wide.

**Incorrect (external HTTP call inside open transaction):**

```sql
BEGIN;
SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE;  -- row lock + snapshot held!
-- App calls payment gateway over HTTP (500ms–30s)...
-- Every concurrent request touching this order blocks; VACUUM horizon freezes!
UPDATE orders SET status = 'paid' WHERE id = $1;
COMMIT;
```

**Correct (state-machine claim → external I/O outside tx → short final commit):**

```sql
-- 1. Short tx: claim work atomically (or write to a transactional outbox table)
BEGIN;
UPDATE orders
SET status = 'charging', updated_at = now()
WHERE id = $1 AND status = 'pending'
RETURNING id, total_cents;
COMMIT;

-- 2. Call external payment API outside any DB transaction (with idempotency key!)

-- 3. Short tx: record outcome atomically
BEGIN;
UPDATE orders
SET status = 'paid', payment_id = $2, updated_at = now()
WHERE id = $1 AND status = 'charging'
RETURNING *;
COMMIT;
```

*When an event must be emitted reliably to a broker/webhook after a DB write, write it into an **outbox table** inside the same short transaction and let a separate worker publish it asynchronously (`lock-skip-locked.md`).*

### Mandatory Backstop Timeouts

Prefer role-level defaults so every transaction is covered (`conn-idle-timeout.md`):

```sql
ALTER ROLE app_runtime SET lock_timeout = '2s';
ALTER ROLE app_runtime SET statement_timeout = '15s';
ALTER ROLE app_runtime SET transaction_timeout = '30s';   -- PG 17+
```

Override per transaction with `SET LOCAL`, which only works **inside** an explicit transaction block (outside one it emits a WARNING and does nothing):

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';          -- fail fast on lock queues (SQLSTATE 55P03)
SET LOCAL statement_timeout = '15s';    -- bound single query runtime (SQLSTATE 57014)
UPDATE orders SET status = 'paid', payment_id = $2 WHERE id = $1 AND status = 'charging';
COMMIT;
```

`SET LOCAL` is also the only pooler-safe form: a plain `SET` leaks into the next client's transaction under transaction pooling (`conn-pooling.md`). Choosing between `lock_timeout`, `NOWAIT`, and `SKIP LOCKED`: `lock-modes-contention.md`.

Reference: [Transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html)
