---
title: Use Connection Pooling for All Applications
impact: CRITICAL
impactDescription: Handles 10-100x more concurrent clients without backend process or snapshot contention
tags: connection-pooling, pgbouncer, pgcat, supavisor, performance, scalability
---

## Use Connection Pooling for All Applications

Each PostgreSQL connection spawns a dedicated backend OS process consuming several MB of RAM plus snapshot, lock-table, and `ProcArray` overhead. Without pooling, serverless functions or horizontally scaled app pods exhaust `max_connections` and degrade throughput through lock/context-switch contention long before CPU saturates.

**Incorrect (direct unpooled connections per request or serverless invocation):**

```sql
SELECT count(*), state FROM pg_stat_activity GROUP BY state;
-- 450 idle / 40 active connections fighting over 8 vCPUs
```

**Correct (external pooler multiplexing clients onto a small backend pool):**

```sql
-- App -> Pooler (PgBouncer / PgCat / Supavisor / RDS Proxy) -> Postgres
SELECT count(*), state FROM pg_stat_activity GROUP BY state;
-- 16–32 steady backend connections serving thousands of client sessions
```

### Modern Pool Sizing (NVMe / Cloud Storage / PG 18+ AIO)

Avoid legacy spinning-disk formulas (`cores * 2 + spindles`). Size the pool from actual workload behavior and benchmark under load:

- **CPU-bound OLTP (working set fits in RAM):** Start around **2x–4x vCPUs** total active backend connections across all pools. Past that, `ProcArray`, WAL insert locks, and CPU context switching *reduce* throughput.
- **I/O-latency-bound workloads (cloud EBS/PD, large datasets):** Slightly higher concurrency can keep storage queues busy, though **PG 18+ Async I/O** reduces the need to over-provision connections just to hide disk latency.
- **Always leave headroom** for autovacuum workers, replication, monitoring, and admin sessions (`superuser_reserved_connections` / `reserved_connections`).

### Pool Modes & Routing Rules

- **Transaction mode *(recommended default)*:** Backend returns to pool after each transaction. Incompatible with session-level `SET`/`RESET`, `LISTEN/NOTIFY`, temp tables with `ON COMMIT PRESERVE ROWS`, `DECLARE ... WITH HOLD` cursors, `LOAD`, session advisory locks (`pg_advisory_lock`), and SQL-level `PREPARE`/`EXECUTE` (`conn-prepared-statements.md`; PgBouncer 1.21+ supports protocol-level prepared statements via `max_prepared_statements`). Always use `SET LOCAL` / `set_config(..., true)` and `pg_advisory_xact_lock()`. Wire pipelining (`data-n-plus-one.md`) works within a single transaction/statement batch under transaction mode.
- **Session mode:** Required only for dedicated connections using `LISTEN/NOTIFY`, cross-transaction temp tables, or session-scoped features.
- **Statement mode:** Releases backend after every statement — **incompatible with multi-statement transactions**; suitable only for pure autocommit workloads.
- **Route DDL and migrations to the direct port (5432), never through a transaction pooler** — migrations need session state (`lock_timeout`, advisory migration locks, `CREATE INDEX CONCURRENTLY` outside transaction blocks).

### Essential PgBouncer Settings & Stacking App Pools

```ini
# pgbouncer.ini baseline
[pgbouncer]
auth_type = scram-sha-256
pool_mode = transaction
default_pool_size = 20          # server conns per (user, db); start ~2-4x DB vCPUs
min_pool_size = 5               # warm idle server connections
reserve_pool_size = 5           # burst headroom
reserve_pool_timeout = 3        # seconds before borrowing from reserve pool
max_client_conn = 1000          # high client fan-out (minimal memory in PgBouncer)
max_db_connections = 50         # hard backend cap per database
server_idle_timeout = 300       # retire idle server conns (replaces PG idle_session_timeout)
query_wait_timeout = 120        # max wait for a free server conn
server_login_retry = 15
max_prepared_statements = 200   # PgBouncer 1.21+ protocol-level prepared statements
```

- **Stacking application pools in front of PgBouncer:** Keep each app instance's local pool small (e.g., `max = 5–10` in `psycopg_pool`, Node `pg`, or HikariCP) so total connections across instances stay bounded rather than multiplying; PgBouncer handles cluster-wide multiplexing.
- **Pool multiplication & `max_user_connections`:** `default_pool_size` applies per **(user, database)** pair — e.g., `default_pool_size = 30` across 2 users × 3 databases can open up to `180` server connections. Cap per-user fan-out with `max_user_connections` (e.g., `0.7–0.85 × Postgres max_connections`) and size `max_connections >= sum(all PgBouncer pools) + steady-state direct connections + 20% headroom`.
- **Session poisoning hazard under transaction pooling:** Never run bare session-level `SET` (e.g., `SET default_transaction_read_only = on` during maintenance) through port `6432` — when the backend returns to the pool, the next unrelated application client inherits read-only mode (or a stale `search_path`/`statement_timeout`) with no config change to explain it. Always run session-mutating maintenance on direct port `5432`, or scope per-query settings with `BEGIN; SET LOCAL ...; COMMIT;`.

### Monitoring PgBouncer (Admin Console)

Connect to the virtual `pgbouncer` admin database (`psql -h 127.0.0.1 -p 6432 -U pgbouncer pgbouncer` — admin protocol only; these commands fail if sent to PostgreSQL):

```sql
SHOW POOLS;    -- cl_active, cl_waiting, sv_active, sv_idle, sv_used, pool_mode
SHOW STATS;    -- total_xact_count, total_query_count, avg_xact_time, avg_wait_time
SHOW CLIENTS;
SHOW SERVERS;
SHOW CONFIG;
SHOW MEM;
```

| Metric | Healthy | Action when unhealthy |
|---|---|---|
| `cl_waiting` | `0` | Check `idle in transaction` sessions (`conn-idle-timeout.md`) and `query_wait_timeout` errors before nudging `default_pool_size` |
| `sv_active` / `sv_idle` | `< pool_size` / `> 0` | `sv_active = pool_size` and `sv_idle = 0` = pool exhausted |
| `avg_xact_time` / `avg_wait_time` | Short / `0` | Long transactions hogging server connections — shorten tx (`lock-short-transactions.md`) |

Reference: [Managing Connections](https://www.postgresql.org/docs/current/runtime-config-connection.html)
