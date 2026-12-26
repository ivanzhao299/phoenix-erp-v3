import { connection, verifyGovernance } from './storage';
import { randomUUID } from 'node:crypto';
import { Db, ensure, event, locked } from './core';

// Maintenance role only. A pending release never clears an existing hold.
export async function retention(db: Db, apply = false) {
  const [hold] = await db.query(
    `SELECT id FROM r0_records WHERE kind='hold' AND state='ACTIVE' AND data->>'mode'='保全' LIMIT 1`,
  );
  if (hold) return { held: true };
  const counts: Record<string, number> = {};
  for (const [table, condition] of [
    ['r0_sessions', "coalesce(revoked,seen)<now()-interval '90 days'"],
    [
      'r0_events',
      `CASE WHEN verb IN ('login','login.recovery','logout','refused','revoke','password','unlock','factorRequest','factorApprove','factorFinish','enroll','enroll.begin') THEN happened<now()-interval '90 days' ELSE happened<now()-interval '365 days' END AND verb NOT IN ('first-use','renew-pending','invitation-consumed')`,
    ],
    ['r0_exports', 'expires<=now()'],
  ]) {
    const [r] = await db.query(
      apply
        ? `WITH old AS (DELETE FROM ${table} WHERE ${condition} RETURNING 1) SELECT count(*)::int AS n FROM old`
        : `SELECT count(*)::int AS n FROM ${table} WHERE ${condition}`,
    );
    counts[table] = r.n;
  }
  if (apply) await event(db, 'maintenance', 'retention', 'ROOT', randomUUID(), 'OK', counts);
  return { held: false, counts };
}
async function run() {
  const ds = await connection(process.env, true).initialize();
  try {
    await locked(ds, async (db) => {
      await verifyGovernance(db, process.env, false);
      const [r] = await db.query(
        "SELECT current_user=pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid='r0_events'::regclass",
      );
      ensure(r?.owner, '必须由专库维护身份执行');
      const apply = process.argv.includes('--apply');
      console.log('R0_RETENTION', JSON.stringify({ apply, ...(await retention(db, apply)) }));
    });
  } finally {
    await ds.destroy();
  }
}
if (require.main === module)
  run().catch(() => {
    console.error('R0_RETENTION=HOLD');
    process.exitCode = 1;
  });
