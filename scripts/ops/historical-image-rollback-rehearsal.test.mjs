import assert from 'node:assert/strict';
import test from 'node:test';
import { composeFixture, validateEvidence } from './historical-image-rollback-rehearsal.mjs';

const digest = i => 'sha256:' + i.toString(16).padStart(64, '0');
const revision = 'a'.repeat(40);
const ref = (service, i) => ({ reference: 'ghcr.io/ivanzhao299/phoenix-erp-v3/' + service + '@' + digest(i), revision });
const input = () => ({
  floorSha: 'c'.repeat(40),
  current: { api: ref('api', 1), web: ref('web', 2) },
  candidates: Array.from({ length: 14 }, (_, i) => ref(i < 7 ? 'api' : 'web', i + 3)),
});

test('binds an exact image digest and revision for every current and historical pin', () => {
  const result = validateEvidence(input());
  assert.equal(result.current.web.imageId, digest(2));
  assert.equal(result.candidates.length, 14);
  assert.equal(result.candidates[0].imageId, digest(3));
  assert.equal(result.candidates.at(-1).service, 'web');
});

test('rejects movable tags, foreign registries, conflicting digests and invalid role counts', () => {
  for (const corrupt of [
    value => { value.current.api.reference = value.current.api.reference.split('@')[0] + ':latest'; },
    value => { value.candidates[0].reference = 'localhost/' + value.candidates[0].reference; },
    value => { value.candidates[7] = ref('web', 3); },
    value => { value.candidates[7] = ref('api', 44); },
    value => { value.candidates[7].revision = 'HEAD'; },
  ]) {
    const value = input();
    corrupt(value);
    assert.throws(() => validateEvidence(value));
  }
});

test('fixture has only internal network routing, synthetic database credentials and no host exposure', () => {
  const config = composeFixture();
  assert.deepEqual(config.networks, { default: { internal: true } });
  assert.deepEqual(Object.keys(config.volumes), ['fixture-db']);
  for (const service of Object.values(config.services)) {
    for (const forbidden of ['ports', 'privileged', 'network_mode', 'pid', 'extra_hosts', 'secrets']) {
      assert.equal(Object.hasOwn(service, forbidden), false);
    }
  }
  assert.deepEqual(config.services.db.volumes, ['fixture-db:/var/lib/postgresql']);
  assert.equal(config.services.api.environment.DB_HOST, 'db');
  assert.equal(config.services.api.environment.CHANJET_READONLY_SYNC_ENABLED, 'false');
  assert.equal(config.services.api.environment.CHANJET_ERP_INBOUND_SYNC_ENABLED, 'false');
  assert.equal(config.services.web.environment.API_TARGET, 'http://api:3100');
});
