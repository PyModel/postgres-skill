---
title: Use Advisory Locks Safely With 64-Bit Keys and Transaction Scope
impact: MEDIUM
impactDescription: Coordinates cross-worker mutexes cleanly without dummy lock tables or pooler lock leaks
tags: advisory-locks, coordination, application-locks, pooling, hashtextextended
---

## Use Advisory Locks Safely With 64-Bit Keys and Transaction Scope

When synchronizing application-level work that has no natural database row (e.g., singleton cron jobs, per-tenant migrations, external API syncs), PostgreSQL advisory locks provide lightweight mutual exclusion without creating dummy lock tables or generating WAL/bloat.

**Incorrect (dummy lock table, 32-bit hash collisions, or session lock under transaction pooling):**

```sql
-- 1. Avoid 32-bit hashtext() — birthday collisions appear around ~65k distinct keys!
-- 2. NEVER use session-level pg_advisory_lock() through a transaction-mode pooler:
--    the lock stays pinned to the physical backend after COMMIT and leaks to other clients!
SELECT pg_advisory_lock(hashtext('report_generator'));
```

**Correct (transaction-scoped lock with 64-bit key or two-int namespace):**

```sql
-- Option A: Transaction-level lock (safe with PgBouncer transaction mode; auto-released on COMMIT/ROLLBACK)
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('daily_report:' || $1, 0));
-- ... exclusive database work ...
COMMIT;

-- Option B: Non-blocking try-lock ("run if free, skip immediately otherwise")
BEGIN;
SELECT pg_try_advisory_xact_lock(1001, $1::int);  -- (namespace_int4, entity_id_int4) — zero collision!
-- If true -> proceed; if false -> rollback and skip
COMMIT;
```

### Rules & Pitfalls

- **Under transaction-mode pooling:** Use **only** `pg_advisory_xact_lock*` variants. Session-level `pg_advisory_lock()` / `pg_try_advisory_lock()` MUST only run on a dedicated direct or session-mode connection, paired with `pg_advisory_unlock()` in a `finally` block.
- **Avoid 32-bit hash collisions:** Prefer the two-argument `(class_id int4, object_id int4)` form (e.g., `(42, tenant_id)`) when keys are numeric, or 64-bit `hashtextextended(key, 0)` (PG 11+) for arbitrary string keys.
- **Respect `lock_timeout`:** Blocking `pg_advisory_xact_lock()` respects `SET LOCAL lock_timeout`; use `pg_try_advisory_xact_lock()` when immediate skip is desired.
- **Keep locked work short:** Never hold an advisory transaction lock across slow HTTP calls — either use a dedicated direct session connection for long singleton workers, or lease a row with an `expires_at` column (`lock-short-transactions.md`).

Reference: [Advisory Locks](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)
