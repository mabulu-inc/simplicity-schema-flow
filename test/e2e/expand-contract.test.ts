import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  useTestProject,
  writeSchema,
  runMigration,
  queryDb,
  assertTableExists,
  assertColumnExists,
} from './helpers.js';
import { DATABASE_URL } from './setup.js';
import type { TestProject } from './helpers.js';
import { getPool, removePool } from '../../src/core/db.js';
import { createLogger } from '../../src/core/logger.js';
import { buildDesiredAndActual, runAll } from '../../src/cli/pipeline.js';
import { buildPlan } from '../../src/planner/index.js';
import { generateSql } from '../../src/sql/index.js';
import { runContract, getExpandStatus, getOpenExpands, runBackfillAll, runBackfill } from '../../src/expand/index.js';

describe('E2E: Expand/contract lifecycle', () => {
  let ctx: TestProject;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
    }
  });

  it('(1) expand column — new column + trigger created, state recorded, backfill is separate', async () => {
    ctx = await useTestProject(DATABASE_URL);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
`,
    });
    await runMigration(ctx);
    await assertTableExists(ctx, 'users');

    await queryDb(
      ctx,
      `INSERT INTO "${ctx.schema}".users (id, email) VALUES (1, 'Alice@Example.COM'), (2, 'BOB@test.org')`,
    );

    // Adding the expand column.
    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
  - name: email_lower
    type: text
    expand:
      from: email
      transform: "lower(email)"
`,
    });
    const result = await runMigration(ctx);
    expect(result.executed).toBeGreaterThan(0);

    await assertColumnExists(ctx, 'users', 'email_lower');

    // Pre-existing rows are NOT backfilled by `run` — that's a separate step.
    const stillNull = await queryDb(
      ctx,
      `SELECT count(*)::int AS cnt FROM "${ctx.schema}".users WHERE email_lower IS NULL`,
    );
    expect(stillNull.rows[0].cnt).toBe(2);

    // Expand state row is recorded automatically by the migration.
    const pool = getPool(ctx.config.connectionString);
    const client = await pool.connect();
    try {
      const states = await getExpandStatus(client);
      const ours = states.filter((s) => s.table_name === `${ctx.schema}.users`);
      expect(ours.length).toBe(1);
      expect(ours[0].status).toBe('expanded');
    } finally {
      client.release();
    }

    // Dual-write trigger fires on new INSERT (only sets new when not provided).
    await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, email) VALUES (3, 'Charlie@NewDomain.IO')`);
    const newRow = await queryDb(
      ctx,
      `SELECT email_lower FROM "${ctx.schema}".users WHERE email = 'Charlie@NewDomain.IO'`,
    );
    expect(newRow.rows[0].email_lower).toBe('charlie@newdomain.io');

    // Dual-write trigger fires on UPDATE that changes the source column.
    await queryDb(ctx, `UPDATE "${ctx.schema}".users SET email = 'UPDATED@EXAMPLE.COM' WHERE id = 1`);
    const updated = await queryDb(ctx, `SELECT email_lower FROM "${ctx.schema}".users WHERE id = 1`);
    expect(updated.rows[0].email_lower).toBe('updated@example.com');
  });

  it('(2) backfill drains pre-existing rows then contract drops the old column', async () => {
    ctx = await useTestProject(DATABASE_URL);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
`,
    });
    await runMigration(ctx);
    await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, email) VALUES (1, 'A@X.com'), (2, 'B@y.com')`);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
  - name: email_lower
    type: text
    expand:
      from: email
      transform: "lower(email)"
`,
    });
    await runMigration(ctx);

    // Backfill drains the pre-existing rows.
    const backfilled = await runBackfillAll({
      connectionString: ctx.config.connectionString,
      pgSchema: ctx.schema,
    });
    expect(backfilled.processed).toBeGreaterThan(0);

    const after = await queryDb(ctx, `SELECT email_lower FROM "${ctx.schema}".users ORDER BY id`);
    expect(after.rows[0].email_lower).toBe('a@x.com');
    expect(after.rows[1].email_lower).toBe('b@y.com');

    // Now contract succeeds (no diverged rows).
    const contractResult = await runContract({
      connectionString: ctx.config.connectionString,
      tableName: 'users',
      newColumn: 'email_lower',
      pgSchema: ctx.schema,
    });
    expect(contractResult.dropped).toBe(true);
    expect(contractResult.rowsDiverged).toBe(0);

    // Old column is gone.
    const colResult = await queryDb(
      ctx,
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'email'`,
      [ctx.schema],
    );
    expect(colResult.rowCount).toBe(0);

    // Trigger is gone.
    const triggerResult = await queryDb(
      ctx,
      `SELECT trigger_name FROM information_schema.triggers
       WHERE event_object_schema = $1 AND event_object_table = 'users'`,
      [ctx.schema],
    );
    expect(triggerResult.rowCount).toBe(0);

    await assertColumnExists(ctx, 'users', 'email_lower');
  });

  it('(3) contract refuses when backfill is incomplete', async () => {
    ctx = await useTestProject(DATABASE_URL);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
`,
    });
    await runMigration(ctx);
    await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, email) VALUES (1, 'A@X.com'), (2, 'B@y.com')`);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
  - name: email_lower
    type: text
    expand:
      from: email
      transform: "lower(email)"
`,
    });
    await runMigration(ctx);

    // Skip backfill — contract should refuse.
    await expect(
      runContract({
        connectionString: ctx.config.connectionString,
        tableName: 'users',
        newColumn: 'email_lower',
        pgSchema: ctx.schema,
      }),
    ).rejects.toThrow(/row\(s\) still satisfy/);

    // Old column should still be present.
    const stillThere = await queryDb(
      ctx,
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'email'`,
      [ctx.schema],
    );
    expect(stillThere.rowCount).toBe(1);
  });

  it('(4) zero-downtime rename recipe — identity transform on a nullable source', async () => {
    ctx = await useTestProject(DATABASE_URL);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: middle_name
    type: text
`,
    });
    await runMigration(ctx);
    await queryDb(
      ctx,
      `INSERT INTO "${ctx.schema}".users (id, middle_name)
       VALUES (1, 'Quincy'), (2, NULL), (3, 'Ann')`,
    );

    // Add the new column as an identity-transform expand (the "rename" pattern).
    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: middle_name
    type: text
  - name: middle_name_v2
    type: text
    expand:
      from: middle_name
      transform: "middle_name"
`,
    });
    await runMigration(ctx);

    // Backfill: copies non-null values; rows where source is NULL satisfy
    // the invariant already (both NULL), so no infinite loop.
    const backfilled = await runBackfill({
      connectionString: ctx.config.connectionString,
      tableName: 'users',
      newColumn: 'middle_name_v2',
      transform: 'middle_name',
      pgSchema: ctx.schema,
    });
    expect(backfilled.rowsUpdated).toBe(2); // rows 1 and 3; row 2 already satisfied (both NULL)

    // Confirm the invariant holds across NULL and non-NULL rows.
    const diverged = await queryDb(
      ctx,
      `SELECT count(*)::int AS cnt FROM "${ctx.schema}".users
       WHERE middle_name_v2 IS DISTINCT FROM middle_name`,
    );
    expect(diverged.rows[0].cnt).toBe(0);

    // Contract drops the old column.
    const contractResult = await runContract({
      connectionString: ctx.config.connectionString,
      tableName: 'users',
      newColumn: 'middle_name_v2',
      pgSchema: ctx.schema,
    });
    expect(contractResult.dropped).toBe(true);

    const stillNullable = await queryDb(ctx, `SELECT middle_name_v2 FROM "${ctx.schema}".users ORDER BY id`);
    expect(stillNullable.rows[0].middle_name_v2).toBe('Quincy');
    expect(stillNullable.rows[1].middle_name_v2).toBeNull();
    expect(stillNullable.rows[2].middle_name_v2).toBe('Ann');
  });

  it('(4b) rename recipe keeps values the app writes only to the new column', async () => {
    ctx = await useTestProject(DATABASE_URL);
    const oldColumns = `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: middle_name
    type: text
`;
    writeSchema(ctx.dir, { 'tables/users.yaml': oldColumns });
    await runMigration(ctx);
    await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name) VALUES (1, 'Quincy')`);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `${oldColumns}  - name: middle_name_v2
    type: text
    expand:
      from: middle_name
      transform: middle_name
      reverse: middle_name_v2
`,
    });
    await runMigration(ctx);

    const target = {
      connectionString: ctx.config.connectionString,
      tableName: 'users',
      newColumn: 'middle_name_v2',
      pgSchema: ctx.schema,
    };
    await runBackfill({ ...target, transform: 'middle_name' });

    // The app has cut over: it no longer knows the old column.
    await queryDb(ctx, `UPDATE "${ctx.schema}".users SET middle_name_v2 = 'Quentin' WHERE id = 1`);
    await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name_v2) VALUES (2, 'Ann')`);

    await runBackfill({ ...target, transform: 'middle_name' });
    await runContract(target);

    const { rows } = await queryDb(ctx, `SELECT id, middle_name_v2 FROM "${ctx.schema}".users ORDER BY id`);
    expect(rows).toEqual([
      { id: 1, middle_name_v2: 'Quentin' },
      { id: 2, middle_name_v2: 'Ann' },
    ]);
  });

  it('(5) expand with reverse transform — bidirectional dual-write', async () => {
    ctx = await useTestProject(DATABASE_URL);

    writeSchema(ctx.dir, {
      'tables/items.yaml': `
table: items
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: price_cents
    type: integer
    nullable: false
`,
    });
    await runMigration(ctx);
    await queryDb(ctx, `INSERT INTO "${ctx.schema}".items (id, price_cents) VALUES (1, 1000), (2, 2500)`);

    writeSchema(ctx.dir, {
      'tables/items.yaml': `
table: items
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: price_cents
    type: integer
    nullable: false
  - name: price_dollars
    type: numeric
    expand:
      from: price_cents
      transform: "price_cents / 100.0"
      reverse: "price_dollars * 100"
`,
    });
    await runMigration(ctx);

    // Backfill the pre-existing rows.
    await runBackfill({
      connectionString: ctx.config.connectionString,
      tableName: 'items',
      newColumn: 'price_dollars',
      transform: 'price_cents / 100.0',
      pgSchema: ctx.schema,
    });
    const backfilled = await queryDb(ctx, `SELECT price_cents, price_dollars FROM "${ctx.schema}".items ORDER BY id`);
    expect(Number(backfilled.rows[0].price_dollars)).toBe(10);
    expect(Number(backfilled.rows[1].price_dollars)).toBe(25);

    // Forward dual-write on UPDATE of source column.
    await queryDb(ctx, `UPDATE "${ctx.schema}".items SET price_cents = 9999 WHERE id = 1`);
    const fwd = await queryDb(ctx, `SELECT price_dollars FROM "${ctx.schema}".items WHERE id = 1`);
    expect(Number(fwd.rows[0].price_dollars)).toBeCloseTo(99.99, 2);

    // Reverse dual-write on UPDATE of new column only.
    await queryDb(ctx, `UPDATE "${ctx.schema}".items SET price_dollars = 50 WHERE id = 2`);
    const rev = await queryDb(ctx, `SELECT price_cents, price_dollars FROM "${ctx.schema}".items WHERE id = 2`);
    expect(Number(rev.rows[0].price_cents)).toBe(5000);
    expect(Number(rev.rows[0].price_dollars)).toBe(50);
  });

  it('(6) expand-status reflects in-progress migration before contract', async () => {
    ctx = await useTestProject(DATABASE_URL);

    writeSchema(ctx.dir, {
      'tables/users.yaml': `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: email
    type: text
    nullable: false
  - name: email_lower
    type: text
    expand:
      from: email
      transform: "lower(email)"
`,
    });
    await runMigration(ctx);

    const pool = getPool(ctx.config.connectionString);
    const client = await pool.connect();
    try {
      const states = await getExpandStatus(client);
      const ours = states.filter((s) => s.table_name === `${ctx.schema}.users`);
      expect(ours.length).toBe(1);
      expect(ours[0].status).toBe('expanded');
      expect(ours[0].new_column).toBe('email_lower');
      expect(ours[0].old_column).toBe('email');
    } finally {
      client.release();
    }

    await runContract({
      connectionString: ctx.config.connectionString,
      tableName: 'users',
      newColumn: 'email_lower',
      pgSchema: ctx.schema,
    });

    const client2 = await pool.connect();
    try {
      const states = await getExpandStatus(client2);
      const ours = states.filter((s) => s.table_name === `${ctx.schema}.users`);
      expect(ours.length).toBe(1);
      expect(ours[0].status).toBe('contracted');
    } finally {
      client2.release();
    }
  });

  describe('a rename in progress', () => {
    const idColumn = `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
`;
    const oldColumn = `  - name: middle_name
    type: text
`;
    const newColumn = `  - name: middle_name_v2
    type: text
`;
    const expand = `    expand:
      from: middle_name
      transform: middle_name
      reverse: middle_name_v2
`;

    async function startRename(): Promise<void> {
      ctx = await useTestProject(DATABASE_URL);
      writeSchema(ctx.dir, { 'tables/users.yaml': idColumn + oldColumn });
      await runMigration(ctx);
      await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name) VALUES (1, 'Quincy')`);
      writeSchema(ctx.dir, { 'tables/users.yaml': idColumn + oldColumn + newColumn + expand });
      await runMigration(ctx);
    }

    it('(7) keeps the old column until contract, even with destructive changes allowed', async () => {
      await startRename();

      writeSchema(ctx.dir, { 'tables/users.yaml': idColumn + newColumn });
      const held = await runMigration(ctx, { allowDestructive: true });

      expect(held.blockedOperations).toMatchObject([
        { type: 'drop_column', objectName: 'users.middle_name', heldReason: expect.stringContaining('contract') },
      ]);
      await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name_v2) VALUES (2, 'Ann')`);
      const { rows } = await queryDb(ctx, `SELECT middle_name FROM "${ctx.schema}".users WHERE id = 2`);
      expect(rows).toEqual([{ middle_name: 'Ann' }]);

      await runBackfillAll({ connectionString: ctx.config.connectionString, pgSchema: ctx.schema });
      await runContract({
        connectionString: ctx.config.connectionString,
        tableName: 'users',
        newColumn: 'middle_name_v2',
        pgSchema: ctx.schema,
      });
      const after = await runMigration(ctx, { allowDestructive: true });
      expect(after.blockedOperations).toEqual([]);
      const final = await queryDb(ctx, `SELECT * FROM "${ctx.schema}".users ORDER BY id`);
      expect(final.rows).toEqual([
        { id: 1, middle_name_v2: 'Quincy' },
        { id: 2, middle_name_v2: 'Ann' },
      ]);
    });

    it('(8) keeps the new column while its sync trigger still writes it', async () => {
      await startRename();

      writeSchema(ctx.dir, { 'tables/users.yaml': idColumn + oldColumn });
      const held = await runMigration(ctx, { allowDestructive: true });

      expect(held.blockedOperations).toMatchObject([{ type: 'drop_column', objectName: 'users.middle_name_v2' }]);
      await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name) VALUES (2, 'Ann')`);
    });

    it('(9) the statements it prints abandon the rename', async () => {
      await startRename();
      writeSchema(ctx.dir, { 'tables/users.yaml': idColumn + oldColumn });
      const held = await runMigration(ctx, { allowDestructive: true });

      const abandon = held.blockedOperations[0].heldReason!.match(/`(DROP FUNCTION [^`]+)`/)![1];
      await queryDb(ctx, abandon);
      const after = await runMigration(ctx, { allowDestructive: true });

      expect(after.blockedOperations).toEqual([]);
      await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name) VALUES (2, 'Ann')`);
      const { rows } = await queryDb(ctx, `SELECT * FROM "${ctx.schema}".users ORDER BY id`);
      expect(rows).toEqual([
        { id: 1, middle_name: 'Quincy' },
        { id: 2, middle_name: 'Ann' },
      ]);
    });

    it('(10) backfill runs the per-tx SQL in every batch', async () => {
      await startRename();
      await queryDb(ctx, `INSERT INTO "${ctx.schema}".users (id, middle_name) VALUES (2, 'Ann'), (3, 'Lee')`);
      await queryDb(ctx, `ALTER TABLE "${ctx.schema}".users DISABLE TRIGGER USER`);
      await queryDb(ctx, `UPDATE "${ctx.schema}".users SET middle_name_v2 = NULL`);
      await queryDb(ctx, `ALTER TABLE "${ctx.schema}".users ENABLE TRIGGER USER`);
      await queryDb(
        ctx,
        `CREATE FUNCTION "${ctx.schema}".require_actor() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF coalesce(current_setting('app.actor_id', true), '') = '' THEN
             RAISE EXCEPTION 'app.actor_id is not set';
           END IF;
           RETURN NEW;
         END $$`,
      );
      await queryDb(
        ctx,
        `CREATE TRIGGER require_actor BEFORE UPDATE ON "${ctx.schema}".users
         FOR EACH ROW EXECUTE FUNCTION "${ctx.schema}".require_actor()`,
      );
      const perTxSqlPath = path.join(ctx.dir, 'per-tx.sql');
      fs.writeFileSync(perTxSqlPath, `SELECT set_config('app.actor_id', '1', true)`);

      const result = await runBackfillAll({
        connectionString: ctx.config.connectionString,
        pgSchema: ctx.schema,
        batchSize: 1,
        perTxSqlPath,
      });

      expect(result.totalRowsUpdated).toBe(3);
    });
  });

  describe('columns with a default', () => {
    const table = (oldDefault: string | null, expandColumn = '') => `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: status
    type: varchar(20)
${oldDefault === null ? '' : `    default: "${oldDefault}"\n`}${expandColumn}`;
    const renamed = (newDefault: string | null) => `  - name: state
    type: varchar(20)
${newDefault === null ? '' : `    default: "${newDefault}"\n`}    expand:
      from: status
      transform: status
      reverse: state
`;

    async function startRename(oldDefault: string | null, newDefault: string | null): Promise<void> {
      ctx = await useTestProject(DATABASE_URL);
      writeSchema(ctx.dir, { 'tables/users.yaml': table(oldDefault) });
      await runMigration(ctx);
      writeSchema(ctx.dir, { 'tables/users.yaml': table(oldDefault, renamed(newDefault)) });
      await runMigration(ctx);
      // The new column's own default is applied by the run after the one that adds it.
      await runMigration(ctx);
    }

    async function inserted(columns: string, values: string): Promise<unknown> {
      const { rows } = await queryDb(
        ctx,
        `INSERT INTO "${ctx.schema}".users (id${columns}) VALUES (1${values}) RETURNING status, state`,
      );
      return rows[0];
    }

    it.each([
      ['old code, default on both', "'new'", "'new'", ', status', ", 'paid'", 'paid'],
      ['new code, default on both', "'new'", "'new'", ', state', ", 'paid'", 'paid'],
      ['neither column written', "'new'", "'new'", '', '', 'new'],
      ['new code, default on the old column', "'new'", null, ', state', ", 'paid'", 'paid'],
      ['old code, default on the new column', null, "'new'", ', status', ", 'paid'", 'paid'],
      ['new code relying on the new default', null, "'new'", '', '', 'new'],
      ['new code writing the default itself', "'new'", "'new'", ', state', ", 'new'", 'new'],
    ])('keeps both columns equal on insert: %s', async (_name, oldDefault, newDefault, columns, values, expected) => {
      await startRename(oldDefault, newDefault);
      expect(await inserted(columns, values)).toEqual({ status: expected, state: expected });
    });

    it('leaves an insert that writes both columns alone', async () => {
      await startRename("'new'", "'new'");
      expect(await inserted(', status, state', ", 'a', 'b'")).toEqual({ status: 'a', state: 'b' });
    });

    it('accepts inserts from a session whose search_path lacks the column type', async () => {
      ctx = await useTestProject(DATABASE_URL);
      const order = (extra: string) => `
table: orders
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: status
    type: order_status
    default: "'new'"
${extra}`;
      const enumFile = { 'enums/order_status.yaml': 'name: order_status\nvalues: [new, paid]\n' };
      writeSchema(ctx.dir, { ...enumFile, 'tables/orders.yaml': order('') });
      await runMigration(ctx);
      writeSchema(ctx.dir, {
        ...enumFile,
        'tables/orders.yaml': order(
          `  - name: state\n    type: order_status\n    default: "'new'"\n    expand:\n      from: status\n      transform: status\n      reverse: state\n`,
        ),
      });
      await runMigration(ctx);
      await runMigration(ctx);

      const client = await getPool(DATABASE_URL).connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL search_path = ''`);
        const { rows } = await client.query(
          `INSERT INTO "${ctx.schema}".orders (id, state) VALUES (1, 'paid') RETURNING status::text, state::text`,
        );
        expect(rows).toEqual([{ status: 'paid', state: 'paid' }]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('recognizes now() as a default', async () => {
      ctx = await useTestProject(DATABASE_URL);
      const seen = (extra: string) => `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: seen
    type: timestamptz
    default: now()
${extra}`;
      writeSchema(ctx.dir, { 'tables/users.yaml': seen('') });
      await runMigration(ctx);
      writeSchema(ctx.dir, {
        'tables/users.yaml': seen(
          '  - name: seen_at\n    type: timestamptz\n    default: now()\n    expand:\n      from: seen\n      transform: seen\n      reverse: seen_at\n',
        ),
      });
      await runMigration(ctx);
      await runMigration(ctx);
      const { rows } = await queryDb(
        ctx,
        `INSERT INTO "${ctx.schema}".users (id, seen_at) VALUES (1, '2020-01-01Z') RETURNING seen = seen_at AS same`,
      );
      expect(rows).toEqual([{ same: true }]);
    });

    it('keeps a lossy transform from overwriting an old value that equals its default', async () => {
      ctx = await useTestProject(DATABASE_URL);
      const lossy = `  - name: state
    type: varchar(20)
    expand:
      from: status
      transform: lower(status)
      reverse: state
`;
      writeSchema(ctx.dir, { 'tables/users.yaml': table("'New'") });
      await runMigration(ctx);
      writeSchema(ctx.dir, { 'tables/users.yaml': table("'New'", lossy) });
      await runMigration(ctx);
      expect(await inserted(', status, state', ", 'New', 'new'")).toEqual({ status: 'New', state: 'new' });
    });

    it('refuses an expand whose default differs on every call, before changing anything', async () => {
      ctx = await useTestProject(DATABASE_URL);
      writeSchema(ctx.dir, { 'tables/users.yaml': table('md5(random()::text)') });
      await runMigration(ctx);
      writeSchema(ctx.dir, { 'tables/users.yaml': table('md5(random()::text)', renamed(null)) });
      await expect(runMigration(ctx)).rejects.toThrow(/users\.state: the default of "status" \(md5/);
      const { rows } = await queryDb(
        ctx,
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = '${ctx.schema}' AND table_name = 'users' AND column_name = 'state'`,
      );
      expect(rows).toEqual([]);
    });
  });

  describe('a rename of a NOT NULL column', () => {
    const oldOnly = (nullable: boolean) => `
table: users
columns:
  - name: id
    type: integer
    primary_key: true
    nullable: false
  - name: status
    type: text
${nullable ? '' : '    nullable: false\n'}`;
    const renamed = `  - name: state
    type: text
    nullable: false
    expand:
      from: status
      transform: status
      reverse: state
`;

    async function startRename(status: string | null): Promise<void> {
      ctx = await useTestProject(DATABASE_URL);
      writeSchema(ctx.dir, { 'tables/users.yaml': oldOnly(status === null) });
      await runMigration(ctx);
      await queryDb(ctx, `INSERT INTO "${ctx.schema}".users VALUES (1, $1)`, [status]);
      writeSchema(ctx.dir, { 'tables/users.yaml': oldOnly(status === null) + renamed });
      await runMigration(ctx);
    }

    const backfill = () => runBackfillAll({ connectionString: ctx.config.connectionString, pgSchema: ctx.schema });

    async function isNullable(): Promise<unknown> {
      const { rows } = await queryDb(
        ctx,
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = '${ctx.schema}' AND table_name = 'users' AND column_name = 'state'`,
      );
      return rows[0].is_nullable;
    }

    it('holds NOT NULL on the new column until the backfill, then applies it', async () => {
      await startRename('active');

      const held = await runMigration(ctx);
      expect(held.blockedOperations).toMatchObject([
        {
          type: 'tighten_not_null',
          objectName: 'users.state',
          destructive: false,
          heldReason: expect.stringContaining('schema-flow backfill'),
        },
      ]);
      expect(await isNullable()).toBe('YES');

      await backfill();
      const after = await runMigration(ctx);
      expect(after.blockedOperations).toEqual([]);
      expect(await isNullable()).toBe('NO');
    });

    it('still fails on a NULL that the backfill cannot fill', async () => {
      await startRename(null);
      await backfill();
      await expect(runMigration(ctx)).rejects.toThrow(/tighten_not_null users\.state/);
    });

    it('comments out every line of a held NOT NULL in generated SQL', async () => {
      await startRename('active');
      const logger = createLogger({ verbose: false, quiet: true, json: false });
      const { desired, actual } = await buildDesiredAndActual(ctx.config, logger);
      const plan = buildPlan(desired, actual, { pgSchema: ctx.schema });
      const lines = generateSql(plan).split('\n');
      expect(lines.filter((l) => l.includes('SET NOT NULL'))).toHaveLength(1);
      expect(lines.filter((l) => /not_null|NOT NULL/.test(l) && !l.startsWith('--'))).toEqual([]);
    });

    it('applies unrelated changes when the transform fails on a row', async () => {
      await startRename('active');
      await queryDb(
        ctx,
        `UPDATE _smplcty_schema_flow.expand_state SET transform = 'status::int::text' WHERE pg_schema = $1`,
        [ctx.schema],
      );
      writeSchema(ctx.dir, { 'tables/users.yaml': oldOnly(false) + renamed + '  - name: extra\n    type: text\n' });

      const result = await runMigration(ctx);

      expect(result.blockedOperations).toMatchObject([
        {
          type: 'tighten_not_null',
          objectName: 'users.state',
          heldReason: expect.stringMatching(/could not check .*22P02/),
        },
      ]);
      await assertColumnExists(ctx, 'users', 'extra');
      await expect(backfill()).rejects.toThrow(/invalid input syntax for type integer/);
    });

    it('gives up on a locked table, and leaves the connection without a lock timeout', async () => {
      await startRename('active');
      const ownPool = new URL(DATABASE_URL);
      ownPool.searchParams.set('application_name', 'lock-timeout-test');
      const connectionString = ownPool.toString();
      const blocker = await getPool(DATABASE_URL).connect();
      try {
        const before = await getPool(connectionString).query('SHOW lock_timeout');
        await blocker.query('BEGIN');
        await blocker.query(`LOCK TABLE "${ctx.schema}".users IN ACCESS EXCLUSIVE MODE`);
        const client = await getPool(connectionString).connect();
        try {
          const open = await getOpenExpands(client, ctx.schema, { becomesNotNull: () => true, lockTimeout: 100 });
          expect(open).toMatchObject([{ awaitingBackfill: true, checkFailed: '55P03' }]);
        } finally {
          client.release();
        }
        await blocker.query('ROLLBACK');

        const logger = createLogger({ verbose: false, quiet: true, json: false });
        await buildDesiredAndActual({ ...ctx.config, connectionString, lockTimeout: 1234 }, logger);
        const after = await getPool(connectionString).query('SHOW lock_timeout');
        expect(after.rows).toEqual(before.rows);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
        await removePool(connectionString);
      }
    });

    it('does not let planning run a transform that writes', async () => {
      await startRename('active');
      await queryDb(ctx, `CREATE SEQUENCE "${ctx.schema}".calls`);
      await queryDb(
        ctx,
        `UPDATE _smplcty_schema_flow.expand_state SET transform = 'nextval(''calls'')::text' WHERE pg_schema = $1`,
        [ctx.schema],
      );
      const logger = createLogger({ verbose: false, quiet: true, json: false });
      const { actual } = await buildDesiredAndActual(ctx.config, logger);
      expect(actual.openExpands).toMatchObject([{ newColumn: 'state', awaitingBackfill: true }]);
      const { rows } = await queryDb(ctx, `SELECT is_called FROM "${ctx.schema}".calls`);
      expect(rows).toEqual([{ is_called: false }]);
    });

    it('does not call a held NOT NULL destructive', async () => {
      await startRename('active');
      const warnings: string[] = [];
      const logger = createLogger({ verbose: false, quiet: true, json: false });
      logger.warn = (message: string) => void warnings.push(message);
      await runAll(ctx.config, logger);
      expect(warnings).toEqual([expect.stringMatching(/^Held back: tighten_not_null users\.state — .*backfill/)]);
    });
  });
});
