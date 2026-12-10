---
title: Model Relationships, Normal Forms, FK Actions, and OLTP vs OLAP Shapes
impact: CRITICAL
impactDescription: Prevents update anomalies, orphaned rows, runaway cascades, and analytic schemas that fight the planner
tags: normalization, functional-dependency, bcnf, cardinality, many-to-many, foreign-key-actions, cascade, deferrable, star-schema, scd2, olap
---

## Model Relationships, Normal Forms, FK Actions, and OLTP vs OLAP Shapes

Most schema bugs are modeling bugs: a fact stored twice drifts, a missing bridge table forces arrays of IDs, and an unbounded `ON DELETE CASCADE` deletes a million rows inside one lock-holding statement. Model relationships explicitly, then let constraints enforce them.

### 1. Normalization by Functional Dependency (FD)

An FD `A → B` means "knowing A determines B". Every non-key fact should depend on **the key, the whole key, and nothing but the key** (3NF); BCNF adds "every determinant is a candidate key".

| Form | Violation | Symptom | Fix |
|------|-----------|---------|-----|
| 1NF | Repeating groups / lists in a column (`tags text` = `'a,b,c'`, `phone1, phone2`) | Can't constrain or index items | Child table (or a typed array/`jsonb` only for opaque, never-joined values) |
| 2NF | Non-key column depends on **part** of a composite key | Update anomaly across rows | Move it to the table keyed by that part |
| 3NF | Non-key column depends on **another non-key** column (transitive) | Contradictory copies | Move it to the table keyed by the determinant |
| BCNF | A determinant that is not a candidate key | Overlapping candidate keys drift | Decompose so each determinant is a key |

**Worked example (incorrect — one wide table):**

```sql
-- PK (order_id, product_id)
-- FDs: order_id → customer_id, order_date; customer_id → customer_email;
--      product_id → product_name; (order_id, product_id) → qty
CREATE TABLE order_lines_flat (
  order_id bigint, product_id bigint,
  customer_id bigint, customer_email text, order_date date,  -- 2NF violation (depend on order_id only)
  product_name text,                                          -- 2NF violation (depend on product_id only)
  qty integer,
  PRIMARY KEY (order_id, product_id)
);
-- customer_email depends on customer_id (non-key) → also a 3NF (transitive) violation
```

**Correct (3NF/BCNF decomposition — each FD lives in the table keyed by its determinant):**

```sql
CREATE TABLE customers (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE);
CREATE TABLE products  (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name  text NOT NULL);
CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES customers (id),
  order_date date NOT NULL DEFAULT current_date
);
CREATE TABLE order_lines (
  order_id   bigint NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product_id bigint NOT NULL REFERENCES products (id),
  qty integer NOT NULL CHECK (qty > 0),
  unit_price_cents bigint NOT NULL,  -- deliberate historical snapshot, not a 3NF violation
  PRIMARY KEY (order_id, product_id)
);
CREATE INDEX order_lines_product_idx ON order_lines (product_id);  -- reverse lookup + FK index
CREATE INDEX orders_customer_idx ON orders (customer_id);
```

BCNF example: `class_sessions(room, slot, teacher)` with FDs `(room, slot) → teacher` and `teacher → room` has determinant `teacher` that is not a key. Split into `teacher_rooms(teacher PK, room)` and `sessions(teacher, slot)` only if the "teacher has exactly one room" rule is real; otherwise keep 3NF plus a `UNIQUE` constraint. Denormalize later only with evidence (`schema-design-system.md`).

### 2. Cardinality Patterns

| Relationship | Shape | Enforcement |
|--------------|-------|-------------|
| **1:1** (mandatory extension) | Shared PK: `user_profiles.user_id PRIMARY KEY REFERENCES users(id)` | PK = FK guarantees at most one; mandatory "exactly one" needs a deferrable FK pair or app logic |
| **1:1** (optional, own ID) | `UNIQUE` FK column: `passports.person_id bigint UNIQUE REFERENCES people(id)` | `UNIQUE` caps it at one; NULLs allowed unless `NOT NULL` |
| **1:N** | FK on the child + index on the FK column | `schema-foreign-key-indexes.md` |
| **M:N** | Bridge table with composite PK + reverse index + payload columns | Below |

```sql
CREATE TABLE project_members (
  project_id bigint NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id    bigint NOT NULL REFERENCES users (id)    ON DELETE CASCADE,
  role       text   NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member', 'viewer')),
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)            -- serves "members of project" + FK on project_id
);
CREATE INDEX project_members_user_project_idx
  ON project_members (user_id, project_id);    -- serves "projects of user" + FK on user_id
```

Never model M:N as `bigint[]` of IDs: no FK, no cascade, and every membership change rewrites the whole array (TOAST amplification).

**ERD conventions:** crow's-foot notation (`||--o{` one-to-zero-or-many); table names plural snake_case (`schema-lowercase-identifiers.md`); FK columns named `<singular_parent>_id`; draw bridge tables as entities when they carry payload (role, added_at). Keep the ERD generated from the catalog (e.g., `pg_constraint` FKs) so it never drifts.

### 3. Foreign Key Action Matrix

| Action | On parent DELETE / key UPDATE | When checked | Use for | Risk |
|--------|-------------------------------|--------------|---------|------|
| `NO ACTION` (default) | Error if children remain | End of statement, or at commit if `DEFERRABLE INITIALLY DEFERRED` | Default; allows deferring | None beyond blocking deletes |
| `RESTRICT` | Error if children remain | **Immediately**, never deferrable | Hard "never orphan, even mid-transaction" | Breaks swap/reparent flows inside one tx |
| `CASCADE` | Deletes/updates children | Same statement | Owned children (order → lines) | **Fan-out**: one `DELETE` can recurse through levels, hold row locks on everything, and generate huge WAL |
| `SET NULL [(cols)]` | Nulls FK columns | Same statement | Optional parent (assignee left) | Column list form **PG 15+** — needed for composite tenant FKs so `tenant_id` is not nulled |
| `SET DEFAULT [(cols)]` | Sets defaults | Same statement | Reassign to a sentinel parent | Default row must exist or the FK fails |

```sql
-- PG 15+: on DELETE null only assignee_id, keep tenant_id intact in a composite FK
ALTER TABLE tasks
  ADD CONSTRAINT tasks_assignee_fk
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES users (tenant_id, id)
  ON DELETE SET NULL (assignee_id) NOT VALID;   -- validate later in its own tx
```

**Cascade fan-out guardrails:** index every FK column (each cascade level runs an RI lookup per parent row), cap cascades to genuinely owned children, and delete large subtrees bottom-up in batches (`data-ctid-batch-processing.md`) or drop whole time partitions instead. Deferrable FK timing and `SET CONSTRAINTS` are in `schema-constraints.md`.

### 4. Keys and Deletion Strategy (Summary)

- **Surrogate vs natural keys:** surrogate `bigint` identity / `uuidv7()` as PK, natural business keys as `UNIQUE` constraints (`schema-primary-keys.md`).
- **Hard vs soft delete:**

| Choose | When |
|--------|------|
| Hard delete | No audit/undo need; GDPR erasure; high-churn tables |
| Archive table via `DELETE ... RETURNING` | Need history but keep the hot table small (`schema-design-system.md`) |
| `deleted_at` soft delete | Undo window required; pair with partial unique indexes |
| Partition drop / `DETACH ... CONCURRENTLY` | Time-based retention of append-only data (`schema-partitioning.md`) |

### 5. OLTP vs OLAP Modeling

| Concern | OLTP (normalized) | OLAP (dimensional) |
|---------|-------------------|--------------------|
| Shape | 3NF/BCNF, many narrow tables | **Star**: wide fact table + denormalized dimensions; **snowflake** normalizes dimensions (more joins, rarely worth it in PG) |
| Writes | Many small transactions | Bulk append (`COPY`, `data-batch-inserts.md`) |
| Indexes | B-tree on keys and hot filters | BRIN on time, few B-trees on dimension keys |
| Storage | Heap + HOT updates | RANGE partitions by time, detached/dropped for retention |

```sql
-- Fact table: append-only, partitioned by time, BRIN on the time column
CREATE TABLE fact_sales (
  sold_at     timestamptz NOT NULL,
  product_key bigint NOT NULL,      -- surrogate key of dim_product version
  store_key   bigint NOT NULL,
  qty integer NOT NULL, amount_cents bigint NOT NULL
) PARTITION BY RANGE (sold_at);
CREATE INDEX fact_sales_sold_brin ON fact_sales USING brin (sold_at);

-- SCD type 2 dimension: one row per version, non-overlapping validity (PG 18+)
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE TABLE dim_product (
  product_key bigint GENERATED ALWAYS AS IDENTITY,
  product_id  bigint NOT NULL,                 -- natural/business key
  name text NOT NULL, category text NOT NULL,
  valid_during tstzrange NOT NULL,
  PRIMARY KEY (product_key),
  UNIQUE (product_id, valid_during WITHOUT OVERLAPS)
);
-- PG 15–17: EXCLUDE USING gist (product_id WITH =, valid_during WITH &&)

-- ETL: resolve the dimension version valid at sale time, store its surrogate key in the fact
SELECT product_key FROM dim_product
WHERE product_id = $1 AND valid_during @> $2::timestamptz;

-- SCD-2 change: close the current version and open a new one in ONE transaction
BEGIN;
UPDATE dim_product SET valid_during = tstzrange(lower(valid_during), now(), '[)')
WHERE product_id = $1 AND upper_inf(valid_during);
INSERT INTO dim_product (product_id, name, category, valid_during)
VALUES ($1, $2, $3, tstzrange(now(), NULL, '[)'));
COMMIT;

-- Rollup cache: refresh concurrently (needs a plain unique index on the matview)
CREATE MATERIALIZED VIEW daily_sales AS
  SELECT date_trunc('day', sold_at) AS day, store_key, sum(amount_cents) AS revenue
  FROM fact_sales GROUP BY 1, 2;
CREATE UNIQUE INDEX daily_sales_uidx ON daily_sales (day, store_key);
-- Non-blocking to concurrent SELECTs (requires a unique non-partial index on plain columns):
REFRESH MATERIALIZED VIEW CONCURRENTLY daily_sales;
```

**Beyond core:** columnar/OLAP extensions (e.g., Citus columnar, Hydra, pg_duckdb, TimescaleDB compression) are third-party; adopt only after BRIN + partitions + matviews prove insufficient, and check `pg_upgrade` compatibility (`advanced-extensions.md`).

### Pitfalls

- `ON DELETE CASCADE` on a high-fan-out parent (tenant, account) — prefer explicit batched purges.
- Bridge table without the reverse `(b_id, a_id)` index — FK checks and reverse lookups seq scan.
- SCD-2 with `start_at`/`end_at` columns and no exclusion constraint — overlapping versions double-count facts.
- `RESTRICT` where `NO ACTION` was intended — breaks deferred reparenting inside one transaction.

Reference: [Constraints & FK actions](https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-FK), [CREATE TABLE](https://www.postgresql.org/docs/current/sql-createtable.html), [Range Types](https://www.postgresql.org/docs/current/rangetypes.html), [Materialized Views](https://www.postgresql.org/docs/current/rules-materializedviews.html), [BRIN](https://www.postgresql.org/docs/current/brin.html)
