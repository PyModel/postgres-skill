---
title: JSONB and Arrays
description: JSONB operators, GIN operator classes, expression indexes, native arrays
tags: postgres, jsonb, json, arrays, gin, containment
---

# JSONB and Arrays

## JSONB

`JSONB` fits semi-structured data queried by containment, key existence, or path. Casting to text to search it defeats every index. The containment, key-existence, and jsonpath operators (`@>`, `?`, `?|`, `?&`, `@?`, `@@`) are served by a GIN index; the extraction operators (`->>`, `#>>`, and PG 14+ subscripting `payload['user']['role']`) are not — they need a B-tree expression index on that exact path (below).

```sql
-- Bad: no index can help
SELECT * FROM event WHERE payload::TEXT LIKE '%admin%';

-- Good: containment operator + GIN index
CREATE INDEX CONCURRENTLY event_payload_idx ON event USING GIN (payload);

SELECT * FROM event
WHERE payload @> '{"type": "login"}'
  AND payload #>> '{user,role}' = 'admin';
```

### GIN operator classes

| Operator class | Supports | Size |
| --- | --- | --- |
| `jsonb_ops` (default) | `@>`, `?`, `?&`, `?\|`, `@?`, `@@` | larger |
| `jsonb_path_ops` | `@>`, `@?`, `@@` only | 2–3x smaller, faster for containment |

Jsonpath queries use the same GIN index: `WHERE payload @? '$.user ? (@.role == "admin")'`.

```sql
CREATE INDEX CONCURRENTLY event_payload_path_idx ON event USING GIN (payload jsonb_path_ops);
```

### Hot paths → expression index

A path that is filtered constantly is usually better served by a B-tree expression index than by a GIN over the whole document:

```sql
CREATE INDEX CONCURRENTLY event_user_role_idx ON event ((payload #>> '{user,role}'));
SELECT id FROM event WHERE payload #>> '{user,role}' = 'admin';
```

### Rules

- Keep core relational fields (foreign keys, uniqueness, heavy filtering/joins) as typed columns. JSONB is for the genuinely variable part of the row, not a replacement for schema design.
- Do not store core relational data as an unindexed JSONB blob with no query or integrity plan.
- Large JSONB values are TOASTed; updating one rewrites the whole value (`storage-layout.md`).

## Native Arrays

An array column fits a small, bounded list owned by exactly one row that needs no per-item metadata, permissions, or cross-row uniqueness (tags on a post, feature flags):

```sql
CREATE TABLE post (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tags TEXT[] NOT NULL DEFAULT '{}'
);

CREATE INDEX CONCURRENTLY post_tags_idx ON post USING GIN (tags);

SELECT id FROM post WHERE tags @> ARRAY['database'];          -- containment (uses GIN)
SELECT id FROM post WHERE tags && ARRAY['database', 'sql'];   -- overlap (uses GIN)
SELECT id FROM post WHERE 'postgresql' = ANY(tags);           -- does NOT use GIN
```

Use a join table instead when items need their own metadata, foreign keys, permissions, global uniqueness, or heavy aggregation — arrays support none of those.
