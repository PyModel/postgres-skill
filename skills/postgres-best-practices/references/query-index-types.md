---
title: Choose the Right Index Type for the Access Pattern
impact: HIGH
impactDescription: 10-100x improvement when index access method and operator class match the query
tags: indexes, btree, gin, gist, brin, hash, spgist, btree-gist, index-types
---

## Choose the Right Index Type for the Access Pattern

B-tree is PostgreSQL's default, but it cannot serve every operator. Creating the wrong index type silently forces a sequential scan even though an index exists on that column.

**Incorrect (B-tree cannot serve JSONB containment `@>`):**

```sql
CREATE INDEX products_attrs_idx ON products (attributes);
SELECT * FROM products WHERE attributes @> '{"color": "red"}';
-- Seq Scan — B-tree has no operator class support for @>
```

**Correct (GIN matches JSONB containment):**

```sql
CREATE INDEX CONCURRENTLY products_attrs_idx
  ON products USING gin (attributes jsonb_path_ops);

SELECT * FROM products WHERE attributes @> '{"color": "red"}';
```

### Index Type Decision Matrix

| Type | Supported Operators / Patterns | Tradeoffs & Pitfalls | Example |
|------|-------------------------------|----------------------|---------|
| **B-tree** *(default)* | `=`, `<`, `<=`, `>`, `>=`, `BETWEEN`, `IN` / `= ANY`, `IS [NOT] NULL`, `ORDER BY`, prefix `LIKE 'abc%'` (with `text_pattern_ops` on non-C locale) | Supports deduplication (PG 13+), bottom-up deletion (PG 14+), and **Skip Scan** (PG 18+). Default choice for scalars & JOIN/FK keys. | `CREATE INDEX CONCURRENTLY ON orders (customer_id, created_at DESC);` |
| **GIN** | JSONB (`@>`, `@?`, `@@`, `?`, `?|`, `?&`), arrays (`@>`, `&&`, `<@`, `=` — **NOT `= ANY`**!), `tsvector` (`@@`), `pg_trgm` (`LIKE '%x%'`, `%`) | Expensive writes; `fastupdate` pending-list flushes cause latency spikes (`query-index-maintenance-hot.md`); does not support `ORDER BY`. | `CREATE INDEX CONCURRENTLY ON docs USING gin (search_vector);` |
| **GiST** | Range overlap/containment (`&&`, `@>`), PostGIS geometry, KNN nearest-neighbor (`<->`), exclusion & PG 18+ temporal constraints | Larger & slower than B-tree for plain scalar `=`; **requires `btree_gist`** when mixing scalar `=` with range/geometry columns. | `CREATE INDEX CONCURRENTLY ON bookings USING gist (stay_during);` |
| **SP-GiST** | Non-balanced data: `inet`/`cidr`, quad-trees, k-d trees, radix text prefix | Specialized — confirm operator class matches your exact predicate first. | `CREATE INDEX CONCURRENTLY ON nets USING spgist (cidr_block);` |
| **BRIN** | Huge (>10 GB) append-only tables physically ordered by the column (time-series `created_at`, monotonic `id`) | Tiny (~1000x smaller than B-tree) and **does not block HOT updates on PG 16+** (summarizing-index exemption; on PG 15 it does), but useless if `pg_stats.correlation` isn't near `1.0` or `-1.0` (updates/deletes destroy correlation). | `CREATE INDEX CONCURRENTLY ON events USING brin (created_at) WITH (pages_per_range = 32);` |
| **Hash** | Strict equality (`=`) on wide scalar values (long URLs, hashes) where range/sort is never needed | WAL-logged & crash-safe since PG 10, but no range, sort, unique constraint, or multi-column support; benchmark against B-tree before choosing. | `CREATE INDEX CONCURRENTLY ON sessions USING hash (token);` |

### Exclusion & Temporal Constraints (Requires `btree_gist` for Scalars)

Combining a scalar (`room_id`) with a range (`reservation_period`) in a GiST exclusion constraint — or a PG 18+ temporal `PRIMARY KEY`/`UNIQUE` with `WITHOUT OVERLAPS` — **fails without `btree_gist`**:

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- PG 18+ native temporal primary key:
ALTER TABLE reservations
  ADD PRIMARY KEY (room_id, reservation_period WITHOUT OVERLAPS);

-- PG 15–17 (or arbitrary operator rules): GiST exclusion constraint
ALTER TABLE reservations
  ADD CONSTRAINT reservations_no_overlap
  EXCLUDE USING gist (room_id WITH =, reservation_period WITH &&);
```

### Verify Physical Correlation Before Choosing BRIN

```sql
SELECT attname, correlation
FROM pg_stats
WHERE tablename = 'events' AND attname = 'created_at';
-- BRIN works well only when abs(correlation) is very close to 1.0 (e.g. > 0.95)
```

### Prefix `LIKE` on Non-C Collations

A plain B-tree on a column with a linguistic collation (`en_US.UTF-8`, ICU) **cannot** serve `LIKE 'abc%'`, because collation order is not byte order. Either index with a pattern opclass or with `COLLATE "C"`:

```sql
-- Option A: pattern opclass (serves LIKE 'abc%' / ~ '^abc', but NOT ORDER BY or < > in the column collation)
CREATE INDEX CONCURRENTLY users_email_pattern_idx ON users (email text_pattern_ops);
-- varchar columns: varchar_pattern_ops

-- Option B: C-collation index; query must use the same collation
CREATE INDEX CONCURRENTLY users_email_c_idx ON users (email COLLATE "C");
SELECT id FROM users WHERE email COLLATE "C" LIKE 'ann%';
```

Keep the normal B-tree too if you also need equality joins or `ORDER BY` in the column's collation. Databases created with the `C` collation or the `builtin` provider's `C`/`C.UTF-8` locale (PG 17+) need neither. Infix `LIKE '%abc%'` needs `pg_trgm` GIN (`advanced-full-text-search.md`).

### BRIN Tuning: Opclasses, `pages_per_range`, Summarization

| Option | Use |
|--------|-----|
| default `*_minmax_ops` | Strictly append-ordered data |
| `*_minmax_multi_ops` (PG 14+) | Mostly ordered data with outliers (late-arriving rows, occasional updates); stores several min/max intervals per range |
| `*_bloom_ops` (PG 14+) | Equality-only lookups on unordered columns (`device_id = $1`) where a B-tree is too big |
| `pages_per_range` (default 128) | Smaller = bigger but more precise index; larger = tinier, coarser |
| `autosummarize` (default off) | Summarize newly filled ranges on autovacuum runs, not only on table vacuum |

```sql
CREATE INDEX CONCURRENTLY events_ts_brin ON events
  USING brin (created_at timestamptz_minmax_multi_ops)
  WITH (pages_per_range = 32, autosummarize = on);

-- Manual catch-up after a big append:
SELECT brin_summarize_new_values('events_ts_brin');
```

### Parallel Index Builds and Progress

| Access method | Parallel `CREATE INDEX` since |
|---------------|-------------------------------|
| B-tree | PG 11 |
| BRIN | PG 17 |
| GIN | PG 18 |

GiST, SP-GiST, and hash build serially. Workers are capped by `max_parallel_maintenance_workers` (default 2) and the per-table `parallel_workers` setting, and draw from `max_parallel_workers`. `maintenance_work_mem` is the budget for the **whole** build, not per worker. `CREATE INDEX CONCURRENTLY` parallelizes only its first table scan.

```sql
-- Session-level (no transaction needed; CIC cannot run inside BEGIN anyway)
SET max_parallel_maintenance_workers = 4;
SET maintenance_work_mem = '2GB';
CREATE INDEX CONCURRENTLY docs_body_gin ON docs USING gin (search_vector);
RESET max_parallel_maintenance_workers;
RESET maintenance_work_mem;

-- From another session: phase, blocks and tuples done, lockers waited on
SELECT pid, phase, blocks_done, blocks_total, tuples_done, tuples_total, lockers_done, lockers_total
FROM pg_stat_progress_create_index;
```

### `CLUSTER` / `REPACK … USING INDEX` Is a One-Time Ordering

`CLUSTER` (or `REPACK … USING INDEX` on PG 19, which replaces it) physically rewrites the table in index order, raising `pg_stats.correlation` to about 1.0. That makes range scans and BRIN fast. It is **not maintained**: new rows and non-HOT updates go wherever there is free space, so correlation decays. Plain `CLUSTER` and `REPACK` without `CONCURRENTLY` hold **ACCESS EXCLUSIVE** for the whole rewrite. Use `REPACK (CONCURRENTLY) … USING INDEX` (PG 19) or `pg_repack` online, and re-check `correlation` to schedule the next run. For tables that must stay ordered, prefer time-range partitioning (`schema-partitioning.md`).

Reference: [Index Types](https://www.postgresql.org/docs/current/indexes-types.html), [Operator Classes](https://www.postgresql.org/docs/current/indexes-opclass.html), [BRIN Indexes](https://www.postgresql.org/docs/current/brin.html), [CREATE INDEX](https://www.postgresql.org/docs/current/sql-createindex.html), [REPACK (PG 19)](https://www.postgresql.org/docs/current/sql-repack.html), [btree_gist](https://www.postgresql.org/docs/current/btree-gist.html)
