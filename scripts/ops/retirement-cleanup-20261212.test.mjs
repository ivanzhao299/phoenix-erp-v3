import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { validateControl, validateScope, validateTags } from './retirement-cleanup-20261212.mjs';

const json = (name) => JSON.parse(fs.readFileSync(new URL('../../docs/ops/' + name, import.meta.url), 'utf8'));
const scope = json('retirement-cleanup-20261212.json');
const record = json('phoenix-historical-image-retirement-20261212.json');

function currentControl() {
  return {
    mutationLock: 'HELD', inFlightMarkers: [], unreadableRecords: 0, activeImages: scope.activeImages,
    activeRecordSha256: scope.activeRecordSha256,
    protectedImages: scope.protected.map(pin => pin.imageId),
    startedAt: '2026-12-12T04:00:00Z',
    candidates: record.images.map(pin => ({
      id: pin.imageId, currentProtected: false,
      references: structuredClone(scope.candidateReferences[pin.imageId]),
      referenceCount: scope.candidateReferences[pin.imageId].length,
    })),
  };
}

test('the reviewed case binds eight retired IDs and ten preserved IDs', () => {
  const { candidates, kept } = validateScope(record, scope);
  assert.equal(candidates.length, 8);
  assert.equal(kept.length, 10);
  const modified = structuredClone(record);
  modified.images[0] = {...scope.protected[0]};
  assert.throws(() => validateScope(modified, scope), /CASE_SCOPE_INVALID/);
});

test('rejects busy transition markers, changed protection, and altered historical receipts', () => {
  validateControl(currentControl(), scope, record.images);
  validateControl({...currentControl(), mutationLock: 'FREE_AT_SAMPLE'}, scope, record.images);
  for (const alter of [
    state => { state.mutationLock = 'CHANGED_DURING_PROBE'; },
    state => { state.inFlightMarkers.push('transaction.json'); },
    state => { state.protectedImages.pop(); },
    state => { state.candidates[0].references[0].record = 'recovery-today.json'; },
  ]) {
    const state = currentControl();
    alter(state);
    assert.throws(() => validateControl(state, scope, record.images));
  }
});

test('allows only the original release revision tag and rejects mutable aliases', () => {
  const pin = record.images[0];
  const repo = pin.repoDigest.split('@')[0];
  validateTags(null, pin);
  validateTags([repo + ':sha-' + pin.revision], pin);
  assert.throws(() => validateTags([repo + ':latest'], pin), /UNEXPECTED_IMAGE_TAG/);
});
