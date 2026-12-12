import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const imageId = /^sha256:[a-f0-9]{64}$/;
const controlRecords = /^(?:deploy-[0-9]+-[0-9]+(?:-(?:pre|post|startup)-evidence)?|recovery-[a-z0-9-]+|rollback-[a-z0-9-]+|maintenance-[a-z0-9-]+|transaction|policy-transition|background-control|schema-release-pending)\.json$/;
const deployRecord = /^deploy-[0-9]+-[0-9]+\.json$/;
const repoDigest = /^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/(?:api|web)@(sha256:[a-f0-9]{64})$/;
const maxRecord = 1024 * 1024;
const activeMarkers = ['transaction.json', 'policy-transition.json', 'schema-release-pending.json', 'maintenance-transaction.json'];

function metadata(stat) {
  return [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.ctimeNs, stat.mtimeNs].map(String).join(':');
}

// Compare the kernel's lock table to the trusted lock inode. This does not
// acquire a shared lock, which could make a real publisher fail its flock -n.
export function lockState(table, device, inode) {
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn);
  const minor = (device & 0xffn) | ((device >> 12n) & ~0xffn);
  for (const line of table.trim().split('\n').filter(Boolean)) {
    const match = line.match(/^\d+:\s+(?:(->)\s+)?(?:FLOCK|POSIX|OFDLCK|LEASE)\s+\S+\s+(?:READ|WRITE|UNLCK)\s+-?\d+\s+([a-f0-9]+):([a-f0-9]+):(\d+)\s+\d+\s+(?:\d+|EOF)$/i);
    if (!match) throw new Error('UNRECOGNIZED_KERNEL_LOCK_TABLE');
    const [, waiter, hexMajor, hexMinor, lockInode] = match;
    if (!waiter && BigInt(`0x${hexMajor}`) === major && BigInt(`0x${hexMinor}`) === minor && BigInt(lockInode) === inode) {
      return 'HELD';
    }
  }
  return 'FREE_AT_SAMPLE';
}

function referencedRoles(value, matches, role = 'OTHER_REFERENCE') {
  if (typeof value === 'string') {
    const matched = matches.get(value) || matches.get(value.match(repoDigest)?.[1]);
    if (matched) matched.add(role);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(child => referencedRoles(child, matches, role));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [name, child] of Object.entries(value)) {
    let next = role;
    if (name === 'previous') next = 'ROLLBACK_PIN';
    if (name === 'active') next = 'ACTIVE_AT_RECORD';
    if (name === 'protectedImages') next = 'PROTECTED_IN_RECORD';
    referencedRoles(child, matches, next);
  }
}

export function collectImageRetention(ids, contract, trusted, { io = fs, now = () => new Date(), readLocks = () => io.readFileSync('/proc/locks', 'utf8') } = {}) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20 ||
      new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && imageId.test(id))) {
    throw new Error('INVALID_IMAGE_IDS');
  }
  trusted.assertRootIdentity(contract);
  const dir = contract.stateDirectory;
  const inspectDirectory = () => trusted.inspectTrustedDirectory(dir, contract);
  const directory = inspectDirectory();
  const pinnedDir = () => metadata(io.lstatSync(dir, { bigint: true }));
  const initialDirectory = pinnedDir();
  const lock = path.join(dir, 'mutation.lock');
  const pinnedLock = () => {
    const stat = io.lstatSync(lock, { bigint: true });
    const checks = { isFile: () => stat.isFile(), uid: Number(stat.uid), mode: Number(stat.mode), nlink: Number(stat.nlink) };
    trusted.assertRegularFile(checks);
    return stat;
  };
  const read = name => {
    const file = path.join(dir, name);
    if (io.lstatSync(file).size > maxRecord) throw new Error('RECORD_TOO_LARGE');
    const bytes = trusted.readPinnedFile(file, { contract, trustedParent: false });
    const data = JSON.parse(bytes);
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('INVALID_CONTROL_RECORD');
    return { data, sha256: createHash('sha256').update(bytes).digest('hex') };
  };

  const lockBefore = pinnedLock();
  const startedAt = now().toISOString();
  const firstLockState = lockState(readLocks(), lockBefore.dev, lockBefore.ino);
  const { data: active, sha256: activeRecordSha256 } = read('active.json');
  const activeApi = active.active?.api?.imageId;
  const activeWeb = active.active?.web?.imageId;
  if (active.version !== contract.version || ![activeApi, activeWeb].every(id => typeof id === 'string' && imageId.test(id)) ||
      !Array.isArray(active.protectedImages) || !active.protectedImages.every(id => typeof id === 'string' && imageId.test(id)) ||
      new Set(active.protectedImages).size !== active.protectedImages.length ||
      ![activeApi, activeWeb].every(id => active.protectedImages.includes(id))) {
    throw new Error('INVALID_ACTIVE_IMAGE_RECORD');
  }
  const names = io.readdirSync(dir).filter(name => controlRecords.test(name)).sort();
  if (names.length > 2000) throw new Error('RECORD_INVENTORY_LIMIT');
  const inFlightMarkers = names.filter(name => activeMarkers.includes(name));
  const candidates = new Map(ids.map(id => [id, {
    id, currentProtected: active.protectedImages.includes(id), references: [], referenceCount: 0,
  }]));
  let unreadableRecords = 0;
  for (const name of names) {
    let receipt;
    try {
      receipt = read(name).data;
    } catch {
      unreadableRecords++;
      continue;
    }
    const matches = new Map(ids.map(id => [id, new Set()]));
    referencedRoles(receipt, matches);
    for (const [id, roles] of matches) {
      if (!roles.size) continue;
      const row = candidates.get(id);
      row.referenceCount++;
      if (row.references.length < 20) {
        const outcome = typeof receipt.outcome === 'string' && /^[A-Z_]{1,40}$/.test(receipt.outcome) ? receipt.outcome : null;
        const expiry = receipt.expiresAt;
        const transitionExpiresAt = deployRecord.test(name) && typeof expiry === 'string' &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiry) ? expiry : null;
        row.references.push({ record: name, roles: [...roles].sort(), outcome, transitionExpiresAt });
      }
    }
  }
  const lockAfter = pinnedLock();
  const lastLockState = lockState(readLocks(), lockAfter.dev, lockAfter.ino);
  const finishedAt = now().toISOString();
  trusted.assertSameDirectory(directory, inspectDirectory());
  if (metadata(lockBefore) !== metadata(pinnedLock()) || initialDirectory !== pinnedDir() ||
      read('active.json').sha256 !== activeRecordSha256) {
    throw new Error('CONTROL_STATE_CHANGED_DURING_PROBE');
  }
  const state = firstLockState === lastLockState ? lastLockState : 'CHANGED_DURING_PROBE';
  return {
    schema: 'phoenix.production-image-retention-evidence/v1', startedAt, finishedAt,
    mutationLock: state, inFlightMarkers, activeRecordSha256, activeImages: { api: activeApi, web: activeWeb },
    protectedImages: active.protectedImages, scannedRecords: names.length, unreadableRecords,
    candidates: [...candidates.values()],
    retentionDecision: 'REVIEW_REQUIRED',
  };
}
