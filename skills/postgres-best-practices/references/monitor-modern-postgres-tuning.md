---
title: Modern PostgreSQL Engine Tuning, WAL, and Durability (PG 17–19)
impact: MEDIUM-HIGH
impactDescription: Leverages Async I/O, right-sizes checkpoints and WAL, chooses durability levels deliberately, and avoids PG 19 upgrade traps
tags: aio, io-method, jit, wal, checkpoints, bgwriter, full-page-writes, wal-compression, synchronous-commit, commit-delay, ring-buffers, huge-pages, auto-explain, pg18, pg19
---

## Modern PostgreSQL Engine Tuning, WAL, and Durability (PG 17–19)

PostgreSQL 17, 18, and 19 brought foundational changes to storage I/O, JIT defaults, WAL compression, upgrades, and observability. Carrying old `postgresql.conf` assumptions across versions causes both missed performance and upgrade failures.

### 1. Asynchronous I/O (AIO): PG 18 and PG 19

PostgreSQL 18 replaced synchronous-only buffered reads with a native **Asynchronous I/O** subsystem. Measure read latency, throughput and I/O concurrency on your storage for sequential scans, bitmap heap scans, and `VACUUM`.

```sql
-- Inspect active AIO configuration
SHOW io_method;  -- 'worker' (default on PG 18+), 'io_uring' (Linux, --with-liburing), or 'sync'

-- PG 19+ auto-scaling I/O workers (replaces static PG 18 `io_workers`, which was REMOVED in PG 19!)
SHOW io_min_workers;   -- default 2
SHOW io_max_workers;   -- default 8
SHOW io_combine_limit; -- default 128kB
-- PG 18 also raised prefetch defaults: effective_io_concurrency 1 -> 16, maintenance_io_concurrency 10 -> 16
-- (on platforms lacking posix_fadvise support, effective_io_concurrency is capped at 0).
```

**Pitfalls:**
- **Upgrade hazard (PG 18 → 19):** `io_workers` was **removed** in PG 19 in favor of `io_min_workers`, `io_max_workers`, `io_worker_idle_timeout`, and `io_worker_launch_interval`. A PG 18 `postgresql.conf` copied verbatim with `io_workers` set fails startup on PG 19.
- AIO speeds up reads and `VACUUM`, not synchronous single-row OLTP write contention. Measure with `EXPLAIN (ANALYZE, BUFFERS, IO)` (PG 19+), `pg_stat_io` (PG 16+), and `pg_aios` (PG 18+, `monitor-connection-memory.md`) before tuning.

### 2. JIT Compilation Default Flipped in PG 19

- **PG 15–18:** `jit = on` by default. Cost-based triggers often fire on medium OLTP or partitioned queries, adding 50–300 ms of LLVM compile overhead for zero gain. Set `jit = off` for OLTP workloads unless benchmarked.
- **PG 19+:** **`jit = off` by default**. Heavy analytical/OLAP aggregations that used to benefit from JIT must now opt in (`ALTER ROLE analytics_login IN DATABASE mydb SET jit = on;`).

### 3. WAL and Durability

Every change is written to WAL first and flushed at commit. Data pages are written later by the **checkpointer** and **background writer** (or by backends themselves when the other two fall behind).

**Checkpoints.** A checkpoint flushes all dirty buffers so recovery can start from it. It triggers on `checkpoint_timeout` (default 5min) or when WAL reaches `max_wal_size` (default 1GB, a soft limit). Requested (size-triggered) checkpoints mean `max_wal_size` is too small. The first change to each page after a checkpoint writes a **full-page image** (FPI), so frequent checkpoints inflate WAL.

```sql
-- PG 17+: checkpoint stats moved out of pg_stat_bgwriter
-- Target >90% timed checkpoints: num_timed / (num_timed + num_requested) > 0.90
SELECT num_timed, num_requested,
       round(100.0 * num_timed / NULLIF(num_timed + num_requested, 0), 1) AS timed_pct,
       write_time, sync_time, buffers_written
FROM pg_stat_checkpointer;
-- timed_pct < 90% (requested checkpoints frequent) => raise max_wal_size (e.g. 4GB-32GB, bounded by crash-recovery RTO)

SELECT buffers_clean, maxwritten_clean, buffers_alloc FROM pg_stat_bgwriter;
-- maxwritten_clean climbing => bgwriter hits bgwriter_lru_maxpages; backends then evict dirty pages themselves
-- (check pg_stat_io rows with backend_type = 'client backend' and high writes)
```

- Keep `checkpoint_completion_target = 0.9` (the default) to spread checkpoint I/O. `log_checkpoints` is on by default (PG 15+). Read it for the write/sync times.
- **`full_page_writes = on`** (default). It protects against torn pages after an OS crash. Turning it off risks silent corruption unless the storage guarantees atomic 8 KB writes. Don't, except on proven filesystems such as ZFS with `recordsize=8k`, and only with a tested restore plan.

**WAL compression.** `wal_compression` compresses **full-page images only**: `off` (default), `pglz`, `lz4` (`--with-lz4`), `zstd` (`--with-zstd`), or `on`. **PG 19 changed `on`** to pick the first available of zstd, lz4, pglz. Earlier versions always used pglz. Prefer `lz4` (cheap CPU) or `zstd` (best ratio) on write-heavy systems where FPIs dominate (`pg_stat_wal.wal_fpi`, PG 19 `wal_fpi_bytes`).

**`wal_buffers`.** Default `-1` auto-sizes to 1/32 of `shared_buffers`, capped at one WAL segment (16MB). Raise it manually only if `pg_stat_wal.wal_buffers_full` climbs under many concurrent committers.

**`synchronous_commit`: choose the data-loss window per transaction.**

| Level | Commit returns after | On crash you can lose |
|-------|----------------------|------------------------|
| `off` | WAL written to OS buffers later by the WAL writer (up to about 3 × `wal_writer_delay`) | Last ~600 ms of **acknowledged** commits; never corruption |
| `local` | Local WAL flush only, ignores sync standbys | Nothing locally; standby may lag |
| `remote_write` | Local flush + sync standby received and wrote to its OS | Data if the standby's OS crashes too |
| `on` *(default)* | Local flush + sync standby flushed (if `synchronous_standby_names` set) | Nothing on single-node failure |
| `remote_apply` | + standby **replayed** it (visible to standby reads) | Nothing; highest latency |

```sql
-- Bulk, re-creatable writes (telemetry, cache fills): relax durability just for that transaction
BEGIN;
SET LOCAL synchronous_commit = off;
INSERT INTO page_view_events (user_id, path, viewed_at) VALUES ($1, $2, now());
COMMIT;
```

Never relax it for money, orders, or anything the client was told succeeded. Standby quorum and lag are covered in `replication-physical-ha.md`.

**`commit_delay`** (µs, default 0) waits before a WAL flush so concurrent commits share one fsync. It only applies when at least `commit_siblings` (5) other transactions are active. It helps only on high-concurrency, fsync-bound systems. Benchmark with `pg_test_fsync` and pgbench before enabling (try ~1000).

**Ring buffers.** Large sequential scans (`BULKREAD`), `VACUUM`, and bulk writes such as `COPY` and `CREATE TABLE AS` (`BULKWRITE`) cycle through a small private ring instead of flushing `shared_buffers`. That is why one big report doesn't evict your hot OLTP pages. It also explains why a cold big table isn't "cached" after one scan. Watch the `context` column (`bulkread`, `bulkwrite`, `vacuum`) in `pg_stat_io`. `VACUUM (BUFFER_USAGE_LIMIT '256MB')` and `vacuum_buffer_usage_limit` (PG 16+) size the vacuum ring.

**Huge pages.** For `shared_buffers` ≥ 8 GB on Linux, reserve huge pages and set `huge_pages = on` so startup fails loudly instead of silently falling back (`monitor-connection-memory.md`).

### 4. Replication Slots and Standby Read-Your-Writes (moved)

Slot WAL retention (`max_slot_wal_keep_size`, inactive-slot monitoring) and PG 19 `WAIT FOR LSN` for standby read-your-writes now live in `replication-physical-ha.md`. Logical replication without restart (PG 19 `effective_wal_level`) and sequence sync live in `replication-logical-cdc.md`.

### 5. Data Checksums, Upgrades, and `auto_explain`

- **Data checksums (PG 18+):** `initdb` enables page checksums by default on PG 18+. Checksums make hint-bit updates WAL-logged (`internals-storage-mvcc.md`). When running `pg_upgrade` from an older cluster without checksums, either enable checksums first (`pg_checksums --enable`, offline) or pass `--no-data-checksums` to `initdb` on the new cluster (`ops-major-upgrades-collation.md`).
- **Statistics across `pg_upgrade` (PG 18+):** ordinary optimizer statistics are preserved, but **extended statistics are not**. Afterwards run `vacuumdb --all --analyze-in-stages --missing-stats-only`, then `vacuumdb --all --analyze-only`. On PG 15–17 upgrades, run a full `ANALYZE`. On PG 19, compare critical plans (optionally with `pg_plan_advice`, which must be loaded first).
- **`auto_explain`:** enable it in staging and production with `auto_explain.log_min_duration = '500ms'`, `auto_explain.log_analyze = on`, `auto_explain.log_buffers = on`, plus `auto_explain.log_io = on` on PG 19+. Keep `auto_explain.log_timing = off` if high-QPS clock overhead shows up. PG 19 `timing_clock_source` (`auto` default) lowers that overhead.

Reference: [WAL Configuration](https://www.postgresql.org/docs/current/wal-configuration.html), [WAL Settings](https://www.postgresql.org/docs/current/runtime-config-wal.html), [Asynchronous Commit](https://www.postgresql.org/docs/current/wal-async-commit.html), [PostgreSQL 19 Release Notes](https://www.postgresql.org/docs/current/release-19.html), [auto_explain](https://www.postgresql.org/docs/current/auto-explain.html)
