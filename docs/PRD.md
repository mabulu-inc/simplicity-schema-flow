# schema-flow — Product Requirements Document

## 1. Overview

`@smplcty/schema-flow` is a **declarative PostgreSQL schema management tool**. Users define their desired database state in YAML files; the tool diffs that desired state against the live database and generates + executes the minimal SQL to converge.

### Design Principles

- **Declarative** — Describe _what_ the database should look like, not _how_ to get there
- **Safe by default** — Destructive operations blocked unless explicitly allowed; advisory locking prevents concurrent runs
- **Zero-downtime capable** — NOT VALID constraints, CONCURRENTLY indexes, expand/contract column migrations
- **Convention over configuration** — Works out of the box with a standard `schema/` directory layout
- **Clean internals** — Tool state lives in a dedicated `_smplcty_schema_flow` PostgreSQL schema, separate from user objects
- **Idempotent** — Every DDL statement uses `IF NOT EXISTS` / `IF EXISTS` guards and is safe to re-run; running the pipeline twice with no schema changes produces no errors and no side-effects
- **Dual interface** — Full CLI for operators + TypeScript API for programmatic use

### Package Details

- **Package name**: `@smplcty/schema-flow`
- **Runtime**: Node.js 20+
- **Language**: TypeScript (strict mode)
- **Core dependencies**: `pg`, `yaml`, `glob`, `chalk`
- **Exports**: Main API (`./`) + Testing helpers (`./testing`)
- **Binary**: `schema-flow`

---

## 2. Internal Schema: `_smplcty_schema_flow`

schema-flow uses a dedicated PostgreSQL schema named **`_smplcty_schema_flow`** for its own internal bookkeeping. User-defined objects (tables, enums, functions, views, etc.) go into whatever schema the developer configures via `pgSchema` (default: `public`).

### What Lives in `_smplcty_schema_flow`

- **`_smplcty_schema_flow.history`** — File tracking table (applied migrations, hashes, timestamps)
- **`_smplcty_schema_flow.expand_state`** — Expand/contract migration state tracker
- **`_smplcty_schema_flow.snapshots`** — Rollback snapshots

The tool creates this schema automatically on first run: `CREATE SCHEMA IF NOT EXISTS _smplcty_schema_flow`.

### What Lives in the User's Target Schema

All objects defined in YAML are created in the configured `pgSchema` (default `public`):

- Tables, enums, functions, views, materialized views, triggers, policies, grants, comments, seeds

### Why Separate

- **No collisions** — The tool's internal tables never conflict with user-defined objects, even if the user has a table named `history` or `snapshots`
- **Clean uninstall** — `DROP SCHEMA _smplcty_schema_flow CASCADE` removes all tool state without touching user data
- **Clear ownership** — `_smplcty_schema_flow.*` is always tool-managed; everything in the user's schema is their declared state

---

## 3. Directory Layout

Users organize their schema definitions under a `schema/` directory:

```
schema/
├── extensions.yaml          PostgreSQL extensions to install
├── tables/                  One YAML file per table
│   ├── users.yaml
│   └── orders.yaml
├── enums/                   Enum type definitions
│   └── order_status.yaml
├── functions/               Stored functions / procedures
│   └── update_timestamp.yaml
├── views/                   Regular and materialized views
│   └── active_users.yaml
├── roles/                   Role and group definitions
│   └── app_readonly.yaml
├── mixins/                  Reusable schema fragments
│   └── timestamps.yaml
├── pre/                     SQL scripts that run before schema migration (alphabetical order)
│   └── ensure_extensions.sql
├── post/                    SQL scripts that run after schema migration (alphabetical order)
│   └── refresh_views.sql
```

- **One file per object** for tables, enums, functions, views, roles
- **All files are hash-tracked** — every file (YAML and SQL) is tracked by SHA-256 hash and only re-run when its content changes. There is no distinction between "one-shot" and "repeatable" scripts.
- **Extensions** are defined in a single `extensions.yaml` file

---

## 4. YAML Schema Specifications

### 4.1 Tables

```yaml
table: users
columns:
  - name: id
    type: uuid
    primary_key: true
    default: gen_random_uuid()
  - name: email
    type: text
    nullable: false
    unique: true
    unique_name: uq_users_email # Custom unique constraint name (optional)
    check: 'length(email) > 0' # Column-level check sugar (optional)
    comment: "User's primary email address"
    description: 'Same as comment' # Alias for comment (either works)
  - name: name
    type: text
    nullable: false
  - name: role_id
    type: uuid
    references:
      table: roles
      column: id
      name: fk_users_role # Custom FK constraint name (optional)
      schema: public # Cross-schema FK (optional, defaults to target schema)
      on_delete: SET NULL # CASCADE | SET NULL | SET DEFAULT | RESTRICT | NO ACTION
      on_update: NO ACTION
      deferrable: false
      initially_deferred: false
  - name: metadata
    type: jsonb
    default: "'{}'::jsonb"
  - name: total
    type: numeric
    generated: 'price * quantity' # GENERATED ALWAYS AS (expr) STORED
  - name: old_email
    type: text
    expand: # Zero-downtime column migration
      from: email
      transform: 'lower(email)'
      reverse: 'email' # Reverse transform for dual-write (new → old)
      batch_size: 5000 # Backfill batch size (default: 1000)

primary_key: [id] # Composite PK alternative to column-level
primary_key_name: pk_users # Custom PK constraint name (optional)

indexes:
  - columns: [email]
    unique: true
    comment: 'Ensure email uniqueness'
  - name: idx_users_metadata
    columns: [metadata]
    method: gin # btree (default) | gin | gist | hash | brin
  - columns: [created_at]
    where: 'deleted_at IS NULL' # Partial index
  - columns: [name]
    include: [email] # Covering index (INCLUDE)
    opclass: text_pattern_ops
  - name: idx_events_recent
    columns:
      - column: tenant_id
      - column: created_at
        order: DESC # ASC | DESC; default ASC
        nulls: LAST # FIRST | LAST; defaults to LAST for ASC, FIRST for DESC

checks:
  - name: email_not_empty
    expression: 'length(email) > 0'
    comment: 'Ensure email is not blank'

# Table-level unique constraints are declared under `indexes:` with
# `as_constraint: true` (unifies the old `unique_constraints:` section).
# Only constraint-backed indexes can be DEFERRABLE — bare unique indexes
# cannot. PG also restricts these to bare columns, btree, no partial WHERE.
indexes:
  - columns: [email, tenant_id]
    name: uq_users_email_tenant
    unique: true
    as_constraint: true
    nulls_not_distinct: true # PostgreSQL 15+: treat NULLs as equal
    deferrable: initially_immediate # optional; or `initially_deferred`
    comment: 'One email per tenant'

exclusion_constraints:
  - name: bookings_no_overlap
    using: gist # default: gist
    elements:
      - column: room_id
        operator: '='
      - column: during
        operator: '&&'
    where: status <> 'cancelled' # optional partial predicate

triggers:
  - name: set_updated_at
    timing: BEFORE # BEFORE | AFTER | INSTEAD OF
    events: [UPDATE] # INSERT | UPDATE | DELETE | TRUNCATE
    function: update_timestamp
    for_each: ROW # ROW | STATEMENT
    when: 'OLD.* IS DISTINCT FROM NEW.*'
    comment: 'Auto-update timestamp'

rls: true # Enable row-level security
force_rls: true # Force RLS even on table owner

policies:
  - name: users_own_data
    for: SELECT # SELECT | INSERT | UPDATE | DELETE | ALL
    to: app_user # Role name
    using: "id = current_setting('app.user_id')::uuid"
    check: "id = current_setting('app.user_id')::uuid"
    permissive: true # true (PERMISSIVE) | false (RESTRICTIVE)
    comment: 'Users can only see their own data'

grants:
  - to: app_readonly
    privileges: [SELECT]
    columns: [id, email, name] # Column-level grants (optional)
    with_grant_option: false

prechecks:
  - name: ensure_no_orphans
    query: 'SELECT count(*) = 0 FROM orders WHERE user_id NOT IN (SELECT id FROM users)'
    message: 'Orphaned orders exist — fix before migrating'

seeds:
  - id: '00000000-0000-0000-0000-000000000001'
    email: 'admin@example.com'
    name: 'Admin'

comment: 'Core user accounts table'
```

#### Table Name

The `table` field is required. One YAML file per table.

#### Partitioned Tables

A table can be declared as a **partitioned parent** with `partition_by`:

```yaml
table: kpi_daily_facts
partition_by:
  strategy: range # range | list | hash
  key: [as_of_date] # partition-key columns (must be declared columns)
columns:
  - name: id
    type: uuid
    nullable: false
  - name: as_of_date
    type: date
    nullable: false
primary_key: [id, as_of_date] # PG requires the PK to include the partition key
```

This emits `CREATE TABLE … PARTITION BY RANGE (as_of_date)`. The parent is
first-class: its columns, primary key, indexes, RLS, policies, grants, and
comment are all diffed and reconciled exactly like an ordinary table
(introspection recognizes `relkind = 'p'` parents).

**Child partitions are not modeled here.** They are created out-of-band by
[`pg_partman`](https://github.com/pgpartman/pg_partman). schema-flow deliberately
**ignores child partitions** during introspection, so a re-run never tries to
drop them and the parent converges to a clean no-op.

PostgreSQL cannot turn an ordinary table into a partitioned one (or change the
partition strategy/key) in place. Changing `partition_by` on an existing table
is rejected at plan time — recreate the table in a pre-script instead.

##### Rolling-partition maintenance (`partitions:`)

Add a `partitions:` block to delegate the rolling window to pg_partman
declaratively — no companion cron script:

```yaml
table: kpi_daily_facts
partition_by:
  strategy: range
  key: [as_of_date] # pg_partman partitions on ONE control column
partitions:
  granularity: month # day | week | month | year → pg_partman interval
  window: [-24, 3] # [history, future] in granularity units:
  #   -24 → retention horizon (24 months kept)
  #    3  → premake 3 partitions ahead
  default: true # ensure a DEFAULT catch-all partition
  retention_keep_table: true # aged-out partitions are DETACHED (data-safe),
  #   not dropped. Set false to drop them.
columns: [...]
primary_key: [id, as_of_date]
```

On each `run`, schema-flow registers the parent with pg_partman
(`create_parent`, idempotent) and reconciles its `part_config` to the declared
window/retention. **Requires `pg_partman` declared under `extensions:` with an
explicit schema** (so its functions can be referenced):

```yaml
extensions:
  - name: pg_partman
    schema: partman
```

The maintenance **schedule is database-global** — pg_partman's
`run_maintenance_proc()` services every parent in one call, so it's declared once
(not per table) and emitted as a single pg_cron job, only when `pg_cron` is
declared:

```yaml
extensions:
  - name: pg_partman
    schema: partman
  - pg_cron
partition_maintenance:
  schedule: '@daily' # any cron expression; defaults to @daily
```

If `pg_cron` is omitted, schema-flow emits no schedule — wire
`run_maintenance_proc()` via the pg_partman background worker or another
scheduler instead.

**Operational prerequisites (infra, not schema-flow):**

- `pg_cron` must be in the cluster's `shared_preload_libraries` (a parameter-group
  change requiring a reboot) before `CREATE EXTENSION pg_cron` succeeds. On
  Aurora/RDS it runs on the writer against the `cron.database_name` database
  (default `postgres`) — point that at your application database.
- pg_partman must be installed in the database `run_maintenance_proc()` runs in.

#### Column Types

All PostgreSQL types are supported. Common ones:

| Type                            | Notes                               |
| ------------------------------- | ----------------------------------- |
| `uuid`                          | Recommended for PKs                 |
| `text`                          | Variable-length string              |
| `varchar(N)`                    | Bounded string                      |
| `integer`, `bigint`, `smallint` | Integers                            |
| `serial`, `bigserial`           | Auto-increment integers             |
| `numeric`, `decimal`            | Exact numeric                       |
| `boolean`                       | true/false                          |
| `timestamptz`                   | Timestamp with timezone (preferred) |
| `timestamp`                     | Timestamp without timezone          |
| `date`, `time`, `interval`      | Date/time                           |
| `jsonb`, `json`                 | JSON data                           |
| `bytea`                         | Binary data                         |
| `inet`, `cidr`, `macaddr`       | Network types                       |
| `point`, `polygon`, `circle`    | Geometric types                     |
| `text[]`, `integer[]`           | Arrays                              |
| Custom enum names               | User-defined enums                  |

#### Foreign Key Actions

| Action        | Behavior                                      |
| ------------- | --------------------------------------------- |
| `CASCADE`     | Delete/update child rows                      |
| `SET NULL`    | Set FK column to NULL                         |
| `SET DEFAULT` | Set FK column to default                      |
| `RESTRICT`    | Prevent if children exist (immediate)         |
| `NO ACTION`   | Prevent if children exist (deferred, default) |

A foreign key's referential actions, target, or deferrability are reconciled in
place (drop + re-add, since PostgreSQL offers no `ALTER` for them). A pure
removal is gated behind `--allow-destructive`.

#### Composite (Multi-Column) Foreign Keys

A foreign key spanning two or more columns is declared in a table-level
`foreign_keys:` block, using a local→referenced column `map`:

```yaml
foreign_keys:
  - references: tenant_roles # table name, or { table, schema }
    map: { tenant_id: t_id, role_id: r_id }
    on_delete: RESTRICT
    on_update: CASCADE
    name: fk_user_roles_tenant_role # optional
    deferrable: false
    initially_deferred: false
```

Single-column foreign keys use column-level `references:`; a single-entry `map:`
is rejected. Composite keys are introspected (all key columns), diffed,
reconciled, and round-tripped by `generate`.

#### Column-Level Check Sugar

Columns support an inline `check` field as syntactic sugar:

```yaml
- name: age
  type: integer
  check: 'age >= 0' # Generates a named CHECK constraint
```

This is equivalent to:

```yaml
checks:
  - name: chk_<table>_<column>
    expression: 'age >= 0'
```

#### Description Alias

The `description` field is an alias for `comment` on any object that supports comments (tables, columns, indexes, checks, unique constraints, triggers, policies, enums, functions, views, materialized views, roles). Either field name works; if both are provided, `comment` takes precedence.

#### Seeds

Seeds support literal values and SQL expressions:

```yaml
seeds:
  - id: '00000000-0000-0000-0000-000000000001'
    email: 'admin@example.com'
    created_at: !sql now() # SQL expression (not a string literal)
```

Seeds are **insert-only**: a seed row that matches an existing row by its key is
left untouched — existing rows are never overwritten. Rows are inserted with a
`WHERE NOT EXISTS` guard on the resolved match key (primary key, or the first
unique constraint/index whose columns the seed supplies). A **partial** unique
index contributes its key columns but not its `where` predicate, so a
soft-deleted builtin still counts as present and is never re-inserted as a
second live row.

### 4.2 Enums

```yaml
name: order_status
values:
  - pending
  - processing
  - shipped
  - delivered
  - cancelled
comment: 'Order lifecycle states'
```

- Values are **append-only** — new values can be added but existing values cannot be removed or reordered (PostgreSQL limitation)
- Removing a value requires `--allow-destructive`

### 4.3 Functions

```yaml
name: update_timestamp
language: plpgsql # plpgsql | sql | etc.
returns: trigger
args:
  - name: target_column
    type: text
    mode: IN # IN (default) | OUT | INOUT | VARIADIC
    default: "'updated_at'"
body: |
  BEGIN
    NEW.updated_at = now();
    RETURN NEW;
  END;
security: invoker # invoker (default) | definer
volatility: volatile # volatile (default) | stable | immutable
parallel: unsafe # unsafe (default) | safe | restricted
strict: false # RETURNS NULL ON NULL INPUT
leakproof: false
cost: 100
rows: 0 # Estimated rows for set-returning functions
set: # SET configuration parameters
  search_path: public
grants:
  - to: app_user
    privileges: [EXECUTE]
comment: 'Auto-update timestamp trigger function'
```

### 4.4 Views

```yaml
name: active_users
query: |
  SELECT id, email, name
  FROM users
  WHERE deleted_at IS NULL
options:
  security_barrier: true
  check_option: cascaded
triggers:
  - name: trg_insert_active_users
    timing: INSTEAD OF
    events: [INSERT]
    function: fn_insert_active_user
    for_each: ROW
grants:
  - to: app_readonly
    privileges: [SELECT]
comment: 'Users who have not been soft-deleted'
```

#### View Options

The optional `options` field generates a `WITH (...)` clause on the view. Common PostgreSQL view options:

- `security_barrier` (boolean) — Prevents leaking data through user-defined functions in `WHERE` clauses
- `security_invoker` (boolean) — Access checks use the invoking user's permissions, not the view owner's
- `check_option` (`"local"` | `"cascaded"`) — Enforces that `INSERT`/`UPDATE` through the view satisfy the view's `WHERE` clause

#### View Triggers (INSTEAD OF)

Views support `INSTEAD OF` triggers, which intercept `INSERT`, `UPDATE`, or `DELETE` operations on the view and execute custom logic instead. This enables updatable views backed by arbitrary function logic.

- Trigger definitions use the same `TriggerDef` format as table triggers (§4.1)
- Only `INSTEAD OF` timing is valid for view triggers; `BEFORE` and `AFTER` are not supported by PostgreSQL on views
- The trigger diff engine (create/drop/recreate on change) applies to view triggers the same way it does for table triggers

### 4.5 Materialized Views

```yaml
name: user_stats
materialized: true
query: |
  SELECT user_id, count(*) AS order_count
  FROM orders
  GROUP BY user_id
indexes:
  - columns: [user_id]
    unique: true
grants:
  - to: app_readonly
    privileges: [SELECT]
comment: 'Aggregated user order statistics'
```

- When a materialized view's query changes, the tool recreates and refreshes it
- Indexes, grants, and comments are applied after creation

### 4.6 Roles

```yaml
role: app_readonly
login: false
superuser: false
createdb: false
createrole: false
inherit: true
bypassrls: false
replication: false
connection_limit: -1 # -1 = unlimited
in: [app_group] # Group memberships
comment: 'Read-only application role'
```

### 4.7 Extensions

```yaml
extensions:
  - pgcrypto
  - pg_trgm
  - uuid-ossp
  - name: pg_partman # Object form pins the install schema:
    schema: partman #   CREATE EXTENSION … SCHEMA "partman"
schema_grants: # Optional: grant usage on extension schemas
  - to: app_user
    schemas: [public]
```

Each entry is either a bare extension name or a `{ name, schema }` object. The
object form emits `CREATE EXTENSION IF NOT EXISTS "name" SCHEMA "schema"` —
useful for extensions that conventionally live in a dedicated schema (e.g.
`pg_partman` in `partman`). The schema is applied at install time; an
already-installed extension is left where it is (`IF NOT EXISTS`).

### 4.8 Mixins

Mixins define reusable fragments that can be composed into table definitions:

```yaml
mixin: timestamps
columns:
  - name: created_at
    type: timestamptz
    nullable: false
    default: now()
  - name: updated_at
    type: timestamptz
    nullable: false
    default: now()
indexes:
  - columns: [created_at]
triggers:
  - name: set_{table}_updated_at # {table} is replaced with the consuming table name
    timing: BEFORE
    events: [UPDATE]
    function: update_timestamp
    for_each: ROW
checks:
  - name: chk_{table}_dates
    expression: 'updated_at >= created_at'
rls: true # Enable RLS on consuming tables
force_rls: true # Force RLS on consuming tables
policies:
  - name: '{table}_owner_policy'
    for: ALL
    to: app_user
    using: 'owner_id = current_user_id()'
grants:
  - to: app_readonly
    privileges: [SELECT]
```

Tables reference mixins:

```yaml
table: orders
mixins:
  - timestamps
columns:
  - name: id
    type: uuid
    primary_key: true
  # ... timestamps columns, indexes, triggers, checks, policies, grants are merged in automatically
```

- The `{table}` placeholder in mixin field values is replaced with the consuming table's name
- Mixins can contribute: `columns`, `indexes`, `checks`, `triggers`, `rls`, `force_rls`, `policies`, `grants`
- Column merge: mixin columns come first; if a table defines a column with the same name as a mixin column, the table's definition wins
- Multiple mixins can be applied; they merge in order

---

## 5. Configuration

### 5.1 Resolution Order

Configuration values are resolved in priority order (highest first):

1. **CLI flags** — `--connection-string`, `--dir`, `--schema`, etc.
2. **Config file** — `schema-flow.config.yaml`
3. **Environment variables** — `SCHEMA_FLOW_DATABASE_URL`, then `DATABASE_URL`
4. **Convention defaults** — Standard directory layout, `public` schema

### 5.2 Config File

Optional `schema-flow.config.yaml` at project root:

```yaml
default:
  connectionString: ${DATABASE_URL}
  pgSchema: public
  lockTimeout: 5000
  statementTimeout: 30000

environments:
  staging:
    connectionString: ${STAGING_DATABASE_URL}
  production:
    connectionString: ${PRODUCTION_DATABASE_URL}
    lockTimeout: 3000
    statementTimeout: 60000
```

- Environment variable interpolation via `${VAR}` syntax
- Select environment with `--env` flag
- `default` section applies to all environments; environment-specific values override

### 5.3 Configuration Options

| Option             | CLI Flag                      | Default      | Description                                                             |
| ------------------ | ----------------------------- | ------------ | ----------------------------------------------------------------------- |
| `connectionString` | `--connection-string`, `--db` | env vars     | PostgreSQL connection string                                            |
| `baseDir`          | `--dir`                       | `./schema`   | Root schema directory                                                   |
| `pgSchema`         | `--schema`                    | `public`     | Target PostgreSQL schema for user-defined objects                       |
| `dryRun`           | `--dry-run`                   | `false`      | Plan only, don't execute                                                |
| `allowDestructive` | `--allow-destructive`         | `false`      | Allow drops and destructive changes                                     |
| `skipChecks`       | `--skip-checks`               | `false`      | Skip pre-migration checks                                               |
| `lockTimeout`      | `--lock-timeout`              | `5000` (ms)  | Lock acquisition timeout                                                |
| `statementTimeout` | `--statement-timeout`         | `30000` (ms) | Statement execution timeout                                             |
| `maxRetries`       | `--max-retries`               | `3`          | Max retries on transient errors                                         |
| `historyTable`     | —                             | `history`    | Migration tracking table name (always in `_smplcty_schema_flow` schema) |
| `verbose`          | `--verbose`                   | `false`      | Verbose output                                                          |
| `quiet`            | `--quiet`                     | `false`      | Suppress non-error output                                               |
| `json`             | `--json`                      | `false`      | Output in JSON format                                                   |

### 5.4 Connect Timeout

How long to wait for a connection follows libpq: `connect_timeout` in the connection URL, in seconds, else `PGCONNECT_TIMEOUT`. It bounds both the pre-flight connection check and the pool. With neither set, the check gives up after 5 seconds and the pool waits indefinitely. The check must never give up sooner than a configured timeout allows, because the work it guards would have waited.

---

## 6. CLI Commands

### 6.1 Core Migration

| Command                   | Description                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `schema-flow run`         | Run full migration (pre → migrate → post)                                             |
| `schema-flow run pre`     | Run only pre-scripts                                                                  |
| `schema-flow run migrate` | Run only schema migration phase                                                       |
| `schema-flow run post`    | Run only post-scripts                                                                 |
| `schema-flow plan`        | Dry-run — show planned operations without executing                                   |
| `schema-flow validate`    | Execute plan in a rollback transaction to verify SQL validity                         |
| `schema-flow baseline`    | Mark current DB state as baseline (create history entries without running migrations) |

### 6.2 Analysis

| Command                     | Description                                                   |
| --------------------------- | ------------------------------------------------------------- |
| `schema-flow drift`         | Compare YAML definitions to live DB; report differences       |
| `schema-flow drift --apply` | Detect drift and apply fixes (respects `--allow-destructive`) |
| `schema-flow lint`          | Static analysis of migration plan for dangerous patterns      |
| `schema-flow status`        | Show migration status (applied files, pending changes)        |

### 6.3 Generation

| Command                 | Flags                     | Description                                         |
| ----------------------- | ------------------------- | --------------------------------------------------- |
| `schema-flow generate`  | `--output-dir`, `--seeds` | Generate YAML from existing database                |
| `schema-flow sql`       | `--output`                | Generate standalone `.sql` migration file from plan |
| `schema-flow erd`       | `--output`                | Generate Mermaid ER diagram from YAML               |
| `schema-flow new pre`   | `--name`                  | Create timestamped pre-script template              |
| `schema-flow new post`  | `--name`                  | Create timestamped post-script template             |
| `schema-flow new mixin` | `--name`                  | Create mixin template                               |
| `schema-flow init`      | —                         | Initialize a new schema project directory           |

### 6.4 Rollback & Expand/Contract

| Command                     | Description                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------- |
| `schema-flow down`          | Rollback to previous migration snapshot                                                   |
| `schema-flow backfill`      | Drain pending expand-column backfills (resumable; `--table`, `--column`, `--concurrency`) |
| `schema-flow contract`      | Complete contract phase of expand/contract migration (refuses if backfill is incomplete)  |
| `schema-flow expand-status` | Show status of in-progress expand/contract migrations and rows remaining                  |

### 6.5 Utility

| Command                 | Description                 |
| ----------------------- | --------------------------- |
| `schema-flow docs`      | Print YAML format reference |
| `schema-flow help`      | Show help                   |
| `schema-flow --version` | Show version                |

### 6.6 Global Flags

All commands accept: `--connection-string`, `--db`, `--dir`, `--schema`, `--env`, `--verbose`, `--quiet`, `--json`, `--lock-timeout`, `--statement-timeout`, `--max-retries`, `--allow-destructive`, `--skip-checks`

---

## 7. Migration Pipeline

### 7.1 Pipeline Stages

```
DISCOVER → PARSE → EXPAND → INTROSPECT → PLAN → EXECUTE
```

1. **Discover** — Glob for YAML files in each conventional subdirectory; glob for SQL files in pre/, post/
2. **Parse** — Read each YAML file into typed schema objects; validate required fields and apply defaults
3. **Expand** — Load mixin definitions; merge mixin columns, indexes, triggers, policies, grants into consuming table schemas; substitute `{table}` placeholders
4. **Introspect** — Query `pg_catalog` and `information_schema` filtered to the target `pgSchema` to read current DB state: tables, columns, data types, constraints, indexes, triggers, enums, functions, views, materialized views, roles, grants, comments
5. **Plan** — Diff desired (YAML) state vs. actual (DB) state; produce an ordered list of operations
6. **Execute** — Run operations in phased order within transactions

### 7.2 Execution Phases

Operations execute in strict dependency order:

| Phase | Object Type        | Notes                                                                                 |
| ----- | ------------------ | ------------------------------------------------------------------------------------- |
| 0     | Internal schema    | `CREATE SCHEMA IF NOT EXISTS _smplcty_schema_flow` (tool bookkeeping)                 |
| 0+    | Prechecks          | Pre-migration assertions (abort if falsy)                                             |
| 1     | Pre-scripts        | SQL scripts in `pre/`, alphabetical order                                             |
| 2     | Extensions         | `CREATE EXTENSION IF NOT EXISTS`                                                      |
| 3     | Enums              | `CREATE TYPE ... AS ENUM`, `ALTER TYPE ... ADD VALUE`                                 |
| 4     | Roles              | `CREATE ROLE`, `ALTER ROLE`, `GRANT` membership                                       |
| 5     | Functions          | `CREATE OR REPLACE FUNCTION`                                                          |
| 6     | Tables             | `CREATE TABLE`, `ALTER TABLE` (columns, checks, unique constraints) — **without FKs** |
| 7     | Indexes            | Created outside transaction using `CONCURRENTLY` where possible                       |
| 8     | Foreign keys       | Added as `NOT VALID`, then validated in separate step                                 |
| 9     | Views              | `CREATE OR REPLACE VIEW`                                                              |
| 10    | Materialized views | `CREATE MATERIALIZED VIEW`, `REFRESH`                                                 |
| 11    | Triggers           | `CREATE TRIGGER`                                                                      |
| 12    | RLS policies       | `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`, `CREATE POLICY`                          |
| 13    | Grants             | `GRANT`/`REVOKE` on tables, columns, sequences, functions, schemas                    |
| 14    | Comments           | `COMMENT ON` for all object types                                                     |
| 15    | Seeds              | `INSERT ... WHERE NOT EXISTS` (insert-only, match-key dedup)                          |
| 16    | Post-scripts       | SQL scripts in `post/`, alphabetical order                                            |

### 7.3 Operation Types

The planner produces typed `Operation` objects:

**Tables & Columns:**
`create_table`, `drop_table`, `add_column`, `alter_column`, `drop_column`

**Indexes:**
`add_index`, `add_unique_index`, `drop_index`

**Constraints:**
`add_check`, `add_check_not_valid`, `drop_check`, `add_foreign_key`, `add_foreign_key_not_valid`, `validate_constraint`, `drop_foreign_key`, `add_unique_constraint`, `drop_unique_constraint`, `add_exclusion_constraint`, `drop_exclusion_constraint`

**Enums:**
`create_enum`, `add_enum_value`, `remove_enum_value`

**Functions:**
`create_function`

**Triggers:**
`create_trigger`, `drop_trigger`

**RLS:**
`enable_rls`, `disable_rls`, `create_policy`, `drop_policy`

**Views:**
`create_view`, `drop_view`, `create_materialized_view`, `drop_materialized_view`, `refresh_materialized_view`

**Extensions:**
`create_extension`, `drop_extension`

**Roles & Grants:**
`create_role`, `alter_role`, `grant_membership`, `grant_table`, `grant_column`, `revoke_table`, `revoke_column`, `grant_sequence`, `revoke_sequence`, `grant_function`, `revoke_function`, `grant_schema`

**Expand/Contract:**
`expand_column`, `create_dual_write_trigger` (backfill is no longer part of the migration plan — run `schema-flow backfill` separately)

**Schema:**
`create_schema`

**Other:**
`set_comment`, `add_seed`, `run_precheck`

---

## 8. Safety & Zero-Downtime

### 8.1 Destructive Operation Protection

The following operations are **blocked by default** and require `--allow-destructive`:

- `drop_table`, `drop_column`, `drop_index`, `drop_foreign_key`
- `drop_view`, `drop_materialized_view`, `drop_extension`
- `disable_rls`, `drop_policy`, `drop_trigger`
- `drop_check`, `drop_unique_constraint`, `drop_exclusion_constraint`
- Column type narrowing (e.g., `text` → `varchar(50)`)
- Enum value removal (`remove_enum_value`)

### 8.2 Concurrency Safety

- **Advisory locking** — Acquire a PostgreSQL advisory lock before running migrations; prevents concurrent migration processes
- **Transactional execution** — DDL runs within transactions; automatic rollback on any error
- **Lock timeout** — Configurable (default 5s); prevents blocking other queries while waiting for locks
- **Statement timeout** — Configurable (default 30s); prevents long-running statements from holding locks
- **Retry on transient errors** — Automatic retry (up to 3x with exponential backoff) on:
  - Lock timeout (`55P03`)
  - Statement timeout / query cancellation (`57014`)
  - Serialization failure (`40001`)
  - Deadlock detected (`40P01`)

### 8.3 Zero-Downtime Patterns

**Foreign keys:**

- Added as `NOT VALID` (no full table scan at creation time)
- Validated in a separate step (`VALIDATE CONSTRAINT`)

**Safe NOT NULL:**

1. Add `CHECK (column IS NOT NULL) NOT VALID`
2. `VALIDATE CONSTRAINT` (scans table without holding ACCESS EXCLUSIVE lock)
3. `ALTER COLUMN SET NOT NULL` (instant — PostgreSQL trusts the validated check)
4. Drop the redundant check constraint

**Safe unique constraints:**

1. `CREATE UNIQUE INDEX CONCURRENTLY` (non-blocking)
2. `ALTER TABLE ADD CONSTRAINT ... USING INDEX` (instant)

**Indexes:**

- Created using `CONCURRENTLY` outside of a transaction where possible

**Expand/Contract column migrations:**

1. `schema-flow run` adds the new column and installs a guarded dual-write trigger. State recorded in `_smplcty_schema_flow.expand_state`. **Fast — no row scan.**
2. `schema-flow backfill` drains pending backfills out-of-band. Idempotent and resumable; safe to run multiple times, safe to kill and restart, safe to background with `nohup`/systemd/k8s. Each batch is one transaction and starts with the `--per-tx-sql` file, if configured.
3. Application switches to reading + writing the new column. Old writes to the old column stay in sync via the trigger (which is guarded so direct writes to the new column are preserved).
4. `schema-flow contract --allow-destructive` drops the old column and trigger. **Refuses** unless every row satisfies `new_col IS NOT DISTINCT FROM transform(old_col)`. Bypass with `--force --i-understand-data-loss`.
5. The `expand:` block (and the old column entry) is removed from YAML. The next `run` is a no-op. This may also happen before `contract`: until it finishes, `run` holds back a drop of either column, even with `--allow-destructive`.

`nullable: false` on the new column is held back while `backfill` still has rows to fill, and applied by the first `run` after that.

If `reverse` is defined, the dual-write trigger also copies new → old, supporting bidirectional reads during the transition.

The same invariant — `new IS DISTINCT FROM transform(old)` — gates the trigger, the backfill loop, and the contract check. It is null-safe, so nullable source columns and identity-transform renames behave correctly.

### 8.4 Intermediate State Recovery

If a migration is interrupted:

- Re-running picks up where it left off (file tracker knows which files were applied)
- Transactional phases either fully commit or fully roll back
- CONCURRENTLY operations that fail leave invalid indexes that can be detected and retried

---

## 9. Lint Rules

Static analysis applied to migration plans before execution:

| Rule                      | Severity | Description                                                          |
| ------------------------- | -------- | -------------------------------------------------------------------- |
| `set-not-null-direct`     | Warning  | Direct `SET NOT NULL` without the safe CHECK pattern                 |
| `add-column-with-default` | Warning  | Adding a column with a volatile default (may lock table on older PG) |
| `drop-column`             | Warning  | Dropping a column (data loss)                                        |
| `drop-table`              | Warning  | Dropping a table (data loss)                                         |
| `type-narrowing`          | Warning  | Narrowing a column type (potential data loss)                        |
| `type-change`             | Warning  | Changing column type (may require table rewrite)                     |
| `missing-fk-index`        | Info     | Foreign key column without an index (slow joins/cascades)            |
| `rename-detection`        | Info     | Detected possible rename (drop + add with same type)                 |

---

## 10. Drift Detection

The `drift` command performs a **read-only** comparison of YAML definitions against the live database. System and extension-owned objects are excluded from drift detection — they are not user-managed and should never appear as `missing_in_yaml` drift items.

### Drift Report Structure

```typescript
interface DriftReport {
  items: DriftItem[];
  summary: { total: number; byType: Record<string, number> };
}

interface DriftItem {
  type:
    | 'table'
    | 'column'
    | 'index'
    | 'constraint'
    | 'enum'
    | 'function'
    | 'view'
    | 'materialized_view'
    | 'role'
    | 'grant'
    | 'trigger'
    | 'policy'
    | 'comment'
    | 'seed';
  object: string; // e.g., "users.email"
  status: 'missing_in_db' | 'missing_in_yaml' | 'different';
  expected?: string; // YAML value
  actual?: string; // DB value
  detail?: string; // Human-readable description
}
```

### What's Compared

- **Tables**: existence, columns (name, type, default, nullability, generated expressions)
- **Indexes**: existence, columns (with optional per-column ASC/DESC and NULLS FIRST/LAST), uniqueness, method, partial conditions (WHERE), covering columns (INCLUDE), opclass
- **Constraints**: checks (expression), foreign keys (single- and multi-column, actions, deferrable, initially_deferred), unique constraints, exclusion constraints (method, elements, partial WHERE)
- **Enums**: existence, values (order matters)
- **Functions**: existence, body, args, return type, security, volatility, parallel, strict, leakproof, cost, rows, set params
- **Views**: existence, query, options, triggers
- **Materialized views**: existence, query
- **Roles**: existence, all attributes (login, superuser, createdb, createrole, inherit, bypassrls, replication, connection_limit), group memberships
- **Grants**: table-level, column-level, sequence, function, with_grant_option
- **Triggers**: existence, timing, events, for_each, when, function
- **RLS policies**: existence, for, to, using, check, permissive
- **Comments**: all object types (tables, columns, indexes, constraints, triggers, policies, functions, views, roles, enums, materialized views)
- **Seeds**: row existence, column values

### Drift --apply

When `--apply` is passed, drift detection generates a migration plan to fix all detected differences and executes it. Destructive fixes (dropping extra objects) require `--allow-destructive`.

---

## 11. Secondary Features

### 11.1 Scaffold / Generate

`schema-flow generate` introspects an existing database and produces YAML files:

- Generates one YAML file per table, enum, function, view, role
- **Excludes system and extension objects** — objects owned by PostgreSQL extensions (e.g. functions from `uuid-ossp`, `pgcrypto`) or system roles (`postgres` superuser) must be filtered out; only user-defined objects are scaffolded
- `--seeds <table1>,<table2>` flag: also generates seed data from specified tables
- `--output-dir` flag: target directory (defaults to `./schema`)
- Useful for bootstrapping schema-flow on an existing project

`schema-flow init` creates the standard directory structure.

`schema-flow new pre|post|mixin --name <name>` creates timestamped templates.

### 11.2 Rollback

- Before each migration run, a `MigrationSnapshot` is captured automatically
- `schema-flow down` computes reverse operations from the latest snapshot and applies them
- Reverse operations:
  - `create_table` → `DROP TABLE`
  - `add_column` → `DROP COLUMN`
  - `add_index` → `DROP INDEX`
  - `add_foreign_key` / `add_foreign_key_not_valid` → `DROP CONSTRAINT`
  - `add_check` / `add_check_not_valid` → `DROP CONSTRAINT`
  - `add_unique_constraint` → `DROP CONSTRAINT`
  - `add_exclusion_constraint` → `DROP CONSTRAINT`
  - `create_enum` → `DROP TYPE`
  - `create_function` → `DROP FUNCTION`
  - `create_trigger` → `DROP TRIGGER`
  - `drop_trigger` → `CREATE TRIGGER`
  - `create_policy` → `DROP POLICY`
  - `drop_policy` → `CREATE POLICY`
  - `create_view` → `DROP VIEW`
  - `create_materialized_view` → `DROP MATERIALIZED VIEW`
  - `enable_rls` → `DISABLE RLS`
  - `create_extension` → `DROP EXTENSION`
  - `create_role` → `DROP ROLE`
  - `grant_*` → `REVOKE`
- Irreversible operations (e.g., `alter_column`, `add_enum_value`) are skipped
- Snapshots stored in `_smplcty_schema_flow.snapshots`

### 11.3 Expand/Contract

Zero-downtime column migrations for type changes, renames, or transforms:

1. **Expand** — Define `expand` on a column in YAML:
   ```yaml
   - name: email_lower
     type: text
     expand:
       from: email
       transform: 'lower(email)'
       reverse: 'email_lower' # Optional: bidirectional dual-write
       batch_size: 5000 # Optional: backfill batch size (default 1000)
   ```
2. `schema-flow run` adds the new column, installs a guarded dual-write trigger, and records state — no row scan, no lock contention.
3. `schema-flow backfill` drains pending backfills out-of-band. Sequential by default; opt-in parallelism via `--concurrency N`. Filter with `--table <name>` or `--column <table.col>`. Resumable: safe to kill and restart, safe to background via `nohup` / systemd / k8s.
4. Application switches to using the new column. Old writes to the source column stay mirrored.
5. `schema-flow contract --allow-destructive` drops the old column and the dual-write trigger. Refuses unless every row satisfies the expand invariant; bypass with `--force --i-understand-data-loss`.

State tracked in `_smplcty_schema_flow.expand_state`. `expand-status` shows in-progress migrations along with the per-state row count still pending backfill.

**Zero-downtime rename** is the canonical use of identity transform: `transform: <from>` with `reverse: <new>`. The trigger mirrors writes both ways, the backfill copies existing rows, and contract drops the old column once everything matches. The `IS DISTINCT FROM` invariant makes nullable source columns work correctly. See README "Zero-downtime column rename" for the full operator recipe.

### 11.4 SQL Generation

`schema-flow sql --output migration.sql` renders the migration plan as a standalone SQL file:

- Proper transaction grouping (transactional DDL wrapped in `BEGIN/COMMIT`)
- CONCURRENTLY operations outside transactions
- Comments indicating phase and operation type
- Blocked operations shown as comments (when not using `--allow-destructive`)
- Suitable for review, manual execution, or audit

### 11.5 ERD Generation

`schema-flow erd --output schema.mmd` generates a Mermaid ER diagram:

- Tables with column names, types, PK/FK markers, and comments
- Foreign key relationships as edges with correct cardinality
  - One-to-many (default)
  - Zero-or-many (nullable FK)
  - One-to-one (FK with unique constraint)
- Supports composite primary keys
- Suitable for embedding in documentation

### 11.6 Pre-migration Checks

Tables can define `prechecks` — SQL queries that must pass before migration proceeds:

```yaml
prechecks:
  - name: no_orphaned_rows
    query: 'SELECT count(*) = 0 FROM child WHERE parent_id NOT IN (SELECT id FROM parent)'
    message: 'Orphaned rows exist — clean up before migration'
```

If any precheck query returns a falsy value, migration aborts with the provided message.

---

## 12. File Tracking

### History Table: `_smplcty_schema_flow.history`

The history table lives in the `_smplcty_schema_flow` internal schema, separate from user objects.

| Column       | Type          | Description                      |
| ------------ | ------------- | -------------------------------- |
| `file_path`  | `text` (PK)   | Relative path to the schema file |
| `file_hash`  | `text`        | SHA-256 hash of file contents    |
| `phase`      | `text`        | `pre` / `schema` / `post`        |
| `applied_at` | `timestamptz` | When the file was last applied   |

### Tracking Rules

All files — YAML and SQL — are tracked by SHA-256 hash. A file is re-run only when its content changes. There is no one-shot vs. repeatable distinction; everything is hash-tracked uniformly.

---

## 13. Public API

The package exports all core functionality for programmatic use from `@smplcty/schema-flow`:

### Core

| Export                                | Description                              |
| ------------------------------------- | ---------------------------------------- |
| `resolveConfig(opts?)`                | Resolve configuration from all sources   |
| `withClient(connStr, fn, opts?)`      | Execute function with a pooled PG client |
| `withTransaction(connStr, fn, opts?)` | Execute function within a transaction    |
| `closePool()`                         | Shut down the connection pool            |
| `testConnection(connStr)`             | Verify database connectivity             |

### Pipeline

| Export                        | Description                              |
| ----------------------------- | ---------------------------------------- |
| `discoverSchemaFiles(config)` | Find all YAML/SQL files                  |
| `parseTableFile(path)`        | Parse a table YAML file                  |
| `parseFunctionFile(path)`     | Parse a function YAML file               |
| `parseEnumFile(path)`         | Parse an enum YAML file                  |
| `parseViewFile(path)`         | Parse a view YAML file                   |
| `parseRoleFile(path)`         | Parse a role YAML file                   |
| `buildPlan(config)`           | Run discover → parse → introspect → plan |
| `runAll(config)`              | Run full migration                       |
| `runPre(config)`              | Run pre-scripts only                     |
| `runMigrate(config)`          | Run schema migration only                |
| `runPost(config)`             | Run post-scripts only                    |
| `runValidate(config)`         | Validate plan in rollback transaction    |
| `runBaseline(config)`         | Record current state as baseline         |

### Introspection

| Export                                         | Description                    |
| ---------------------------------------------- | ------------------------------ |
| `introspectTable(client, table, schema)`       | Read table structure from DB   |
| `getExistingTables(client, schema)`            | List all tables                |
| `getExistingEnums(client, schema)`             | List all enum types and values |
| `getExistingFunctions(client, schema)`         | List all functions             |
| `getExistingViews(client, schema)`             | List all views                 |
| `getExistingMaterializedViews(client, schema)` | List all materialized views    |
| `getExistingRoles(client)`                     | List all roles with attributes |

### Analysis

| Export                | Description                            |
| --------------------- | -------------------------------------- |
| `detectDrift(config)` | Compare YAML to DB; return DriftReport |
| `lintPlan(plan)`      | Run lint rules on a migration plan     |

### Rollback & Expand

| Export                           | Description                       |
| -------------------------------- | --------------------------------- |
| `computeRollback(snapshot)`      | Generate reverse operations       |
| `runDown(config)`                | Execute rollback                  |
| `ensureSnapshotsTable(client)`   | Create snapshots table            |
| `saveSnapshot(client, snapshot)` | Save a migration snapshot         |
| `getLatestSnapshot(client)`      | Get most recent snapshot          |
| `listSnapshots(client)`          | List all snapshots                |
| `deleteSnapshot(client, id)`     | Delete a snapshot                 |
| `ensureExpandStateTable(client)` | Create expand state table         |
| `planExpandColumn(...)`          | Plan an expand/contract migration |
| `runBackfill(opts)`              | Backfill expanded column          |
| `runContract(opts)`              | Complete contract phase           |
| `getExpandStatus(client)`        | List in-progress expand/contract  |

### Generation

| Export                           | Description                        |
| -------------------------------- | ---------------------------------- |
| `generateFromDb(config)`         | Generate YAML from existing DB     |
| `generateSql(plan, opts?)`       | Render plan as SQL string          |
| `generateSqlFile(plan, output)`  | Render plan as .sql file           |
| `formatMigrationSql(operations)` | Format operations as SQL string    |
| `generateErd(tables)`            | Generate Mermaid ER diagram        |
| `scaffoldInit(dir)`              | Create project directory structure |
| `scaffoldPre(dir, name)`         | Create pre-script template         |
| `scaffoldPost(dir, name)`        | Create post-script template        |
| `scaffoldMixin(dir, name)`       | Create mixin template              |

### Executor

| Export                                   | Description                                   |
| ---------------------------------------- | --------------------------------------------- |
| `execute(opts)`                          | Run planned operations                        |
| `acquireAdvisoryLock(client)`            | Acquire migration lock                        |
| `releaseAdvisoryLock(client)`            | Release migration lock                        |
| `detectInvalidIndexes(client, schema)`   | Find invalid indexes from failed CONCURRENTLY |
| `reindexInvalid(client, schema, logger)` | Reindex invalid indexes                       |

### Testing (`@smplcty/schema-flow/testing`)

| Export                    | Description                          |
| ------------------------- | ------------------------------------ |
| `useTestProject(t)`       | Create isolated PG schema for a test |
| `writeSchema(dir, files)` | Write YAML files to a temp directory |

### Types

All schema types are exported: `TableSchema`, `ColumnDef`, `IndexDef`, `IndexKey`, `IndexColumn`, `CheckDef`, `UniqueConstraintDef`, `ExclusionConstraintDef`, `ExclusionConstraintElement`, `TriggerDef`, `PolicyDef`, `MixinSchema`, `FunctionSchema`, `FunctionArg`, `EnumSchema`, `ExtensionsSchema`, `ViewSchema`, `MaterializedViewSchema`, `RoleSchema`, `GrantDef`, `FunctionGrantDef`, `PrecheckDef`, `SeedRow`, `ExpandDef`, `Operation`, `OperationType`, `PlanResult`, `PlanOptions`, `DesiredState`, `ActualState`, `DriftReport`, `DriftItem`, `DriftItemType`, `DriftStatus`, `LintResult`, `LintWarning`, `LintSeverity`, `MigrationSnapshot`, `RollbackResult`, `ExpandState`, `BackfillOptions`, `BackfillResult`, `ContractOptions`, `ContractResult`, `ExecuteOptions`, `ExecuteResult`, `InvalidIndex`, `GenerateInput`, `GeneratedFile`, `GenerateSqlOptions`, `SimplicitySchemaConfig`, `ConfigOverrides`, `Logger`, `LoggerOptions`, `LogLevel`, `ClientOptions`, `Phase`, `SchemaFile`, `DiscoveredFiles`, `SchemaKind`, `ParsedSchema`, `PipelineOptions`, `StatusResult`, `BaselineResult`, `ForeignKeyAction`, `IndexMethod`, `IndexOrder`, `IndexNulls`, `FunctionSecurity`, `FunctionVolatility`, `FunctionParallel`, `FunctionArgMode`, `TriggerTiming`, `TriggerEvent`, `TriggerForEach`, `PolicyCommand`, `SchemaGrant`

---

## 14. Testing Requirements

- **Real PostgreSQL only** — Never mock the database; all tests run against real PG instances
- **Testcontainers** — `vitest.global-setup.ts` starts an ephemeral `postgres:17` container for the test run (Ryuk reaps it even on a hard crash). The only prerequisite is a reachable Docker daemon; there is no `docker-compose.yml` and no `.env` to manage. Never assume a locally-installed PostgreSQL server.
- **Connection** — The harness exposes the container as `DATABASE_URL`; tests read it from the environment and never hard-code a connection string.
- **Isolation** — Each test file gets its own throwaway database (`vitest.setup.ts`) so files run in parallel safely; within a file, `useTestProject` provisions a unique PostgreSQL schema per test, cleaned up afterward
- **Pattern** — Tests write YAML to temp directories, run the pipeline, then query PG to verify results
- **Framework** — Vitest
- **Coverage** — Every feature (migration, drift, lint, rollback, expand, scaffold, ERD, SQL generation) must have integration tests

---

## 15. Non-Goals

- Support for databases other than PostgreSQL
- GUI or web interface
- Multi-database orchestration
- Automatic migration scheduling / cron
