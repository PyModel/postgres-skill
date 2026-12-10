---
title: Use Lowercase snake_case Identifiers Within the 63-Byte Limit
impact: MEDIUM
impactDescription: Eliminates quoting bugs across ORMs/SQL tools and silent identifier truncation collisions
tags: naming, identifiers, case-sensitivity, namedatalen, schema, conventions
---

## Use Lowercase `snake_case` Identifiers Within the 63-Byte Limit

PostgreSQL folds **unquoted** identifiers to lowercase while preserving exact case for **quoted** identifiers. Mixing quoted camelCase with unquoted SQL produces constant `"relation does not exist"` errors across ORMs, BI tools, and psql.

**Incorrect (quoted mixed-case identifiers):**

```sql
CREATE TABLE "Users" (
  "userId" bigint PRIMARY KEY,
  "firstName" text
);

SELECT firstName FROM Users;
-- ERROR: relation "users" does not exist
```

**Correct (unquoted lowercase `snake_case`):**

```sql
CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  first_name text NOT NULL
);

SELECT id, first_name FROM users WHERE id = $1;
```

### Additional Identifier Pitfalls

- **63-byte silent truncation (`NAMEDATALEN - 1`):** PostgreSQL silently truncates identifiers longer than 63 bytes! Long auto-generated index or constraint names (e.g., `organization_billing_subscriptions_customer_stripe_price_id_key`) can silently collide or break idempotent `pg_constraint` lookups (`schema-constraints.md`). Keep table, column, constraint, and index names concise and predictable (≤63 bytes).
- **Avoid SQL reserved words** (`user`, `order`, `group`, `check`, `default`, `offset`, `limit`) as unquoted table or column names — use `users`, `orders`, `sort_order`, etc.
- **Schema-qualify in `SECURITY DEFINER` functions and harden `search_path`:** Unqualified identifiers resolve via `search_path` (including `pg_temp` if not guarded), creating object-shadowing and hijack risks (`internals-storage-mvcc.md`, `security-privileges.md`).
- **Legacy mixed-case databases:** If renaming existing tables isn't feasible immediately, expose lowercase `security_invoker = true` views during migration rather than spreading new quoted identifiers.

Reference: [Identifiers and Key Words](https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS)
