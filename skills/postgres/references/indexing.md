---
title: Indexing Best Practices
description: Index design guide
tags: postgres, indexes, composite, partial, covering, expression, gin, gist, brin, hash, cardinality
---

# Indexing Best Practices

## Core Rules

1. **Never recommend an index without naming the query it serves** — confirm with `EXPLAIN (ANALYZE, BUFFERS)` before and after (`explain-analyze.md`)
2. **Always index foreign key columns** — PostgreSQL does not auto-create these
3. **Index columns in WHERE, JOIN, and ORDER BY** clauses — an unindexed filter or join column on a large table is a full scan
4. **Don't over-index** — each index slows writes, uses storage, and adds VACUUM/backup cost whether or not it is ever read
5. **Use `CREATE INDEX CONCURRENTLY`** (and `DROP` / `REINDEX ... CONCURRENTLY`) on production tables so writes are not blocked

Before adding an index, check: does an existing index already serve this query (same or overlapping leading columns)? Is the predicate selective enough for the planner to prefer it over a seq scan at this table's size? Will it be duplicated across every partition? Is the query common and slow enough to justify the write cost?

## Composite Indexes

Put equality columns first, then range/sort columns, and match the trailing column's direction to the query's `ORDER BY` so the planner can skip a sort node:

```sql
-- WHERE status = 'active' AND created_at > '2026-01-01' ORDER BY created_at DESC
CREATE INDEX CONCURRENTLY purchase_status_created_idx ON purchase (status, created_at DESC);
```

A composite index on `(a, b)` supports queries on `a` + `b` and `a` alone, but not `b` alone (leftmost-prefix rule). PG 18's B-tree skip scan can use the index for `b` alone when `a` has few distinct values, but it is not a substitute for ordering columns by how queries filter. One composite index beats two single-column indexes combined through a bitmap AND.

## Partial Indexes

Index only the rows queries actually target (active rows, unprocessed rows, non-null values). Smaller index, cheaper writes, faster scans:

```sql
CREATE INDEX CONCURRENTLY purchase_pending_idx ON purchase (created_at)
  WHERE status = 'pending';

CREATE INDEX CONCURRENTLY product_sku_idx ON product (sku)
  WHERE sku IS NOT NULL;
```

The query's `WHERE` clause must imply the index predicate for the planner to use it.

## Covering Indexes

`INCLUDE` adds columns to the index leaf without making them part of the search key. If every column the query reads is in the index, Postgres answers from the index alone (index-only scan) and never touches the heap:

```sql
CREATE INDEX CONCURRENTLY account_email_idx ON account (email)
  INCLUDE (name, created_at);

SELECT email, name, created_at FROM account WHERE email = $1;
```

Use `INCLUDE` for columns the query returns but never filters or sorts on. Index-only scans need an up-to-date visibility map — routine VACUUM keeps this true. Confirm with `EXPLAIN (ANALYZE, BUFFERS)`: look for `Index Only Scan` with `Heap Fetches: 0`.

## Expression Indexes

A plain index on `email` cannot serve `WHERE lower(email) = ...`. Index the expression itself, and make sure queries use the exact same expression shape:

```sql
CREATE INDEX CONCURRENTLY account_lower_email_idx ON account (lower(email));
SELECT id FROM account WHERE lower(email) = lower($1);

-- A hot JSON path as a first-class indexed expression
CREATE INDEX CONCURRENTLY event_user_role_idx ON event ((payload #>> '{user,role}'));
```

Prefer rewriting a predicate to be SARGable (`created_at >= $1 AND created_at < $2`) over indexing `date_trunc('day', created_at)`.

## Low-Cardinality Columns

Don't index a boolean or tiny enum alone — the planner will ignore it (it would still fetch a large fraction of the table) and you pay the write cost for nothing. Fold the filter into a partial index on a selective column instead:

```sql
-- Bad: 95% of rows are active = true; the planner skips this
CREATE INDEX account_active_idx ON account (active);

-- Good
CREATE INDEX CONCURRENTLY account_active_email_idx ON account (email) WHERE active = true;
```

## Index Types

| Type | Use for | Avoid for |
| --- | --- | --- |
| B-tree (default) | `=`, `<`/`>`, `BETWEEN`, `IN`, `IS NULL`, `ORDER BY`, most JOIN keys | containment / array / JSON operators |
| GIN | JSONB containment (`@>`), arrays (`@>`, `&&`), full-text `tsvector`, trigram (`pg_trgm`) | simple equality/range on scalars |
| GiST | Geometric/spatial, range types, exclusion constraints, nearest-neighbor (`<->`) | plain equality lookups |
| SP-GiST | Non-balanced data: IP ranges, quad-trees, some text-prefix workloads | anything else — confirm operator class support first |
| BRIN | Huge append-only tables physically correlated with the column (time-series) | tables without physical/column correlation |
| Hash | Equality-only lookups | anything needing `ORDER BY` or a range |

```sql
CREATE INDEX CONCURRENTLY purchase_metadata_idx ON purchase USING GIN (metadata);  -- JSONB
CREATE INDEX CONCURRENTLY event_created_idx ON event USING BRIN (created_at);     -- time-series
```

Prefer B-tree unless a specific operator needs something else — it is the best-tested type and the only one most ORMs generate. A B-tree on a JSONB column silently falls back to a seq scan for `@>` even though "an index exists". Exclusion constraints are built on GiST: `schema-design.md`.

## Guidelines

- Name indexes consistently: `{table}_{column}_idx`
- Review for unused, duplicate, and invalid indexes periodically — audit queries in `index-optimization.md`
- **Always confirm with a human before removing or dropping any indexes** — even unused ones may serve a purpose not reflected in recent stats (stats reset, rare cron/reporting queries, replicas, constraint-backed)
- On partitioned tables every parent index is created on every partition — favor time-aware composite and partial indexes over indexing every column (`partitioning.md`)
