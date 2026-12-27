import { createHash, randomUUID } from 'node:crypto';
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
  const identity = [scope.company, scope.book, scope.period];
  async function acquire(seconds: number) {
    ensure(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 900, '读取租约期限无效');
    const run = randomUUID();
    await db.transaction(async (tx) => {
      // The same period shares a lease across currencies and cutoffs. Do not hold a DB transaction over I/O.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(identity)]);
      await tx.query(
        `UPDATE r34.capture SET state='LOST',finished=clock_timestamp()
        WHERE company=$1 AND book=$2 AND period=$3 AND state='READING' AND expires<=clock_timestamp()`,
        identity,
      );
      const rows = await tx.query(
        `INSERT INTO r34.capture(company,book,period,scope,run,state,expires)
        VALUES ($1,$2,$3,$4,$5,'READING',clock_timestamp()+$6*interval '1 second')
        ON CONFLICT DO NOTHING RETURNING run`,
        [...identity, scope, run, seconds],
      );
      ensure(rows.length === 1, '本账套期间已有读取任务');
    });
    return run;
  }
  async function latest(tx: EntityManager = db.manager) {
    const [row] = await tx.query(
      `WITH attempts AS (
      SELECT seq,state,snapshot,content,expires FROM r34.capture
      WHERE company=$1 AND book=$2 AND period=$3 AND scope=$4::jsonb
    ) SELECT a.snapshot,c.lines,
      EXISTS(SELECT FROM attempts f WHERE f.seq>a.seq AND (f.state IN ('FAILED','LOST') OR (f.state='READING' AND f.expires<=clock_timestamp()))) AS stale
      FROM attempts a JOIN r34.content c ON c.digest=a.content WHERE a.state='COMPLETE'
      ORDER BY a.seq DESC LIMIT 1`,
      [...identity, scope],
    );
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
      const [lease] = await tx.query(
        `SELECT seq FROM r34.capture WHERE run=$1 AND scope=$2::jsonb
        AND state='READING' AND expires>clock_timestamp() FOR UPDATE`,
        [run, scope],
      );
      ensure(lease, '采集已结束或租约失效');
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
      let header, manifest;
      if (accepted && batch) {
        const { rows, ...rest } = accepted.snapshot;
        header = rest;
        manifest = batch.pages.map((page) => ({
          page: page.page,
          count: page.rows.length,
          cursorDigest: createHash('sha256').update(page.cursor).digest('hex'),
        }));
        await tx.query('INSERT INTO r34.content(digest,lines) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING', [
          header.content,
          JSON.stringify(rows),
        ]);
        const [same] = await tx.query('SELECT 1 FROM r34.content WHERE digest=$1 AND lines=$2::jsonb', [
          header.content,
          JSON.stringify(rows),
        ]);
        ensure(same, '原有快照内容不符');
      }
      const updated = await tx.query(
        `WITH changed AS (UPDATE r34.capture SET state=$2,finished=clock_timestamp(),
        content=$3,snapshot=$4,manifest=$5::jsonb WHERE run=$1 AND state='READING' AND expires>clock_timestamp() RETURNING seq)
        SELECT seq FROM changed`,
        [
          run,
          header ? 'COMPLETE' : 'FAILED',
          header?.content ?? null,
          header ?? null,
          manifest ? JSON.stringify(manifest) : null,
        ],
      );
      ensure(updated.length === 1, '采集发布时租约失效');
      return { published: !!accepted, duplicate: accepted?.duplicate ?? false };
    });
  }
  return { acquire, finish, latest: () => latest() };
}
