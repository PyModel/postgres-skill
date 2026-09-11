---
title: Security Basics
description: Parameterized queries and least-privilege roles
tags: postgres, security, sql-injection, parameterized-queries, roles, privileges, grant
---

# Security Basics

## Parameterized Queries — Always

String-concatenating input into SQL is the most common path to full database compromise. Bound parameters send query text and values separately; the server never re-parses input as SQL.

```sql
-- Bad: "SELECT * FROM account WHERE email = '" + input + "'"
--      input = "' OR '1'='1"  returns every row

-- Good: driver-level binding
SELECT * FROM account WHERE email = $1;
```

Identifiers (table/column names) cannot be bound. Validate them against an allowlist, or build DDL with `format('%I', name)` / `quote_ident()`. Never build query text from unvalidated input, even "just a column name". Named prepared statements under transaction pooling: `ps-connection-pooling.md`.

## Least Privilege

An application role with `ALL PRIVILEGES` (or superuser) turns any injection or leaked credential into total compromise. Grant only what each role does:

```sql
CREATE ROLE app_readonly NOLOGIN;
GRANT USAGE ON SCHEMA public TO app_readonly;
GRANT SELECT ON public.product, public.category TO app_readonly;

CREATE ROLE app_writer NOLOGIN;
GRANT USAGE ON SCHEMA public TO app_writer;
GRANT SELECT, INSERT, UPDATE ON public.purchase TO app_writer;
GRANT USAGE ON SEQUENCE purchase_id_seq TO app_writer;   -- no DELETE

CREATE ROLE app_user LOGIN PASSWORD '<from-secret-manager>';   -- never commit the literal
GRANT app_writer TO app_user;
```

Revoke the default grants on the `public` schema (PG 15+ already removes `CREATE` on `public` from `PUBLIC`; older versions do not):

```sql
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
```

Use `ALTER DEFAULT PRIVILEGES` so future tables inherit the same grants. For broad read-only or read-write access (BI, migrations) use the PG 14+ predefined roles `pg_read_all_data` / `pg_write_all_data` instead of hand-granting every table. Keep DDL/migration roles separate from runtime application roles; on PlanetScale, credentials are per-branch and per-role (`ps-connections.md`).

Tenant isolation at the row level: `row-level-security.md`.
