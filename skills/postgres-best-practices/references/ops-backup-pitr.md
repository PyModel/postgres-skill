---
title: Backups, WAL Archiving and Point-in-Time Recovery
impact: CRITICAL
impactDescription: Prevents unrecoverable data loss, backups that fail at restore time, and recovery times far beyond the business RTO
tags: backup, pitr, pg_basebackup, incremental-backup, pg_combinebackup, wal-archiving, pgbackrest, wal-g, barman, recovery, timelines, restore-drill
---

## Backups, WAL Archiving and Point-in-Time Recovery

A backup strategy is a **restore** strategy: a base backup plus a continuous WAL archive, restored and verified on a schedule. Replicas are not backups (they replicate `DROP TABLE` within milliseconds), and `pg_dump` alone can't recover to a point in time. Set RPO (data you may lose) and RTO (time to restore) first, then pick the tooling that meets them.

### 1. `pg_dump` Is Not a Backup Strategy

**Incorrect:** a nightly `pg_dump` as the only protection. It loses up to 24 h of data, has no point-in-time recovery, restores multi-TB databases in many hours (indexes rebuild from scratch), and omits roles and tablespaces.

**Correct:** physical base backups + WAL archive for PITR. Keep `pg_dump` as a secondary tool for single-table restores, portability, and upgrades ([ops-major-upgrades-collation.md](ops-major-upgrades-collation.md)).

| Format | Flag | Parallel dump/restore? | Selective restore? | Notes |
|---|---|---|---|---|
| Custom | `-Fc` | Restore only (`-j`) | Yes | **Recommended single-file default** — compressed, flexible |
| Directory | `-Fd` | Both (`-j N`) | Yes | One file per table; best for large DBs |
| Plain SQL | `-Fp` | No | No (manual) | Restore with `psql -v ON_ERROR_STOP=1 -f` |
| Tar | `-Ft` | No | Yes | Uncompressed archive; compatibility only |

- **Globals + per-DB pattern:** `pg_dumpall --globals-only > globals.sql` (roles, tablespaces) paired with `pg_dump -Fc` or `-Fd -j N` per database.
- **Inspect and restore safely:** `pg_restore --list backup.dump` inspects contents; `--clean --if-exists` drops objects before recreating; `--single-transaction -j 1` restores atomically (incompatible with `-j > 1`). Keep foreign-key triggers enabled for data-only restores and load referenced rows first.
- **Selective restore (`-t`) caveat:** `pg_restore -t` does **not** automatically pull dependent types, sequences, constraints, or referenced tables. Use separate literal schema and table selectors. Precreate the schema and dependencies or select their entries from a reviewed TOC with `-L`. The table selector takes neither a qualified name nor pg_dump wildcard patterns.
- **Optimizer statistics in dumps (PG 18+):** `pg_dump --statistics` preserves planner statistics to avoid a post-restore performance dip (`--statistics-only` / `--no-statistics` also available; PG 19 adds restorable extended stats).

**If FK enforcement was bypassed during a restore**, keep writers fenced, confirm enforcement is active for future writes, and reconcile every affected FK against the restored rows before reopening. An already-validated FK keeps its catalog flag during trigger bypass. Repeating `VALIDATE CONSTRAINT` can succeed with orphans still present.

For a nullable, single-column FK from `billing.invoices.customer_id` to `billing.customers.id`, the following gate fails on the first orphan. Run as a recovery role with complete visibility of both tables. For other FKs, use the actual columns, equality operators and NULL matching rules from their definitions, including composite keys and MATCH FULL. Keep the fence until every check passes and violations are reconciled.

<!-- recipe: restore-fk-integrity -->
```sql
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM billing.invoices i
    WHERE i.customer_id IS NOT NULL
      AND NOT EXISTS (SELECT FROM billing.customers c WHERE c.id = i.customer_id)
  ) THEN
    RAISE EXCEPTION 'restore has invoices with missing customers' USING ERRCODE = '23503';
  END IF;
END
$$;
```

<!-- recipe: selective-restore -->
```bash
pg_restore --strict-names -n billing -t invoices -d rehearsal backup.dump
```

| Strategy | RPO | RTO (1 TB, typical) | Notes |
|---|---|---|---|
| Nightly `pg_dump` | ≤24 h | Hours (restore + index build) | Logical only; no PITR |
| Base backup + WAL archive | ~`archive_timeout` (seconds to a minute) | Restore + WAL replay | PITR to any moment |
| + incremental/differential backups | Same | Less replay | PG 17 core or pgBackRest |
| + sync standby + HA manager | ~0 for failover | Seconds to minutes | Covers node loss, **not** bad writes, so still needs PITR ([replication-physical-ha.md](replication-physical-ha.md)) |
| + delayed standby (`recovery_min_apply_delay`) | Replay delay | Minutes | Fast undo window for operator errors |

### 2. Continuous WAL Archiving

```ini
archive_mode = on                  # restart required
archive_command = 'pgbackrest --stanza=main archive-push %p'
# PG 15+ alternative: archive_library = 'basic_archive' (or a tool's module); never set both
archive_timeout = 60s              # force a segment switch: bounds RPO on quiet systems
```

`archive_command` must return 0 **only after the file is durable**, and must never overwrite an existing different file. Hand-rolled `cp` commands usually break both rules, so use a tool's archive command or module. A failing archive makes `pg_wal` grow until the disk fills:

```sql
SELECT archived_count, failed_count, last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time,
       now() - last_archived_time AS since_last_archive
FROM pg_stat_archiver;    -- alert if failed_count rises or since_last_archive > 2 x archive_timeout
```

### 3. Physical Base Backups

Prerequisites: a dedicated role with `REPLICATION` privilege (`CREATE ROLE backup_user WITH REPLICATION LOGIN ...`), sufficient `max_wal_senders`, and a `hostssl replication backup_user <cidr> scram-sha-256` rule in `pg_hba.conf`.

```bash
# -Xs streams the WAL needed for consistency; -c fast forces an immediate checkpoint
pg_basebackup -h primary -U backup_user -D /backups/base_2026_12_08 -Xs -c fast -P
pg_verifybackup /backups/base_2026_12_08        # checks files against backup_manifest
```

- **Server-side target (PG 15+):** `--target=server:/path` writes the backup on the database server. A non-superuser needs both `REPLICATION` and `pg_write_server_files` membership; `--target` cannot be combined with `-Xstream` (use `-Xfetch` or `-Xnone`).
- `pg_verifybackup` checks tar-format backups since PG 18 (`--no-parse-wal` when WAL isn't parsed) and reads WAL inside tar archives since PG 19. A verified manifest proves the copy is intact, not that the data is uncorrupted; restore drills (section 7) cover that.
- With data checksums (default from PG 18 `initdb`), corrupt pages are caught at read and backup time.

### 4. Block-Level Incremental Backups (PG 17+)

```sql
ALTER SYSTEM SET summarize_wal = on;                -- off by default; not allowed with wal_level = minimal
ALTER SYSTEM SET wal_summary_keep_time = '14d';     -- longer than the full-backup interval
SELECT pg_reload_conf();
SELECT * FROM pg_get_wal_summarizer_state();        -- summarizer progress
```

```bash
pg_basebackup -D /backups/full_sun -c fast                                       # full
pg_basebackup -D /backups/incr_mon -c fast --incremental=/backups/full_sun/backup_manifest
pg_basebackup -D /backups/incr_tue -c fast --incremental=/backups/incr_mon/backup_manifest

# Restore: rebuild a synthetic full backup from the WHOLE chain, in order
pg_combinebackup /backups/full_sun /backups/incr_mon /backups/incr_tue -o /restore/pgdata
```

Caveats:

- WAL summaries must cover the previous backup's start LSN through the new one, or the incremental fails.
- **Every** earlier backup in the chain is required, and Postgres does not track the chain. Keep chains short (weekly full) and manage retention with a tool or script.
- On a standby, an incremental can fail if no new restartpoint happened since the previous backup (low activity).
- `pg_combinebackup` does **not** recompute page checksums. After any `pg_checksums` enable/disable, take a new **full** backup.
- Copy modes: `--copy` (default), `--clone`, `--copy-file-range`, `-k/--link` (PG 18+). PG 19 reports `backup_type` in `pg_stat_progress_basebackup`.

### 5. Tooling

| Tool | Role | Strengths |
|---|---|---|
| pgBackRest | Full backup and archive manager | Parallel backup/restore; full, differential, incremental at file or block level; multiple repos (local + object storage); retention policies; checksum validation; encryption |
| WAL-G | Archive and backup to object storage | Lightweight, cloud-native, delta backups |
| Barman | Backup server for fleets | Central catalog, streaming archive, retention |
| pg_probackup | Page-level incremental backup manager | Page-level delta tracking, merge, catalog validation |
| Core (`pg_basebackup` + `pg_combinebackup`) | Building blocks | No extra software, but you build retention, verification and monitoring yourself |

Use one tool consistently; never mix two archivers writing to one repository.

### 6. Point-in-Time Recovery

Before risky migrations, mark a named target:

```sql
SELECT pg_create_restore_point('before_migration_0042');   -- returns an LSN
```

Restore to just before a bad `DELETE` at 14:03:

```bash
# 1. Restore the base backup (or pg_combinebackup output) into an EMPTY data dir on a new host
pgbackrest --stanza=main --type=time --target='2026-12-08 14:02:59+00' restore   # tool way, or manually:
```

```ini
# 2. Manual: postgresql.conf of the restored cluster
restore_command = 'pgbackrest --stanza=main archive-get %f "%p"'
recovery_target_time = '2026-12-08 14:02:59+00'   # exactly ONE of: _time, _lsn, _xid, _name, recovery_target = 'immediate'
recovery_target_inclusive = off                    # stop just BEFORE the target
recovery_target_action = 'pause'                   # default; or 'promote' / 'shutdown'
```

```bash
# 3. Start in targeted recovery
touch /restore/pgdata/recovery.signal      # standby.signal = keep following as a standby instead
pg_ctl -D /restore/pgdata start
```

```sql
-- 4. While paused: verify the data is right, then open read-write
SELECT count(*) FROM orders WHERE created_at > '2026-12-08 13:00+00';
SELECT pg_wal_replay_resume();   -- with action 'pause', this ends recovery and promotes
```

Restore into a **separate** instance and copy back only the lost rows (`COPY` / `pg_dump -t`) when the rest of production should keep its post-incident writes.

**Recovery target semantics:** to replay through the end of all available WAL, omit every `recovery_target*` setting. `recovery_target = 'immediate'` is an explicit early stop as soon as the backup reaches consistency (leaving later archived WAL unapplied).

**Timelines:** each promotion after recovery starts a new timeline (TLI) and writes a `0000000N.history` file to the archive, so WAL from the abandoned "future" never mixes with the new history. Keep `.history` files in the archive forever (they are tiny). `recovery_target_timeline = 'latest'` (default) follows the newest timeline. To recover along an older branch, name its TLI explicitly.

### 7. Post-Restore Checklist & Restore Drills (Untested Backups Don't Exist)

After any logical or physical restore, verify before opening application traffic:

1. **Refresh planner stats:** run `ANALYZE;` (or `vacuumdb --all --analyze-in-stages`) unless PG 18+ `--statistics` already populated them.
2. **Verify sequences** (essential after `--data-only` restores): `SELECT schemaname, sequencename, last_value FROM pg_sequences;` and `setval` any lagging sequences (`schema-primary-keys.md`).
3. **Check for invalid indexes:** `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` (concurrent builds in flight at backup time leave invalid indexes).
4. **Clean stale replication slots:** `SELECT slot_name, active FROM pg_replication_slots;` — drop leftover slots from the source so WAL doesn't accumulate.

Monthly, automated restore drill:

1. Restore the latest backup chain to a scratch host and replay to a random recent timestamp.
2. Measure wall-clock time against the RTO.
3. Run `pg_amcheck --all --jobs=8 --heapallindexed` and spot row counts/checksums against production.
4. Confirm `pg_stat_archiver` shows no gaps, and that the oldest backup still restores within retention.
5. Record the result. A failed drill is a production incident.

Reference: [Continuous Archiving and PITR](https://www.postgresql.org/docs/current/continuous-archiving.html), [pg_basebackup](https://www.postgresql.org/docs/current/app-pgbasebackup.html), [pg_combinebackup](https://www.postgresql.org/docs/current/app-pgcombinebackup.html), [Recovery Configuration](https://www.postgresql.org/docs/current/runtime-config-wal.html#RUNTIME-CONFIG-WAL-RECOVERY-TARGET), [pgBackRest](https://pgbackrest.org/)
