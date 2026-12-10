---
title: Apply the Principle of Least Privilege
impact: MEDIUM-HIGH
impactDescription: Limits blast radius of leaked credentials, ensures RLS enforcement, and prevents schema tampering
tags: privileges, security, roles, permissions, grant, default-privileges, predefined-roles, maintain, search-path, granted-by
---

## Apply the Principle of Least Privilege

Running application connections as a superuser, table owner, or role with blanket grants turns any credential leak or query bug into full data destruction or silent RLS bypass. Separate **migration/owner roles** from **runtime application roles**, and log in only through narrow login roles.

**Canonical roles used across this skill:**

| Role | LOGIN? | Purpose |
|------|--------|---------|
| `app_migrator` | No (`SET ROLE` into it) | Owns schemas/tables, runs DDL migrations |
| `app_runtime` | No | OLTP reads/writes for the application, subject to RLS |
| `app_readonly` | No | Read-only app features (`SELECT` only) |
| `analytics_ro` | No | Reporting/BI; separate pool, connection limit, and timeouts |
| `app_login`, `deploy_login`, ... | Yes | Login roles that are members of exactly the group roles they need |

**Incorrect (table owner or blanket privileges used at runtime):**

```sql
-- Connecting as postgres/table owner bypasses RLS unless FORCED (and superuser ALWAYS bypasses RLS),
-- and permits DROP TABLE / ALTER TABLE!
-- Even on a non-owner role, blanket ALL permits TRUNCATE and DELETE across every table:
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO app_runtime;
```

*(Note: `GRANT ALL ON TABLE` grants `SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER` plus **`MAINTAIN`** on PG 17+ — not `DROP`/`ALTER`, which require table ownership. `MAINTAIN` permits `VACUUM`, `ANALYZE`, `REINDEX`, `CLUSTER`, `REFRESH MATERIALIZED VIEW`, and `LOCK TABLE` in **any** lock mode; PG 19 adds `REPACK` and the statistics-manipulation functions. A runtime role holding it can take `ACCESS EXCLUSIVE` locks.)*

**Correct (separate owner/migrator from narrow runtime roles):**

```sql
-- 1. Owner role for schema objects and migrations (never used by web servers)
CREATE ROLE app_migrator NOLOGIN;
ALTER SCHEMA public OWNER TO app_migrator;

-- 2. Narrow group roles (explicitly NOBYPASSRLS)
CREATE ROLE app_readonly NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO app_readonly;
GRANT SELECT ON public.products, public.categories TO app_readonly;

CREATE ROLE app_runtime NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON public.orders TO app_runtime;
GRANT USAGE, SELECT ON SEQUENCE public.orders_id_seq TO app_runtime;
-- Omit DELETE, TRUNCATE, and MAINTAIN unless explicitly required

CREATE ROLE analytics_ro NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO analytics_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO analytics_ro;

-- 3. Login roles inherit only what they need; scram-sha-256 (security-authentication-tls.md)
CREATE ROLE app_login LOGIN NOBYPASSRLS CONNECTION LIMIT 200 PASSWORD :'app_login_password';
GRANT app_runtime TO app_login;

CREATE ROLE deploy_login LOGIN NOINHERIT PASSWORD :'deploy_login_password';
GRANT app_migrator TO deploy_login WITH INHERIT FALSE, SET TRUE;   -- PG 16+ grant options
```

### Run Migrations via `SET ROLE app_migrator`

Objects are owned by whoever creates them. Migrations must create objects **as `app_migrator`**, or later default privileges and ownership checks break:

```sql
-- Session of deploy_login (the migration tool's connection):
SET ROLE app_migrator;
CREATE TABLE public.invoices (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
RESET ROLE;
```

### Set `ALTER DEFAULT PRIVILEGES` for Future Tables

`GRANT ... ON ALL TABLES` only covers tables that exist *today*. Bind default privileges to the **role that creates tables** (`app_migrator`):

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO app_readonly, analytics_ro;
```

**PG 19 `GRANTED BY` on object privileges:** `GRANT ... GRANTED BY app_migrator` records the grant as made by that role (the issuer must inherit its privileges). Use it so grants show the owner role as grantor instead of whichever admin ran the migration, keeping the grant chain independent of individual accounts.

### Predefined Roles Instead of Superuser

| Role | Grants | Typical grantee |
|------|--------|-----------------|
| `pg_monitor` | Read all monitoring views/settings (`pg_read_all_settings`, `pg_read_all_stats`, `pg_stat_scan_tables`) | Monitoring agent |
| `pg_read_all_data` / `pg_write_all_data` | `SELECT` / `INSERT, UPDATE, DELETE` on all tables, views, sequences (and large objects on PG 19) plus schema `USAGE`; **does not bypass RLS** | Backup/ETL/audit roles |
| `pg_maintain` (PG 17+) | `MAINTAIN` on every relation (PG 19: incl. `REPACK`) | Maintenance jobs |
| `pg_signal_backend` | Cancel/terminate non-superuser backends | On-call / pooler admin |
| `pg_use_reserved_connections` (PG 16+) | Use `reserved_connections` slots | Ops roles |
| `pg_create_subscription` (PG 16+) | `CREATE SUBSCRIPTION` with database `CREATE` | Logical replication operator |
| `pg_checkpoint` (PG 15+) | Run `CHECKPOINT` | Ops |

```sql
CREATE ROLE monitoring_login LOGIN PASSWORD :'monitoring_password';
GRANT pg_monitor TO monitoring_login;
```

### `search_path` and `public` Schema Hardening

- **PostgreSQL 15+** revokes `CREATE` on schema `public` from `PUBLIC` by default, leaving only `USAGE`. On clusters upgraded from older versions, run `REVOKE CREATE ON SCHEMA public FROM PUBLIC;` and `REVOKE ALL ON DATABASE mydb FROM PUBLIC;` (granting `CONNECT` explicitly to login/group roles).
- Configure the actual login in the target database. Membership in a NOLOGIN role and `SET ROLE` do not apply its login settings. Use only schemas with trusted owners and CREATE grants. Recycle pool connections and verify `SELECT session_user, current_user, current_database(), current_schemas(true)` through a newly acquired connection.

<!-- recipe: login-path -->
```sql
ALTER ROLE app_login IN DATABASE mydb SET search_path = pg_catalog, app, pg_temp;
```

- **In every `SECURITY DEFINER` function:** use `SET search_path = ''` (schema-qualifying every object) or `SET search_path = pg_catalog, pg_temp` with **`pg_temp` explicitly listed last**. If `pg_temp` is omitted from a non-empty `search_path`, PostgreSQL implicitly searches `pg_temp` **first** for relations and data types, allowing session temporary tables to shadow intended objects (`advanced-functions-triggers-notify.md`).
- Only `REVOKE USAGE ON SCHEMA public FROM PUBLIC;` if you grant `USAGE` back to every role calling extension functions installed in `public` — otherwise queries using `pg_trgm` or `citext` fail with permission denied.
- Restrict `EXECUTE` on sensitive functions: `REVOKE ALL ON FUNCTION ... FROM PUBLIC;` (functions are executable by `PUBLIC` by default; fix it for new ones with `ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`).

### Audit Who Can Do What

```sql
-- Table privileges per grantee from the ACL (information_schema.role_table_grants omits MAINTAIN)
SELECT a.grantee::regrole AS grantee, c.oid::regclass AS table_name,
       string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS privs
FROM pg_class c
CROSS JOIN LATERAL aclexplode(c.relacl) a
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') AND a.grantee <> 0  -- 0 = PUBLIC
GROUP BY 1, 2 ORDER BY 1, 2;

-- Role memberships (who inherits which group roles)
SELECT r.rolname AS group_role, m.rolname AS member, am.admin_option
FROM pg_auth_members am
JOIN pg_roles r ON r.oid = am.roleid
JOIN pg_roles m ON m.oid = am.member
ORDER BY r.rolname, m.rolname;

-- Elevated roles (superuser, BYPASSRLS, CREATEDB, CREATEROLE, connection limits, expiry)
SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin,
       rolconnlimit, rolvaliduntil
FROM pg_roles
WHERE rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole
ORDER BY rolname;
```

Reference: [GRANT](https://www.postgresql.org/docs/current/sql-grant.html), [Privileges](https://www.postgresql.org/docs/current/ddl-priv.html), [Predefined Roles](https://www.postgresql.org/docs/current/predefined-roles.html), [ALTER DEFAULT PRIVILEGES](https://www.postgresql.org/docs/current/sql-alterdefaultprivileges.html), [Schemas & search_path](https://www.postgresql.org/docs/current/ddl-schemas.html), [Database Roles](https://www.postgresql.org/docs/current/user-manag.html)
