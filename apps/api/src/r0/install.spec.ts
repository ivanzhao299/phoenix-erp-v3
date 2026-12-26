import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { connection, verifyGovernance } from './storage';
import { install } from './install';

const secret = () => randomBytes(32).toString('hex');
const config = {
  R0_HOST: '127.0.0.1',
  R0_PORT: '5432',
  R0_DATABASE: 'phoenix_r0_test',
  R0_USER: 'installer',
  R0_RUNTIME_ROLE: 'r0_runtime',
  R0_PASSWORD: secret(),
  R0_KEY: secret(),
  R0_INSTANCE: randomUUID(),
  R0_CONFIG_LOGIN: 'operator',
  R0_CONFIG_LABEL: '配置',
  R0_CONFIG_ROSTER: 'A',
  R0_CONFIG_INVITE: secret(),
  R0_CONTROL_LOGIN: 'approver',
  R0_CONTROL_LABEL: '复核',
  R0_CONTROL_ROSTER: 'B',
  R0_CONTROL_INVITE: secret(),
  R0_VERIFICATION: 'synthetic',
};

test('only explicit install mode registers the independent migration', () => {
  expect(connection(config, true).options.migrations).toHaveLength(1);
  expect(connection(config, true, false, false, true).options.migrations).toHaveLength(4);
  expect(connection(config, true, false, true).options.migrations).toHaveLength(3);
  const runtime = connection({ ...config, R0_USER: config.R0_RUNTIME_ROLE });
  expect(runtime.options).toMatchObject({ synchronize: false, migrationsRun: false, migrations: [] });
  expect(() => connection(config)).toThrow('隔离');
});
test.each([
  { R0_HOST: 'database' },
  { R0_DATABASE: 'phoenix_erp' },
  { R0_DATABASE: 'phoenix_r0_' + 'a'.repeat(64) },
  { R0_PORT: '0' },
  { R0_RUNTIME_ROLE: 'r0_x"' },
  { R0_USER: 'r0_runtime' },
])('invalid install targets fail before connecting %#', (patch) => {
  expect(() => connection({ ...config, ...patch }, true)).toThrow();
});

// This suite provisions its own ephemeral PG18. It never consumes DB_* or a pre-existing database.
const pg = process.env.R0_TEST_DISPOSABLE_POSTGRES === '1' ? describe : describe.skip;
pg('Governance on disposable PostgreSQL', () => {
  let container = '';
  let owner: DataSource;
  let runtime: DataSource;
  const adminPassword = secret();
  const runtimePassword = secret();
  const docker = (...args: string[]) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, POSTGRES_PASSWORD: adminPassword },
    }).trim();
  beforeAll(async () => {
    container = docker(
      'run',
      '--rm',
      '-d',
      '--pull=never',
      '--tmpfs',
      '/var/lib/postgresql',
      '-p',
      '127.0.0.1::5432',
      '-e',
      'POSTGRES_PASSWORD',
      'postgres:18-alpine',
    );
    config.R0_PORT = docker('port', container, '5432/tcp').split(':').pop()!;
    for (let i = 0; i < 80; i++) {
      try {
        docker('exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
        break;
      } catch {
        await delay(250);
      }
    }
    const admin = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(config.R0_PORT),
      database: 'postgres',
      username: 'postgres',
      password: adminPassword,
    }).initialize();
    try {
      // Generated hex only. No operator input or shared credentials.
      await admin.query(`CREATE ROLE installer LOGIN PASSWORD '${config.R0_PASSWORD}'`);
      await admin.query(`CREATE ROLE r0_runtime LOGIN PASSWORD '${runtimePassword}'`);
      await admin.query('CREATE ROLE r0_elevated LOGIN CREATEDB');
      for (const suffix of ['test', 'rollback', 'second'])
        await admin.query('CREATE DATABASE phoenix_r0_' + suffix + ' TEMPLATE template0 OWNER installer');
    } finally {
      await admin.destroy();
    }
    owner = await connection(config, true).initialize();
  }, 60000);

  afterAll(async () => {
    try {
      if (runtime?.isInitialized) await runtime.destroy();
      if (owner?.isInitialized) await owner.destroy();
    } finally {
      if (/^[a-f0-9]{64}$/.test(container)) docker('stop', '--time=3', container);
    }
  }, 35000);

  test('pre-existing schema, elevated role and duplicate natural persons fail without partial DDL', async () => {
    const input = { ...config, R0_DATABASE: 'phoenix_r0_second', R0_INSTANCE: randomUUID() };
    const second = await connection(input, true).initialize();
    try {
      await second.query('CREATE SCHEMA foreign_work');
      await expect(install(input)).rejects.toThrow('非空');
      await second.query('DROP SCHEMA foreign_work');
      await expect(install({ ...input, R0_RUNTIME_ROLE: 'r0_elevated' })).rejects.toThrow('受限');
      await expect(install({ ...input, R0_CONTROL_ROSTER: 'ａ' })).rejects.toThrow('两名');
      await expect(install({ ...input, R0_CONTROL_INVITE: input.R0_CONFIG_INVITE })).rejects.toThrow('独立');
      expect(
        await second.query("SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace"),
      ).toEqual([]);
      expect(await install(input)).toBe('CREATED');
      expect(await install(input)).toBe('UNCHANGED');
      await second.query('UPDATE r0_records SET data=data || \'{"value":"bad"}\' WHERE code=\'UNIT.kg\'');
      await expect(install(input)).rejects.toThrow('系统字典');
    } finally {
      await second.destroy();
    }
  }, 30000);

  test('only unused structures can roll back, even one audit event stops removal', async () => {
    const ds = await connection({ ...config, R0_DATABASE: 'phoenix_r0_rollback' }, true).initialize();
    try {
      await ds.runMigrations();
      await ds.undoLastMigration();
      expect(await ds.query("SELECT to_regclass('public.r0_users') AS users")).toEqual([{ users: null }]);
      // TypeORM retains its empty ledger. A new operator install must use another pristine database.
      await expect(install({ ...config, R0_DATABASE: 'phoenix_r0_rollback' })).rejects.toThrow('非空');
      await ds.runMigrations();
      await ds.query(
        "INSERT INTO r0_events(actor,verb,target,trace,outcome,detail) VALUES('test','test','test',$1,'OK','{}')",
        [randomUUID()],
      );
      await expect(ds.undoLastMigration()).rejects.toThrow('nonempty');
      expect(await ds.query('SELECT seq FROM r0_events')).toHaveLength(1);
      expect(await ds.query('SELECT name FROM r0_migrations')).toHaveLength(1);
    } finally {
      await ds.destroy();
    }
  }, 15000);

  test('concurrent install, replay, independent runtime, drift and initialized rollback refusal', async () => {
    const result = await Promise.all([install(config), install(config)]);
    expect(result.sort()).toEqual(['CREATED', 'UNCHANGED']);
    expect(await install({ ...config, R0_CONFIG_INVITE: undefined })).toBe('UNCHANGED');
    expect(await owner.query("SELECT id FROM r0_users WHERE status='INVITED'")).toHaveLength(2);
    expect(await owner.query("SELECT seq FROM r0_events WHERE verb='first-use'")).toHaveLength(1);
    await expect(install({ ...config, R0_INSTANCE: randomUUID() })).rejects.toThrow('身份');
    await expect(install({ ...config, R0_KEY: secret() })).rejects.toThrow('身份');
    const reader = { ...config, R0_USER: config.R0_RUNTIME_ROLE, R0_PASSWORD: runtimePassword };
    runtime = await connection(reader).initialize();
    await verifyGovernance(runtime.manager, reader);
    for (const query of [
      'UPDATE r0_events SET outcome=outcome',
      'DELETE FROM r0_users',
      'UPDATE r0_installation SET key_check=key_check',
      'TRUNCATE r0_records',
      'CREATE TABLE r0_unsafe (id int)',
      'CREATE TEMP TABLE temp_unsafe (id int)',
    ]) {
      await expect(runtime.query(query)).rejects.toMatchObject({ code: '42501' });
    }
    await runtime.query('UPDATE r0_installation SET first_company=NULL');
    await runtime.query(
      "INSERT INTO r0_events(actor,verb,target,trace,outcome,detail) VALUES('test','test','test',$1,'OK','{}')",
      [randomUUID()],
    );
    await owner.query('CREATE TABLE extra_data (id int)');
    await expect(install(config)).rejects.toThrow('未登记对象');
    await owner.query('DROP TABLE extra_data');
    await owner.query('GRANT MAINTAIN ON r0_records TO r0_runtime');
    await expect(verifyGovernance(runtime.manager, reader)).rejects.toThrow('列授权');
    await owner.query('REVOKE MAINTAIN ON r0_records FROM r0_runtime');
    await owner.query('DROP INDEX r0_key');
    await expect(install(config)).rejects.toThrow('唯一索引');
    await owner.query(
      'CREATE UNIQUE INDEX r0_key ON r0_records(company,kind,key_name) WHERE key_name IS NOT NULL',
    );
    await owner.query('GRANT UPDATE(key_check) ON r0_installation TO r0_runtime');
    await expect(verifyGovernance(runtime.manager, reader)).rejects.toThrow('列授权');
    await owner.query('REVOKE UPDATE(key_check) ON r0_installation FROM r0_runtime');
    await expect(owner.undoLastMigration()).rejects.toThrow('nonempty');
    await verifyGovernance(runtime.manager, reader);
    await owner.query("UPDATE r0_migrations SET name='Unexpected'");
    await expect(install(config)).rejects.toThrow('账本');
  }, 30000);
});
