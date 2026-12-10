---
title: Use Parameterized Queries and Allowlisted Identifiers Exclusively
impact: CRITICAL
impactDescription: Eliminates SQL injection across both query values and dynamic DDL/sorting
tags: security, sql-injection, parameterized-queries, format, identifiers
---

## Use Parameterized Queries and Allowlisted Identifiers Exclusively

Concatenating untrusted input into SQL text is the primary cause of total database compromise. Bound parameters transmit query structure and data values separately so user input is never parsed as SQL.

**Incorrect (string interpolation / concatenation):**

```sql
-- Application builds raw SQL string:
"SELECT * FROM users WHERE email = '" + userInput + "'"
-- userInput = "' OR '1'='1" bypasses filtering completely
```

**Correct (wire-protocol bound parameters):**

```sql
SELECT id, email FROM users WHERE email = $1;
-- Application passes userInput strictly via bind parameters ($1, $2, ...)
```

### Handling Dynamic Identifiers (Table Names, Column Names, `ORDER BY`)

Bind parameters (`$1`) work only for **values**, never for table names, column names, or sort directions.

1. **Application queries (dynamic `ORDER BY` / filters):** Map user input against a strict **hardcoded allowlist** (enum/switch) in application code before choosing a literal SQL fragment — never pass raw user strings into `ORDER BY`.
2. **PL/pgSQL dynamic SQL (`EXECUTE`):** Use `format()` with `%I` for identifiers, `%L` for literals, and `USING` for runtime values — never `%s` for untrusted input:

```sql
-- Safe dynamic SQL inside PL/pgSQL
EXECUTE format('SELECT count(*) FROM %I.%I WHERE status = $1', schema_name, table_name)
INTO row_count
USING target_status;
```

Reference: [PQexecParams](https://www.postgresql.org/docs/current/libpq-exec.html#LIBPQ-PQEXECPARAMS), [Dynamic Commands in PL/pgSQL](https://www.postgresql.org/docs/current/plpgsql-statements.html#PLPGSQL-STATEMENTS-EXECUTING-DYN)
