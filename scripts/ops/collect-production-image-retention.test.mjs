import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectImageRetention, lockState } from './collect-production-image-retention.mjs';

const id = digit => `sha256:${digit.repeat(64)}`;

test('host mutation-lock signature matches both device and inode and ignores queue entries', () => {
  const table = [
    '12: FLOCK ADVISORY WRITE 4502 08:03:131032 0 EOF',
    '12: -> FLOCK ADVISORY WRITE 4503 08:03:131032 0 EOF',
    '13: POSIX ADVISORY READ 4504 08:04:10 0 0',
  ].join('\n');
  assert.equal(lockState(table, 0x803n, 131032n), 'HELD');
  assert.equal(lockState(table.slice(table.indexOf('\n')), 0x803n, 131032n), 'FREE_AT_SAMPLE');
  assert.equal(lockState(table, 0x804n, 131032n), 'FREE_AT_SAMPLE');
  assert.throws(() => lockState('truncated data', 0x803n, 131032n), /UNRECOGNIZED_KERNEL_LOCK_TABLE/);
});

test('projects actual active protection and predecessor pins without treating expiry as deletion authority', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phoenix-image-retention-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const write = (name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value));
  write('mutation.lock', '');
  write('active.json', {
    version: 3, active: { api: { imageId: id('1') }, web: { imageId: id('2') } },
    protectedImages: [id('1'), id('2'), id('3'), id('4')],
  });
  write('deploy-48300000000-1.json', {
    protectedImages: [id('5'), id('6')], previous: { api: { imageId: id('5') } }, outcome: 'SUCCESS',
    expiresAt: '2026-12-09T03:12:00.000Z', privateEvidence: 'should never be exported',
  });
  write('recovery-48300000000-1.json', { image: `ghcr.io/ivanzhao299/phoenix-erp-v3/api@${id('5')}` });
  write('transaction.json', { state: 'PREPARED' });
  const trusted = {
    assertRootIdentity: () => {},
    assertRegularFile: stat => assert.ok(stat.isFile()),
    inspectTrustedDirectory: () => directory,
    assertSameDirectory: assert.equal,
    readPinnedFile: file => fs.readFileSync(file),
  };
  const result = collectImageRetention([id('3'), id('5')], { version: 3, stateDirectory: directory }, trusted, { readLocks: () => '' });
  assert.equal(result.mutationLock, 'FREE_AT_SAMPLE');
  assert.equal(result.retentionDecision, 'REVIEW_REQUIRED');
  assert.deepEqual(result.inFlightMarkers, ['transaction.json']);
  assert.equal(result.candidates[0].currentProtected, true);
  assert.equal(result.candidates[1].referenceCount, 2);
  assert.deepEqual(result.candidates[1].references[0], {
    record: 'deploy-48300000000-1.json', roles: ['PROTECTED_IN_RECORD', 'ROLLBACK_PIN'],
    outcome: 'SUCCESS', transitionExpiresAt: '2026-12-09T03:12:00.000Z',
  });
  assert.equal(JSON.stringify(result).includes('should never be exported'), false);
});
