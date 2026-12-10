---
title: Enable Extensions Only for a Concrete Workload
impact: LOW-MEDIUM
impactDescription: Unlocks major native capabilities while avoiding unnecessary upgrade and security surface area
tags: extensions, pg-stat-statements, btree-gist, pg-trgm, pgvector, pg-partman, hypopg, pg-plan-advice, postgres-fdw, amcheck, pgstattuple, pg-buffercache
---

## Enable Extensions Only for a Concrete Workload

Extensions unlock powerful index types, diagnostics, and data models, but every installed extension becomes a major-version `pg_upgrade` and managed-host compatibility dependency. Install an extension only when a concrete query or operational requirement demands it, and create it as `app_migrator` (or the provider's admin role), never from the runtime role.

| Extension | Use for | Key Notes / Version |
|-----------|---------|---------------------|
| `pg_stat_statements` | Production query workload visibility (`monitor-pg-stat-statements.md`) | Core contrib; requires `shared_preload_libraries`. Always enable in production. |
| `auto_explain` | Automatic logging of slow query `EXPLAIN (ANALYZE, BUFFERS)` plans | Core contrib; PG 19 adds `auto_explain.log_io` and `auto_explain.log_extension_options`. |
| `btree_gist` | Combining scalar `=` with range/geometry in GiST exclusion & PG 18+ temporal `WITHOUT OVERLAPS` keys | Core contrib; required for `EXCLUDE USING gist (room_id WITH =, period WITH &&)`. **Its `inet`/`cidr` opclasses block `pg_upgrade` to PG 19** (below). |
| `btree_gin` | Combining scalar equality with GIN (`tsvector`/JSONB/array) in one composite index | Core contrib; use selectively — GIN is still slower than B-tree on writes. |
| `pg_trgm` | Fuzzy matching, autocomplete, accelerated `LIKE`/`ILIKE '%term%'` | Core contrib (`advanced-full-text-search.md`); reindex after `pg_upgrade` to PG 19 in ICU/builtin-locale databases. |
| `unaccent` | Accent-insensitive search normalization | Core contrib; note default `unaccent(text)` is `STABLE` (wrap with explicit dictionary or `STORED` trigger carefully). |
| `hstore` | Flat `text → text` maps in legacy schemas | Core contrib; prefer `jsonb` for new designs (`schema-custom-types.md`). |
| `postgres_fdw` | Querying/joining another PostgreSQL server | Core contrib; see section below. |
| `amcheck` | Detecting B-tree/heap corruption and collation drift | Core contrib; `bt_index_check()` (`AccessShareLock`, OK on standbys), `bt_index_parent_check()` (`ShareLock`, primary only), `verify_heapam()`, `gin_index_check()` (PG 18). CLI: `pg_amcheck`. See `ops-major-upgrades-collation.md`. |
| `pgstattuple` | Exact/approximate bloat measurement | Core contrib; `pgstattuple()` reads the whole relation, `pgstattuple_approx()` uses the visibility map; `pgstatindex()` for B-trees (`monitor-vacuum-analyze.md`). |
| `pg_buffercache` | What is in shared buffers | Core contrib; `pg_buffercache_summary()` (PG 16) is cheap; the full view scans every buffer (`monitor-connection-memory.md`). |
| `pg_plan_advice` / `pg_stash_advice` | Stabilizing and pinning query plans across upgrades | **Core contrib in PG 19+**; must be loaded (`LOAD` or `*_preload_libraries`) before `EXPLAIN (PLAN_ADVICE)` works (`query-pitfalls-and-stats.md`). |
| `pgvector` | Vector embeddings and ANN search (`hnsw`, `ivfflat`) | Third-party; tuning, filtering, and recall in `advanced-vector-search.md`. |
| `pg_partman` | Automated partition creation and retention detachment | Third-party; eliminates manual partition cron scripts and `DEFAULT` partition traps. |
| `hypopg` | Testing hypothetical indexes in `EXPLAIN` without building them | Third-party; zero-risk staging/replica index validation. |
| `pg_repack` | Online table/index bloat removal | Third-party; essential on PG 15–18 (**superseded by native `REPACK (CONCURRENTLY)` on PG 19+**). |
| `PostGIS` | Full geospatial indexing, projections, and routing | Third-party; install only for real GIS, not simple 2D distance. |

### PG 19 Upgrade Blocker: `btree_gist` `inet`/`cidr` Indexes

btree_gist's `gist_inet_ops`/`gist_cidr_ops` can exclude rows that should match, so **`pg_upgrade` to PG 19 refuses clusters that still have such indexes**. PG 19 makes core GiST `inet_ops` the default. Fix on the old cluster before upgrading:

```sql
-- Find affected indexes (run in every database)
SELECT i.indexrelid::regclass AS index_name, i.indrelid::regclass AS table_name,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_opclass oc ON oc.oid = ANY (i.indclass::oid[])
WHERE oc.opcname IN ('gist_inet_ops', 'gist_cidr_ops');

-- Rebuild online with the core opclass (outside a transaction block), then drop the old one
CREATE INDEX CONCURRENTLY ip_allowlist_net_gist_core ON ip_allowlist USING gist (net inet_ops);
DROP INDEX CONCURRENTLY ip_allowlist_net_gist_old;
```

Exclusion constraints using the btree_gist opclass must be dropped and re-added with `inet_ops` (`ADD CONSTRAINT ... EXCLUDE` builds its index under `ACCESS EXCLUSIVE`; schedule a window or validate uniqueness in the app meanwhile).

### `postgres_fdw`: Remote Tables Without Surprises

```sql
CREATE EXTENSION IF NOT EXISTS postgres_fdw;
CREATE SERVER billing_srv FOREIGN DATA WRAPPER postgres_fdw
  OPTIONS (host 'billing.internal', dbname 'billing', port '5432',
           use_remote_estimate 'true',   -- ask the remote planner for row estimates
           fetch_size '1000',            -- rows per network fetch (default 100)
           extensions 'pg_trgm');        -- allow shipping this extension's immutable functions
CREATE USER MAPPING FOR app_runtime SERVER billing_srv
  OPTIONS (user 'billing_ro', password :'billing_ro_password');   -- psql variable from a secret store
CREATE SCHEMA IF NOT EXISTS billing;
IMPORT FOREIGN SCHEMA public LIMIT TO (invoices, payments)
  FROM SERVER billing_srv INTO billing;

-- Verify what is pushed down: look for WHERE / JOIN / ORDER BY / LIMIT inside "Remote SQL"
EXPLAIN (VERBOSE, COSTS OFF)
SELECT customer_id, sum(amount_cents) FROM billing.invoices
WHERE issued_at >= now() - interval '30 days' GROUP BY customer_id;
```

- Only built-in or listed-extension **immutable** operators/functions are shipped; anything else (a volatile function, a non-shippable cast) pulls every row over the network and filters locally.
- Joins push down only between foreign tables on the **same server** with the same user mapping.
- `batch_size` (PG 14+) batches remote inserts; `async_capable` (PG 14+) lets Append scan several servers in parallel.
- Without `use_remote_estimate`, run `ANALYZE billing.invoices` so the local planner has stats. PG 19 can import remote statistics instead of sampling rows (`import_stats 'true'` on the server or foreign table).
- **PG 19:** a `READ ONLY` (and `DEFERRABLE`) local transaction now propagates to the remote session, so read-only transactions can no longer modify remote rows through postgres_fdw.
- PostgreSQL 18 postgres_fdw cannot prepare a remote transaction for two-phase commit. Commit an outbox intent with the local change, apply remotely under a stable idempotency key, and reconcile ambiguous outcomes before retrying (see external-effects.md).

### Outdated Extension Habits to Retire

- **Do NOT install `uuid-ossp` or `pgcrypto` just for UUIDs:** Use core **`uuidv7()`** (PG 18+, time-ordered — best for PKs), core **`gen_random_uuid()`** (PG 13+), or its alias **`uuidv4()`** (PG 18+).
- **Prefer ICU nondeterministic collations or `lower()` expression indexes** over legacy `citext` for new schemas (`schema-data-types.md`).

Reference: [Additional Supplied Modules](https://www.postgresql.org/docs/current/contrib.html), [postgres_fdw](https://www.postgresql.org/docs/current/postgres-fdw.html), [amcheck](https://www.postgresql.org/docs/current/amcheck.html), [pgstattuple](https://www.postgresql.org/docs/current/pgstattuple.html), [pg_buffercache](https://www.postgresql.org/docs/current/pgbuffercache.html), [PG 19 Release Notes](https://www.postgresql.org/docs/19/release-19.html)
