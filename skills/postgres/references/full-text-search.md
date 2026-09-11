---
title: Full-Text Search
description: tsvector + GIN and pg_trgm instead of LIKE '%term%'
tags: postgres, full-text-search, tsvector, gin, pg_trgm, search
---

# Full-Text Search

`LIKE '%term%'` cannot use a B-tree index — the leading wildcard forces a full scan every time (`lower(content) LIKE ...` is worse). Use a generated `tsvector` column with a GIN index, which also gives ranking.

```sql
ALTER TABLE article ADD COLUMN search_vector TSVECTOR
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content, ''))
  ) STORED;

CREATE INDEX CONCURRENTLY article_search_idx ON article USING GIN (search_vector);

SELECT a.id, a.title, ts_rank(a.search_vector, q) AS rank
FROM article a, plainto_tsquery('english', $1) q
WHERE a.search_vector @@ q
ORDER BY rank DESC
LIMIT 20;
```

Query syntax:

```sql
to_tsquery('postgresql & performance')            -- AND
to_tsquery('postgresql | mysql')                  -- OR
to_tsquery('post:*')                              -- prefix
websearch_to_tsquery('"exact phrase" -excluded')  -- search-box syntax, never errors on user input
```

## Fuzzy Matching and Autocomplete: pg_trgm

When the goal is typo tolerance or substring/prefix matching rather than word matching, use trigram similarity. A trigram GIN index also accelerates `LIKE`/`ILIKE` with leading wildcards:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY article_title_trgm_idx ON article USING GIN (title gin_trgm_ops);

SELECT id, title FROM article WHERE title % 'postgres';          -- similarity
SELECT id, title FROM article WHERE title ILIKE '%postgres%';    -- now index-assisted
```

Add `unaccent` for accent-insensitive pipelines. On PlanetScale, confirm extension availability first (`ps-extensions.md`).
