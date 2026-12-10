---
title: Relational Database Design System & Schema Patterns
impact: CRITICAL
impactDescription: Prevents structural data corruption, query bottlenecks, and unmaintainable migrations
tags: schema-design, normalization, modeling, multi-tenant, soft-deletes, generated-columns, temporal
---

## Relational Database Design System & Schema Patterns

Good PostgreSQL performance starts at schema design. Indexes and query rewrites cannot rescue a data model that drops invariants, scatters foreign keys, or forces joins through untyped blobs.

### 1. Start in 3NF/BCNF — Denormalize Only With Evidence

Normalize first so every fact has **one source of truth**, enforced by primary keys, foreign keys, `UNIQUE`, and `CHECK` constraints. Only introduce denormalization (cached counters, materialized views, snapshot columns like `order_items.unit_price_at_purchase`) when either:

- It is a **historical business fact** (the price paid at checkout must not change when catalog price updates), or
- `EXPLAIN (ANALYZE, BUFFERS)` proves a join/aggregation bottleneck that indexing cannot resolve — paired with a single-writer maintenance mechanism (trigger, generated column, or scheduled materialized view refresh).

Worked 1NF→BCNF examples, 1:1 / 1:N / M:N patterns, the FK action matrix (`CASCADE`, `SET NULL (cols)`, `RESTRICT` vs `NO ACTION`), and OLTP vs OLAP (star schema, SCD-2) live in `schema-modeling-relationships.md`.

### 2. Avoid Structural Anti-Patterns

#### Polymorphic Associations (`entity_type` + `entity_id`)

**Incorrect (no foreign key possible — orphan rows inevitable):**

```sql
CREATE TABLE comments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type text NOT NULL,  -- 'post' | 'video' | 'photo'
  entity_id bigint NOT NULL,  -- cannot reference three tables!
  body text NOT NULL
);
```

**Correct — pick based on cardinality:**

```sql
-- Option A: Exclusive arc (few target types, FK enforced + exactly-one CHECK)
CREATE TABLE comments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id bigint REFERENCES posts(id) ON DELETE CASCADE,
  video_id bigint REFERENCES videos(id) ON DELETE CASCADE,
  body text NOT NULL,
  CONSTRAINT comments_exactly_one_parent CHECK (num_nonnulls(post_id, video_id) = 1)
);
CREATE INDEX comments_post_id_idx ON comments (post_id) WHERE post_id IS NOT NULL;
CREATE INDEX comments_video_id_idx ON comments (video_id) WHERE video_id IS NOT NULL;
-- Partial `WHERE fk IS NOT NULL` indexes DO serve FK checks and joins: the RI lookup
-- `fk = $1` is strict, so it implies `fk IS NOT NULL` (schema-foreign-key-indexes.md).

-- Option B: Join tables (post_comments, video_comments) or shared supertype table
-- when parent types grow frequently.
```

#### Entity-Attribute-Value (EAV) & God Tables

Avoid storing arbitrary key/value pairs in `(entity_id, attr_name, attr_value text)` tables — they destroy type safety, `CHECK` constraints, planner statistics, and join performance. Keep known attributes as typed columns and put genuinely sparse/user-defined metadata in a single `jsonb` column with a `CHECK` or application schema validation.

#### Soft Deletes (`deleted_at`)

Soft deletes silently break three core guarantees if added naively:
1. `UNIQUE (email)` rejects re-registering an email after soft-delete.
2. Foreign keys and `ON DELETE CASCADE` no longer protect or clean up children.
3. Every query and index carries dead rows forever unless filtered.

**Better patterns:**

```sql
-- If rows must stay in-table: enforce uniqueness only for live rows
CREATE UNIQUE INDEX users_active_email_uidx
  ON users (lower(email))
  WHERE deleted_at IS NULL;

-- Better for high-churn tables: move deleted rows to an archive table
-- (or event/audit log) via DELETE ... RETURNING inside a CTE so the hot
-- table and all its indexes stay small and FK integrity holds naturally.
WITH deleted AS (
  DELETE FROM users WHERE id = $1 RETURNING *
)
INSERT INTO users_archive (id, email, payload, deleted_at)
SELECT id, email, to_jsonb(deleted), now() FROM deleted;
```

### 3. Multi-Tenant Architecture Patterns

| Pattern | When to use | Key design rule |
|---------|-------------|-----------------|
| **Shared schema + `tenant_id`** (default) | Hundreds to millions of tenants (SaaS) | Include `tenant_id` in every tenant table, enforce RLS (`security-rls-basics.md`), and lead composite PKs/FKs/indexes with `tenant_id`. |
| **Schema-per-tenant** | Small tenant count (<100–200) with strict customization | Avoid at high counts: catalog bloat (`pg_class`/`pg_attribute`), slow migrations across schemas, degraded connection pool reuse. |
| **Database-per-tenant** | Enterprise/regulated hard isolation or residency | Operational overhead per DB; pool per database; clean blast-radius and independent backup/restore. |

In shared-schema multi-tenancy, composite foreign keys `(tenant_id, parent_id)` prevent cross-tenant linking at the database level:

```sql
CREATE TABLE projects (
  tenant_id bigint NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  name text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE tasks (
  tenant_id bigint NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  project_id bigint NOT NULL,
  title text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);
CREATE INDEX tasks_tenant_project_idx ON tasks (tenant_id, project_id);
```

### 4. Generated Columns: `VIRTUAL` vs `STORED` (PG 18+)

Starting in **PostgreSQL 18**, `GENERATED ALWAYS AS (...)` defaults to **`VIRTUAL`** (computed on read, zero disk space, no write amplification).

```sql
CREATE TABLE line_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  qty integer NOT NULL CHECK (qty > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
  -- PG 18+: VIRTUAL by default (zero storage, computed on read)
  subtotal_cents bigint GENERATED ALWAYS AS (qty * unit_price_cents) VIRTUAL,
  -- Must be STORED if you need an index, UNIQUE, FK, or logical replication
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', description)) STORED,
  description text NOT NULL
);
```

**Critical PG 18–19 Pitfall:** You **cannot** create indexes, `UNIQUE`, `PRIMARY KEY`, or `FOREIGN KEY` constraints on `VIRTUAL` generated columns, nor logically replicate them, and their expressions may use only built-in functions/types (no user-defined types or functions, no domains). `NOT NULL` and `CHECK` constraints **are** allowed on virtual columns (PG 19 also lets `ALTER COLUMN ... SET EXPRESSION` succeed on virtual columns with `CHECK` constraints, scanning to re-verify them). Use `STORED` or an expression index on the base columns when indexing is needed. (PG 19 allows `CREATE STATISTICS` on virtual generated columns.)

**Lock warning:** `ALTER TABLE ... ADD COLUMN ... GENERATED ALWAYS AS (...) STORED` on an existing table **rewrites the whole table under `ACCESS EXCLUSIVE`**. Adding a `VIRTUAL` column is metadata-only. For large live tables, use a plain column + trigger + batched backfill (`advanced-full-text-search.md`).

### 5. Temporal & Non-Overlapping Data (PG 18+ & Pre-18)

Model validity windows as `tstzrange` or `daterange` (half-open `[start, end)`) instead of separate `start_at`/`end_at` columns that allow inverted or overlapping intervals.

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- PG 18+: Native temporal PRIMARY KEY / UNIQUE and temporal FOREIGN KEY
CREATE TABLE room_rates (
  room_id bigint NOT NULL,
  valid_during daterange NOT NULL,
  rate_cents integer NOT NULL CHECK (rate_cents > 0),
  PRIMARY KEY (room_id, valid_during WITHOUT OVERLAPS)
);

CREATE TABLE bookings (
  booking_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id bigint NOT NULL,
  stay_during daterange NOT NULL,
  FOREIGN KEY (room_id, PERIOD stay_during)
    REFERENCES room_rates (room_id, PERIOD valid_during)
);

-- PG 15–17 equivalent for non-overlapping intervals:
-- ALTER TABLE room_rates ADD CONSTRAINT room_rates_no_overlap
--   EXCLUDE USING gist (room_id WITH =, valid_during WITH &&);
```

Reference: [Data Definition](https://www.postgresql.org/docs/current/ddl.html), [Generated Columns](https://www.postgresql.org/docs/current/ddl-generated-columns.html), [Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html), [CREATE TABLE](https://www.postgresql.org/docs/current/sql-createtable.html)
