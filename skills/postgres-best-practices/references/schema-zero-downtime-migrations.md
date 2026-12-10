---
title: Zero-Downtime Migrations and Lock-Safe DDL
impact: CRITICAL
impactDescription: Prevents production outages caused by DDL lock queues, full table rewrites and migration runners that wrap DDL in one long transaction
tags: migrations, ddl, locking, lock-timeout, zero-downtime, alter-table, expand-contract, flyway, goose, atlas, pgroll, squawk
---

## Zero-Downtime Migrations and Lock-Safe DDL

Most deploy-time Postgres outages are not slow DDL. They are **lock queue amplification**: an `ALTER TABLE` that needs `ACCESS EXCLUSIVE` waits behind one long reader, and every new read and write queues behind the `ALTER`. A 1 ms metadata change becomes a site outage. Bound every lock wait, release strong locks before slow phases and keep ordinary small migrations atomic under the runner.

### 1. The Lock Queue Trap (always `lock_timeout`, transaction-local or dedicated session)

**Incorrect (unbounded lock wait; `SET LOCAL` outside a transaction is a no-op):**

```sql
-- A transaction-local timeout issued here, outside BEGIN, only raises a WARNING and does nothing
ALTER TABLE orders ADD COLUMN coupon_code text;   -- waits forever, queues all traffic
```

**Correct (bounded wait in an explicit transaction, retried by the runner):**

```sql
-- Run DDL as app_migrator on the direct Postgres port (5432), never through a transaction pooler
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
ALTER TABLE orders ADD COLUMN coupon_code text;
COMMIT;
-- On SQLSTATE 55P03 (lock_not_available): back off with jitter and retry (section 6)
```

### 2. Lock Modes of Production DDL

`ALTER TABLE` takes `ACCESS EXCLUSIVE` unless the docs note otherwise. With several subcommands, the strictest lock wins.

| Operation | Lock (on which table) | Blocks | Safe pattern |
|---|---|---|---|
| `CREATE/DROP/REINDEX INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | Other DDL, VACUUM | No tx block; not on partitioned parents directly |
| `CREATE INDEX` (plain) | `SHARE` | All writes | Use `CONCURRENTLY` on live tables |
| `ADD CONSTRAINT ... CHECK/NOT NULL ... NOT VALID` | `ACCESS EXCLUSIVE` (no scan) | Everything, briefly | Own tx + `lock_timeout` |
| `ADD FOREIGN KEY ... NOT VALID` | `SHARE ROW EXCLUSIVE` on child **and** parent | Writes on both | Own tx + `lock_timeout` |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` (+ `ROW SHARE` on FK parent) | Other DDL, VACUUM | **Separate** tx from the `ADD` |
| `ADD/DROP COLUMN`, `SET NOT NULL`, `SET DEFAULT` | `ACCESS EXCLUSIVE` | Everything | Metadata-only forms + `lock_timeout` |
| `ALTER COLUMN TYPE` (rewriting) | `ACCESS EXCLUSIVE` + rewrite | Everything for minutes/hours | Expand-and-contract |
| `ADD COLUMN ... GENERATED ALWAYS AS (...) STORED` / volatile `DEFAULT` | `ACCESS EXCLUSIVE` + rewrite | Everything | Nullable column + trigger + batched backfill |
| `RENAME` table/column/constraint | `ACCESS EXCLUSIVE` | Everything, briefly | Own tx + `lock_timeout`; deploy app tolerant of both names first |
| `ENABLE/DISABLE TRIGGER` | `SHARE ROW EXCLUSIVE` | Writes | Own tx + `lock_timeout` |
| `SET (fillfactor / autovacuum_* / toast.* / parallel_workers)`, `SET STATISTICS` | `SHARE UPDATE EXCLUSIVE` | Other DDL, VACUUM | Safe online |
| `SET (other storage params)`, `SET LOGGED/UNLOGGED` | `ACCESS EXCLUSIVE` (`SET LOGGED` rewrites) | Everything | Maintenance window or new table |
| `CREATE TABLE ... PARTITION OF parent` | `ACCESS EXCLUSIVE` on **parent** | Everything on parent | Use `ATTACH PARTITION` ([schema-partitioning.md](schema-partitioning.md)) |
| `ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` on parent + `ACCESS EXCLUSIVE` on attached table and DEFAULT partition | Other DDL on parent | Pre-validated `CHECK` skips the scan |
| `DETACH PARTITION ... CONCURRENTLY` (PG 14+) | `SHARE UPDATE EXCLUSIVE` on parent and partition, then `ACCESS EXCLUSIVE` on partition | Other DDL | No tx block; not allowed with a DEFAULT partition |
| `VACUUM FULL`, `CLUSTER`, `REPACK` | `ACCESS EXCLUSIVE` + rewrite | Everything | `REPACK (CONCURRENTLY)` on PG 19 |
| `REPACK (CONCURRENTLY)` (PG 19) | `SHARE UPDATE EXCLUSIVE`, brief `ACCESS EXCLUSIVE` at swap | Other DDL | No tx block; needs PK/replica identity; not MVCC-safe for old snapshots |

### 3. Transactional vs Non-Transactional DDL

Most Postgres DDL is transactional (rolls back cleanly), which is why per-step `BEGIN ... COMMIT` works. These **cannot run inside a transaction block** (or a multi-statement query string, which is one implicit transaction):

- `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `REINDEX ... CONCURRENTLY`, `REINDEX DATABASE/SYSTEM`
- `VACUUM` (any form), `REPACK (CONCURRENTLY)` (PG 19), `CLUSTER` without a table name
- `ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY`
- `CREATE/DROP DATABASE`, `CREATE/DROP TABLESPACE`, `ALTER SYSTEM`
- `CREATE SUBSCRIPTION` that creates a slot, `DROP SUBSCRIPTION` that drops one

Special cases:

- `ALTER TYPE ... ADD VALUE` runs in a tx block, but the new label is unusable until that transaction commits.
- `nextval()` / identity increments are never rolled back (gaps are normal).
- A failed `CREATE INDEX CONCURRENTLY` leaves an `INVALID` index that still costs writes: drop it with `DROP INDEX CONCURRENTLY` and retry ([query-index-maintenance-hot.md](query-index-maintenance-hot.md)). CIC also waits for every transaction older than its start, so one idle-in-transaction session stalls it.

### 4. Safe Recipes for Common Changes

#### Column defaults and type changes: metadata-only vs rewrite

| Metadata-only (fast; still needs `lock_timeout`) | Full rewrite under `ACCESS EXCLUSIVE` (use expand-and-contract) |
|---|---|
| `ADD COLUMN` nullable, no default | `ADD COLUMN ... DEFAULT gen_random_uuid()` / `uuidv7()` / `random()` / `clock_timestamp()` (volatile) |
| `ADD COLUMN ... DEFAULT 0` / `'pending'` / `now()` (non-volatile, evaluated once; PG 11+) | `ADD COLUMN ... GENERATED ALWAYS AS (...) STORED` |
| `varchar(50)` → `varchar(200)` or `text` | `integer` → `bigint`, `text` → `uuid` |
| `numeric(10,2)` → `numeric(12,2)` (same scale) | Changing `numeric` scale |
| `timestamp` → `timestamptz` **only if** session `TimeZone = 'UTC'` (verify on a copy first) | `timestamp` → `timestamptz` under any other `TimeZone` |

Volatile default on a big table: add the column nullable with no default, `SET DEFAULT` for new rows, backfill in batches, then add `NOT NULL` (below).

Use a separate transaction for each validation, with its own lock wait and a scan budget sized for the table. The examples allow 15 minutes for the scan. With Goose, put the validation and both `SET LOCAL` statements in a separate ordinary Up migration and let Goose supply its transaction boundaries.

#### `NOT NULL` without a blocking scan

Never put `ADD ... NOT VALID` and `VALIDATE CONSTRAINT` in the same transaction (or a runner's file-wide transaction): the `ACCESS EXCLUSIVE` from the `ADD` is then held through the whole validation scan.

```sql
-- PG 18+: NOT NULL ... NOT VALID
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_email_not_null NOT NULL email NOT VALID;
COMMIT;
-- Separate transaction: scans under SHARE UPDATE EXCLUSIVE, writes keep flowing
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE orders VALIDATE CONSTRAINT orders_email_not_null;
COMMIT;

-- PG 15-17: CHECK workaround (SET NOT NULL skips its scan when a valid CHECK proves it)
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_email_nn_chk CHECK (email IS NOT NULL) NOT VALID;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE orders VALIDATE CONSTRAINT orders_email_nn_chk;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ALTER COLUMN email SET NOT NULL;
ALTER TABLE orders DROP CONSTRAINT orders_email_nn_chk;
COMMIT;
```

Rollback: `ALTER TABLE orders DROP CONSTRAINT ...` / `ALTER COLUMN email DROP NOT NULL` (each in its own `lock_timeout` tx).

#### `UNIQUE` / `PRIMARY KEY` online

```sql
-- Step 1: outside any transaction block
CREATE UNIQUE INDEX CONCURRENTLY users_email_uidx ON users (email);

-- Step 2: attach instantly
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE users ADD CONSTRAINT users_email_unique UNIQUE USING INDEX users_email_uidx;
COMMIT;
-- PRIMARY KEY USING INDEX: make the columns NOT NULL first (recipe above),
-- otherwise the ADD scans the table under ACCESS EXCLUSIVE.
```

#### `FOREIGN KEY` online

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders
  ADD CONSTRAINT orders_customer_fk
  FOREIGN KEY (customer_id) REFERENCES customers (id) NOT VALID;
COMMIT;

```

Validate in a separate transaction. This takes SHARE UPDATE EXCLUSIVE on orders and ROW SHARE on customers.

<!-- recipe: validate-fk -->
```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE orders VALIDATE CONSTRAINT orders_customer_fk;
COMMIT;
```

### 5. Expand-and-Contract for Breaking Changes

For renames, splits and rewriting type changes (`int` → `bigint`):

1. **Expand:** add the new column (`id_v2 bigint`) plus a trigger or app dual-write.
2. **Backfill:** small batches (1k-10k rows per tx, `SET LOCAL statement_timeout` inside each `BEGIN`), pausing for autovacuum and replica lag ([online-backfills.md](online-backfills.md)).
3. **Validate and index:** `CONCURRENTLY` indexes, `NOT VALID` → `VALIDATE` constraints.
4. **Cut over:** switch reads/writes in an app deploy; rename only if needed, under `lock_timeout`.
5. **Contract:** drop the old trigger, constraints and column in a later deploy, after the rollback window.

### 6. Choose the transaction mode per migration

Most runners wrap each file in one transaction. That protects transactional DDL and its history row together. Use separate atomic files for ADD and VALIDATE. When Goose owns the transaction omit literal BEGIN/COMMIT: use SET LOCAL and the DDL in the Up section. Apply NO TRANSACTION only to a file requiring top-level execution, for example one concurrent index build. Bound its waits with connection startup options on a dedicated connection.

| Tool | Disable per-file transaction | Notes |
|---|---|---|
| Flyway | Script config `V42__idx.sql.conf` containing `executeInTransaction=false` | Keep one non-tx statement per script |
| Goose | First line `-- +goose NO TRANSACTION` | |
| Atlas | File directive `-- atlas:txmode none` | `atlas migrate lint` flags destructive and locking changes |
| pgroll | Not needed: expand/contract with versioned schema views (`start` → `complete` / `rollback`) | Requires Postgres 14+ |
| Sqitch | Remove `BEGIN;`/`COMMIT;` from that change's deploy script | Scripts own their transactions |
| Rails | `disable_ddl_transaction!` in the migration class | `add_index ..., algorithm: :concurrently` |
| Django | `atomic = False` on the `Migration` class | `AddIndexConcurrently` (`django.contrib.postgres.operations`) |
| golang-migrate / raw `psql -c` | One `CONCURRENTLY` statement per file/string | A multi-statement string is one implicit transaction |

**Lint in CI:** run `squawk` on every migration file. It flags non-concurrent index builds, missing `lock_timeout`, volatile defaults, `NOT NULL` adds and similar lock hazards before they reach production.

A standalone Goose Up file for an online build:

<!-- recipe: goose-history -->
```sql
-- +goose NO TRANSACTION
-- +goose Up
CREATE INDEX CONCURRENTLY invoices_status_idx ON invoices(status);
```

**Failure and recovery.** In an atomic Goose migration, an error rolls back both DDL and version. Inspect the actual PostgreSQL error from the runner. Retry the whole migration only on a confirmed 55P03 lock failure and confirmed rollback, with jitter, a small attempt limit and an overall deadline. Propagate every other error. A disconnected COMMIT has an unknown outcome: reconnect to the same target and inspect history and postconditions first.

In NO TRANSACTION mode, an invalid index or even a fully valid one can exist without a successful history row. Inspect the exact index definition, readiness, validity, dependencies and migration version. An unexpected definition stops the rollout. For a known orphaned build, repair under the runner's exclusive target lock, then rerun the original migration and verify the history row. Never blindly stamp the ledger. Keep applied migrations immutable. Choose compatible app rollback, a forward repair, compensation or rehearsed restore plus reconciliation according to project policy. Supply a Down only when permitted and its effects are reversible.

Reference: [ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html), [Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html), [CREATE INDEX](https://www.postgresql.org/docs/current/sql-createindex.html), [REPACK](https://www.postgresql.org/docs/current/sql-repack.html)
