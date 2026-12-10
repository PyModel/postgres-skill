---
title: PlanetScale Postgres Operations Addendum (Optional)
impact: LOW
impactDescription: Host-specific pooling, TLS, extension, MCP, and CLI workflows when deploying on PlanetScale Postgres
tags: planetscale, pgbouncer, pscale, insights, mcp, extensions, connections, managed-postgres
---

## PlanetScale Postgres Operations Addendum (Optional)

Read this reference **only** when the user's database is hosted on PlanetScale Postgres. Core PostgreSQL rules (`conn-pooling.md`, `security-authentication-tls.md`, `monitor-pg-stat-statements.md`) still apply.

### 1. Direct vs Pooled Connections & TLS

| Endpoint | Port | Use for |
|----------|------|---------|
| **PgBouncer (pooled)** | `6432` | OLTP application traffic (transaction pooling mode) |
| **Direct Postgres** | `5432` | Migrations / DDL, `pg_dump`, analytics, `LISTEN/NOTIFY`, temp tables, session-state maintenance |

```bash
# Direct connection (5432) — TLS required; use verify-full + direct negotiation (PG 17+)
psql 'postgresql://<role>.<branch_id>:<password>@<host>.horizon.psdb.cloud:5432/<db>?sslmode=verify-full&sslrootcert=system&sslnegotiation=direct'

# Local PgBouncer (same credentials, port 6432; runs on primary node)
psql 'host=<host>.horizon.psdb.cloud port=6432 user=<role>.<branch_id> dbname=<db> sslmode=verify-full sslrootcert=system sslnegotiation=direct'

# Dedicated primary or replica PgBouncer (append |<pool-name> to username)
psql 'host=<host>.horizon.psdb.cloud port=6432 user=<role>.<branch_id>|write-pool dbname=<db> sslmode=verify-full sslrootcert=system sslnegotiation=direct'
```

- **Three PgBouncer topologies:** **Local** (co-located on primary, included), **Dedicated Primary** (separate node; survives most resizes/failovers), **Dedicated Replica** (read-only traffic with AZ affinity).
- **Prepared statements on 6432:** PlanetScale PgBouncer enables `max_prepared_statements` (default 200), so protocol-level named statements (pgx v5, asyncpg, JDBC, npgsql) work automatically; SQL-level `PREPARE`/`EXECUTE` across transactions still fails (`conn-prepared-statements.md`).
- **Never run session-level `SET` on port 6432:** Use direct port `5432` for maintenance or `BEGIN; SET LOCAL ...; COMMIT;` (`conn-pooling.md`).
- **Role format:** Credentials are branch-specific (`<role>.<branch_id>`) and cannot be recovered after creation.

### 2. Extensions

Check current supported extensions before schema design depends on one (`https://planetscale.com/docs/postgres/extensions`). Some extensions must be enabled in **Clusters > Extensions** (may require restart) before running:

```sql
CREATE EXTENSION IF NOT EXISTS <extension_name>;
```

### 3. Query Insights, MCP Server & `pscale` CLI

When the PlanetScale MCP server is configured, prefer its read-only tools (`planetscale_get_branch_schema`, `planetscale_execute_read_query`, `planetscale_get_insights`, `planetscale_list_schema_recommendations`, `planetscale_search_documentation`) over manual CLI scraping.

```bash
# Core pscale Postgres workflows
pscale database list
pscale branch list <db>
pscale branch schema <db> <branch>
pscale role create <db> <branch> <name>
pscale shell <db> <branch>
pscale backup list <db> <branch>

# Query patterns & schema lint via authenticated `pscale api`
pscale api "organizations/{org}/databases/{db}/branches/{branch}/query-patterns-reports" --method POST --org <org>
pscale api "organizations/{org}/databases/{db}/branches/{branch}/query-patterns-reports/{id}/status" --org <org>
pscale api "organizations/{org}/databases/{db}/branches/{branch}/query-patterns-reports/{id}" --org <org>
pscale api "organizations/{org}/databases/{db}/branches/{branch}/schema/lint" --org <org>
```

- **Human confirmation required:** Ensure the operation is authorized before running `pscale branch delete`, dropping indexes/partitions, or archiving/deleting data.
- **Triage focus in Insights:** High `rows_read / rows_returned` (missing index), high `total_time_s` (optimization target), high `count` on identical patterns (N+1), and `indexed: false` (full scan). `pginsights.raw_queries` and `pginsights.normalize_schema_names` are configurable under Extensions.

Reference: [PlanetScale Postgres Docs](https://planetscale.com/docs/postgres)
