---
title: Physical Streaming Replication, Read Replicas and High Availability
impact: HIGH
impactDescription: Prevents WAL-retention disk outages, replica query cancels, primary bloat from hot_standby_feedback, stale reads, and split-brain or slot loss during failover
tags: replication, streaming, standby, replication-slots, hot-standby-feedback, synchronous-commit, wait-for-lsn, failover, patroni, pg_rewind, failover-slots
---

## Physical Streaming Replication, Read Replicas and High Availability

Streaming replication ships WAL from a primary to byte-identical standbys. It gives read scaling and fast failover, and each knob trades between the primary's health (disk, bloat, commit latency) and the standby's (lag, query cancels, data loss on failover). Decide those trade-offs explicitly; the defaults decide them silently.

| Aspect | Physical (streaming) | Logical (`replication-logical-cdc.md`) |
|---|---|---|
| Scope | Entire cluster (byte-identical) | Selected tables / schemas |
| Major version | Must match (and same OS/collation) | Can differ (cross-version upgrades) |
| Standby writable? | No (read-only hot standby) | Yes (for non-replicated tables) |
| DDL replicated? | Yes (via WAL) | No (apply manually) |
| Primary use | HA failover, read scaling | CDC, selective sync, blue/green upgrades |

### 1. Setup Essentials

- Primary: `wal_level = replica` (default), `max_wal_senders` and `max_replication_slots` sized for replicas plus backup tools, and a role with `REPLICATION` (separate from `app_runtime`) in a `hostssl ... replication` pg_hba line.
- Standby: clone and configure in one step. `-R` writes `standby.signal` and `primary_conninfo`; `-C -S` creates a physical slot.

```bash
pg_basebackup -h primary -U replicator -D /data/pg -Xs -c fast -R -C -S standby_a
```

- Use identical major version, architecture and libc/ICU versions on every node: physical replicas share index files, so collation drift corrupts them ([ops-major-upgrades-collation.md](ops-major-upgrades-collation.md)).

### 2. Slots vs `wal_keep_size`, and Capping Retention

A **physical slot** makes the primary keep every WAL segment the standby hasn't confirmed, so the standby never falls off. An abandoned slot keeps WAL until the disk fills and the primary stops. `wal_keep_size` keeps a fixed amount without slots, so a long outage forces a re-clone. Use slots **and** a cap:

```sql
ALTER SYSTEM SET max_slot_wal_keep_size = '50GB';      -- default -1 = unlimited
ALTER SYSTEM SET idle_replication_slot_timeout = '2d';  -- PG 18+, 0 (off) by default
SELECT pg_reload_conf();

SELECT slot_name, slot_type, active, wal_status, inactive_since,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       xmin, catalog_xmin       -- non-NULL catalog_xmin on logical slots also holds back VACUUM
FROM pg_replication_slots
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC;
```

`wal_status`: `reserved` → `extended` → `unreserved` (WAL is about to be removed) → `lost` (standby must be re-cloned). Alert on `unreserved`, inactive slots and retained WAL above ~50% of the cap. Drop dead slots with `SELECT pg_drop_replication_slot('standby_old');`.

### 3. Standby Query Conflicts: Cancels vs Primary Bloat

Replay can remove row versions a standby query still needs. The standby either waits (lag) or cancels the query (`ERROR: canceling statement due to conflict with recovery`).

| Setting (on standby) | Effect | Cost |
|---|---|---|
| `max_standby_streaming_delay = 30s` (default) | Total streaming-replay delay allowed before cancels (`-1` waits forever → unbounded lag; `0` cancels immediately) | Lag grows while waiting |
| `max_standby_archive_delay = 30s` (default) | Same delay bound when replaying WAL segments from archive | Archive replay lag grows |
| `hot_standby_feedback = on` (default off) | Standby reports its oldest snapshot; primary VACUUM keeps those rows | **Primary bloat** from long standby queries |
| Separate analytics replica with a large delay | OLTP replicas stay fresh | Analytics replica lags |

**Incorrect:** `hot_standby_feedback = on` on a replica serving multi-hour `analytics_ro` reports. The primary's VACUUM stalls cluster-wide.

**Correct:** keep feedback on for short-query OLTP replicas, put long reports on a dedicated replica (or logical/ETL copy) with a larger delay, and set `statement_timeout` for `analytics_ro`. Watch cancels by cause:

```sql
SELECT datname, confl_snapshot, confl_lock, confl_bufferpin, confl_deadlock, confl_active_logicalslot
FROM pg_stat_database_conflicts WHERE datname = current_database();
```

### 4. Synchronous Replication and `synchronous_commit`

```ini
# Priority: the first 1 listed connected standby is synchronous
synchronous_standby_names = 'FIRST 1 (standby_a, standby_b)'
# Quorum: any 1 of the listed must confirm (better with 2+ standbys)
synchronous_standby_names = 'ANY 1 (standby_a, standby_b, standby_c)'
```

| `synchronous_commit` | Commit returns after | Loss window if primary dies |
|---|---|---|
| `off` | Local WAL buffer (flushed shortly after) | Last few hundred ms; no corruption |
| `local` | Local flush | Unreplicated tail |
| `remote_write` | Sync standby received + OS-written | Standby OS crash at the same time |
| `on` (default) | Sync standby flushed to disk | None for committed tx |
| `remote_apply` | Sync standby replayed it (visible to reads) | None; highest latency |

With one listed sync standby and no spare, its outage **blocks every commit**. Use `ANY 1 (...)` across two or more standbys, or let your HA manager relax sync mode. `synchronous_commit` is settable per transaction: run bulk loads at `off` and payments at `on` (`BEGIN; SET LOCAL synchronous_commit = off; ... COMMIT;`).

### 5. Read-Your-Writes on Replicas: `WAIT FOR LSN` (PG 19)

```sql
-- Primary, right after the write commits. Use the INSERT LSN: with synchronous_commit = off
-- the write LSN can precede the COMMIT record.
SELECT pg_current_wal_insert_lsn();          -- e.g. '0/1A2B3C40'

-- Standby, as a top-level statement before the read
WAIT FOR LSN '0/1A2B3C40' WITH (MODE 'standby_replay', TIMEOUT '2s');
SELECT * FROM orders WHERE id = $1;
```

- Modes: `standby_replay` (default), `standby_write`, `standby_flush`, `primary_flush`.
- `NO_THROW` returns a status instead of raising, so the app can fall back to the primary.
- `WAIT` must be **top-level**: not in a function, procedure or `DO` block. It is rejected while the transaction holds a snapshot (after the first query of a `REPEATABLE READ`/`SERIALIZABLE` tx, an open cursor or an exported snapshot) or holds locks (even at `READ COMMITTED`, from an earlier statement). Run it in autocommit or as the first statement.
- Pre-19: compare `pg_last_wal_replay_lsn()` on the standby, use `synchronous_commit = remote_apply`, or route the session's next reads to the primary.

### 6. Lag Monitoring

LSN progression flows `pg_current_wal_lsn()` → `sent_lsn` → `write_lsn` → `flush_lsn` → `replay_lsn`; the gap between any two pinpoints where lag sits (network send vs standby disk flush vs replay).

```sql
-- Primary
SELECT application_name, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn)) AS send_lag_bytes,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn)) AS replay_lag_bytes,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)) AS total_bytes_behind,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;

-- Standby: confirm recovery mode, WAL receiver health, and actual LSN equality
SELECT pg_is_in_recovery();
SELECT status, written_lsn, flushed_lsn, latest_end_lsn, latest_end_time, slot_name
FROM pg_stat_wal_receiver;

SELECT pg_last_wal_receive_lsn() AS received_lsn,
       pg_last_wal_replay_lsn()  AS replayed_lsn,
       pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS replay_lag_bytes,
       now() - pg_last_xact_replay_timestamp() AS replay_age;
-- Caveat: replay_age grows on an idle primary even when caught up; check received_lsn = replayed_lsn!
```

PG 19 adds `pg_stat_recovery` on standbys (`promote_triggered`, `last_replayed_end_lsn`, `last_replayed_tli`, `replay_end_lsn`, ...) for startup-process state.

### 7. Failover, Fencing and Rejoin

- **Use an HA manager**, e.g. Patroni with a consensus store (etcd, Consul, ZooKeeper or Kubernetes). It holds the leader lock, fences the old primary, picks the promotable standby (`maximum_lag_on_failover` for async setups, or its synchronous mode), and rewires replicas. Manual `pg_promote()` without fencing risks split brain.
- **Rejoin the old primary with `pg_rewind`** instead of re-cloning. The target needs `wal_log_hints = on` **or** data checksums (default from PG 18), plus `full_page_writes = on`. `-R` (write recovery config) requires `--source-server`.

```bash
pg_rewind --target-pgdata=/data/pg --source-server='host=new-primary user=postgres dbname=postgres' -R
```

- **Cascading replicas** set `primary_conninfo` to another standby to offload WAL sending. Cascaded standbys can't be synchronous, and their lag adds up.
- **Shutdown (PG 19):** a primary normally waits at shutdown until senders have shipped all WAL. `wal_sender_shutdown_timeout` (default `-1`, wait forever) bounds that wait, but a timed-out standby may then be out of sync. Keep it unset for planned switchovers.

### 8. Keep Logical Slots Through Failover (PG 17+)

Logical slots live only on the primary unless synced. To let CDC and subscribers continue after promotion:

- **Slots:** create them with `failover = true` (`CREATE SUBSCRIPTION ... WITH (failover = true)`, or the `failover` argument of `pg_create_logical_replication_slot`).
- **Standby settings:** `sync_replication_slots = on`, `primary_slot_name` set (a physical slot), `hot_standby_feedback = on`, and a valid `dbname` in `primary_conninfo`.
- **Primary:** list the standby's physical slot in `synchronized_standby_slots` so logical consumers never get ahead of the failover candidate.
- **Before promotion**, fence the old writer and quiesce subscribers. Inventory expected permanent slots for each failover subscription and completed-copy sync slots on each subscribing database. Bind $1 to the verified subscription OIDs for this publisher:

```sql
SELECT subslotname::text FROM pg_subscription
WHERE oid = ANY ($1::oid[]) AND subfailover AND subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND subslotname IS NOT NULL
UNION
SELECT format('pg_%s_sync_%s_%s', r.srsubid, r.srrelid, ctl.system_identifier)
FROM pg_subscription_rel r JOIN pg_subscription s ON s.oid = r.srsubid
CROSS JOIN pg_control_system() ctl WHERE s.oid = ANY ($1::oid[]) AND s.subfailover AND r.srsubstate = 'f';
```

Add manually managed CDC slots. On the candidate, bind the collected names as a text array, verify the inventory is complete and require zero returned rows. A missing slot must fail readiness.

<!-- recipe: slot-readiness -->
```sql
SELECT e.name FROM unnest($1::text[]) AS e(name)
LEFT JOIN pg_replication_slots s ON s.slot_name = e.name
WHERE s.slot_name IS NULL OR s.slot_type <> 'logical' OR NOT s.synced
   OR s.temporary OR s.invalidation_reason IS NOT NULL;
```

Check replay against the fenced source barrier. After promotion repoint and resume subscribers, verify a new marker and reconcile consumers.

PG 19's `pg_sync_replication_slots()` waits for completion and reports failures. Logical-side details are in [replication-logical-cdc.md](replication-logical-cdc.md).

Reference: [High Availability and Replication](https://www.postgresql.org/docs/current/high-availability.html), [Replication GUCs](https://www.postgresql.org/docs/current/runtime-config-replication.html), [WAIT](https://www.postgresql.org/docs/current/sql-wait.html), [pg_rewind](https://www.postgresql.org/docs/current/app-pgrewind.html), [Logical Decoding Slot Sync](https://www.postgresql.org/docs/current/logicaldecoding-explanation.html), [Patroni](https://github.com/patroni/patroni)
