---
title: Vector Similarity Search with pgvector (HNSW, IVFFlat, Filtering, Quantization)
impact: MEDIUM-HIGH
impactDescription: Keeps ANN queries fast with measured recall, avoids empty filtered results, and sizes index builds so they finish
tags: pgvector, vector, embeddings, hnsw, ivfflat, ann, halfvec, binary-quantization, iterative-scan, recall, rag
---

## Vector Similarity Search with pgvector (HNSW, IVFFlat, Filtering, Quantization)

`pgvector` is a **third-party extension** (not core PostgreSQL; facts below follow its README, v0.8.x). It stores embeddings next to relational data, so joins, RLS, transactions, backups, and replication come for free. Without an index it does exact search (perfect recall, linear cost). An approximate (ANN) index trades recall for speed, and **returns different results than exact search**, so recall must be measured, not assumed.

### 1. Types, limits, and operators

| Type | Storage | Max dims stored | Max dims **indexable** (HNSW/IVFFlat) |
|---|---|---|---|
| `vector(n)` (float4) | `4·n + 8` bytes | 16,000 | 2,000 |
| `halfvec(n)` (float2) | `2·n + 8` bytes | 16,000 | 4,000 |
| `bit(n)` | `n/8 + 8` bytes | (core type) | 64,000 |
| `sparsevec(n)` | `8·nnz + 16` bytes | 16,000 non-zero | 1,000 non-zero (HNSW only) |

| Operator | Distance | Opclass suffix | Notes |
|---|---|---|---|
| `<->` | L2 (Euclidean) | `_l2_ops` | |
| `<#>` | **negative** inner product | `_ip_ops` | Multiply by -1 for the score; fastest for unit-normalized embeddings |
| `<=>` | cosine distance | `_cosine_ops` | Similarity = `1 - distance`; zero vectors are not indexed |
| `<+>` | L1 (taxicab) | `_l1_ops` | HNSW |
| `<~>` | Hamming (`bit`) | `bit_hamming_ops` | |
| `<%>` | Jaccard (`bit`) | `bit_jaccard_ops` | HNSW |

Opclass prefix follows the type: `vector_cosine_ops`, `halfvec_cosine_ops`, `sparsevec_l2_ops`. The index is used only for `ORDER BY <column> <op> <constant> LIMIT n` in ascending order. One index per distance function; `NULL` vectors are not indexed.

**Incorrect (expression in ORDER BY: no index, full scan):**

```sql
SELECT id FROM docs ORDER BY 1 - (embedding <=> $1) DESC LIMIT 10;
```

**Correct:**

```sql
SELECT id, 1 - (embedding <=> $1) AS similarity
FROM docs ORDER BY embedding <=> $1 LIMIT 10;
```

### 2. HNSW vs IVFFlat

| | HNSW | IVFFlat |
|---|---|---|
| Speed/recall trade-off | Better | Worse |
| Build time / memory | Slower, more memory | Faster, less memory |
| Empty-table build | Fine (no training) | **Build after data is loaded**; too few rows per list ⇒ missing results |
| Build knobs | `m` (16), `ef_construction` (64) | `lists`: start at `rows/1000` (≤1M rows) or `sqrt(rows)` (>1M) |
| Query knob | `hnsw.ef_search` (40) | `ivfflat.probes` (1); start at `sqrt(lists)` |

Default to HNSW unless build time or memory is the binding constraint.

```sql
-- Build with enough memory and workers; CONCURRENTLY: never inside a transaction block.
SET maintenance_work_mem = '8GB';               -- graph must fit, else a NOTICE and a much slower build
SET max_parallel_maintenance_workers = 7;       -- plus leader; may need max_parallel_workers raised
CREATE INDEX CONCURRENTLY docs_embedding_hnsw
  ON docs USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
-- Rollback: DROP INDEX CONCURRENTLY docs_embedding_hnsw;
-- Progress: SELECT phase, blocks_done, blocks_total FROM pg_stat_progress_create_index;
```

Do not set `maintenance_work_mem` so high that it exhausts server memory. Load initial data first, index second. Raise `ef_construction`/`m` only after measuring low recall.

Per-query tuning stays scoped to one transaction:

```sql
BEGIN;
SET LOCAL hnsw.ef_search = 100;      -- or: SET LOCAL ivfflat.probes = 10;
SELECT id FROM docs ORDER BY embedding <=> $1 LIMIT 10;
COMMIT;
```

`hnsw.ef_search` also caps how many rows HNSW can return: `LIMIT 100` with `ef_search = 40` returns at most ~40 rows.

### 3. Filtered ANN (the empty-results trap)

With an ANN index, `WHERE` filters run **after** the index scan. If `tenant_id = $2` matches 10% of rows and `ef_search = 40`, you get about 4 rows back, not 10.

**Fixes, in order of preference:**

1. **Selective filter:** a plain B-tree on the filter column often wins; Postgres does exact search over the few matching rows (perfect recall).
2. **Iterative index scans (pgvector 0.8.0+):** keep scanning until enough rows pass the filter.

   ```sql
   BEGIN;
   SET LOCAL hnsw.iterative_scan = strict_order;   -- or relaxed_order (better recall, slightly out of order)
   SET LOCAL hnsw.max_scan_tuples = 20000;          -- default 20,000; scan budget
   SELECT id FROM docs WHERE tenant_id = $2 ORDER BY embedding <=> $1 LIMIT 10;
   COMMIT;
   ```

   IVFFlat: `ivfflat.iterative_scan = relaxed_order` + `ivfflat.max_probes`. With `relaxed_order`, wrap in a `MATERIALIZED` CTE and re-sort by `distance + 0` (the `+ 0` is needed on PG 17+) for strict output order. If raising `max_scan_tuples` doesn't help, raise `hnsw.scan_mem_multiplier` (× `work_mem`).
3. **Few distinct filter values:** partial ANN index per value: `CREATE INDEX … USING hnsw (embedding vector_cosine_ops) WHERE (category_id = 123);`
4. **Many tenants / strict isolation:** `PARTITION BY LIST (tenant_id)` with an ANN index per partition. A shared index lets one tenant's vectors hurt another's recall and speed (`schema-partitioning.md`).

### 4. Shrink the working set: halfvec, binary quantization, rerank

```sql
-- Half-precision index over a full-precision column (index up to 4,000 dims)
CREATE INDEX CONCURRENTLY docs_emb_half
  ON docs USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);
SELECT id FROM docs ORDER BY embedding::halfvec(1536) <=> $1::halfvec(1536) LIMIT 10;

-- Binary quantization (index up to 64,000 dims): tiny index, coarse ranking …
CREATE INDEX CONCURRENTLY docs_emb_bq
  ON docs USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);

-- … so over-fetch on Hamming distance, then rerank exactly on the original vectors
SELECT id FROM (
  SELECT id, embedding FROM docs
  ORDER BY binary_quantize(embedding)::bit(1536) <~> binary_quantize($1)
  LIMIT 100                                   -- 5–10× the final k
) c
ORDER BY c.embedding <=> $1 LIMIT 10;
```

The query expression must match the index expression exactly (same cast and dimension). Storing the column as `halfvec` instead of `vector` halves table size too. `STORAGE PLAIN` keeps vectors inline for faster scans (rows must then fit in an 8 KB page).

### 5. Measure recall against exact search

Recall@k = |ANN top-k ∩ exact top-k| / k over a sample of real queries. Run exact search by disabling index scans for one transaction:

```sql
BEGIN;
SET LOCAL enable_indexscan = off;            -- forces exact (sequential) search
SELECT id FROM docs WHERE tenant_id = $2 ORDER BY embedding <=> $1 LIMIT 10;
COMMIT;
```

Compare with the same query under production settings. Track recall after bulk loads, deletes, or embedding-model changes, and tune `ef_search`/`probes`/iterative scans until recall meets the target (e.g. ≥0.95), then check latency with `EXPLAIN (ANALYZE, BUFFERS)`. Exact search on a large table can be sped up with `max_parallel_workers_per_gather`.

### 6. Write, vacuum, and memory cost

- Every `INSERT`/`UPDATE` of an embedding inserts into the HNSW graph (`ef_construction` affects insert speed). Bulk-load with `COPY … (FORMAT BINARY)`, then build.
- A non-HOT `UPDATE` of any column re-inserts the row into every index, including the HNSW graph; keep embeddings in a side table (`doc_id` PK + `embedding`) if the parent row changes often.
- VACUUM of HNSW indexes is slow. The README suggests `REINDEX INDEX CONCURRENTLY idx;` then `VACUUM tbl;` (both outside a transaction block).
- Indexes need not fit in RAM, but perform best when they do: check `pg_size_pretty(pg_relation_size('docs_embedding_hnsw'))` against memory.
- Changing the embedding model means a new column + new index + backfill, not an in-place update; dimensions must match within one index (use expression + partial indexes for mixed dims).

### 7. pgvector vs a dedicated vector database

| Stay on pgvector when | Consider a dedicated engine when |
|---|---|
| Vectors must join with relational data, RLS, or transactions | Billions of vectors, or index memory far beyond one node even after quantization |
| Tens of millions of vectors on one node (with halfvec / binary quantization) | Very high sustained QPS where ANN CPU competes with OLTP on the primary |
| One backup/HA/security story is worth more than peak ANN speed | You need features pgvector lacks (built-in hybrid ranking, GPU indexes, multi-vector) |

Scale out first with read replicas for queries, or sharding (Citus and similar), before adding a second datastore. Hybrid search: combine with full-text search (`advanced-full-text-search.md`) via Reciprocal Rank Fusion in SQL or the app.

### Pitfalls

- `<#>` is the **negative** inner product; ascending order is correct for the index.
- Creating IVFFlat on an empty or tiny table, then loading data: poor recall. Rebuild after load.
- Mixing distance functions: an index built with `vector_l2_ops` is ignored by `<=>` queries.
- Session-level `SET hnsw.ef_search` leaks across pooled transactions; use `SET LOCAL` in a transaction (`conn-pooling.md`).
- Version-gate features: iterative scans need pgvector 0.8.0+; `halfvec`, `sparsevec`, `binary_quantize`, `<+>` need 0.7.0+. Check `SELECT extversion FROM pg_extension WHERE extname = 'vector';`.

Reference: [pgvector README](https://github.com/pgvector/pgvector), [Expression indexes](https://www.postgresql.org/docs/current/indexes-expressional.html), [Partial indexes](https://www.postgresql.org/docs/current/indexes-partial.html), [CREATE INDEX progress](https://www.postgresql.org/docs/current/progress-reporting.html#CREATE-INDEX-PROGRESS-REPORTING)
