---
title: Batch Bulk Inserts With UNNEST or COPY Instead of Single-Row Loops
impact: MEDIUM-HIGH
impactDescription: 10-100x faster bulk ingestion without bind-parameter overflow or pg_stat_statements bloat
tags: batch, insert, unnest, copy, on-error, set-null, copy-json, bulk, triggers, performance
---

## Batch Bulk Inserts With `UNNEST` or `COPY` Instead of Single-Row Loops

Issuing one `INSERT` per row pays a network round trip, parse/plan cycle, and WAL commit flush per record. Pick the bulk-load technique matching your volume.

| Method | Typical throughput | Best for |
|---|---|---|
| Single-row `INSERT` | ~1k–5k rows/s | Interactive OLTP writes |
| Multi-row `VALUES` (100–1k rows) / `UNNEST` | ~10k–50k rows/s | Application batch inserts |
| `COPY FROM` (text/CSV) | ~100k–500k+ rows/s | Bulk ETL from files or driver streams |
| `COPY FROM` (`FORMAT binary`) | ~200k–1M+ rows/s | Maximum throughput with strict binary layout |

**Incorrect (one statement per row):**

```sql
INSERT INTO events (user_id, action) VALUES (1, 'click');
INSERT INTO events (user_id, action) VALUES (1, 'view');
-- ... 5,000 round trips
```

### 1. Application Batches (100–50,000 rows): `UNNEST` Over Dynamic Multi-Row `VALUES`

Multi-row `VALUES ($1, $2), ($3, $4), ...` hits PostgreSQL's **65,535 bind-parameter protocol limit**, forces re-parsing for every different batch length, and pollutes `pg_stat_statements` with distinct query shapes. **`UNNEST`** uses one fixed prepared plan and one bind parameter per column:

```sql
INSERT INTO events (user_id, action, created_at)
SELECT * FROM unnest(
  $1::bigint[],
  $2::text[],
  $3::timestamptz[]
)
ON CONFLICT DO NOTHING;
```

*(Multi-row `VALUES` is still fine for small fixed batches of tens to a few hundred rows.)*

### 2. Very Large Loads (100k+ rows / ETL): `COPY`

`COPY` bypasses SQL parsing, planning, and per-row executor overhead completely:

```sql
-- Streamed from application driver (psql \copy, pgx CopyFrom, psycopg 3 cur.copy(), Node pg-copy-streams)
-- Pipe compressed files directly without decompressing to disk:
--   gunzip -c orders.csv.gz | psql -d mydb -c "\COPY orders FROM STDIN WITH (FORMAT csv, HEADER true, NULL '')"
COPY events (user_id, action, created_at)
FROM STDIN WITH (FORMAT csv);

-- PostgreSQL 17+: skip malformed rows instead of aborting the whole load
-- PostgreSQL 18+: cap tolerated errors with REJECT_LIMIT
COPY events (user_id, action, created_at)
FROM STDIN WITH (FORMAT csv, ON_ERROR ignore, LOG_VERBOSITY verbose, REJECT_LIMIT 100);

-- PostgreSQL 19+: keep the row, set the unparsable field to NULL instead of dropping the row
COPY events (user_id, action, created_at)
FROM STDIN WITH (FORMAT csv, ON_ERROR set_null);
-- A NULL landing in a NOT NULL column still aborts the whole COPY (verified PG 19.0),
-- so use set_null only for nullable columns or load into a nullable staging table first.

-- PostgreSQL 19+: skip several header lines (earlier versions: HEADER true = exactly one line)
COPY events (user_id, action, created_at)
FROM STDIN WITH (FORMAT csv, HEADER 3);
```

**Export side (PG 19+):** `COPY ... TO` can emit JSON (one object per line, or a single array with `FORCE_ARRAY`) and can read partitioned tables directly (earlier: `COPY (SELECT ...) TO`):

```sql
COPY (SELECT id, user_id, action FROM events WHERE created_at >= now() - interval '1 day') TO STDOUT
  WITH (FORMAT json, FORCE_ARRAY);   -- COPY takes no bind parameters: inline only trusted values
```

### Bulk-Load Optimization Tips

- **Commit in bounded chunks** (e.g., 5k–50k rows per tx) for live OLTP tables so WAL, replication lag, and locks stay smooth.
- **Initial table loads:** Drop non-essential indexes, load data first, raise session `maintenance_work_mem` (`SET maintenance_work_mem = '1GB';`), rebuild indexes in one bulk sort, then run `ANALYZE table_name;` immediately so the planner sees accurate stats.
- **Temporarily pause autovacuum on huge initial loads:** `ALTER TABLE t SET (autovacuum_enabled = false);` during the load to avoid competing I/O, then immediately re-enable (`autovacuum_enabled = true`) and run `VACUUM ANALYZE t;`.
- **Parallel loading into partitioned tables:** Run concurrent `COPY` sessions targeting separate leaf partitions (`events_2026_q1`, `events_2026_q2`) in parallel.
- **`COPY ... WITH (FREEZE)`:** Only works if the table was created or truncated in the **same transaction** — skips later vacuum-freeze work on initial loads.
- **Triggers and FKs cost per row:** every row-level trigger runs once per loaded row and `AFTER` row events queue in memory until the statement ends; each FK check is an index lookup on the parent. For big one-off backfills, replace row triggers with a statement-level trigger using transition tables, or disable only user triggers (`ALTER TABLE t DISABLE TRIGGER USER` as table owner; `DISABLE TRIGGER ALL` requires superuser and also bypasses FK/internal constraint triggers — avoid it or re-validate constraints before opening writes; see `advanced-functions-triggers-notify.md`). Keep FK constraints; load parents first.
- **Sequences after explicit-ID loads:** `setval` the identity sequence afterwards (`schema-primary-keys.md`).

### ETL Staging & Full-Refresh Patterns

- **Unlogged staging table + upsert / `MERGE`:** `CREATE UNLOGGED TABLE staging_orders (LIKE orders INCLUDING DEFAULTS);` skips WAL (2–3x faster writes, **crash-volatile — data lost on crash**). `COPY` into staging, merge/upsert into the real table (`data-upsert.md`), then `DROP TABLE staging_orders`.
- **Atomic table swap (full refresh):** Load into `orders_new`, build indexes, `ANALYZE orders_new`, then swap under a bounded lock:

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders RENAME TO orders_old;     -- ACCESS EXCLUSIVE (brief)
ALTER TABLE orders_new RENAME TO orders;
DROP TABLE orders_old;
COMMIT;
-- Rollback (before DROP): rename orders back to orders_new and orders_old back to orders.
```

> **Trap with `CREATE TABLE t_new (LIKE t INCLUDING ALL)`:** `LIKE ... INCLUDING ALL` does **NOT** copy foreign keys, triggers, rules, grants, RLS policies, or publication membership. Recreate and verify all of those on `t_new` before swapping, or use a data-only refresh when table OID/dependencies (views, FKs pointing at it) must stay intact.

### Chunked Bulk Updates & Deletes (Avoid the `DO $$` Single-Transaction Trap)

- **Multi-row bulk `UPDATE`:** Use `UPDATE products p SET price = v.price FROM (VALUES (1, 1299), (2, 1599)) AS v(id, price) WHERE p.id = v.id;` — sort input rows by PK to prevent deadlocks (`lock-deadlock-prevention.md`).
- **Chunked `UPDATE` / `DELETE`:** A `LOOP ... DELETE ... LIMIT 10000` inside a **`DO $$` block is STILL one single transaction** — locks, WAL, and dead tuples accumulate until the whole `DO` block ends! Drive one limited batch per **client transaction** (commit + brief pause between chunks) or use a top-level `CALL` to a `PROCEDURE` that executes `COMMIT;` per batch (`advanced-functions-triggers-notify.md`). For concurrent live tables, claim update chunks with `FOR UPDATE SKIP LOCKED`.
- **Time-based purges:** Prefer `ALTER TABLE events DETACH PARTITION events_2025_q1 CONCURRENTLY; DROP TABLE events_2025_q1;` (`schema-partitioning.md`) over bulk `DELETE`.

Reference: [COPY](https://www.postgresql.org/docs/current/sql-copy.html), [Array Functions (`unnest`)](https://www.postgresql.org/docs/current/functions-array.html), [Populating a Database](https://www.postgresql.org/docs/current/populate.html)
