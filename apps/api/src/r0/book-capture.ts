import { createHash } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { ensure } from './records';
import {
  type Batch,
  type BookScope,
  type Snapshot,
  bookScope,
  intact,
  refreshSnapshot,
} from './books-comparison';

// Trusted ingestion worker only. Never expose a raw snapshot or accept batches in the runtime command API.
export function captureWorker(db: DataSource, authorized: BookScope) {
  const scope = bookScope(authorized);
  async function acquire(seconds: number) {
    ensure(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 900, '读取租约期限无效');
    const [row] = await db.query('SELECT r34.acquire($1,$2) AS run', [scope, seconds]);
    return row.run as string;
  }
  async function latest(tx: EntityManager = db.manager) {
    const [row] = await tx.query('SELECT * FROM r34.latest($1)', [scope]);
    if (!row) return undefined;
    const snapshot: Snapshot = { ...row.snapshot, rows: row.lines };
    ensure(
      intact(snapshot) && JSON.stringify(bookScope(snapshot.scope)) === JSON.stringify(scope),
      '核对快照损坏或口径错误',
    );
    return { snapshot, stale: row.stale === true, duplicate: false };
  }
  async function finish(run: string, batch?: Batch) {
    return db.transaction(async (tx) => {
      const previous = await latest(tx);
      let accepted;
      if (batch) {
        try {
          const result = refreshSnapshot(scope, batch, previous?.snapshot);
          if (!result.stale) accepted = result;
        } catch (e) {
          // A malformed first delivery has no last known good value.
          if (previous) throw e;
        }
      }
      let header, lines, manifest;
      if (accepted && batch) {
        const { rows, ...rest } = accepted.snapshot;
        header = rest;
        lines = JSON.stringify(rows);
        manifest = batch.pages.map((page) => ({
          page: page.page,
          count: page.rows.length,
          cursorDigest: createHash('sha256').update(page.cursor).digest('hex'),
        }));
      }
      // The database independently rechecks the login, binding, lease, version and digest
      // after locking the run. No database transaction is held while the source is read.
      await tx.query('SELECT r34.finish($1,$2,$3,$4,$5)', [
        scope,
        run,
        header ?? null,
        lines ?? null,
        manifest ? JSON.stringify(manifest) : null,
      ]);
      return { published: !!accepted, duplicate: accepted?.duplicate ?? false };
    });
  }
  return { acquire, finish, latest: () => latest() };
}
