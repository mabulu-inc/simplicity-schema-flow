/**
 * Expand/contract module for zero-downtime column migrations.
 *
 * Flow:
 * 1. Expand (run): add new column, create dual-write trigger, record state.
 *    `schema-flow run` does this. It is fast — no row scan.
 * 2. Backfill (out-of-band): drain rows where the invariant doesn't hold.
 *    `schema-flow backfill` does this. Resumable; safe to run multiple times.
 * 3. Application switches to reading/writing the new column.
 * 4. Contract: drop old column + trigger. `schema-flow contract` does this,
 *    refusing unless `new IS DISTINCT FROM transform(old)` count is zero.
 *
 * The same invariant — `new IS DISTINCT FROM transform(old)` — is used by the
 * trigger guard, the backfill predicate, and the contract gate. It is null-safe
 * by construction, so nullable source columns and identity-transform renames
 * both behave correctly.
 *
 * State tracked in `_smplcty_schema_flow.expand_state`.
 */

import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import type { ColumnDef, ExpandDef } from '../schema/types.js';
import type { Logger } from '../core/logger.js';
import { acquireClient, runBootstrapDDL } from '../core/db.js';
import { acquireAdvisoryLock, releaseAdvisoryLock } from '../executor/index.js';

// ─── Operation types for expand/contract ────────────────────────

export type ExpandOperationType =
  'expand_column' | 'create_dual_write_trigger' | 'contract_column' | 'drop_dual_write_trigger';

/**
 * Structured metadata threaded through the planner/executor for expand ops,
 * so the executor can record state in `_smplcty_schema_flow.expand_state`
 * without re-parsing object names.
 */
export interface ExpandMeta {
  tableName: string;
  newColumn: string;
  oldColumn: string;
  transform: string;
  triggerName: string;
  pgSchema?: string;
}

export interface ExpandOperation {
  type: ExpandOperationType;
  phase: number;
  objectName: string;
  sql: string;
  destructive: boolean;
  expandMeta?: ExpandMeta;
}

// ─── Expand State Table ─────────────────────────────────────────

export interface ExpandState {
  id: number;
  table_name: string;
  new_column: string;
  old_column: string;
  transform: string;
  trigger_name: string;
  /** Managed pgSchema this expand state belongs to. */
  pg_schema: string;
  status: 'expanded' | 'contracted';
  created_at: Date;
}

/**
 * Create the _smplcty_schema_flow.expand_state table if it doesn't exist.
 *
 * Adds a UNIQUE constraint on (table_name, new_column) so that
 * `recordExpandState` can use ON CONFLICT for idempotency. The constraint is
 * added conditionally for forward-compatibility with installations that
 * created the table under an older schema-flow version.
 */
export async function ensureExpandStateTable(client: pg.PoolClient): Promise<void> {
  // Tolerate concurrent first-runs racing on the shared schema/table — see
  // runBootstrapDDL. Creating the schema here (not in callers) keeps the whole
  // bootstrap inside the retry.
  await runBootstrapDDL(async () => {
    await client.query('CREATE SCHEMA IF NOT EXISTS _smplcty_schema_flow');
    await client.query(`
      CREATE TABLE IF NOT EXISTS _smplcty_schema_flow.expand_state (
        id SERIAL PRIMARY KEY,
        table_name TEXT NOT NULL,
        new_column TEXT NOT NULL,
        old_column TEXT NOT NULL,
        transform TEXT NOT NULL,
        trigger_name TEXT NOT NULL,
        pg_schema TEXT NOT NULL DEFAULT 'public',
        status TEXT NOT NULL DEFAULT 'expanded',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    // Upgrade pre-pgSchema-aware expand_state in place. The `table_name`
    // column historically encodes the schema as a `"schema.table"` string;
    // preserve that as the fallback default while making it explicit.
    const hasColumn = await client.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = '_smplcty_schema_flow' AND table_name = 'expand_state' AND column_name = 'pg_schema'`,
    );
    if (hasColumn.rowCount === 0) {
      await client.query(
        "ALTER TABLE _smplcty_schema_flow.expand_state ADD COLUMN pg_schema TEXT NOT NULL DEFAULT 'public'",
      );
      await client.query(`
        UPDATE _smplcty_schema_flow.expand_state
        SET pg_schema = split_part(table_name, '.', 1)
        WHERE position('.' in table_name) > 0
      `);
    }

    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'uq_expand_state_table_col'
            AND conrelid = '_smplcty_schema_flow.expand_state'::regclass
        ) THEN
          ALTER TABLE _smplcty_schema_flow.expand_state
            ADD CONSTRAINT uq_expand_state_table_col UNIQUE (table_name, new_column);
        END IF;
      END $$;
    `);
  });
}

// ─── Plan Expand ────────────────────────────────────────────────

function triggerName(pgSchema: string | undefined, tableName: string, newColumn: string): string {
  const prefix = pgSchema ? `${pgSchema}_` : '';
  return `_smplcty_sf_dw_${prefix}${tableName}_${newColumn}`;
}

function triggerFnName(pgSchema: string | undefined, tableName: string, newColumn: string): string {
  return `_smplcty_sf_dw_fn_${pgSchema ? `${pgSchema}_` : ''}${tableName}_${newColumn}`;
}

/**
 * Substitute references to the source column with `NEW.<col>` inside a
 * transform expression. This is the same token-level rewrite the trigger has
 * always used; identity transforms (`transform: <from>`) become `NEW.<from>`,
 * which is what the dual-write trigger needs.
 */
function rewriteForTrigger(expr: string, sourceColumn: string): string {
  return expr.replace(/\b(\w+)\b/g, (match) => (match === sourceColumn ? `NEW.${match}` : match));
}

type DefaultedColumn = Pick<ColumnDef, 'name' | 'type' | 'default'>;

/** Default functions that return the same value throughout one INSERT. */
const REPEATABLE_FUNCTIONS = new Set([
  'now',
  'transaction_timestamp',
  'statement_timestamp',
  'current_setting',
  'timezone',
  'date_trunc',
  'current_timestamp',
  'localtimestamp',
  'current_time',
  'localtime',
]);

function isRepeatable(expr: string): boolean {
  const withoutLiterals = expr.replace(/'(?:[^']|'')*'/g, "''");
  const bare = withoutLiterals.replace(/::\s*[\w".]+( varying)?\s*\(\d+(\s*,\s*\d+)?\)/g, '');
  return [...bare.matchAll(/([a-z_"][\w".]*)\s*\(/gi)].every((m) => REPEATABLE_FUNCTIONS.has(m[1].toLowerCase()));
}

/** SQL that is true when the INSERT left `column` out, so it holds only its default. */
function heldDefault(table: string, newColumn: string, column: DefaultedColumn | undefined): string | null {
  if (!column) return null;
  const expr = /^(big|small)?serial\d?$/i.test(column.type) ? 'nextval(...)' : column.default;
  if (expr === undefined || expr === null || /^null\b/i.test(expr)) return null;
  if (!isRepeatable(expr)) {
    throw new Error(
      `Cannot expand ${table}.${newColumn}: the default of "${column.name}" (${expr}) is not known to repeat within one insert, ` +
        `so the sync trigger cannot tell a defaulted value from a written one, and the two columns would drift apart. ` +
        `Have the application write "${column.name}" and remove its default before adding the expand.`,
    );
  }
  return `NEW.${column.name} IS NOT DISTINCT FROM (${expr})::${column.type}`;
}

/**
 * Plan expand operations for a column migration.
 *
 * Emits two operations:
 *  1. `expand_column` — add the new column (no default; backfill is separate).
 *  2. `create_dual_write_trigger` — a guarded BEFORE INSERT/UPDATE trigger
 *     that preserves direct writes to the new column.
 *
 * The actual backfill is NOT in the migration plan. Operators run
 * `schema-flow backfill` separately. This keeps `schema-flow run` fast and
 * lock-free regardless of table size.
 */
export function planExpandColumn(
  tableName: string,
  newColumn: string,
  columnType: string,
  expand: ExpandDef,
  pgSchema?: string,
  tableColumns: DefaultedColumn[] = [],
): ExpandOperation[] {
  const qualifiedTable = pgSchema ? `${pgSchema}.${tableName}` : tableName;
  const trgName = triggerName(pgSchema, tableName, newColumn);
  const fnName = triggerFnName(pgSchema, tableName, newColumn);
  const qualifiedFn = pgSchema ? `${pgSchema}.${fnName}` : fnName;

  const meta: ExpandMeta = {
    tableName,
    newColumn,
    oldColumn: expand.from,
    transform: expand.transform,
    triggerName: trgName,
    pgSchema,
  };

  const ops: ExpandOperation[] = [];

  // 1. Add the new column. Phase 6 keeps it grouped with `create_table` and
  //    `add_column` ops so the column exists by the time user-declared
  //    triggers and seed inserts (phases 11/15) fire — without it, a seed
  //    INSERT that triggers a user audit-stamp on the expand column raises
  //    `record "new" has no field`.
  ops.push({
    type: 'expand_column',
    phase: 6,
    objectName: `${tableName}.${newColumn}`,
    sql: `ALTER TABLE ${qualifiedTable} ADD COLUMN IF NOT EXISTS ${newColumn} ${columnType}`,
    destructive: false,
    expandMeta: meta,
  });

  // 2. Create dual-write trigger function + trigger.
  //
  // The forward branch fires on INSERT (only when the new column wasn't
  // explicitly written) and on UPDATEs that actually change the source column.
  // This preserves direct writes to the new column once the app cuts over,
  // and avoids infinite-looping the trigger if the table is updated in place.
  //
  // The reverse branch, when present, fires on UPDATEs that change only the
  // new column. On INSERT it fires when only the new column was supplied.
  //
  // PostgreSQL fills in defaults before a BEFORE INSERT trigger runs, so a
  // column that holds just its default counts as not supplied.
  //
  // The function keeps the migration's search_path: the column types and
  // expressions it names may not resolve on the path of whoever writes a row.
  const forwardExpr = rewriteForTrigger(expand.transform, expand.from);
  const reverseExpr = expand.reverse ? rewriteForTrigger(expand.reverse, newColumn) : null;

  const columnNamed = (name: string) => tableColumns.find((c) => c.name === name);
  const newHeldDefault = heldDefault(tableName, newColumn, columnNamed(newColumn));
  const oldHeldDefault = reverseExpr ? heldDefault(tableName, newColumn, columnNamed(expand.from)) : null;
  const newNotWritten = newHeldDefault ? `(NEW.${newColumn} IS NULL OR ${newHeldDefault})` : `NEW.${newColumn} IS NULL`;
  // The extra condition keeps an old value that equals its default when the
  // new one already matches it: a lossy transform could not restore it.
  const oldNotWritten = oldHeldDefault
    ? `(NEW.${expand.from} IS NULL OR (${oldHeldDefault} AND NEW.${newColumn} IS DISTINCT FROM (${forwardExpr})))`
    : `NEW.${expand.from} IS NULL`;

  const insertBranch = reverseExpr
    ? `    IF ${newNotWritten} AND NEW.${expand.from} IS NOT NULL THEN
      NEW.${newColumn} := ${forwardExpr};
    ELSIF ${oldNotWritten} AND NEW.${newColumn} IS NOT NULL THEN
      NEW.${expand.from} := ${reverseExpr};
    END IF;`
    : `    IF NEW.${newColumn} IS NULL${newHeldDefault ? ` OR (${newHeldDefault} AND NEW.${expand.from} IS NOT NULL)` : ''} THEN
      NEW.${newColumn} := ${forwardExpr};
    END IF;`;

  const updateBranch = reverseExpr
    ? `    IF NEW.${expand.from} IS DISTINCT FROM OLD.${expand.from} THEN
      NEW.${newColumn} := ${forwardExpr};
    ELSIF NEW.${newColumn} IS DISTINCT FROM OLD.${newColumn} THEN
      NEW.${expand.from} := ${reverseExpr};
    END IF;`
    : `    IF NEW.${expand.from} IS DISTINCT FROM OLD.${expand.from} THEN
      NEW.${newColumn} := ${forwardExpr};
    END IF;`;

  const triggerSql = `
CREATE OR REPLACE FUNCTION ${qualifiedFn}() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
${insertBranch}
  ELSE
${updateBranch}
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path FROM CURRENT;

CREATE OR REPLACE TRIGGER ${trgName}
  BEFORE INSERT OR UPDATE ON ${qualifiedTable}
  FOR EACH ROW
  EXECUTE FUNCTION ${qualifiedFn}()`;

  // Phase 11 puts the dual-write trigger alongside user-declared triggers so
  // it is in place before seeds (phase 15). The `_smplcty_sf_dw_*` name sorts
  // lexicographically before user trigger names, so on a seed INSERT the
  // dual-write trigger fires first and synchronizes the expand pair; any
  // user BEFORE INSERT trigger that writes to either column still runs
  // afterward and wins, preserving user intent.
  ops.push({
    type: 'create_dual_write_trigger',
    phase: 11,
    objectName: `${tableName}.${trgName}`,
    sql: triggerSql,
    destructive: false,
    expandMeta: meta,
  });

  return ops;
}

/**
 * Record (or refresh) the expand_state row for a given migration. Idempotent:
 * re-running the migration after the state row already exists is a no-op.
 */
export async function recordExpandState(client: pg.PoolClient, meta: ExpandMeta): Promise<void> {
  await ensureExpandStateTable(client);
  const qualifiedTableName = meta.pgSchema ? `${meta.pgSchema}.${meta.tableName}` : meta.tableName;
  const pgSchema = meta.pgSchema ?? 'public';
  await client.query(
    `INSERT INTO _smplcty_schema_flow.expand_state
       (table_name, new_column, old_column, transform, trigger_name, pg_schema, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'expanded')
     ON CONFLICT (table_name, new_column) DO NOTHING`,
    [qualifiedTableName, meta.newColumn, meta.oldColumn, meta.transform, meta.triggerName, pgSchema],
  );
}

// ─── Backfill ───────────────────────────────────────────────────

export interface BackfillOptions {
  connectionString: string;
  tableName: string;
  newColumn: string;
  transform: string;
  batchSize?: number;
  pgSchema?: string;
  /** SQL file run at the start of every batch's transaction, as in `run`. */
  perTxSqlPath?: string;
  logger?: Logger;
}

export interface BackfillResult {
  rowsUpdated: number;
}

/**
 * Backfill a column in batches.
 *
 * Predicate uses `IS DISTINCT FROM (transform)` rather than `IS NULL`, so:
 *   - rows where the invariant already holds are skipped (idempotent / resumable);
 *   - rows where the source column is NULL are not re-processed forever
 *     (would have been an infinite loop under the old `IS NULL` predicate);
 *   - the same predicate is used by `checkBackfillComplete`, giving a single
 *     definition of "backfill done".
 */
export async function runBackfill(options: BackfillOptions): Promise<BackfillResult> {
  const {
    connectionString,
    tableName,
    newColumn,
    transform,
    batchSize = 1000,
    pgSchema,
    perTxSqlPath,
    logger,
  } = options;

  const qualifiedTable = pgSchema ? `${pgSchema}.${tableName}` : tableName;
  const perTxSql = perTxSqlPath ? await readFile(perTxSqlPath, 'utf-8') : null;
  let totalUpdated = 0;

  while (true) {
    const client = await acquireClient(connectionString, { pgSchema });
    try {
      await client.query('BEGIN');
      if (perTxSql) await client.query(perTxSql);
      const res = await client.query(
        `UPDATE ${qualifiedTable} SET ${newColumn} = ${transform}
         WHERE ctid = ANY(
           ARRAY(
             SELECT ctid FROM ${qualifiedTable}
             WHERE ${newColumn} IS DISTINCT FROM (${transform})
             LIMIT ${batchSize}
           )
         )`,
      );
      await client.query('COMMIT');
      const updated = res.rowCount ?? 0;
      totalUpdated += updated;
      logger?.debug(`Backfilled ${updated} rows (total: ${totalUpdated})`);
      if (updated === 0) break;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  logger?.info(`Backfill complete: ${totalUpdated} rows updated in ${qualifiedTable}.${newColumn}`);
  return { rowsUpdated: totalUpdated };
}

export interface BackfillAllOptions {
  connectionString: string;
  pgSchema?: string;
  /** Restrict to a single table (matches expand_state.table_name suffix). */
  table?: string;
  /** Restrict to a single column ("table.column"). */
  column?: string;
  /** Max concurrent backfills (default 1). */
  concurrency?: number;
  batchSize?: number;
  /** SQL file run at the start of every batch's transaction, as in `run`. */
  perTxSqlPath?: string;
  logger?: Logger;
}

export interface BackfillAllResult {
  processed: number;
  totalRowsUpdated: number;
  perState: { table: string; column: string; rowsUpdated: number }[];
}

/**
 * Drain all pending expand-column backfills. Sequential by default; opt-in
 * parallelism via `concurrency`. Resumable — re-running picks up wherever
 * the last invocation left off, because `runBackfill` is idempotent.
 */
export async function runBackfillAll(options: BackfillAllOptions): Promise<BackfillAllResult> {
  const { connectionString, pgSchema, table, column, concurrency = 1, batchSize, perTxSqlPath, logger } = options;

  const states: ExpandState[] = [];
  const client = await acquireClient(connectionString, { pgSchema });
  try {
    await ensureExpandStateTable(client);
    // Restrict to the caller's pgSchema so backfills from other managed
    // schemas in the same database don't bleed in. When no pgSchema is
    // given, fall back to all rows (preserves the older API shape).
    const res = pgSchema
      ? await client.query(
          `SELECT * FROM _smplcty_schema_flow.expand_state
           WHERE status = 'expanded' AND pg_schema = $1
           ORDER BY created_at ASC`,
          [pgSchema],
        )
      : await client.query(
          `SELECT * FROM _smplcty_schema_flow.expand_state
           WHERE status = 'expanded'
           ORDER BY created_at ASC`,
        );
    states.push(...(res.rows as ExpandState[]));
  } finally {
    client.release();
  }

  // Filter to the requested scope.
  const filtered = states.filter((s) => {
    const tableOnly = s.table_name.includes('.') ? s.table_name.split('.').pop()! : s.table_name;
    if (table && tableOnly !== table) return false;
    if (column) {
      const [colTable, colName] = column.split('.');
      if (colTable !== tableOnly || colName !== s.new_column) return false;
    }
    return true;
  });

  const perState: { table: string; column: string; rowsUpdated: number }[] = [];

  async function processOne(state: ExpandState): Promise<void> {
    const tableOnly = state.table_name.includes('.') ? state.table_name.split('.').pop()! : state.table_name;
    const effectiveSchema = pgSchema ?? (state.table_name.includes('.') ? state.table_name.split('.')[0] : undefined);
    logger?.info(`Backfilling ${state.table_name}.${state.new_column} → transform: ${state.transform}`);
    const result = await runBackfill({
      connectionString,
      tableName: tableOnly,
      newColumn: state.new_column,
      transform: state.transform,
      pgSchema: effectiveSchema,
      batchSize,
      perTxSqlPath,
      logger,
    });
    perState.push({ table: state.table_name, column: state.new_column, rowsUpdated: result.rowsUpdated });
  }

  // Sequential or bounded-parallel.
  if (concurrency <= 1) {
    for (const s of filtered) await processOne(s);
  } else {
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, filtered.length) }, async () => {
      while (idx < filtered.length) {
        const my = idx++;
        await processOne(filtered[my]);
      }
    });
    await Promise.all(workers);
  }

  const totalRowsUpdated = perState.reduce((acc, r) => acc + r.rowsUpdated, 0);
  return { processed: filtered.length, totalRowsUpdated, perState };
}

/**
 * Count rows that violate the expand invariant for a single state row. Returns
 * 0 when backfill is complete and the new column is safe to swap in.
 *
 * Pure read; safe to call from `contract`, `expand-status`, or anywhere else.
 */
export async function checkBackfillComplete(client: pg.PoolClient, state: ExpandState): Promise<number> {
  const tableOnly = state.table_name.includes('.') ? state.table_name.split('.').pop()! : state.table_name;
  const schemaPrefix = state.table_name.includes('.') ? state.table_name.split('.')[0] : undefined;
  const qualifiedTable = schemaPrefix ? `${schemaPrefix}.${tableOnly}` : tableOnly;
  const res = await client.query(
    `SELECT count(*)::bigint AS cnt FROM ${qualifiedTable}
     WHERE ${state.new_column} IS DISTINCT FROM (${state.transform})`,
  );
  return Number(res.rows[0].cnt);
}

// ─── Contract ───────────────────────────────────────────────────

function divergedRowsAdvice(state: ExpandState): string {
  return (
    `Run \`schema-flow backfill\`, then re-run contract. But if the app already writes ${state.new_column}, ` +
    `compare the two columns first: ` +
    `backfill would overwrite newer ${state.new_column} values with ones computed from ${state.old_column}.`
  );
}

export interface ContractOptions {
  connectionString: string;
  tableName: string;
  newColumn: string;
  pgSchema?: string;
  /** Bypass the backfill-completion check. Requires explicit operator intent. */
  force?: boolean;
  logger?: Logger;
}

export interface ContractResult {
  dropped: boolean;
  oldColumn: string;
  triggerDropped: boolean;
  forced: boolean;
  rowsDiverged: number;
}

/**
 * Complete the contract phase: drop old column and dual-write trigger.
 *
 * Refuses to proceed unless `new IS DISTINCT FROM transform(old)` count is
 * zero. Pass `force: true` to drop anyway (the caller has confirmed the
 * divergence is intentional / acceptable).
 */
export async function runContract(options: ContractOptions): Promise<ContractResult> {
  const { connectionString, tableName, newColumn, pgSchema, force, logger } = options;

  const qualifiedTableName = pgSchema ? `${pgSchema}.${tableName}` : tableName;
  const client = await acquireClient(connectionString, { pgSchema });

  try {
    await ensureExpandStateTable(client);

    const stateRes = await client.query(
      `SELECT * FROM _smplcty_schema_flow.expand_state
       WHERE table_name = $1 AND new_column = $2
       ORDER BY created_at DESC LIMIT 1`,
      [qualifiedTableName, newColumn],
    );

    if (stateRes.rows.length === 0) {
      throw new Error(`No expand state found for ${qualifiedTableName}.${newColumn}`);
    }

    const state = stateRes.rows[0] as ExpandState;

    if (state.status === 'contracted') {
      throw new Error(`Column ${qualifiedTableName}.${newColumn} is already contracted`);
    }

    const rowsDiverged = await checkBackfillComplete(client, state);

    if (rowsDiverged > 0 && !force) {
      throw new Error(
        `Cannot contract ${qualifiedTableName}.${newColumn}: ${rowsDiverged} row(s) still satisfy ` +
          `\`${newColumn} IS DISTINCT FROM (${state.transform})\`. ${divergedRowsAdvice(state)} ` +
          `Pass --force to drop anyway (DATA LOSS RISK).`,
      );
    }
    if (rowsDiverged > 0 && force) {
      logger?.warn(`Forcing contract with ${rowsDiverged} diverged row(s). Old column will be dropped.`);
    }

    const fnName = triggerFnName(pgSchema, tableName, newColumn);
    const qualifiedFn = pgSchema ? `${pgSchema}.${fnName}` : fnName;

    const acquired = await acquireAdvisoryLock(client);
    if (!acquired) {
      throw new Error('Could not acquire advisory lock — another migration may be running');
    }

    try {
      await client.query('BEGIN');

      await client.query(`DROP TRIGGER IF EXISTS ${state.trigger_name} ON ${qualifiedTableName}`);
      logger?.info(`Dropped trigger ${state.trigger_name}`);

      await client.query(`DROP FUNCTION IF EXISTS ${qualifiedFn}()`);
      logger?.info(`Dropped function ${qualifiedFn}`);

      await client.query(`ALTER TABLE ${qualifiedTableName} DROP COLUMN ${state.old_column}`);
      logger?.info(`Dropped column ${qualifiedTableName}.${state.old_column}`);

      await client.query(`UPDATE _smplcty_schema_flow.expand_state SET status = 'contracted' WHERE id = $1`, [
        state.id,
      ]);

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await releaseAdvisoryLock(client);
    }

    return {
      dropped: true,
      oldColumn: state.old_column,
      triggerDropped: true,
      forced: !!force && rowsDiverged > 0,
      rowsDiverged,
    };
  } finally {
    client.release();
  }
}

// ─── Contract (all pending) ────────────────────────────────────

export interface ContractAllOptions {
  connectionString: string;
  pgSchema?: string;
  /** Restrict to a single table (matches expand_state.table_name suffix). */
  table?: string;
  /** Restrict to a single column ("table.column"). */
  column?: string;
  /** Bypass divergence check for every row. Requires explicit operator intent. */
  force?: boolean;
  logger?: Logger;
}

export interface ContractedRow {
  table: string;
  column: string;
  oldColumn: string;
  rowsDiverged: number;
  forced: boolean;
}

export interface SkippedRow {
  table: string;
  column: string;
  rowsDiverged: number;
}

export interface ContractAllResult {
  contracted: ContractedRow[];
  skipped: SkippedRow[];
}

/**
 * Contract every expanded migration whose backfill is complete (divergence
 * count = 0). Rows that still have divergence are skipped with a log line
 * unless `force` is set, in which case they are contracted regardless (with
 * the same DATA LOSS warning the single-row API emits).
 *
 * Operators running a careful one-column-at-a-time rollout can scope down
 * via `table` / `column`. When neither is set, every pending row in the
 * caller's pgSchema is processed.
 */
export async function runContractAll(options: ContractAllOptions): Promise<ContractAllResult> {
  const { connectionString, pgSchema, table, column, force, logger } = options;

  const states: ExpandState[] = [];
  const listClient = await acquireClient(connectionString, { pgSchema });
  try {
    await ensureExpandStateTable(listClient);
    const res = pgSchema
      ? await listClient.query(
          `SELECT * FROM _smplcty_schema_flow.expand_state
           WHERE status = 'expanded' AND pg_schema = $1
           ORDER BY created_at ASC`,
          [pgSchema],
        )
      : await listClient.query(
          `SELECT * FROM _smplcty_schema_flow.expand_state
           WHERE status = 'expanded'
           ORDER BY created_at ASC`,
        );
    states.push(...(res.rows as ExpandState[]));
  } finally {
    listClient.release();
  }

  const filtered = states.filter((s) => {
    const tableOnly = s.table_name.includes('.') ? s.table_name.split('.').pop()! : s.table_name;
    if (table && tableOnly !== table) return false;
    if (column) {
      const [colTable, colName] = column.split('.');
      if (colTable !== tableOnly || colName !== s.new_column) return false;
    }
    return true;
  });

  const contracted: ContractedRow[] = [];
  const skipped: SkippedRow[] = [];

  for (const state of filtered) {
    const tableOnly = state.table_name.includes('.') ? state.table_name.split('.').pop()! : state.table_name;
    const schemaPrefix = state.table_name.includes('.') ? state.table_name.split('.')[0] : pgSchema;

    // Pre-check divergence so we can skip without consuming the contract
    // path's heavier lock acquisition / transaction. `runContract` re-checks
    // under the advisory lock, which is the source of truth.
    const probeClient = await acquireClient(connectionString, { pgSchema: schemaPrefix });
    let rowsDiverged: number;
    try {
      rowsDiverged = await checkBackfillComplete(probeClient, state);
    } finally {
      probeClient.release();
    }

    if (rowsDiverged > 0 && !force) {
      logger?.info(
        `Skipping ${state.table_name}.${state.new_column}: ${rowsDiverged} row(s) still diverge ` +
          `from \`${state.transform}\`. ${divergedRowsAdvice(state)}`,
      );
      skipped.push({ table: state.table_name, column: state.new_column, rowsDiverged });
      continue;
    }

    const result = await runContract({
      connectionString,
      tableName: tableOnly,
      newColumn: state.new_column,
      pgSchema: schemaPrefix,
      force,
      logger,
    });
    contracted.push({
      table: state.table_name,
      column: state.new_column,
      oldColumn: result.oldColumn,
      rowsDiverged: result.rowsDiverged,
      forced: result.forced,
    });
  }

  return { contracted, skipped };
}

// ─── Status ─────────────────────────────────────────────────────

/** An expand whose dual-write trigger is still live, so neither column can go. */
export interface OpenExpand {
  stateId: number;
  table: string;
  oldColumn: string;
  newColumn: string;
  /** Qualified, quoted name of the trigger's function. */
  triggerFunction: string;
  /** The new column is to become NOT NULL, and still has NULLs that `backfill` would fill. */
  awaitingBackfill?: boolean;
  /** SQLSTATE of the error, when checking for those NULLs failed. */
  checkFailed?: string;
}

/**
 * Expands in `pgSchema` whose dual-write trigger still reads and writes both columns.
 * `becomesNotNull` picks the new columns to check for rows `backfill` has yet to fill,
 * which can scan the table.
 */
export async function getOpenExpands(
  client: pg.ClientBase,
  pgSchema: string,
  options: { becomesNotNull?: (table: string, column: string) => boolean; lockTimeout?: number } = {},
): Promise<OpenExpand[]> {
  const exists = await client.query(`SELECT to_regclass('_smplcty_schema_flow.expand_state') AS t`);
  if (!exists.rows[0].t) return [];
  const res = await client.query(
    `SELECT e.id, e.table_name, c.relname, e.old_column, e.new_column, e.transform, format('%I.%I', fn.nspname, p.proname) AS trigger_function
     FROM _smplcty_schema_flow.expand_state e
     JOIN pg_catalog.pg_namespace n ON n.nspname = $1
     JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND e.table_name = n.nspname || '.' || c.relname
     JOIN pg_catalog.pg_trigger t ON t.tgrelid = c.oid AND t.tgname = lower(e.trigger_name)::name
     JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
     JOIN pg_catalog.pg_namespace fn ON fn.oid = p.pronamespace
     WHERE e.status = 'expanded'
     ORDER BY e.id`,
    [pgSchema],
  );
  const open: OpenExpand[] = [];
  for (const r of res.rows) {
    const check = options.becomesNotNull?.(r.relname, r.new_column)
      ? await checkRowsToFill(client, r, options.lockTimeout)
      : { awaitingBackfill: false };
    open.push({
      stateId: r.id,
      table: r.relname,
      oldColumn: r.old_column,
      newColumn: r.new_column,
      triggerFunction: r.trigger_function,
      ...check,
    });
  }
  return open;
}

/** Read-only, because planning calls this and a transform can call any function. */
async function checkRowsToFill(
  client: pg.ClientBase,
  state: ExpandState,
  lockTimeout?: number,
): Promise<Pick<OpenExpand, 'awaitingBackfill' | 'checkFailed'>> {
  await client.query('BEGIN READ ONLY');
  try {
    if (lockTimeout !== undefined) await client.query(`SET LOCAL lock_timeout = ${lockTimeout}`);
    const res = await client.query(
      `SELECT EXISTS (SELECT 1 FROM ${state.table_name}
       WHERE ${state.new_column} IS NULL AND (${state.transform}) IS NOT NULL) AS pending`,
    );
    return { awaitingBackfill: res.rows[0].pending };
  } catch (err) {
    return { awaitingBackfill: true, checkFailed: (err as { code?: string }).code ?? 'unknown' };
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Why `column` cannot be made NOT NULL yet, or undefined when nothing is waiting on `backfill`. */
export function openExpandNotNullReason(
  openExpands: OpenExpand[] | undefined,
  table: string,
  column: string,
): string | undefined {
  const open = openExpands?.find((e) => e.table === table && e.newColumn === column && e.awaitingBackfill);
  if (!open) return undefined;
  if (open.checkFailed) {
    return (
      `could not check whether every row is filled from ${open.oldColumn} (SQLSTATE ${open.checkFailed}). ` +
      `Run \`schema-flow backfill\`, which shows any error in the transform, then run again`
    );
  }
  return (
    `it still has rows to fill from ${open.oldColumn}. ` + `Run \`schema-flow backfill\`, and the next run applies it`
  );
}

/** Why `column` cannot be dropped yet, or undefined when no open expand uses it. */
export function openExpandDropReason(
  openExpands: OpenExpand[] | undefined,
  table: string,
  column: string,
): string | undefined {
  const open = openExpands?.find((e) => e.table === table && (e.oldColumn === column || e.newColumn === column));
  if (!open) return undefined;
  if (open.oldColumn === column) {
    return (
      `its values are still being moved to ${open.newColumn}, and dropping it here would break every write to ${table}. ` +
      `Run \`schema-flow contract\`, which drops it once the two columns match`
    );
  }
  return (
    `it is still kept in sync with ${open.oldColumn}, and dropping it here would break every write to ${table}. ` +
    `To abandon the expand, first run \`DROP FUNCTION ${open.triggerFunction}() CASCADE; ` +
    `DELETE FROM _smplcty_schema_flow.expand_state WHERE id = ${open.stateId}\``
  );
}

/**
 * Get all expand/contract migration states.
 */
export async function getExpandStatus(client: pg.PoolClient): Promise<ExpandState[]> {
  await ensureExpandStateTable(client);
  const res = await client.query(`SELECT * FROM _smplcty_schema_flow.expand_state ORDER BY created_at DESC`);
  return res.rows as ExpandState[];
}
