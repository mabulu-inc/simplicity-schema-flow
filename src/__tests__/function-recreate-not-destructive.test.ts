import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { useTestProject, writeSchema, type TestProject } from '../testing/index.js';
import { buildPlan } from '../planner/index.js';
import { buildDesiredAndActual } from '../cli/pipeline.js';
import { createLogger } from '../core/logger.js';
import { closePool } from '../core/db.js';

const DATABASE_URL = process.env.DATABASE_URL!;
const logger = createLogger({ verbose: false, quiet: true, json: false });

afterAll(async () => {
  await closePool();
});

async function query(project: TestProject, sql: string, params = [project.schema]): Promise<pg.QueryResult> {
  const pool = new pg.Pool({ connectionString: project.config.connectionString });
  try {
    return await pool.query(sql, params);
  } finally {
    await pool.end();
  }
}

async function returnType(project: TestProject, fn: string): Promise<string> {
  const r = await query(
    project,
    `SELECT pg_get_function_result(p.oid) AS r FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.proname = '${fn}'`,
  );
  return r.rows[0].r as string;
}

async function pending(project: TestProject) {
  const { desired, actual } = await buildDesiredAndActual(project.config, logger);
  return buildPlan(desired, actual, { pgSchema: project.schema });
}

const fn = (name: string, returns: string, body: string) => `
name: ${name}
language: sql
returns: ${returns}
body: '${body}'
`;

const docs = `
table: docs
columns:
  - { name: id, type: bigserial, primary_key: true }
  - { name: owner_id, type: bigint }
rls: true
policies:
  - name: docs_owner
    for: SELECT
    to: public
    using: "owner_id = current_uid()"
`;

// A function holds no data, and its re-create runs in the same plan, so a
// return-type change is not held back for --allow-destructive (#90).
describe('a function return-type change applies without --allow-destructive (#90)', () => {
  it('re-creates the function and the declared policy the CASCADE removed, and converges', async () => {
    const project = await useTestProject(DATABASE_URL);
    try {
      writeSchema(project.dir, {
        'functions/current_uid.yaml': fn('current_uid', 'integer', 'SELECT 1'),
        'tables/docs.yaml': docs,
      });
      await project.migrate();

      writeSchema(project.dir, {
        'functions/current_uid.yaml': fn('current_uid', 'bigint', 'SELECT 1::bigint'),
        'tables/docs.yaml': docs,
      });
      const result = await project.migrate();

      expect(result.blockedOperations ?? []).toEqual([]);
      expect(await returnType(project, 'current_uid')).toBe('bigint');
      const policy = await query(
        project,
        `SELECT 1 FROM pg_policies WHERE schemaname = $1 AND policyname = 'docs_owner'`,
      );
      expect(policy.rowCount).toBe(1);
      expect((await pending(project)).operations).toEqual([]);
    } finally {
      await project.cleanup();
    }
  });

  it('holds back only the re-create whose CASCADE would drop an undeclared dependent', async () => {
    const project = await useTestProject(DATABASE_URL);
    try {
      writeSchema(project.dir, {
        'functions/current_uid.yaml': fn('current_uid', 'integer', 'SELECT 1'),
        'functions/tenant_id.yaml': fn('tenant_id', 'integer', 'SELECT 1'),
        'tables/docs.yaml': docs,
      });
      await project.migrate();
      await query(project, `CREATE VIEW "${project.schema}".ad_hoc AS SELECT "${project.schema}".tenant_id() AS t`, []);

      writeSchema(project.dir, {
        'functions/current_uid.yaml': fn('current_uid', 'bigint', 'SELECT 1::bigint'),
        'functions/tenant_id.yaml': fn('tenant_id', 'bigint', 'SELECT 1::bigint'),
        'tables/docs.yaml': docs,
      });
      const result = await project.migrate();

      // current_uid's re-create ran, and so did convergence. That must not
      // carry the held-back tenant_id re-create along with it.
      expect(await returnType(project, 'current_uid')).toBe('bigint');
      expect(await returnType(project, 'tenant_id')).toBe('integer');
      const view = await query(project, `SELECT to_regclass(format('%I.ad_hoc', $1::text)) AS reg`);
      expect(view.rows[0].reg).not.toBeNull();
      // (The undeclared view's own drop_view is blocked too, as always.)
      expect((result.blockedOperations ?? []).map((o) => `${o.type} ${o.objectName}`)).toEqual(
        expect.arrayContaining(['drop_function tenant_id', 'create_function tenant_id']),
      );

      await project.migrate({ allowDestructive: true });
      expect(await returnType(project, 'tenant_id')).toBe('bigint');
      expect((await pending(project)).operations).toEqual([]);
    } finally {
      await project.cleanup();
    }
  });
});
