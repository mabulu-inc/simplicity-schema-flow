/**
 * CLI pipeline — wires up the full migration pipeline from config to execution.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getOpenExpands } from '../expand/index.js';
import { applyStage, destructiveHint, type SimplicitySchemaConfig } from '../core/config.js';
import type { Logger } from '../core/logger.js';
import { discoverAllSources, resolveImportParams } from '../core/sources.js';
import { buildDesiredState } from '../schema/desired-state.js';
import {
  getExistingTables,
  getExistingEnums,
  getExistingFunctions,
  getExistingViews,
  getExistingMaterializedViews,
  getExistingRoles,
  getSequenceGrants,
  getPartitionMaintenance,
  getFunctionDependents,
  introspectTable,
} from '../introspect/index.js';
import type { Operation } from '../planner/index.js';
import { buildPlan } from '../planner/index.js';
import type { DesiredState, ActualState } from '../planner/index.js';
import {
  normalizePolicyExpressions,
  normalizeCheckExpressions,
  normalizeIndexWhereClauses,
  normalizeColumnDefaults,
  normalizeViewBodies,
} from '../planner/normalize-expression.js';
import { filterUnchangedSeeds } from '../planner/filter-seeds.js';
import { execute } from '../executor/index.js';
import type { ExecuteResult } from '../executor/index.js';
import { acquireClient } from '../core/db.js';
import { driftSeeds, hydrateActualSeeds } from '../drift/index.js';
import { ensureHistoryTable, getHistory, recordFile, type FileChange } from '../core/tracker.js';
import type { Phase } from '../core/files.js';
import type {
  TableSchema,
  EnumSchema,
  FunctionSchema,
  ViewSchema,
  MaterializedViewSchema,
  RoleSchema,
} from '../schema/types.js';

export interface PipelineOptions {
  /** Only run a specific phase */
  phaseFilter?: 'pre' | 'migrate' | 'post';
  /** Validate mode — execute in rolled-back transaction */
  validateOnly?: boolean;
}

/**
 * Run the full migration pipeline (or a phase subset).
 */
export async function runPipeline(
  rawConfig: SimplicitySchemaConfig,
  logger: Logger,
  options: PipelineOptions = {},
): Promise<ExecuteResult> {
  const { phaseFilter, validateOnly = false } = options;
  // Library callers pass a config without resolveConfig; the stage still wins.
  const config = applyStage(rawConfig);

  // 1. Discover files (local schema + imported package schema)
  const discovered = await discoverAllSources(config);
  logger.debug(
    `Discovered ${discovered.pre.length} pre, ${discovered.schema.length} schema, ${discovered.post.length} post files`,
  );

  // If phase-filtered, skip irrelevant work
  const preScripts = phaseFilter === 'migrate' || phaseFilter === 'post' ? [] : discovered.pre;
  const postScripts = phaseFilter === 'pre' || phaseFilter === 'migrate' ? [] : discovered.post;
  const shouldMigrate = !phaseFilter || phaseFilter === 'migrate';

  let desired: DesiredState | null = null;

  if (shouldMigrate && discovered.schema.length > 0) {
    // 2. Parse YAML files (merging imported sources + local schema)
    desired = await buildDesiredState(discovered.schema, { importParams: resolveImportParams(config) });

    // 3. Normalize SQL expressions via PG round-trip — policy USING/CHECK,
    //    table CHECK constraints, and partial-index WHERE clauses. Without
    //    this, every migrate would emit drop+recreate ops for objects whose
    //    source text differs only in PG's added casts and parens (issue #26).
    //    Done up front so a bad expression fails before any pre-script commits.
    const normClient = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });
    try {
      await normalizePolicyExpressions(normClient, desired.tables);
      await normalizeCheckExpressions(normClient, desired.tables);
      await normalizeIndexWhereClauses(normClient, desired.tables);
      await normalizeColumnDefaults(normClient, desired.tables);
      await normalizeViewBodies(normClient, desired.views);
    } finally {
      normClient.release();
    }
  }

  // 4. Execute. The plan is built inside execute() — once, under the advisory
  //    lock, after pre-scripts — so it reflects what pre-scripts changed
  //    (issue #28) and nothing can change the DB between planning and applying.
  const desiredState = desired;
  let blocked: Operation[] = [];
  const result = await execute({
    connectionString: config.connectionString,
    operations: async () => {
      if (!desiredState) return [];
      const plan = await planAgainstDatabase(config, logger, desiredState);
      blocked = plan.blocked;
      return plan.operations;
    },
    preScripts: phaseFilter !== 'migrate' ? preScripts : undefined,
    postScripts: phaseFilter !== 'migrate' ? postScripts : undefined,
    // Recorded inside execute() (after the apply, before post-scripts) so their
    // history timestamps reflect true execution order. Only when migrating.
    schemaFiles: shouldMigrate ? discovered.schema : undefined,
    pgSchema: config.pgSchema,
    dryRun: config.dryRun,
    validateOnly,
    allowDestructive: config.allowDestructive,
    stage: config.stage,
    lockTimeout: config.lockTimeout,
    statementTimeout: config.statementTimeout,
    maxRetries: config.maxRetries,
    logger,
    perTxSqlPath: config.perTxSqlPath,
    bootstrapSession: config.bootstrapSession,
  });
  result.blockedOperations = blocked;
  if (config.stage) result.stage = config.stage;

  // 6b. Post-apply convergence. A CASCADE drop (e.g. a function return-type
  //     change) can drop declared policies/views the original plan — built
  //     from a pre-drop snapshot — didn't know to recreate. Re-plan against
  //     the post-apply DB, re-apply to recreate them, and warn on any residual
  //     so a single `run` converges instead of silently leaving drift. (#62)
  if (!config.dryRun && !validateOnly && shouldMigrate && desired) {
    await convergeAfterApply(config, logger, desired, result.executedOperations, blocked);
  }

  // Schema files are recorded inside execute() (after the apply, before
  // post-scripts) so their history `applied_at` reflects true execution order.

  return result;
}

/**
 * Plan `desired` against the live database and surface what the plan holds
 * back or will take out. Called by execute() after pre-scripts, so every
 * warning describes the operations that actually run.
 */
async function planAgainstDatabase(
  config: SimplicitySchemaConfig,
  logger: Logger,
  desired: DesiredState,
): Promise<{ operations: Operation[]; blocked: Operation[] }> {
  // Seeds are compared against live rows, which pre-scripts may have changed.
  const seedClient = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });
  try {
    await filterUnchangedSeeds(seedClient, desired.tables, config.pgSchema);
  } finally {
    seedClient.release();
  }

  const actual = await introspectDatabase(config, logger, desired);
  const plan = buildPlan(desired, actual, {
    allowDestructive: config.allowDestructive,
    pgSchema: config.pgSchema,
  });
  const { unmanaged } = plan;
  const { operations, blocked } = await holdLossyFunctionRecreates(config, logger, plan, desired);

  // Never silent: a seed edit an insert-only table won't apply is named (#85).
  // filterUnchangedSeeds emptied the seeds of every table that already
  // matches, so only tables with a real difference are compared here.
  const insertOnly = desired.tables.filter((t) => !t.seeds_authoritative && t.seeds && t.seeds.length > 0);
  if (insertOnly.length > 0) {
    const client = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });
    try {
      await hydrateActualSeeds(client, insertOnly, actual.tables, config.pgSchema);
    } finally {
      client.release();
    }
    for (const t of insertOnly) {
      for (const item of driftSeeds(t, actual.tables.get(t.table)?.seeds)) {
        if (item.status !== 'different') continue;
        logger.warn(
          `Seed not applied: ${item.object} is ${item.actual} in the database, ${item.expected} in the YAML. ` +
            `Seeds only insert missing rows; set seeds_authoritative: true on ${t.table} to apply seed edits.`,
        );
      }
    }
  }

  // Never silent: a count by default, each object with --verbose (#77).
  if (unmanaged.length > 0) {
    logger.info(`Unmanaged (left alone): ${unmanaged.length} object${unmanaged.length === 1 ? '' : 's'}`);
    for (const u of unmanaged) logger.debug(`  ${u.table}.${u.name}`);
  }

  // In dry-run (plan) the report renders its own "Plan:" summary, so
  // skip this line to avoid two redundant "Plan:" headers.
  if (!config.dryRun) {
    logger.info(`Plan: ${operations.length} operations (${blocked.length} blocked)`);
  }

  return { operations, blocked };
}

/**
 * Introspect the live database to get the ActualState.
 */
async function introspectDatabase(
  config: SimplicitySchemaConfig,
  logger: Logger,
  desired: DesiredState,
): Promise<ActualState> {
  const client = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });

  try {
    const tableNames = await getExistingTables(client, config.pgSchema);
    const enumList = await getExistingEnums(client, config.pgSchema);
    const fnList = await getExistingFunctions(client, config.pgSchema);
    const viewList = await getExistingViews(client, config.pgSchema);
    const matViewList = await getExistingMaterializedViews(client, config.pgSchema);
    const roleList = await getExistingRoles(client);

    // Introspect each table
    const tablesMap = new Map<string, TableSchema>();
    for (const name of tableNames) {
      const table = await introspectTable(client, name, config.pgSchema);
      tablesMap.set(name, table);
    }

    const enumsMap = new Map<string, EnumSchema>();
    for (const e of enumList) enumsMap.set(e.name, e);

    const functionsMap = new Map<string, FunctionSchema>();
    for (const f of fnList) functionsMap.set(f.name, f);

    const viewsMap = new Map<string, ViewSchema>();
    for (const v of viewList) viewsMap.set(v.name, v);

    const matViewsMap = new Map<string, MaterializedViewSchema>();
    for (const mv of matViewList) matViewsMap.set(mv.name, mv);

    const rolesMap = new Map<string, RoleSchema>();
    for (const r of roleList) rolesMap.set(r.role, r);

    // Get installed extensions
    const extResult = await client.query("SELECT extname FROM pg_extension WHERE extname != 'plpgsql'");
    const extensions = extResult.rows.map((r: { extname: string }) => r.extname);

    const sequenceGrants = await getSequenceGrants(client, config.pgSchema);
    const partitionMaintenance = await getPartitionMaintenance(client);
    const isNotNull = (table: TableSchema | undefined, column: string) =>
      table?.columns.find((c) => c.name === column)?.nullable === false;
    const openExpands = await getOpenExpands(client, config.pgSchema, {
      lockTimeout: config.lockTimeout,
      becomesNotNull: (table, column) =>
        isNotNull(
          desired.tables.find((t) => t.table === table),
          column,
        ) && !isNotNull(tablesMap.get(table), column),
    });

    logger.debug(`Introspected: ${tableNames.length} tables, ${enumList.length} enums, ${fnList.length} functions`);

    return {
      tables: tablesMap,
      enums: enumsMap,
      functions: functionsMap,
      views: viewsMap,
      materializedViews: matViewsMap,
      roles: rolesMap,
      extensions,
      sequenceGrants,
      partitionMaintenance,
      openExpands,
    };
  } finally {
    client.release();
  }
}

/**
 * Settle what a planned `DROP FUNCTION … CASCADE` (a return-type change) may
 * take out, and log every blocked operation. Declared dependents are rebuilt
 * by the convergence re-plan, so they cost nothing. An undeclared dependent
 * would be lost for good, which makes that recreate destructive: without
 * --allow-destructive the drop and its create are held back, and the run says
 * the function stays on its old shape; with it, the loss is warned about.
 */
export async function holdLossyFunctionRecreates(
  config: SimplicitySchemaConfig,
  logger: Logger,
  plan: { operations: Operation[]; blocked: Operation[] },
  desired: DesiredState,
): Promise<{ operations: Operation[]; blocked: Operation[] }> {
  const hint = destructiveHint(config.stage);
  const held = new Set<string>();
  const recreates = plan.operations.filter((op) => op.type === 'drop_function');

  if (recreates.length > 0) {
    const declaredViews = new Set<string>([
      ...desired.views.map((v) => v.name),
      ...desired.materializedViews.map((v) => v.name),
    ]);
    const declaredPolicies = new Set<string>(
      desired.tables.flatMap((t) => (t.policies ?? []).map((p) => `${t.table}.${p.name}`)),
    );

    const client = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });
    try {
      for (const op of recreates) {
        const undeclared: string[] = [];
        for (const dep of await getFunctionDependents(client, config.pgSchema, op.objectName)) {
          const isDeclared =
            ((dep.type === 'view' || dep.type === 'materialized view') && declaredViews.has(dep.name)) ||
            (dep.type === 'policy' && declaredPolicies.has(`${dep.table}.${dep.name}`));
          if (isDeclared) {
            logger.debug(
              `CASCADE drop of function ${op.objectName} will drop declared ${dep.type} ${dep.identity} — it will be recreated`,
            );
          } else {
            undeclared.push(`${dep.type} ${dep.identity}`);
          }
        }
        if (undeclared.length === 0) continue;
        if (config.allowDestructive) {
          for (const dep of undeclared) {
            logger.warn(
              `CASCADE drop of function ${op.objectName} will drop ${dep}, which is not declared in the schema — it will be lost and not recreated`,
            );
          }
        } else {
          held.add(op.objectName);
          logger.warn(
            `Blocked (destructive): function ${op.objectName} keeps its old return type, so the database does not match the schema. ` +
              `Changing it drops ${undeclared.join(', ')} by CASCADE, which the schema does not declare — ${hint}`,
          );
        }
      }
    } finally {
      client.release();
    }
  }

  const isHeld = (op: Operation) =>
    held.has(op.objectName) && (op.type === 'drop_function' || op.type === 'create_function');
  const blocked = [...plan.blocked, ...plan.operations.filter(isHeld)];
  for (const op of plan.blocked) {
    logger.warn(
      `${op.destructive ? 'Blocked (destructive)' : 'Held back'}: ${op.type} ${op.objectName} — ${op.heldReason ?? hint}`,
    );
  }
  return { operations: plan.operations.filter((op) => !isHeld(op)), blocked };
}

/**
 * After a CASCADE drop ran, re-plan against the live DB and re-apply so
 * declared dependents the snapshot-based plan couldn't recreate get rebuilt in
 * the same `run`. Warn on any residual operations that still don't converge.
 */
export async function convergeAfterApply(
  config: SimplicitySchemaConfig,
  logger: Logger,
  desired: DesiredState,
  executedOperations: Operation[],
  blocked: Operation[],
): Promise<void> {
  // Only a CASCADE drop needs this — keep ordinary applies untouched.
  if (!executedOperations.some((op) => op.type === 'drop_function')) return;

  // What the run held back stays held back here too.
  const heldKeys = new Set(blocked.map((op) => `${op.type}:${op.objectName}`));
  const replan = async (): Promise<Operation[]> => {
    const actual = await introspectDatabase(config, logger, desired);
    return buildPlan(desired, actual, {
      allowDestructive: config.allowDestructive,
      pgSchema: config.pgSchema,
    }).operations.filter((op) => !heldKeys.has(`${op.type}:${op.objectName}`));
  };

  let residual = await replan();
  if (residual.length > 0) {
    logger.info(`Post-apply convergence: recreating ${residual.length} object(s) dropped by CASCADE`);
    await execute({
      connectionString: config.connectionString,
      operations: residual,
      pgSchema: config.pgSchema,
      lockTimeout: config.lockTimeout,
      statementTimeout: config.statementTimeout,
      maxRetries: config.maxRetries,
      perTxSqlPath: config.perTxSqlPath,
      logger,
    });
    residual = await replan();
  }

  if (residual.length > 0) {
    logger.warn(`Apply complete, but ${residual.length} operation(s) still pending — run \`plan\` to inspect.`);
  }
}

/**
 * Build desired and actual state for drift/lint/sql/erd use.
 */
export async function buildDesiredAndActual(
  config: SimplicitySchemaConfig,
  logger: Logger,
): Promise<{ desired: DesiredState; actual: ActualState }> {
  const discovered = await discoverAllSources(config);
  const desired = await buildDesiredState(discovered.schema, { importParams: resolveImportParams(config) });

  // Normalize SQL expressions via PG round-trip — the SAME set runPipeline
  // applies before planning (policy USING/CHECK, table CHECK constraints,
  // partial-index WHERE clauses, column defaults, view bodies). drift/lint/sql
  // share this path, so without the full set they compare raw YAML text against
  // PG's canonical form and over-report differences that `plan` suppresses
  // (issue #66). Keeping this list in lockstep with runPipeline (step 3) is what
  // guarantees a `plan`-clean schema also reads as drift-clean.
  const normClient = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });
  try {
    await normalizePolicyExpressions(normClient, desired.tables);
    await normalizeCheckExpressions(normClient, desired.tables);
    await normalizeIndexWhereClauses(normClient, desired.tables);
    await normalizeColumnDefaults(normClient, desired.tables);
    await normalizeViewBodies(normClient, desired.views);
  } finally {
    normClient.release();
  }

  const actual = await introspectDatabase(config, logger, desired);

  // Hydrate actual seed data from the database for drift comparison
  const seedClient = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });
  try {
    await hydrateActualSeeds(seedClient, desired.tables, actual.tables, config.pgSchema);
  } finally {
    seedClient.release();
  }

  return { desired, actual };
}

/**
 * Build a migration plan without executing.
 */
export async function getPlan(config: SimplicitySchemaConfig, logger: Logger): Promise<ReturnType<typeof buildPlan>> {
  const { desired, actual } = await buildDesiredAndActual(config, logger);
  return buildPlan(desired, actual, {
    allowDestructive: config.allowDestructive,
    pgSchema: config.pgSchema,
  });
}

/**
 * Initialize a new schema project directory.
 */
export function initProject(baseDir: string): void {
  const dirs = ['tables', 'enums', 'functions', 'views', 'roles', 'mixins', 'pre', 'post'];
  for (const dir of dirs) {
    fs.mkdirSync(path.join(baseDir, dir), { recursive: true });
  }
}

/**
 * Baseline result.
 */
export interface BaselineResult {
  filesRecorded: number;
}

/**
 * Mark the current DB state as baseline by recording all current schema files
 * in the history table without running any migrations.
 */
export async function runBaseline(config: SimplicitySchemaConfig, logger: Logger): Promise<BaselineResult> {
  const client = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });

  try {
    await ensureHistoryTable(client, logger);

    const discovered = await discoverAllSources(config);
    const allFiles = [...discovered.pre, ...discovered.schema, ...discovered.post];

    let recorded = 0;
    for (const file of allFiles) {
      await recordFile(client, file.relativePath, file.hash, file.phase, config.pgSchema);
      recorded++;
      logger.debug(`Recorded: ${file.relativePath} (${file.phase})`);
    }

    logger.info(`Baseline complete: ${recorded} files recorded`);
    return { filesRecorded: recorded };
  } finally {
    client.release();
  }
}

/**
 * Get migration status — applied files and pending changes.
 */
export interface StatusResult {
  appliedFiles: number;
  /** `appliedFiles` by phase. */
  appliedByPhase: Record<Phase, number>;
  pendingChanges: number;
  /** Files on disk that a run would apply, in run order: pre, schema, post. */
  pending: { filePath: string; phase: Phase; change: FileChange }[];
  history: { filePath: string; phase: string; appliedAt: Date }[];
}

/**
 * Pipeline convenience: run all phases.
 */
export async function runAll(config: SimplicitySchemaConfig, logger: Logger): Promise<ExecuteResult> {
  return runPipeline(config, logger);
}

/**
 * Pipeline convenience: run only pre scripts.
 */
export async function runPre(config: SimplicitySchemaConfig, logger: Logger): Promise<ExecuteResult> {
  return runPipeline(config, logger, { phaseFilter: 'pre' });
}

/**
 * Pipeline convenience: run only migrate phase.
 */
export async function runMigrate(config: SimplicitySchemaConfig, logger: Logger): Promise<ExecuteResult> {
  return runPipeline(config, logger, { phaseFilter: 'migrate' });
}

/**
 * Pipeline convenience: run only post scripts.
 */
export async function runPost(config: SimplicitySchemaConfig, logger: Logger): Promise<ExecuteResult> {
  return runPipeline(config, logger, { phaseFilter: 'post' });
}

/**
 * Pipeline convenience: validate mode (rolled-back transaction).
 */
export async function runValidate(config: SimplicitySchemaConfig, logger: Logger): Promise<ExecuteResult> {
  return runPipeline(config, logger, { validateOnly: true });
}

export async function getStatus(config: SimplicitySchemaConfig, logger: Logger): Promise<StatusResult> {
  const client = await acquireClient(config.connectionString, { pgSchema: config.pgSchema });

  try {
    // Ensure history table exists (won't error on fresh DBs)
    await ensureHistoryTable(client, logger);
    const history = await getHistory(client, config.pgSchema);

    // Discover current files
    const discovered = await discoverAllSources(config);
    const allFiles = [...discovered.pre, ...discovered.schema, ...discovered.post];

    // Files that differ from recorded hashes
    const historyMap = new Map(history.map((h) => [h.filePath, h.fileHash]));
    const pending: StatusResult['pending'] = [];
    for (const file of allFiles) {
      const recordedHash = historyMap.get(file.relativePath);
      if (recordedHash === file.hash) continue;
      pending.push({ filePath: file.relativePath, phase: file.phase, change: recordedHash ? 'changed' : 'new' });
    }

    const appliedByPhase: Record<Phase, number> = { pre: 0, schema: 0, post: 0 };
    for (const h of history) appliedByPhase[h.phase]++;

    return {
      appliedFiles: history.length,
      appliedByPhase,
      pendingChanges: pending.length,
      pending,
      history: history.map((h) => ({
        filePath: h.filePath,
        phase: h.phase,
        appliedAt: h.appliedAt,
      })),
    };
  } finally {
    client.release();
  }
}
