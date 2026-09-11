---
title: Row-Level Security
description: Database-enforced tenant isolation and RLS policy performance
tags: postgres, rls, row-level-security, multi-tenant, security, performance
---

# Row-Level Security

Filtering by tenant in application code only works if every code path remembers the `WHERE`. RLS moves the filter into the database so a missed clause, a buggy admin endpoint, or a raw console query can't leak other tenants' rows.

## Enabling RLS

```sql
ALTER TABLE purchase ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase FORCE ROW LEVEL SECURITY;   -- also applies to the table owner

CREATE POLICY purchase_isolation ON purchase
  FOR ALL
  USING ((SELECT current_setting('app.current_account_id')::BIGINT) = account_id);
```

`USING` controls which existing rows are visible/updatable; add `WITH CHECK (...)` (same expression, or stricter) so `INSERT`/`UPDATE` cannot write rows into another tenant — without it, `FOR ALL` policies reuse the `USING` expression, but split `FOR INSERT`/`FOR UPDATE` policies need it explicitly. Superusers and roles with `BYPASSRLS` still bypass policies — run the application as a plain role (`security.md`).

## Set Context Per Transaction, Never Per Session

Under transaction-mode pooling (PlanetScale PgBouncer, port 6432) a physical connection is handed to a different client as soon as a transaction ends. A session-level `SET` leaks the previous tenant's ID into the next request on that connection — a silent cross-tenant data leak.

```sql
-- Bad: session-scoped, survives the transaction and leaks through the pool
SET app.current_account_id = '123';

-- Good: transaction-scoped, reset at COMMIT/ROLLBACK
BEGIN;
SELECT set_config('app.current_account_id', $1, true);   -- true = local to this transaction
SELECT * FROM purchase;                                   -- only this account's rows
COMMIT;
```

`SET LOCAL app.current_account_id = '123'` is equivalent when the value doesn't need to be a bind parameter. Both require an explicit transaction — outside one the setting reverts immediately after the statement. This is the same rule as "never session-level `SET` on 6432" in `ps-connection-pooling.md`.

## Policy Performance

A `USING` expression is evaluated once per row scanned unless the planner can prove it is stable. Wrap the context lookup in a scalar subquery so it is computed once per query:

```sql
-- Bad: current_setting() called for every row (1M rows = 1M calls)
CREATE POLICY purchase_policy ON purchase
  USING (current_setting('app.current_account_id')::BIGINT = account_id);

-- Good: evaluated once, reused for every row — often 100x faster
CREATE POLICY purchase_policy ON purchase
  USING ((SELECT current_setting('app.current_account_id')::BIGINT) = account_id);
```

Always index the column(s) a policy filters on — an unindexed policy predicate forces a full scan on every query touching the table:

```sql
CREATE INDEX CONCURRENTLY purchase_account_id_idx ON purchase (account_id);
```

For checks beyond a single column comparison (team membership, role hierarchy), push the logic into a `SECURITY DEFINER` function so it runs as an indexed lookup. `SECURITY DEFINER` runs with the owner's privileges and bypasses RLS on what it touches, so it must re-check the caller, live in a non-public schema, pin `search_path`, and have `EXECUTE` revoked from `PUBLIC`:

```sql
CREATE OR REPLACE FUNCTION private.is_team_member(p_team_id BIGINT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.team_member
    WHERE team_id = p_team_id
      AND account_id = (SELECT current_setting('app.current_account_id')::BIGINT)
  );
$$;

REVOKE EXECUTE ON FUNCTION private.is_team_member(BIGINT) FROM PUBLIC;

CREATE POLICY team_purchase_policy ON purchase
  USING ((SELECT private.is_team_member(team_id)));
```

Verify with `EXPLAIN (ANALYZE, BUFFERS)` as the application role — the policy predicate shows up as a `Filter` / `Index Cond` in the plan.
