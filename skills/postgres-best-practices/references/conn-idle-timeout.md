---
title: Configure Idle, Statement, Lock, and Transaction Timeouts
impact: HIGH
impactDescription: Reclaims leaked connections, unblocks VACUUM, and prevents runaway transactions
tags: connections, timeout, idle, transaction-timeout, lock-timeout, resource-management
---

## Configure Idle, Statement, Lock, and Transaction Timeouts

An `idle in transaction` session pins the global MVCC xmin horizon — blocking `VACUUM` from reclaiming dead tuples across the *entire* database — and holds row/table locks indefinitely. Even an *active* runaway transaction looping fast statements can hold snapshots and locks for hours without tripping `statement_timeout` or `idle_in_transaction_session_timeout`.

**Incorrect (all timeouts left at `0` / disabled):**

```sql
SHOW idle_in_transaction_session_timeout;  -- 0
SHOW transaction_timeout;                  -- 0 (PG 17+)
SHOW statement_timeout;                    -- 0

SELECT pid, state, now() - xact_start AS xact_age, query
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY xact_age DESC;
```

Apply defaults to the PostgreSQL login that opens each backend in the target database. Here `app_login` serves pooled requests, `deploy_login` assumes the migration role after login, and `analytics_login` connects directly with analytics privileges. Substitute the actual backend login when a pooler forces a shared user. Separate backend identities are needed for workloads with different login defaults.

<!-- recipe: login-timeouts -->

```sql
-- Runtime login
ALTER ROLE app_login IN DATABASE mydb SET statement_timeout = '15s';
ALTER ROLE app_login IN DATABASE mydb SET lock_timeout = '3s';
ALTER ROLE app_login IN DATABASE mydb SET idle_in_transaction_session_timeout = '30s';
-- Let the pooler retire idle app_login sessions.

-- Give batch/migration roles their own explicit limits
ALTER ROLE deploy_login IN DATABASE mydb SET statement_timeout = '0';
ALTER ROLE deploy_login IN DATABASE mydb SET lock_timeout = '2s';
ALTER ROLE deploy_login IN DATABASE mydb SET idle_in_transaction_session_timeout = '5min';

-- idle_session_timeout ONLY for roles that connect directly (humans, ad-hoc tools)
ALTER ROLE analytics_login IN DATABASE mydb SET idle_session_timeout = '30min';
```

PostgreSQL 17 and later also support a cap on total transaction duration.

<!-- recipe: runtime-transaction-timeout -->
```sql
ALTER ROLE app_login IN DATABASE mydb SET transaction_timeout = '60s';
```

Recycle existing server connections. Through each actual client route, start a new transaction and verify `session_user`, `current_database()` and the effective values with `SHOW`. A new client can reuse an old backend in transaction pooling. Check after recycling every backend and without client startup options overriding these settings.

### `idle_session_timeout`: Direct-Connect Roles Only

`idle_session_timeout` (PG 14+) terminates a session idle *outside* a transaction. The docs warn against enforcing it on connections made through pooling software or middleware, which may not react well to unexpected connection closure: a client routed to a server connection that Postgres already closed can get an error mid-request. An idle session with no open transaction costs little (memory, a connection slot), so:

- **Pooled logins (`app_login`):** leave `idle_session_timeout = 0`; let the pooler retire idle server connections (`server_idle_timeout` in PgBouncer).
- **Direct-connect roles** (psql users, BI tools, `analytics_login` when not pooled): set it per role to reclaim forgotten sessions.
- Never set it cluster-wide in `postgresql.conf` if any pooler connects to the cluster.

### Inspect Long-Running & Stale Connections

```sql
-- Active queries running > 5 minutes (exclude current session before cancelling/terminating)
SELECT pid, usename, application_name, client_addr,
       now() - query_start AS duration, wait_event_type, wait_event,
       left(query, 120) AS query
FROM pg_stat_activity
WHERE state = 'active'
  AND now() - query_start > interval '5 minutes'
  AND pid != pg_backend_pid()
ORDER BY duration DESC;

-- Long-idle direct connections (> 10 minutes) holding backend slots/memory
SELECT pid, usename, application_name, client_addr,
       now() - state_change AS idle_duration, left(query, 100) AS last_query
FROM pg_stat_activity
WHERE state = 'idle'
  AND now() - state_change > interval '10 minutes'
ORDER BY idle_duration DESC;
```

### Match Pooler Timeouts

Configure complementary timeouts in your pooler so dead clients don't pile up in front of Postgres and idle server connections are closed by the pooler, not by Postgres:

```ini
# pgbouncer.ini
server_idle_timeout = 60     # pooler closes idle server connections (replaces idle_session_timeout)
client_idle_timeout = 300
query_wait_timeout = 30
```

Reference: [Client Connection Defaults](https://www.postgresql.org/docs/current/runtime-config-client.html), [idle_session_timeout](https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-IDLE-SESSION-TIMEOUT)
