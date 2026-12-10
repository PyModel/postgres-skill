---
title: Choose Wisely Between Enums, CHECK Constraints, Lookup Tables, Domains, and Range Types
impact: MEDIUM
impactDescription: Encodes domain invariants in the database without creating painful schema migrations
tags: enum, domain, range-types, multirange, check-constraint, lookup-table, custom-types, schema, hstore, inet, cidr, composite-types
---

## Choose Wisely Between Enums, `CHECK` Constraints, Lookup Tables, Domains, and Range Types

Encoding domain rules in PostgreSQL prevents invalid data across every service and script touching the database. Pick the right mechanism based on how often allowed values change.

### 1. Discrete Value Sets: Lookup Table vs `CHECK` vs Native `ENUM`

| Mechanism | Best for | Evolution / Migration Cost |
|-----------|----------|----------------------------|
| **Lookup table + FK** *(most flexible)* | Business statuses/categories that gain labels, metadata, admin editing, or deprecation | Plain `INSERT`/`UPDATE` — zero DDL! |
| **`text` + `CHECK (status IN (...))`** *(great default)* | Small developer-owned state machines that occasionally add/remove states | Lock-safe `ADD CONSTRAINT ... NOT VALID` → `VALIDATE` → drop old constraint. |
| **Native `CREATE TYPE ... AS ENUM`** | Truly fixed, compact (4-byte) sets (e.g., `currency_side`, `log_level`) | **Pitfalls:** Values **cannot be dropped** (`DROP VALUE` doesn't exist — requires type swap/rewrite); newly added values (`ALTER TYPE ... ADD VALUE`) cannot be used inside the same transaction they were created in. |

```sql
-- Preferred when values may evolve without rewrites: text + CHECK
CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT orders_status_chk
    CHECK (status IN ('pending', 'processing', 'shipped', 'delivered', 'cancelled'))
);
```

### 2. Domains — Reusable Validation Rules

```sql
CREATE DOMAIN non_empty_text AS text
  CHECK (btrim(value) <> '');

CREATE TABLE customers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  full_name non_empty_text NOT NULL
);
```

**Tradeoff:** Changing a domain's `CHECK` (`ALTER DOMAIN ... ADD CONSTRAINT`) scans and locks **every table column** using that domain (use `NOT VALID` + `VALIDATE CONSTRAINT`!). Also note PG 18+ `VIRTUAL` generated columns cannot use domain types.

### 3. Range Types — Intervals, Validity Windows, Price Bands

Always prefer built-in range types (`tstzrange`, `daterange`, `int8range`, `numrange`) over paired `start_at`/`end_at` columns — ranges enforce `lower <= upper` automatically and support half-open `[start, end)` bounds, overlap (`&&`), containment (`@>`), and multiranges (`tstzmultirange`).

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE reservations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id bigint NOT NULL,
  reservation_period tstzrange NOT NULL CHECK (NOT isempty(reservation_period)),
  price_range numrange,
  -- Prevents double-booking at the database level (requires btree_gist for room_id):
  CONSTRAINT reservations_no_overlap
    EXCLUDE USING gist (room_id WITH =, reservation_period WITH &&)
);

-- Overlap query uses the GiST index automatically
SELECT * FROM reservations
WHERE room_id = $1
  AND reservation_period && tstzrange($2, $3, '[)');
```

*(On **PostgreSQL 18+**, you can declare `PRIMARY KEY (room_id, reservation_period WITHOUT OVERLAPS)` and temporal `FOREIGN KEY (room_id, PERIOD stay_during)` natively — see `schema-design-system.md`.)*

### 4. Multiranges — Sets of Non-Contiguous Intervals (PG 14+)

Every range type has a multirange (`tstzmultirange`, `datemultirange`, `int8multirange`, ...). Use one for availability calendars, shift schedules, or "all periods this subscription was active" instead of child rows you must merge by hand.

```sql
-- Merge overlapping/adjacent bookings into one multirange per room (range_agg, PG 14+)
SELECT room_id, range_agg(reservation_period) AS busy
FROM reservations GROUP BY room_id;

-- Free time inside business hours = window minus busy (multirange difference)
SELECT tstzmultirange(tstzrange('2027-01-04 09:00Z', '2027-01-04 17:00Z')) - range_agg(reservation_period)
FROM reservations WHERE room_id = $1;

-- Unnest back into individual ranges
SELECT unnest(range_agg(reservation_period)) FROM reservations WHERE room_id = $1;
```

PG 19 adds `range_minus_multi()` / `multirange_minus_multi()`, returning a set of ranges when subtraction leaves gaps (plain `range - range` errors if the result would be non-contiguous). Multiranges support GiST indexes (`USING gist (busy)`) for `&&` and `@>`.

### 5. `inet` / `cidr` — IP Addresses and Networks

Store IPs as `inet` (host, optional mask) and networks as `cidr`, never as `text`: you get validation, compact storage, and containment operators.

| Operator | Meaning | Example |
|----------|---------|---------|
| `<<` / `<<=` | Is contained by (or equal) | `ip <<= '10.0.0.0/8'` |
| `>>` / `>>=` | Contains (or equal) | `allowlist.net >>= $1::inet` |
| `&&` | Contains or is contained by (overlap) | `net_a && net_b` |

```sql
CREATE TABLE ip_allowlist (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id bigint NOT NULL,
  net cidr NOT NULL
);
-- PG 15–18: name core inet_ops explicitly (it is not the default there; if btree_gist is
-- installed, its broken gist_inet_ops/gist_cidr_ops become the default GiST opclass)
CREATE INDEX CONCURRENTLY ip_allowlist_net_gist ON ip_allowlist USING gist (net inet_ops);
-- PG 19+: core GiST inet_ops is the default, so USING gist (net) picks it

SELECT 1 FROM ip_allowlist WHERE tenant_id = $1 AND net >>= $2::inet LIMIT 1;

-- Non-overlapping networks per tenant (btree_gist only for tenant_id's =):
-- EXCLUDE USING gist (tenant_id WITH =, net inet_ops WITH &&)
```

> **PG 19 upgrade blocker:** btree_gist's `inet`/`cidr` opclasses are broken (they can exclude rows that should match) and `pg_upgrade` to 19 **refuses** clusters with such indexes. Before upgrading, find them and rebuild with core `inet_ops` (`advanced-extensions.md`).

### 6. `hstore` and Composite Types

- **`hstore`** (contrib) is a flat `text → text` map. Prefer `jsonb` for new schemas (nesting, typed values, SQL/JSON, `advanced-jsonb.md`). `hstore` still fits flat string tags in existing schemas: smaller than `jsonb` for many short keys, GIN-indexable for `@>`, `?`, `?|`, `?&`:

```sql
CREATE EXTENSION IF NOT EXISTS hstore;
CREATE INDEX CONCURRENTLY assets_tags_gin ON assets USING gin (tags);   -- tags hstore
SELECT id FROM assets WHERE tags @> 'env=>prod, tier=>web';
```

- **Composite types** (`CREATE TYPE money_amount AS (amount_cents bigint, currency text)`) and every table's implicit row type are useful for function signatures and `RETURNS SETOF`. Access fields with `(col).field` (parentheses required). **Avoid composite-typed columns in hot tables:** fields can't carry their own `NOT NULL`/FK constraints, indexing needs expression indexes on `((col).field)`, and `ALTER TYPE` changes ripple through every table using it. Two plain columns plus a `CHECK` are almost always better.

Reference: [Enumerated Types](https://www.postgresql.org/docs/current/datatype-enum.html), [Domain Types](https://www.postgresql.org/docs/current/domains.html), [Range Types](https://www.postgresql.org/docs/current/rangetypes.html), [Range/Multirange Functions](https://www.postgresql.org/docs/current/functions-range.html), [Network Address Types](https://www.postgresql.org/docs/current/datatype-net-types.html), [hstore](https://www.postgresql.org/docs/current/hstore.html), [Composite Types](https://www.postgresql.org/docs/current/rowtypes.html)
