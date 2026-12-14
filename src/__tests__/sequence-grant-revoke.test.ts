import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { introspectTable, getSequenceGrants } from '../introspect/index.js';
import { parseTable } from '../schema/parser.js';
import { buildPlan, type DesiredState, type ActualState } from '../planner/index.js';
import { generateSql } from '../sql/index.js';

const TEST_URL = process.env.DATABASE_URL!;
const TEST_SCHEMA = `test_seq_revoke_${Date.now()}`;
const TEST_ROLE = `test_seq_revoke_role_${Date.now()}`;

let pool: pg.Pool;
let client: pg.PoolClient;

function desiredState(yaml: string): DesiredState {
  return {
    tables: [parseTable(yaml)],
    enums: [],
    functions: [],
    views: [],
    materializedViews: [],
    roles: [],
    extensions: null,
  };
}

async function actualState(): Promise<ActualState> {
  const exists = await client.query(`SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = 'items'`, [
    TEST_SCHEMA,
  ]);
  return {
    tables: exists.rowCount ? new Map([['items', await introspectTable(client, 'items', TEST_SCHEMA)]]) : new Map(),
    enums: new Map(),
    functions: new Map(),
    views: new Map(),
    materializedViews: new Map(),
    roles: new Map(),
    extensions: [],
    sequenceGrants: await getSequenceGrants(client, TEST_SCHEMA),
  };
}

async function plan(yaml: string) {
  return buildPlan(desiredState(yaml), await actualState(), { pgSchema: TEST_SCHEMA, allowDestructive: true });
}

async function apply(yaml: string): Promise<void> {
  const sql = generateSql(await plan(yaml), { pgSchema: TEST_SCHEMA });
  if (sql) await client.query(sql);
}

async function hasSequenceUsage(): Promise<boolean> {
  const r = await client.query(`SELECT has_sequence_privilege($1, $2, 'USAGE') AS ok`, [
    TEST_ROLE,
    `"${TEST_SCHEMA}"."items_id_seq"`,
  ]);
  return r.rows[0].ok;
}

const yamlWith = (grants: string) => `
table: items
columns:
  - name: id
    type: serial
    primary_key: true
  - name: name
    type: text
${grants}`;

const WRITER = yamlWith(`grants:
  - to: ${TEST_ROLE}
    privileges: [SELECT, INSERT, UPDATE, DELETE]
`);
const READER = yamlWith(`grants:
  - to: ${TEST_ROLE}
    privileges: [SELECT]
`);
const NO_GRANTS = yamlWith('');

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: TEST_URL });
  client = await pool.connect();
  await client.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  await client.query(`CREATE ROLE "${TEST_ROLE}" NOLOGIN`);
});

afterAll(async () => {
  await client.query(`DROP SCHEMA "${TEST_SCHEMA}" CASCADE`);
  await client.query(`DROP ROLE "${TEST_ROLE}"`);
  client.release();
  await pool.end();
});

describe('issue #89: sequence grants follow the table grant that calls for them', () => {
  it('revokes the sequence privilege when a write grant narrows to read-only, then plans nothing', async () => {
    await apply(WRITER);
    expect(await hasSequenceUsage()).toBe(true);

    const narrowed = await plan(READER);
    const revoke = narrowed.operations.find((op) => op.type === 'revoke_sequence');
    expect(revoke?.destructive).toBe(true);

    await apply(READER);
    expect(await hasSequenceUsage()).toBe(false);

    // The follow-up plan is empty: no sequence op against the role, and no
    // revoke against the sequence owner's own ACL entry.
    expect((await plan(READER)).operations).toEqual([]);
  });

  it('revokes the sequence privilege when the grant block is removed', async () => {
    await apply(WRITER);
    expect(await hasSequenceUsage()).toBe(true);

    await apply(NO_GRANTS);
    expect(await hasSequenceUsage()).toBe(false);
    expect((await plan(NO_GRANTS)).operations).toEqual([]);
  });

  it('holds the revoke back when destructive operations are not allowed', async () => {
    await apply(WRITER);
    const held = buildPlan(desiredState(READER), await actualState(), { pgSchema: TEST_SCHEMA });
    expect(held.operations.some((op) => op.type === 'revoke_sequence')).toBe(false);
    expect(held.blocked.some((op) => op.type === 'revoke_sequence')).toBe(true);
  });
});
