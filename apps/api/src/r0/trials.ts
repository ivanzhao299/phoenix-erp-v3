import { randomUUID } from 'node:crypto';
import { check, connection, identity, setting, Settings, verifyGovernance } from './storage';
import { expansionAccess, verifyExpansion } from './expansion-schema';
import { candidateFor, internationalInstalled, internationalCandidate, isolated, Trial, packaged, installed, trialModules } from './trial-registry';
export { trialModules, trialEnabled } from './trial-registry';

// The copy must remain fenced until the separate identity and permission recovery has been reviewed.
// Never rebind a copied database, revoke access to the source, or open runtime connections here.
export async function suspendRestoredTrials(input: Settings) {
  const source = await connection(input, true).initialize();
  try {
    return await source.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(1798117201)');
      await db.query('SELECT pg_advisory_xact_lock(1798117200)');
      const role = setting(input, 'RUNTIME_ROLE');
      const { instance, keyCheck } = identity(input);
      const [copy] = await db.query(
        `SELECT 1 FROM r0_installation i WHERE i.singleton AND i.instance=$1 AND i.key_check=$2
          AND i.database_name<>current_database() AND current_database()=$3 AND current_user<>$4
          AND current_user=(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='r3_trial'::regclass)
          AND NOT has_database_privilege($4::name,current_database(),'CONNECT')
          AND NOT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND usename=$4)
          AND has_table_privilege($4::name,'r3_trial','SELECT') FOR UPDATE`,
        [instance, keyCheck, setting(input, 'DATABASE'), role],
      );
      check(copy && (await installed(db)), '只允许处置已隔离的同源扩围副本');
      await verifyExpansion(db);
      await db.query('UPDATE r3_trial SET enabled=false WHERE enabled');
      await db.query(`REVOKE INSERT ON r3_lease,r3_readings FROM "${role}"`);
      const [fence] = await db.query(
        `SELECT NOT has_any_column_privilege($1::name,'r3_readings','INSERT,UPDATE') AND
          NOT has_any_column_privilege($1::name,'r3_lease','INSERT,UPDATE') AND
          NOT has_any_column_privilege($1::name,'r3_trial','INSERT,UPDATE') AS ok`, [role],
      );
      check(fence.ok, '恢复副本仍有扩围写权限');
      await db.query(
        "INSERT INTO r0_events(actor,verb,target,trace,outcome,detail) VALUES('install','trial-fence',current_database(),$1,'OK','{}')",
        [randomUUID()],
      );
      return [];
    });
  } finally {
    await source.destroy();
  }
}

// Installer-only command. Take the same transaction locks as install and business requests.
// A recovery copy suspends every trial before runtime access is restored.
export async function configureTrial(input: Settings, module: Trial | 'all', enable: boolean) {
  check(['31', '32', '33', '34', '36', 'all'].includes(module) && typeof enable === 'boolean', '未知扩围模块');
  check(!enable || (module !== 'all' && packaged.includes(module)), '该分包尚未安装');
  const candidate = module === 'all' ? 'all' : candidateFor(module);
  const source = await connection(input, true).initialize();
  try {
    return await source.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(1798117201)');
      await db.query('SELECT pg_advisory_xact_lock(1798117200)');
      const [owner] = await db.query("SELECT current_user=pg_get_userbyid(relowner) AS ok FROM pg_class WHERE oid='r0_installation'::regclass");
      check(owner?.ok, '仅安装身份可管理分包');
      await verifyGovernance(db, input, false);
      check(await installed(db), '尚未安装扩围结构');
      const role = setting(input, 'RUNTIME_ROLE');
      if (enable) {
        if (candidate === internationalCandidate) check(await internationalInstalled(db),'尚未安装第二组结构');
        check(isolated.includes(setting(input, 'DATABASE')), '仅允许隔离试用库');
        const rows = await db.query(
          `INSERT INTO r3_trial(module,instance,candidate,enabled) VALUES($1,$2,$3,true)
           ON CONFLICT(module) DO UPDATE SET enabled=true
           WHERE r3_trial.instance=excluded.instance AND r3_trial.candidate=excluded.candidate
           RETURNING module`,
          [module, identity(input).instance, candidate],
        );
        check(rows.length === 1, '已有登记的实例或版本不一致');
      } else {
        await db.query("UPDATE r3_trial SET enabled=false WHERE module=$1 OR $1='all'", [module]);
      }
      const access = await expansionAccess(db);
      await db.query(`GRANT SELECT ON ${access.read.join(',')} TO "${role}"`);
      if (access.insert.length)
        await db.query(`GRANT INSERT ON ${access.insert.join(',')} TO "${role}"`);
      else await db.query(`REVOKE INSERT ON r3_lease,r3_readings FROM "${role}"`);
      await db.query(
        `INSERT INTO r0_events(actor,verb,target,trace,outcome,detail)
         VALUES ('install',$1,$2,$3,'OK',$4)`,
        [enable ? 'trial-enable' : 'trial-disable', module, randomUUID(), { candidate }],
      );
      await verifyGovernance(db, input, false);
      return trialModules(db);
    });
  } finally {
    await source.destroy();
  }
}

if (require.main === module) {
  const mode = process.argv.length === 3 && /^--(enable|disable)=(31|32|33|34|36|all)$/.exec(process.argv[2]);
  const restore = process.argv.length === 3 && process.argv[2] === '--fence-copy';
  if (!mode && !restore) {
    console.error('R3_TRIAL=UNSUPPORTED_MODE');
    process.exitCode = 1;
  } else {
    const run = mode ? configureTrial(process.env, mode[2] as Trial | 'all', mode[1] === 'enable')
      : suspendRestoredTrials(process.env);
    run
      .then(active => console.log('R3_TRIAL=' + (active.join(',') || 'OFF')))
      .catch(() => {
        console.error('R3_TRIAL=HOLD');
        process.exitCode = 1;
      });
  }
}
