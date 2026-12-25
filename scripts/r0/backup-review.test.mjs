import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seal, verify, review } from './backup-review.mjs';

test('creation receipt survives same-size changes, receipt replacement, wrong cluster and retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-check-'));
  const [dump, receipt, other] = ['image', 'receipt', 'other'].map((n) => join(dir, n));
  try {
    await writeFile(dump, 'abc');
    const digest = await seal(dump, receipt, '10', '0/CC');
    await verify(dump, receipt, digest, '10');
    await assert.rejects(seal(dump, receipt, '10', '0/CC'), { code: 'EEXIST' });
    await assert.rejects(verify(dump, receipt, digest, '11'));
    await writeFile(dump, 'abd');
    await assert.rejects(verify(dump, receipt, digest, '10'));
    await seal(dump, other, '10', '0/CD');
    await assert.rejects(verify(dump, other, digest, '10'));
  } finally {
    for (const file of [dump, receipt, other]) await unlink(file).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    await rmdir(dir);
  }
});

test('missing, failed, overdue, retry, expiry and hold are distinct; no deletion on stale or unknown state', () => {
  const run = (...records) => review(records, { now: 100, maxAge: 10, retain: 30 });
  const stale = { id: 'old', completed: 5, verified: true, held: false };
  const failed = { ...stale, id: 'failed', completed: 99, verified: false };
  const held = { ...stale, id: 'hold', held: true };
  const fresh = { ...stale, id: 'retry', completed: 90 };
  assert.equal(run(failed).status, 'MISSING');
  assert.deepEqual(run(stale, held, failed), { status: 'OVERDUE', eligible: [], failed: ['failed'] });
  assert.deepEqual(run(stale, held, failed, fresh), { status: 'OK', eligible: ['old'], failed: ['failed'] });
  assert.throws(() => run({ ...fresh, completed: 101 }));
  assert.throws(() => run(stale, stale));
  assert.throws(() => run({ ...stale, held: undefined }, fresh));
});
