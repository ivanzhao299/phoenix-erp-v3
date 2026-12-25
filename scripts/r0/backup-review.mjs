import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, open, readFile, stat, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const sha = (s) => createHash('sha256').update(s).digest('hex');
async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Publish only after the caller has verified the dump TOC. The digest of the
// receipt is returned to the caller for retention separately from the medium.
export async function seal(path, receipt, cluster, wal) {
  assert.match(cluster, /^[0-9]+$/);
  assert.match(wal, /^[0-9A-F]+\/[0-9A-F]+$/);
  const { size } = await stat(path);
  assert.ok(size > 0);
  const body = JSON.stringify({ cluster, wal, size, digest: await hashFile(path), completed: Date.now() });
  const temp = receipt + '.' + randomUUID();
  const fd = await open(temp, 'wx', 0o400);
  try {
    try {
      await fd.writeFile(body);
      await fd.sync();
    } finally {
      await fd.close();
    }
    // Atomic publication without replacing a previous known-good receipt.
    await link(temp, receipt);
  } finally {
    await unlink(temp);
  }
  return sha(body);
}
export async function verify(path, receipt, expected, cluster) {
  const body = await readFile(receipt, 'utf8');
  assert.equal(sha(body), expected);
  const record = JSON.parse(body);
  assert.equal(record.cluster, cluster);
  assert.equal((await stat(path)).size, record.size);
  assert.equal(await hashFile(path), record.digest);
  return record;
}

// A review never unlinks a backup. Retention and alarm thresholds are supplied by the operator.
export function review(records, { now, maxAge, retain }) {
  assert.ok([now, maxAge, retain].every((v) => Number.isSafeInteger(v) && v > 0));
  assert.ok(retain >= maxAge);
  const seen = new Set();
  for (const r of records) {
    assert.ok(r.id && !seen.has(r.id) && Number.isSafeInteger(r.completed) && r.completed > 0 && r.completed <= now);
    assert.ok(typeof r.held === 'boolean' && typeof r.verified === 'boolean');
    seen.add(r.id);
  }
  const good = records.filter((r) => r.verified).sort((a,b) => b.completed - a.completed);
  const last = good[0];
  const status = !last ? 'MISSING' : now - last.completed > maxAge ? 'OVERDUE' : 'OK';
  const eligible = status === 'OK' ? good.filter((r) => r !== last && !r.held && now - r.completed > retain).map((r) => r.id) : [];
  return { status, eligible, failed: records.filter((r) => !r.verified).map((r) => r.id) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === 'seal') console.log(await seal(...args));
    else if (mode === 'verify') await verify(...args);
    else throw new Error();
  } catch {
    console.error('BACKUP_REJECTED');
    process.exitCode = 1;
  }
}
