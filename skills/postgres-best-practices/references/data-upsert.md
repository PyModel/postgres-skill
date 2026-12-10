---
title: Use Atomic Upsert, MERGE, and PG 19 ON CONFLICT DO SELECT
impact: MEDIUM-HIGH
impactDescription: Eliminates check-then-insert races, no-op dead-tuple bloat, and unnecessary update locks
tags: upsert, on-conflict, do-select, merge, returning, race-condition, pg17, pg18, pg19
---

## Use Atomic Upsert, `MERGE`, and PG 19 `ON CONFLICT DO SELECT`

Checking whether a row exists before inserting/updating creates a classic race condition: two concurrent sessions both see "missing", both attempt `INSERT`, and one crashes with a unique constraint violation.

**Incorrect (check-then-insert race, or blind `DO UPDATE` causing write amplification):**

<!-- recipe: check-then-insert -->
```sql
-- Race condition:
SELECT * FROM settings WHERE user_id = $1 AND key = $2;
INSERT INTO settings (user_id, key, value) VALUES ($1, $2, $3);
```

### 1. Atomic Insert-or-Update (With `IS DISTINCT FROM` Bloat Guard!)

A plain `ON CONFLICT DO UPDATE` writes a new tuple version, updates indexes, generates WAL, and fires `UPDATE` triggers **even when the incoming value equals the existing value**. Always guard with `IS DISTINCT FROM`:

```sql
INSERT INTO settings (user_id, key, value)
VALUES ($1, $2, $3)
ON CONFLICT (user_id, key)
DO UPDATE SET
  value = EXCLUDED.value,
  updated_at = now()
WHERE settings.value IS DISTINCT FROM EXCLUDED.value
RETURNING *;
```

*(Note: `RETURNING` omits unchanged rows when the `WHERE` skips the update. **Do NOT use `(xmax = 0)`** to distinguish inserted vs updated rows — it relies on MVCC implementation details and breaks under row locks/subtransactions. On **PG 18+**, use `OLD`/`NEW` in `RETURNING` across `INSERT`/`UPDATE`/`DELETE`/`MERGE` to inspect before/after values cleanly: `RETURNING WITH (OLD AS o, NEW AS n) o.value AS prev_value, n.value AS new_value` — or `UPDATE products SET price = price * 1.10 RETURNING id, old.price, new.price;`! On PG 15–17, use `MERGE ... RETURNING merge_action()` on PG 17+ or separate statements when the distinction matters.)*

### 2. Atomic Get-or-Create Without Dummy Updates (**PG 19+ `DO SELECT`**)

Before PG 19, returning the existing row on conflict forced a wasteful no-op `DO UPDATE SET key = EXCLUDED.key` (creating dead tuples and WAL!) or a second `SELECT` query. **PostgreSQL 19** adds native `ON CONFLICT DO SELECT`:

```sql
-- PostgreSQL 19+: returns either the newly inserted row OR the existing row with ZERO dead tuples!
INSERT INTO tags (slug, label)
VALUES ($1, $2)
ON CONFLICT (slug)
DO SELECT FOR KEY SHARE
RETURNING id, slug, label;
-- Optional locking: FOR UPDATE | FOR NO KEY UPDATE | FOR SHARE | FOR KEY SHARE
-- Note: requires SELECT privilege on the table (and UPDATE privilege if using FOR UPDATE/SHARE).
```

On **PG 15–18**, this statement can return zero rows:

<!-- recipe: lookup-race -->
```sql
WITH inserted AS (
  INSERT INTO tags(slug, label) VALUES ('postgres', 'Postgres')
  ON CONFLICT (slug) DO NOTHING RETURNING id
)
SELECT id FROM inserted UNION ALL SELECT id FROM tags WHERE slug = 'postgres' LIMIT 1;
```

A concurrent insert can commit after the statement snapshot: the unique check sees it while the SELECT cannot. At READ COMMITTED retry the lookup in a new statement with a fresh snapshot, bounding attempts if rows may also be deleted. At REPEATABLE READ or SERIALIZABLE restart the entire transaction on 40001.

### 3. Complex Syncs (`MERGE ... RETURNING`, PG 15+ / 17+)

A concurrent insert of the same absent key can make the INSERT arm fail with 23505. MERGE does not reselect the matched arm. Use ON CONFLICT DO UPDATE when an atomic insert-or-update is required. Classify the specific constraint before retrying.

For multi-branch insert/update/delete synchronization from a staging batch, prefer SQL-standard `MERGE` (PG 15+; `RETURNING` added in **PG 17**, `OLD`/`NEW` aliases in **PG 18**):

<!-- recipe: merge-race -->
```sql
MERGE INTO inventory AS t
USING staging_inventory AS s ON t.sku = s.sku
WHEN MATCHED AND s.qty = 0 THEN DELETE
WHEN MATCHED AND t.qty IS DISTINCT FROM s.qty THEN UPDATE SET qty = s.qty
WHEN NOT MATCHED AND s.qty > 0 THEN INSERT (sku, qty) VALUES (s.sku, s.qty)
RETURNING merge_action(), t.*;  -- PG 17+
```

### Critical Upsert Pitfalls

- **Arbiter rules:** `ON CONFLICT DO UPDATE` and PG 19 `DO SELECT` need a **unique** index or constraint as arbiter (partial unique indexes require repeating the matching `WHERE` clause in `ON CONFLICT (cols) WHERE ...`). **Exclusion constraints can arbitrate only `DO NOTHING`** (e.g. `ON CONFLICT ON CONSTRAINT reservations_no_overlap DO NOTHING`).
- **Arbiters must be `NOT DEFERRABLE`:** a `DEFERRABLE` unique/PK/exclusion constraint can't be an arbiter, even `INITIALLY IMMEDIATE` (`schema-constraints.md`). Keep the key you upsert on non-deferrable.
- **Sort multi-row batches by the conflict key:** Unordered concurrent batch upserts cause deadlocks (`lock-deadlock-prevention.md`).
- **Sequence gaps:** Every conflicting `INSERT` still consumes a value from an `IDENTITY`/sequence column — do not expect gapless IDs.

Reference: [INSERT (`ON CONFLICT`)](https://www.postgresql.org/docs/current/sql-insert.html#SQL-ON-CONFLICT), [MERGE](https://www.postgresql.org/docs/current/sql-merge.html)
