const assert = require('node:assert/strict');
const { withDatabase } = require('./access-check.cjs');
const { connection } = require('../../apps/api/dist/r0/storage');
const {
  BookCapture1798138800000,
} = require('../../apps/api/dist/database/migrations/r0/1798138800000-BookCapture');
const { captureWorker } = require('../../apps/api/dist/r0/book-capture');
const { compareBooks } = require('../../apps/api/dist/r0/books-comparison');
const scope = {
  company: 'A',
  book: 'book-1',
  period: '2026-01',
  cutoff: '2026-01-31',
  currency: 'CNY',
  digits: 2,
};
function sample(version, total = '115') {
  return {
    version,
    count: 1,
    total,
    pages: [
      {
        ...scope,
        page: 1,
        pages: 1,
        version,
        cursor: '',
        next: '',
        rows: [{ id: 'row', customer: 'source-id', label: '合成客户', amount: total }],
      },
    ],
  };
}
async function inspect({ args, appDb }) {
  const owner = await connection(args, true).initialize();
  const peer = await connection(args, true).initialize();
  try {
    const migration = new BookCapture1798138800000();
    const apply = (method) => owner.transaction((tx) => migration[method](tx.queryRunner));
    await apply('up');
    await apply('down');
    await apply('up');
    for (const sql of [
      'SELECT * FROM r34.capture',
      'SELECT * FROM r34.content',
      'UPDATE r34.capture SET state=state',
      'DELETE FROM r34.content',
      'INSERT INTO r34.capture DEFAULT VALUES',
    ]) {
      await assert.rejects(appDb.query(sql), { code: '42501' });
    }
    const a = captureWorker(owner, scope),
      b = captureWorker(peer, scope);
    const read = async (data) => a.finish(await a.acquire(60), data);
    const [x, y] = await Promise.allSettled([a.acquire(1), b.acquire(1)]);
    const wins = [x, y].filter((r) => r.status === 'fulfilled');
    assert.equal(wins.length, 1);
    assert.match([x, y].find((r) => r.status === 'rejected').reason.message, /已有读取/);
    const run = wins[0].value;
    await assert.rejects(captureWorker(peer, { ...scope, currency: 'USD' }).acquire(60), /已有读取/);
    const cross = captureWorker(peer, { ...scope, company: 'B' });
    await assert.rejects(cross.finish(run, sample('1')), /失效/);
    await cross.finish(await cross.acquire(60), sample('1'));
    assert.equal(await cross.latest(), undefined);
    await owner.query('SELECT pg_sleep(1.05)');
    const next = await a.acquire(60);
    await assert.rejects(b.finish(run, sample('99')), /失效/);
    assert.equal((await b.finish(next, sample('1'))).published, true);
    await assert.rejects(a.finish(next, sample('2')), /失效/);
    assert.equal((await a.latest()).snapshot.total, '11500');
    assert.equal((await read(sample('1'))).duplicate, true);
    assert.equal((await read(sample('3'))).duplicate, true);
    const snapshot = await b.latest();
    assert.equal(snapshot.snapshot.version, '3');
    assert.equal(snapshot.stale, false);
    assert.equal((await owner.query('SELECT * FROM r34.content')).length, 1);
    const crashed = await a.acquire(1);
    await owner.query('SELECT pg_sleep(1.05)');
    assert.equal((await b.latest()).stale, true);
    await assert.rejects(a.finish(crashed, sample('77')), /失效/);
    for (const failed of [sample('2'), sample('3', '118'), { ...sample('4'), pages: [] }, undefined]) {
      assert.equal((await read(failed)).published, false);
      const prior = await b.latest();
      assert.equal(prior.stale, true);
      assert.equal(prior.snapshot.digest, snapshot.snapshot.digest);
    }
    assert.equal((await read(sample('4', '118'))).published, true);
    const fresh = await b.latest();
    assert.equal(fresh.snapshot.total, '11800');
    assert.equal(fresh.stale, false);
    assert.equal((await owner.query('SELECT * FROM r34.content')).length, 2);
    assert.equal((await owner.query("SELECT * FROM r34.capture WHERE state='LOST'")).length, 2);
    assert.equal((await owner.query("SELECT * FROM r34.capture WHERE state='FAILED'")).length, 5);
    const access = { company: 'A', book: scope.book, complete: true, customers: new Set(['local']) };
    const column = (minor) => ({ scope, revision: '1', balances: [{ customer: 'local', minor }] });
    const mapping = [
      { company: 'A', book: scope.book, stable: 'source-id', customer: 'local', revision: '1' },
    ];
    const compare = (latest, rights = access) =>
      compareBooks(rights, column('12000'), column('11000'), latest, mapping);
    assert.equal(compare(snapshot).rows[0].diffBC, '-500');
    assert.equal(compare(fresh).rows[0].diffBC, '-800');
    assert.throws(() => compare(fresh, { ...access, complete: false }), /完整核对/);
    for (const sql of [
      "UPDATE r34.capture SET snapshot='{}' WHERE state='COMPLETE'",
      'DELETE FROM r34.capture',
      "UPDATE r34.content SET lines='[]'",
      'TRUNCATE r34.capture',
    ]) {
      await assert.rejects(owner.query(sql), /禁止改写/);
    }
    await assert.rejects(apply('down'), /采集历史/);
    assert.equal((await b.latest()).snapshot.digest, fresh.snapshot.digest);
    assert.equal((await appDb.query("SELECT * FROM r3_trial WHERE module='34'")).length, 0);
    assert.equal((await appDb.query('SELECT 1 FROM r2_journal')).length, 0);
    console.log(
      'R34_CAPTURE=PASS lease=1 lost=denied runtime=denied stale=retained content=2 published=4 B-C=-500/-800 journal=0 down=guarded',
    );
  } finally {
    await peer.destroy();
    await owner.destroy();
  }
}
withDatabase(inspect, true, true, true, true, true).catch((e) => {
  console.error(
    'R34_CAPTURE_FAIL',
    e.code || e.name,
    e.message?.slice(0, 110),
    e.stack
      ?.split('\n')
      .filter((s) => s.includes('/r0/'))
      .slice(0, 4),
  );
  process.exitCode = 1;
});
