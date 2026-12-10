---
title: Optimize RLS Policies for Performance
impact: HIGH
impactDescription: 5-100x faster RLS queries by caching uncorrelated context lookups and preserving index scans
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

**Correct (uncorrelated InitPlan returning allowed IDs, enabling index scan on `orders.team_id`):**

```sql
-- Return the current user's team IDs ONCE via a SECURITY DEFINER helper
-- (bypasses RLS on team_members to prevent recursive policy scans)
CREATE SCHEMA IF NOT EXISTS private;

CREATE OR REPLACE FUNCTION private.current_user_team_ids()
RETURNS bigint[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(tm.team_id), '{}'::bigint[])
  FROM public.team_members tm
  WHERE tm.user_id = nullif(pg_catalog.current_setting('app.current_user_id', true), '')::bigint;
$$;

REVOKE ALL ON FUNCTION private.current_user_team_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_user_team_ids() TO app_runtime;

CREATE POLICY team_orders_policy ON orders
  FOR ALL TO app_runtime
  USING (team_id = ANY((SELECT private.current_user_team_ids())))
  WITH CHECK (team_id = ANY((SELECT private.current_user_team_ids())));
```

**Scale note:** If a single user can belong to thousands of teams, replace the array helper with a standard semi-join (`EXISTS (SELECT 1 FROM public.team_members tm WHERE tm.team_id = orders.team_id AND tm.user_id = (SELECT ...))`) backed by a composite index on `team_members (user_id, team_id)` and verify the plan uses an Index/Hash Semi Join.

### 3. Always Index RLS Predicate Columns & Inspect the Plan

Every column referenced in an RLS policy acts as an implicit `WHERE` predicate on **every** query against that table.

```sql
-- Lead composite indexes with tenant_id / user_id so RLS + query filter share one index
CREATE INDEX CONCURRENTLY orders_tenant_created_idx ON orders (tenant_id, created_at DESC);
CREATE INDEX CONCURRENTLY team_members_user_team_idx ON team_members (user_id, team_id);
```

Always test `EXPLAIN (ANALYZE, BUFFERS)` **as the actual non-superuser `app_runtime` role** inside a rolled-back transaction — running `EXPLAIN` as a superuser bypasses RLS completely and hides policy overhead:

```sql
BEGIN;
SET LOCAL ROLE app_runtime;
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
