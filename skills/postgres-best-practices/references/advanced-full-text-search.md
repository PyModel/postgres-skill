---
title: Use STORED tsvector + GIN and pg_trgm Safely for Full-Text Search
impact: MEDIUM
impactDescription: Match text-search predicates to a maintained search vector and measure GIN maintenance cost
tags: full-text-search, tsvector, gin, websearch-to-tsquery, pg-trgm, fastupdate
---

## Use `STORED` `tsvector` + GIN and `pg_trgm` Safely for Full-Text Search

Leading-wildcard `LIKE '%term%'` cannot use a normal B-tree index and forces a sequential scan. Use PostgreSQL's built-in `tsvector` + GIN for linguistic word search, or `pg_trgm` for substring/fuzzy matching.

**Incorrect (unindexable scan, or unsafe raw `to_tsquery` on user input):**

```sql
SELECT * FROM articles WHERE content ILIKE '%postgresql%';
-- Also unsafe: to_tsquery('english', $user_input) throws syntax errors on raw user text!
```

**Correct for new or small tables (`STORED` generated `tsvector` + GIN + safe `websearch_to_tsquery`):**

```sql
-- 1. MUST specify STORED (PG 18+ defaults to VIRTUAL, which CANNOT be indexed!)
-- 2. MUST pass explicit 2-arg regconfig ('english') — 1-arg to_tsvector(text) is STABLE and rejected!
CREATE TABLE articles (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL,
  content text,
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'B')
  ) STORED
);
CREATE INDEX articles_search_gin_idx ON articles USING gin (search_vector);

-- websearch_to_tsquery safely parses user input ("exact phrase" OR other -exclude) without syntax errors
WITH q AS (SELECT websearch_to_tsquery('english', $1) AS query)
SELECT a.id, a.title, ts_rank_cd(a.search_vector, q.query) AS rank
FROM articles a, q
WHERE a.search_vector @@ q.query
ORDER BY rank DESC
LIMIT 20;
```

> **Lock warning:** `ALTER TABLE articles ADD COLUMN ... GENERATED ALWAYS AS (...) STORED` on an existing table **rewrites the entire table under `ACCESS EXCLUSIVE`** — all reads and writes block for the duration. Use it only on new or small tables.

**Correct for large live tables (plain column + trigger + batched backfill + concurrent index):**

```sql
-- 1. Metadata-only column add (no rewrite), bounded lock wait
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE articles ADD COLUMN search_vector tsvector;
COMMIT;

-- 2. Keep new/changed rows current
CREATE OR REPLACE FUNCTION articles_search_vector_trg() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.content, '')), 'B');
  RETURN NEW;
END $$;

BEGIN;
SET LOCAL lock_timeout = '2s';
CREATE TRIGGER articles_search_vector_biu
  BEFORE INSERT OR UPDATE OF title, content ON articles
  FOR EACH ROW EXECUTE FUNCTION articles_search_vector_trg();
COMMIT;

-- 3. Backfill old rows in small batches (repeat until 0 rows; each batch its own transaction)
UPDATE articles SET title = title          -- fires the trigger
WHERE id IN (SELECT id FROM articles WHERE search_vector IS NULL ORDER BY id LIMIT 5000);

-- 4. Online index build (outside any transaction block)
CREATE INDEX CONCURRENTLY articles_search_gin_idx ON articles USING gin (search_vector);
```

Alternative without a column: an expression index `USING gin (to_tsvector('english', title || ' ' || coalesce(content, '')))` built `CONCURRENTLY`; queries must repeat the exact expression.

### Critical Full-Text Search Pitfalls

1. **Ranking huge match sets before `LIMIT`:** GIN does not store rank order — if a common word matches 200,000 rows, Postgres must fetch all 200,000 rows from the heap to compute `ts_rank_cd` before taking `LIMIT 20`! Mitigate by pairing with selective filters (e.g., `tenant_id` via `btree_gin`, date range, or dedicated search engine like Meilisearch/OpenSearch/ParadeDB `pg_search` for BM25 ranking at scale).
2. **GIN `fastupdate` latency spikes:** On write-heavy tables, GIN pending-list flushes cause periodic multi-second stalls. Tune `gin_pending_list_limit` (e.g., `256kB`) or `WITH (fastupdate = off)` if read/write p99 latency spikes appear (`query-index-maintenance-hot.md`).
3. **Fuzzy matching, typo tolerance, or substring `LIKE '%foo%'`:** Use `pg_trgm` (needs strings ≥3 chars to extract trigrams well):

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY articles_title_trgm_idx
  ON articles USING gin (title gin_trgm_ops);

-- Accelerates ILIKE '%postgres%', similarity %, and <% word_similarity
SELECT id, title FROM articles WHERE title ILIKE '%postgres%' LIMIT 20;
```

### PG 19 Upgrade: Recompute and Reindex Text-Search Data

- **Stemmers changed:** PG 19 updated the English, French, German, Lithuanian, Norwegian, Spanish, Swedish, and Turkish Snowball stemmers (some words stem differently) and replaced the Dutch algorithm (old one: `dutch_porter`). Stored `tsvector` values built by the old stemmer won't match queries stemmed by the new one. After `pg_upgrade`, **recompute stored vectors** (batched `UPDATE ... SET title = title` for trigger- or `STORED`-generated columns) and `REINDEX INDEX CONCURRENTLY` expression indexes over `to_tsvector(...)`.
- **Locale provider:** PG 19 full text search and `pg_trgm` classify characters using the database's locale provider (ICU/builtin) instead of always libc. In non-libc databases, reindex FTS and `pg_trgm` indexes after `pg_upgrade` (`ops-major-upgrades-collation.md`).
- PG 19 also adds Polish and Esperanto stemmers.

Reference: [Full Text Search](https://www.postgresql.org/docs/current/textsearch.html), [Text Search Triggers](https://www.postgresql.org/docs/current/textsearch-features.html#TEXTSEARCH-UPDATE-TRIGGERS), [pg_trgm](https://www.postgresql.org/docs/current/pgtrgm.html), [PG 19 Release Notes](https://www.postgresql.org/docs/19/release-19.html)
