# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.26.7] - 2026-12-31

### Fixed

- `run` no longer fails on an `expand` column declared `nullable: false` before
  its rows are backfilled. It holds `NOT NULL` back with a warning, and the
  first `run` after `backfill` applies it.
- SQL generated for a plan now comments out every line of a held-back
  operation. Before, only the first line of a multi-line one was commented out,
  so running the file applied the rest.

## [0.26.6] - 2026-12-31

### Changed

- `run` now refuses an `expand` when the sync depends on a default that can
  differ on every call, such as `gen_random_uuid()` or a sequence. The sync
  trigger cannot recognize such a value, so the two columns would drift apart.
  The error says what to do first. Databases where the expand is already in
  place are not affected; creating a new database from the same schema is
  refused.

### Fixed

- An `expand` now keeps both columns in sync on insert when either has a
  `default:`. Before, a new row got the default in one column and the real value
  in the other, and `backfill` could then replace the real value with the
  default. An expand that is already in place keeps its old trigger.
- The sync trigger now finds types and functions on the migration's
  `search_path`, whatever path the application writing the row uses.
- When `contract` refuses because rows differ, it now warns that `backfill` can
  overwrite newer values even when the expand has a `reverse`.

## [0.26.5] - 2026-12-31

### Fixed

- `contract` no longer tells you to run `backfill` without warning that it can
  lose data. If the app has already switched to the new column and the expand
  has no `reverse`, `backfill` overwrites the newer values with ones computed
  from the old column. The message and `contract --help` now say to compare the
  columns first. The documented column rename left out `reverse`, which led
  straight to this; it now includes it.
- `backfill` now runs the `--per-tx-sql` file at the start of every batch, as
  `run` does. Without it, `backfill` failed on any table whose audit trigger
  needs an actor.
- `run` no longer drops a column whose expand has not been contracted, even with
  `--allow-destructive` or `--stage after-deploy`. The drop left the sync
  trigger behind, and every write to the table then failed. The drop is now
  reported as blocked, with what to do next. This also means the old column can
  leave the YAML before `contract` runs.

## [0.26.4] - 2026-12-30

### Security

- `glob` now has a minimum of 15.0.20, so an install can no longer resolve to a
  version affected by GHSA-ph72-6qx5-m2gq (`glob`) or GHSA-p9q2-3w37-w9wr
  (`minimatch`, which `glob` brings in). Upgrading clears both advisories from
  `pnpm audit`. schema-flow never used the `glob` option the first one is about,
  and how it finds schema files is unchanged.

## [0.26.3] - 2026-12-14

### Fixed

- Narrowing a table grant so a role no longer has `INSERT`, `UPDATE` or `ALL`,
  or removing the grant, now revokes the role's privileges on the table's
  serial-column sequences. Before, the sequence grant stayed in place and the
  next plan was empty, so nothing reported it. The revoke is destructive and
  applies in the after-deploy stage. A role that still has another grant block
  calling for the sequence keeps it. As with table grants, sequence privileges
  that no declared grant accounts for are revoked, including those held by
  roles the schema doesn't name.
- `drift` no longer reports a single-column unique constraint twice, as both
  missing from the database and missing from the schema, when the schema
  declares it under `indexes:` with `as_constraint: true` and the database
  already has it under that name. A unique constraint now reads the same
  whether the schema declares it on the column or under `indexes:`. `drift`
  also now reports a column-level `unique: true` whose constraint the database
  holds under a name other than the default. A missing or undeclared unique
  constraint is reported under its constraint name.
- Changing only the name of a single-column unique constraint now renames it in
  place. Before, a renamed `unique_name` was never applied at all. A rename
  under `indexes:` built a second constraint and held back dropping the old
  one, which left the column with two. `plan` and `drift` now treat a
  single-column unique the same whether the schema declares it on the column or
  under `indexes:`.
- Changing a function's return type now applies without `--allow-destructive`
  (and in `--stage before-deploy`). Before, the run held the change back, left
  the old function in place and reported nothing wrong, so code expecting the
  new return type failed against the database. The function is dropped and
  re-created in the same run, and the policies and views that depend on it are
  rebuilt. The change is still held back when the drop would remove a view or
  policy that the schema does not declare. In that case the run now says the
  function kept its old return type and names the object in the way.
- Policies that depend on a function and are declared in the schema are now
  recognized as declared. Before, re-creating the function warned that each of
  them would be lost, even though the run rebuilt them.
- `drift --apply` now rebuilds the policies and views that a function re-create
  removes, the same way a migration does.

## [0.26.2] - 2026-12-14

### Changed

- Now depends on `glob` 15 (previously 14), which finds migration files about a
  third faster. Nothing changes in how files are matched. Development tooling
  and the documentation site are updated to current versions.

## [0.26.1] - 2026-11-04

### Fixed

- **schema-flow now honors `connect_timeout` and `PGCONNECT_TIMEOUT`.** The
  connection check every database command runs first gave up after 5 seconds
  whatever you set, so a database slow to answer (one resuming from a
  pause takes 20–35 seconds) failed with "Could not connect to database". Set
  `?connect_timeout=60` on the URL, or `PGCONNECT_TIMEOUT=60`, and both the
  check and the connection pool wait that long. With neither set, the check
  still gives up after 5 seconds.

## [0.26.0] - 2026-10-31

### Added

- **`seeds_authoritative: true`** makes a table's YAML own its seeded rows.
  Every apply also updates an existing row's seeded columns to the YAML
  values, so an edit to a reference table's seed (a renamed event type, a
  corrected description) reaches databases that already have the row.
  Columns the YAML doesn't seed are left alone, rows that already match are
  not touched, and nothing is deleted. The table's seed rows need a primary
  or unique key, or the plan fails. Seeds stay insert-only by default, so
  values people edit after seeding are never reverted. On an audited table,
  an update needs an actor for the seed transaction (for example a
  `perTxSqlPath` hook that looks up your migration user); without one the
  error says so, instead of a bare `NOT NULL` violation.

### Fixed

- A seed edit that an insert-only table won't apply is no longer silent.
  `plan` and `run` warn once per seeded value the database holds
  differently, naming the table, key and column, and `drift` reports each
  one by key and column, where before it said only "Seed data differs".
- The README no longer says seeds both "upsert" and are "insert-only".
- The destructive-protection docs now list every operation the planner holds
  back: removing a table or column grant, removing a role from a group, and
  turning off `FORCE ROW LEVEL SECURITY` were blocked but missing. These are
  also what `--stage before-deploy` leaves for the after-deploy run. A test
  now keeps the list matched to the planner.

## [0.25.0] - 2026-10-31

### Changed

- `bootstrapSession` settings now apply to every seed, not only to seeds of
  `bootstrap: true` tables. Seeds run during a migration with no request actor,
  so an audit trigger that refuses actor-less writes (such as
  `@smplcty/schema-std` 0.1's `audit_stamp`) used to make any seeded audited
  table fail with no way to opt out: those tables can't be bootstrap tables,
  because their trigger function doesn't exist yet when the bootstrap phase
  runs. Setting `bootstrapSession: { app.audit_lenient: true }` now lets their
  seeds through. Schema changes, pre/post scripts and the tighten phase still
  never see these settings, and `smplcty.bootstrap` is still set only during
  the bootstrap phase. If you set `bootstrapSession` today, check that its
  values are also what you want for ordinary seeds.

### Security

- Upgraded the `glob` dependency to 14, which fixes a moderate advisory
  ([GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4))
  where a canceled schema-file scan could keep walking the filesystem, plus a
  denial-of-service advisory in its `minimatch` dependency
  ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)).
  Installing schema-flow no longer pulls either vulnerable version into your
  project.

## [0.24.0] - 2026-10-19

### Added

- **`--stage before-deploy` / `--stage after-deploy`** split a release around
  the deploy. Run `before-deploy` before the new code goes out: it applies
  additive changes and the scripts outside `destructive/`, and never applies a
  destructive change, even with `--allow-destructive`. Run `after-deploy` once
  every service is deployed and checked: it applies the destructive changes and
  `destructive/` scripts, plus anything else still pending. Held-back changes
  say they wait for `--stage after-deploy`, and `--json` results carry the
  `stage`. Without `--stage`, nothing changes.

### Changed

- The summary line for held-back destructive scripts now reads
  `(use --allow-destructive to allow)`, matching the per-script warning.

## [0.23.0] - 2026-10-19

### Added

- **`schema-flow sql --transaction`** wraps the generated statements in
  `BEGIN;` / `COMMIT;`. `CONCURRENTLY` operations stay outside the transaction.

### Changed

- **`schema-flow sql` now shows blocked operations.** Destructive operations
  held back for want of `--allow-destructive` are appended at the end of the
  file as commented-out SQL, under `-- BLOCKED (destructive)`, so the file
  shows what is being held back. Before, they were left out without a trace.
  Library callers of `generateSql` get the same default and can pass
  `includeBlocked: false` to leave them out.

## [0.22.1] - 2026-10-19

### Fixed

- **`plan --json` and `run --json` now list blocked operations.** Destructive
  operations held back for want of `--allow-destructive` appear in a new
  `blockedOperations` field, next to `blockedScripts`. Before, they were only
  printed as warnings, so a script reading the JSON could not tell what was
  being held back. `drift --apply --json` includes them too.

## [0.22.0] - 2026-10-19

### Added

- **Pre/post scripts can be marked destructive.** Put a script in
  `pre/destructive/` or `post/destructive/` and it waits for
  `--allow-destructive`, the same as a dropped column. Without the flag the
  rest of the migration runs, the script is reported as held back (in `run`
  and `plan` output, and as `blockedScripts` in `plan --json`), and it stays
  pending until a run with the flag applies it. Scripts sort by full path, so
  with timestamp names, destructive scripts run after the phase's other scripts.
  Existing scripts are unaffected.

## [0.21.1] - 2026-10-12

### Fixed

- **Changing an index's definition no longer leaves the table without it.**
  schema-flow now builds the new index first, swaps it in under the same name,
  and only then drops the old one. Before, it dropped the old index first, so
  if the new one could not be built (for example, a unique index over data
  that already has duplicates), the table was left with no working index at
  all. Now a failed change leaves the old index in place, the run fails, and
  the error names the duplicated key. Because nothing can be lost, changing a
  plain index no longer needs `--allow-destructive`. Indexes declared with
  `as_constraint: true` still do.
- **A broken (invalid) index under a declared name is now rebuilt.** An
  interrupted or failed concurrent index build leaves an index that exists but
  enforces nothing. `plan` and `run` used to count it as present and report
  `0 operations`. Now they rebuild it, and `drift` reports it.

## [0.21.0] - 2026-10-06

### Changed

- **Node.js 22 or newer is now required.** Node.js 20 stopped receiving
  security updates in April 2026. schema-flow is tested on Node.js 22 and 24.

## [0.20.0] - 2026-10-06

### Changed

- **Objects schema-flow should never drop are now declared in the table's
  YAML.** List name patterns under `unmanaged:`, for example
  `unmanaged: { indexes: ['tenant*_cf_*'] }`. The application that creates
  those objects no longer has to mark each one, and every other undeclared
  object on the table is still cleaned up. Patterns cover `indexes` (including
  unique constraints), `checks`, `exclusion_constraints`, `triggers` and
  `policies`.

### Removed

- **The `schema-flow:unmanaged` comment marker from 0.19.0.** A comment no
  longer protects an object. Use an `unmanaged:` pattern in the table's YAML
  instead.

## [0.19.0] - 2026-10-05

### Added

- **Mark objects schema-flow should never drop.** An index, constraint,
  trigger or policy that your application adds to a managed table is no longer
  dropped by `run --allow-destructive` if its comment starts with
  `schema-flow:unmanaged`, for example
  `COMMENT ON INDEX tenant298_cf_fiscal_quarters IS 'schema-flow:unmanaged'`.
  Before, one routine destructive run removed every such index without an
  error. Marked objects are counted in `plan` and `run` output, named with
  `--verbose`, left out of `drift`, and not written into YAML by `generate`.
  For tables, views or functions schema-flow shouldn't manage, use a Postgres
  schema it doesn't target.
- **Declare a table's storage parameters in its YAML.** Autovacuum settings,
  `fillfactor` and their `toast.` variants go under a `storage:` key. `plan`
  shows the change, `run` applies it with `ALTER TABLE … SET (…)` (safe on a
  live table), and `drift` reports values changed by hand. Having the key
  means schema-flow manages all of that table's storage parameters: one you
  remove from the YAML is reset, and `storage: {}` resets them all. Tables
  without the key are never touched. `generate` now writes a table's existing
  storage parameters into its YAML.
- **`plan` and `status` now show which pre- and post-scripts will run, and
  why.** These scripts change data, not schema, so a plan that only listed
  schema changes could look harmless while a large backfill waited behind it.
  - `plan` marks each script it would run as "never applied" or "changed since
    applied". It also prints a count for each phase that has scripts, such as
    `Post-scripts: 2 would run, 19 already applied`. This replaces the single
    "Skipped (unchanged)" total. A changed script runs again, so this is the
    place to catch one that isn't safe to repeat.
  - `status` breaks applied files down by phase and lists each file a run
    would apply, with the reason.
  - `--json` output for both includes the same detail.

### Fixed

- **A column type change that could quietly alter data now needs
  `--allow-destructive`.** Some casts succeed on every row but change what is
  stored: `timestamptz` → `date` (the day depends on the session time zone, so
  two people running the same migration can get different dates), `numeric` →
  `integer` (rounds), and `text` → `varchar(5)` (cuts values short). These
  changes used to run without a prompt. Now they are blocked unless you pass
  `--allow-destructive` or set `using:` on the column to say how to convert,
  for example `using: "(closed_at AT TIME ZONE 'UTC')::date"`. Casts that fail
  loudly on bad values, such as `text` → `integer`, are unchanged.
- **A blocked index or constraint change is no longer reported as applied.**
  Changing an existing index, unique constraint or exclusion constraint means
  dropping and re-creating it. Without `--allow-destructive` the drop was
  blocked, but the re-create was still printed as "Added …" and counted as
  executed, even though it did nothing and the old definition stayed. Now both
  halves are listed as blocked and nothing is reported as added.
- **Primary keys on existing tables now follow the YAML.** Changing
  `primary_key` used to do nothing to a table that already existed. Worse,
  dropping a column that was part of the key silently removed the key, and the
  plan still reported `0 blocked`. The table was left with no primary key, and
  `INSERT … ON CONFLICT` on it failed later. `plan` now shows the change, and
  `run` makes it:
  - It adds a key that is missing.
  - It replaces a key whose columns changed. This is a single statement, so
    the old key stays until the new one is built.
  - It renames a key whose `primary_key_name` changed.
  - It drops a key the YAML no longer declares.

  Adding or replacing a key runs after post-scripts, so a post-script can
  backfill a new key column first. Replacing or dropping a key needs
  `--allow-destructive`. A column that leaves the key gets the nullability its
  YAML declares. `drift` now also reports single-column primary key
  differences.

- **`validate` no longer applies pending pre-scripts.** It is meant to change
  nothing, but it ran pre-scripts and committed them, so a pre-script tried out
  with `validate` was permanently applied and marked as done. Pre-scripts are
  now skipped, just like post-scripts.
- **A `run` plans once, after pre-scripts, while holding the migration lock.**
  Previously it also planned before pre-scripts, which caused three problems:
  - The "Blocked (destructive)" and CASCADE warnings could describe a plan that
    was then thrown away.
  - A seed row a pre-script deleted was not restored in the same run.
  - Two runs at once could both plan against the same starting state.

### Changed

- **`execute()` accepts a planning function as `operations`.** It is called
  once, under the advisory lock and after pre-scripts. Passing an array still
  works.

### Removed

- **The `replanAfterPreScripts` option of `execute()`.** Pass a function as
  `operations` instead.

## [0.18.5] - 2026-09-14

### Removed

- **`chalk` is no longer installed with schema-flow.** It was listed as a
  runtime dependency but never used, so installing the package pulled it in for
  nothing.

### Fixed

- **Upgrading no longer moves an application schema named `_simplicity`.** The
  legacy-schema upgrade used to rename any `_simplicity` schema to
  `_smplcty_schema_flow` on every run, so a database whose own tables lived in
  `_simplicity` had them silently relocated (and a fresh bootstrap that created
  `_simplicity` failed). Now only schema-flow's own legacy bookkeeping tables
  (`history`, `snapshots`, `expand_state`) are moved, and everything else in
  `_simplicity` stays where it is. If moving those tables leaves `_simplicity`
  empty, the leftover schema is dropped; an empty `_simplicity` that
  schema-flow did not empty is never removed. Each table that moves is
  reported, even when no logger is configured, and the spurious "both schemas
  exist — reconcile manually" warning is gone.
- The legacy dual-write trigger/function rename now matches the literal
  `_simplicity_dw_` prefix only, instead of any name that merely resembled it.

## [0.18.4] - 2026-07-08

### Fixed

- **`--allow-destructive` no longer drops a declared unique constraint as
  collateral.** A single-column unique constraint declared in a table's
  `indexes:` as `unique: true` + `as_constraint: true` was correctly treated as
  unchanged by a plain `plan`/`run`, but a `run --allow-destructive` (needed for
  any legitimate `DROP TABLE`/`DROP COLUMN`) silently scheduled that same
  constraint for removal — allowing duplicate rows afterward on a populated
  database. The additive and destructive planners now agree: a constraint
  declared in YAML is never classified as extraneous, regardless of run mode.

## [0.18.3] - 2026-07-07

### Added

- **Documented GiST interval / validity index support.** Tables that model
  history as `[valid_from, valid_to)` validity intervals can now be indexed for
  read-optimal point-in-time lookups declaratively: a `method: gist` index over
  a materialized `tstzrange` (via a `STORED` generated column) or an expression
  key, with a scalar `tenant_id` sharing the index through the `btree_gist`
  extension. Point-in-time reads switch from a btree range scan to the range
  containment operator (`state_range @> $T`). This shape already worked; it is
  now covered by end-to-end tests and documented in the README, including the
  guarantee that it re-applies as a no-op.

### Fixed

- **Run output now reads in true execution order.** Pre- and post-script lines
  were logged the instant each script ran, while the created tables, functions,
  and other schema changes were only printed in the summary afterward — so a
  `post/` script appeared _above_ the tables it depends on, and its
  `history.applied_at` timestamp landed earlier than theirs. This made it look
  like post-scripts run before the declarative apply. They don't (and never
  did): the ordering is `pre/` → apply → `post/` → NOT NULL tighten, and a
  failing post-script still aborts the run and stays out of `history` so a
  re-run retries it. Output and timestamps now reflect that real order, so the
  log and history no longer imply a phantom ordering bug.

## [0.18.2] - 2026-07-04

### Added

- **Pin `search_path` on `SECURITY DEFINER` functions.** The function `set:` map
  now round-trips `search_path` end-to-end, so definer functions can be hardened
  against the classic `search_path` shadowing attack declaratively. Pin a schema
  list (`set: { search_path: pg_catalog, public }`) or force fully-qualified
  resolution with an empty path (`set: { search_path: '' }`) — both apply and
  re-plan to a clean no-op. Pinning `search_path` on every `SECURITY DEFINER`
  function is now the documented recommendation.

### Fixed

- **A function `set: { search_path: … }` no longer drifts on a non-canonical
  spelling.** PostgreSQL normalizes a stored `search_path` — collapsing the space
  after each comma and folding unquoted schema names to lower case — so a
  declared `pg_catalog,public` (no space) or `MySchema` (unquoted) never matched
  the introspected value and was replaced on every run. `search_path` is now
  compared by its canonical schema list, and the whole `set` map is compared
  independent of key order, so an unchanged function reaches zero pending
  operations.
- **Function `set:` values now emit valid SQL.** An empty `search_path` used to
  emit a syntactically invalid `SET search_path =` (and never reconciled against
  the database), and scalar config values carrying a unit — e.g.
  `statement_timeout: '5s'` — emitted an unquoted `SET statement_timeout = 5s`
  that PostgreSQL rejects. schema-flow now quotes these correctly: `search_path`
  is written as a bare schema list or a quoted empty string, and every other GUC
  value is single-quoted.
- **Column type changes that need an explicit cast no longer fail.** Changing a
  column's `type` to one PostgreSQL can't implicitly cast from the current type
  (the classic case being `text` → `jsonb`, but also `text` → `integer`,
  `text` → an enum, and similar) produced a bare `ALTER COLUMN … TYPE …` with no
  `USING` clause, which PostgreSQL rejects with _"column cannot be cast
  automatically"_. schema-flow now emits `USING "<col>"::<newtype>` by default,
  which handles the common non-auto-castable pairs while staying a no-op for
  binary-coercible changes like `varchar` → `text`.

### Added

- **`using:` on a column** — supply a custom SQL cast expression for a `type`
  change, substituted into the `ALTER COLUMN … TYPE … USING <expr>` clause. Use
  it for conversions that need custom logic, e.g.
  `using: "NULLIF(format, '')::jsonb"` to treat empty strings as NULL. Ignored
  when the column type is unchanged.

## [0.18.1] - 2026-06-27

### Fixed

- **`drift` no longer reports false "different" seed data for tables seeded by a
  natural key.** When a table had a serial/bigserial primary key but its seed
  rows matched on a unique natural key (omitting the generated id), `drift`
  compared the declared rows against an empty set and flagged every such table as
  drifted — even though the rows were present and correct and `run`/apply handled
  them fine. Drift now resolves the seed match key exactly as the apply path does
  (primary key if the seed columns cover it, otherwise the best covered unique
  key), so a correctly seeded schema reports zero drift.

## [0.18.0] - 2026-06-27

### Fixed

- **`drift` no longer reports unrelated PostgreSQL roles as drift.** Roles are
  cluster-global — they exist across every database in the server, not just the
  one schema-flow manages — so `drift` was flagging every non-system role in the
  cluster (other applications' roles, human accounts, etc.) as "missing in YAML",
  even though `plan`/`run` never drops an undeclared role. Drift now only
  considers roles the schema actually references (declared roles, their group
  memberships, and grantees named by table/column grants, policies, and function
  grants), keeping the report aligned with what the planner manages.

### Changed

- **Migrations now apply as one transaction per table instead of one
  transaction for the entire diff.** A single transaction spanning the whole
  migration acquired `ACCESS EXCLUSIVE` on every table it touched and held all of
  those locks until the final commit — under live traffic it queued behind active
  writes and froze every affected table for the migration's duration, so large
  migrations effectively required a maintenance window. schema-flow now commits a
  separate, lock-guarded transaction per table: each holds its lock only
  momentarily, naturally-atomic pairs (e.g. drop-and-re-add of a foreign key)
  stay together, and the migration threads through live writers without
  downtime. This is the default and only behaviour — there is no flag to set.
  - Each per-table transaction runs with `lock_timeout` (`--lock-timeout`,
    default `5000`ms) and retries with exponential backoff on lock contention
    (`--max-retries`, default `3`); exhausting the retries fails the run with the
    contended table named.
  - Seeds continue to run together in their own atomic transaction.
  - Because tables commit independently, an interrupted migration leaves a valid
    partial schema rather than rolling everything back. Re-running recomputes the
    diff from live state and applies only what's left — recovery is a re-run, not
    manual repair. (`validate` still applies the whole diff in one transaction
    and rolls it back, since that all-or-nothing check is its purpose.)

## [0.17.0] - 2026-06-26

### Added

- **`run --allow-destructive` now drops functions that exist in the database but
  aren't declared in the schema.** Previously undeclared functions were reported
  by `drift` but never removed by `plan`/`run`, so stale helper functions
  lingered indefinitely. Extension-owned functions are never touched (they're
  excluded at introspection), and the `DROP` carries the function's argument-type
  signature so overloads are handled correctly. The drop is destructive (gated
  behind `--allow-destructive`) and is **not** `CASCADE` — if something still
  depends on the function it fails loudly rather than silently removing the
  dependent.

## [0.16.1] - 2026-06-26

### Fixed

- **A column-level `unique: true` added to an existing column is now applied.**
  Previously schema-flow created a column's unique constraint only when the whole
  table was first created — declaring `unique: true` on a pre-existing column (or
  adding a new `unique:` column to an existing table) was reported by `drift`
  forever but never reconciled by `plan`/`run`. It now emits the constraint via
  the same zero-downtime path as table-level unique indexes
  (`CREATE UNIQUE INDEX CONCURRENTLY` + `ADD CONSTRAINT … USING INDEX`); removing
  `unique:` drops it (gated behind `--allow-destructive`).

## [0.16.0] - 2026-06-26

### Added

- **Composite (multi-column) foreign keys.** A foreign key spanning more than one
  column can now be declared in a table-level `foreign_keys:` block using a
  local→referenced column `map` (so the two column lists can't fall out of
  alignment):

  ```yaml
  foreign_keys:
    - references: tenant_roles
      map: { tenant_id: t_id, role_id: r_id }
      on_delete: RESTRICT
  ```

  Single-column foreign keys continue to use column-level `references:`.
  schema-flow now introspects, diffs, reconciles (add / drop / referential-action
  change), and `generate`-round-trips composite keys end to end. Previously the
  introspector read only the first column of a composite key, so they were
  invisible to `drift`/`plan`.

- **Foreign-key referential actions are now reconciled.** Changing a foreign
  key's `on_delete`/`on_update` (or its target or deferrability) in the YAML is
  now applied — schema-flow drops and re-adds the constraint, since Postgres has
  no `ALTER` for it. Previously these were set only when a column was first
  created, so a drifted referential action was reported by `drift` forever but
  never fixed by `plan`/`run`. A referential-action change re-adds immediately
  and is not destructive; removing a foreign key entirely is still gated behind
  `--allow-destructive`.
- **Serial sequence widths are now reconciled.** A `bigserial`/`smallserial`
  column whose backing sequence no longer matches its declared width — e.g. a
  `bigint` column left with an `integer` sequence after an in-place
  `ALTER COLUMN … TYPE bigint`, which silently caps inserts at ~2.1 billion — is
  now detected by `drift` and corrected by `plan`/`run` with `ALTER SEQUENCE …
AS bigint`. The column type alone reads as converged, so this was previously
  invisible to both commands.

### Fixed

- **Policies, checks, and partial indexes that reference a `bigserial` or
  `smallserial` primary key no longer drop and recreate on every run.** When an
  expression passed such a column to a function expecting `bigint` (e.g. an RLS
  policy `using: in_tenant(tenant_id)`), schema-flow's expression normalizer
  treated the column as `integer` and baked a spurious `(tenant_id)::bigint`
  widening cast into the comparison form — which never matched the real,
  cast-free expression in the database, so the object was rewritten on every
  `plan`/`run`. The normalizer now gives serial columns their true width
  (`bigserial` → `bigint`, `smallserial` → `smallint`), so these expressions
  converge to a clean no-op.

## [0.15.3] - 2026-06-25

### Fixed

- **`drift` no longer reports false differences that `plan` ignores.** On a
  converged database `drift` could flag hundreds of items as different while
  `plan` correctly saw the schema as clean — type aliases (`timestamptz` vs
  `timestamp with time zone`, `varchar(50)` vs `character varying(50)`), check
  constraints PostgreSQL rewrites (`x IN (...)` → `x = ANY (ARRAY[...])`),
  column defaults (`'human'` → `'human'::text`), partial-index `WHERE` clauses,
  primary-key columns (implicitly `NOT NULL`), and policy roles (`PUBLIC` vs
  `public`). `drift`, `lint`, and `sql` now apply exactly the same expression
  normalization as `plan`, so a schema `plan` treats as converged reports no
  drift.

## [0.15.2] - 2026-06-24

### Added

- **Documentation for partitioned tables.** The docs site now has a Partitioned
  tables page covering `partition_by`, declaring foreign keys and indexes on a
  partitioned parent, and rolling pg_partman maintenance (`partitions:` and the
  database-global `partition_maintenance` schedule). The Extensions page documents
  the `{ name, schema }` form for pinning an extension's install schema, and the
  zero-downtime page now notes the partitioned-parent exceptions for foreign keys
  and indexes.

## [0.15.1] - 2026-06-24

### Fixed

- **Partitioned tables can now declare foreign keys and indexes directly.** A
  table with a `partition_by` block that also lists `references:` (a foreign key)
  or `indexes:` no longer fails to apply. PostgreSQL rejects the `NOT VALID`
  foreign keys and `CREATE INDEX CONCURRENTLY` that schema-flow emits for
  ordinary tables, so on a partitioned parent these are now emitted as an
  immediately-validated foreign key and a plain `CREATE INDEX` — both of which
  Postgres propagates to every partition automatically. The previous workaround
  of moving these into a `post/` SQL file is no longer needed.

## [0.15.0] - 2026-06-24

### Added

- **`drift` now reports partition-maintenance drift.** The read-only `drift`
  command flags when a partitioned table's pg_partman window/retention or the
  pg_cron maintenance schedule no longer matches the YAML (previously only `run`
  would reconcile these). `drift --apply` corrects them.
- **pg_partman config is now introspected and diffed.** schema-flow reads back a
  partitioned table's pg_partman `part_config` and the pg_cron maintenance job,
  so re-running against an already-configured database is a clean no-op (the
  partition-maintenance steps are only emitted when the live window, retention,
  or schedule actually differs). `schema-flow generate` also round-trips the
  `partitions:` block from an existing pg_partman-managed table.
- **Rolling-partition maintenance via pg_partman.** A partitioned table can add a
  `partitions:` block (`granularity`, a `[history, future]` `window`, `default`,
  `retention_keep_table`) and schema-flow registers it with pg_partman and
  reconciles its retention/premake on every run — retiring the hand-written cron
  script. The maintenance cadence is declared once, database-wide, via
  `partition_maintenance: { schedule }` in `extensions:` and emitted as a single
  pg_cron job (only when `pg_cron` is declared). schema-flow validates that
  `pg_partman` (with an explicit schema) and, if scheduling, `pg_cron` are
  declared, so a missing extension is a clear plan-time error.
- **Pin an extension's install schema.** Entries under `extensions:` now accept a
  `{ name, schema }` object in addition to a bare name, emitting
  `CREATE EXTENSION IF NOT EXISTS "name" SCHEMA "schema"`. Useful for extensions
  that conventionally live in a dedicated schema (e.g. `pg_partman` in
  `partman`).
- **Declarative partitioned tables.** A table can now declare `partition_by`
  (`strategy: range | list | hash` plus the partition-key columns), and
  schema-flow emits `CREATE TABLE … PARTITION BY …`. Partitioned parents are
  treated as first-class — their columns, primary key, indexes, RLS, grants, and
  comment are diffed and reconciled like any other table. Child partitions
  created out-of-band (e.g. by `pg_partman` + `pg_cron`) are ignored during
  introspection, so re-runs converge to a clean no-op instead of trying to drop
  them. Changing a table's partitioning in place is rejected at plan time
  (PostgreSQL has no `ALTER` for it). `schema-flow generate` round-trips
  `partition_by` back to YAML.

## [0.14.0] - 2026-06-19

### Added

- A function whose **return type** changes (e.g. `integer` → `bigint`, or a
  changed `TABLE(...)`/`OUT` column) is now applied with a `DROP FUNCTION …
CASCADE` + `CREATE` instead of failing with `cannot change return type of
existing function`. The drop is gated behind `--allow-destructive` (the
  CASCADE removes dependent policies/views); without the flag the change is
  reported as blocked rather than attempting a create that can't succeed.
- After a CASCADE drop, schema-flow runs a **post-apply convergence pass**: it
  re-plans against the live database, recreates declared policies/views the
  CASCADE removed, and warns if anything is still pending — so a single `run`
  converges instead of silently leaving the schema short of the declared state.
- Before a `DROP FUNCTION … CASCADE`, schema-flow now lists the dependents it
  will drop and **warns about any not declared in the schema** (an ad-hoc view
  or policy a consumer created), so they aren't removed silently.

### Fixed

- A declared **partial unique index** (`unique: true` + `where:`) whose name
  matches an existing plain `UNIQUE` constraint is now built correctly. Before,
  schema-flow emitted a `CREATE … IF NOT EXISTS` that silently did nothing
  (the name was already taken by the constraint), logged "Added index", and
  never converged — the partial predicate was never applied. It now drops the
  conflicting constraint and creates the partial index (gated behind
  `--allow-destructive`); without the flag the change is reported as blocked
  instead of a create that does nothing.
- Functions whose signature uses a type **alias** — `timestamptz`, `int8`,
  `varchar`, `bool`, and friends — no longer re-appear in every plan. Postgres
  stores these under their canonical names (`timestamp with time zone`, …), so
  schema-flow now canonicalises the declared return type, `TABLE(...)` columns,
  and argument types before comparing, instead of matching the raw string.
  A function declared with aliases now converges to zero operations after its
  first apply, and drift no longer reports a phantom difference for it.

## [0.13.0] - 2026-06-16

### Changed

- Seeds are now **insert-only**. A seed row whose key already exists is left
  exactly as it is in the database — schema-flow no longer updates existing rows
  to match the YAML. This keeps reference data that an application edits after
  install (a renamed status, a soft-deleted builtin) safe from being clobbered
  or resurrected on the next apply. To change an already-seeded value, use a
  migration pre/post-script.
- Seeds now use **partial** unique indexes (those with a `where:` clause) for
  match-key de-duplication, matching on the index's columns while ignoring its
  predicate. Because the existence check spans the whole table, a soft-deleted
  builtin still counts as present and is never re-inserted as a second live row.
- When more than one unique key could match a seed, schema-flow now picks the
  best one deterministically — full (table-wide) keys before partial ones, then
  the fewest columns, then declaration order — instead of just the first one
  declared. This makes the chosen key independent of `indexes:` ordering and
  favours the most fundamental identity.

### Removed

- The `seeds_on_conflict` table field has been removed. It only toggled the old
  seed UPDATE behaviour, which no longer exists now that seeds are insert-only;
  remove it from your YAML (the parser now rejects it).

## [0.12.0] - 2026-06-15

### Changed

- When seed rows omit the primary key, schema-flow now also recognises a plain
  unique index (`CREATE UNIQUE INDEX`, not just a `UNIQUE` constraint) as the
  match key for de-duplicating inserts. Previously only unique indexes that
  were also declared as constraints were used, so seeds keyed on an index-only
  unique column could insert duplicate rows on re-runs. Partial unique indexes
  (those with a `where:` filter) are still skipped, since they don't enforce
  uniqueness across the whole table.

## [0.11.3] - 2026-06-13

### Added

- The documentation site now shows the released version as a badge in its
  header, linking to the matching GitHub release. The version is derived from
  the package version at build time, so it always reflects the current release.

## [0.11.2] - 2026-06-11

### Fixed

- Concurrent first-time migrations against one database (one schema each,
  running in parallel) no longer crash while setting up schema-flow's internal
  bookkeeping. Creating the shared `_smplcty_schema_flow` schema and its
  history / snapshot / expand-state tables is not atomic in PostgreSQL even
  with `CREATE ... IF NOT EXISTS`, so two parallel first-runs could race and
  one would fail with a duplicate-object error. The bootstrap now tolerates
  that race and converges. This closes the last gap for running schema-flow
  from many parallel test workers against a shared database.

## [0.11.1] - 2026-06-11

### Fixed

- Parallel migrations against separate schemas in one database no longer
  collide. Constraint existence guards (foreign keys, checks, unique-backed
  and exclusion constraints) now scope their lookup to the target table, not
  just the constraint name — which is unique per schema, not per database. A
  same-named constraint living in another schema (e.g. a sibling test schema,
  or an orphaned `test_*` schema left by a failed run) no longer causes a
  migration to skip its own `ADD CONSTRAINT` and then fail validating it.
  Consumers using one schema per parallel test can drop the
  `fileParallelism: false` workaround. (#58)
- Mixin parameter interpolation no longer treats `{{...}}` tokens inside
  documentation `comment` text as real parameters. A mixin (or any of its
  columns, indexes, checks, triggers, or policies) can now describe its own
  `{{param}}` syntax in a comment without the loader aborting with an "unknown
  or unset mixin param" error. Substitution applies only to structural fields;
  comments and the mixin name are left verbatim.
- Corrected 16 internal documentation links that pointed at the wrong base
  path (`/schema-flow/…` instead of `/simplicity-schema-flow/…`), so
  cross-page links in the docs site now resolve.

### Changed

- Migrations now wait for the advisory lock instead of failing immediately
  when another migration is in progress. Acquisition retries with exponential
  backoff (up to 30s) and only errors if the lock stays held for the whole
  window. Two migrations targeting different schemas in the same database now
  queue and both succeed, rather than the second aborting with "Could not
  acquire advisory lock."

## [0.11.0] - 2026-06-09

### Added

- **Import schema from packages (`imports`).** A new top-level config key loads
  another package's `schema/` directory as additional sources, merged with your
  local schema. The installed dependency version controls the imported
  schema — consume a canonical schema by reference instead of copying YAML
  between repos. Local tables can foreign-key imported tables, use imported
  mixins, and call imported functions; imported objects are treated as managed
  desired state, so they never show up as drift. Resolution is version-pinned
  and works under `pnpm dlx`.
- **Extend imported (or local) tables (`extend:`).** An `extend:` file adds
  columns, indexes, checks, triggers, policies, grants, mixins, and seeds to an
  existing table without redeclaring it — so each app can add its own columns
  to a shared table. Re-declaring an existing column, or extending a table that
  doesn't exist, fails with a clear error.
- **Parameterized mixins (`params`).** A mixin can declare `params` with
  defaults; `{{name}}` placeholders are interpolated into its columns, foreign
  keys, indexes, and policies — and into the function bodies shipped in the same
  package. The consuming app overrides values via `imports[].params`. This lets
  a generic package ship an `audit` mixin (and its trigger functions) without
  coupling to any app's identity model, while keeping the common case
  param-free. Unknown or unset params fail with a clear error.

[Unreleased]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.7...HEAD
[0.26.7]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.6...v0.26.7
[0.26.6]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.5...v0.26.6
[0.26.5]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.4...v0.26.5
[0.26.4]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.3...v0.26.4
[0.26.3]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.2...v0.26.3
[0.26.2]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.1...v0.26.2
[0.26.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.26.0...v0.26.1
[0.26.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.22.1...v0.23.0
[0.22.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.21.1...v0.22.0
[0.21.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.18.5...v0.19.0
[0.18.5]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.18.4...v0.18.5
[0.18.4]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.18.3...v0.18.4
[0.18.3]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.18.2...v0.18.3
[0.18.2]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.18.1...v0.18.2
[0.18.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.16.1...v0.17.0
[0.16.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.15.3...v0.16.0
[0.15.3]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.15.2...v0.15.3
[0.15.2]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.15.1...v0.15.2
[0.15.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.11.3...v0.12.0
[0.11.3]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.11.2...v0.11.3
[0.11.2]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/mabulu-inc/simplicity-schema-flow/compare/v0.11.0...v0.11.1
