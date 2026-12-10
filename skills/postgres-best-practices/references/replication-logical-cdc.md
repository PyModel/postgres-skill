---
title: Logical Replication, CDC and Zero-Downtime Migrations Between Clusters
impact: HIGH
impactDescription: Enables near-zero-downtime major upgrades and cloud moves, and prevents broken subscriptions, missing UPDATE/DELETE replication, sequence collisions at cutover, and slot-driven disk outages
tags: logical-replication, publication, subscription, pgoutput, replica-identity, cdc, debezium, sequences, pg_createsubscriber, blue-green, citus, sharding
---

## Logical Replication, CDC and Zero-Downtime Migrations Between Clusters

Logical replication decodes WAL into row changes (`pgoutput`) and applies them on another cluster, which can run a different major version, OS or schema layout. It powers blue/green upgrades, cloud migrations, selective replicas and CDC. It replicates **row changes only**: no DDL and no incremental sequence changes. Every UPDATE/DELETE needs a replica identity, and every slot is a WAL-retention liability.

### 1. Publication, Subscription, Initial Copy & Slot Sizing

```sql
-- Publisher permissions: replication role also needs USAGE + SELECT on published objects
GRANT USAGE ON SCHEMA public TO replicator;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO replicator;
ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO replicator;

-- Publisher. Pre-19: wal_level = logical (restart). PG 19: wal_level = replica is enough (section 6).
CREATE PUBLICATION app_pub FOR TABLE orders, customers, order_items;
-- Schema-wide (PG 15+): CREATE PUBLICATION app_pub FOR TABLES IN SCHEMA public;
-- Caution: FOR ALL TABLES requires superuser and prevents later ADD/DROP TABLE edits;
-- prefer explicit table lists, FOR TABLES IN SCHEMA, or PG 19 FOR ALL TABLES EXCEPT (...).

-- Subscriber: create the schema FIRST (pg_dump --schema-only); DDL is not replicated
CREATE SUBSCRIPTION app_sub
  CONNECTION 'host=src.internal dbname=app user=replicator sslmode=verify-full'
  PUBLICATION app_pub;
-- Pre-seeded target (e.g., loaded via pg_dump/pg_restore): add WITH (copy_data = false)
```

- **Peak replication slot sizing during initial sync:** Each subscription uses **1 permanent slot** plus up to **`max_sync_workers_per_subscription`** (default 2) **temporary slots** while copying tables in parallel (dropped once streaming begins). Size `max_replication_slots >= subscriptions + max_sync_workers_per_subscription + physical_slots + headroom` (and size `max_wal_senders`, `max_logical_replication_workers`, and `max_worker_processes` to match).
- **Privileges:** Creating subscriptions requires `pg_create_subscription` (PG 16+) or superuser.
- **Output plugins:** Native logical replication uses built-in `pgoutput`; third-party CDC pipelines may use optional plugins such as `wal2json` on a manual logical slot (`pg_create_logical_replication_slot('slot', 'wal2json')`).

### 2. Replica Identity: Required for UPDATE/DELETE

Without a replica identity, the publisher **rejects** UPDATE/DELETE on a published table (`cannot update table ... because it does not have a replica identity`).

| `REPLICA IDENTITY` | Old-row key logged | Requirement / cost |
|---|---|---|
| `DEFAULT` | Primary key columns (`NOTHING` if no PK) | Add a PK: the best option |
| `USING INDEX idx` | That index's columns | Unique, non-partial, non-deferrable, all columns `NOT NULL` |
| `FULL` | Entire old row | Much more WAL per UPDATE/DELETE. Subscriber matches by B-tree index if one fits (PG 16+), otherwise a seq scan **per row** |
| `NOTHING` | Nothing | UPDATE/DELETE cannot be published |

```sql
-- Find user tables that will break UPDATE/DELETE replication
SELECT c.oid::regclass AS table_name
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND c.relreplident IN ('d', 'n')
  AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary);
```

Prefer adding a PK online ([schema-zero-downtime-migrations.md](schema-zero-downtime-migrations.md)) over `FULL` on large, write-heavy tables.

### 3. Row Filters, Column Lists (PG 15+), and Generated Columns (PG 18+)

```sql
CREATE PUBLICATION eu_orders FOR TABLE orders (id, region, customer_id, total, created_at)
  WHERE (region = 'eu');

-- PG 18+: replicate STORED generated columns (enum: 'none' default | 'stored'; virtual cols are NOT replicated)
CREATE PUBLICATION orders_with_gen FOR TABLE orders
  WITH (publish_generated_columns = 'stored');
```

- If UPDATE/DELETE are published, the `WHERE` may reference only replica-identity columns, and the column list must include them.
- A row updated out of the filter becomes a DELETE on the subscriber; one updated into the filter becomes an INSERT.
- **Generated columns (PG 18+):** `publish_generated_columns` accepts `'none'` or `'stored'` (not a boolean). Subscribers receive them as regular columns; an explicit column list takes precedence over `publish_generated_columns`; pre-18 subscribers do not copy generated columns during initial sync.

### 3b. Managing Publications & Subscriptions (Incl. Unreachable Publisher)

```sql
-- Publisher: alter table membership or DML scope
ALTER PUBLICATION app_pub ADD TABLE shipments;
ALTER PUBLICATION app_pub DROP TABLE legacy_table;
ALTER PUBLICATION app_pub SET (publish = 'insert, update');

-- Subscriber: pick up newly added tables (copy_data = false if pre-loaded)
ALTER SUBSCRIPTION app_sub REFRESH PUBLICATION;
ALTER SUBSCRIPTION app_sub SET PUBLICATION new_pub;
ALTER SUBSCRIPTION app_sub DISABLE;
ALTER SUBSCRIPTION app_sub ENABLE;
ALTER SUBSCRIPTION app_sub CONNECTION 'host=new-src.internal dbname=app user=replicator sslmode=verify-full';
```

**Dropping a subscription when the publisher is unreachable** (plain `DROP SUBSCRIPTION` hangs/fails trying to drop the remote slot):

```sql
ALTER SUBSCRIPTION app_sub DISABLE;
ALTER SUBSCRIPTION app_sub SET (slot_name = NONE);
DROP SUBSCRIPTION app_sub;
-- Once the publisher is back, drop the orphaned slot manually so WAL does not fill disk:
-- SELECT pg_drop_replication_slot('app_sub');
```

### 4. What Is NOT Replicated

- **DDL.** Apply additive schema changes to subscribers **before** the publisher. To drop a column safely: remove it from any PG 15+ publication column list first (`ALTER PUBLICATION ... SET TABLE ...`), drop on the **publisher**, then drop on the **subscriber**. A column missing on the subscriber stops the apply worker.
- **Sequences before PG 19,** and incremental sequence changes even on PG 19 (section 5).
- Views, materialized views and large objects. `TRUNCATE` **is** replicated.

### 5. Sequences (PG 19 Sync Is On Demand, Not Streaming)

PG 19 publishers can include sequences, but values are copied only at `CREATE SUBSCRIPTION` (`copy_data`), on `REFRESH PUBLICATION` for newly added sequences, and on `REFRESH SEQUENCES`. Between syncs, subscriber sequences fall behind.

```sql
-- Publisher (PG 19, superuser; no per-sequence list form)
CREATE PUBLICATION app_pub_all FOR ALL TABLES, ALL SEQUENCES;

-- Subscriber, right before cutover (after the write freeze)
ALTER SUBSCRIPTION app_sub REFRESH SEQUENCES;
```

- Sequence definitions must match. On a mismatch the sync worker errors and retries until fixed with `ALTER SEQUENCE`.
- Drift check: compare `pg_subscription_rel.srsublsn` with `pg_get_sequence_data().page_lsn`. It is blind within one cached block (~32 values), so always refresh at cutover.

**Pre-19 publisher (or extra safety): set sequences at cutover from the frozen source.**

```sql
-- On the source after writes stop; run the generated statements on the target
SELECT format('SELECT setval(%L, %s, true);',
              quote_ident(schemaname) || '.' || quote_ident(sequencename), last_value + 1000)
FROM pg_sequences WHERE last_value IS NOT NULL;
```

### 6. PG 19 Additions and Their Traps

- **`effective_wal_level`:** with `wal_level = replica`, creating the first logical slot raises the effective level to logical with no restart. Dropping or invalidating the **last** logical slot lowers it again (asynchronously, via the checkpointer), and that **invalidates logical slots on standbys**. Keep one long-lived logical slot if standbys decode, or set `wal_level = logical` explicitly.
- **`FOR ALL TABLES EXCEPT (TABLE audit_log, scratch)`:** for partitioned tables, list only the root.
- **`retain_dead_tuples = true`:** keeps the data needed to detect `update_deleted` conflicts by creating a `pg_conflict_detection` physical slot on the subscriber. That retention grows while the subscription is disabled or its apply worker keeps failing, so bound it with `max_retention_duration` (ms; 0 = unbounded).
- **`CREATE SUBSCRIPTION ... SERVER foreign_server`:** takes connection parameters from a `postgres_fdw` server and user mapping instead of a `CONNECTION` string.
- **Per-subscription `wal_receiver_timeout`**, and `pg_stat_subscription_stats.sync_error_count` renamed to `sync_table_error_count` plus `sync_seq_error_count`. Update dashboards.

### 7. `pg_createsubscriber` (PG 17+): Skip the Initial Copy

For multi-TB databases, turn an existing physical standby into a logical subscriber instead of copying through a new subscription:

```bash
# Target standby must be STOPPED; dry run first
pg_createsubscriber -D /data/standby -P 'host=primary dbname=app user=postgres' \
  -d app --publication=app_pub --subscription=app_sub --dry-run
```

- Source `wal_level`: `logical` on PG 17/18; `replica` or `logical` on PG 19.
- No DDL on the source while it runs.
- A failure after the promotion step means rebuilding the standby.
- If the target is a **synchronous** standby, primary commits can stall while it runs.
- Useful options: `-a/--all` (PG 18, all databases), `-T` (two-phase), `--clean=publications`.

**Logical decoding from a standby (PG 16+)** offloads CDC from the primary. Give the standby a `primary_slot_name` and `hot_standby_feedback = on`, or catalog cleanup on the primary invalidates its logical slots. Slots that survive failover: [replication-physical-ha.md](replication-physical-ha.md).

### 8. Monitoring, Initial Sync Progress, and Conflict Handling

```sql
-- Publisher: slot lag (each slot retains WAL; cap with max_slot_wal_keep_size & PG 18 idle_replication_slot_timeout)
SELECT slot_name, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)) AS lag
FROM pg_replication_slots WHERE slot_type = 'logical';

-- Subscriber: per-table initial sync state ('i' init, 'd' data copy, 'f' finished copy,
-- 's' synchronized during init — does NOT prove live streaming lag is zero, 'r' ready/streaming)
SELECT s.subname, sr.srrelid::regclass AS table_name, sr.srsubstate AS state, sr.srsublsn
FROM pg_subscription_rel sr
JOIN pg_subscription s ON s.oid = sr.srsubid
ORDER BY s.subname, table_name::text;

-- Subscriber: leader apply-worker lag (filters out PG 17+ parallel apply workers)
SELECT s.subname, st.received_lsn, st.latest_end_lsn,
       now() - st.latest_end_time AS time_lag
FROM pg_subscription s
JOIN pg_stat_subscription st ON st.subid = s.oid
WHERE st.pid IS NOT NULL AND st.relid IS NULL
  AND coalesce(to_jsonb(st)->>'worker_type', 'apply') = 'apply';

-- Subscriber: apply/sync errors and conflict counters (confl_*, PG 18+;
-- check server logs for the failing tuple/LSN details)
SELECT subname, apply_error_count, sync_table_error_count, confl_insert_exists, confl_update_missing
FROM pg_stat_subscription_stats;
```

An apply error (duplicate key, missing column) stops the stream and the publisher slot keeps growing. Fix the subscriber data, or skip one transaction with `ALTER SUBSCRIPTION app_sub SKIP (lsn = '0/14C0378')` (PG 15+, LSN from the log). Set `disable_on_error = true` (PG 15+) to avoid error loops. Keep subscriber tables read-only for the app (`app_readonly` grants) until cutover.

### 9. Blue/Green Major Upgrade or Cloud Move Runbook

1. **Prepare:** every table has a PK or replica identity, and the target runs the new version with the same extensions.
2. **Schema:** `pg_dump --schema-only` to green (target-version `pg_dump`). **Defer non-PK index creation** on green until after initial data copy completes to dramatically speed up sync. Freeze DDL until cutover.
3. **Subscribe:** create the publication on blue and the subscription on green (for multi-TB tables, seed via dump/restore and subscribe with `copy_data = false`, or use `pg_createsubscriber`), wait until every table in `pg_subscription_rel` reaches `'r'`, then build deferred indexes.
4. **Verify:** compare approximate counts (`pg_stat_user_tables.n_live_tup`) while streaming; run full exact `count(*)` verification **only after stopping writes and draining lag to 0** (full scan per table). Run `amcheck` and `ANALYZE` on green, and rehearse app reads.
5. **Cut over:** stop writes on blue (revoke `app_runtime` writes, or pause the pooler), wait for lag 0, sync sequences (section 5), point the app at green.
6. **Rollback path:** before opening writes on green, drop green's subscription (or use `origin = none`, PG 16+, to avoid a replication loop), then create a reverse publication on green and a subscription on blue with `copy_data = false` so blue stays current.
7. **Clean up** after the rollback window: drop subscriptions (this drops the remote slots) and decommission blue.

### 10. CDC, Bulk Copy and Sharding Ecosystem

| Need | Tool (role only) | Watch |
|---|---|---|
| Stream changes to Kafka/consumers | Debezium (logical decoding via `pgoutput`) | Heartbeats so idle DBs advance the slot; alert on slot lag |
| Postgres → warehouse/queues CDC | PeerDB | Same slot-lag discipline |
| Clone a live DB quickly, then follow | pgcopydb (`pg_dump`/`pg_restore` automation; `follow` is `pgoutput` CDC) | Needs logical decoding on the source |
| Migrate from MySQL/SQLite/MS SQL | pgloader | Validate type mapping and collations |
| Scale writes past one primary | Citus (distribution column, co-located tables, reference tables) | Choose the distribution key like a partition key |

Shard only after exhausting a bigger primary, read replicas, partitioning ([schema-partitioning.md](schema-partitioning.md)) and pooling: cross-shard joins and transactions cost latency and complexity.

Reference: [Logical Replication](https://www.postgresql.org/docs/current/logical-replication.html), [CREATE PUBLICATION](https://www.postgresql.org/docs/current/sql-createpublication.html), [CREATE SUBSCRIPTION](https://www.postgresql.org/docs/current/sql-createsubscription.html), [Sequence Replication](https://www.postgresql.org/docs/current/logical-replication-sequences.html), [pg_createsubscriber](https://www.postgresql.org/docs/current/app-pgcreatesubscriber.html), [ALTER TABLE REPLICA IDENTITY](https://www.postgresql.org/docs/current/sql-altertable.html)
