---
title: PostgreSQL Schema Design
description: Schema design guide
tags: postgres, schema, primary-keys, data-types, foreign-keys, constraints, domains, range-types, naming
---

# Schema Design

## Primary Keys

Prefer `BIGINT GENERATED ALWAYS AS IDENTITY` (SQL-standard; `SERIAL` still works but is legacy). Avoid random UUIDs (UUIDv4) as primary keys; use `uuidv7()` (built in on PG 18+, otherwise a UUIDv7 generator function) when IDs must be generated client-side or across services.

```sql
CREATE TABLE account (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email TEXT NOT NULL UNIQUE
);

-- Distributed / client-generated IDs: time-ordered UUIDv7 keeps insert locality
CREATE TABLE purchase (
  id UUID DEFAULT uuidv7() PRIMARY KEY
);
```

A monotonically increasing key inserts at the right edge of the B-tree; a random key (UUIDv4) scatters inserts across the whole index, causing page splits, fragmentation, and bloat. UUIDs are also larger (16 vs 8 bytes) and slow joins. If row counts or ordering must stay private, expose a separate opaque public identifier instead of the sequential ID.

## Data Types

| Use | Avoid |
| --- | --- |
| `TEXT` (add a `CHECK (length(col) <= n)` only if the limit is a real business rule) | `VARCHAR(n)` with arbitrary limits |
| `BIGINT` for all IDs and foreign keys, even on small tables | `INTEGER` IDs (overflow at ~2.1B) |
| `TIMESTAMPTZ` | `TIMESTAMP` without time zone |
| `NUMERIC` for money | `FLOAT` / `DOUBLE PRECISION` for money |
| `BOOLEAN` | strings standing in for booleans |
| `JSONB` for the genuinely variable part of a row | JSONB as a replacement for typed columns |
| `TEXT` + `CHECK` for enums | Native `ENUM` (adding a value is a migration) |

Prefer CHECK constraints over ENUM types — they're easier to modify:

```sql
CREATE TABLE purchase (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'shipped', 'delivered'))
);
```

A native `ENUM` is acceptable only for value sets that never change. If values need admin control, localization, or per-row metadata, use a lookup table with a foreign key.

## Domains and Range Types

A `DOMAIN` centralizes a `CHECK` so every column that uses it enforces the same rule:

```sql
CREATE DOMAIN email_address AS TEXT
  CHECK (VALUE ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$');
```

Range types (`TSTZRANGE`, `NUMRANGE`, ...) model intervals directly. Pair them with a GiST index, or an exclusion constraint when overlaps must be forbidden:

```sql
CREATE TABLE reservation (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id BIGINT NOT NULL,
  period TSTZRANGE NOT NULL,
  EXCLUDE USING GIST (room_id WITH =, period WITH &&)
);
```

## Foreign Keys

- Always index FK columns (PostgreSQL does not auto-create these) — every JOIN and every `ON DELETE CASCADE` from the parent otherwise seq-scans the child table
- Avoid circular FK dependencies
- Suggestion: use `ON DELETE CASCADE` or `ON DELETE SET NULL` explicitly

```sql
CREATE TABLE purchase (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customer(id) ON DELETE CASCADE
);
CREATE INDEX purchase_customer_id_idx ON purchase (customer_id);
```

Audit query for FK columns missing an index: `index-optimization.md`.

## Naming Conventions

- Tables: singular snake_case (`user_account`, `order_item`). Avoid reserved words (`user`, `order`, `group`) — they must be quoted forever
- Columns: singular snake_case (`created_at`, `user_id`)
- Indexes: `{table}_{column}_idx`
- Constraints: `{table}_{column}_{type}` (e.g., `purchase_status_check`)
- Lowercase and unquoted, always. Postgres folds unquoted identifiers to lowercase but preserves case for quoted ones; a `"userId"` column must be quoted in every query and breaks unquoted SQL with `relation does not exist`. Watch for ORMs defaulting to camelCase and GUI tools that quote automatically. If a mixed-case schema can't be renamed, expose a lowercase view rather than spreading quoted identifiers.

## General Guidelines

- Add `NOT NULL` to as many columns as possible
- Add `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` to all tables
- Use `BIGINT` for all IDs and foreign keys, even on small tables
- Keep tables normalized; denormalize only for proven hot read paths
- `UNIQUE` treats NULLs as distinct by default; use `UNIQUE NULLS NOT DISTINCT` (PG 15+) when at most one NULL should be allowed
- Keep core relational fields (anything with FKs, uniqueness, heavy filtering/joins) as typed columns; JSONB is for the variable remainder — `jsonb.md`
- Schema changes: `migrations.md` for idempotent constraints, `NOT VALID`, and concurrent DDL
