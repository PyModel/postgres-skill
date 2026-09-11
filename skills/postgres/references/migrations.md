---
title: Schema Migrations
description: Idempotent constraints, NOT VALID validation, concurrent DDL, locks, verification and rollback
tags: postgres, migrations, ddl, constraints, alter-table, locks, concurrently, idempotency
---

# Schema Migrations

Every DDL change ships with a verification step and a rollback, and names the lock it takes. Run DDL on a direct connection (port 5432 on PlanetScale), never through the transaction pooler.

## Idempotent Constraints

Postgres has no `ADD CONSTRAINT IF NOT EXISTS`. Guard with a `DO` block so the migration is safe to re-run:

```sql
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'account_email_unique'
      AND conrelid = 'public.account'::REGCLASS
  ) THEN
    ALTER TABLE public.account ADD CONSTRAINT account_email_unique UNIQUE (email);
  END IF;
END $$;
```

Inspect existing constraints first:

```sql
SELECT conname, contype, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid = 'public.account'::REGCLASS;
-- contype: p = primary key, f = foreign key, u = unique, c = check, x = exclusion
```

## Adding Constraints to Large Tables

A plain `ADD CONSTRAINT ... CHECK` / `FOREIGN KEY` scans and locks the whole table. Split the short metadata lock from the long validation:

```sql
ALTER TABLE purchase ADD CONSTRAINT purchase_total_positive CHECK (total > 0) NOT VALID;
-- brief ACCESS EXCLUSIVE lock; existing rows not yet checked

ALTER TABLE purchase VALIDATE CONSTRAINT purchase_total_positive;
-- long-running, but only SHARE UPDATE EXCLUSIVE — reads and writes continue
```

Same pattern for foreign keys. For `NOT NULL` on PG 12+: add `CHECK (col IS NOT NULL) NOT VALID`, validate it, then `ALTER COLUMN col SET NOT NULL` skips the full-table scan under the exclusive lock; drop the CHECK afterwards.

## Concurrent Index DDL

```sql
CREATE INDEX CONCURRENTLY purchase_customer_id_idx ON purchase (customer_id);
DROP INDEX CONCURRENTLY IF EXISTS purchase_customer_id_idx;
REINDEX INDEX CONCURRENTLY purchase_customer_id_idx;
```

`CONCURRENTLY` cannot run inside a transaction block. A failed concurrent build leaves an INVALID index that is maintained on every write but never used — check and drop before retrying (`index-optimization.md`). Never run non-concurrent DDL against a production table without flagging the lock it takes.

## Lock Safety

- Set `lock_timeout` (e.g. `SET lock_timeout = '5s'`) before DDL so a migration fails fast instead of queueing behind a long transaction and blocking every query behind it.
- `ALTER TABLE ... ADD COLUMN` with a constant default is metadata-only on PG 11+; a volatile default (`now()`, `gen_random_uuid()`) rewrites the table.
- Changing a column type rewrites the table, except binary-compatible changes (`VARCHAR(n)` → `TEXT`, widening `VARCHAR`). Prefer add column → backfill in batches → swap for large tables.
- Dropping a column is metadata-only; the space is reclaimed on the next rewrite/VACUUM FULL.
- `DETACH PARTITION ... CONCURRENTLY` on PG 14+ (`partitioning.md`).

## Verification and Rollback Template

```sql
-- Verify
EXPLAIN (ANALYZE, BUFFERS) <the query this change serves>;
ANALYZE purchase;

-- Rollback
DROP INDEX CONCURRENTLY IF EXISTS purchase_customer_id_idx;
-- or the exact reverse DDL (ALTER TABLE ... DROP CONSTRAINT ...)
```
