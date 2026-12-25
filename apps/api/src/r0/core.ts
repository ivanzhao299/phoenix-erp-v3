import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { Capital1798135200000 } from '../database/migrations/r0/1798135200000-Capital';
import { International1798131600000 } from '../database/migrations/r0/1798131600000-International';
import { Expansion1798128000000 } from '../database/migrations/r0/1798128000000-Expansion';
import { Trading1798124400000 } from '../database/migrations/r0/1798124400000-Trading';
import { Operations1798120800000 } from '../database/migrations/r0/1798120800000-Operations';
import { Governance1798117200000 } from '../database/migrations/r0/1798117200000-Governance';

export type Fields = Record<string, string>;
export type Actor = {
  id: string;
  person: string;
  login: string;
  label: string;
  office: 'CONFIG' | 'CONTROL' | 'MEMBER';
  sid: string;
};
export type Item = {
  id: string;
  code: string;
  company: string;
  kind: string;
  version: number;
  state: string;
  data: Fields;
};
export type Entry = {
  dependencies?: Record<string, number>;
  id: string;
  company: string;
  kind: string;
  version: number;
  data: Fields;
  state: string;
};
export type Db = EntityManager;
export class Refusal extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}
export function ensure(ok: unknown, msg: string, status = 409): asserts ok {
  if (!ok) throw new Refusal(msg, status);
}
export function field(value: unknown, label: string, max = 120) {
  ensure(
    typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/\p{Cc}/u.test(value),
    label + '填写不正确',
    400,
  );
  return value.trim();
}
export const uuid = (value: unknown) => {
  ensure(
    typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value),
    '标识无效',
    400,
  );
  return value.toLowerCase();
};
export const env = (key: string) => field(process.env['R0_' + key], key, 1024);
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
function masterKey() {
  const secret = env('KEY');
  ensure(/^[a-f0-9]{64}$/.test(secret), '缺少独立加密密钥');
  return Buffer.from(secret, 'hex');
}
export const keyCheck = () => hash(masterKey());
export function seal(value: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
}
export function open(value: string) {
  const bytes = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}
export function database(install = false) {
  const host = env('HOST'),
    database = env('DATABASE'),
    port = Number(env('PORT'));
  ensure(
    ['127.0.0.1', 'r0-db'].includes(host) &&
      /^phoenix_r0_[a-z0-9_]+$/.test(database) &&
      Number.isInteger(port) &&
      port > 0 &&
      port < 65536,
    '仅允许 R0 专库',
  );
  return new DataSource({
    type: 'postgres',
    host,
    database,
    port,
    username: env('USER'),
    password: env('PASSWORD'),
    synchronize: false,
    migrationsRun: false,
    logging: false,
    entities: [],
    migrationsTableName: 'r0_migrations',
    migrations: install
      ? [
          Governance1798117200000,
          Operations1798120800000,
          Trading1798124400000,
          Expansion1798128000000,
          International1798131600000,
          Capital1798135200000,
        ]
      : [],
    extra: { max: 8, statement_timeout: 15000, connectionTimeoutMillis: 4000 },
  });
}
// Only the isolated acceptance and preview databases may opt into H1 trials.
export async function trialModules(db: Db): Promise<string[]> {
  const active: { module: string }[] = await db.query(
    `SELECT t.module FROM r3_trial t JOIN r0_installation i ON i.instance=t.instance
 WHERE t.enabled AND i.database_name=current_database()
 AND current_database() IN ('phoenix_r0_first','phoenix_r0_preview') AND t.candidate=CASE WHEN t.module IN ('35','37') THEN 'Capital1798135200000' WHEN t.module IN ('33','34') THEN 'International1798131600000' ELSE 'Expansion1798128000000' END`,
  );
  return active.map((row) => row.module).sort();
}
export async function trialEnabled(db: Db, module: string) {
  return (await trialModules(db)).includes(module);
}
export async function verifyDb(db: Db, runtime = true) {
  const [r] = await db.query(`SELECT i.instance,i.key_check, current_user AS role,
    has_schema_privilege('public','CREATE') OR has_database_privilege(current_database(),'CREATE,TEMP')
    OR has_table_privilege('r0_events','UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('r0_migrations','INSERT,UPDATE,DELETE')
    OR pg_has_role((SELECT relowner FROM pg_class WHERE oid='r0_records'::regclass),'MEMBER') AS privileged
    FROM r0_installation i WHERE singleton AND database_name=current_database()`);
  ensure(r && r.instance === uuid(env('INSTANCE')) && r.key_check === keyCheck(), '库身份不匹配');
  ensure(!runtime || (!r.privileged && r.role === env('RUNTIME_ROLE')), '运行账户权限超出范围');
  const [health] = await db.query(`SELECT
    (SELECT count(*) FROM r0_users WHERE office IN ('CONFIG','CONTROL'))=2 AS owners,
    (SELECT count(*) FROM r0_records WHERE kind='dict' AND data->>'system'='1' AND state='ACTIVE')=25 AS seeds,
    (SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'r0_%')=16 AND
    (SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'r1_%')=4 AND
    EXISTS(SELECT 1 FROM pg_enum WHERE enumtypid='public.r2_book'::regtype AND enumlabel='CAPITAL') AND
    (SELECT count(*) FROM pg_index WHERE indisvalid AND indisunique AND indrelid='public.r1_documents'::regclass AND indexrelid IN
      (to_regclass('public.r35_cash_ref'),to_regclass('public.r35_allocation'),to_regclass('public.r35_payout')))=3 AND
    EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.r3_trial'::regclass AND conname='r3_trial_module_check'
      AND convalidated AND pg_get_constraintdef(oid) LIKE '%35%37%') AND
    to_regclass('public.r37_editions') IS NOT NULL AND to_regclass('public.r34_ledger') IS NOT NULL AND to_regclass('public.r34_snapshot') IS NOT NULL AND to_regclass('public.r3_trial') IS NOT NULL AND to_regclass('public.r3_lease') IS NOT NULL AND to_regclass('public.r3_merchant') IS NOT NULL AND to_regclass('public.r3_hourly') IS NOT NULL AND to_regclass('public.r3_channel') IS NOT NULL AND to_regclass('public.r2_journal') IS NOT NULL AND to_regclass('public.r2_values') IS NOT NULL AND to_regclass('public.inv_ledger') IS NOT NULL AND to_regclass('public.inv_batches') IS NOT NULL AS structure`);
  ensure(health.seeds && health.owners && health.structure, '首装结构或种子不完整');
  if (runtime) {
    const [role] =
      await db.query(`SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
      OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      OR EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='public' AND
       (has_table_privilege(current_user,quote_ident(schemaname)||'.'||quote_ident(tablename),'DELETE,TRUNCATE,TRIGGER,REFERENCES')
        OR (tablename IN ('r3_channel','r3_merchant','r3_trial') AND has_table_privilege(current_user,tablename,'INSERT,UPDATE,DELETE,TRUNCATE')) OR (tablename IN ('r37_editions','r34_snapshot','r34_ledger','r3_readings','r3_lease','r0_people','r0_files','r0_versions','r0_receipts','r0_exports','r1_steps','r1_runs','r1_lots','inv_ledger','r2_journal','r2_values') AND
            has_table_privilege(current_user,quote_ident(schemaname)||'.'||quote_ident(tablename),'UPDATE')))) AS unsafe
      FROM pg_roles WHERE rolname=current_user`);
    ensure(role && !role.unsafe, '运行身份权限超出范围');
  }
  const [{ names }] = await db.query('SELECT array_agg(name ORDER BY id) AS names FROM r0_migrations');
  ensure(
    names?.join() ===
      'Governance1798117200000,Operations1798120800000,Trading1798124400000,Expansion1798128000000,International1798131600000,Capital1798135200000',
    '独立迁移账本不一致',
  );
}
export async function event(
  db: Db,
  actor: string,
  verb: string,
  target: string,
  trace: string,
  outcome = 'OK',
  detail: object = {},
) {
  await db.query('INSERT INTO r0_events(actor,verb,target,trace,outcome,detail) VALUES ($1,$2,$3,$4,$5,$6)', [
    actor,
    verb,
    target,
    trace,
    outcome,
    detail,
  ]);
}
export async function notify(db: Db, uid: string, eventId: string, label: string) {
  await db.query('INSERT INTO r0_outbox(uid,event,label) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [
    uid,
    eventId,
    label,
  ]);
}
export async function locked<T>(ds: DataSource, run: (db: Db) => Promise<T>) {
  // R0 control-plane operations are infrequent. Serialize grant changes and checks across instances.
  return ds.transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(1798117200)');
    return run(db);
  });
}
export async function invite(
  db: Db,
  login: string,
  label: string,
  roster: string,
  office: Actor['office'],
  proof: string,
  credential = token(),
) {
  login = normalize(field(login, '登录名', 48));
  ensure(/^[a-z0-9_.-]{3,48}$/.test(login), '登录名仅支持英文、数字及 . _ -', 400);
  const identifier = hash(normalize(field(roster, '名册编号', 64)));
  const pid = randomUUID();
  await db.query(
    'INSERT INTO r0_people(id,roster_hash,verified_by) VALUES($1,$2,$3) ON CONFLICT(roster_hash) DO NOTHING',
    [pid, identifier, proof],
  );
  const [person] = await db.query('SELECT id FROM r0_people WHERE roster_hash=$1', [identifier]);
  const id = randomUUID();
  await db.query(
    `INSERT INTO r0_users(id,person,login,label,office,status,invite_hash,invite_until)
    VALUES($1,$2,$3,$4,$5,'INVITED',$6,now()+interval '30 minutes')`,
    [id, person.id, login, field(label, '姓名', 60), office, hash(credential)],
  );
  return { id, credential };
}
