import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { applyEggTestCase, inspectEggTestCase } from '../modules/wms/egg-test-case-correction';

async function main() {
  const [operation] = process.argv.slice(2);
  const actor = process.env.EGG_TEST_CASE_ACTOR ?? '';
  const actionRef = process.env.EGG_TEST_CASE_ACTION_REF ?? '';
  const snapshot = process.env.EGG_TEST_CASE_EXPECTED_SNAPSHOT ?? '';
  if (process.argv.length !== 3 || !['inspect', 'apply', 'verify'].includes(operation) ||
    !/^github:[A-Za-z0-9-]{1,39}$/.test(actor) ||
    !/^https:\/\/github\.com\/ivanzhao299\/phoenix-erp-v3\/actions\/runs\/[1-9]\d*$/.test(actionRef) ||
    (operation === 'apply' ? !/^[a-f0-9]{64}$/.test(snapshot) : snapshot !== '')) {
    throw new Error('EGG_TEST_CASE_INVALID_OPERATION');
  }
  const { DB_HOST: host, DB_USER: username, DB_PASSWORD: password, DB_NAME: database } = process.env;
  const port = Number(process.env.DB_PORT ?? 5432);
  if (!host || !username || !password || !database || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('EGG_TEST_CASE_DATABASE_CONFIG');
  }
  const databaseConnection = new DataSource({
    type: 'postgres', host, port, username, password, database,
    synchronize: false, migrationsRun: false, installExtensions: false,
    extra: {
      max: 1, connectionTimeoutMillis: 5000,
      options: '-c search_path=public -c statement_timeout=15000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=15000',
    },
  });
  await databaseConnection.initialize();
  try {
    const proof = await databaseConnection.transaction('READ COMMITTED', async manager => {
      if (operation === 'apply') return applyEggTestCase(manager, actor, actionRef, snapshot);
      await manager.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const inspected = await inspectEggTestCase(manager);
      if (operation === 'verify' && !inspected.completed) throw new Error('EGG_TEST_CASE_VERIFY_PENDING');
      return inspected;
    });
    process.stdout.write(JSON.stringify({ operation, ...proof }) + '\n');
  } finally {
    await databaseConnection.destroy();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Emit bounded classifications so a protected run cannot expose underlying data or credentials.
    const message = error instanceof Error ? error.message : '';
    const errorCode = (error as { code?: unknown } | null)?.code;
    const cause = /^EGG_TEST_CASE_[A-Z_]+(?::[A-Za-z0-9_.-]+)?$/.test(message)
      ? message
      : typeof errorCode === 'string' && /^[0-9A-Z]{5}$/.test(errorCode) ? `SQLSTATE_${errorCode}` : 'UNCLASSIFIED';
    process.stderr.write(`EGG_TEST_CASE=HOLD ${cause}\n`);
    process.exitCode = 1;
  });
}
