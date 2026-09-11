---
title: SQL Query Patterns
description: Common SQL anti-patterns and optimized alternatives
tags: postgres, sql, query-optimization, n-plus-one, pagination, upsert, batch-insert, copy
---

# SQL Query Patterns

## Query Structure

**SELECT specific columns** — avoids fetching unnecessary data and enables covering indexes:
```sql
-- Bad:
SELECT * FROM account WHERE status = 'active';
-- Good:
SELECT id, name, email FROM account WHERE status = 'active';
```

**Subqueries → JOINs** — correlated subqueries re-execute per row:
```sql
-- Bad
SELECT id, (SELECT COUNT(*) FROM purchase WHERE purchase.account_id = account.id) FROM account;
-- Good
SELECT a.id, COUNT(p.id) FROM account a LEFT JOIN purchase p ON p.account_id = a.id GROUP BY a.id;
```

**Always LIMIT unbounded queries** — prevent runaway result sets:
```sql
SELECT id, message FROM log WHERE level = 'error' ORDER BY created_at DESC LIMIT 100;
```

**Avoid functions on indexed columns (SARGable)** — functions prevent index usage unless an expression index exists:
```sql
-- Bad: Full table scan
SELECT * FROM account WHERE date_trunc('day', created_at) = '2023-01-01';
-- Good: Index scan
SELECT * FROM account WHERE created_at >= '2023-01-01' AND created_at < '2023-01-02';
```

## N+1 Detection

**Queries inside loops → batch with ANY/IN:**
```python
# Bad
for uid in account_ids:
    cursor.execute("SELECT name FROM account WHERE id = %s", (uid,))
# Good (Postgres specific)
cursor.execute("SELECT id, name FROM account WHERE id = ANY(%s)", (list(account_ids),))
# Good (Standard SQL)
# cursor.execute("SELECT id, name FROM account WHERE id IN %s", (tuple(account_ids),))
```

`= ANY($1::bigint[])` is preferable when parent and child result sets must stay separate (dataloader-style batch fetch); a JOIN is preferable when the results are consumed together.

**ORM lazy loading → eager loading:**
```python
# Bad: N+1 — each iteration fires a query
for account in Account.query.all():
    print(account.posts)
# Good
accounts = Account.query.options(joinedload(Account.posts)).all()
```

## Query Rewrites

**UNION → UNION ALL** — skip deduplication when duplicates are impossible or acceptable.

**IN subquery → EXISTS** — EXISTS short-circuits on first match:
```sql
SELECT id, name FROM account a
WHERE EXISTS (SELECT 1 FROM purchase p WHERE p.account_id = a.id AND p.total > 100);
```

**OFFSET → keyset (cursor) pagination** — OFFSET reads and discards every skipped row, so cost grows linearly with page depth; keyset seeks via the index and stays flat:
```sql
-- Bad: OFFSET 10000 scans 10020 rows
SELECT id, title FROM article ORDER BY created_at DESC LIMIT 20 OFFSET 10000;
-- Good: cursor-based (requires index on (created_at DESC, id DESC))
SELECT id, title FROM article
WHERE (created_at, id) < ('2025-06-15T12:00:00Z', 987654)
ORDER BY created_at DESC, id DESC LIMIT 20;
```
The cursor must include every sort column as a row comparison; a single-column sort on the PK reduces to `WHERE id > $last_id ORDER BY id LIMIT 20`.

## Write Patterns

**check-then-insert → `INSERT ... ON CONFLICT`** — atomic; eliminates the race where two requests both see "no row" and one fails with a duplicate-key error:
```sql
INSERT INTO setting (account_id, key, value)
VALUES ($1, $2, $3)
ON CONFLICT (account_id, key)
DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
RETURNING *;

-- Insert-or-ignore when the existing row should win
INSERT INTO page_view (page_id, account_id) VALUES ($1, $2)
ON CONFLICT (page_id, account_id) DO NOTHING;
```
`ON CONFLICT` requires a unique or exclusion constraint on the conflict target. For multi-branch logic (insert / update / delete by condition, or upserting from a source table) use `MERGE` (PG 15+; `RETURNING` support in PG 17+).

**One INSERT per row → multi-row VALUES / COPY** — each single-row INSERT pays a round trip and a parse/plan cycle:
```sql
INSERT INTO event (account_id, action) VALUES
  (1, 'click'), (1, 'view'), (2, 'click');   -- a few hundred to ~1000 rows per batch

-- Large imports: COPY bypasses per-statement overhead entirely
COPY event (account_id, action, created_at) FROM STDIN WITH (FORMAT csv, HEADER true);
```

Analytics (window functions, recursive CTEs): `window-functions-cte.md`. Full-table batch jobs on huge static tables: `ctid-batch-processing.md`.
