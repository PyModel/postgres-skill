---
title: Choose Appropriate Data Types and Storage Layout
impact: HIGH
impactDescription: Prevents integer overflow, timezone bugs, locale-dependent currency corruption, and storage bloat
tags: data-types, schema, storage, timestamptz, numeric, collation, toast, alignment
---

## Choose Appropriate Data Types and Storage Layout

Data type mistakes are among the most expensive defects to reverse on a live table (changing `int` → `bigint` rewrites the whole table under `ACCESS EXCLUSIVE`). Pick types deliberately at table creation.

**Incorrect:**

```sql
CREATE TABLE invoices (
  id integer,                -- overflows at 2.14B rows (and sequence exhaustion)
  code char(10),             -- space-padded fixed width, wastes bytes and surprises equality
  email varchar(255),        -- arbitrary cap with zero performance benefit over text
  issued_at timestamp,       -- strips timezone — breaks across DST/regions
  amount float8,             -- binary floating point rounds cents inaccurately
  legacy_total money,        -- locale-dependent lc_monetary! Breaks across servers
  is_paid varchar(5)         -- string pretending to be boolean
);
```

**Correct:**

```sql
CREATE TABLE invoices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issued_at timestamptz NOT NULL DEFAULT now(),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),  -- or numeric(12, 2)
  is_paid boolean NOT NULL DEFAULT false,
  code text NOT NULL CHECK (char_length(code) <= 32),
  email text NOT NULL
);
```

### Type Selection Rules & Pitfalls

- **Integers:** Default to `bigint` for primary/foreign keys and counters; use `integer` or `smallint` only for tightly bounded domain values (e.g., `http_status smallint`, `retry_count smallint`).
- **Strings:** Default to `text` (identical storage/speed to `varchar(n)` in Postgres). Express length limits with a `CHECK (char_length(col) <= N)` constraint — altering a `CHECK` is lock-safe, whereas shrinking `varchar(n)` rewrites the table. Never use `char(n)` (`bpchar`).
- **Case-insensitive text:** Prefer an explicit `lower(email)` expression index (`query-expression-indexes.md`) or a nondeterministic ICU collation (`CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);`) over legacy `citext`. Nondeterministic collations do not support regex matching on any version; `LIKE` works only on **PG 18+** (PG 15–17 reject `LIKE` too). B-tree deduplication is disabled for such indexes. PG 18 also adds `casefold()` for case-insensitive comparison of Unicode text.
- **Timestamps:**
  - **Past/instant events** (`created_at`, `paid_at`): always `timestamptz` (stored as UTC microseconds, converted on display).
  - **Future local wall-clock schedules** ("09:00 AM America/New_York every Monday", whose UTC offset shifts if DST rules change): store local `timestamp` (without time zone) **plus** an explicit IANA `timezone text` column!
- **Money:** Use `numeric(p, s)` (exact decimal arithmetic, FX rates, fractional cents) or `bigint` minor units (`amount_cents`) paired with an ISO-4217 `currency_code text` column. Never use `real`/`double precision` or Postgres's `money` type.
- **Large files/blobs:** Store files in object storage (S3/R2/GCS) and keep metadata + URL/key in Postgres, not multi-MB `bytea` columns.

### Storage Optimizations for Very Large Tables (>100M Rows)

- **Column alignment ("column tetris"):** Postgres aligns fixed-size columns on CPU word boundaries (8-byte `bigint`/`timestamptz`/`double precision`, 4-byte `int`/`date`, 2-byte `smallint`, 1-byte `boolean`, then variable-length `text`/`jsonb`/`numeric`). Ordering `NOT NULL` fixed-width columns largest-to-smallest can reduce alignment padding; measure pg_column_size on representative rows.
- **TOAST compression:** Values exceeding ~2 KB are compressed and/or stored out-of-line in TOAST tables. `lz4` (PG 14+, needs a `--with-lz4` build) compresses and decompresses much faster than `pglz`.
  - **PG 19 default:** `default_toast_compression` is `lz4` when the server was built with lz4, otherwise `pglz` (PG 15–18 default: `pglz`). Check with `SHOW default_toast_compression;`.
  - **PG 15–18:** opt in with `ALTER SYSTEM SET default_toast_compression = 'lz4'; SELECT pg_reload_conf();` or per column `ALTER TABLE t ALTER COLUMN payload SET COMPRESSION lz4;` (metadata-only).
  - **Only newly written values use the new method.** Existing values keep their old compression: `VACUUM FULL`, PG 19 `REPACK`, `INSERT ... SELECT`, and no-op `UPDATE ... SET col = col` all copy compressed values as-is (verified on PG 19.0). Values are recompressed only when the value itself is rebuilt (an `UPDATE` that changes it) or on `pg_dump`/`pg_restore`. Inspect with `SELECT pg_column_compression(payload), count(*) FROM t GROUP BY 1;`.
  - TOAST storage strategies (`PLAIN`/`MAIN`/`EXTERNAL`/`EXTENDED`), `toast_tuple_target`, and `SET STORAGE EXTERNAL` for fast substring access: see `internals-storage-mvcc.md`.

Reference: [Data Types](https://www.postgresql.org/docs/current/datatype.html), [TOAST](https://www.postgresql.org/docs/current/storage-toast.html), [Nondeterministic Collations](https://www.postgresql.org/docs/current/collation.html#COLLATION-NONDETERMINISTIC), [default_toast_compression](https://www.postgresql.org/docs/current/runtime-config-client.html)
