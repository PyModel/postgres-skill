---
title: Storage Internals, Pages, MVCC Visibility, HOT, MultiXacts, and TOAST
impact: HIGH
impactDescription: Explains why bloat, wraparound, hint-bit writes, and non-HOT updates happen so fixes target the real mechanism
tags: internals, pgdata, catalog, relfilenode, search-path, unlogged, temp-tables, system-columns, page-layout, hint-bits, visibility-map, mvcc, multixact, hot, toast, pg16, pg19
---

## Storage Internals, Pages, MVCC Visibility, HOT, MultiXacts, and TOAST

Most "mystery" production problems (a `SELECT` that writes WAL, tables that never shrink, updates that bloat every index, wraparound warnings on a read-mostly table) come from how PostgreSQL lays out rows on 8 KB pages and versions them with MVCC. Knowing the mechanism tells you which knob actually matters.

### 1. PGDATA Map and Catalogs

| Path | Holds |
|------|-------|
| `base/<db_oid>/<relfilenode>[.N]` | Table/index data, 1 GB segments; forks `_fsm` (free space map), `_vm` (visibility map), `_init` (unlogged) |
| `global/` | Cluster-wide catalogs (`pg_database`, `pg_authid`, …) |
| `pg_wal/` | Write-ahead log segments (never delete by hand) |
| `pg_xact/` | Commit status of every XID (2 bits each) |
| `pg_multixact/` | `offsets/` + `members/` for shared row locks |
| `pg_tblspc/` | Symlinks to tablespace directories |

- **`pg_catalog` vs `information_schema`:** `information_schema` is SQL-standard and portable, but its views stack many joins and privilege checks. On large schemas they're much slower. For tooling and monitoring, query `pg_catalog` (`pg_class`, `pg_attribute`, `pg_index`) directly.
- **OID vs `relfilenode`:** `pg_class.oid` is a table's stable identity. `relfilenode` names the file on disk. `TRUNCATE`, `VACUUM FULL`, `CLUSTER`, `REPACK` (PG 19), `REINDEX` and rewriting `ALTER TABLE` assign a **new** relfilenode. Never hard-code file paths.

```sql
SELECT oid, relfilenode, pg_relation_filepath('orders') AS path
FROM pg_class WHERE oid = 'orders'::regclass;
```

- **`template1` vs `template0`:** `CREATE DATABASE` clones `template1`, along with anything installed in it. `template0` is pristine. It is the only template that lets you pick a different encoding or locale:

```sql
CREATE DATABASE app TEMPLATE template0 ENCODING 'UTF8'
  LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8';  -- PG 17+: OS-independent collation
```

### 2. Schemas, `search_path`, and the `pg_temp` Hijack

The default `search_path` is `"$user", public`. `pg_catalog` is searched implicitly first, and the session's `pg_temp` schema is searched **before** everything else for tables and views. An attacker who can create objects in an earlier schema can shadow your tables, and a temp table can shadow them too. This matters most inside `SECURITY DEFINER` functions.

**Incorrect:**

```sql
CREATE FUNCTION purge_user(p_id bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$ DELETE FROM users WHERE id = p_id $$;
```

**Correct (pin the path, put `pg_temp` last, schema-qualify):**

```sql
CREATE FUNCTION app.purge_user(p_id bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = app, pg_temp
AS $$ DELETE FROM app.users WHERE id = p_id $$;
```

PG 15+ no longer grants `CREATE` on `public` to `PUBLIC`. Keep it that way, and set the login’s trusted search path with `ALTER ROLE app_login IN DATABASE mydb SET search_path = pg_catalog, app, pg_temp` (`security-privileges.md`).

**Tablespaces:** on cloud block storage they rarely help, because every volume has the same performance. They also complicate backups, replicas, and restores. Use them only for genuinely different hardware tiers.

### 3. Persistence Choices: `UNLOGGED` and `TEMP`

| Kind | WAL | After crash | Replicated | Autovacuum | Use for |
|------|-----|-------------|------------|------------|---------|
| Regular | Yes | Kept | Yes | Yes | Business data |
| `UNLOGGED` | No | **Truncated** | No (unreadable on standbys) | Yes | Rebuildable staging and caches |
| `TEMP` | No | Gone (per session) | No | **No** | Per-session scratch |

- `ALTER TABLE … SET LOGGED` **rewrites and WAL-logs the whole table** under ACCESS EXCLUSIVE.
- Temp tables: autovacuum can't see them. Run `ANALYZE tmp_table;` after filling one or plans go blind. High churn of `CREATE TEMP TABLE … ON COMMIT DROP` bloats `pg_class` and `pg_attribute`. Under heavy load, prefer one reused temp table (`ON COMMIT DELETE ROWS`), a CTE, or an `UNLOGGED` staging table.

### 4. System Columns

| Column | Meaning |
|--------|---------|
| `ctid` | Physical `(block, offset)`; changes on every UPDATE and on rewrites (`data-ctid-batch-processing.md`) |
| `xmin` | XID that inserted this row version |
| `xmax` | XID (or MultiXact) that deleted or locked it; `0` = live and unlocked |
| `cmin` / `cmax` | Command IDs within the inserting/deleting transaction |
| `tableoid` | OID of the table the row came from (handy for partitioned and inherited scans) |

```sql
SELECT tableoid::regclass, ctid, xmin, xmax, * FROM orders WHERE id = 42;
```

### 5. The 8 KB Page and Tuple Layout

- **Page header (24 B):** `pd_lsn` (LSN of the last WAL record that touched the page; the buffer can't be flushed until WAL reaches it), `pd_checksum`, `pd_lower`/`pd_upper` (bounds of free space).
- **Line pointers (4 B each)** grow forward from the header. Tuples grow backward from the end. Indexes point at line pointers, which is how HOT can redirect without touching indexes.
- **Tuple header (23 B + null bitmap, padded to 8 B):** `t_xmin`, `t_xmax`, `t_cid`, `t_ctid`, infomask bits.
- **Alignment padding:** `bigint`/`timestamptz` align to 8, `int` to 4, `smallint` to 2. Ordering wide fixed-width columns first (`bigint`, `timestamptz`, `int`, `smallint`, `boolean`, then varlena) can save several bytes per row on narrow, hot tables.

**Hint bits:** the first reader after a commit sets `XMIN_COMMITTED`/`XMAX_COMMITTED` bits on each tuple so later readers skip the `pg_xact` lookup. That **dirties the page**. With data checksums (the PG 18+ `initdb` default) or `wal_log_hints`, the first such change after a checkpoint also writes a full-page image to WAL. That's why the first `SELECT` after a bulk load can be slow and write-heavy. Run `VACUUM (ANALYZE)` right after big loads, or use `COPY … FREEZE` into a table created or truncated in the same transaction.

**Visibility map (2 bits per heap page):** *all-visible* enables Index-Only Scans and lets VACUUM skip the page. *All-frozen* lets anti-wraparound VACUUM skip it. Only VACUUM and `COPY FREEZE` set these bits before PG 19. **PG 19** lets ordinary table scans mark pages all-visible too. **FSM:** tracks free space per page so inserts and non-HOT updates find room.

### 6. MVCC Visibility in One Paragraph

Each statement (READ COMMITTED) or transaction (REPEATABLE READ/SERIALIZABLE) takes a **snapshot**: `xmin` (oldest XID still running), `xmax` (first XID not yet assigned), and the list of in-progress XIDs (`SELECT pg_current_snapshot();`). A row version is visible when its `xmin` committed before the snapshot and its `xmax` is empty, aborted, or not yet visible to the snapshot. UPDATE = mark the old version's `xmax` + insert a new version. DELETE = set `xmax`. Dead versions linger until no snapshot can see them and VACUUM removes them, so one long transaction holding an old `backend_xmin` blocks cleanup everywhere (`monitor-vacuum-analyze.md`, `lock-isolation-and-mvcc.md`).

### 7. MultiXacts (Shared Row Locks)

When more than one transaction locks the same row (`FOR SHARE`, `FOR KEY SHARE` taken by **every FK check on the child side**, or a locker plus an updater), `xmax` stores a **MultiXact ID**. That ID points into `pg_multixact/members`. FK-heavy OLTP can burn MultiXacts fast.

- **PG 19 widened multixact *members* to 64-bit. MultiXact IDs are still 32-bit**, so `relminmxid` freezing and `autovacuum_multixact_freeze_max_age` (default 400M) still matter. Never write "multixact wraparound is gone".
- Aggressive vacuums also kick in once members exceed about 2B entries (about 10 GB in `pg_multixact/members`).
- MXID exhaustion blocks only writes that need a new MultiXact. XID exhaustion blocks all writes.
- PG 19 warns at 100M remaining (was 40M) for both XIDs and MXIDs.

```sql
SELECT datname, mxid_age(datminmxid) AS mxid_age FROM pg_database ORDER BY 2 DESC;
SELECT relname, mxid_age(relminmxid) FROM pg_class WHERE relkind IN ('r','m','t') ORDER BY 2 DESC LIMIT 10;
-- PG 19+: live usage (needs pg_read_all_stats, otherwise NULLs)
SELECT *, pg_size_pretty(members_size) FROM pg_get_multixact_stats();
```

### 8. HOT Chains and Page Pruning

When no indexed column changes **and** the new version fits on the same page, UPDATE writes a **heap-only tuple**: no new index entries. The old version's `t_ctid` chains to the new one, and the line pointer becomes a redirect once the old version is pruned. **Page pruning** runs opportunistically when a backend touches a nearly full page, reclaiming dead HOT versions without VACUUM (it can't free line pointers referenced by indexes; VACUUM does that).

- BRIN-only column changes stay HOT on **PG 16+** (summarizing-index exemption).
- `n_tup_newpage_upd` (**PG 16+**) counts updates that moved to a new page. Its share of `n_tup_upd` is your "page was full" signal. Lower `fillfactor` when it's high (`query-index-maintenance-hot.md`).

```sql
SELECT relname, n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd,
       round(100.0 * n_tup_newpage_upd / NULLIF(n_tup_upd, 0), 1) AS newpage_pct
FROM pg_stat_user_tables WHERE n_tup_upd > 10000 ORDER BY n_tup_upd DESC LIMIT 20;
```

### 9. TOAST Storage Strategies

TOAST runs when a row exceeds `TOAST_TUPLE_THRESHOLD` (normally about 2 kB). It compresses and/or moves values out-of-line until the row fits under `toast_tuple_target`. A value can be up to 1 GB.

| Strategy | Compress | Out-of-line | Use |
|----------|----------|-------------|-----|
| `PLAIN` | No | No | Fixed-width types (forced) |
| `MAIN` | Yes | Last resort | Keep compressible values inline |
| `EXTERNAL` | **No** | Yes | Large `text`/`bytea` read with `substring()`; fetches only the needed chunks |
| `EXTENDED` *(default)* | Yes | Yes | Most varlena columns |

```sql
-- Metadata-only (affects future writes) but takes ACCESS EXCLUSIVE briefly
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE documents ALTER COLUMN raw_body SET STORAGE EXTERNAL;
ALTER TABLE documents SET (toast_tuple_target = 4080);  -- SHARE UPDATE EXCLUSIVE; keep more inline
COMMIT;
-- Rollback: ALTER COLUMN raw_body SET STORAGE DEFAULT; ALTER TABLE documents RESET (toast_tuple_target);
```

- Existing values keep their old storage and compression method until the value itself is rewritten: an `UPDATE` that changes it, or dump/restore. `VACUUM FULL`, `REPACK`, and no-op updates copy compressed values as they are. PG 19 changed the `default_toast_compression` default to `lz4` when the build supports it (`schema-data-types.md`).
- `SELECT *` detoasts every wide column. Project only what you need, and measure the cost with `EXPLAIN (ANALYZE, SERIALIZE)` (PG 17+).

Reference: [Database File Layout](https://www.postgresql.org/docs/current/storage-file-layout.html), [Database Page Layout](https://www.postgresql.org/docs/current/storage-page-layout.html), [TOAST](https://www.postgresql.org/docs/current/storage-toast.html), [HOT](https://www.postgresql.org/docs/current/storage-hot.html), [System Columns](https://www.postgresql.org/docs/current/ddl-system-columns.html), [Schemas](https://www.postgresql.org/docs/current/ddl-schemas.html), [Multixacts and Wraparound](https://www.postgresql.org/docs/current/routine-vacuuming.html#VACUUM-FOR-MULTIXACT-WRAPAROUND), [Template Databases](https://www.postgresql.org/docs/current/manage-ag-templatedbs.html)
