import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout } from 'node:timers/promises';

const imageId = /^sha256:[a-f0-9]{64}$/;
const digestRef = /^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/(api|web)@(sha256:[a-f0-9]{64})$/;
const gitSha = /^[a-f0-9]{40}$/;
const dockerSocket = '/var/run/docker.sock';
const batchSizes = [1, 3, 4];

function requireCheck(condition, reason) {
  if (!condition) throw new Error(reason);
}

function validatePin(pin) {
  const parts = digestRef.exec(pin.repoDigest);
  requireCheck(parts && parts[2] === pin.imageId && gitSha.test(pin.revision), 'INVALID_IMAGE_PIN');
}

export function validateScope(record, scope) {
  requireCheck(record.caseId === '2026-12-12-phoenix-history-8' && scope.caseId === record.caseId &&
    record.authorization.status === 'APPROVED_AFTER_VERIFICATION' &&
    record.authorization.imageDeletionAuthorized === false, 'CASE_SCOPE_INVALID');
  const candidates = record.images;
  const kept = [...scope.protected, ...scope.migrationHolds];
  const ids = [...candidates, ...kept].map(pin => pin.imageId);
  requireCheck(candidates.length === 8 && scope.protected.length === 4 && scope.migrationHolds.length === 6 &&
    new Set(ids).size === 18 && imageId.test(scope.databaseImageId) && !ids.includes(scope.databaseImageId) &&
    Object.keys(scope.candidateReferences).length === 8 &&
    /^[a-f0-9]{64}$/.test(scope.activeRecordSha256), 'CASE_SCOPE_INVALID');
  for (const pin of [...candidates, ...kept]) validatePin(pin);
  for (const pin of candidates) {
    const references = scope.candidateReferences[pin.imageId];
    requireCheck(Array.isArray(references) && references.length > 0 &&
      isDeepStrictEqual(references.filter(ref => ref.roles.includes('ROLLBACK_PIN')).map(ref => ref.record),
        pin.historicalRollbackRecords), 'CASE_HISTORY_INVALID');
  }
  return { candidates, kept };
}

export function validateControl(state, scope, pins) {
  const protectedIds = scope.protected.map(pin => pin.imageId).sort();
  // FD9 retains the lock after the acquiring flock process exits. Some
  // kernels then omit its PID from /proc/locks while fdinfo still proves it.
  requireCheck(['HELD', 'FREE_AT_SAMPLE'].includes(state.mutationLock) && state.inFlightMarkers.length === 0 &&
    state.unreadableRecords === 0 && isDeepStrictEqual([...state.protectedImages].sort(), protectedIds) &&
    state.activeRecordSha256 === scope.activeRecordSha256 &&
    isDeepStrictEqual(state.activeImages, scope.activeImages), 'PRODUCTION_CONTROL_CHANGED');
  requireCheck(state.candidates.length === pins.length, 'RETENTION_INVENTORY_INCOMPLETE');
  for (const pin of pins) {
    const entry = state.candidates.find(row => row.id === pin.imageId);
    requireCheck(entry && !entry.currentProtected && entry.referenceCount === entry.references.length &&
      isDeepStrictEqual(entry.references, scope.candidateReferences[pin.imageId]), 'HISTORICAL_REFERENCES_CHANGED');
    for (const ref of entry.references) {
      if (/^deploy-\d+-\d+\.json$/.test(ref.record)) {
        requireCheck(ref.outcome === 'SUCCESS' && Date.parse(ref.transitionExpiresAt) < Date.parse(state.startedAt),
          'HISTORICAL_TRANSITION_ACTIVE');
      } else {
        requireCheck(/^deploy-\d+-\d+-(?:pre|post|startup)-evidence\.json$/.test(ref.record) &&
          isDeepStrictEqual(ref.roles, ['OTHER_REFERENCE']), 'NON_HISTORICAL_REFERENCE');
      }
    }
  }
}

export function validateTags(tags, pin) {
  const allowed = pin.repoDigest.split('@')[0] + ':sha-' + pin.revision;
  requireCheck(tags == null || (Array.isArray(tags) && tags.every(tag => tag === allowed)), 'UNEXPECTED_IMAGE_TAG');
}

function command(bin, args, timeout = 15_000) {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin' },
    }).trim();
  } catch {
    throw new Error(bin === '/usr/bin/docker' && args.includes('rm') ? 'DOCKER_IMAGE_REMOVE_FAILED' : 'PRODUCTION_PROBE_FAILED');
  }
}

const docker = (...args) => command('/usr/bin/docker',
  ['--host', 'unix://' + dockerSocket, '--config', '/nonexistent/phoenix-retirement-cleanup', ...args]);
const engine = (route) => JSON.parse(command('/usr/bin/curl',
  ['-fsS', '--noproxy', '*', '--max-time', '10', '--unix-socket', dockerSocket, 'http://localhost/' + route]));
const emit = (payload) => console.log('PHOENIX_CLEANUP_EVIDENCE=' + JSON.stringify(payload));

function disk() {
  const row = command('/usr/bin/df', ['-B1', '--output=source,size,used,avail,pcent,target', '/data']).split('\n').at(-1);
  const [source, size, used, available, usage, target] = row.trim().split(/\s+/);
  requireCheck(target === '/data' && /^\/dev\//.test(source) &&
    [size, used, available].every(n => /^[0-9]+$/.test(n) && Number.isSafeInteger(Number(n))) &&
    /^[0-9]+%$/.test(usage), 'DATA_MOUNT_UNAVAILABLE');
  return { source, sizeBytes: Number(size), usedBytes: Number(used), availableBytes: Number(available), usage };
}

function localImage(pin, { verifyTags = false } = {}) {
  const result = docker('image', 'inspect', '--format',
    '[{{json .Id}},{{json .RepoDigests}},{{json .RepoTags}},{{json (index .Config.Labels "org.opencontainers.image.revision")}},{{json .Os}},{{json .Architecture}},{{json .Created}}]',
    pin.imageId);
  const [id, refs, tags, revision, os, arch, created] = JSON.parse(result);
  requireCheck(id === pin.imageId && refs?.includes(pin.repoDigest) && revision === pin.revision &&
    os === 'linux' && arch === 'amd64', 'LOCAL_IMAGE_PIN_CHANGED');
  if (verifyTags) {
    requireCheck(isDeepStrictEqual(refs, [pin.repoDigest]) && Date.now() - Date.parse(created) > 48 * 3600_000,
      'CANDIDATE_AGE_OR_DIGEST_CHANGED');
    validateTags(tags, pin);
  }
  requireCheck(docker('image', 'inspect', '--format', '{{.Id}}', pin.repoDigest) === id, 'LOCAL_DIGEST_RESOLUTION_CHANGED');
  return { imageId: id, repoDigest: pin.repoDigest, revision };
}

function noContainerReferences(pins) {
  const containers = engine('containers/json?all=1');
  requireCheck(Array.isArray(containers), 'CONTAINER_INVENTORY_UNAVAILABLE');
  for (const pin of pins) {
    const namedTag = pin.repoDigest.split('@')[0] + ':sha-' + pin.revision;
    const selectors = [pin.imageId, pin.repoDigest, namedTag, pin.imageId.slice(7)];
    requireCheck(!containers.some(container => selectors.includes(container.ImageID) || selectors.includes(container.Image)) &&
      docker('container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', 'ancestor=' + pin.imageId) === '',
    'CONTAINER_REFERENCE_FOUND');
  }
  return containers.length;
}

function imageIds() {
  const values = engine('images/json?all=1');
  requireCheck(Array.isArray(values) && values.every(row => imageId.test(row.Id)), 'IMAGE_INVENTORY_UNAVAILABLE');
  return [...new Set(values.map(row => row.Id))].sort();
}

function health(scope) {
  const names = ['/phoenix-v3-db', '/phoenix-v3-api', '/phoenix-v3-web'];
  const expected = [scope.databaseImageId, scope.activeImages.api, scope.activeImages.web];
  const rows = docker('container', 'inspect', '--format',
    '[{{json .Name}},{{json .Id}},{{json .Image}},{{json .State.Status}},{{json .State.Health.Status}},{{json .RestartCount}}]',
    ...names.map(name => name.slice(1))).split('\n').map(line => JSON.parse(line));
  requireCheck(rows.length === names.length && rows.every(([name, container, id, state, check, restarts], i) =>
    name === names[i] && /^[a-f0-9]{64}$/.test(container) && id === expected[i] && state === 'running' &&
    check === 'healthy' && Number.isInteger(restarts)), 'CORE_HEALTH_OR_IDENTITY_CHANGED');
  const api = command('/usr/bin/curl', ['-fsS', '--noproxy', '*', '--max-time', '5', '-o', '/dev/null',
    '-w', '%{http_code}', 'http://127.0.0.1:3100/api/readiness']);
  requireCheck(api === '200', 'API_READINESS_FAILED');
  return { containers: rows, apiReadiness: Number(api) };
}

export async function run({ trusted, collectImageRetention, contract, record, scope, mode }) {
  const { candidates, kept } = validateScope(record, scope);
  const ids = candidates.map(pin => pin.imageId);
  const lock = path.join(contract.stateDirectory, 'mutation.lock');
  requireCheck(['preview', 'execute'].includes(mode), 'INVALID_CLEANUP_OPERATION');
  const verifyLock = () => {
    trusted.assertWorkflowFd9Lock(lock, process.pid);
    const contender = spawnSync('/usr/bin/flock', ['-n', '-E', '24', lock, '/usr/bin/true'], {
      stdio: 'ignore', timeout: 2000,
    });
    requireCheck(contender.status === 24, 'PRODUCTION_LOCK_NOT_EXCLUSIVE');
  };
  const control = () => {
    verifyLock();
    for (const marker of ['maintenance-current.json', 'cutover-pending.json']) {
      requireCheck(!fs.lstatSync(path.join(contract.stateDirectory, marker), { throwIfNoEntry: false }),
        'PRODUCTION_CONTROL_CHANGED');
    }
    const state = collectImageRetention(ids, contract, trusted);
    validateControl(state, scope, candidates);
    verifyLock();
    return { lock: 'EXCLUSIVE_OWNED', lockTableSample: state.mutationLock,
      inFlight: state.inFlightMarkers, protectedImages: state.protectedImages,
      activeRecordSha256: state.activeRecordSha256, controlRecords: state.scannedRecords };
  };
  const baseline = { disk: disk(), health: health(scope), mainImageIds: imageIds() };
  const dockerRoot = docker('info', '--format', '{{.DockerRootDir}}');
  requireCheck(fs.realpathSync(dockerRoot) === '/data/docker' &&
    fs.statSync(dockerRoot).dev === fs.statSync('/data').dev, 'DOCKER_DATA_MOUNT_CHANGED');
  const removed = [];
  let offset = 0;
  for (const [index, count] of batchSizes.entries()) {
    const batch = candidates.slice(offset, offset + count);
    const pending = candidates.slice(offset);
    offset += count;
    const proof = control();
    const before = disk();
    requireCheck(before.source === baseline.disk.source && before.sizeBytes === baseline.disk.sizeBytes &&
      isDeepStrictEqual(health(scope), baseline.health), 'BASELINE_PRODUCTION_CHANGED');
    const expectedIds = baseline.mainImageIds.filter(id => !removed.includes(id));
    requireCheck(isDeepStrictEqual(imageIds(), expectedIds), 'LOCAL_IMAGE_INVENTORY_CHANGED');
    const checkedKept = kept.map(pin => localImage(pin));
    for (const pin of pending) localImage(pin, { verifyTags: true });
    const containerCount = noContainerReferences(pending);
    emit({ caseId: record.caseId, mode, batch: index + 1, stage: 'before', time: new Date().toISOString(),
      intended: batch.map(pin => pin.imageId), containerCount, proof, disk: before, health: baseline.health, kept: checkedKept });
    if (mode === 'preview') return;
    const deleted = [];
    let failure;
    try {
      for (const pin of batch) {
        control();
        requireCheck(isDeepStrictEqual(health(scope), baseline.health), 'BASELINE_PRODUCTION_CHANGED');
        localImage(pin, { verifyTags: true });
        noContainerReferences([pin]);
        verifyLock();
        docker('image', 'rm', '--no-prune', pin.imageId);
        requireCheck(!imageIds().includes(pin.imageId), 'IMAGE_STILL_PRESENT');
        deleted.push(pin.imageId);
        removed.push(pin.imageId);
        emit({ caseId: record.caseId, mode, batch: index + 1, stage: 'deleted', imageId: pin.imageId });
      }
    } catch (error) {
      failure = error;
    }
    await setTimeout(5000);
    const after = disk();
    emit({ caseId: record.caseId, mode, batch: index + 1, stage: 'disk_after', time: new Date().toISOString(),
      removed: deleted, disk: after, availableDeltaBytes: after.availableBytes - before.availableBytes });
    const afterControl = control();
    const afterHealth = health(scope);
    const afterKept = kept.map(pin => localImage(pin));
    const inventoryAfter = imageIds();
    emit({ caseId: record.caseId, mode, batch: index + 1, stage: 'after', health: afterHealth,
      kept: afterKept, proof: afterControl, removed: deleted });
    requireCheck(after.source === before.source && after.sizeBytes === before.sizeBytes &&
      isDeepStrictEqual(afterHealth, baseline.health) && isDeepStrictEqual(afterKept, checkedKept) &&
      isDeepStrictEqual(inventoryAfter, expectedIds.filter(id => !deleted.includes(id))), 'POST_BATCH_STATE_CHANGED');
    if (failure) throw failure;
  }
  requireCheck(removed.length === 8, 'ALLOWLIST_NOT_FINISHED');
  emit({ caseId: record.caseId, mode, stage: 'complete', removed });
}
