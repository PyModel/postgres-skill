---
title: Add Constraints Safely, Idempotently, and With the Right Timing
impact: HIGH
impactDescription: Prevents migration re-run errors, table-locking scans during constraint creation, and surprise commit-time failures
tags: constraints, migrations, schema, alter-table, not-valid, nulls-not-distinct, idempotency, deferrable, set-constraints, not-enforced
---

## Add Constraints Safely, Idempotently, and With the Right Timing

PostgreSQL has no `ADD CONSTRAINT IF NOT EXISTS` syntax, and naive `ALTER TABLE ... ADD CONSTRAINT` takes an `ACCESS EXCLUSIVE` lock while scanning the entire table. Combine **idempotency**, **`lock_timeout` inside an explicit transaction**, and **two-step lock-safe validation**.

> `SET LOCAL` only works inside a transaction block (`BEGIN ... COMMIT` or a `DO` block). Outside one it emits a WARNING and does nothing, so the DDL waits for its lock forever while queueing every other query behind it.

### 1. Unique Constraints Without Blocking Writes

**Incorrect (syntax error or long `ACCESS EXCLUSIVE` lock during index build):**

```sql
-- Syntax error (SQLSTATE 42601):
ALTER TABLE public.profiles ADD CONSTRAINT IF NOT EXISTS profiles_email_unique UNIQUE (email);

-- Valid syntax, but blocks ALL reads and writes for the entire index build!
ALTER TABLE public.profiles ADD CONSTRAINT profiles_email_unique UNIQUE (email);
```

**Online build and attach.** Serialize migrations for this table. This recipe expects a plain heap and a text email column with default collation and default B-tree ordering. Run with a bounded session lock timeout on a dedicated direct connection. A same-name invalid, partial, differently ordered or differently defined index requires inspection. Check dependencies and duplicate data before an authorized rebuild. If attachment fails after a successful build, retain the valid index and retry attachment.

<!-- recipe: unique-email -->
```sql
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS profiles_email_unique ON public.profiles (email);

DO $$
DECLARE idx oid := to_regclass('public.profiles_email_unique');
BEGIN
  SET LOCAL lock_timeout = '2s';
  IF NOT EXISTS (
    SELECT FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'email'
    JOIN pg_opclass op ON op.oid = i.indclass[0]
    WHERE i.indexrelid = idx AND i.indrelid = 'public.profiles'::regclass
      AND am.amname = 'btree' AND op.opcdefault AND op.opcintype = 'text'::regtype
      AND i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready
      AND NOT i.indnullsnotdistinct AND i.indnatts = 1 AND i.indnkeyatts = 1
      AND i.indkey[0] = a.attnum AND i.indoption[0] = 0 AND i.indcollation[0] = a.attcollation
      AND i.indpred IS NULL AND i.indexprs IS NULL
  ) THEN RAISE EXCEPTION 'Inspect existing profiles_email_unique before proceeding'; END IF;
  IF NOT EXISTS (
    SELECT FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass
    AND conname = 'profiles_email_unique' AND contype = 'u' AND conindid = idx
    AND NOT condeferrable AND convalidated
  ) THEN
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_email_unique
      UNIQUE USING INDEX profiles_email_unique;
  END IF;
END $$;
```

*Always filter `pg_constraint` by BOTH `conname` AND `conrelid` — constraint names are only unique per table, not per database.*

### 2. `CHECK`, `FOREIGN KEY`, and `NOT NULL` Constraints With `NOT VALID`

Split constraint creation (brief `ACCESS EXCLUSIVE` for CHECK/NOT NULL, `SHARE ROW EXCLUSIVE` for FK) from historical validation (`SHARE UPDATE EXCLUSIVE`, allowing concurrent reads and writes):

```sql
-- Transaction 1: add NOT VALID with a bounded lock wait (metadata only)
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.orders
  ADD CONSTRAINT orders_total_positive CHECK (total_cents > 0) NOT VALID;
COMMIT;

-- Transaction 2 (separate!): scan existing rows without blocking writes
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_total_positive;
COMMIT;
-- Rollback: ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_total_positive;
```

> **Never put `ADD ... NOT VALID` and `VALIDATE` in the same transaction.** The `ACCESS EXCLUSIVE` lock from the `ADD` is held until commit, so the validation scan runs while every read and write waits. Migration runners that wrap each file in one transaction (Flyway, Rails, Django, Alembic defaults) do exactly this: put `VALIDATE` in its own migration file (`schema-zero-downtime-migrations.md`).

```sql
-- NOT NULL on a large existing table — PostgreSQL 18+ (NOT NULL can be NOT VALID):
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.orders
  ADD CONSTRAINT orders_email_not_null NOT NULL email NOT VALID;
COMMIT;
-- Separate transaction:
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_email_not_null;
COMMIT;
```

```sql
-- NOT NULL on PostgreSQL 15–17 (CHECK trick — SET NOT NULL skips its scan when a valid CHECK proves it):
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.orders ADD CONSTRAINT orders_email_nn CHECK (email IS NOT NULL) NOT VALID;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_email_nn;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.orders ALTER COLUMN email SET NOT NULL;       -- no full scan
ALTER TABLE public.orders DROP CONSTRAINT orders_email_nn;
COMMIT;
```

*(See `schema-zero-downtime-migrations.md` for the full lock-mode table and FK `NOT VALID` patterns.)*

### 3. Nullable Uniqueness (`NULLS NOT DISTINCT`, PG 15+)

By default two `NULL`s are distinct, so `UNIQUE (user_id, deleted_at)` allows duplicate active rows with `deleted_at IS NULL`.

**Incorrect on a live table (builds the index under `ACCESS EXCLUSIVE`):**

```sql
ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_user_active_unique UNIQUE NULLS NOT DISTINCT (user_id, deleted_at);
```

**Correct (online build, then attach):**

```sql
CREATE UNIQUE INDEX CONCURRENTLY sessions_user_active_uidx
  ON public.sessions (user_id, deleted_at) NULLS NOT DISTINCT;   -- outside a transaction

BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_user_active_unique UNIQUE USING INDEX sessions_user_active_uidx;
COMMIT;

-- All versions alternative: partial unique index (cannot back a constraint, but can be an
-- ON CONFLICT arbiter if the statement repeats the WHERE clause)
CREATE UNIQUE INDEX CONCURRENTLY sessions_user_live_uidx
  ON public.sessions (user_id) WHERE deleted_at IS NULL;
```

### 4. Deferrable Constraints and `SET CONSTRAINTS`

Only `UNIQUE`, `PRIMARY KEY`, `EXCLUDE`, and `FOREIGN KEY` accept `DEFERRABLE`; **`NOT NULL` and `CHECK` are never deferrable**.

| Declaration | Checked |
|-------------|---------|
| `NOT DEFERRABLE` (default) | Immediately (unique: per row; FK `NO ACTION`: end of statement) |
| `DEFERRABLE INITIALLY IMMEDIATE` | End of each statement, unless `SET CONSTRAINTS ... DEFERRED` in this tx |
| `DEFERRABLE INITIALLY DEFERRED` | At `COMMIT`, unless `SET CONSTRAINTS ... IMMEDIATE` |

```sql
-- Use case 1: swap positions without a temporary third value
ALTER TABLE playlist_items
  ADD CONSTRAINT playlist_items_position_uq UNIQUE (playlist_id, position)
  DEFERRABLE INITIALLY IMMEDIATE;

BEGIN;
SET CONSTRAINTS playlist_items_position_uq DEFERRED;
UPDATE playlist_items SET position = 2 WHERE id = 10;
UPDATE playlist_items SET position = 1 WHERE id = 11;
COMMIT;   -- uniqueness checked here

-- Use case 2: circular FKs (employee ↔ department head) inserted in one transaction
ALTER TABLE departments
  ADD CONSTRAINT departments_head_fk FOREIGN KEY (head_employee_id) REFERENCES employees (id)
  DEFERRABLE INITIALLY DEFERRED NOT VALID;
```

**Costs and rules:**

- A deferred unique/FK violation surfaces at `COMMIT`, far from the statement that caused it; deferred checks queue per-row events in memory, so huge deferred transactions are slow.
- A deferrable `UNIQUE`/`PRIMARY KEY` **cannot be an `ON CONFLICT` arbiter** (`data-upsert.md`) and **cannot be referenced by a foreign key** (FKs need a non-deferrable unique/PK constraint or a non-partial unique index).
- `RESTRICT` FK actions are never deferred; use `NO ACTION` if the check must wait (`schema-modeling-relationships.md`).
- Deferrability can be changed with `ALTER CONSTRAINT` only for foreign keys; for unique/PK, add a new constraint and drop the old one.

### 5. `NOT ENFORCED` Constraints (PG 18+)

`CHECK` and `FOREIGN KEY` constraints can be declared `NOT ENFORCED`: recorded in the catalog (`pg_constraint.conenforced`) as documentation, but never checked.

```sql
-- PG 18+: document a cross-system relationship that is too expensive to enforce
ALTER TABLE events
  ADD CONSTRAINT events_user_fk FOREIGN KEY (user_id) REFERENCES users (id) NOT ENFORCED;

-- PG 18+: re-enable an FK (PG 19+: also works for CHECK). This VERIFIES ALL EXISTING ROWS
-- while holding the ALTER TABLE lock — on big tables prefer a new NOT VALID constraint + VALIDATE.
ALTER TABLE events ALTER CONSTRAINT events_user_fk ENFORCED;
```

> **Warning:** nothing stops violating rows; the data may already be wrong when you flip it to `ENFORCED`. Use only where the application or pipeline truly guarantees the rule, and audit periodically with an anti-join.

| Version | `NOT ENFORCED` support |
|---------|-----------------------|
| PG 15–17 | None (use `NOT VALID` to skip historical checks; new rows are still enforced) |
| PG 18 | Declare on `CHECK` and FK; `ALTER CONSTRAINT [NOT] ENFORCED` for FK only |
| PG 19 | `ALTER CONSTRAINT [NOT] ENFORCED` also for `CHECK` |

### Inspect Existing Constraints

```sql
SELECT conname, contype, convalidated, condeferrable, condeferred,
       pg_get_constraintdef(oid)
       -- , conenforced   -- PG 18+
FROM pg_constraint
WHERE conrelid = 'public.orders'::regclass;
-- contype: 'p' PK, 'f' FK, 'u' UNIQUE, 'c' CHECK, 'n' NOT NULL (PG 18+), 'x' EXCLUDE
```

Reference: [Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html), [ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html), [CREATE TABLE (DEFERRABLE, ENFORCED)](https://www.postgresql.org/docs/current/sql-createtable.html), [SET CONSTRAINTS](https://www.postgresql.org/docs/current/sql-set-constraints.html)
