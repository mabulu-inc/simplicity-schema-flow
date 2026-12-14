/**
 * Drift detection for schema-flow.
 *
 * Performs a read-only comparison of YAML definitions against the live
 * database state, producing a structured DriftReport.
 */

import type { PoolClient } from 'pg';
import type { DesiredState, ActualState } from '../planner/index.js';
import {
  defaultIndexName,
  primaryKeyColumns,
  separateUnmanaged,
  storageValuesEqual,
  functionSetsEqual,
  indexKeysIdentity,
  normalizeCheckExpression,
  normalizeFunctionType,
  normalizeGrants,
  normalizeIndexClause,
  normalizePolicyRoles,
  normalizeTypeName,
  partitionsConverged,
  resolveSeedMatchColumns,
  serialSequenceWidth,
} from '../planner/index.js';
import { isColumnLevelUnique } from '../introspect/index.js';
import type {
  TableSchema,
  ColumnDef,
  ForeignKeyDef,
  IndexDef,
  CheckDef,
  ExclusionConstraintDef,
  TriggerDef,
  PolicyDef,
  GrantDef,
  EnumSchema,
  FunctionSchema,
  ViewSchema,
  MaterializedViewSchema,
  RoleSchema,
  PartitionsDef,
  ExtensionsSchema,
} from '../schema/types.js';

// ─── Types ──────────────────────────────────────────────────────

export type DriftItemType =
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
  | 'seed'
  | 'extension'
  | 'partition';

export type DriftStatus = 'missing_in_db' | 'missing_in_yaml' | 'different';

export interface DriftItem {
  type: DriftItemType;
  object: string;
  status: DriftStatus;
  expected?: string;
  actual?: string;
  detail?: string;
}

export interface DriftReport {
  items: DriftItem[];
  summary: { total: number; byType: Record<string, number> };
}

// ─── Seed Hydration ────────────────────────────────────────────

/**
 * Query the database for actual seed data and attach it to the actual table state.
 * For each desired table with seeds, queries the matching rows by PK and sets
 * them on the actual table so drift detection can compare them.
 */
export async function hydrateActualSeeds(
  client: PoolClient,
  desiredTables: TableSchema[],
  actualTables: Map<string, TableSchema>,
  pgSchema: string,
): Promise<void> {
  for (const dt of desiredTables) {
    if (!dt.seeds || dt.seeds.length === 0) continue;
    const at = actualTables.get(dt.table);
    if (!at) continue;

    // Match each seed the same way apply does — PK if the seed columns cover
    // it, else the best covered unique key (issue #68). Matching PK-only here
    // would run `WHERE "<pk>" = NULL` for natural-key seeds that omit a serial
    // PK, find zero rows, and falsely report `different`.
    const matchCols = resolveSeedMatchColumns(dt, dt.seeds);
    if (matchCols.length === 0) continue;

    const seedCols = [...new Set(dt.seeds.flatMap((row) => Object.keys(row)))];

    const rows: Record<string, unknown>[] = [];
    for (const seed of dt.seeds) {
      const whereParts: string[] = [];
      const params: unknown[] = [];
      for (let i = 0; i < matchCols.length; i++) {
        params.push(seed[matchCols[i]]);
        whereParts.push(`"${matchCols[i]}" = $${i + 1}`);
      }

      const colList = seedCols.map((c) => `"${c}"`).join(', ');
      const sql = `SELECT ${colList} FROM "${pgSchema}"."${dt.table}" WHERE ${whereParts.join(' AND ')} LIMIT 1`;
      const result = await client.query(sql, params);
      if (result.rows.length > 0) {
        rows.push(result.rows[0] as Record<string, unknown>);
      }
    }

    at.seeds = rows;
  }
}

// ─── Main ───────────────────────────────────────────────────────

export function detectDrift(desired: DesiredState, actual: ActualState): DriftReport {
  const items: DriftItem[] = [];

  items.push(...driftExtensions(desired.extensions, actual.extensions));
  items.push(...driftEnums(desired.enums, actual.enums));
  items.push(...driftRoles(desired.roles, actual.roles, collectReferencedRoles(desired)));
  items.push(...driftFunctions(desired.functions, actual.functions));
  // Objects a table's YAML declares unmanaged aren't drift — another author owns them (#77).
  const { tables } = separateUnmanaged(desired.tables, actual.tables);
  items.push(...driftTables(desired.tables, tables));
  items.push(...driftPartitions(desired.tables, actual.tables));
  items.push(...driftPartitionSchedule(desired.tables, desired.extensions, actual.partitionMaintenance));
  items.push(...driftViews(desired.views, actual.views));
  items.push(...driftMaterializedViews(desired.materializedViews, actual.materializedViews));

  const byType: Record<string, number> = {};
  for (const item of items) {
    byType[item.type] = (byType[item.type] || 0) + 1;
  }

  return { items, summary: { total: items.length, byType } };
}

// ─── Extensions ─────────────────────────────────────────────────

function driftExtensions(desired: DesiredState['extensions'], actual: string[]): DriftItem[] {
  const items: DriftItem[] = [];
  const desiredExts = desired?.extensions ?? [];
  const desiredNames = new Set(desiredExts.map((e) => e.name));

  for (const ext of desiredExts) {
    if (!actual.includes(ext.name)) {
      items.push({ type: 'extension', object: ext.name, status: 'missing_in_db' });
    }
  }
  for (const ext of actual) {
    if (!desiredNames.has(ext)) {
      items.push({ type: 'extension', object: ext, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Partition maintenance ──────────────────────────────────────

function describePartitions(p: PartitionsDef): string {
  return `granularity=${p.granularity} window=[${p.window[0]}, ${p.window[1]}] default=${p.default !== false} keep=${p.retention_keep_table !== false}`;
}

/** Drift in a partitioned table's pg_partman config (window / retention / default). */
function driftPartitions(desired: TableSchema[], actual: Map<string, TableSchema>): DriftItem[] {
  const items: DriftItem[] = [];
  for (const dt of desired) {
    if (!dt.partitions) continue;
    const at = actual.get(dt.table);
    if (!at) continue; // the table itself is missing — driftTables already reports it
    if (!at.partitions) {
      items.push({
        type: 'partition',
        object: dt.table,
        status: 'missing_in_db',
        expected: describePartitions(dt.partitions),
        detail: 'not registered with pg_partman',
      });
      continue;
    }
    if (!partitionsConverged(dt.partitions, at.partitions)) {
      items.push({
        type: 'partition',
        object: dt.table,
        status: 'different',
        expected: describePartitions(dt.partitions),
        actual: describePartitions(at.partitions),
      });
    }
  }
  return items;
}

/**
 * Drift in the global pg_cron maintenance schedule. Mirrors the planner: only
 * relevant when a partitioned table is managed and pg_cron is declared; the
 * schedule defaults to '@daily'.
 */
function driftPartitionSchedule(
  desiredTables: TableSchema[],
  extensions: ExtensionsSchema | null,
  actualMaintenance: { schedule: string } | null | undefined,
): DriftItem[] {
  if (!desiredTables.some((t) => t.partitions)) return [];
  if (!(extensions?.extensions ?? []).some((e) => e.name === 'pg_cron')) return [];

  const expected = extensions?.partition_maintenance?.schedule ?? '@daily';
  const actual = actualMaintenance?.schedule;
  if (actual === expected) return [];
  return [
    {
      type: 'partition',
      object: 'maintenance_schedule',
      status: actual ? 'different' : 'missing_in_db',
      expected,
      ...(actual ? { actual } : {}),
    },
  ];
}

// ─── Enums ──────────────────────────────────────────────────────

function driftEnums(desired: EnumSchema[], actual: Map<string, EnumSchema>): DriftItem[] {
  const items: DriftItem[] = [];

  for (const de of desired) {
    const ae = actual.get(de.name);
    if (!ae) {
      items.push({ type: 'enum', object: de.name, status: 'missing_in_db' });
    } else {
      const dv = de.values.join(', ');
      const av = ae.values.join(', ');
      if (dv !== av) {
        items.push({
          type: 'enum',
          object: de.name,
          status: 'different',
          expected: dv,
          actual: av,
          detail: `Values differ: expected [${dv}], actual [${av}]`,
        });
      }
    }
  }
  for (const [name] of actual) {
    if (!desired.find((e) => e.name === name)) {
      items.push({ type: 'enum', object: name, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Roles ──────────────────────────────────────────────────────

/**
 * Roles the schema actually manages or depends on: every declared role, the
 * groups they're members of, and every grantee named by a table/column grant,
 * policy `to`, or function grant. Roles are **cluster-global** in PostgreSQL —
 * `getExistingRoles` returns every non-system role in the whole cluster, which
 * includes roles owned by other databases/applications (and, in the test suite,
 * roles created by other test files running in parallel). The planner never
 * drops an undeclared role (`diffRoles` only ever creates/alters roles it's
 * told about), so flagging every unrelated cluster role as `missing_in_yaml`
 * reports drift that `plan` would never act on. Scoping the "undeclared role"
 * check to this set keeps drift aligned with what the planner manages.
 */
function collectReferencedRoles(desired: DesiredState): Set<string> {
  const roles = new Set<string>();
  const addList = (to: string | undefined) => {
    if (!to) return;
    for (const r of to.split(',')) {
      const name = r.trim();
      // PUBLIC is a pseudo-role, never a real cluster role row — skip it.
      if (name && name.toLowerCase() !== 'public') roles.add(name);
    }
  };

  for (const role of desired.roles) {
    roles.add(role.role);
    for (const group of role.in ?? []) roles.add(group);
  }
  for (const table of desired.tables) {
    for (const grant of table.grants ?? []) addList(grant.to);
    for (const policy of table.policies ?? []) addList(policy.to);
  }
  for (const fn of desired.functions) {
    for (const grant of fn.grants ?? []) addList(grant.to);
  }
  return roles;
}

function driftRoles(desired: RoleSchema[], actual: Map<string, RoleSchema>, referencedRoles: Set<string>): DriftItem[] {
  const items: DriftItem[] = [];

  for (const dr of desired) {
    const ar = actual.get(dr.role);
    if (!ar) {
      items.push({ type: 'role', object: dr.role, status: 'missing_in_db' });
    } else {
      const diffs: string[] = [];
      if (dr.login !== undefined && dr.login !== ar.login) diffs.push('login');
      if (dr.superuser !== undefined && dr.superuser !== ar.superuser) diffs.push('superuser');
      if (dr.createdb !== undefined && dr.createdb !== ar.createdb) diffs.push('createdb');
      if (dr.createrole !== undefined && dr.createrole !== ar.createrole) diffs.push('createrole');
      if (dr.inherit !== undefined && dr.inherit !== ar.inherit) diffs.push('inherit');
      if (dr.bypassrls !== undefined && dr.bypassrls !== ar.bypassrls) diffs.push('bypassrls');
      if (dr.replication !== undefined && dr.replication !== ar.replication) diffs.push('replication');
      if (dr.connection_limit !== undefined && dr.connection_limit !== ar.connection_limit)
        diffs.push('connection_limit');
      // Membership comparison
      const dMemberships = (dr.in || []).sort().join(',');
      const aMemberships = (ar.in || []).sort().join(',');
      if (dMemberships !== aMemberships) diffs.push('membership');
      if (diffs.length > 0) {
        items.push({
          type: 'role',
          object: dr.role,
          status: 'different',
          detail: `Attributes differ: ${diffs.join(', ')}`,
        });
      }
    }
  }
  for (const [name] of actual) {
    // Only flag an undeclared role if the schema actually references it.
    // Unrelated cluster-global roles are not this schema's concern, and the
    // planner never drops them — see collectReferencedRoles.
    if (!desired.find((r) => r.role === name) && referencedRoles.has(name)) {
      items.push({ type: 'role', object: name, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Functions ──────────────────────────────────────────────────

function driftFunctions(desired: FunctionSchema[], actual: Map<string, FunctionSchema>): DriftItem[] {
  const items: DriftItem[] = [];

  for (const df of desired) {
    const af = actual.get(df.name);
    if (!af) {
      items.push({ type: 'function', object: df.name, status: 'missing_in_db' });
    } else {
      const diffs: string[] = [];
      if (normalizeWhitespace(df.body) !== normalizeWhitespace(af.body)) diffs.push('body');
      if (normalizeFunctionType(df.returns) !== normalizeFunctionType(af.returns)) diffs.push('returns');
      if ((df.security || 'invoker') !== (af.security || 'invoker')) diffs.push('security');
      if ((df.volatility || 'volatile') !== (af.volatility || 'volatile')) diffs.push('volatility');
      if ((df.parallel || 'unsafe') !== (af.parallel || 'unsafe')) diffs.push('parallel');
      if (!!df.strict !== !!af.strict) diffs.push('strict');
      if (!!df.leakproof !== !!af.leakproof) diffs.push('leakproof');
      if ((df.cost ?? null) !== (af.cost ?? null)) diffs.push('cost');
      if ((df.rows ?? null) !== (af.rows ?? null)) diffs.push('rows');
      if (!functionSetsEqual(df.set, af.set)) diffs.push('set');
      const dArgs = (df.args || []).map((a) => `${a.name}:${normalizeFunctionType(a.type)}`).join(',');
      const aArgs = (af.args || []).map((a) => `${a.name}:${normalizeFunctionType(a.type)}`).join(',');
      if (dArgs !== aArgs) diffs.push('args');
      if (diffs.length > 0) {
        items.push({
          type: 'function',
          object: df.name,
          status: 'different',
          detail: `Differs in: ${diffs.join(', ')}`,
        });
      }
    }
  }
  for (const [name] of actual) {
    if (!desired.find((f) => f.name === name)) {
      items.push({ type: 'function', object: name, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Tables ─────────────────────────────────────────────────────

function driftTables(desired: TableSchema[], actual: Map<string, TableSchema>): DriftItem[] {
  const items: DriftItem[] = [];

  for (const dt of desired) {
    const at = actual.get(dt.table);
    if (!at) {
      items.push({ type: 'table', object: dt.table, status: 'missing_in_db' });
    } else {
      items.push(...driftPrimaryKey(dt.table, dt, at));
      items.push(...driftStorageParameters(dt, at));
      // Introspection folds a plain single-column UNIQUE constraint into its
      // column, so fold the desired side by the same rule before comparing:
      // the `indexes:` and column-level forms of one constraint must compare
      // equal (issue #91).
      const folded = foldColumnLevelUniques(dt);
      items.push(...driftColumns(dt.table, folded.columns, at.columns));
      items.push(...driftForeignKeys(dt.table, dt.columns, at.columns));
      items.push(...driftCompositeForeignKeys(dt.table, dt.foreign_keys || [], at.foreign_keys || []));
      // driftIndexes covers both plain unique indexes and constraint-backed
      // ones (`as_constraint: true`). No separate driftUniqueConstraints —
      // the unification happens at the data-model level.
      items.push(...driftIndexes(dt.table, folded.indexes, at.indexes || [], folded.columns));
      items.push(...driftChecks(dt.table, dt.checks || [], at.checks || []));
      items.push(
        ...driftExclusionConstraints(dt.table, dt.exclusion_constraints || [], at.exclusion_constraints || []),
      );
      items.push(...driftTriggers(dt.table, dt.triggers || [], at.triggers || []));
      items.push(...driftRls(dt, at));
      items.push(...driftPolicies(dt.table, dt.policies || [], at.policies || []));
      items.push(...driftGrants(dt.table, dt.grants || [], at.grants || []));
      items.push(...driftSeeds(dt, at.seeds));
      items.push(...driftTableComment(dt.table, dt.comment, at.comment));
    }
  }
  for (const [name] of actual) {
    if (!desired.find((t) => t.table === name)) {
      items.push({ type: 'table', object: name, status: 'missing_in_yaml' });
    }
  }
  return items;
}

function driftRls(desired: TableSchema, actual: TableSchema): DriftItem[] {
  const items: DriftItem[] = [];
  const wantRls = !!desired.rls || !!(desired.policies && desired.policies.length > 0);
  const haveRls = !!actual.rls;
  if (wantRls !== haveRls) {
    items.push({
      type: 'table',
      object: desired.table,
      status: 'different',
      expected: wantRls ? 'rls enabled' : 'rls disabled',
      actual: haveRls ? 'rls enabled' : 'rls disabled',
      detail: `RLS: expected ${wantRls ? 'enabled' : 'disabled'}, actual ${haveRls ? 'enabled' : 'disabled'}`,
    });
  }
  const wantForce = !!desired.force_rls;
  const haveForce = !!actual.force_rls;
  if (wantForce !== haveForce) {
    items.push({
      type: 'table',
      object: desired.table,
      status: 'different',
      expected: wantForce ? 'force_rls enabled' : 'force_rls disabled',
      actual: haveForce ? 'force_rls enabled' : 'force_rls disabled',
      detail: `force_rls: expected ${wantForce ? 'enabled' : 'disabled'}, actual ${haveForce ? 'enabled' : 'disabled'}`,
    });
  }
  return items;
}

/** Only for a table whose YAML has `storage:`; one without it is not managed (#79). */
function driftStorageParameters(desired: TableSchema, actual: TableSchema): DriftItem[] {
  if (!desired.storage) return [];
  const live = actual.storage ?? {};
  const items: DriftItem[] = [];
  for (const [name, value] of Object.entries(desired.storage)) {
    const object = `${desired.table}.storage.${name}`;
    if (!(name in live)) {
      items.push({ type: 'table', object, status: 'missing_in_db', expected: String(value) });
    } else if (!storageValuesEqual(value, live[name])) {
      items.push({
        type: 'table',
        object,
        status: 'different',
        expected: String(value),
        actual: String(live[name]),
        detail: `${name}: expected ${value}, actual ${live[name]}`,
      });
    }
  }
  for (const [name, value] of Object.entries(live)) {
    if (!(name in desired.storage)) {
      items.push({
        type: 'table',
        object: `${desired.table}.storage.${name}`,
        status: 'missing_in_yaml',
        actual: String(value),
      });
    }
  }
  return items;
}

function driftPrimaryKey(table: string, desiredTable: TableSchema, actualTable: TableSchema): DriftItem[] {
  const desired = primaryKeyColumns(desiredTable);
  const actual = primaryKeyColumns(actualTable);
  const items: DriftItem[] = [];
  const dPk = desired.join(', ');
  const aPk = actual.join(', ');
  if (dPk !== aPk) {
    if (dPk && !aPk) {
      items.push({
        type: 'constraint',
        object: `${table}.primary_key`,
        status: 'missing_in_db',
        expected: `(${dPk})`,
        detail: `Primary key expected: (${dPk})`,
      });
    } else if (!dPk && aPk) {
      items.push({
        type: 'constraint',
        object: `${table}.primary_key`,
        status: 'missing_in_yaml',
        actual: `(${aPk})`,
        detail: `Primary key in DB: (${aPk})`,
      });
    } else {
      items.push({
        type: 'constraint',
        object: `${table}.primary_key`,
        status: 'different',
        expected: `(${dPk})`,
        actual: `(${aPk})`,
        detail: `Primary key differs: expected (${dPk}), actual (${aPk})`,
      });
    }
  }
  // PK constraint name drift
  const dName = desiredTable.primary_key_name;
  const aName = actualTable.primary_key_name;
  if (dName && dName !== aName) {
    items.push({
      type: 'constraint',
      object: `${table}.primary_key`,
      status: 'different',
      expected: dName,
      actual: aName ?? '(default)',
      detail: `PK constraint name differs: expected ${dName}, actual ${aName ?? '(default)'}`,
    });
  }
  return items;
}

function driftColumns(table: string, desired: ColumnDef[], actual: ColumnDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualMap = new Map(actual.map((c) => [c.name, c]));
  const desiredMap = new Map(desired.map((c) => [c.name, c]));

  for (const dc of desired) {
    const ac = actualMap.get(dc.name);
    if (!ac) {
      items.push({ type: 'column', object: `${table}.${dc.name}`, status: 'missing_in_db' });
    } else {
      // Type
      if (normalizeTypeName(dc.type) !== normalizeTypeName(ac.type)) {
        items.push({
          type: 'column',
          object: `${table}.${dc.name}`,
          status: 'different',
          expected: dc.type,
          actual: ac.type,
          detail: `Type: expected ${dc.type}, actual ${ac.type}`,
        });
      }
      // Nullable — skip for primary key columns. A PK column is implicitly
      // NOT NULL, so the introspected side reports `nullable: false` while YAML
      // that omits `nullable` defaults to true. The planner exempts PK columns
      // here (diffColumn), so drift must too or it over-reports (issue #66).
      const isPrimaryKey = dc.primary_key || ac.primary_key;
      const dNullable = dc.nullable !== false;
      const aNullable = ac.nullable !== false;
      if (!isPrimaryKey && dNullable !== aNullable) {
        items.push({
          type: 'column',
          object: `${table}.${dc.name}`,
          status: 'different',
          expected: dNullable ? 'nullable' : 'not null',
          actual: aNullable ? 'nullable' : 'not null',
          detail: `nullable: expected ${dNullable ? 'true' : 'false'}, actual ${aNullable ? 'true' : 'false'}`,
        });
      }
      // Default
      const dDefault = dc.default !== undefined ? String(dc.default) : undefined;
      const aDefault = ac.default !== undefined ? String(ac.default) : undefined;
      const serialType = /^(small)?serial|bigserial$/i.test(dc.type);
      const impliedNextval = serialType && !dDefault && aDefault && /^nextval\(/.test(aDefault);
      if (dDefault !== aDefault && !impliedNextval) {
        items.push({
          type: 'column',
          object: `${table}.${dc.name}`,
          status: 'different',
          expected: dDefault ?? '(none)',
          actual: aDefault ?? '(none)',
          detail: `default: expected ${dDefault ?? '(none)'}, actual ${aDefault ?? '(none)'}`,
        });
      }
      // Serial sequence width — a bigserial/serial/smallserial column's backing
      // sequence must match its declared width. An in-place `ALTER COLUMN TYPE`
      // widens the column but not the sequence, so a bigint column can be backed
      // by an integer sequence that overflows at 2.1B (issue #66 follow-up).
      const dSeqWidth = serialSequenceWidth(dc.type);
      if (dSeqWidth && ac.sequence_type && ac.sequence_type !== dSeqWidth) {
        items.push({
          type: 'column',
          object: `${table}.${dc.name}`,
          status: 'different',
          expected: dSeqWidth,
          actual: ac.sequence_type,
          detail: `sequence type: expected ${dSeqWidth}, actual ${ac.sequence_type}`,
        });
      }
      // Unique, and when both sides have it, under which name
      const dUnique = !!dc.unique;
      const aUnique = !!ac.unique;
      const defaultUniqueName = `${table}_${dc.name}_key`;
      const dUniqueName = dc.unique_name ?? defaultUniqueName;
      const aUniqueName = ac.unique_name ?? defaultUniqueName;
      if (dUnique && aUnique && dUniqueName !== aUniqueName) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          expected: dUniqueName,
          actual: aUniqueName,
          detail: `unique_name differs: expected ${dUniqueName}, actual ${aUniqueName}`,
        });
      } else if (dUnique !== aUnique) {
        items.push({
          type: 'constraint',
          object: `${table}.${dUnique ? dUniqueName : aUniqueName}`,
          status: dUnique ? 'missing_in_db' : 'missing_in_yaml',
          expected: dUnique ? 'unique' : 'not unique',
          actual: aUnique ? 'unique' : 'not unique',
          detail: `unique on ${dc.name}: expected ${dUnique}, actual ${aUnique}`,
        });
      }
      // Generated column expression
      const dGenerated = dc.generated ?? undefined;
      const aGenerated = ac.generated ?? undefined;
      if ((dGenerated || '') !== (aGenerated || '')) {
        items.push({
          type: 'column',
          object: `${table}.${dc.name}`,
          status:
            dGenerated && !aGenerated ? 'missing_in_db' : !dGenerated && aGenerated ? 'missing_in_yaml' : 'different',
          expected: dGenerated ?? '(none)',
          actual: aGenerated ?? '(none)',
          detail: `generated: expected ${dGenerated ?? '(none)'}, actual ${aGenerated ?? '(none)'}`,
        });
      }
    }
  }

  for (const ac of actual) {
    if (!desiredMap.has(ac.name)) {
      items.push({ type: 'column', object: `${table}.${ac.name}`, status: 'missing_in_yaml' });
    }
  }
  return items;
}

/**
 * The table's columns and indexes with every `indexes:` entry that a column's
 * `unique` can express folded into that column, mirroring introspection. An
 * entry stays in `indexes` when its column already declares `unique` itself.
 */
function foldColumnLevelUniques(dt: TableSchema): { columns: ColumnDef[]; indexes: IndexDef[] } {
  const columns = dt.columns.map((c) => ({ ...c }));
  const indexes: IndexDef[] = [];
  for (const idx of dt.indexes ?? []) {
    const col = isColumnLevelUnique(idx) ? columns.find((c) => c.name === idx.columns[0]) : undefined;
    if (col && !col.unique) {
      col.unique = true;
      const name = idx.name || defaultIndexName(dt.table, idx);
      if (name !== `${dt.table}_${col.name}_key`) col.unique_name = name;
      continue;
    }
    indexes.push(idx);
  }
  return { columns, indexes };
}

function driftIndexes(table: string, desired: IndexDef[], actual: IndexDef[], columns: ColumnDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualByName = new Map<string, IndexDef>();
  for (const idx of actual) {
    if (idx.name) actualByName.set(idx.name, idx);
  }

  // Build set of constraint names managed at the column level (`unique: true`
  // on a ColumnDef). The introspector surfaces single-column uniques as a
  // column-level flag rather than as an `indexes:` entry, so a desired
  // `indexes:` entry whose name matches one is satisfied by the column-level
  // constraint and not reported as missing.
  const columnLevelUniqueNames = new Set<string>();
  for (const col of columns) {
    if (col.unique) {
      columnLevelUniqueNames.add(col.unique_name || `${table}_${col.name}_key`);
    }
  }

  // Whether to report as a 'constraint' or 'index' drift item — preserves
  // the pre-unification semantic distinction. as_constraint indexes are
  // surfaced as constraints (since that's what they are in PG), the rest
  // as plain indexes.
  const itemType = (idx: IndexDef): 'index' | 'constraint' =>
    idx.unique && idx.as_constraint ? 'constraint' : 'index';
  const objectName = (idx: IndexDef, name: string): string =>
    itemType(idx) === 'constraint' ? `${table}.${name}` : name;

  for (const idx of desired) {
    const name = idx.name || defaultIndexName(table, idx);
    if (columnLevelUniqueNames.has(name)) continue;
    const ai = actualByName.get(name);
    if (!ai) {
      items.push({ type: itemType(idx), object: objectName(idx, name), status: 'missing_in_db' });
    } else {
      const diffs: string[] = [];
      if (indexKeysIdentity(idx) !== indexKeysIdentity(ai)) diffs.push('columns');
      if (Boolean(idx.unique) !== Boolean(ai.unique)) diffs.push('unique');
      if ((idx.method || 'btree') !== (ai.method || 'btree')) diffs.push('method');
      if (normalizeIndexClause(idx.where) !== normalizeIndexClause(ai.where)) diffs.push('where');
      if (Boolean(idx.nulls_not_distinct) !== Boolean(ai.nulls_not_distinct)) diffs.push('nulls_not_distinct');
      if (Boolean(idx.as_constraint) !== Boolean(ai.as_constraint)) diffs.push('as_constraint');
      if ((idx.deferrable || null) !== (ai.deferrable || null)) diffs.push('deferrable');
      if (ai.invalid) diffs.push('invalid (enforces nothing)');
      if (diffs.length > 0) {
        items.push({
          type: itemType(idx),
          object: objectName(idx, name),
          status: 'different',
          detail: `${itemType(idx) === 'constraint' ? 'Constraint' : 'Index'} differs: ${diffs.join(', ')}`,
        });
      }
    }
  }

  const desiredNames = new Set(desired.map((idx) => idx.name || defaultIndexName(table, idx)));
  for (const idx of actual) {
    if (idx.name && !desiredNames.has(idx.name)) {
      items.push({ type: itemType(idx), object: objectName(idx, idx.name), status: 'missing_in_yaml' });
    }
  }
  return items;
}

function driftChecks(table: string, desired: CheckDef[], actual: CheckDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualByName = new Map(actual.map((c) => [c.name, c]));

  for (const chk of desired) {
    const act = actualByName.get(chk.name);
    if (!act) {
      items.push({ type: 'constraint', object: `${table}.${chk.name}`, status: 'missing_in_db' });
      // Use the planner's own check normalizer so drift and plan agree exactly
      // (issue #66). The build step also round-trips the desired side through PG
      // (normalizeCheckExpressions); this inline pass mirrors the planner's
      // diffChecks, which strips PG's redundant `::character varying::text` and
      // `]::text[]` casts on top of the round-trip.
    } else if (normalizeCheckExpression(chk.expression) !== normalizeCheckExpression(act.expression)) {
      items.push({
        type: 'constraint',
        object: `${table}.${chk.name}`,
        status: 'different',
        expected: chk.expression,
        actual: act.expression,
        detail: `check expression: expected "${chk.expression}", actual "${act.expression}"`,
      });
    }
  }

  const desiredNames = new Set(desired.map((c) => c.name));
  for (const chk of actual) {
    if (!desiredNames.has(chk.name)) {
      items.push({ type: 'constraint', object: `${table}.${chk.name}`, status: 'missing_in_yaml' });
    }
  }
  return items;
}

function driftTriggers(table: string, desired: TriggerDef[], actual: TriggerDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualByName = new Map(actual.map((t) => [t.name, t]));

  for (const trg of desired) {
    const act = actualByName.get(trg.name);
    if (!act) {
      items.push({ type: 'trigger', object: `${table}.${trg.name}`, status: 'missing_in_db' });
    } else if (triggersDiffer(trg, act)) {
      items.push({ type: 'trigger', object: `${table}.${trg.name}`, status: 'different' });
    }
  }

  const desiredNames = new Set(desired.map((t) => t.name));
  for (const trg of actual) {
    if (!desiredNames.has(trg.name)) {
      items.push({ type: 'trigger', object: `${table}.${trg.name}`, status: 'missing_in_yaml' });
    }
  }
  return items;
}

function triggersDiffer(desired: TriggerDef, actual: TriggerDef): boolean {
  if (desired.timing !== actual.timing) return true;
  if ((desired.for_each || 'ROW') !== (actual.for_each || 'ROW')) return true;
  if ((desired.when || '') !== (actual.when || '')) return true;
  if (desired.function !== actual.function) return true;
  const dEvents = [...desired.events].sort().join(',');
  const aEvents = [...actual.events].sort().join(',');
  if (dEvents !== aEvents) return true;
  return false;
}

function driftPolicies(table: string, desired: PolicyDef[], actual: PolicyDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualByName = new Map(actual.map((p) => [p.name, p]));

  for (const pol of desired) {
    const act = actualByName.get(pol.name);
    if (!act) {
      items.push({ type: 'policy', object: `${table}.${pol.name}`, status: 'missing_in_db' });
    } else {
      // Compare attributes
      const details: string[] = [];
      const dPermissive = pol.permissive !== false;
      const aPermissive = act.permissive !== false;
      if (dPermissive !== aPermissive) {
        details.push(`permissive: expected ${dPermissive}, actual ${aPermissive}`);
      }
      if ((pol.for || 'ALL') !== (act.for || 'ALL')) {
        details.push(`for: expected ${pol.for || 'ALL'}, actual ${act.for || 'ALL'}`);
      }
      // Normalize roles the way the planner does — PG stores `PUBLIC` as the
      // lowercase `public` and a role list is order-insensitive, so a raw
      // string compare over-reports (issue #66).
      if (normalizePolicyRoles(pol.to) !== normalizePolicyRoles(act.to)) {
        details.push(`to: expected ${pol.to}, actual ${act.to}`);
      }
      if ((pol.using || '') !== (act.using || '')) {
        details.push(`using: expected ${pol.using || '(none)'}, actual ${act.using || '(none)'}`);
      }
      if ((pol.check || '') !== (act.check || '')) {
        details.push(`check: expected ${pol.check || '(none)'}, actual ${act.check || '(none)'}`);
      }
      if (details.length > 0) {
        items.push({
          type: 'policy',
          object: `${table}.${pol.name}`,
          status: 'different',
          detail: details.join('; '),
        });
      }
    }
  }

  const desiredNames = new Set(desired.map((p) => p.name));
  for (const pol of actual) {
    if (!desiredNames.has(pol.name)) {
      items.push({ type: 'policy', object: `${table}.${pol.name}`, status: 'missing_in_yaml' });
    }
  }
  return items;
}

function driftTableComment(table: string, desired?: string, actual?: string): DriftItem[] {
  if (desired && desired !== actual) {
    return [
      {
        type: 'comment',
        object: table,
        status: 'different',
        expected: desired,
        actual: actual ?? '(none)',
        detail: `Table comment: expected "${desired}", actual "${actual ?? '(none)'}"`,
      },
    ];
  }
  return [];
}

// ─── Views ──────────────────────────────────────────────────────

function driftViews(desired: ViewSchema[], actual: Map<string, ViewSchema>): DriftItem[] {
  const items: DriftItem[] = [];

  for (const dv of desired) {
    const av = actual.get(dv.name);
    if (!av) {
      items.push({ type: 'view', object: dv.name, status: 'missing_in_db' });
    } else if (normalizeWhitespace(dv.query) !== normalizeWhitespace(av.query)) {
      items.push({
        type: 'view',
        object: dv.name,
        status: 'different',
        expected: dv.query,
        actual: av.query,
        detail: 'View query differs',
      });
    }
    // Compare grants on views
    if (av && dv.grants) {
      items.push(...driftGrants(dv.name, dv.grants, av.grants ?? []));
    }
  }
  for (const [name] of actual) {
    if (!desired.find((v) => v.name === name)) {
      items.push({ type: 'view', object: name, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Materialized Views ─────────────────────────────────────────

function driftMaterializedViews(
  desired: MaterializedViewSchema[],
  actual: Map<string, MaterializedViewSchema>,
): DriftItem[] {
  const items: DriftItem[] = [];

  for (const dv of desired) {
    const av = actual.get(dv.name);
    if (!av) {
      items.push({ type: 'materialized_view', object: dv.name, status: 'missing_in_db' });
    } else if (normalizeWhitespace(dv.query) !== normalizeWhitespace(av.query)) {
      items.push({
        type: 'materialized_view',
        object: dv.name,
        status: 'different',
        expected: dv.query,
        actual: av.query,
        detail: 'Materialized view query differs',
      });
    }
  }
  for (const [name] of actual) {
    if (!desired.find((v) => v.name === name)) {
      items.push({ type: 'materialized_view', object: name, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Foreign Keys ───────────────────────────────────────────────

function driftForeignKeys(table: string, desired: ColumnDef[], actual: ColumnDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualMap = new Map(actual.map((c) => [c.name, c]));

  for (const dc of desired) {
    const ac = actualMap.get(dc.name);
    if (!ac) continue; // column-level drift already reported
    const dRef = dc.references;
    const aRef = ac.references;
    if (dRef && !aRef) {
      items.push({
        type: 'constraint',
        object: `${table}.${dc.name}`,
        status: 'different',
        detail: `FK expected on ${dc.name} -> ${dRef.table}.${dRef.column}, not present in DB`,
      });
    } else if (!dRef && aRef) {
      items.push({
        type: 'constraint',
        object: `${table}.${dc.name}`,
        status: 'different',
        detail: `FK on ${dc.name} -> ${aRef.table}.${aRef.column} exists in DB but not in YAML`,
      });
    } else if (dRef && aRef) {
      if (dRef.table !== aRef.table || dRef.column !== aRef.column) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          detail: `FK target differs: expected ${dRef.table}.${dRef.column}, actual ${aRef.table}.${aRef.column}`,
        });
      }
      // Compare FK schema references
      const dSchema = dRef.schema || '';
      const aSchema = aRef.schema || '';
      if (dSchema !== aSchema) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          detail: `FK schema differs: expected ${dSchema || '(default)'}, actual ${aSchema || '(default)'}`,
        });
      }
      // Compare FK options
      const dOnDelete = dRef.on_delete || 'NO ACTION';
      const aOnDelete = aRef.on_delete || 'NO ACTION';
      if (dOnDelete !== aOnDelete) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          detail: `FK on_delete differs: expected ${dOnDelete}, actual ${aOnDelete}`,
        });
      }
      const dOnUpdate = dRef.on_update || 'NO ACTION';
      const aOnUpdate = aRef.on_update || 'NO ACTION';
      if (dOnUpdate !== aOnUpdate) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          detail: `FK on_update differs: expected ${dOnUpdate}, actual ${aOnUpdate}`,
        });
      }
      const dDeferrable = dRef.deferrable || false;
      const aDeferrable = aRef.deferrable || false;
      if (dDeferrable !== aDeferrable) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          detail: `FK deferrable differs: expected ${dDeferrable}, actual ${aDeferrable}`,
        });
      }
      if (dDeferrable && aDeferrable) {
        const dDeferred = dRef.initially_deferred || false;
        const aDeferred = aRef.initially_deferred || false;
        if (dDeferred !== aDeferred) {
          items.push({
            type: 'constraint',
            object: `${table}.${dc.name}`,
            status: 'different',
            detail: `FK initially_deferred differs: expected ${dDeferred}, actual ${aDeferred}`,
          });
        }
      }
      // FK constraint name drift
      if (dRef.name && dRef.name !== aRef.name) {
        items.push({
          type: 'constraint',
          object: `${table}.${dc.name}`,
          status: 'different',
          detail: `FK name differs: expected ${dRef.name}, actual ${aRef.name ?? '(default)'}`,
        });
      }
    }
  }
  return items;
}

/** Match key for a composite FK — which local columns reference which target. */
function compositeFkMatch(fk: ForeignKeyDef): string {
  return [fk.columns.join(','), fk.references.schema || '', fk.references.table, fk.references.columns.join(',')].join(
    '->',
  );
}

/** Drift for table-level composite (multi-column) foreign keys. */
function driftCompositeForeignKeys(table: string, desired: ForeignKeyDef[], actual: ForeignKeyDef[]): DriftItem[] {
  const items: DriftItem[] = [];
  const actualByMatch = new Map(actual.map((fk) => [compositeFkMatch(fk), fk]));
  const desiredMatches = new Set(desired.map(compositeFkMatch));

  for (const fk of desired) {
    const label = `${table}.(${fk.columns.join(',')})`;
    const target = `${fk.references.table}.(${fk.references.columns.join(',')})`;
    const aFk = actualByMatch.get(compositeFkMatch(fk));
    if (!aFk) {
      items.push({ type: 'constraint', object: label, status: 'missing_in_db', detail: `composite FK -> ${target}` });
      continue;
    }
    const diffs: string[] = [];
    if ((fk.on_delete || 'NO ACTION') !== (aFk.on_delete || 'NO ACTION'))
      diffs.push(`on_delete: expected ${fk.on_delete || 'NO ACTION'}, actual ${aFk.on_delete || 'NO ACTION'}`);
    if ((fk.on_update || 'NO ACTION') !== (aFk.on_update || 'NO ACTION'))
      diffs.push(`on_update: expected ${fk.on_update || 'NO ACTION'}, actual ${aFk.on_update || 'NO ACTION'}`);
    if (Boolean(fk.deferrable) !== Boolean(aFk.deferrable)) diffs.push('deferrable');
    else if (fk.deferrable && Boolean(fk.initially_deferred) !== Boolean(aFk.initially_deferred))
      diffs.push('initially_deferred');
    if (diffs.length > 0) {
      items.push({
        type: 'constraint',
        object: label,
        status: 'different',
        detail: `composite FK ${diffs.join('; ')}`,
      });
    }
  }

  for (const fk of actual) {
    if (!desiredMatches.has(compositeFkMatch(fk))) {
      items.push({
        type: 'constraint',
        object: `${table}.(${fk.columns.join(',')})`,
        status: 'missing_in_yaml',
        detail: `composite FK -> ${fk.references.table}.(${fk.references.columns.join(',')}) exists in DB but not in YAML`,
      });
    }
  }

  return items;
}

// ─── Exclusion Constraints ─────────────────────────────────────

function driftExclusionConstraints(
  table: string,
  desired: ExclusionConstraintDef[],
  actual: ExclusionConstraintDef[],
): DriftItem[] {
  const items: DriftItem[] = [];
  const getName = (ec: ExclusionConstraintDef) =>
    ec.name || `excl_${table}_${ec.elements.map((e) => e.column).join('_')}`;
  const identity = (ec: ExclusionConstraintDef) => {
    const using = (ec.using || 'gist').toLowerCase();
    const elems = ec.elements.map((e) => `${e.column.toLowerCase()}::${e.operator}`).join(',');
    const where = (ec.where || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return `${using}|${elems}|${where}`;
  };

  const actualByName = new Map(actual.map((ec) => [getName(ec), ec]));
  for (const ec of desired) {
    const name = getName(ec);
    const a = actualByName.get(name);
    if (!a) {
      items.push({ type: 'constraint', object: `${table}.${name}`, status: 'missing_in_db' });
    } else if (identity(ec) !== identity(a)) {
      items.push({ type: 'constraint', object: `${table}.${name}`, status: 'different' });
    }
  }
  const desiredNames = new Set(desired.map(getName));
  for (const ec of actual) {
    const name = getName(ec);
    if (!desiredNames.has(name)) {
      items.push({ type: 'constraint', object: `${table}.${name}`, status: 'missing_in_yaml' });
    }
  }
  return items;
}

// ─── Grants ─────────────────────────────────────────────────────

function driftGrants(table: string, desired: GrantDef[], actual: GrantDef[]): DriftItem[] {
  // Normalize both sides first. A single YAML grant block that mixes
  // column-qualified privileges (SELECT/INSERT/UPDATE/REFERENCES) with
  // table-only privileges (DELETE/TRUNCATE/TRIGGER) gets stored in two
  // different Postgres tables (column_privileges + table_privileges); on
  // read-back we see two grants and mismatched keys unless we split the
  // YAML side the same way.
  const nDesired = normalizeGrants(desired);
  const nActual = normalizeGrants(actual);

  const items: DriftItem[] = [];
  const grantKey = (g: GrantDef) => {
    const colsPart = g.columns && g.columns.length > 0 ? `:cols=${[...g.columns].sort().join(',')}` : '';
    return `${g.to}:${[...g.privileges].sort().join(',')}${colsPart}`;
  };
  const actualMap = new Map<string, GrantDef>();
  for (const g of nActual) actualMap.set(grantKey(g), g);
  const desiredMap = new Map<string, GrantDef>();
  for (const g of nDesired) desiredMap.set(grantKey(g), g);

  for (const g of nDesired) {
    const key = grantKey(g);
    const match = actualMap.get(key);
    if (!match) {
      items.push({
        type: 'grant',
        object: `${table}:${g.to}`,
        status: 'missing_in_db',
      });
    } else if (!!g.with_grant_option !== !!match.with_grant_option) {
      items.push({
        type: 'grant',
        object: `${table}:${g.to}`,
        status: 'different',
      });
    }
  }
  for (const g of nActual) {
    if (!desiredMap.has(grantKey(g))) {
      // If the actual grant has columns, check if a table-level desired grant
      // (no columns) covers it — PostgreSQL populates column_privileges for
      // table-level grants, so the introspected column-level grant is redundant.
      // We use a subset check because table-level-only privileges (e.g. DELETE,
      // TRUNCATE) never appear in column_privileges, so the introspected
      // column-level grant may list fewer privileges than the desired grant.
      if (g.columns && g.columns.length > 0) {
        const actualPrivs = g.privileges;
        const coveredByTableLevel = nDesired.some(
          (d) => !d.columns?.length && d.to === g.to && actualPrivs.every((p) => d.privileges.includes(p)),
        );
        if (coveredByTableLevel) continue;
      }
      items.push({
        type: 'grant',
        object: `${table}:${g.to}`,
        status: 'missing_in_yaml',
      });
    }
  }
  return items;
}

// ─── Seeds ──────────────────────────────────────────────────────

function isSqlExpression(val: unknown): boolean {
  return (
    typeof val === 'object' && val !== null && '__sql' in val && typeof (val as { __sql: string }).__sql === 'string'
  );
}

function normalizeSeedValue(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val);
}

function normalizeSeedRow(row: Record<string, unknown>, skip: Set<string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(row)) {
    if (skip.has(key)) continue;
    result[key] = normalizeSeedValue(val);
  }
  return result;
}

/**
 * Compare a table's YAML seeds with the rows the database holds for them.
 * With a match key, each seed row is found by its key and each seeded column
 * that differs is its own item naming table, key and column (#85), e.g.
 * `load_event_types[code=cancelled].name`. Without one, only a table-level
 * difference can be reported.
 */
export function driftSeeds(table: TableSchema, actual?: Record<string, unknown>[]): DriftItem[] {
  const desired = table.seeds ?? [];
  if (desired.length === 0 && (actual?.length ?? 0) === 0) return [];
  // Columns whose desired value is a SQL expression (`{ __sql: '…' }`) can't
  // be compared as static text — String() of an unevaluated expression never
  // equals the stored typed value, so it would flag drift on every run
  // (issue #53). The planner's typed EXCEPT is the authority for whether such
  // seeds changed; exclude these columns from the advisory drift compare.
  const skip = new Set<string>();
  for (const row of desired) {
    for (const [key, val] of Object.entries(row)) {
      if (isSqlExpression(val)) skip.add(key);
    }
  }

  const matchCols = desired.length > 0 ? resolveSeedMatchColumns(table, desired) : [];
  if (matchCols.length === 0 || matchCols.some((c) => skip.has(c))) {
    const dJson = JSON.stringify(desired.map((r) => normalizeSeedRow(r, skip)));
    const aJson = JSON.stringify((actual || []).map((r) => normalizeSeedRow(r, skip)));
    if (dJson === aJson) return [];
    return [
      {
        type: 'seed',
        object: table.table,
        status: 'different',
        expected: `${desired.length} seed rows`,
        actual: `${actual?.length ?? 0} seed rows`,
        detail: `Seed data differs for ${table.table}`,
      },
    ];
  }

  const keyOf = (row: Record<string, unknown>): string =>
    JSON.stringify(matchCols.map((c) => normalizeSeedValue(row[c])));
  const actualByKey = new Map((actual || []).map((r) => [keyOf(r), r]));

  const items: DriftItem[] = [];
  for (const row of desired) {
    const label = `${table.table}[${matchCols.map((c) => `${c}=${normalizeSeedValue(row[c])}`).join(', ')}]`;
    const live = actualByKey.get(keyOf(row));
    if (!live) {
      items.push({
        type: 'seed',
        object: label,
        status: 'missing_in_db',
        detail: `Seed row ${label} is not in the database`,
      });
      continue;
    }
    for (const [col, val] of Object.entries(row)) {
      if (skip.has(col) || matchCols.includes(col)) continue;
      const expected = normalizeSeedValue(val);
      const actualValue = normalizeSeedValue(live[col]);
      if (expected === actualValue) continue;
      items.push({
        type: 'seed',
        object: `${label}.${col}`,
        status: 'different',
        expected,
        actual: actualValue,
        detail: `Seed value differs for ${label}.${col}`,
      });
    }
  }
  return items;
}

// ─── Helpers ────────────────────────────────────────────────────

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
