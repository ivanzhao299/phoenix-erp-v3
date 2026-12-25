import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { reviewDesk, history } from './review-desk.mjs';

export async function deskDrill({ config, control, maker, cashier, stale, call, primary, secondary }) {
  const e = process.env;
  assert.equal(e.R0_DATABASE, 'phoenix_r0_restore');
  const dir = join(e.R0_PROOF_DIR, 'desk');
  mkdirSync(dir, { mode: 0o700 });
  const reader = (await call(maker, 'view')).me.id;
  const engineering = e.R0_CASE_SOURCE === 'engineering';
  const image = engineering ? 'sha256:' + createHash('sha256').update('desk-engineering').digest('hex')
    : JSON.parse(readFileSync('docs/closure/t18-basis.json')).image;
  const cases = engineering ? new Set((await import('./engineering-fixture.mjs')).syntheticCases) : new Set(readFileSync('docs/closure/cases.csv', 'utf8').trim().split(/\r?\n/)
    .map(r => r.split(',')).filter(r => r[7] === 'T18').map(r => r[0]));
  assert.equal(cases.size, 50);
  // A different, synthetic revision exercises invalidation. Never treat the
  // artificial revision or its test data as a deployed image or a sign-off.
  const prior = 'sha256:' + createHash('sha256').update('desk-drill:' + image).digest('hex');
  const desk = (origin, candidate, dump = 'state.dump') => reviewDesk({
    dir, origin, reader, candidate, cases, media: { dump: join(e.R0_PROOF_DIR, dump),
      receipt: join(e.R0_PROOF_DIR, 'backup.receipt'), manifest: e.R0_ARCHIVE_HASH,
      cluster: e.R0_ARCHIVE_SYSTEM, maxAge: 3600000 },
  });
  const before = desk(primary, prior);
  const after = desk(secondary, image);
  const ticket = await before(config, 'open', { code: 'N13', issue: 'RECOVERY',
    candidate: prior, evidence: Buffer.from('fixture: missing recovery proof') });
  const old = { ticket: ticket.ticket, version: 1, candidate: prior, result: 'VERIFIED',
    evidence: Buffer.from('fixture: synthetic initial retest') };
  await assert.rejects(before(config, 'retest', old), { status: 403 });
  await before(control, 'retest', old);
  assert.equal((await before(maker, 'view', old)).state, 'VERIFIED');
  const pending = await after(maker, 'view', old);
  assert.equal(pending.state, 'RETEST_REQUIRED');
  const retest = { ...old, candidate: image, version: 2 };
  await assert.rejects(after({ ...maker, office: 'CONTROL' }, 'retest', retest), { status: 403 });
  await assert.rejects(after(cashier, 'view', retest), { status: 403 });
  await assert.rejects(after(stale, 'view', old), { status: 401 });
  await assert.rejects(after(control, 'retest', old), { status: 409 });
  await assert.rejects(after(control, 'retest', retest), { status: 409 });
  retest.evidence = readFileSync(join(e.R0_PROOF_DIR, 'original.json'));
  const actual = await after(control, 'retest', retest);
  assert.equal(actual.version, 3);
  await assert.rejects(after(control, 'retest', retest), { status: 409 });
  const fresh = await desk(primary, image)(maker, 'view', retest);
  assert.equal(fresh.state, 'VERIFIED');
  assert.equal(fresh.H2 || fresh.H3, false);
  const recorded = history(dir).rows.filter(r => r.evidence);
  assert.deepEqual(recorded.map(r => r.candidate), [prior, prior, image]);
  for (const r of recorded) {
    assert.equal(createHash('sha256').update(readFileSync(join(dir, r.evidence + '.proof'))).digest('hex'), r.evidence);
  }
  console.log('SITE_FEEDBACK=PASS roles=3 prior=kept simulated-revision=1 retest=required stale=409 reused=409 member=403 signoff=0');
  await assert.rejects(after(maker, 'diagnostics'), { status: 403 });
  await assert.rejects(after(stale, 'diagnostics'), { status: 401 });
  const good = await after(control, 'diagnostics');
  assert.ok(good.ready && good.backup === 'OK' && good.completed && !good.alarm);
  const bad = await desk(primary, image, 'truncated.copy')(config, 'diagnostics');
  assert.deepEqual(bad, { ready: true, backup: 'UNVERIFIED', alarm: true });
  const audit = history(dir).rows.filter(r => r.action === 'diagnostics');
  assert.deepEqual(audit.map(r => r.status), [403, 401, 200, 200]);
  assert.ok(audit[3].alarm && audit[2].actor !== audit[3].actor);
  for (const value of [dir, config.sid, control.sid, config.cookie, control.cookie]) {
    assert.ok(value && !JSON.stringify(history(dir)).includes(value));
  }
  console.log('SITE_DIAGNOSTICS=PASS ready=1 verified=1 corrupt=alert reader=403 stale=401 audit=4 secrets=0');
}
