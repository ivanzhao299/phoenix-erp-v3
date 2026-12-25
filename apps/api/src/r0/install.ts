import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { database, ensure, env, event, hash, invite, keyCheck, normalize, uuid, verifyDb } from './core';

async function install() {
  const ds = await database(true).initialize();
  const lock = ds.createQueryRunner();
  try {
    await lock.connect();
    await lock.query('SELECT pg_advisory_lock(1798117201)');
    const role = env('RUNTIME_ROLE');
    ensure(/^r0_[a-z0-9_]+$/.test(role) && role !== env('USER'), '运行账户无效');
    const [privileges] = await lock.query(
      `SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS elevated
      FROM pg_roles WHERE rolname=$1 AND rolcanlogin`,
      [role],
    );
    ensure(privileges && !privileges.elevated, '运行账户必须独立且受限');
    const [shape] = await lock.query(`SELECT to_regclass('public.r0_installation') AS marker,
      (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') AS tables`);
    if (shape.marker) {
      const [installed] = await lock.query('SELECT count(*)::int AS n FROM r0_installation');
      if (installed.n) {
        if (process.argv.includes('--upgrade')) {
          const [marker] = await lock.query(
            'SELECT instance,key_check FROM r0_installation WHERE singleton AND database_name=current_database()',
          );
          ensure(
            marker?.instance === uuid(env('INSTANCE')) && marker.key_check === keyCheck(),
            '升级库身份不匹配',
          );
          const [{ names }] = await lock.query(
            'SELECT array_agg(name ORDER BY id) AS names FROM r0_migrations',
          );
          ensure(
            [
              'Governance1798117200000',
              'Governance1798117200000,Operations1798120800000',
              'Governance1798117200000,Operations1798120800000,Trading1798124400000',
              'Governance1798117200000,Operations1798120800000,Trading1798124400000,Expansion1798128000000',
              'Governance1798117200000,Operations1798120800000,Trading1798124400000,Expansion1798128000000,International1798131600000',
              'Governance1798117200000,Operations1798120800000,Trading1798124400000,Expansion1798128000000,International1798131600000,Capital1798135200000',
            ].includes(names?.join()),
            '未知迁移账本',
          );
          const [legacy] = await lock.query(
            "SELECT 1 FROM r0_records WHERE kind='source' AND data->>'house' NOT IN (SELECT id::text FROM r0_records WHERE kind='house') LIMIT 1",
          );
          ensure(!legacy, '旧版仅配置来源无法推断实际占舍，请从空库重新核准');
          await ds.runMigrations({ transaction: 'all' });
          await ds.transaction(async (db) => {
            await db.query(`GRANT SELECT ON r37_editions,r34_ledger,r34_snapshot,r3_trial,r3_hourly,r3_latest,r3_readings,r3_lease,r3_channel,r3_merchant,r2_journal,r2_values,r1_steps,r1_runs,r1_lots,inv_ledger,r1_documents,inv_batches TO "${role}";
            GRANT INSERT ON r37_editions,r34_ledger,r34_snapshot,r3_readings,r3_lease,r2_journal,r2_values,r1_steps,r1_runs,r1_lots,inv_ledger TO "${role}";
            GRANT INSERT,UPDATE ON r1_documents TO "${role}";
            GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
            await verifyDb(db, false);
          });
          console.log('R1_UPGRADE=VERIFIED');
          return;
        }
        if (process.argv.includes('--recover-copy')) {
          const next = uuid(env('NEXT_INSTANCE'));
          const expected = uuid(env('INSTANCE'));
          ensure(next !== expected, '恢复库必须换用新实例标识');
          await ds.transaction(async (db) => {
            const [isolation] = await db.query(
              `SELECT NOT has_database_privilege($1::name,current_database(),'CONNECT')
                AND NOT EXISTS(SELECT 1 FROM pg_stat_activity
                  WHERE datname=current_database() AND usename=$1) AS fenced`,
              [role],
            );
            ensure(isolation.fenced, '恢复库尚未隔离运行账户');
            const [[changed]] = await db.query(
              `UPDATE r0_installation SET database_name=current_database(),instance=$1
              WHERE singleton AND database_name<>current_database() AND instance=$2 AND key_check=$3 RETURNING singleton`,
              [next, expected, keyCheck()],
            );
            ensure(changed, '仅允许接管同源备份的新库副本');
            await db.query('UPDATE r3_trial SET enabled=false');
            await db.query('SELECT pg_advisory_xact_lock(1798117200)');
            await db.query(
              "UPDATE r0_users SET status='DISABLED',factor=NULL,password_hash=NULL,recovery_hash=NULL,version=version+1 WHERE office<>'MEMBER'",
            );
            await db.query('UPDATE r0_sessions SET revoked=now() WHERE revoked IS NULL');
            await db.query('UPDATE r0_exports SET expires=now() WHERE expires>now()');
            await db.query(`UPDATE r0_users SET reset_by=NULL,reset_session=NULL,reset_until=NULL,pending_factor=NULL,
                invite_until=NULL,invite_hash=NULL,version=version+1 WHERE reset_session IS NOT NULL OR status='INVITED'`);
            // A restored snapshot cannot prove grants or employment have not changed since backup.
            await db.query(
              "UPDATE r0_users SET status='DISABLED',version=version+1 WHERE office='MEMBER' AND status='ACTIVE'",
            );
            await db.query(
              "UPDATE r0_requests SET stage='REJECTED',decision='恢复后须重新核验',decided=now() WHERE stage IN ('PENDING','SCHEDULED')",
            );
            await db.query(
              `WITH blocked AS (
              UPDATE r0_records SET state='FROZEN',version=version+1,changed_at=now()
              WHERE kind='grant' AND state='ACTIVE' AND data->>'effect'='允许'
              RETURNING id,kind,company,code,state,data,version)
              INSERT INTO r0_versions(id,version,snapshot,request_id)
              SELECT id,version,to_jsonb(blocked),$1 FROM blocked`,
              [randomUUID()],
            );
            await event(db, 'install', 'recover-copy', next, randomUUID());
            process.env.R0_INSTANCE = next;
            await verifyDb(db, false);
            await db.query(`GRANT CONNECT ON DATABASE "${env('DATABASE')}" TO "${role}"`);
          });
          console.log('R0_INSTALL=RECOVERED');
          return;
        }
        await verifyDb(lock.manager, false);
        if (process.argv.includes('--recover-offices')) {
          const people = ['CONFIG', 'CONTROL'].map((k) => ({
            office: k,
            login: env('NEW_' + k + '_LOGIN'),
            label: env('NEW_' + k + '_LABEL'),
            roster: env('NEW_' + k + '_ROSTER'),
            ticket: env('NEW_' + k + '_INVITE'),
            evidence: env('NEW_' + k + '_PROOF'),
          }));
          ensure(
            normalize(people[0].roster) !== normalize(people[1].roster) &&
              people[0].ticket !== people[1].ticket &&
              people[0].evidence !== people[1].evidence &&
              people.every((o) => o.ticket.length >= 32 && o.evidence.length >= 8),
            '需独立核验和两份不同的短期邀请',
          );
          await ds.transaction(async (db) => {
            await db.query('SELECT pg_advisory_xact_lock(1798117200)');
            const [restored] = await db.query(`SELECT 1 FROM r0_installation i WHERE i.singleton
             AND EXISTS(SELECT 1 FROM r0_events e WHERE e.verb='recover-copy' AND e.target=i.instance::text)
             AND (SELECT count(*) FROM r0_users WHERE office IN ('CONFIG','CONTROL') AND status='DISABLED' AND factor IS NULL AND password_hash IS NULL)=2`);
            ensure(restored, '只能在完成隔离接管、双管理身份均已作废的副本重建');
            const incident = uuid(env('RECOVERY_CASE'));
            const [seen] = await db.query(
              "SELECT 1 FROM r0_events WHERE verb='recover-offices' AND trace=$1",
              [incident],
            );
            ensure(!seen, '恢复事项已处理');
            await db.query('UPDATE r0_sessions SET revoked=now() WHERE revoked IS NULL');
            await db.query(
              "UPDATE r0_requests SET stage='REJECTED',decision='管理链重建后重新提交',decided=now() WHERE stage IN ('PENDING','SCHEDULED')",
            );
            await db.query(`UPDATE r0_users SET status='ARCHIVED',office='MEMBER',password_hash=NULL,factor=NULL,recovery_hash=NULL,
              invite_hash=NULL,invite_until=NULL,reset_session=NULL,pending_factor=NULL,version=version+1 WHERE office<>'MEMBER'`);
            for (const o of people) {
              const [overlap] = await db.query(
                "SELECT 1 FROM r0_people p JOIN r0_users u ON p.id=u.person WHERE p.roster_hash=$1 AND u.status<>'ARCHIVED'",
                [hash(normalize(o.roster))],
              );
              ensure(!overlap, '核验人员另有在用身份');
              const u = await invite(
                db,
                o.login,
                o.label,
                o.roster,
                o.office as 'CONFIG' | 'CONTROL',
                o.evidence,
                o.ticket,
              );
              await event(db, 'install', 'recover-offices', u.id, incident, 'OK', {
                office: o.office,
                proofHash: hash(o.evidence),
              });
            }
            await verifyDb(db, false);
          });
          console.log('R0_OFFICES=REISSUED');
          return;
        }
        if (process.argv.includes('--renew-pending')) {
          const office = env('RENEW_OFFICE');
          ensure(['CONFIG', 'CONTROL'].includes(office), '指定首装管理身份');
          const nextTicket = env('RENEW_INVITE');
          ensure(nextTicket.length >= 32, '请使用新的一次性邀请');
          await ds.transaction(async (db) => {
            const [[u]] = await db.query(
              `UPDATE r0_users SET invite_hash=$1,invite_until=now()+interval '30 minutes',failures=0,factor=NULL,version=version+1
              WHERE office=$2 AND status='INVITED' AND invite_hash IS DISTINCT FROM $1 AND NOT EXISTS(SELECT 1 FROM r0_installation WHERE first_company IS NOT NULL) RETURNING id`,
              [hash(nextTicket), office],
            );
            ensure(u, '仅允许续办未完成的首次交接');
            await event(db, 'install', 'renew', u.id, randomUUID());
          });
          console.log('R0_INSTALL=RENEWED');
          return;
        }
        console.log('R0_INSTALL=UNCHANGED');
        return;
      }
      const [rows] = await lock.query('SELECT count(*)::int AS n FROM r0_users');
      ensure(!rows.n, '拒绝覆盖非空实例');
    } else ensure(!shape.tables, '拒绝非空旧库');
    ensure(
      !process.argv.includes('--recover-offices') &&
        !process.argv.includes('--upgrade') &&
        !process.argv.includes('--recover-copy') &&
        !process.argv.includes('--renew-pending'),
      '当前实例未初始化',
    );
    const instance = uuid(env('INSTANCE')),
      key = keyCheck();
    const owners = ['CONFIG', 'CONTROL'].map((k) => ({
      login: env(k + '_LOGIN'),
      label: env(k + '_LABEL'),
      roster: env(k + '_ROSTER'),
      ticket: env(k + '_INVITE'),
    }));
    ensure(
      normalize(owners[0].roster) !== normalize(owners[1].roster) &&
        owners.every((o) => o.ticket.length >= 32) &&
        owners[0].ticket !== owners[1].ticket,
      '首装需要两名不同的核验人员和独立邀请',
    );
    await ds.runMigrations({ transaction: 'all' });
    await ds.transaction(async (db) => {
      await db.query('INSERT INTO r0_installation(instance,key_check) VALUES ($1,$2)', [instance, key]);
      for (const [i, u] of owners.entries())
        await invite(db, u.login, u.label, u.roster, i ? 'CONTROL' : 'CONFIG', env('VERIFICATION'), u.ticket);
      const seeds: Record<string, string[]> = {
        SYS_CURRENCY: ['LAK', 'CNY', 'USD', 'THB', 'VND'],
        UNIT: ['枚', 'kg', '包', '盒', '箱'],
        INV_STOCK_STATUS: ['AVAILABLE', 'RESERVED', 'QUARANTINE', 'DAMAGED', 'FROZEN'],
        HOUSE_TYPE: ['LAYER'],
        MATERIAL_TYPE: ['饲料', '包材', '兽药'],
        PURPOSE: ['原料', '成品', '待检', '异常保管'],
        QUALITY: ['需检验', '免检'],
      };
      for (const [group, values] of Object.entries(seeds))
        for (const value of values) {
          await db.query(
            `INSERT INTO r0_records(id,code,kind,company,state,version,data,key_name)
        VALUES($1,$2,'dict','ROOT','ACTIVE',1,$3,$4)`,
            [
              randomUUID(),
              group + '.' + value,
              { name: value, group, value, system: '1' },
              normalize(group + ':' + value),
            ],
          );
        }
      await db.query(
        `INSERT INTO r0_records(id,code,kind,company,state,version,data)
        VALUES ($1,'GROUP','group','ROOT','ACTIVE',1,$2)`,
        [randomUUID(), { name: '集团' }],
      );
      await event(db, 'install', 'first-use', 'ROOT', randomUUID());
      await db.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC;
        REVOKE ALL ON DATABASE "${env('DATABASE')}" FROM PUBLIC;
        GRANT CONNECT ON DATABASE "${env('DATABASE')}" TO "${role}";
        GRANT USAGE ON SCHEMA public TO "${role}";
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}";
        GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO "${role}";
        GRANT UPDATE(first_company) ON r0_installation TO "${role}";
        GRANT INSERT ON r37_editions,r34_ledger,r34_snapshot,r3_readings,r3_lease,r2_journal,r2_values,r1_steps,r1_runs,r1_lots,inv_ledger,r0_events,r0_versions,r0_people,r0_receipts,r0_exports,r0_files TO "${role}";
        GRANT INSERT,UPDATE ON r1_documents,r0_users,r0_sessions,r0_records,r0_requests,r0_inbox,r0_outbox,r0_numbers,r0_quality TO "${role}"`);
    });
    console.log('R0_INSTALL=CREATED');
  } finally {
    await lock.release();
    await ds.destroy();
  }
}
install().catch((e) => {
  console.error('R0_INSTALL=HOLD', e.code || e.constructor.name);
  process.exitCode = 1;
});
