import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { Actor, ensure, field, normalize } from './records';
import { digest as hash, setting } from './storage';
export * from './records';
export { hash };
export type Db = EntityManager;
export const env = (key: string) => setting(process.env, key);

// Governance stores one approved tenure per member. No dependency on later trading migrations.
// In every query the user relation is aliased u. Missing or malformed dates fail closed.
export const employed = `NOT EXISTS (SELECT FROM r0_records t
  WHERE t.kind='tenure' AND t.state='ACTIVE' AND t.data->>'member'=u.id::text
  AND ((t.data->>'until') IS NULL OR (t.data->>'until')::timestamptz<=clock_timestamp()))`;
export const retiredInvitation = (fingerprint: string) => hash('r0-retired:' + fingerprint);
export const token = () => randomBytes(32).toString('base64url');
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
  const [existing] = await db.query("SELECT 1 FROM r0_users WHERE person=$1 AND status<>'ARCHIVED'", [
    person.id,
  ]);
  ensure(!existing, '同一人员已有在用身份');
  const id = randomUUID();
  await db.query(
    `INSERT INTO r0_users(id,person,login,label,office,status,invite_hash,invite_until)
    VALUES($1,$2,$3,$4,$5,'INVITED',$6,now()+interval '30 minutes')`,
    [id, person.id, login, field(label, '姓名', 60), office, hash(credential)],
  );
  return { id, credential };
}
