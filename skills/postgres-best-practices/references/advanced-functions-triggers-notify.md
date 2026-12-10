---
title: Functions, Procedures, Triggers, Event Triggers, and LISTEN/NOTIFY
impact: HIGH
impactDescription: Prevents mislabeled volatility, invisible per-row trigger cost, RLS index loss, and lost or serialized notifications
tags: functions, procedures, volatility, parallel-safe, leakproof, begin-atomic, security-definer, triggers, transition-tables, event-triggers, listen, notify, outbox
---

## Functions, Procedures, Triggers, Event Triggers, and LISTEN/NOTIFY

Server-side code runs inside every statement that touches it. A wrong volatility label corrupts indexes or disables them, a row trigger multiplies bulk-load cost, and NOTIFY can serialize every committing transaction. Label honestly, keep triggers narrow, and treat NOTIFY as a hint.

### 1. Functions vs Procedures

| | `FUNCTION` | `PROCEDURE` (PG 11+) |
|---|---|---|
| Invoked by | Any expression (`SELECT f()`) | `CALL p()` only |
| Returns | Value / set / table | Nothing (or `OUT`/`INOUT` params) |
| Transaction control | **Never** (`COMMIT` errors) | `COMMIT` / `ROLLBACK` [`AND CHAIN`] allowed |

Run from a direct autocommit session with DELETE and row-lock privileges on an ordinary or partitioned events table. Use READ COMMITTED, a fixed cutoff and a positive batch size. Each batch locks matching rows and identifies them within their physical leaf in the same statement. Keep concurrent DDL fenced. A writer can introduce a new expired row after the final scan, so schedule another sweep or fence writers for an exact completion boundary.

<!-- recipe: purge -->
```sql
-- Batch purge that commits per chunk (keeps locks and snapshots short)
CREATE OR REPLACE PROCEDURE purge_old_events(batch int DEFAULT 5000)
LANGUAGE plpgsql
AS $$
DECLARE
  n int;
  cutoff timestamptz := now() - interval '90 days';
BEGIN
  IF batch IS NULL OR batch <= 0 THEN RAISE EXCEPTION 'positive batch required'; END IF;
  LOOP
    WITH victims AS MATERIALIZED (
      SELECT tableoid, ctid FROM events
      WHERE created_at < cutoff
      ORDER BY tableoid, ctid LIMIT batch FOR UPDATE
    )
    DELETE FROM events e USING victims v
    WHERE e.tableoid = v.tableoid AND e.ctid = v.ctid AND e.created_at < cutoff;
    GET DIAGNOSTICS n = ROW_COUNT;
    EXIT WHEN n = 0;
    COMMIT;  -- legal only in CALL from top level (not inside BEGIN ... COMMIT, not under SELECT)
  END LOOP;
END $$;

CALL purge_old_events();
```

Transaction control is rejected when the `CALL` runs inside an explicit transaction block, inside a `SECURITY DEFINER` procedure, a procedure with a `SET` clause, or inside a PL/pgSQL block with an `EXCEPTION` clause. PL/pgSQL has no `SAVEPOINT`.

### 2. Volatility, Inlining, and Parallel Safety

| Label | Promise | Effects |
|-------|---------|---------|
| `IMMUTABLE` | Same args → same result forever, no table reads | Required for index expressions and generated columns; may be constant-folded at plan time |
| `STABLE` | Same result within one statement | Usable as an index-scan comparison value (`col > now() - interval '1 day'`) |
| `VOLATILE` (default) | Anything | Re-evaluated per row; can't drive index scans; blocks many optimizations |

**Incorrect (lying about volatility):**

```sql
-- Reads a table but claims IMMUTABLE: plans and indexes cache stale results
CREATE FUNCTION tax_rate(region text) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$ SELECT rate FROM tax_rates WHERE code = region $$;
```

**Correct:** label it `STABLE`. Mark `IMMUTABLE` only for pure functions; a mislabeled function inside an expression index silently produces wrong index contents when its inputs change.

- **Inlining:** a simple `LANGUAGE sql` function (single `SELECT`, not `SECURITY DEFINER`, no `SET` clause, volatility no stricter than its body) is inlined into the caller so the planner sees through it and can use indexes. PL/pgSQL functions are never inlined.
- **Parallel safety:** user functions default to `PARALLEL UNSAFE`, which forbids a parallel plan for the whole query. Mark `PARALLEL SAFE` when the function writes nothing and uses no session state; `PARALLEL RESTRICTED` runs only in the leader. See `query-plan-nodes-joins.md`.

### 3. `LEAKPROOF`, `SECURITY DEFINER`, and `BEGIN ATOMIC`

- **`LEAKPROOF`** promises the function reveals nothing about its arguments except through its return value (no errors that echo input). With RLS or `security_barrier` views, only leakproof functions/operators may be evaluated **before** the policy quals, so a non-leakproof predicate can't be pushed into an index scan. Only superusers can set it; check with `SELECT proname FROM pg_proc WHERE proleakproof;`. Never mark a function that can raise data-dependent errors (casts, division) as leakproof. See `security-rls-performance.md`.
- **`SECURITY DEFINER`** runs as the owner: always add `SET search_path = ''` (or `pg_catalog, pg_temp`) and schema-qualify every object, `REVOKE ALL ... FROM PUBLIC`, then grant `EXECUTE` narrowly (`security-privileges.md`).
- **`BEGIN ATOMIC` (PG 14+)** SQL-standard bodies are parsed at creation, record dependencies (dropping a referenced table is blocked), and resolve names at creation rather than at call time:

```sql
CREATE FUNCTION active_order_count(p_customer bigint) RETURNS bigint
LANGUAGE sql STABLE PARALLEL SAFE
BEGIN ATOMIC
  SELECT count(*) FROM public.orders WHERE customer_id = p_customer AND status = 'active';
END;
```

### 4. Triggers

| Kind | Fires | Use for |
|------|-------|---------|
| `BEFORE ... FOR EACH ROW` | Before each row write; can modify `NEW` or skip (`RETURN NULL`) | Normalization, `updated_at` |
| `AFTER ... FOR EACH ROW` | After each row; queued until statement end | Per-row side tables (audit) |
| `AFTER ... FOR EACH STATEMENT` + transition tables | Once per statement with all changed rows | Set-based audit / counters on bulk writes |
| `INSTEAD OF` | On views | Updatable complex views |

```sql
-- Skip the call entirely unless something changed (WHEN is evaluated before invoking the function)
CREATE TRIGGER orders_touch
  BEFORE UPDATE ON orders
  FOR EACH ROW
  WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION set_updated_at();

-- Set-based audit: one function call per statement, not per row (transition tables, PG 10+)
CREATE TRIGGER orders_audit
  AFTER UPDATE ON orders
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION audit_orders_stmt();
-- Inside: INSERT INTO orders_audit SELECT ... FROM new_rows n JOIN old_rows o USING (id);
```

- **Ordering:** triggers for the same event and timing fire in **alphabetical name order**; prefix names (`a10_`, `a20_`) when order matters.
- **Recursion guard:** a trigger that updates its own table re-fires; guard with `IF pg_trigger_depth() > 1 THEN RETURN NEW; END IF;` or, better, a `WHEN` clause.
- **Bulk-load cost:** a row trigger turns a `COPY` of 10M rows into 10M function calls, and `AFTER` row events queue in memory until statement end. For one-off backfills use `ALTER TABLE t DISABLE TRIGGER <name>` (takes `SHARE ROW EXCLUSIVE`, so run it in a `BEGIN; SET LOCAL lock_timeout = '2s'; ... COMMIT;`; it affects **all sessions** until re-enabled, so concurrent app writes skip it too). Never `DISABLE TRIGGER ALL` (also disables FK enforcement triggers). See `data-batch-inserts.md`.

### 5. Event Triggers (DDL Audit and Guardrails)

Events: `ddl_command_start`, `ddl_command_end`, `sql_drop`, `table_rewrite`, and `login` (**PG 17+**). PG 19 allows writing event triggers in PL/Python.

```sql
CREATE TABLE ddl_audit (at timestamptz DEFAULT now(), role name DEFAULT current_user,
                        tag text, object text);

CREATE OR REPLACE FUNCTION log_ddl() RETURNS event_trigger
LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
    INSERT INTO ddl_audit (tag, object) VALUES (r.command_tag, r.object_identity);
  END LOOP;
END $$;

CREATE EVENT TRIGGER ddl_audit_end ON ddl_command_end EXECUTE FUNCTION log_ddl();
```

A failing `login` trigger locks out every new connection; recover with `event_triggers = off` (PG 17+, superuser) and keep login triggers trivial. Event triggers can be created only by superusers.

### 6. `LISTEN` / `NOTIFY`

| Property | Behavior |
|----------|----------|
| Delivery | Only when the notifying transaction **commits** (rolled back = never sent), in commit order |
| Dedup | Identical channel + payload within one transaction are delivered once |
| Payload | Must be shorter than **8000 bytes**; send an ID, not the row |
| Queue | Default **8 GB**; a listener idling in an open transaction pins the queue tail; when full, `NOTIFY` fails at commit. Watch `pg_notification_queue_usage()` |
| Durability | **None.** A disconnected listener misses messages |
| Scale | Notifying transactions serialize on a global lock at commit; heavy NOTIFY throughput caps commit rate. PG 19 wakes only backends listening on the channel (fewer spurious wakeups) |
| Pooling | `LISTEN` is session state: use a direct connection or session-mode pool, never PgBouncer transaction mode (`conn-pooling.md`) |

```sql
-- Producer: hint inside the same transaction as the durable write (outbox pattern)
BEGIN;
INSERT INTO outbox (topic, payload) VALUES ('order_created', jsonb_build_object('id', $1));
SELECT pg_notify('outbox', 'order_created');   -- parameter-safe alternative to NOTIFY literal
COMMIT;

-- Consumer (dedicated connection): LISTEN outbox; on wake-up OR on a timer, drain the table:
-- SELECT ... FROM outbox ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 100;  (lock-skip-locked.md)
```

**Rule:** the outbox row is the source of truth; NOTIFY only shortens polling latency. Always poll on a timer as well, because notifications can be lost.

Reference: [CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html), [Function Volatility](https://www.postgresql.org/docs/current/xfunc-volatility.html), [Transaction Management in PL/pgSQL](https://www.postgresql.org/docs/current/plpgsql-transactions.html), [CREATE TRIGGER](https://www.postgresql.org/docs/current/sql-createtrigger.html), [Event Triggers](https://www.postgresql.org/docs/current/event-triggers.html), [NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html), [Parallel Safety](https://www.postgresql.org/docs/current/parallel-safety.html)
