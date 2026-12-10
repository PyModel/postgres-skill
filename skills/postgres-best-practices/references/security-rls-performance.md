---
title: Optimize RLS Policies for Performance
impact: HIGH
tags: rls, performance, security, optimization, initplan, security-definer, leakproof
---

## Optimize RLS Policies for Performance

A policy expression runs per row unless the planner hoists it into a once-per-query **InitPlan** or pushes it cleanly into an index condition. Miswritten RLS policies disable indexes and turn millisecond lookups into full scans.

### 1. Cache Uncorrelated Context Lookups With `(SELECT ...)`

**Incorrect (context function evaluated per row or blocks plan optimization):**

```sql
CREATE POLICY orders_policy ON orders
  FOR ALL TO app_runtime
  USING (user_id = current_setting('app.current_user_id', true)::bigint);
```

**Correct (uncorrelated scalar subquery hoisted into a single InitPlan):**

```sql
CREATE POLICY orders_policy ON orders
  FOR ALL TO app_runtime
  USING (user_id = (SELECT nullif(current_setting('app.current_user_id', true), '')::bigint));
-- Evaluated ONCE per statement, then used directly as an Index Cond on orders(user_id)
```

### 2. Avoid Correlated Function Calls Inside RLS Policies

**CRITICAL PITFALL — wrapping a *correlated* row column in `(SELECT ...)` does NOT cache it!**

**Incorrect (correlated SubPlan — runs once per row and blocks index scan on `orders.team_id`):**

```sql
-- BUG: team_id comes from the outer `orders` row, so Postgres CANNOT run this once!
CREATE POLICY team_orders_bad ON orders
  USING ((SELECT private.is_team_member(team_id)));
```

**Team membership policy.** Install as the non-login owner of both tables (`app_migrator`). This example keeps membership private using table privileges: runtime has no direct membership-table access. If memberships themselves use FORCE RLS, define a nonrecursive SELECT policy for the helper owner and verify it separately. Runtime must have no path to the owner role. Bind the authenticated user in trusted application code inside each transaction. A writable custom setting alone cannot authenticate arbitrary SQL clients.

<!-- recipe: team-policy -->
```sql
BEGIN;
CREATE SCHEMA private AUTHORIZATION app_migrator;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO app_runtime;
CREATE FUNCTION private.current_user_team_ids() RETURNS bigint[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT coalesce(array_agg(m.team_id), '{}'::bigint[])
  FROM public.team_members AS m
  WHERE m.user_id = nullif(current_setting('app.current_user_id', true), '')::bigint
$$;
REVOKE ALL ON FUNCTION private.current_user_team_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_user_team_ids() TO app_runtime;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY team_orders_policy ON public.orders FOR ALL TO app_runtime
  USING (team_id = ANY ((SELECT private.current_user_team_ids())::bigint[]))
  WITH CHECK (team_id = ANY ((SELECT private.current_user_team_ids())::bigint[]));
COMMIT;
```

For large membership sets, benchmark an indexed, set-returning helper with the same owner and privilege boundary. A direct subquery over the private membership table would require additional runtime privileges. Check the actual plan and permissions through app_login.

### 3. Always Index RLS Predicate Columns & Inspect the Plan

Every column referenced in an RLS policy acts as an implicit `WHERE` predicate on **every** query against that table.

```sql
-- Lead composite indexes with tenant_id / user_id so RLS + query filter share one index
CREATE INDEX CONCURRENTLY orders_tenant_created_idx ON orders (tenant_id, created_at DESC);
CREATE INDEX CONCURRENTLY team_members_user_team_idx ON team_members (user_id, team_id);
```

Always test `EXPLAIN (ANALYZE, BUFFERS)` **through an actual non-superuser application login** inside a rolled-back transaction — running `EXPLAIN` as a superuser bypasses RLS completely and hides policy overhead:

```sql
BEGIN;
-- Fresh app_login pool checkout inheriting app_runtime
SELECT set_config('app.current_user_id', '42', true);
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders WHERE created_at > now() - interval '1 day';
ROLLBACK;
```

### 4. `SECURITY DEFINER` Hygiene

Whenever a helper uses `SECURITY DEFINER`:
- Lock `SET search_path = ''` and schema-qualify every object (`public.team_members`, `pg_catalog.current_setting`).
- Place it in a dedicated `private` schema, `REVOKE ALL ... FROM PUBLIC`, and grant `EXECUTE` only to the runtime role.
- Re-read the calling identity from transaction-local `current_setting(...)` inside the function rather than trusting a caller-supplied `user_id` argument.
- Own the helper with `app_migrator` (a non-superuser owner): a superuser-owned `SECURITY DEFINER` function turns any SQL injection inside it into full cluster compromise.

### 5. `LEAKPROOF` and Index Use Under RLS

Policy quals act as a security barrier: a query's own predicates are evaluated **before** them (and so can use an index together with them) only if every function/operator involved is `LEAKPROOF`. Otherwise PostgreSQL filters by policy first and applies your predicate afterwards, often turning an index scan into a filter.

```sql
-- Which functions are leakproof? (built-in =, <, > on common types are)
SELECT p.oid::regprocedure FROM pg_proc p WHERE p.proleakproof AND p.proname LIKE 'text%';

-- Symptom in EXPLAIN as app_runtime: your predicate appears as "Filter" above the policy
-- instead of in "Index Cond". Built-in =, <, > on int/text/timestamptz are leakproof, but lower(),
-- casefold(), and LIKE (textlike) are NOT. Fix: compare a plain indexed column with a leakproof
-- operator (e.g. store a normalized email_lower column and use =), not a function of the column.
```

Only a superuser can mark a function `LEAKPROOF`, and only do it when the function can never raise a data-dependent error or otherwise reveal its input (details in `advanced-functions-triggers-notify.md`).

Reference: [Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [CREATE FUNCTION (`SECURITY DEFINER`, `LEAKPROOF`)](https://www.postgresql.org/docs/current/sql-createfunction.html), [Rules and Privileges (security barriers)](https://www.postgresql.org/docs/current/rules-privileges.html)
