---
title: Expand/contract migrations
description: Zero-downtime column migrations for type changes, renames, and transforms.
---

Expand/contract is a pattern for changing columns without downtime. Instead of altering a column in place (which may lock the table or lose data), you:

1. Add a new column alongside the old one (fast — no row scan).
2. A trigger mirrors writes from the old column into the new one.
3. Backfill existing rows out-of-band (`schema-flow backfill`).
4. Switch the application to the new column.
5. Drop the old column (`schema-flow contract --allow-destructive`).

The same invariant — `new IS DISTINCT FROM transform(old)` — gates the trigger, the backfill loop, and the contract check. It is null-safe by construction, so nullable source columns and identity-transform renames behave correctly.

## Defining an expand

Add `expand` to a column in your table YAML:

```yaml
# schema/tables/users.yaml
table: users
columns:
  - name: id
    type: uuid
    primary_key: true
  - name: email
    type: text
    nullable: false
  - name: email_lower
    type: text
    expand:
      from: email
      transform: 'lower(email)'
      reverse: 'email_lower' # optional — bidirectional dual-write
      batch_size: 5000 # optional — backfill batch size, default 1000
```

### Expand fields

| Field        | Type   | Required | Description                                                               |
| ------------ | ------ | -------- | ------------------------------------------------------------------------- |
| `from`       | string | yes      | Source column name                                                        |
| `transform`  | string | yes      | SQL expression to compute new from old (use the source column for rename) |
| `reverse`    | string | no       | SQL expression to compute old from new — enables bidirectional dual-write |
| `batch_size` | number | no       | Backfill batch size (default: 1000)                                       |

### Columns with a default

PostgreSQL fills in a column's default before the sync trigger runs. So on an insert, a column that holds just its default counts as not written, and takes its value from the other column. With `reverse` set, a rename works when either column, or both, has a `default:`.

- **Declare both defaults when you add the `expand:` block,** and make them match. If they differ, a row that writes the new column's default value gets the old column's default instead. The trigger is created once, so a default you add or change later is not picked up while the expand is open.
- **An explicit `NULL` counts as not written.** With `reverse` set, either column takes its value from the other, which may be holding its default. Without it, only the new column does.
- **A default that can differ on every call,** such as `gen_random_uuid()`, `random()` or a `serial` sequence, cannot be recognized. `run` refuses that expand and applies none of the plan. It also refuses functions it does not know to be safe, such as `lower('X')`. Have the application write the value and remove the default first. A few functions that repeat within one insert, such as `now()`, are accepted.

### `nullable: false` on the new column

Declare it from the start if you like. `run` adds the column as nullable and holds `NOT NULL` back while `backfill` still has rows to fill, with a `Held back: tighten_not_null` warning. The first `run` that starts after the backfill applies it. If the transform gives `NULL` for a row, `backfill` cannot fill it, and `run` fails until you fix that row.

While it waits, each `run` checks the table for unfilled rows. That check can read the whole table, but does not block writes.

## Workflow

### Step 1: Expand (`run`)

```bash
npx @smplcty/schema-flow run
```

This:

- Creates the new column (`email_lower`).
- Installs a guarded dual-write trigger that mirrors `email` writes into `email_lower`. Direct writes to `email_lower` are preserved (the trigger only fires when the source column actually changes).
- Records state in `_smplcty_schema_flow.expand_state`.

**No row scan, no lock contention** — adding the column stays fast regardless of table size.

### Step 2: Backfill (out-of-band)

```bash
npx @smplcty/schema-flow backfill
```

Drains pending backfills in batches. Idempotent and resumable: safe to kill and restart, safe to run multiple times. Background it via your OS of choice:

```bash
nohup schema-flow backfill > backfill.log 2>&1 &
disown
```

Each batch is one transaction, and starts with the [`--per-tx-sql`](/simplicity-schema-flow/schema/scripts/#--per-tx-sql-per-transaction-prelude) file if one is configured, so an audit trigger that needs an actor accepts the update.

Filter to a specific scope and/or parallelize:

```bash
schema-flow backfill --table users
schema-flow backfill --column users.email_lower
schema-flow backfill --concurrency 4
```

### Step 3: Monitor

```bash
npx @smplcty/schema-flow expand-status
```

Shows in-progress migrations along with the per-state count of rows still pending backfill:

```
public.users.email → email_lower: expanded — 1,234 row(s) remaining
```

### Step 4: Switch application

Deploy the app reading + writing the new column. Code that still writes the old column stays in sync via the trigger. Code that writes the new column directly is preserved — the trigger no longer clobbers explicit writes.

:::caution
Without `reverse`, a value written only to the new column leaves the old column out of date. Do not run `backfill` after that point: it recomputes the new column from the old one and overwrites the newer value. `contract` refuses such rows until you decide which column is right.
:::

### Step 5: Contract

Once backfill has completed:

```bash
npx @smplcty/schema-flow contract --allow-destructive
```

`contract` verifies the invariant `count(*) WHERE new IS DISTINCT FROM transform(old) = 0` and **refuses** if any row diverges:

```
ERROR: 1,234 row(s) still satisfy `email_lower IS DISTINCT FROM (lower(email))`.
       Run `schema-flow backfill`, then re-run contract. But if the app already
       writes email_lower, compare the two columns first: backfill would
       overwrite newer email_lower values with ones computed from email.
```

Bypass intentionally (rare — only when you accept losing source values for diverged rows):

```bash
npx @smplcty/schema-flow contract --allow-destructive --force --i-understand-data-loss
```

### Step 6: Clean up YAML

Remove the `expand:` block (and the old column entry) from the table file. The next `run` is a no-op.

If a pipeline runs schema-flow on every release, do this step before step 5. A `run` between `contract` and the cleanup would add the old column back, empty.

Cleaning up first is safe. Until `contract` finishes, `run` holds back a drop of either column, even with `--allow-destructive` or `--stage after-deploy`, because dropping one would break every write to the table. The held drop is reported as blocked, with what to do next. To abandon an expand instead, remove the new column from the table file, and the message gives the SQL that ends the sync.

## State tracking

Expand state lives in `_smplcty_schema_flow.expand_state`:

| Column         | Description                     |
| -------------- | ------------------------------- |
| `table_name`   | Qualified `schema.table`        |
| `new_column`   | New column name                 |
| `old_column`   | Source column name              |
| `transform`    | SQL transform expression        |
| `trigger_name` | Generated trigger name          |
| `status`       | `expanded` or `contracted`      |
| `created_at`   | When the state row was inserted |

The row is inserted automatically by `schema-flow run` when the dual-write trigger is installed.

## Renaming a column

Do not rename a column by only changing its `name` in the YAML. schema-flow compares names, so it adds an empty new column and plans to drop the old one, with its data.

| The table                                   | How to rename                                                                                                                                                                |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is used by code that is running             | [Expand/contract](#example-zero-downtime-column-rename), so old and new code both work during the deploy                                                                     |
| Is not in use, or you can stop what uses it | `ALTER TABLE ... RENAME COLUMN` in a [pre-script](/simplicity-schema-flow/schema/scripts/#schema-changes-from-pre-scripts), with the new name in the YAML in the same change |

`RENAME COLUMN` copies nothing and keeps the data, indexes and constraints. It locks the table only briefly, but code that uses the old name fails as soon as it runs.

With expand/contract, indexes and constraints on the old column are dropped with it. Declare them on the new column.

## Example: zero-downtime column rename

Identity transform — copy with no change. Works for nullable sources without infinite-looping or stranding rows. Always set `reverse` for a rename, so that a value the app writes only to the new column reaches the old one too.

```yaml
- name: middle_name_v2
  type: text
  expand:
    from: middle_name
    transform: middle_name # identity → rename
    reverse: middle_name_v2 # keeps the old column current after cutover
```

Operator sequence:

```bash
schema-flow run                                  # adds column + trigger, fast
nohup schema-flow backfill > backfill.log 2>&1 & # drain off-peak
schema-flow expand-status                        # check progress
# ... deploy app reading + writing middle_name_v2 ...
schema-flow contract --allow-destructive         # drops middle_name once verified
# ... remove `expand:` from YAML ...
```

## Example: change column type

```yaml
- name: amount_numeric
  type: numeric(10, 2)
  expand:
    from: amount
    transform: 'amount::numeric(10,2)'
```

## Example: bidirectional dual-write

Useful during long rolling deploys when both old and new code coexist:

```yaml
- name: price_dollars
  type: numeric
  expand:
    from: price_cents
    transform: 'price_cents / 100.0'
    reverse: 'price_dollars * 100'
```

Writes to either column propagate to the other, so old readers and new readers both see consistent data.
