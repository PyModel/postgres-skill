---
title: Use Prepared Statements Safely Under Pooling and Watch Generic Plan Cliffs
impact: HIGH
impactDescription: Prevents "prepared statement does not exist" errors and 6th-execution generic plan regressions
tags: prepared-statements, connection-pooling, transaction-mode, pgbouncer, plan-cache-mode
---

## Use Prepared Statements Safely Under Pooling and Watch Generic Plan Cliffs

Prepared statements are bound to one physical PostgreSQL backend connection. Under transaction-mode pooling, a client's next transaction often lands on a different backend that never saw the `PREPARE`.

**Incorrect (SQL-level `PREPARE` across pooled transactions, or old pooler without protocol tracking):**

```sql
PREPARE get_user (bigint) AS SELECT * FROM users WHERE id = $1;
-- Next transaction lands on a different backend:
EXECUTE get_user(123);
-- ERROR: prepared statement "get_user" does not exist
```

### Correct Approaches Under Transaction Pooling

1. **Modern PgBouncer 1.21+ (recommended for protocol-level prepared statements):** Set `max_prepared_statements` > 0 in `pgbouncer.ini`. PgBouncer tracks and transparently prepares **protocol-level** (`PARSE`/`BIND`) statements used by drivers like `pgx`, `psycopg3`, `asyncpg`, `Npgsql`, and JDBC across backend connections:

```ini
# pgbouncer.ini (PgBouncer 1.21+)
[pgbouncer]
pool_mode = transaction
max_prepared_statements = 200
```

*(Note: `max_prepared_statements` covers wire-protocol prepared statements only — **SQL-level `PREPARE`/`EXECUTE` still requires session mode or `DEALLOCATE` within the same transaction**.)*

2. **Poolers without prepared-statement support (or legacy PgBouncer <1.21):** Configure the driver to use **unnamed** protocol statements (e.g., `prepare_threshold = None` in psycopg3, `statement_cache_size = 0` in asyncpg, `prepareThreshold=0` in pgjdbc — default is `5` executions before server-side prepare, `QueryExecModeSimpleProtocol` / `QueryExecModeDescribeExec` in pgx).
3. **Need SQL-level `PREPARE`, temp tables, or `LISTEN/NOTIFY`:** Route that workload through a session-mode pool or direct connection.

### Pitfall: The 6th-Execution Generic Plan Cliff (`plan_cache_mode`)

For parameterized prepared statements, PostgreSQL builds custom plans using actual bind values for the first **5 executions**. On execution **#6**, if the generic plan's estimated cost looks ≤ average custom plan cost, Postgres permanently switches that prepared statement to a **generic plan** — which ignores skewed column values (`WHERE status = $1` where `'rare'` is 0.1% and `'done'` is 99.9%) and can silently drop from an index scan to a full `Seq Scan`!

```sql
-- Inspect the generic plan directly (PG 16+):
EXPLAIN (GENERIC_PLAN)
SELECT * FROM orders WHERE tenant_id = $1 AND status = $2;

-- If a skewed query regresses under generic planning, force custom plans for that one transaction.
-- SET LOCAL works only inside an explicit transaction block (outside one: WARNING, no effect).
BEGIN;
SET LOCAL plan_cache_mode = force_custom_plan;
SELECT * FROM orders WHERE tenant_id = $1 AND status = $2;
COMMIT;

-- Or make it the default for a role whose queries are skew-sensitive (applies to new sessions):
ALTER ROLE app_login IN DATABASE mydb SET plan_cache_mode = force_custom_plan;
```

`SET LOCAL` is pooler-safe; a plain session `SET` leaks to the next client under transaction pooling (`conn-pooling.md`). `force_custom_plan` re-plans on every execution, so measure planning time (`EXPLAIN (ANALYZE)` "Planning Time") before applying it role-wide; `force_generic_plan` is the opposite trade-off for cheap, non-skewed hot queries.

Reference: [Extended Query Protocol](https://www.postgresql.org/docs/current/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY), [plan_cache_mode](https://www.postgresql.org/docs/current/runtime-config-query.html#GUC-PLAN-CACHE-MODE)
