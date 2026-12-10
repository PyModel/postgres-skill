---
title: Major Version Upgrades and Collation Safety
impact: CRITICAL
impactDescription: Prevents failed or unrecoverable major upgrades, post-upgrade plan cliffs, and silent index corruption from OS collation changes
tags: pg_upgrade, major-upgrade, pg_dump, pg_restore, blue-green, collation, glibc, icu, builtin-provider, amcheck, reindex, checksums
---

## Major Version Upgrades and Collation Safety

A major upgrade changes the on-disk catalog format, so it is never a package bump. Pick the method by downtime budget and topology, rehearse it on a restored copy, and keep a fallback that does not depend on the old data directory surviving. The quietest way to corrupt a cluster is unrelated to Postgres: an **OS upgrade that changes glibc collation order** under existing text indexes.

### 1. Choose the Method

| Method | Downtime | Best for | Fallback |
|---|---|---|---|
| `pg_upgrade --link` / `--clone` / `--swap` | Minutes (catalog-sized) | Large clusters, same host and filesystem | Restore from backup (`--link` after start, `--swap` after transfer begins: old cluster unusable) |
| `pg_upgrade --copy` / `--copy-file-range` | Proportional to data size | Old cluster must stay startable | Restart the old cluster |
| Logical replication blue/green | Seconds of write freeze | Cross-host, cloud moves, near-zero downtime | Reverse replication to the old cluster ([replication-logical-cdc.md](replication-logical-cdc.md)) |
| `pg_dump` / `pg_restore` | Hours (data-sized) | Small DBs, cross-architecture, encoding/locale change | Old cluster untouched |

Pre-checks for every method: read release notes for **every** intermediate major version, take a verified backup ([ops-backup-pitr.md](ops-backup-pitr.md)), verify extension compatibility on the target binaries, check for deprecated auth/features, confirm disk headroom, and rehearse on a restored clone (`pg_basebackup -D /tmp/upgrade_test -Fp -Xs -P` → `initdb` target → `pg_upgrade --check`).

```sql
-- 1. Installed extensions (compare against pg_available_extensions on the new target cluster)
SELECT extname, extversion FROM pg_extension ORDER BY extname;

-- 2. Legacy MD5 passwords (deprecated in PG 18; warns on every login in PG 19)
SELECT rolname FROM pg_authid WHERE rolcanlogin AND rolpassword LIKE 'md5%';
```

### 2. `pg_upgrade` Runbook

**Incorrect (no check, no backup, irreversible mode first):**

```bash
pg_upgrade -b /usr/lib/postgresql/18/bin -B /usr/lib/postgresql/19/bin \
  -d /data/18 -D /data/19 --link     # first try, on production, no --check
```

**Correct:**

```bash
# 1. New cluster: same encoding, locale and provider as the old one. Checksums must MATCH:
#    initdb enables data checksums by default from PG 18; for a non-checksum old cluster:
/usr/lib/postgresql/19/bin/initdb -D /data/19 --encoding=UTF8 --locale=en_US.UTF-8 --no-data-checksums

# 2. Checks only; safe while the old server is still running
pg_upgrade -b /usr/lib/postgresql/18/bin -B /usr/lib/postgresql/19/bin \
  -d /data/18 -D /data/19 --check

# 3. Stop old server, take/verify the backup, then the real run
pg_upgrade -b ... -B ... -d /data/18 -D /data/19 --link --jobs=8

# 4. Start new server, then rebuild stats (PG 18+ target keeps most planner stats)
vacuumdb --all --analyze-in-stages --missing-stats-only --jobs=8
vacuumdb --all --analyze-only --jobs=8      # refreshes cumulative stats that drive autovacuum
```

Transfer modes:

| Option | Since | Behavior |
|---|---|---|
| `--copy` | default (explicit PG 16) | Copies files; old cluster stays startable |
| `--clone` | PG 12 | Reflink copy (XFS, Btrfs, APFS); fast and old cluster stays safe |
| `--copy-file-range` | PG 17 | Kernel `copy_file_range`; may reflink on supporting filesystems |
| `--link` | old | Hard links; both dirs on one filesystem; **old cluster unusable once the new one starts** |
| `--swap` | PG 18 | Moves old data directories into the new cluster; can beat `--link` with many relations. **Old cluster destructively modified as soon as transfer starts.** Leaves many garbage files: pair with `--sync-method=fsync`, not `syncfs` |

Other rules:

- `--jobs=N` parallelizes copy/link per database and tablespace.
- `--sync-method` (PG 17) picks how the new cluster is flushed.
- After start, run the generated `update_extensions.sql` (or `ALTER EXTENSION ... UPDATE`). Extension shared libraries must be installed for the **new** version before `--check`.
- PG 17+ old clusters: valid logical slots and subscription state are migrated, so logical replication continues without a re-copy.
- **Standbys:** after `--link`, upgrade them with the documented `rsync` procedure from the primary; otherwise rebuild them with `pg_basebackup` once the new primary runs ([replication-physical-ha.md](replication-physical-ha.md)).

**Statistics:** a PG 18+ target keeps most optimizer statistics by default (opt out with `--no-statistics`), but not extended statistics (`CREATE STATISTICS`), extension-defined stats or cumulative stats. `--missing-stats-only` (PG 18, superuser, used with `--analyze-only`/`--analyze-in-stages`) fills only the gaps. For a pre-18 target, run the full `vacuumdb --all --analyze-in-stages`. PG 19 adds `pg_restore_extended_stats()` and lets `pg_dump` include restorable extended statistics.

### 2b. Post-Upgrade Verification & Regression Testing

Before deleting the old cluster (`./delete_old_cluster.sh` — only after production is confirmed stable):

1. **Invalid indexes:** `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`
2. **Audit non-default GUCs against the new release's defaults:**
   ```sql
   SELECT name, setting, boot_val, source
   FROM pg_settings
   WHERE setting != boot_val AND source != 'default'
   ORDER BY name;
   ```
3. **Plan regression check:** capture the top-20 `pg_stat_statements` queries before upgrading, compare their `EXPLAIN (ANALYZE, BUFFERS)` plans on the upgraded test clone, run the app test suite, and load-test at production-like concurrency.

### 3. PG 19 Upgrade Blockers and Behavior Changes

`pg_upgrade` to 19 refuses clusters with **btree_gist `inet`/`cidr` indexes** (those opclasses can drop rows that should match) and with database, role or tablespace names containing CR or LF. Find and fix them on the old cluster first:

```sql
-- btree_gist inet/cidr indexes: rebuild with core GiST inet_ops (the PG 19 default)
SELECT i.indexrelid::regclass AS index_name, opc.opcname
FROM pg_index i
JOIN pg_opclass opc ON opc.oid = ANY (i.indclass::oid[])
WHERE opc.opcname IN ('gist_inet_ops', 'gist_cidr_ops');

CREATE INDEX CONCURRENTLY hosts_addr_gist_v2 ON hosts USING gist (addr inet_ops);
DROP INDEX CONCURRENTLY hosts_addr_gist;     -- exclusion constraints need a rebuild plan instead

-- Names with CR/LF
SELECT datname FROM pg_database WHERE datname ~ '[\r\n]';
SELECT rolname FROM pg_roles WHERE rolname ~ '[\r\n]';
SELECT spcname FROM pg_tablespace WHERE spcname ~ '[\r\n]';
```

Also in PG 19: `max_locks_per_transaction` default 128 with doubled allocation semantics (double custom values), `jit` defaults off, and full-text search and `pg_trgm` classify characters with the database's locale provider. On ICU/builtin databases, reindex FTS and trigram indexes and recompute stored `tsvector` values after `pg_upgrade` (PG 18 release notes give the same advice for non-libc providers).

### 4. Dump and Restore Done Right

Use the **target** version's `pg_dump`/`pg_restore`, connecting to the old server. PG 19 forces `standard_conforming_strings = on`: dumps made by pre-19 `pg_dump` with it `off` won't load correctly into 19.

```bash
PG19=/usr/lib/postgresql/19/bin
$PG19/pg_dumpall -h old-db --globals-only > globals.sql      # roles, tablespaces (not in pg_dump)
$PG19/pg_dump -h old-db -d app -Fd -j 8 -f /backup/app.dir   # directory format: parallel dump
psql -h new-db -d postgres -v ON_ERROR_STOP=1 -f globals.sql
createdb -h new-db -T template0 app
$PG19/pg_restore -h new-db -d app -j 8 --section=pre-data  /backup/app.dir
$PG19/pg_restore -h new-db -d app -j 8 --section=data      /backup/app.dir
$PG19/pg_restore -h new-db -d app -j 8 --section=post-data /backup/app.dir   # indexes, FKs
vacuumdb -h new-db -d app --analyze-in-stages --jobs=8
```

Only `-Fd` dumps parallelize (`-j`). `--section` lets you load data before indexes and constraints, or inspect and adjust each phase. On PG 18+, pass `--statistics` (or `--no-statistics`) to control whether planner statistics are exported (`ops-backup-pitr.md`).

### 5. Collation Drift: The OS Upgrade That Corrupts Indexes

With the `libc` provider, text sort order comes from the OS C library. glibc 2.28 changed the order for most locales, so moving a data directory or replica to a newer OS image (for example RHEL 7 → 8, Debian 9 → 10, Ubuntu 18.04 → 20.04) leaves B-tree indexes sorted by the old rules. Symptoms: index scans miss existing rows, "unique" indexes admit duplicates, FK and `ON CONFLICT` checks misbehave, and a standby on a different OS returns different results from the primary. ICU major-version changes can do the same.

**Incorrect:** upgrading the OS under a running cluster, or mixing OS images between primary and replicas, with no check.

**Correct: detect, verify, repair, record.**

```sql
-- 1. Version mismatch (libc versions recorded on glibc, FreeBSD, Windows; ICU everywhere)
SELECT datname, datcollversion, pg_database_collation_actual_version(oid) AS actual
FROM pg_database
WHERE datcollversion IS DISTINCT FROM pg_database_collation_actual_version(oid);

SELECT collname, collversion, pg_collation_actual_version(oid) AS actual
FROM pg_collation
WHERE collversion IS DISTINCT FROM pg_collation_actual_version(oid);

-- 2. Verify structure: AccessShareLock only, safe on primary and hot standbys
CREATE EXTENSION IF NOT EXISTS amcheck;
SELECT bt_index_check(index => 'users_email_uidx'::regclass, heapallindexed => true);
```

```bash
# Whole cluster, in parallel (B-tree + heap checks)
pg_amcheck --all --jobs=8 --heapallindexed --install-missing
```

| Check | Lock | Where | Finds |
|---|---|---|---|
| `bt_index_check(idx, heapallindexed, checkunique)` | `AccessShareLock` | Primary or hot standby | Mis-ordered keys, missing heap entries (`heapallindexed`, several times slower), duplicate unique keys (`checkunique`, PG 17) |
| `bt_index_parent_check(idx, heapallindexed, rootdescend, checkunique)` | `ShareLock` (blocks writes and VACUUM) | Primary only, quiet window | Adds parent/child invariants |
| `gin_index_check(idx)` (PG 18) | read-only | Primary or standby | GIN tree structure |
| `verify_heapam(rel)` | read-only | Primary or standby | Heap/TOAST corruption, one row per problem |

```sql
-- 3. Repair: rebuild collation-dependent indexes (text/varchar/citext keys, expression indexes),
--    dedupe first if a unique REINDEX fails
REINDEX INDEX CONCURRENTLY users_email_uidx;

-- 4. Only after reindexing: record the new version (silences the warning; fixes nothing itself)
ALTER DATABASE app REFRESH COLLATION VERSION;
ALTER COLLATION "en-US-x-icu" REFRESH VERSION;
```

**Prevention:**

- Run identical libc/ICU versions on the primary and every physical replica. Treat the OS image as part of the database version.
- For new databases, prefer the **builtin** provider: PG 17 adds `C` and `C.UTF-8`, PG 18 adds `PG_UNICODE_FAST`. It sorts by code point, doesn't depend on the OS, and can't drift. Use ICU or `COLLATE` per column only where linguistic order matters.

```sql
CREATE DATABASE app TEMPLATE template0 ENCODING 'UTF8'
  LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8';
```

- Logical replication or dump/restore onto a new OS sidesteps drift because indexes are rebuilt on the target.

Reference: [pg_upgrade](https://www.postgresql.org/docs/current/pgupgrade.html), [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html), [amcheck](https://www.postgresql.org/docs/current/amcheck.html), [Collation Support](https://www.postgresql.org/docs/current/collation.html), [ALTER DATABASE](https://www.postgresql.org/docs/current/sql-alterdatabase.html), [PostgreSQL 19 Release Notes](https://www.postgresql.org/docs/current/release-19.html)
