import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { EntityManager, MigrationExecutor } from 'typeorm';
import {
  booksRead,
  stockLogs,
  stockRead,
  appendOnly,
  check,
  connection,
  dictionary,
  operationDictionary,
  digest,
  identity,
  limitedRole,
  mutable,
  readable,
  setting,
  Settings,
  verifyGovernance,
} from './storage';

const normalize = (v: string) => v.normalize('NFKC').trim().toLowerCase();

function offices(input: Settings) {
  const owners = ['CONFIG', 'CONTROL'].map((office) => ({
    office,
    login: normalize(setting(input, office + '_LOGIN', 48)),
    label: setting(input, office + '_LABEL', 60),
    roster: normalize(setting(input, office + '_ROSTER', 64)),
    ticket: setting(input, office + '_INVITE'),
  }));
  const [a, b] = owners;
  check(
    a.roster !== b.roster &&
      a.ticket !== b.ticket &&
      a.login !== b.login &&
      owners.every((o) => o.ticket.length >= 32 && o.roster && /^[a-z0-9_.-]{3,48}$/.test(o.login)),
    '首装要求两名不同的核验人员、独立登录名和独立邀请',
  );
  return owners;
}

async function seedDictionary(db: EntityManager, groups: Record<string, string[]>) {
  for (const [group, values] of Object.entries(groups)) {
    for (const value of values) {
      await db.query(
        `INSERT INTO r0_records(id,code,kind,company,state,version,data,key_name)
        VALUES ($1,$2,'dict','ROOT','ACTIVE',1,$3,$4)`,
        [
          randomUUID(),
          group + '.' + value,
          { name: value, group, value, system: '1' },
          normalize(group + ':' + value),
        ],
      );
    }
  }
}
async function seed(db: EntityManager, input: Settings) {
  const { instance, keyCheck } = identity(input);
  const proof = setting(input, 'VERIFICATION');
  await db.query('INSERT INTO r0_installation(instance,key_check) VALUES ($1,$2)', [instance, keyCheck]);
  for (const o of offices(input)) {
    const person = randomUUID();
    await db.query('INSERT INTO r0_people(id,roster_hash,verified_by) VALUES($1,$2,$3)', [
      person,
      digest(o.roster),
      proof,
    ]);
    await db.query(
      `INSERT INTO r0_users(id,person,login,label,office,status,invite_hash,invite_until)
      VALUES($1,$2,$3,$4,$5,'INVITED',$6,now()+interval '30 minutes')`,
      [randomUUID(), person, o.login, o.label, o.office, digest(o.ticket)],
    );
  }
  await seedDictionary(db, dictionary);
  await db.query(
    `INSERT INTO r0_records(id,code,kind,company,state,version,data)
    VALUES ($1,'GROUP','group','ROOT','ACTIVE',1,$2)`,
    [randomUUID(), { name: '集团' }],
  );
  await db.query(
    `INSERT INTO r0_events(actor,verb,target,trace,outcome,detail)
    VALUES ('install','first-use','ROOT',$1,'OK','{}')`,
    [randomUUID()],
  );
}

// Explicit operator action only. No Nest startup hook, application datasource or legacy migrations.
export async function install(settings: Settings, operations = false, trading = false, expansion = false, international = false) {
  expansion = expansion || international;
  trading = trading || expansion;
  operations = operations || trading;
  const input = Object.fromEntries(Object.entries(settings).filter(([key]) => key.startsWith('R0_')));
  const source = await connection(input, true, operations, trading, expansion, international).initialize();
  try {
    const role = setting(input, 'RUNTIME_ROLE');
    const name = setting(input, 'DATABASE');
    return await source.transaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(1798117201)');
      const [shape] = await db.query(
        `SELECT current_database()=$1 AND current_schema()='public' AS target,
        to_regclass('public.r0_installation') AS marker,
        NOT EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace) AND
        NOT EXISTS(SELECT FROM pg_namespace WHERE nspname NOT IN ('public','information_schema')
          AND nspname !~ '^pg_') AND
        NOT EXISTS(SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace) AND
        NOT EXISTS(SELECT FROM pg_type WHERE typnamespace='public'::regnamespace) AS empty`,
        [name],
      );
      check(shape.target, '专库目标不匹配');
      const grantOperations = async () => {
        await seedDictionary(db, operationDictionary);
        await db.query(`GRANT USAGE ON SEQUENCE r1_no TO "${role}";
        GRANT SELECT ON ${stockRead.join(',')} TO "${role}";
        GRANT INSERT ON ${stockLogs.join(',')} TO "${role}";
        GRANT INSERT,UPDATE ON r1_documents TO "${role}"`);
      };
      const grantTrading = () => db.query(`GRANT SELECT,INSERT ON ${booksRead.join(',')} TO "${role}"`);
      const grantExpansion = () => db.query(`GRANT SELECT ON r3_trial TO "${role}"`);
      if (shape.marker) {
        await db.query('SELECT pg_advisory_xact_lock(1798117200)');
        const ready = await verifyGovernance(db, input, false);
        const [{ count }] = await db.query('SELECT count(*)::int AS count FROM r0_migrations');
        const target = international ? 5 : expansion ? 4 : trading ? 3 : operations ? 2 : 1;
        if (count >= target) return 'UNCHANGED';
        await new MigrationExecutor(source, db.queryRunner).executePendingMigrations();
        if (!ready) await grantOperations();
        if (trading && count < 3) await grantTrading();
        if (expansion) await grantExpansion();
        await verifyGovernance(db, input, false);
        return 'UPGRADED';
      }
      check(shape.empty, '拒绝覆盖非空库');
      await limitedRole(db, role);
      // Use the same QueryRunner for DDL, migration ledger, grants and seeds. Any error undoes all four.
      const executor = new MigrationExecutor(source, db.queryRunner);
      await executor.executePendingMigrations();
      await seed(db, input);
      // Both interpolated identifiers were validated by connection(). Table names are fixed constants.
      await db.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC;
        REVOKE ALL ON DATABASE "${name}" FROM PUBLIC;
        GRANT CONNECT ON DATABASE "${name}" TO "${role}";
        GRANT USAGE ON SCHEMA public TO "${role}";
        GRANT USAGE ON SEQUENCE r0_code TO "${role}";
        GRANT SELECT ON ${readable.join(',')} TO "${role}";
        GRANT UPDATE(first_company) ON r0_installation TO "${role}";
        GRANT INSERT ON ${appendOnly.join(',')} TO "${role}";
        GRANT INSERT,UPDATE ON ${mutable.join(',')} TO "${role}"`);
      if (operations) await grantOperations();
      if (trading) await grantTrading();
      if (expansion) await grantExpansion();
      await verifyGovernance(db, input, false);
      return 'CREATED';
    });
  } finally {
    await source.destroy();
  }
}

if (require.main === module) {
  const operations = process.argv.length === 3 && process.argv[2] === '--operations';
  const trading = process.argv.length === 3 && process.argv[2] === '--trading';
  const expansion = process.argv.length === 3 && process.argv[2] === '--expansion';
  const international = process.argv.length === 3 && process.argv[2] === '--international';
  if (process.argv.length !== 2 && !operations && !trading && !expansion && !international) {
    console.error('R0_INSTALL=UNSUPPORTED_MODE');
    process.exitCode = 1;
  } else {
    install(process.env, operations, trading, expansion, international)
      .then((result) => console.log('R0_INSTALL=' + result))
      .catch(() => {
        // Driver errors can contain query values. Do not log them.
        console.error('R0_INSTALL=HOLD');
        process.exitCode = 1;
      });
  }
}
