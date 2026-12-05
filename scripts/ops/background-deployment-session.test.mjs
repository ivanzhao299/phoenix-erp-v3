import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { discoverParticipants, executeFencedDeployment, exactReanchorBinding, fullDeploymentBinding, spawnDeploymentBody, assertLatestMain, assertReanchorLineage, assertFullReleaseLineage } from './background-deployment-session.mjs';
import { validateBinding, assertSameBinding, bindingFromPrivateRecord, BackgroundManifestPublisher } from './background-control-manifest.mjs';
import { assertReanchorPromotion } from './background-control-coordinator.mjs';
import { assertReanchorAbortRuntime, assertReanchorStrandedRuntime } from './reconcile-background-control.mjs';
import { assessLegacyTransition } from './background-control-legacy-transition.mjs';
import { assertBackgroundMount, assertBackgroundFence, runCompose } from './phoenix-production-compose.mjs';
import { validateEffectiveConfig, CONTRACT } from './production-config-guard.mjs';
import { assertModernReleaseAdmission } from './production-maintenance-admission.mjs';
import { promoteFloor } from './promote-production-config-floor.mjs';
import { configTransaction } from './chanjet-readonly-config-transaction.mjs';
import { executeRecoveryStages } from './production-deployment-recovery.mjs';

const oldSha = 'a'.repeat(40); const targetSha = 'b'.repeat(40);
const binding = { owner: '1234-1', previousFloorSha: oldSha, targetSha };
const participant = { containerId: 'c'.repeat(64), revision: oldSha, bootId: '00000000-0000-4000-8000-000000000001', allowedKinds: ['LOCAL'] };
const next = { ...participant, containerId: 'd'.repeat(64), revision: targetSha, bootId: '00000000-0000-4000-8000-000000000002' };
const configFloorSha = 'e'.repeat(40);
const descendantBinding = { ...binding, deployMode: 'api', previousConfigFloorSha: configFloorSha };
const copy = value => JSON.parse(JSON.stringify(value));
function promotionFixture() {
  const images = { api: { revision: oldSha, imageId: 'sha256:' + '1'.repeat(64) }, web: { revision: oldSha, imageId: 'sha256:' + '2'.repeat(64) } };
  return { version: 3, approvedSha: targetSha, previousFloor: { floorSha: configFloorSha },
    previousActive: { floorSha: configFloorSha, active: images }, scope: { baseline: oldSha, target: targetSha, changed: [] },
    marker: { runId: binding.owner, target: targetSha, previousFloorSha: configFloorSha, previous: copy(images) } };
}
test('descendant API authorization keeps old config floor and old runtime independently bound', () => {
  const env = { DEPLOY_MODE: 'api', BUILD_API: 'true', BUILD_WEB: 'false', RUN_MIG: 'false', APPROVED_CONFIG_FLOOR_SHA: targetSha,
    APPROVED_PREVIOUS_FLOOR_SHA: configFloorSha, TARGET_SHA: targetSha, DEPLOY_RUN_ID: binding.owner };
  const floor = { version: 3, phase: 'READY', chanjetPolicy: 'HOLD', readonlyApproval: null, floorSha: configFloorSha };
  const active = { version: 3, outcome: 'SUCCESS', floorSha: configFloorSha, active: { api: { revision: oldSha }, web: { revision: oldSha } } };
  assert.deepEqual(exactReanchorBinding(env, floor, active), descendantBinding);
  assert.throws(() => exactReanchorBinding({ ...env, APPROVED_PREVIOUS_FLOOR_SHA: oldSha }, floor, active), /OLD_FLOOR_RUNTIME_BINDING/);
  assert.throws(() => exactReanchorBinding(env, floor, { ...active, active: { api: { revision: oldSha }, web: { revision: configFloorSha } } }), /REANCHOR_RUNTIME_PAIR_REQUIRED/);
  assert.throws(() => exactReanchorBinding(env, floor, { ...active, active: { api: { revision: targetSha }, web: { revision: targetSha } } }), /OLD_FLOOR_RUNTIME_BINDING/);
});
test('floor API re-anchor preserves an existing Web-only runtime revision', () => {
  const env = { DEPLOY_MODE: 'api', BUILD_API: 'true', BUILD_WEB: 'false', RUN_MIG: 'false',
    APPROVED_CONFIG_FLOOR_SHA: targetSha, APPROVED_PREVIOUS_FLOOR_SHA: oldSha, TARGET_SHA: targetSha, DEPLOY_RUN_ID: binding.owner };
  const floor = { version: 3, phase: 'READY', chanjetPolicy: 'HOLD', readonlyApproval: null, floorSha: oldSha };
  const active = { version: 3, outcome: 'SUCCESS', floorSha: oldSha,
    active: { api: { revision: oldSha }, web: { revision: configFloorSha } } };
  assert.deepEqual(exactReanchorBinding(env, floor, active), binding);
});
test('new private binding rejects malformed fields, missing transport fields and mode changes', () => {
  assert.deepEqual(bindingFromPrivateRecord(copy({ ...descendantBinding, phase: 'FENCED' })), descendantBinding);
  for (const update of [{ previousConfigFloorSha: undefined }, { previousConfigFloorSha: null }, { previousConfigFloorSha: '' },
    { previousConfigFloorSha: oldSha }, { deployMode: undefined }, { deployMode: 'full' }, { configFloorSha }]) {
    assert.throws(() => validateBinding({ ...descendantBinding, ...update }), /API_REANCHOR_CONFIG_FLOOR_BINDING/);
  }
  for (const key of ['previousConfigFloorSha', 'deployMode']) {
    const incomplete = copy(descendantBinding); delete incomplete[key];
    assert.throws(() => assertSameBinding(incomplete, descendantBinding), /OWNER_OR_TRANSACTION/);
    assert.throws(() => assertSameBinding(descendantBinding, incomplete), /OWNER_OR_TRANSACTION|API_REANCHOR/);
  }
  assert.throws(() => assertSameBinding({ ...descendantBinding, previousConfigFloorSha: 'f'.repeat(40) }, descendantBinding), /OWNER_OR_TRANSACTION/);
});
test('F to R to T ancestry and migration receipts are checked before descendant fencing', () => {
  const calls = [], scope = { baseline: oldSha, target: targetSha, changed: ['reviewed.ts'] };
  const dependencies = { root: '/isolated', probe: (_root, args) => calls.push(args), readScope: (_root, baseline, target) => {
    assert.equal(baseline, oldSha); assert.equal(target, targetSha); return scope;
  }, verifyReceipts: (_root, actual) => { assert.equal(actual, scope); calls.push('receipt'); return true; } };
  assertReanchorLineage(descendantBinding, dependencies);
  assert.deepEqual(calls, [['merge-base', '--is-ancestor', configFloorSha, oldSha], ['merge-base', '--is-ancestor', oldSha, targetSha], 'receipt']);
  for (const rejectedEdge of [0, 1]) {
    let edge = 0, read = false;
    assert.throws(() => assertReanchorLineage(descendantBinding, { ...dependencies, probe: () => { if (edge++ === rejectedEdge) throw Error('private git details'); }, readScope: () => { read = true; } }), /REANCHOR_LINEAGE_UNVERIFIED/);
    assert.equal(read, false);
  }
  assert.throws(() => assertReanchorLineage(descendantBinding, { ...dependencies, verifyReceipts: () => { throw Error('absent'); } }), /REANCHOR_MIGRATION_RECEIPT_REQUIRED/);
  assert.throws(() => assertReanchorLineage(descendantBinding, { ...dependencies, verifyReceipts: () => false }), /REANCHOR_MIGRATION_RECEIPT_REQUIRED/);
  const source = fs.readFileSync(new URL('./background-deployment-session.mjs', import.meta.url), 'utf8');
  assert.ok(source.indexOf('    assertReanchorLineage(binding);') < source.indexOf('    const participants = discoverParticipants'));
});
test('real isolated git history proves both lineage edges and refuses a foreign target', t => {
  const directory = fs.mkdtempSync(path.resolve('artifacts/reanchor-lineage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const run = args => { const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' }); if (result.status !== 0) throw Error('isolated git command failed'); return result.stdout.trim(); };
  run(['init', '--quiet']);
  const commit = label => { run(['-c', 'user.name=Isolated Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', label]); return run(['rev-parse', 'HEAD']); };
  const F = commit('floor'), R = commit('runtime'), T = commit('target');
  const actual = { ...descendantBinding, previousConfigFloorSha: F, previousFloorSha: R, targetSha: T };
  assertReanchorLineage(actual, { root: directory, probe: (_root, args) => run(args), readScope: () => ({ changed: [] }) });
  run(['checkout', '--orphan', 'foreign']); const foreign = commit('unrelated');
  assert.throws(() => assertReanchorLineage({ ...actual, targetSha: foreign }, { root: directory, probe: (_root, args) => run(args), readScope: () => ({ changed: [] }) }), /REANCHOR_LINEAGE_UNVERIFIED/);
});
test('promotion archive ties F, R, T and owner together before final success or abort', () => {
  const promotion = promotionFixture(); assertReanchorPromotion(descendantBinding, promotion);
  assertReanchorAbortRuntime(descendantBinding, promotion, copy(promotion.previousActive.active));
  for (const change of [p => { p.previousFloor.floorSha = oldSha; }, p => { p.previousActive.floorSha = oldSha; },
    p => { p.previousActive.active.api.revision = configFloorSha; }, p => { p.previousActive.active.web.revision = targetSha; },
    p => { p.approvedSha = oldSha; }, p => { p.marker.runId = '999-1'; }, p => { p.marker.previousFloorSha = oldSha; },
    p => { p.marker.previous.api.revision = configFloorSha; }, p => { p.scope.baseline = configFloorSha; }]) {
    const wrong = copy(promotion); change(wrong); assert.throws(() => assertReanchorPromotion(descendantBinding, wrong), /REANCHOR_PROMOTION_AUTHORITY/);
  }
  const moved = copy(promotion.previousActive.active); moved.api.imageId = 'sha256:' + '9'.repeat(64);
  assert.throws(() => assertReanchorAbortRuntime(descendantBinding, promotion, moved), /RUNTIME_DRIFT/);
});
test('serialized private authority retains F while public projection only exposes R participant and T', async () => {
  let record = null, manifest = null;
  const publisher = new BackgroundManifestPublisher({}, { guard: () => {}, inspect: () => ({}), readPrivate: () => copy(record),
    readPublic: () => copy(manifest), writePrivate: value => { record = copy(value); }, writePublic: value => { manifest = copy(value); }, readHighWater: () => 0, writeHighWater: () => {} });
  publisher.fence(descendantBinding, [participant]); assert.equal(record.previousConfigFloorSha, configFloorSha);
  assert.equal(manifest.participants[0].revision, oldSha); assert.equal(manifest.targetSha, targetSha);
  assert.equal(Object.hasOwn(manifest, 'previousConfigFloorSha'), false); assert.equal(JSON.stringify(manifest).includes(configFloorSha), false);
  publisher.assertOwned(copy(descendantBinding));
  const intact = copy(record); delete record.previousConfigFloorSha;
  let verified = false;
  await assert.rejects(publisher.open(descendantBinding, [next], async () => { verified = true; return true; }), /OWNER_OR_TRANSACTION/);
  assert.equal(verified, false); assert.equal(manifest.phase, 'FENCED'); record = intact;
  await publisher.open(descendantBinding, [next], async () => true); assert.equal(manifest.phase, 'OPEN');
});
test('stranded descendant cleanup requires original F and unchanged full runtime pins', () => {
  const promotion = promotionFixture(), floor = { floorSha: configFloorSha }, active = promotion.previousActive, actual = copy(active.active);
  assert.equal(assertReanchorStrandedRuntime(descendantBinding, floor, active, actual), true);
  assert.throws(() => assertReanchorStrandedRuntime(descendantBinding, { floorSha: oldSha }, active, actual), /DESCENDANT_REANCHOR_RUNTIME_BINDING/);
  const moved = copy(actual); moved.web.imageId = 'sha256:' + '3'.repeat(64);
  assert.throws(() => assertReanchorStrandedRuntime(descendantBinding, floor, active, moved), /DESCENDANT_REANCHOR_RUNTIME_BINDING/);
});
test('modern descendant binding cannot authorize a legacy stop-and-reconcile operation', async () => {
  const result = await assessLegacyTransition({ binding: descendantBinding });
  assert.equal(result.eligible, false); assert.ok(result.reasons.includes('MODERN_REANCHOR_BINDING_NOT_LEGACY'));
});
function fixture(overrides = {}) {
  const events = []; let connected = true;
  const coordinator = {
    publisher: { assertOwned: () => events.push('owner'), hold: () => events.push('hold') },
    session: { connected: () => connected, ping: async () => connected },
    fenceAndDrain: async () => { events.push('drain'); return { outcome: 'DRAINED', ...binding }; },
    verifyQuiescent: async () => events.push('quiescent'),
    verifyLease: async () => { if (!connected) throw new Error('lost'); },
    openAfterSuccess: async participants => { assert.deepEqual(participants, [next]); events.push('verified-open'); },
    close: async () => events.push('close'), ...overrides,
  };
  const child = new EventEmitter(); child.exitCode = null; child.pid = 123;
  const exit = (code, signal = null) => { child.exitCode = code; child.emit('exit', code, signal); };
  return { events, coordinator, child, exit, disconnect: () => { connected = false; } };
}
const options = { binding, project: 'phoenix-fixture', participants: [participant], script: 'formal deployment body' };
function activeMaintenance(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-maintenance-entry-'));
  fs.chmodSync(directory, 0o700); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'maintenance-current.json'), JSON.stringify({ owner: '1234-1' }), { mode: 0o600 });
  const inspectDirectory = () => { const s = fs.lstatSync(directory); return [s.dev, s.ino, s.uid, s.mode]; };
  return () => assertModernReleaseAdmission({ directory }, { guard: () => {}, inspectDirectory, expectedUid: process.getuid() });
}
test('active maintenance prevents background fence publication and shell spawn', async t => {
  const gate = activeMaintenance(t), f = fixture(); let spawned = 0;
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: gate, coordinator: f.coordinator, spawnBody: () => { spawned++; } }), /MAINTENANCE_LIFECYCLE_ACTIVE/);
  assert.deepEqual(f.events, []); assert.equal(spawned, 0);
  assert.throws(() => spawnDeploymentBody('must not execute', { maintenanceAdmission: gate, spawn: () => { spawned++; } }), /MAINTENANCE_LIFECYCLE_ACTIVE/);
  assert.equal(spawned, 0);
});
test('active maintenance blocks Compose mutations while ps remains read only', t => {
  const gate = activeMaintenance(t), imageId = 'sha256:' + 'a'.repeat(64);
  const images = { api: { imageId, revision: oldSha }, web: { imageId, revision: oldSha } };
  const deps = { root: '/fixture', directory: '/fixture', readState: () => ({ version: CONTRACT.version, active: images }),
    guard: () => ({ project: 'phoenix-fixture', operationalTuple: { CHANJET_READONLY_SYNC_ENABLED: 'false', CHANJET_ERP_INBOUND_SYNC_ENABLED: 'false' } }), inspect: (id, revision) => ({ imageId: id, revision }), maintenanceAdmission: gate };
  for (const args of [['pull', 'api'], ['up', '-d', '--no-deps', '--wait', 'api'], ['restart', 'web'], ['restart', 'db']]) {
    let writes = 0; assert.throws(() => runCompose(args, { ...deps, execute: () => { writes++; } }), /MAINTENANCE_LIFECYCLE_ACTIVE/); assert.equal(writes, 0);
  }
  let queries = 0;
  runCompose(['ps'], { ...deps, maintenanceAdmission: () => assert.fail('ps cannot invoke mutation admission'), execute: (_binary, args) => { assert.ok(args.includes('ps')); queries++; } });
  assert.equal(queries, 1);
});
test('active maintenance blocks floor, policy configuration and recovery before their first mutation', async t => {
  const gate = activeMaintenance(t);
  await assert.rejects(promoteFloor('/fixture', { maintenanceAdmission: gate }), /MAINTENANCE_LIFECYCLE_ACTIVE/);
  await assert.rejects(configTransaction('/fixture', 'HOLD', null, { maintenanceAdmission: gate }), /MAINTENANCE_LIFECYCLE_ACTIVE/);
  let writes = 0;
  assert.throws(() => executeRecoveryStages({ phase: 'ARCHIVED', plan: {} }, { maintenanceAdmission: gate, writeActive: () => { writes++; }, writeArchive: () => { writes++; } }), /MAINTENANCE_LIFECYCLE_ACTIVE/);
  assert.equal(writes, 0);
});
test('remote main check is exact and bounded, with network failure treated as HOLD', () => {
  let args;
  assertLatestMain(targetSha, { probe: (...call) => { args = call; return `${targetSha}\trefs/heads/main`; } });
  assert.deepEqual(args[1], ['ls-remote', '--exit-code', 'origin', 'refs/heads/main']); assert.equal(args[2].timeoutMs, 10000);
  for (const output of ['', `${oldSha}\trefs/heads/main`, `${targetSha}\trefs/heads/other`, `${targetSha}\trefs/heads/main\n${targetSha}\trefs/heads/main`]) assert.throws(() => assertLatestMain(targetSha, { probe: () => output }), /LATEST_MAIN_CHANGED/);
  assert.throws(() => assertLatestMain(targetSha, { probe: () => { throw new Error('network details must not escape'); } }), /LATEST_MAIN_UNVERIFIED/);
});
test('main changes before fencing produce zero deploy body and zero OPEN', async () => {
  const f = fixture();
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator,
    verifyMain: async () => { throw new Error('BACKGROUND_HOLD=LATEST_MAIN_CHANGED'); },
    spawnBody: () => assert.fail('body cannot run'), persistProof: async () => assert.fail('no drain proof'),
  }), /LATEST_MAIN_CHANGED/);
  assert.ok(!f.events.includes('drain')); assert.ok(!f.events.includes('verified-open'));
});
test('main changes after body success still prevent OPEN', async () => {
  const f = fixture(); let probes = 0;
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator,
    verifyMain: async () => { if (++probes === 3) throw new Error('BACKGROUND_HOLD=LATEST_MAIN_CHANGED'); },
    persistProof: async () => {}, spawnBody: () => { setImmediate(() => f.exit(0)); return f.child; }, discoverNew: async () => [next],
  }), /LATEST_MAIN_CHANGED/);
  assert.equal(probes, 3); assert.ok(!f.events.includes('verified-open')); assert.ok(f.events.includes('hold'));
});
test('remote main loss during the body terminates it and never opens', async () => {
  const f = fixture(); let probes = 0;
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator,
    verifyMain: async () => { if (++probes > 2) throw new Error('BACKGROUND_HOLD=LATEST_MAIN_UNVERIFIED'); },
    persistProof: async () => {}, pollMs: 1, mainPollMs: 0, spawnBody: () => f.child,
    killBody: sig => setImmediate(() => f.exit(null, sig)),
  }), /LATEST_MAIN_UNVERIFIED_OR_CHANGED/);
  assert.ok(!f.events.includes('verified-open')); assert.ok(f.events.includes('hold'));
});
test('normal, full, migration and unbound floor releases are rejected before publication or body', () => {
  const env = { DEPLOY_MODE: 'api', BUILD_API: 'true', BUILD_WEB: 'false', RUN_MIG: 'false', APPROVED_CONFIG_FLOOR_SHA: targetSha, APPROVED_PREVIOUS_FLOOR_SHA: oldSha, TARGET_SHA: targetSha, DEPLOY_RUN_ID: binding.owner };
  const floor = { version: 3, phase: 'READY', chanjetPolicy: 'HOLD', readonlyApproval: null, floorSha: oldSha };
  const active = { version: 3, outcome: 'SUCCESS', floorSha: oldSha, active: { api: { revision: oldSha } } };
  assert.deepEqual(exactReanchorBinding(env, floor, active), binding);
  for (const change of [{ APPROVED_CONFIG_FLOOR_SHA: '' }, { APPROVED_PREVIOUS_FLOOR_SHA: '' }, { TARGET_SHA: oldSha }, { APPROVED_PREVIOUS_FLOOR_SHA: targetSha }]) {
    assert.throws(() => exactReanchorBinding({ ...env, ...change }, floor, active), /UNSUPPORTED_NORMAL_DEPLOY/);
  }
  for (const change of [{ DEPLOY_MODE: 'full' }, { RUN_MIG: 'true' }, { BUILD_WEB: 'true' }]) assert.throws(() => exactReanchorBinding({ ...env, ...change }, floor, active), /API_ONLY_NO_MIGRATION_REQUIRED/);
  assert.throws(() => exactReanchorBinding(env, floor, { ...active, active: { api: { revision: targetSha } } }), /OLD_FLOOR_RUNTIME_BINDING/);
});
test('full release binds the existing floor and rejects promotion or same-floor reuse', () => {
  const floor = { version: 3, phase: 'READY', chanjetPolicy: 'HOLD', readonlyApproval: null, floorSha: oldSha };
  const active = { version: 3, outcome: 'SUCCESS', floorSha: oldSha, active: { api: { revision: oldSha }, web: { revision: oldSha } } };
  const env = { DEPLOY_MODE: 'full', BUILD_API: 'true', BUILD_WEB: 'true', RUN_MIG: 'false', TARGET_SHA: targetSha, DEPLOY_RUN_ID: binding.owner };
  assert.deepEqual(fullDeploymentBinding(env, floor, active), { ...binding, deployMode: 'full', configFloorSha: oldSha });
  assert.throws(() => fullDeploymentBinding({ ...env, TARGET_SHA: oldSha }, floor, active), /FULL_RELEASE_SAME_FLOOR/);
  assert.throws(() => fullDeploymentBinding({ ...env, APPROVED_CONFIG_FLOOR_SHA: targetSha }, floor, active), /FULL_RELEASE_FLOOR_PROMOTION_CONFLICT/);
  assert.throws(() => fullDeploymentBinding({ ...env, BUILD_WEB: 'false' }, floor, active), /FULL_RELEASE_SCOPE/);
});
test('split full release binds both live revisions and checks every ancestor edge before fencing', () => {
  const runtimeWebSha = 'f'.repeat(40);
  const floor = { version: 3, phase: 'READY', chanjetPolicy: 'HOLD', readonlyApproval: null, floorSha: oldSha };
  const active = { version: 3, outcome: 'SUCCESS', floorSha: oldSha,
    active: { api: { revision: oldSha }, web: { revision: runtimeWebSha } } };
  const env = { DEPLOY_MODE: 'full', BUILD_API: 'true', BUILD_WEB: 'true', RUN_MIG: 'false',
    TARGET_SHA: targetSha, DEPLOY_RUN_ID: binding.owner };
  const calls = [];
  const dependencies = {
    probe: (_root, args) => calls.push(args),
    readScope: (_root, baseline, target) => {
      assert.equal(baseline, oldSha);
      assert.equal(target, targetSha);
      return { changed: [] };
    },
  };
  const split = { ...binding, previousWebRevision: runtimeWebSha, deployMode: 'full', configFloorSha: oldSha };
  assert.deepEqual(fullDeploymentBinding(env, floor, active, dependencies), split);
  assert.deepEqual(calls, [
    ['merge-base', '--is-ancestor', oldSha, oldSha],
    ['merge-base', '--is-ancestor', oldSha, runtimeWebSha],
    ['merge-base', '--is-ancestor', runtimeWebSha, targetSha],
  ]);
  assertFullReleaseLineage(split, dependencies);
  for (const rejectedEdge of [0, 1, 2]) {
    let edge = 0;
    assert.throws(() => assertFullReleaseLineage(split, {
      ...dependencies, probe: () => { if (edge++ === rejectedEdge) throw Error('private git output'); },
    }), /FULL_SPLIT_LINEAGE_UNVERIFIED/);
  }
  assert.throws(() => fullDeploymentBinding({ ...env, RUN_MIG: 'true' }, floor, active, dependencies), /FULL_SPLIT_MIGRATION_REQUIRED/);
  assert.throws(() => assertFullReleaseLineage(split, { ...dependencies, readScope: () => ({ changed: ['apps/api/migrations/new.sql'] }) }),
    /FULL_SPLIT_MIGRATION_SCOPE/);
  assert.throws(() => assertFullReleaseLineage(split, { ...dependencies, readScope: () => { throw Error('private scope error'); } }),
    /FULL_SPLIT_MIGRATION_SCOPE_UNREADABLE/);
  const source = fs.readFileSync(new URL('./background-deployment-session.mjs', import.meta.url), 'utf8');
  assert.ok(source.indexOf('  assertFullReleaseLineage(binding, dependencies);') < source.indexOf('export function spawnDeploymentBody'));
  assert.ok(source.indexOf("const binding = process.env.DEPLOY_MODE === 'full'") < source.indexOf('    const participants = discoverParticipants'));
});
test('split full binding is private, round-trips exactly, and rejects loss or substitution', () => {
  const runtimeWebSha = 'f'.repeat(40);
  const split = { ...binding, previousWebRevision: runtimeWebSha, deployMode: 'full', configFloorSha };
  validateBinding(split);
  assert.deepEqual(bindingFromPrivateRecord(copy({ ...split, phase: 'FENCED' })), split);
  assert.throws(() => validateBinding({ ...split, previousWebRevision: 'invalid' }), /FULL_SPLIT_WEB_BINDING/);
  assert.throws(() => validateBinding({ ...split, previousWebRevision: oldSha }), /FULL_SPLIT_WEB_BINDING/);
  assert.throws(() => validateBinding({ ...split, previousWebRevision: targetSha }), /FULL_SPLIT_WEB_BINDING/);
  assert.throws(() => validateBinding({ ...split, previousWebRevision: undefined }), /FULL_SPLIT_WEB_BINDING/);
  assert.throws(() => validateBinding({ ...split, deployMode: 'api' }), /FULL_SPLIT_WEB_BINDING/);
  assert.throws(() => validateBinding({ ...split, configFloorSha: undefined }), /FULL_SPLIT_WEB_BINDING/);
  const missing = copy(split);
  delete missing.previousWebRevision;
  assert.throws(() => assertSameBinding(missing, split), /OWNER_OR_TRANSACTION/);
  assert.throws(() => assertSameBinding({ ...split, previousWebRevision: 'd'.repeat(40) }, split), /OWNER_OR_TRANSACTION/);

  let record = null, manifest = null;
  const publisher = new BackgroundManifestPublisher({}, {
    guard: () => {}, inspect: () => ({}), readPrivate: () => copy(record), readPublic: () => copy(manifest),
    writePrivate: value => { record = copy(value); }, writePublic: value => { manifest = copy(value); },
    readHighWater: () => 0, writeHighWater: () => {},
  });
  publisher.fence(split, [participant]);
  assert.equal(record.previousWebRevision, runtimeWebSha);
  assert.equal(manifest.targetSha, targetSha);
  assert.equal(manifest.participants[0].revision, oldSha);
  assert.equal(Object.hasOwn(manifest, 'previousWebRevision'), false);
  assert.equal(JSON.stringify(manifest).includes(runtimeWebSha), false);
  assertSameBinding(record, split);
});
test('consecutive full releases bind the previous runtime above an unchanged floor', () => {
  const runtimeOne = 'c'.repeat(40); const runtimeTwo = 'd'.repeat(40);
  const floor = { version: 3, phase: 'READY', chanjetPolicy: 'HOLD', readonlyApproval: null, floorSha: oldSha };
  const active = { version: 3, outcome: 'SUCCESS', floorSha: oldSha, active: { api: { revision: runtimeOne }, web: { revision: runtimeOne } } };
  const env = { DEPLOY_MODE: 'full', BUILD_API: 'true', BUILD_WEB: 'true', RUN_MIG: 'false', TARGET_SHA: runtimeTwo, DEPLOY_RUN_ID: binding.owner };
  assert.deepEqual(fullDeploymentBinding(env, floor, active), { owner: binding.owner, previousFloorSha: runtimeOne, targetSha: runtimeTwo, deployMode: 'full', configFloorSha: oldSha });
});
test('deploy child retains FD9, uses a process group and keeps the conservative recovery marker', () => {
  let command; let body;
  spawnDeploymentBody('approved body', { maintenanceAdmission: () => {}, root: '/fixture', env: { SAFE_TEST: 'true' }, spawn: (binary, args, config) => {
    command = { binary, args, config }; return { stdin: { end: value => { body = value; } } };
  } });
  assert.equal(command.binary, '/bin/bash'); assert.deepEqual(command.args, ['-Eeuo', 'pipefail']);
  assert.equal(command.config.stdio[9], 9); assert.equal(command.config.detached, true); assert.equal(command.config.cwd, '/fixture');
  assert.equal(command.config.env.BACKGROUND_DEPLOYMENT_SUPERVISED, 'true'); assert.equal(body, 'approved body');
});
test('real shell -> supervisor -> deployment shell -> helper retains the same held FD9', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-fd9-'));
  try {
    const lock = path.join(dir, 'mutation.lock'); fs.writeFileSync(lock, 'fixture lock');
    const moduleUrl = pathToFileURL(path.resolve('scripts/ops/background-deployment-session.mjs')).href;
    const check = path.join(dir, 'check.mjs'); const runner = path.join(dir, 'runner.mjs');
    fs.writeFileSync(check, `import fs from 'node:fs';import {spawnSync} from 'node:child_process';
const a=fs.fstatSync(9),b=fs.statSync('/proc/'+process.ppid+'/fd/9'),c=fs.statSync(process.env.LOCK_FIXTURE);
if(a.dev!==b.dev||a.ino!==b.ino||a.ino!==c.ino)process.exit(7);
if(spawnSync('flock',['-n',process.env.LOCK_FIXTURE,'true']).status!==1)process.exit(8);
console.log('FD9_CHAIN_PASS');`);
    fs.writeFileSync(runner, `import fs from 'node:fs';import {spawnDeploymentBody} from ${JSON.stringify(moduleUrl)};
const a=fs.fstatSync(9),b=fs.statSync('/proc/'+process.ppid+'/fd/9');if(a.ino!==b.ino||a.dev!==b.dev)process.exit(9);
const child=spawnDeploymentBody('"$NODE_EXEC" "$CHECK_SCRIPT"',{root:process.env.FIXTURE_ROOT,maintenanceAdmission:()=>{}});
child.on('exit',(code,signal)=>{process.exitCode=signal?10:code;});`);
    const result = spawnSync('/bin/bash', ['-Eeuo', 'pipefail', '-c', 'exec 9<>"$LOCK_FIXTURE"; flock -n 9; "$NODE_EXEC" "$RUNNER_SCRIPT"; status=$?; exit "$status"'], {
      env: { PATH: process.env.PATH, LOCK_FIXTURE: lock, NODE_EXEC: process.execPath, CHECK_SCRIPT: check, RUNNER_SCRIPT: runner, FIXTURE_ROOT: dir }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /FD9_CHAIN_PASS/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('workflow staged helper closure imports without access to checkout neighbours', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-stage-'));
  try {
    const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
    assert.match(workflow, /git show "\$TARGET_SHA:scripts\/ops\/background-stage-helpers\.txt" \| while IFS= read -r helper/);
    const closure = fs.readFileSync(new URL('./background-stage-helpers.txt', import.meta.url), 'utf8').split(/\r?\n/).filter(Boolean);
    assert.ok(closure.includes('background-deployment-session.mjs'), 'reviewed explicit staging closure required');
    for (const file of closure) fs.copyFileSync(new URL(file, import.meta.url), path.join(dir, file));
    const staged = await import(pathToFileURL(path.join(dir, 'background-deployment-session.mjs')).href);
    assert.equal(typeof staged.executeFencedDeployment, 'function');
    assert.equal(typeof staged.exactReanchorBinding, 'function');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('API-only body checks main before each mutation boundary and does not initialize shared Web content', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  for (const operation of ['production_promote_floor "$FLOOR_STAGE"', 'git merge --ff-only origin/main', 'production_state switch api', 'production_state complete']) {
    const index = workflow.indexOf(operation); assert.ok(index > 0);
    assert.match(workflow.slice(index - 80, index), /assert_target_main\s*$/);
  }
  const staticStart = workflow.indexOf('mkdir -p /opt/phoenix/static-overrides', workflow.indexOf('perform_deployment()'));
  assert.match(workflow.slice(staticStart - 150, staticStart), /if \[ "\$BUILD_WEB" = true \]; then\s*$/);
});
test('drain and proof precede body; only independently verified success can open', async () => {
  const f = fixture();
  const result = await executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator, verifyMain: async () => true,
    persistProof: async proof => { assert.equal(proof.outcome, 'DRAINED'); f.events.push('proof'); },
    spawnBody: () => { f.events.push('body'); setImmediate(() => f.exit(0)); return f.child; },
    discoverNew: async () => [next],
  });
  assert.equal(result.outcome, 'SUCCESS');
  assert.deepEqual(f.events.slice(0, 4), ['drain', 'proof', 'quiescent', 'body']);
  assert.ok(f.events.indexOf('verified-open') > f.events.indexOf('body')); assert.equal(f.events.at(-1), 'close');
});
test('full mode uses the same fenced session ordering and preserves HOLD on body failure', async () => {
  const full = fixture();
  const fullOptions = { ...options, binding: { ...binding, deployMode: 'full', configFloorSha: oldSha } };
  await executeFencedDeployment(fullOptions, { maintenanceAdmission: () => {}, coordinator: full.coordinator, verifyMain: async () => true,
    persistProof: async proof => { assert.equal(proof.outcome, 'DRAINED'); full.events.push('proof'); },
    spawnBody: () => { full.events.push('body'); setImmediate(() => full.exit(0)); return full.child; }, discoverNew: async () => [next],
  });
  assert.deepEqual(full.events.slice(0, 4), ['drain', 'proof', 'quiescent', 'body']);
  const failed = fixture();
  await assert.rejects(executeFencedDeployment({ ...fullOptions }, { maintenanceAdmission: () => {}, coordinator: failed.coordinator, verifyMain: async () => true,
    persistProof: async () => {}, spawnBody: () => { setImmediate(() => failed.exit(23)); return failed.child; },
  }), /DEPLOY_BODY_FAILED/);
  assert.ok(failed.events.includes('hold')); assert.ok(!failed.events.includes('verified-open'));
});
test('legacy runtime or failed drain never starts the deploy body', async () => {
  const f = fixture({ fenceAndDrain: async () => { throw new Error('BACKGROUND_HOLD=HOLD_NO_FENCE_OR_DRAIN_PROOF'); } });
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator, verifyMain: async () => true,
    spawnBody: () => { assert.fail('unsafe legacy deployment'); }, persistProof: async () => assert.fail('no proof'),
  }), /HOLD_NO_FENCE_OR_DRAIN_PROOF/);
  assert.deepEqual(f.events, ['hold', 'close']);
  assert.throws(() => discoverParticipants('phoenix-fixture', {
    inventory: () => [participant.containerId], metadata: () => ({ id: participant.containerId, ociRevision: oldSha }),
    inspect: () => { throw new Error('old runtime has no endpoint'); },
  }), /HOLD_NO_FENCE_OR_DRAIN_PROOF/);
});
test('body failure retains HOLD, never auto opens or retries', async () => {
  const f = fixture(); let attempts = 0;
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator, verifyMain: async () => true, persistProof: async () => {},
    spawnBody: () => { attempts++; setImmediate(() => f.exit(42)); return f.child; },
    discoverNew: async () => assert.fail('must not authorize after failure'),
  }), /DEPLOY_BODY_FAILED/);
  assert.equal(attempts, 1); assert.ok(f.events.includes('hold')); assert.ok(!f.events.includes('verified-open'));
});
test('control session loss terminates the body and preserves durable denial', async () => {
  const f = fixture(); const signals = [];
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator, verifyMain: async () => true, persistProof: async () => {}, pollMs: 1,
    spawnBody: () => { setImmediate(f.disconnect); return f.child; },
    killBody: sig => { signals.push(sig); setImmediate(() => f.exit(null, sig)); },
  }), /CONTROL_SESSION_LOST/);
  assert.deepEqual(signals, ['SIGTERM']); assert.ok(!f.events.includes('verified-open')); assert.ok(f.events.includes('hold'));
});
test('deadline escalates a nonresponsive deploy body without auto recovery', async () => {
  const f = fixture(); const signals = [];
  await assert.rejects(executeFencedDeployment({ ...options, maximumMs: 5 }, { maintenanceAdmission: () => {}, coordinator: f.coordinator, verifyMain: async () => true, persistProof: async () => {}, killGraceMs: 2,
    spawnBody: () => f.child, killBody: sig => { signals.push(sig); if (sig === 'SIGKILL') setImmediate(() => f.exit(null, sig)); },
  }), /DEPLOY_SESSION_TIMEOUT/);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']); assert.ok(!f.events.includes('verified-open'));
});
test('missing formal SUCCESS receipt leaves deployment fenced despite body zero exit', async () => {
  const f = fixture({ openAfterSuccess: async () => { throw new Error('BACKGROUND_HOLD=DEPLOY_SUCCESS_BINDING'); } });
  await assert.rejects(executeFencedDeployment(options, { maintenanceAdmission: () => {}, coordinator: f.coordinator, verifyMain: async () => true, persistProof: async () => {},
    spawnBody: () => { setImmediate(() => f.exit(0)); return f.child; }, discoverNew: async () => [next],
  }), /DEPLOY_SUCCESS_BINDING/);
  assert.ok(f.events.includes('hold')); assert.ok(!f.events.includes('verified-open'));
});
test('API compose accepts only the reviewed read-only directory mount and a readable manifest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-compose-'));
  try {
    const compose = fs.readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
    fs.writeFileSync(path.join(root, 'docker-compose.yml'), compose);
    assertBackgroundMount(root, () => [], () => ({ phase: 'FENCED' }));
    assert.throws(() => assertBackgroundMount(root, () => [], () => null), /BACKGROUND_MANIFEST_REQUIRED/);
    fs.writeFileSync(path.join(root, 'docker-compose.yml'), compose.replace('read_only: true', 'read_only: false'));
    assert.throws(() => assertBackgroundMount(root, () => [], () => ({})), /READONLY_DIRECTORY_MOUNT/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
function configFixture() {
  const tuple = { PHOENIX_DATA_MOUNT_GUARD: 'true', PHOENIX_PG_DATA_DIR: '/data/pg', PHOENIX_UPLOADS_DIR: '/data/uploads', CHANJET_READONLY_SYNC_ENABLED: 'false', CHANJET_ERP_INBOUND_SYNC_ENABLED: 'false' };
  const control = { type: 'bind', source: '/var/lib/phoenix-background-control', target: '/run/phoenix-background-control', read_only: true, bind: { create_host_path: false } };
  const config = { services: { db: { volumes: [{ type: 'bind', source: '/data/pg', target: '/var/lib/postgresql/data' }] }, api: { environment: { CHANJET_READONLY_SYNC_ENABLED: 'false', CHANJET_ERP_INBOUND_SYNC_ENABLED: 'false' }, volumes: [{ type: 'bind', source: '/data/uploads', target: '/app/uploads' }, control] } } };
  return { tuple, config, control };
}
function drainFixture() {
  const participant = { containerId: 'c'.repeat(64), revision: oldSha, bootId: '00000000-0000-4000-8000-000000000001', startedAt: '2026-10-01T00:00:00.000Z', restartCount: 0 };
  const manifest = { protocolVersion: 1, phase: 'FENCED', owner: binding.owner, generation: 1, targetSha, participants: [participant] };
  const record = { protocolVersion: 1, phase: 'FENCED', owner: binding.owner, generation: 1, targetSha, previousFloorSha: oldSha, manifestDigest: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') };
  const proof = { ...binding, protocolVersion: 1, outcome: 'DRAINED', generation: 1, participants: [participant] };
  const actual = { id: participant.containerId, ociRevision: oldSha, startedAt: participant.startedAt, restartCount: 0, running: true, health: 'healthy' };
  const deps = { env: { DEPLOY_RUN_ID: binding.owner, TARGET_SHA: targetSha }, readState: file => file.endsWith('background-control.json') ? record : proof, readManifest: () => manifest, metadata: () => actual };
  return { record, manifest, proof, actual, deps };
}
test('Compose requires the new F authorization on both serialized DRAINED and private records', () => {
  const fixture = () => {
    const f = drainFixture();
    for (const row of [f.record, f.proof]) Object.assign(row, { deployMode: 'api', previousConfigFloorSha: configFloorSha });
    f.deps.readState = file => copy(file.endsWith('background-control.json') ? f.record : f.proof);
    return f;
  };
  assert.equal(assertBackgroundFence('/fixture', fixture().deps).previousConfigFloorSha, configFloorSha);
  for (const modify of [f => { delete f.proof.previousConfigFloorSha; }, f => { delete f.record.previousConfigFloorSha; },
    f => { f.proof.previousConfigFloorSha = 'f'.repeat(40); }, f => { delete f.proof.deployMode; }, f => { f.record.deployMode = 'full'; }]) {
    const f = fixture(); modify(f); assert.throws(() => assertBackgroundFence('/fixture', f.deps), /BACKGROUND_DRAIN_PROOF_REQUIRED/);
  }
});
test('protected API mutation requires a private exact-run modern DRAINED proof, not an OPEN manifest or legacy eligibility', () => {
  { const f = drainFixture(); assert.equal(assertBackgroundFence('/fixture', f.deps), f.proof); }
  for (const modify of [
    f => { f.record.phase = 'OPEN'; }, f => { f.record.owner = '999-1'; }, f => { f.record.targetSha = oldSha; },
    f => { f.record.holdReason = 'OPERATOR_REQUIRED'; }, f => { f.record.manifestDigest = '0'.repeat(64); },
    f => { f.proof.outcome = 'STOP_AND_RECONCILE_ELIGIBLE'; }, f => { f.proof.generation++; },
    f => { f.proof.previousFloorSha = targetSha; }, f => { f.deps.readState = () => { throw new Error('missing'); }; },
    f => { f.actual.id = 'd'.repeat(64); }, f => { f.actual.restartCount = 1; }, f => { f.actual.health = 'unhealthy'; },
  ]) {
    const f = drainFixture(); modify(f); assert.throws(() => assertBackgroundFence('/fixture', f.deps), /BACKGROUND_DRAIN_PROOF_REQUIRED/);
  }
});
test('compose fence failures identify the missing run-scoped proof and stage', () => {
  const f = drainFixture();
  f.deps.readState = file => { throw new Error(`CONFIG_HOLD=FILE_READ_FAILED:${path.basename(file)}`); };
  assert.throws(() => assertBackgroundFence('/fixture', f.deps), /BACKGROUND_DRAIN_PROOF_REQUIRED;stage=compose-up-api;missing=background-control\.json/);
});
test('API up/restart without drain proof performs zero Docker mutations; other API mutation commands remain outside allowlist', () => {
  const imageId = 'sha256:' + 'a'.repeat(64); const images = { api: { imageId, revision: oldSha }, web: { imageId, revision: oldSha } };
  for (const args of [['up', '-d', '--no-deps', '--wait', 'api'], ['restart', 'api'], ['stop', 'api'], ['kill', 'api'], ['rm', 'api'], ['down'], ['up', '--force-recreate', 'api']]) {
    let writes = 0; const f = drainFixture(); f.deps.readState = () => { throw new Error('missing proof'); };
    assert.throws(() => runCompose(args, { maintenanceAdmission: () => {}, root: '/fixture', directory: '/fixture',
      readState: () => ({ version: CONTRACT.version, active: images }), guard: () => ({ project: 'phoenix-fixture' }),
      inspect: (imageId, revision) => ({ imageId, revision }), capture: () => images, eligibility: () => ({ allowed: true }),
      backgroundMount: () => {}, backgroundFence: () => assertBackgroundFence('/fixture', f.deps), execute: () => { writes++; },
    }), /BACKGROUND_DRAIN_PROOF_REQUIRED|UNSUPPORTED_OPERATION/);
    assert.equal(writes, 0);
  }
});
test('effective compose rejects writable, missing, auto-created, aliased or private control mounts', () => {
  { const { tuple, config } = configFixture(); validateEffectiveConfig(config, tuple); }
  for (const modify of [f => { f.control.read_only = false; }, f => { f.control.bind.create_host_path = true; }, f => { f.control.source = '/tmp/unsafe'; }, f => { f.config.services.api.volumes.pop(); }]) {
    const f = configFixture(); modify(f); assert.throws(() => validateEffectiveConfig(f.config, f.tuple), /BACKGROUND_CONTROL_MOUNT/);
  }
  for (const source of ['/var/lib/phoenix-erp', '/var/lib/phoenix-erp/production-deployment-state', '/var/lib', '/', '/var/lib/phoenix-background-control', '/var/lib/phoenix-background-control/manifest.json']) {
    const f = configFixture(); f.config.services.api.volumes.push({ type: 'bind', source, target: '/extra', read_only: true });
    assert.throws(() => validateEffectiveConfig(f.config, f.tuple), /PRIVATE_CONTROL_EXPOSURE/);
  }
});
