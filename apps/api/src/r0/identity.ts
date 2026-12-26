import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { TOTP, Secret } from 'otpauth';
import {
  Actor,
  Db,
  employed,
  ensure,
  event,
  field,
  hash,
  normalize,
  open,
  retiredInvitation,
  seal,
  token,
  uuid,
} from './core';
export type Body = Record<string, unknown>;
const loginName = (b: Body) => normalize(field(b.login, '账号', 48));
const pwd = (v: unknown) => {
  ensure(
    typeof v === 'string' && v.length >= 12 && Buffer.byteLength(v) <= 72,
    '口令应为 12–72 字节，至少 12 个字符',
    400,
  );
  return v;
};
function stepOf(secret: string, otp: unknown) {
  if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) return -1;
  const timestamp = Date.now();
  const offset = new TOTP({ secret }).validate({ token: otp, window: 1, timestamp });
  return offset === null ? -1 : Math.floor(timestamp / 30000) + offset;
}
export async function limits(db: Db) {
  const [policy] = await db.query("SELECT data FROM r0_records WHERE kind='security' AND state='ACTIVE'");
  return {
    idle: Number(policy?.data.idle || 30),
    hours: Number(policy?.data.hours || 8),
    failures: Number(policy?.data.failures || 5),
    lock: Number(policy?.data.lock || 15),
  };
}
export async function enroll(db: Db, b: Body, trace: string) {
  const [u] = await db.query(
    `SELECT * FROM r0_users WHERE login=$1 AND invite_hash=$2 AND
    invite_until>now() AND status='INVITED' FOR UPDATE`,
    [loginName(b), hash(field(b.ticket, '邀请码', 1024))],
  );
  ensure(u, '邀请失效或已使用', 403);
  if (b.action === 'begin') {
    ensure(!u.factor, '请使用首次绑定时发放的密钥，或重新申请邀请');
    const secret = new Secret({ size: 20 }).base32;
    await db.query('UPDATE r0_users SET factor=$1 WHERE id=$2', [seal(secret), u.id]);
    await event(db, u.id, 'enroll.begin', u.id, trace);
    return { secret };
  }
  ensure(u.factor && u.failures < 5, '请重新申请邀请', 403);
  const step = stepOf(open(u.factor), b.otp);
  if (step < 0) {
    await db.query('UPDATE r0_users SET failures=failures+1 WHERE id=$1', [u.id]);
    await event(db, u.id, 'enroll', u.id, trace, 'DENIED');
    return { denied: true };
  }
  const recovery = token();
  await db.query(
    `UPDATE r0_users SET password_hash=$1,recovery_hash=$2,status='ACTIVE',last_step=$3,failures=0,
    invite_until=NULL,invite_hash=NULL,version=version+1 WHERE id=$4`,
    [await bcrypt.hash(pwd(b.password), 12), hash(recovery), step, u.id],
  );
  // Keep a domain-separated tombstone for both initial offices. Neither a ticket nor a login hash is logged.
  if (u.office !== 'MEMBER') {
    await event(db, u.id, 'invitation-consumed', u.id, trace, 'OK', {
      prior: retiredInvitation(u.invite_hash),
    });
  }
  await event(db, u.id, 'enroll', u.id, trace);
  return { recovery };
}
export async function login(db: Db, b: Body, device: string, trace: string) {
  const [u] = await db.query(
    `SELECT u.*, ${employed} AS current_member FROM r0_users u WHERE login=$1 FOR UPDATE`,
    [loginName(b)],
  );
  const policy = await limits(db);
  const eligible =
    u?.status === 'ACTIVE' && u.current_member && (!u.locked_until || u.locked_until.getTime() <= Date.now());
  const password = typeof b.password === 'string' && Buffer.byteLength(b.password) <= 72 ? b.password : '';
  const valid = eligible && (await bcrypt.compare(password, u.password_hash));
  const recovery = valid && typeof b.recovery === 'string' && u.recovery_hash === hash(b.recovery);
  const step = valid && !recovery ? stepOf(open(u.factor), b.otp) : -1;
  if (!valid || (!recovery && step <= Number(u.last_step))) {
    if (eligible)
      await db.query(
        `UPDATE r0_users SET failures=CASE WHEN failures+1 >= $2 THEN 0 ELSE failures+1 END,
      locked_until=CASE WHEN failures+1 >= $2 THEN now()+make_interval(mins=>$3) ELSE NULL END WHERE id=$1`,
        [u.id, policy.failures, policy.lock],
      );
    await event(db, u?.id || 'guest', 'login', 'session', trace, 'DENIED');
    return { denied: true };
  }
  const sid = randomUUID(),
    session = token();
  if (recovery)
    await db.query('UPDATE r0_sessions SET revoked=now() WHERE uid=$1 AND revoked IS NULL', [u.id]);
  await db.query(
    `UPDATE r0_users SET failures=0,locked_until=NULL,last_login=now(),last_step=greatest(last_step,$2),
    recovery_hash=CASE WHEN $3 THEN NULL ELSE recovery_hash END WHERE id=$1`,
    [u.id, step, !!recovery],
  );
  await db.query('INSERT INTO r0_sessions(id,uid,token_hash,device,instance) VALUES($1,$2,$3,$4,$5)', [
    sid,
    u.id,
    hash(session),
    device.slice(0, 100),
    process.env.R0_NODE || 'node',
  ]);
  await event(db, u.id, recovery ? 'login.recovery' : 'login', sid, trace);
  return { session, sid };
}
export async function authenticate(db: Db, session: string): Promise<Actor> {
  const { idle, hours } = await limits(db);
  const [actor] = await db.query(
    `SELECT u.id,u.login,u.label,u.person,u.office,s.id AS sid FROM r0_sessions s
    JOIN r0_users u ON u.id=s.uid WHERE s.token_hash=$1 AND s.revoked IS NULL AND u.status='ACTIVE'
    AND ${employed} AND s.seen>now()-make_interval(mins=>$2) AND s.started>now()-make_interval(hours=>$3)`,
    [hash(session), idle, hours],
  );
  ensure(actor, '会话已失效，请重新登录', 401);
  await db.query('UPDATE r0_sessions SET seen=now() WHERE id=$1', [actor.sid]);
  return actor;
}
export async function sessionCommand(db: Db, a: Actor, b: Body, trace: string) {
  const elevated = a.office !== 'MEMBER';
  if (b.action === 'factorRequest') {
    const [user] = await db.query('SELECT password_hash FROM r0_users WHERE id=$1', [a.id]);
    ensure(await bcrypt.compare(pwd(b.password), user.password_hash), '验证失败', 403);
    await db.query(
      "UPDATE r0_users SET reset_session=$2,reset_until=now()+interval '15 minutes',reset_by=NULL,pending_factor=NULL,version=version+1 WHERE id=$1",
      [a.id, a.sid],
    );
    await db.query(
      `INSERT INTO r0_outbox(uid,event,label) SELECT id,$1,'有验证器重绑申请，请独立核实身份' FROM r0_users
      WHERE office<>'MEMBER' AND person<>$2 AND status='ACTIVE'`,
      [trace, a.person],
    );
    await event(db, a.id, 'factorRequest', a.id, trace);
    return { ok: true };
  }
  if (b.action === 'factorApprove') {
    ensure(elevated, '须由独立管理人处理', 403);
    const [[u]] = await db.query(
      `UPDATE r0_users SET reset_by=$1,version=version+1 WHERE id=$2 AND version=$3 AND person<>$4
      AND status='ACTIVE' AND reset_until>now() AND reset_by IS NULL RETURNING id`,
      [a.id, uuid(b.id), b.version, a.person],
    );
    ensure(u, '申请失效或不可自审', 403);
    await event(db, a.id, 'factorApprove', u.id, trace, 'OK', { reason: field(b.reason, '核验依据') });
    return { ok: true };
  }
  if (b.action === 'factorBegin' || b.action === 'factorFinish') {
    const [u] = await db.query(
      `SELECT target.pending_factor FROM r0_users target JOIN r0_users approver ON approver.id=target.reset_by
        WHERE target.id=$1 AND target.reset_session=$2 AND target.reset_until>now()
        AND approver.person<>target.person AND approver.office<>'MEMBER' AND approver.status='ACTIVE'`,
      [a.id, a.sid],
    );
    ensure(u, '请先提交重绑申请并取得独立核准', 403);
    if (b.action === 'factorBegin') {
      ensure(!u.pending_factor, '请使用已发放的验证器或重新申请重绑');
      const secret = new Secret({ size: 20 }).base32;
      await db.query('UPDATE r0_users SET pending_factor=$1 WHERE id=$2', [seal(secret), a.id]);
      await event(db, a.id, 'factorBegin', a.id, trace);
      return { secret };
    }
    ensure(u.pending_factor, '请先生成新验证器密钥');
    const step = stepOf(open(u.pending_factor), b.otp);
    ensure(step >= 0, '动态码无效', 403);
    const recovery = token();
    await db.query(
      `UPDATE r0_users SET factor=pending_factor,pending_factor=NULL,last_step=$2,recovery_hash=$3,reset_by=NULL,
      reset_session=NULL,reset_until=NULL,version=version+1 WHERE id=$1`,
      [a.id, step, hash(recovery)],
    );
    await db.query('UPDATE r0_sessions SET revoked=now() WHERE uid=$1', [a.id]);
    await event(db, a.id, 'factorFinish', a.id, trace);
    return { recovery };
  }
  if (b.action === 'logout' || b.action === 'revoke') {
    const id = b.action === 'logout' ? a.sid : uuid(b.id);
    const [s] = await db.query('SELECT uid FROM r0_sessions WHERE id=$1', [id]);
    ensure(s && (elevated || s.uid === a.id), '无权管理会话', 403);
    await db.query('UPDATE r0_sessions SET revoked=now() WHERE id=$1 OR (uid=$2 AND $3)', [
      id,
      s.uid,
      b.all === true,
    ]);
    await event(db, a.id, String(b.action), id, trace);
    return { ok: true };
  }
  if (b.action === 'password') {
    const [u] = await db.query('SELECT * FROM r0_users WHERE id=$1', [a.id]);
    ensure(await bcrypt.compare(pwd(b.oldPassword), u.password_hash), '验证失败', 403);
    const recovery = token();
    await db.query('UPDATE r0_users SET password_hash=$1,recovery_hash=$2 WHERE id=$3', [
      await bcrypt.hash(pwd(b.password), 12),
      hash(recovery),
      a.id,
    ]);
    await db.query('UPDATE r0_sessions SET revoked=now() WHERE uid=$1', [a.id]);
    await event(db, a.id, 'password', a.id, trace);
    return { recovery };
  }
  ensure(elevated, '无权管理账号', 403);
  const id = uuid(b.id);
  const [u] = await db.query('SELECT * FROM r0_users WHERE id=$1', [id]);
  ensure(u && u.person !== a.person && u.office === 'MEMBER' && u.status !== 'ARCHIVED', '受保护的账号', 403);
  ensure(u.version === b.version, '账号版本已变化');
  const action = field(b.action, '操作');
  ensure(['disable', 'archive', 'reinvite', 'unlock'].includes(action), '不支持的操作', 400);
  const reason = field(b.reason, '操作原因');
  if (action === 'reinvite') {
    ensure(u.status === 'INVITED', '仅可重发未激活邀请');
    const credential = token();
    await db.query(
      "UPDATE r0_users SET invite_hash=$1,invite_until=now()+interval '30 minutes',factor=NULL,failures=0,version=version+1 WHERE id=$2",
      [hash(credential), id],
    );
    await event(db, a.id, action, id, trace, 'OK', { reason });
    return { credential };
  }
  if (action === 'archive') ensure(u.status === 'DISABLED', '请先停用');
  if (action === 'disable') ensure(u.status === 'ACTIVE', '仅允许停用已激活账户');
  await db.query('UPDATE r0_users SET status=$1,locked_until=NULL,failures=0,version=version+1 WHERE id=$2', [
    action === 'unlock' ? u.status : action === 'archive' ? 'ARCHIVED' : 'DISABLED',
    id,
  ]);
  if (action !== 'unlock') await db.query('UPDATE r0_sessions SET revoked=now() WHERE uid=$1', [id]);
  await event(db, a.id, action, id, trace, 'OK', { reason });
  return { ok: true };
}
