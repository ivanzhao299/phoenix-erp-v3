import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { applyDongpengTestBaseline, inspectDongpengTestBaseline } from '../modules/wms/dongpeng-test-baseline-cleanup';

async function main() {
  const [operation] = process.argv.slice(2);
  const actor = process.env.DONGPENG_BASELINE_ACTOR ?? '';
  const actionRef = process.env.DONGPENG_BASELINE_ACTION_REF ?? '';
  const snapshot = process.env.DONGPENG_BASELINE_EXPECTED_SNAPSHOT ?? '';
  const backup = process.env.DONGPENG_BASELINE_BACKUP_SHA256 ?? '';
  const applying = operation === 'apply';
  if (process.argv.length !== 3 || !['inspect', 'apply', 'verify'].includes(operation)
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
    extra: { max: 1, connectionTimeoutMillis: 5000,
      options: '-c search_path=public -c statement_timeout=20000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=20000' },
  });
  await connection.initialize();
  try {
    const proof = await connection.transaction('READ COMMITTED', async manager => {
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
