---
title: Index JSONB Properly, Avoid TOAST Rewrite Amplification, and Use SQL/JSON
impact: MEDIUM
tags: jsonb, gin, jsonb-path-ops, toast, lz4, json-table, sql-json, jsonpath, pg17, pg19, indexes
---

## Index JSONB Properly, Avoid TOAST Rewrite Amplification, and Use SQL/JSON

Use `jsonb` (never `json`, unless exact raw text/key order must be preserved verbatim) for genuinely semi-structured, variable attributes. Keep core relational fields — foreign keys, uniqueness constraints, and high-frequency filters/joins — as normal typed columns.

**Incorrect (text-cast scan defeats every index):**

```sql
SELECT * FROM events WHERE data::text LIKE '%admin%';
```

### 1. Match Index Type & Operator Class to Your Actual JSONB Operators

```sql
-- Option A: jsonb_ops (default GIN) — supports @>, @?, @@, ?, ?|, ?&
CREATE INDEX CONCURRENTLY events_data_gin ON events USING gin (data);

-- Option B: jsonb_path_ops (smaller & faster GIN) — supports @>, @?, and @@
-- Does NOT support key-existence operators (?, ?|, ?&); compare actual index sizes.
CREATE INDEX CONCURRENTLY events_data_gin_path ON events USING gin (data jsonb_path_ops);

-- Both GIN operator classes can extract these equality keys:
SELECT * FROM events WHERE data @> '{"type": "login", "user": {"role": "admin"}}';
-- Pure range: no equality key to narrow the GIN search. Inspect actual buffers and rows.
SELECT * FROM events WHERE data @? '$.items[*] ? (@.price > 100)';
```

For a hot range across an items array, normalize item prices to numeric rows with a B-tree on (price, event_id). Compare equivalent results, selectivity, buffers and write cost on representative data.

**Watch out:** A GIN index on `data` does **NOT** accelerate scalar extraction predicates like `WHERE data #>> '{user,role}' = 'admin'` or range filters like `(data ->> 'amount')::numeric > 100`! For hot extracted paths, build a targeted **B-tree expression index** instead (far smaller, supports range & `ORDER BY`):

```sql
CREATE INDEX CONCURRENTLY events_user_role_idx
  ON events ((data #>> '{user,role}'));

SELECT * FROM events WHERE data #>> '{user,role}' = 'admin';
```

### 2. JSONB Subscripting, Modification, Aggregation & TOAST Rewrite Cost

```sql
-- Subscripting (PG 14+): concise read/write alternative to -> and jsonb_set
SELECT data['address']['city'] FROM events;
UPDATE events SET data['processed'] = 'true' WHERE id = $1;

-- Merge, delete key, nested set, unnest via LATERAL, and row-to-JSON aggregation
UPDATE events SET data = data || '{"processed": true}' WHERE id = $1;
UPDATE events SET data = data - 'temp_field' WHERE id = $1;
SELECT e.id, kv.key, kv.value FROM events e CROSS JOIN LATERAL jsonb_each_text(e.data) AS kv;
SELECT jsonb_object_agg(key, value) FROM settings WHERE user_id = $1;
SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name)) FROM products WHERE category = $1;
```

**Critical Pitfall: Partial JSONB Updates Rewrite the Entire TOAST Value.** Updating a single boolean key inside a 50 KB `jsonb` column via `jsonb_set(data, '{seen}', 'true')` or `data['seen'] = 'true'` rewrites the **entire 50 KB TOAST value** into WAL and creates 50 KB of dead TOAST tuples on every update!

- **Fix:** Promote frequently updated counters/flags (`seen`, `status`, `updated_at`) out of `jsonb` into regular columns (preserving HOT updates too!), and use `lz4` TOAST compression (`schema-data-types.md`): the default on **PG 19** builds with lz4, opt-in via `default_toast_compression` or `ALTER COLUMN ... SET COMPRESSION lz4` on PG 15–18. Existing values keep their old compression until rewritten with a new value.

### 3. SQL/JSON & `JSON_TABLE()` (PostgreSQL 17+)

PostgreSQL 17 adds SQL-standard `JSON_VALUE()`, `JSON_QUERY()`, `JSON_EXISTS()`, and **`JSON_TABLE()`** to project nested JSON documents directly into typed relational rows without verbose `jsonb_array_elements` chains:

```sql
-- PostgreSQL 17+: turn nested JSONB arrays into typed relational rows
SELECT e.id, jt.sku, jt.qty
FROM events e,
     JSON_TABLE(
       e.data, '$.items[*]'
       COLUMNS (
         sku text    PATH '$.sku',
         qty integer PATH '$.qty' DEFAULT 1 ON EMPTY
       )
     ) AS jt
WHERE e.id = $1;
```

### 4. jsonpath String Methods (PG 19+)

PG 19 adds `.ltrim()`, `.rtrim()`, `.btrim()`, `.lower()`, `.upper()`, `.initcap()`, `.replace()`, and `.split_part()` to jsonpath. They are immutable, so normalization can happen inside a path filter or an expression index instead of extracting text first:

```sql
-- PG 19+: case-insensitive match inside an array without unnesting
SELECT id FROM events
WHERE data @? '$.tags[*] ? (@.lower() == "prod")';

-- PG 19+: normalized extraction usable in a B-tree expression index
CREATE INDEX CONCURRENTLY events_email_norm_idx
  ON events ((jsonb_path_query_first(data, '$.email.btrim().lower()')));
SELECT id FROM events
WHERE jsonb_path_query_first(data, '$.email.btrim().lower()') = to_jsonb($1::text);
```

On PG 15–18 use `lower(data ->> 'email')` instead (`query-expression-indexes.md`).

Reference: [JSON Types & Indexing](https://www.postgresql.org/docs/current/datatype-json.html#JSON-INDEXING), [SQL/JSON Functions (PG 17+)](https://www.postgresql.org/docs/current/functions-json.html), [SQL/JSON Path Language](https://www.postgresql.org/docs/current/functions-json.html#FUNCTIONS-SQLJSON-PATH)
