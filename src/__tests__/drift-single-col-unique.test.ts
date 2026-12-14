import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { detectDrift } from '../drift/index.js';
import { introspectTable } from '../introspect/index.js';
import { parseTable } from '../schema/parser.js';
import { buildPlan, type DesiredState, type ActualState } from '../planner/index.js';
import { generateSql } from '../sql/index.js';

const TEST_URL = process.env.DATABASE_URL!;
const TEST_SCHEMA = `test_drift_sc_uq_${Date.now()}`;

let pool: pg.Pool;
let client: pg.PoolClient;

function emptyActual(): ActualState {
  return {
    tables: new Map(),
    enums: new Map(),
    functions: new Map(),
    views: new Map(),
    materializedViews: new Map(),
    roles: new Map(),
    extensions: [],
  };
}

function emptyDesired(): DesiredState {
  return {
    tables: [],
    enums: [],
    functions: [],
    views: [],
    materializedViews: [],
    roles: [],
    extensions: null,
  };
}

async function applyPlan(desiredState: DesiredState, actualState: ActualState): Promise<void> {
  const plan = buildPlan(desiredState, actualState, { pgSchema: TEST_SCHEMA });
  const sql = generateSql(plan, { pgSchema: TEST_SCHEMA });
  if (sql) {
    await client.query(sql);
  }
}

/** Filter drift items to only constraint and index types (unique-related). */
function uniqueRelatedDrift(items: { type: string; object: string }[]) {
  return items.filter((item) => item.type === 'constraint' || item.type === 'index');
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_URL });
  client = await pool.connect();
  await client.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
});

afterAll(async () => {
  await client.query(`DROP SCHEMA "${TEST_SCHEMA}" CASCADE`);
  client.release();
  await pool.end();
});

describe('drift: single-column unique: true produces zero drift', () => {
  it('reports no constraint/index drift for column-level unique: true after fresh creation', async () => {
    const desired = parseTable(`
table: drift_uq_users
columns:
  - name: id
    type: uuid
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
    unique: true
`);

    const desiredState: DesiredState = { ...emptyDesired(), tables: [desired] };
    await applyPlan(desiredState, emptyActual());

    const introspected = await introspectTable(client, 'drift_uq_users', TEST_SCHEMA);
    const actualState: ActualState = {
      ...emptyActual(),
      tables: new Map([['drift_uq_users', introspected]]),
    };
    const report = detectDrift(desiredState, actualState);

    const related = uniqueRelatedDrift(report.items);
    expect(related).toHaveLength(0);
  });

  it('reports no constraint/index drift for column-level unique: true with custom unique_name', async () => {
    const desired = parseTable(`
table: drift_uq_named
columns:
  - name: id
    type: uuid
    primary_key: true
    nullable: false
  - name: slug
    type: text
    nullable: false
    unique: true
    unique_name: uq_drift_named_slug
`);

    const desiredState: DesiredState = { ...emptyDesired(), tables: [desired] };
    await applyPlan(desiredState, emptyActual());

    const introspected = await introspectTable(client, 'drift_uq_named', TEST_SCHEMA);
    const actualState: ActualState = {
      ...emptyActual(),
      tables: new Map([['drift_uq_named', introspected]]),
    };
    const report = detectDrift(desiredState, actualState);

    const related = uniqueRelatedDrift(report.items);
    expect(related).toHaveLength(0);
  });

  it('reports no constraint/index drift for multi-column constraint-backed unique indexes (no regression)', async () => {
    const desired = parseTable(`
table: drift_uq_multi
columns:
  - name: id
    type: uuid
    primary_key: true
    nullable: false
  - name: first_name
    type: text
    nullable: false
  - name: last_name
    type: text
    nullable: false
indexes:
  - name: uq_drift_multi_name
    columns: [first_name, last_name]
    unique: true
    as_constraint: true
`);

    const desiredState: DesiredState = { ...emptyDesired(), tables: [desired] };
    await applyPlan(desiredState, emptyActual());

    const introspected = await introspectTable(client, 'drift_uq_multi', TEST_SCHEMA);
    const actualState: ActualState = {
      ...emptyActual(),
      tables: new Map([['drift_uq_multi', introspected]]),
    };
    const report = detectDrift(desiredState, actualState);

    const related = uniqueRelatedDrift(report.items);
    expect(related).toHaveLength(0);
  });

  it('detects genuine drift when unique constraint is missing from DB', async () => {
    // Table in DB has no unique constraint on email
    await client.query(`
      CREATE TABLE "${TEST_SCHEMA}".drift_uq_genuine (
        id uuid PRIMARY KEY,
        email text NOT NULL
      )
    `);

    const desired = parseTable(`
table: drift_uq_genuine
columns:
  - name: id
    type: uuid
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
    unique: true
`);

    const introspected = await introspectTable(client, 'drift_uq_genuine', TEST_SCHEMA);
    const desiredState: DesiredState = { ...emptyDesired(), tables: [desired] };
    const actualState: ActualState = {
      ...emptyActual(),
      tables: new Map([['drift_uq_genuine', introspected]]),
    };
    const report = detectDrift(desiredState, actualState);

    // Should report the missing unique constraint
    const related = uniqueRelatedDrift(report.items);
    expect(related.length).toBeGreaterThan(0);
  });
});

describe('drift: a single-column unique declared under indexes: (issue #91)', () => {
  async function driftAgainst(table: string, ddl: string, yaml: string) {
    await client.query(ddl);
    const desiredState: DesiredState = { ...emptyDesired(), tables: [parseTable(yaml)] };
    const actualState: ActualState = {
      ...emptyActual(),
      tables: new Map([[table, await introspectTable(client, table, TEST_SCHEMA)]]),
    };
    return uniqueRelatedDrift(detectDrift(desiredState, actualState).items);
  }

  const indexesYaml = (table: string, name: string) => `
table: ${table}
columns:
  - name: id
    type: uuid
    primary_key: true
  - name: tenant_id
    type: uuid
    nullable: false
indexes:
  - name: ${name}
    columns: [tenant_id]
    unique: true
    as_constraint: true
`;

  it('reports nothing when the database holds it under the default name', async () => {
    const related = await driftAgainst(
      'uq91_default',
      `CREATE TABLE "${TEST_SCHEMA}".uq91_default (id uuid PRIMARY KEY, tenant_id uuid NOT NULL,
         CONSTRAINT uq91_default_tenant_id_key UNIQUE (tenant_id))`,
      indexesYaml('uq91_default', 'uq91_default_tenant_id_key'),
    );
    expect(related).toEqual([]);
  });

  it('reports nothing when the database holds it under a custom name', async () => {
    const related = await driftAgainst(
      'uq91_custom',
      `CREATE TABLE "${TEST_SCHEMA}".uq91_custom (id uuid PRIMARY KEY, tenant_id uuid NOT NULL,
         CONSTRAINT uq91_custom_tenant UNIQUE (tenant_id))`,
      indexesYaml('uq91_custom', 'uq91_custom_tenant'),
    );
    expect(related).toEqual([]);
  });

  it('reports a constraint held under a different name', async () => {
    const related = await driftAgainst(
      'uq91_renamed',
      `CREATE TABLE "${TEST_SCHEMA}".uq91_renamed (id uuid PRIMARY KEY, tenant_id uuid NOT NULL,
         CONSTRAINT uq91_renamed_other UNIQUE (tenant_id))`,
      indexesYaml('uq91_renamed', 'uq91_renamed_tenant_id_key'),
    );
    expect(related).toEqual([
      expect.objectContaining({
        object: 'uq91_renamed.tenant_id',
        status: 'different',
        expected: 'uq91_renamed_tenant_id_key',
        actual: 'uq91_renamed_other',
      }),
    ]);
  });

  it('reports a constraint the database does not hold', async () => {
    const related = await driftAgainst(
      'uq91_missing',
      `CREATE TABLE "${TEST_SCHEMA}".uq91_missing (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`,
      indexesYaml('uq91_missing', 'uq91_missing_tenant_id_key'),
    );
    expect(related).toEqual([
      expect.objectContaining({ object: 'uq91_missing.uq91_missing_tenant_id_key', status: 'missing_in_db' }),
    ]);
  });

  it('reports a column-level unique held under a name other than the default', async () => {
    const related = await driftAgainst(
      'uq91_colname',
      `CREATE TABLE "${TEST_SCHEMA}".uq91_colname (id uuid PRIMARY KEY, tenant_id uuid NOT NULL,
         CONSTRAINT uq91_colname_other UNIQUE (tenant_id))`,
      `
table: uq91_colname
columns:
  - name: id
    type: uuid
    primary_key: true
  - name: tenant_id
    type: uuid
    nullable: false
    unique: true
`,
    );
    expect(related).toEqual([
      expect.objectContaining({ object: 'uq91_colname.tenant_id', status: 'different', actual: 'uq91_colname_other' }),
    ]);
  });
});
