---
title: Partition Large Tables Correctly for Query and Retention Performance
impact: MEDIUM-HIGH
impactDescription: Enables instant retention drops, bounded index/vacuum sizes past ~100M rows, and partition maintenance without parent-table lock outages
tags: partitioning, large-tables, time-series, range, list, hash, attach-partition, detach-concurrently, partition-pruning, concurrent-index
---

## Partition Large Tables Correctly for Query and Retention Performance

Declarative partitioning pays off when a table passes ~50-100 GB / ~100M rows, queries consistently filter on one key (usually time or tenant), or old data must be purged without huge `DELETE` + `VACUUM` churn. It costs planning time, lock-table slots and index multiplication, so don't partition small tables. Partition maintenance itself is DDL on a hot parent: use the lock-safe forms below.

### 1. Choose the Strategy and Key

| Strategy | Use when | Watch out |
|---|---|---|
| `RANGE` | Time series, retention by age | Pre-create future partitions (cron / `pg_partman`) |
| `LIST` | Discrete values: region, tenant tier, status | Unlisted values fail unless a DEFAULT partition exists |
| `HASH` | Even spread with no natural range (`MODULUS`/`REMAINDER`) | No retention benefit; changing the modulus means rebuilding all data |

Pick the key that (a) nearly every hot query filters on and (b) defines retention. Every `PRIMARY KEY` / `UNIQUE` constraint must include all partition-key columns; global uniqueness without the key is not supported.

**Correct (RANGE, the common case):**

```sql
CREATE TABLE events (
  id bigint GENERATED ALWAYS AS IDENTITY,   -- identity on a partitioned table: PG 17+
  device_id bigint NOT NULL,                -- (PG 15-16: bigint DEFAULT nextval('events_id_seq'))
  created_at timestamptz NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (created_at, id)              -- must contain the partition key
) PARTITION BY RANGE (created_at);

-- Fine at table-creation time. On a LIVE parent, PARTITION OF takes ACCESS EXCLUSIVE
-- on the parent: use the ATTACH recipe in section 2 instead.
CREATE TABLE events_2026_01 PARTITION OF events
  FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-02-01 00:00:00+00');
```

**LIST and HASH:**

```sql
CREATE TABLE accounts (
  id bigint NOT NULL, region text NOT NULL, name text NOT NULL,
  PRIMARY KEY (region, id)
) PARTITION BY LIST (region);
CREATE TABLE accounts_eu PARTITION OF accounts FOR VALUES IN ('eu-west', 'eu-central');
CREATE TABLE accounts_us PARTITION OF accounts FOR VALUES IN ('us-east', 'us-west');

CREATE TABLE sessions (
  user_id bigint NOT NULL, id bigint NOT NULL, payload jsonb,
  PRIMARY KEY (user_id, id)
) PARTITION BY HASH (user_id);
CREATE TABLE sessions_p0 PARTITION OF sessions FOR VALUES WITH (MODULUS 4, REMAINDER 0);
CREATE TABLE sessions_p1 PARTITION OF sessions FOR VALUES WITH (MODULUS 4, REMAINDER 1);
CREATE TABLE sessions_p2 PARTITION OF sessions FOR VALUES WITH (MODULUS 4, REMAINDER 2);
CREATE TABLE sessions_p3 PARTITION OF sessions FOR VALUES WITH (MODULUS 4, REMAINDER 3);
```

**Sub-partitioning** (`PARTITION OF ... PARTITION BY ...`) multiplies partition counts (12 months × 16 hashes = 192 leaves). Use it only when both levels prune in real queries; otherwise you pay planning and lock cost for nothing.

### 2. Add Partitions to a Live Table: `ATTACH`, Not `PARTITION OF`

`CREATE TABLE ... PARTITION OF` takes **`ACCESS EXCLUSIVE` on the parent** and queues behind every running query. `ATTACH PARTITION` takes only `SHARE UPDATE EXCLUSIVE` on the parent (plus `ACCESS EXCLUSIVE` on the table being attached and on the DEFAULT partition, if any). It scans the new table to prove the bound unless a valid `CHECK` already proves it, and it builds any missing matching index non-concurrently while holding those locks.

**Incorrect (lock-queue outage on a busy parent):**

```sql
CREATE TABLE events_2026_03 PARTITION OF events
  FOR VALUES FROM ('2026-03-01 00:00:00+00') TO ('2026-04-01 00:00:00+00');
```

**Correct (zero-downtime attach):**

```sql
-- 1. Standalone table: no lock on the parent (insert via the parent so identity/defaults apply)
CREATE TABLE events_2026_03 (LIKE events INCLUDING DEFAULTS INCLUDING CONSTRAINTS);

-- 2. Pre-build every index the parent has, so ATTACH only links them.
--    Constraint-backed parent indexes (PK/UNIQUE) only match a child *constraint*.
CREATE UNIQUE INDEX CONCURRENTLY events_2026_03_pkey ON events_2026_03 (created_at, id);
ALTER TABLE events_2026_03 ADD CONSTRAINT events_2026_03_pkey
  PRIMARY KEY USING INDEX events_2026_03_pkey;   -- standalone table: lock harms no traffic
CREATE INDEX CONCURRENTLY events_2026_03_device_time_idx
  ON events_2026_03 (device_id, created_at DESC);

-- 3. CHECK that matches the bound exactly, so ATTACH skips its validation scan
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE events_2026_03 ADD CONSTRAINT events_2026_03_bound CHECK (
  created_at IS NOT NULL
  AND created_at >= '2026-03-01 00:00:00+00' AND created_at < '2026-04-01 00:00:00+00'
) NOT VALID;
COMMIT;
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE events_2026_03 VALIDATE CONSTRAINT events_2026_03_bound;
COMMIT;

-- 4. Attach: SHARE UPDATE EXCLUSIVE on the parent, reads and writes keep flowing
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE events ATTACH PARTITION events_2026_03
  FOR VALUES FROM ('2026-03-01 00:00:00+00') TO ('2026-04-01 00:00:00+00');
COMMIT;

-- 5. The partition constraint now enforces the bound; drop the redundant CHECK
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE events_2026_03 DROP CONSTRAINT events_2026_03_bound;
COMMIT;
```

When attaching to a parent with a DEFAULT partition, a validated CHECK excluding the new range can spare the DEFAULT partition a scan under `ACCESS EXCLUSIVE`.

**Rollback without a DEFAULT partition.** Use a dedicated session outside a transaction block. Set session timeouts there, then close the connection. If detach is interrupted, inspect the pending state before using `FINALIZE` (section 4).

<!-- recipe: detach-concurrent -->
```sql
SET lock_timeout = '2s';
SET statement_timeout = '15min';
ALTER TABLE events DETACH PARTITION events_2026_03 CONCURRENTLY;
```

**Rollback with a DEFAULT partition.** Schedule the stronger `ACCESS EXCLUSIVE` lock on the parent. If the lock budget expires, roll back and retry when traffic permits.

<!-- recipe: detach-with-default -->
```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';
ALTER TABLE events DETACH PARTITION events_2026_03;
COMMIT;
```

### 3. Indexes on Partitioned Parents

`CREATE INDEX CONCURRENTLY` is not supported on a partitioned parent (still true in PG 19).

```sql
-- 1. Invalid parent stub: metadata-only, does not recurse
CREATE INDEX events_device_time_idx ON ONLY events (device_id, created_at DESC);

-- 2. Build concurrently per partition (outside any transaction block)
CREATE INDEX CONCURRENTLY events_2026_01_device_time_idx
  ON events_2026_01 (device_id, created_at DESC);

-- 3. Attach each; the parent index turns VALID once every partition is attached
ALTER INDEX events_device_time_idx ATTACH PARTITION events_2026_01_device_time_idx;
```

- **Per-partition indexes:** You may also create indexes on individual hot partitions (e.g., `events_2026_03`) without defining them on the parent — they stay local to that partition and do not propagate.
- **Reindexing all partitions online:** `REINDEX TABLE CONCURRENTLY events;` reindexes every child partition (run outside a transaction block).
- **Index-Only Scans** work across partitions once irrelevant partitions are pruned.

### 4. Retention: `DETACH ... CONCURRENTLY`, Archive, Drop

`DROP TABLE events_2025_01` (or a plain `DETACH`) takes `ACCESS EXCLUSIVE` on the parent. `DETACH PARTITION ... CONCURRENTLY` (PG 14+) uses two internal transactions with `SHARE UPDATE EXCLUSIVE` on the parent:

- It **cannot run inside a transaction block** (or a migration runner's wrapping tx).
- It is **not allowed when the parent has a DEFAULT partition**.
- If it is cancelled or fails midway, finish it with `... DETACH PARTITION ... FINALIZE`.

```sql
ALTER TABLE events DETACH PARTITION events_2025_01 CONCURRENTLY;
-- Optional archive first: COPY events_2025_01 TO ... or pg_dump -t events_2025_01
DROP TABLE events_2025_01;   -- standalone now; no parent lock
```

### 5. Verify Partition Pruning

Pruning happens at plan time for constants and at **execution time** for parameters, generic prepared plans and subquery values (`enable_partition_pruning = on`, the default). Runtime-pruned children show up as `Subplans Removed: N`.

```sql
PREPARE q(timestamptz) AS SELECT count(*) FROM events WHERE created_at >= $1 AND created_at < $1 + interval '1 day';
SET plan_cache_mode = force_generic_plan;   -- session-level, for the test only
EXPLAIN (ANALYZE, BUFFERS) EXECUTE q('2026-01-15 00:00:00+00');
--  Append (actual rows=...)
--    Subplans Removed: 11        <- runtime pruning worked
--    ->  Index Only Scan using events_2026_01_pkey on events_2026_01 ...
```

No pruning means the query doesn't filter on the key, wraps it in a non-immutable expression, or compares with a mismatched type. Partition-to-partition joins and aggregates (`enable_partitionwise_join/aggregate`, off by default) are covered in [query-plan-nodes-joins.md](query-plan-nodes-joins.md).

### 6. Other Gotchas

- **Partition count:** tens to a few hundred, not thousands. Each touched partition and index takes a lock slot and planning time, worst when queries omit the key.
- **`max_locks_per_transaction` (PG 19):** default 64 → 128, and lock-table allocation changed, so **double any custom value** when upgrading to keep the same capacity.
- **Index multiplication:** every parent index exists on every partition. Keep the set minimal.
- **Version notes:** PG 17 allows identity columns and **exclusion constraints** on partitioned tables (exclusion constraints must include equality on every partition key). PG 18 allows `NOT VALID` foreign keys on partitioned tables. PG 19 supports `COPY partitioned_table TO ...` directly and makes `vacuumdb --analyze-only` / `--analyze-in-stages` include partitioned parents (autovacuum never analyzes parents; run `ANALYZE parent` yourself on older versions).
- **Beyond one node:** partitioning splits one table on one server. For write scale past one primary, see Citus and sharding in [replication-logical-cdc.md](replication-logical-cdc.md).

Reference: [Table Partitioning](https://www.postgresql.org/docs/current/ddl-partitioning.html), [ALTER TABLE ATTACH/DETACH PARTITION](https://www.postgresql.org/docs/current/sql-altertable.html), [CREATE INDEX](https://www.postgresql.org/docs/current/sql-createindex.html), [Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
