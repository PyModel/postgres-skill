---
title: Eliminate N+1 Queries With Batched = ANY() or Joins
impact: MEDIUM-HIGH
impactDescription: 10-100x fewer network round trips and cleaner prepared-statement plans
tags: n-plus-one, batch, any, joins, performance, queries, pipelining, pgx, psycopg
---

## Eliminate N+1 Queries With Batched `= ANY()` or Joins

Looping over parent rows and firing one query per row pays full network RTT, connection pool checkout, and planning overhead N+1 times.

**Incorrect (N+1 loop):**

```sql
SELECT id FROM users WHERE active = true;  -- 100 rows
-- Then 100 separate round trips:
SELECT * FROM orders WHERE user_id = 1;
SELECT * FROM orders WHERE user_id = 2;
```

**Correct — choose `= ANY($1::type[])` or `JOIN`:**

```sql
-- Option 1: Single batched lookup (one bind parameter, one stable pg_stat_statements entry!)
-- Prefer `= ANY($1::bigint[])` over dynamic `IN ($1, $2, ...)` — avoids plan-cache explosion
-- and leverages PG 17+ fast multi-key B-tree scans.
SELECT id, user_id, total_cents
FROM orders
WHERE user_id = ANY($1::bigint[]);

-- Option 2: Single JOIN when parent and child columns are consumed together
SELECT u.id, u.name, o.id AS order_id, o.total_cents
FROM users u
LEFT JOIN orders o ON o.user_id = u.id
WHERE u.active = true;
```

### Pitfall: Avoid Multi-Child Cartesian Fan-Out

Never `LEFT JOIN` two unrelated 1:N child tables in the same `SELECT` (e.g., `users` → `orders` AND `users` → `addresses`): a user with 20 orders and 5 addresses produces **100 duplicated rows** (and breaks `SUM()`/`COUNT()` totals!). Fetch each 1:N child collection with its own batched `= ANY($1::bigint[])` query (or aggregate each child in a separate subquery/`LATERAL`).

### Wire Pipelining: Many Statements, One Round Trip

When the statements are genuinely different (insert parent, insert audit row, read a counter) and can't be merged into one set-based query, **pipeline** them: the client sends all queries without waiting for each result, cutting N round trips to ~1. Pipelining is a client/protocol feature (extended query protocol), so it works against any supported server version.

| Client | API |
|--------|-----|
| libpq (PG 14+ client library) | `PQenterPipelineMode`, `PQpipelineSync` (`PQsendPipelineSync` PG 17+) |
| psql (PG 18+) | `\startpipeline` ... `\syncpipeline` / `\endpipeline` |
| Go pgx | `batch := &pgx.Batch{}; batch.Queue(...); conn.SendBatch(ctx, batch)` |
| Python psycopg 3 | `with conn.pipeline(): cur.execute(...)` |
| Python asyncpg | `executemany()` pipelines internally |
| Java JDBC (pgjdbc) | `addBatch()` / `executeBatch()` |

```go
// pgx: three statements, one network round trip, one implicit transaction
batch := &pgx.Batch{}
batch.Queue("INSERT INTO orders (customer_id, total_cents) VALUES ($1, $2)", custID, total)
batch.Queue("INSERT INTO order_events (customer_id, kind) VALUES ($1, 'created')", custID)
batch.Queue("SELECT count(*) FROM orders WHERE customer_id = $1", custID)
err := conn.SendBatch(ctx, batch).Close()
```

**Transaction semantics (the part that bites):**

- Statements between two sync points run as **one implicit transaction**: if statement 2 fails, statement 3 is skipped and statement 1 is rolled back, until the next sync. Design batches so that is the behavior you want, or sync after each independent statement.
- An explicit `BEGIN` ... `COMMIT` inside a pipeline works, but after an error the remaining queued statements (including `COMMIT`) are skipped; always read every result and handle the aborted state before reusing the connection.
- Don't pipeline statements that depend on a previous result (e.g. need the generated ID) — use `RETURNING` in a single statement or a data-modifying CTE instead.
- **Poolers:** PgBouncer transaction mode handles pipelines, since each sync-delimited transaction lands on one server connection; named prepared statements need PgBouncer 1.21+ with `max_prepared_statements` (`conn-prepared-statements.md`, `conn-pooling.md`). Never split one transaction's statements across separate pipelines with other work in between under transaction pooling.

Reference: [ANY/SOME](https://www.postgresql.org/docs/current/functions-subquery.html#FUNCTIONS-SUBQUERY-ANY-SOME), [libpq Pipeline Mode](https://www.postgresql.org/docs/current/libpq-pipeline-mode.html), [psql (pipeline commands)](https://www.postgresql.org/docs/current/app-psql.html)
