/** Same-image recovery for a disconnected OPEN API executor. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual as same } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { CONTRACT, assertRuntimePins, requireCleanMain, secureJson, verifyContext } from './production-config-guard.mjs';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { atomicState } from './production-atomic-state.mjs';
import { assertContained } from './production-trusted-paths.mjs';
import { assertModernReleaseAdmission } from './production-maintenance-admission.mjs';
import {
  BackgroundManifestPublisher, assertNoCutoverControlFiles, bindingFromPrivateRecord, fail,
} from './background-control-manifest.mjs';
import {
  ADMISSION_KEY, EXECUTION_KEY, DockerPostgresControlSession, assertFullDeploymentPreviousEvidence,
  assertSplitFullMigrationScope, completedDeploymentEvidenceBinding, inspectApiParticipant,
  inventoryApiContainers, verifyParticipantStatus,
} from './background-control-coordinator.mjs';
import { metadataFor, verifyEvidenceFiles } from './production-deployment-evidence.mjs';
import { assertDisconnectedOpenParticipant } from './reconcile-background-control.mjs';

const RETRY_MS = 150_000;
const pin = item => ({ id: item.id, created: item.created, image: item.image, ociRevision: item.ociRevision, mounts: item.mounts });
const hold = (condition, reason) => { if (!condition) fail(reason); };
const names = ['db', 'api', 'web'];
const snapshot = () => Object.fromEntries(names.map(name => [name, metadataFor(name)]));
const healthy = runtime => names.every(name => runtime[name].running && runtime[name].health === 'healthy');
const root = CONTRACT.repository;
const state = CONTRACT.stateDirectory;
const secure = name => secureJson(path.join(state, name));

export function assertPinnedRecoveryRuntime(archived, before, current) {
  hold(healthy(before) && healthy(current), 'REBIND_RUNTIME_UNHEALTHY');
  for (const service of names) {
    hold(same(pin(archived[service]), pin(before[service])) && same(pin(before[service]), pin(current[service])),
      'REBIND_IMMUTABLE_RUNTIME_MISMATCH');
  }
  // A historical DB restart is the incident being recovered. Taking action on
  // its container, or on Web, during this recovery invalidates the operation.
  hold(same(archived.api, before.api) && same(archived.web, before.web) &&
    same(before.db, current.db) && same(before.web, current.web), 'REBIND_UNRELATED_RUNTIME_CHANGED');
}

function verifyArchivedSuccess(binding, floor, active, current) {
  const deployment = secure('deploy-' + binding.owner + '.json');
  hold(binding.deployMode === 'full' && deployment.deployMode === 'full' && deployment.outcome === 'SUCCESS' &&
    deployment.target === binding.targetSha && deployment.configSha === binding.targetSha &&
    deployment.floorSha === binding.configFloorSha && floor.floorSha === binding.configFloorSha &&
    active.configSha === binding.targetSha && active.floorSha === floor.floorSha && active.outcome === 'SUCCESS' &&
    floor.phase === 'READY' && floor.chanjetPolicy === 'HOLD' && floor.readonlyApproval === null &&
    deployment.switched?.api === true && deployment.switched?.web === true && deployment.migrationPaths?.length === 0 &&
    deployment.previous?.api?.revision === binding.previousFloorSha &&
    deployment.previous?.web?.revision === (binding.previousWebRevision || binding.previousFloorSha) &&
    same(deployment.active, active.active) &&
    same([...deployment.protectedImages].sort(), [...active.protectedImages].sort()), 'REBIND_NO_IMMUTABLE_SUCCESS');
  assertRuntimePins(captureRuntime(), active.active);
  const { pre, post, log } = deployment.evidence;
  for (const file of [pre, post, log]) {
    assertContained(file, state);
    secureJson(file);
  }
  assertFullDeploymentPreviousEvidence(deployment, binding, secureJson(pre));
  assertSplitFullMigrationScope(deployment, binding);
  verifyEvidenceFiles(pre, post, log, completedDeploymentEvidenceBinding(deployment, binding));
  const archived = secureJson(post).containers;
  assertPinnedRecoveryRuntime(archived, current, current);
  return { archived, deployment };
}

function protectedPins(active, deployment) {
  const available = active.protectedImages.map(imageId => {
    const refs = JSON.parse(docker('image', 'inspect', '--format', '{{json .RepoDigests}}', imageId));
    const ref = (refs ?? []).find(value => new RegExp('^ghcr\\.io/ivanzhao299/phoenix-erp-v3/(api|web)@' + imageId + '$').test(value));
    hold(ref && docker('image', 'inspect', '--format', '{{.Id}}', ref) === imageId, 'REBIND_ROLLBACK_PIN_UNAVAILABLE');
    return { imageId, ref };
  });
  for (const service of ['api', 'web']) {
    const prior = deployment.previous[service];
    const match = available.some(({ imageId, ref }) => imageId === prior.imageId && ref.includes('/' + service + '@'));
    hold(match, 'REBIND_PREVIOUS_RELEASE_PIN_UNAVAILABLE');
  }
  return available;
}

const docker = (...args) => execFileSync('docker', args, {
  env: executionEnv(), encoding: 'utf8', timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

function noRelease() {
  verifyContext(root, state);
  assertNoCutoverControlFiles(state);
  assertModernReleaseAdmission({ directory: state });
  for (const marker of ['transaction.json', 'policy-transition.json']) {
    try { fs.lstatSync(path.join(state, marker)); fail('REBIND_RELEASE_IN_PROGRESS'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function observeParticipant(participant, project) {
  hold(same(inventoryApiContainers(project), [participant.containerId]), 'REBIND_EXECUTOR_INVENTORY_CHANGED');
  return inspectApiParticipant(participant, project);
}

async function waitForNewBoot(old, project) {
  const deadline = Date.now() + RETRY_MS;
  let actual;
  while (Date.now() <= deadline) {
    try { actual = observeParticipant(old, project); } catch { actual = undefined; }
    if (actual && actual.status?.controlSession?.connected === true) {
      const next = { ...old, bootId: actual.status.bootId };
      const observed = verifyParticipantStatus(actual, next);
      hold(next.bootId !== old.bootId && observed.phase === 'HOLD' &&
        [observed.inFlight, observed.pendingChildren, observed.taskGraphs].every(value => value === 0),
        'REBIND_NEW_BOOT_NOT_QUIESCENT');
      return next;
    }
    await sleep(2000);
  }
  fail('REBIND_NEW_BOOT_NOT_READY');
}

export async function run({ owner, target, generation, preview = false }) {
  hold(/^\d+-\d+$/.test(owner) && /^[a-f0-9]{40}$/.test(target) &&
    Number.isSafeInteger(generation) && generation > 0, 'REBIND_EXACT_INPUT_REQUIRED');
  noRelease();
  const active = secure('active.json'), floor = secure('floor.json');
  requireCleanMain(root, active.configSha);
  const pub = new BackgroundManifestPublisher();
  const record = pub.readPrivate(), manifest = pub.readPublic();
  const binding = bindingFromPrivateRecord(record);
  hold(binding.owner === owner && binding.targetSha === target && manifest?.generation === generation,
    'REBIND_EXACT_OPEN_CHANGED');
  const old = manifest.participants[0];
  const before = snapshot();
  const participantBefore = observeParticipant(old, floor.project);
  hold(participantBefore.imageId === before.api.image, 'REBIND_API_IMAGE_CHANGED');
  assertDisconnectedOpenParticipant({ record, manifest, active, before: participantBefore.status, containerId: before.api.id });
  const { archived, deployment } = verifyArchivedSuccess(binding, floor, active, before);
  const rollback = protectedPins(active, deployment);
  const evidencePath = path.join(state, 'background-open-rebind-' + owner + '-' + generation + '.json');
  hold(!fs.existsSync(evidencePath), 'REBIND_RECOVERY_ALREADY_STARTED');

  const session = new DockerPostgresControlSession();
  const acquired = [];
  try {
    for (const key of [ADMISSION_KEY, EXECUTION_KEY]) {
      hold(await session.tryLock(key) === true, 'REBIND_DATABASE_GATE_BUSY');
      acquired.push(key);
    }
    noRelease();
    hold(same(before, snapshot()) && same(record, pub.readPrivate()) && same(manifest, pub.readPublic()),
      'REBIND_BASELINE_CHANGED');
    hold(await session.ping() === true, 'REBIND_DATABASE_GATE_LOST');
    if (preview) {
      return { result: 'PREVIEW_PASSED', owner, target, generation, rollback };
    }
    const intent = { schema: 'phoenix.background-open-rebind/v1', owner, target, oldGeneration: generation,
      oldBootId: old.bootId, apiImageId: before.api.image, databaseContainerId: before.db.id,
      databaseStartedAt: before.db.startedAt, recoveryStartedAt: new Date().toISOString() };
    atomicState(evidencePath, { ...intent, phase: 'RESTART_AUTHORIZED' });
    docker('restart', '--timeout', '25', before.api.id);
    const next = await waitForNewBoot(old, floor.project);
    const nextManifest = await pub.rebindDisconnectedOpen(binding,
      { generation, bootId: old.bootId, manifestDigest: record.manifestDigest }, next, async () => {
        noRelease();
        const now = snapshot();
        assertPinnedRecoveryRuntime(archived, before, now);
        hold(!same(now.api.startedAt, before.api.startedAt) && same(active, secure('active.json')) &&
          same(floor, secure('floor.json')) && same(rollback, protectedPins(active, deployment)), 'REBIND_AUTHORITY_CHANGED');
        const status = verifyParticipantStatus(observeParticipant(next, floor.project), next);
        hold(status.phase === 'HOLD' && status.owner === owner && status.generation === generation &&
          [status.inFlight, status.pendingChildren, status.taskGraphs].every(value => value === 0), 'REBIND_NEW_BOOT_CHANGED');
        hold(await session.verifyParticipants([{ ...status.controlSession, bootId: next.bootId }]) === true &&
          await session.ping() === true, 'REBIND_DATABASE_SESSION_UNVERIFIED');
        atomicState(evidencePath, { ...intent, phase: 'OPEN_PROOF_VERIFIED', newBootId: next.bootId });
        return true;
      });
    const confirmed = verifyParticipantStatus(observeParticipant(next, floor.project), next, nextManifest);
    assertPinnedRecoveryRuntime(archived, before, snapshot());
    hold(confirmed.phase === 'OPEN', 'REBIND_OPEN_NOT_OBSERVED');
    atomicState(evidencePath, { ...intent, phase: 'OPEN_OBSERVED', newBootId: next.bootId,
      newGeneration: nextManifest.generation, verifiedAt: new Date().toISOString() });
    return { result: 'OPEN_REBOUND', owner, target, generation: nextManifest.generation,
      apiImageId: before.api.image, databaseUnchanged: true, webUnchanged: true, rollback };
  } finally {
    try {
      for (const key of acquired.reverse()) {
        if (session.connected()) hold(await session.unlock(key) === true, 'REBIND_DATABASE_GATE_RELEASE_FAILED');
      }
    } finally {
      await session.close();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    hold(['preview', 'recover'].includes(process.argv[2]), 'REBIND_OPERATION_INVALID');
    const result = await run({ owner: process.env.SESSION_OWNER, target: process.env.EXPECTED_FENCE_TARGET_SHA,
      generation: Number(process.env.EXPECTED_OPEN_GENERATION), preview: process.argv[2] === 'preview' });
    console.log('BACKGROUND_OPEN_REBIND=' + JSON.stringify(result));
  } catch (error) {
    const code = /^(?:BACKGROUND_HOLD|BACKGROUND_RECONCILIATION|CONFIG_HOLD|MAINTENANCE_HOLD|DEPLOY_EVIDENCE_HOLD)=[A-Z0-9_]+$/.test(error?.message)
      ? error.message : 'BACKGROUND_HOLD=REBIND_EXECUTION_FAILED';
    console.error(code);
    process.exitCode = 1;
  }
}
