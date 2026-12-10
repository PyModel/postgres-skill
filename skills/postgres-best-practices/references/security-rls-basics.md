---
title: Enable Row-Level Security for Multi-Tenant Data
impact: CRITICAL
impactDescription: Database-enforced tenant isolation that survives missed WHERE clauses and pooled connections
tags: rls, row-level-security, multi-tenant, security, security-invoker, views, leakproof
---

## Enable Row-Level Security for Multi-Tenant Data

Filtering by tenant/user in application code only holds if every endpoint, background job, and ad-hoc query remembers the predicate. Row-Level Security (RLS) enforces isolation inside PostgreSQL itself.

**Incorrect (isolation relies solely on app code):**

```sql
SELECT * FROM orders WHERE tenant_id = $1;
-- One forgotten WHERE clause leaks every tenant's rows:
SELECT * FROM orders;
```

**Correct (database-enforced isolation with explicit USING + WITH CHECK):**

```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
-- Enforces RLS on the table OWNER too — NOT superusers or BYPASSRLS roles!
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

-- Scope explicitly to the runtime app role; never run the app as a superuser or BYPASSRLS role
CREATE POLICY orders_tenant_isolation ON orders
  AS PERMISSIVE
  FOR ALL
  TO app_runtime
  USING (tenant_id = (SELECT nullif(current_setting('app.current_tenant_id', true), '')::bigint))
  WITH CHECK (tenant_id = (SELECT nullif(current_setting('app.current_tenant_id', true), '')::bigint));
```

### Critical RLS Pitfalls

1. **Superusers and `BYPASSRLS` always bypass RLS** — even with `FORCE ROW LEVEL SECURITY`. `FORCE` only subjects the **table owner** to policies. Run application traffic under a dedicated `NOBYPASSRLS`, non-superuser role (`security-privileges.md`).
2. **Views silently bypass RLS by default** — views execute with the **view owner's** privileges (`security_invoker = false`). If a superuser or table owner creates a view, querying it as `app_runtime` bypasses RLS completely! On **PG 15+**, always set `security_invoker = true`:

```sql
CREATE VIEW active_orders WITH (security_invoker = true) AS
  SELECT id, tenant_id, total_cents FROM orders WHERE status = 'active';
```

3. **Always set context per transaction under pooling** — with transaction-mode pooling (`conn-pooling.md`), session-level `SET` leaks the previous tenant's ID onto the next request using that backend connection!

**Incorrect (session-scoped — cross-tenant leak under transaction pooling):**

```sql
SET app.current_tenant_id = '123';
SELECT * FROM orders;
-- Backend returns to pool still carrying tenant 123!
```

**Correct (transaction-scoped — cleared automatically on COMMIT/ROLLBACK):**

```sql
BEGIN;
SELECT set_config('app.current_tenant_id', $1, true);  -- true = transaction-local
SELECT * FROM orders;
COMMIT;  -- setting is cleared; connection returns clean
```

`SET LOCAL app.current_tenant_id = '123'` is equivalent for literal values; both require an explicit `BEGIN ... COMMIT` block (outside one, the setting reverts immediately after the single statement).

4. **Fail closed when context is unset:** `current_setting('app.current_tenant_id', true)` returns `NULL` when unset; paired with `nullif(..., '')`, `tenant_id = NULL` evaluates to `UNKNOWN` (returns 0 rows on `SELECT` and rejects `INSERT`/`UPDATE` via `WITH CHECK`). Omit `, true` only if you prefer an explicit runtime exception when unset.
5. **Know `USING` vs `WITH CHECK` & per-command policies:** `USING` filters visible rows (`SELECT`, `UPDATE`, `DELETE`); `WITH CHECK` validates written rows (`INSERT`, `UPDATE`). State both explicitly on `FOR ALL`/`FOR UPDATE`, or define narrow per-command policies (`FOR SELECT`, `FOR INSERT`, `FOR UPDATE`, `FOR DELETE`) when write rules differ from read rules.
6. **Multiple policies (`PERMISSIVE` vs `RESTRICTIVE`):** Multiple `AS PERMISSIVE` policies (the default) combine with **`OR`**. Add `AS RESTRICTIVE` for guardrails that must always hold with **`AND`** — combined as `(permissive_1 OR permissive_2) AND restrictive_1`:

```sql
-- Restrictive guardrail: even if a permissive policy matches, deleted rows are never visible
CREATE POLICY orders_not_deleted ON orders
  AS RESTRICTIVE
  FOR SELECT TO app_runtime
  USING (deleted_at IS NULL);
```

7. **Role alignment & auditing RLS coverage:** policies target `app_runtime` (and `app_readonly`/`analytics_ro` with their own read-only policies); tables are owned by `app_migrator`, which `FORCE ROW LEVEL SECURITY` also subjects to policies. With no policy for a role, RLS denies everything (fail closed). `pg_read_all_data` does **not** bypass RLS either (`security-privileges.md`). Audit coverage across tables:

```sql
SELECT n.nspname, c.relname, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1, 2;
```

8. **User predicates run after policy quals unless `LEAKPROOF`:** to stop side channels, PostgreSQL evaluates a query's non-leakproof functions/operators only on rows the policy already allowed. Built-in equality operators are leakproof, but custom functions in `WHERE` (and some casts) are not, which can block index use (`security-rls-performance.md`, `advanced-functions-triggers-notify.md`).

Reference: [Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [CREATE VIEW (`security_invoker`)](https://www.postgresql.org/docs/current/sql-createview.html)
