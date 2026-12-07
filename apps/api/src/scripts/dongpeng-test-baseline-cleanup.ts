import 'reflect-metadata';
import { resolve } from 'node:path';
import { DataSource, EntityManager, MigrationExecutor } from 'typeorm';
import { sourceDigest } from '../modules/product-master/services/egg-source-change-policy';
import { applyDongpengTestBaseline, inspectDongpengTestBaseline } from '../modules/wms/dongpeng-test-baseline-cleanup';

const inventoryGuard = 'DongpengTestBaselineInventory1796644800000';

async function schemaEvidence(connection: DataSource, manager: EntityManager) {
  const ledger: Array<{name: string; timestamp: string}> =
    await manager.query('SELECT name,timestamp::text FROM migrations ORDER BY id');
  const names = connection.migrations.map(migration => migration.name ?? migration.constructor.name).sort();
  const [row] = await manager.query("SELECT to_regclass('public.wms_dongpeng_test_baseline_debits') IS NOT NULL AS guard");
  const pending = names.filter(name => !ledger.some(item => item.name === name));
  const records = ledger.filter(item => item.name === inventoryGuard);
  const alreadyInstalled = records.length === 1 && records[0].timestamp === '1796644800000' && row.guard && !pending.length;
  if (!alreadyInstalled && (records.length || row.guard || pending.length !== 1 || pending[0] !== inventoryGuard)) {
    throw new Error('DONGPENG_BASELINE_SCHEMA_SET');
  }
  return { completed: alreadyInstalled, snapshotSha256: sourceDigest({ names, ledger, guard: row.guard }), ledger };
}

async function main() {
  const [operation] = process.argv.slice(2);
  const actor = process.env.DONGPENG_BASELINE_ACTOR ?? '';
  const actionRef = process.env.DONGPENG_BASELINE_ACTION_REF ?? '';
  const snapshot = process.env.DONGPENG_BASELINE_EXPECTED_SNAPSHOT ?? '';
  const backup = process.env.DONGPENG_BASELINE_BACKUP_SHA256 ?? '';
  const applying = operation === 'apply' || operation === 'schema-apply';
  const schemaOperation = operation === 'schema-inspect' || operation === 'schema-apply';
  if (process.argv.length !== 3 || !['schema-inspect', 'schema-apply', 'inspect', 'apply', 'verify'].includes(operation)
    || !/^github:[A-Za-z0-9-]{1,39}$/.test(actor)
    || !/^https:\/\/github\.com\/ivanzhao299\/phoenix-erp-v3\/actions\/runs\/[1-9]\d*$/.test(actionRef)
    || (applying ? ![snapshot, backup].every(value => /^[a-f0-9]{64}$/.test(value)) : Boolean(snapshot || backup))) {
    throw new Error('DONGPENG_BASELINE_INVALID_OPERATION');
  }
  const { DB_HOST: host, DB_USER: username, DB_PASSWORD: password, DB_NAME: database } = process.env;
  const port = Number(process.env.DB_PORT ?? 5432);
  if (!host || !username || !password || !database || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DONGPENG_BASELINE_DATABASE_CONFIG');
  }
  const connection = new DataSource({
    type: 'postgres', host, port, username, password, database,
    synchronize: false, migrationsRun: false, installExtensions: false,
    migrations: schemaOperation ? [resolve(__dirname, '../database/migrations/*.js')] : [],
    extra: { max: 1, connectionTimeoutMillis: 5000,
      options: '-c search_path=public -c statement_timeout=20000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=20000' },
  });
  await connection.initialize();
  try {
    const proof = await connection.transaction('READ COMMITTED', async manager => {
      if (schemaOperation) {
        if (applying) await manager.query('LOCK TABLE migrations IN SHARE ROW EXCLUSIVE MODE NOWAIT');
        else await manager.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const before = await schemaEvidence(connection, manager);
        if (!applying) return { completed: before.completed, snapshotSha256: before.snapshotSha256 };
        if (snapshot !== before.snapshotSha256 || before.completed) throw new Error('DONGPENG_BASELINE_SCHEMA_STALE');
        const executor = new MigrationExecutor(connection, manager.queryRunner);
        const pending = await executor.getPendingMigrations();
        if (pending.length !== 1 || pending[0].name !== inventoryGuard) throw new Error('DONGPENG_BASELINE_SCHEMA_SET');
        await executor.executeMigration(pending[0]);
        const after = await schemaEvidence(connection, manager);
        if (!after.completed || after.ledger.length !== before.ledger.length + 1
          || sourceDigest(after.ledger.slice(0, -1)) !== sourceDigest(before.ledger)) {
          throw new Error('DONGPENG_BASELINE_SCHEMA_POSTCONDITION');
        }
        return { completed: true, snapshotSha256: after.snapshotSha256, backupSha256: backup };
      }
      if (applying) return applyDongpengTestBaseline(manager, actor, actionRef, snapshot, backup);
      await manager.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const state = await inspectDongpengTestBaseline(manager);
      if (operation === 'verify' && !state.completed) throw new Error('DONGPENG_BASELINE_VERIFY_PENDING');
      return state;
    });
    process.stdout.write(JSON.stringify({ operation, ...proof }) + '\n');
  } finally {
    await connection.destroy();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : '';
    const code = (error as { code?: unknown } | null)?.code;
    const cause = /^(?:DONGPENG_BASELINE|EGG_TEST_CASE)_[A-Z_]+(?::[A-Za-z0-9_.-]+)?$/.test(message) ? message
      : typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? `SQLSTATE_${code}` : 'UNCLASSIFIED';
    process.stderr.write(`DONGPENG_BASELINE=HOLD ${cause}\n`);
    process.exitCode = 1;
  });
}
