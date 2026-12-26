import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { event, locked, retiredInvitation } from './core';
import { check, connection, digest, setting, Settings, verifyGovernance } from './storage';

// Offline handover only. Never expose the installer role or the ticket to the HTTP process.
export async function renewPending(input: Settings) {
  const office = setting(input, 'RENEW_OFFICE');
  const ticket = setting(input, 'RENEW_INVITE');
  const version = Number(setting(input, 'RENEW_VERSION'));
  const proof = digest(setting(input, 'VERIFICATION'));
  check(
    ['CONFIG', 'CONTROL'].includes(office) &&
      ticket.length >= 32 &&
      Number.isSafeInteger(version) &&
      version > 0,
    '无效的首装续办申请',
  );
  const source = await connection(input, true).initialize();
  try {
    return await locked(source, async (db) => {
      await verifyGovernance(db, input, false);
      const [pending] = await db.query(
        `SELECT id, invite_hash FROM r0_users
         WHERE office=$1 AND version=$2 AND status='INVITED' AND invite_hash IS NOT NULL
           AND (SELECT first_company IS NULL FROM r0_installation WHERE singleton)
           AND (SELECT current_user=pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.r0_users'::regclass)
         FOR UPDATE`,
        [office, version],
      );
      check(pending, '首装已完成、任职已变更或维护身份不符');
      const next = digest(ticket);
      const [used] = await db.query(
        `SELECT 1 FROM r0_events WHERE verb IN ('renew-pending','invitation-consumed') AND outcome='OK'
           AND detail->>'prior'=$1 LIMIT 1`,
        [retiredInvitation(next)],
      );
      check(!used && pending.invite_hash !== next, '必须使用全新邀请');
      await db.query(
        `UPDATE r0_users SET invite_hash=$1, invite_until=clock_timestamp()+interval '30 minutes',
           factor=NULL, failures=0, locked_until=NULL, version=version+1 WHERE id=$2`,
        [next, pending.id],
      );
      await event(db, 'install', 'renew-pending', pending.id, randomUUID(), 'OK', {
        office,
        version,
        proof,
        prior: retiredInvitation(pending.invite_hash),
      });
      return 'RENEWED';
    });
  } finally {
    await source.destroy();
  }
}

if (require.main === module) {
  const run = async () => {
    check(process.argv.length === 2, '不接受命令行凭据');
    return renewPending(process.env);
  };
  run()
    .then((result) => console.log('R0_RENEW=' + result))
    .catch(() => {
      console.error('R0_RENEW=HOLD');
      process.exitCode = 1;
    });
}
