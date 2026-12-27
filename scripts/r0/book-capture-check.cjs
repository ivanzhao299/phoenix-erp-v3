const assert = require('node:assert/strict');
const { withDatabase } = require('./access-check.cjs');
const { connection } = require('../../apps/api/dist/r0/storage');
const {
  BookCapture1798138800000,
} = require('../../apps/api/dist/database/migrations/r0/1798138800000-BookCapture');
const {
  BookAccess1798142400000,
} = require('../../apps/api/dist/database/migrations/r0/1798142400000-BookAccess');
const { captureWorker } = require('../../apps/api/dist/r0/book-capture');
const { compareBooks, collectSnapshot, ledgerBasis } = require('../../apps/api/dist/r0/books-comparison');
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
async function inspect({ args, appDb, reader }) {
  const owner = await connection(args, true).initialize();
  const clients = [];
  async function open(login) {
    const db = await reader(login);
    clients.push(db);
    return db;
  }
  try {
    const migration = new BookCapture1798138800000();
    const apply = (method) => owner.transaction((tx) => migration[method](tx.queryRunner));
    await apply('up');
    const permissions = new BookAccess1798142400000();
    const configure = (method) => owner.transaction((tx) => permissions[method](tx.queryRunner));
    await configure('up');
    await configure('down');
    await apply('down');
    await apply('up');
    await configure('up');
    const bind = (name, company) =>
      owner.query(
        "INSERT INTO r34.reader(principal,login,company,book) SELECT oid,rolname,$2,'book-1' FROM pg_roles WHERE rolname=$1",
        [name, company],
      );
    await owner.query('GRANT CONNECT ON DATABASE phoenix_r0_preview TO book_one,book_two,book_three,book_member');
    await owner.query('GRANT USAGE ON SCHEMA r34 TO book_one,book_two,book_three,book_member');
    const first = await open('book_one');
    const peer = await open('book_one');
    const other = await open('book_two');
    const same = await open('book_three');
    const a = captureWorker(first, scope);
    const b = captureWorker(peer, scope);
    const denied = { code: '42501' };
    await assert.rejects(a.latest(), denied);
    await owner.query(`GRANT EXECUTE ON FUNCTION r34.acquire(jsonb,integer), r34.latest(jsonb),
      r34.finish(jsonb,uuid,jsonb,jsonb,jsonb) TO book_one,book_two,book_three,book_member`);
    await assert.rejects(a.latest(), denied);
    await bind('book_one', 'A');
    await bind('book_two', 'B');
    await bind('book_three', 'A');
    await bind('book_member', 'A');
    await assert.rejects(captureWorker(await open('book_member'), scope).latest(), denied);
    await assert.rejects(first.query('SET ROLE installer'), denied);
    await assert.rejects(first.query('SET ROLE book_two'), denied);
    await owner.query('GRANT SELECT ON r34.reader TO book_one');
    await assert.rejects(a.latest(), denied);
    await owner.query('REVOKE SELECT ON r34.reader FROM book_one');
    await owner.query('GRANT EXECUTE ON FUNCTION r34.latest(jsonb) TO book_one WITH GRANT OPTION');
    await assert.rejects(a.latest(), denied);
    await owner.query('REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION r34.latest(jsonb) FROM book_one');
    await owner.query('GRANT CREATE ON DATABASE phoenix_r0_preview TO book_three');
    await same.query('CREATE SCHEMA book_fixture');
    await owner.query('REVOKE CREATE ON DATABASE phoenix_r0_preview FROM book_three');
    await same.query('REVOKE ALL ON SCHEMA book_fixture FROM book_three');
    await assert.rejects(captureWorker(same, scope).latest(), denied);
    await same.query('DROP SCHEMA book_fixture RESTRICT');
    assert.equal(await captureWorker(same, scope).latest(), undefined);
    await assert.rejects(owner.query("UPDATE r34.reader SET company='B' WHERE login='book_one'"), /禁止改写/);
    await assert.rejects(configure('down'), /绑定/);
    await assert.rejects(captureWorker(owner, scope).latest(), denied);
    await assert.rejects(captureWorker(appDb, scope).acquire(30), denied);
    await assert.rejects(first.query('SELECT r34.reader_id($1)', [scope]), denied);
    await assert.rejects(first.query('SELECT 1 FROM public.r2_journal'), denied);
    await assert.rejects(first.query('SELECT r34.acquire($1,901)', [scope]), /期限/);
    await assert.rejects(first.query('SELECT r34.acquire($1,30)', [{ ...scope, company: ['A'] }]), denied);
    await assert.rejects(first.query('SELECT r34.acquire($1,30)', [{ ...scope, extra: 'x' }]), /口径/);
    for (const changed of [{ company: 'B' }, { book: 'book-2' }]) {
      const foreign = captureWorker(first, { ...scope, ...changed });
      await assert.rejects(foreign.acquire(60), denied);
      await assert.rejects(foreign.latest(), denied);
    }
    for (const sql of [
      'SELECT * FROM r34.capture',
      'SELECT * FROM r34.content',
      'SELECT * FROM r34.holder',
      'SELECT * FROM r34.reader',
      'INSERT INTO r34.reader DEFAULT VALUES',
      'UPDATE r34.reader SET company=company',
      'DELETE FROM r34.holder',
      'UPDATE r34.capture SET state=state',
      'DELETE FROM r34.content',
      'INSERT INTO r34.capture DEFAULT VALUES',
    ]) {
      await assert.rejects(appDb.query(sql), denied);
      await assert.rejects(first.query(sql), denied);
    }
    const read = async (data) => a.finish(await a.acquire(60), data);
    const [x, y] = await Promise.allSettled([a.acquire(1), b.acquire(1)]);
    const wins = [x, y].filter((r) => r.status === 'fulfilled');
    assert.equal(wins.length, 1);
    assert.match([x, y].find((r) => r.status === 'rejected').reason.message, /已有读取/);
    const run = wins[0].value;
    await assert.rejects(captureWorker(peer, { ...scope, currency: 'USD' }).acquire(60), /已有读取/);
    const cross = captureWorker(other, { ...scope, company: 'B' });
    await assert.rejects(cross.finish(run, sample('1')), /失效/);
    await cross.finish(await cross.acquire(60), sample('1'));
    assert.equal(await cross.latest(), undefined);
    await owner.query('SELECT pg_sleep(1.05)');
    const next = await a.acquire(2);
    await assert.rejects(b.finish(run, sample('99')), /失效/);
    await assert.rejects(captureWorker(same, scope).finish(next, sample('1')), /失效/);
    const [{ binding }] = await owner.query("SELECT binding FROM r34.reader WHERE login='book_one'");
    await owner.query("DELETE FROM r34.reader WHERE login='book_one'");
    await assert.rejects(a.latest(), denied);
    await assert.rejects(b.finish(next, sample('1')), denied);
    await assert.rejects(first.query('SELECT r34.finish($1,$2,NULL,NULL,NULL)', [scope, next]), denied);
    await owner.query(
      "INSERT INTO r34.reader SELECT oid,rolname,'A','book-1',$1 FROM pg_roles WHERE rolname='book_one'",
      [binding],
    );
    const [regranted] = await owner.query("SELECT binding FROM r34.reader WHERE login='book_one'");
    assert.notEqual(regranted.binding, binding);
    await assert.rejects(b.finish(next, sample('1')), /失效/);
    await owner.query('SELECT pg_sleep(2.05)');
    const replacement = await a.acquire(60);
    assert.equal((await b.finish(replacement, sample('1'))).published, true);
    await assert.rejects(a.finish(replacement, sample('2')), /失效/);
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
    const pending = await a.acquire(60);
    const [{ snapshot: head, manifest }] = await owner.query(
      "SELECT snapshot,manifest FROM r34.capture WHERE state='COMPLETE' ORDER BY seq DESC LIMIT 1",
    );
    const raw = (h, rows, pages = manifest) =>
      first.query('SELECT r34.finish($1,$2,$3,$4,$5)', [
        scope, pending, h, JSON.stringify(rows), JSON.stringify(pages),
      ]);
    const lines = snapshot.snapshot.rows;
    await assert.rejects(raw({ ...head, scope: { ...scope, company: 'B' } }, lines), /口径/);
    await assert.rejects(raw({ ...head, total: '0' }, lines), /控制合计/);
    await assert.rejects(raw({ ...head, content: 'a'.repeat(64) }, lines), /摘要/);
    await assert.rejects(raw(head, [{ ...lines[0], label: '替换' }]), /摘要/);
    await assert.rejects(raw(head, lines, [{ ...manifest[0], count: 2 }]), /清单/);
    const [{ old }] = await owner.query(
      "SELECT snapshot AS old FROM r34.capture WHERE state='COMPLETE' ORDER BY seq LIMIT 1",
    );
    await assert.rejects(raw(old, lines), /倒退/);
    assert.equal((await a.finish(pending, sample('4', '118'))).published, true);
    const fresh = await b.latest();
    assert.equal(fresh.snapshot.total, '11800');
    assert.equal(fresh.stale, false);
    assert.equal((await owner.query('SELECT * FROM r34.content')).length, 2);
    assert.equal((await owner.query("SELECT * FROM r34.capture WHERE state='LOST'")).length, 3);
    assert.equal((await owner.query("SELECT * FROM r34.capture WHERE state='FAILED'")).length, 5);
    assert.equal((await owner.query("SELECT * FROM r34.capture WHERE state='COMPLETE'")).length, 4);
    // Check compact JSON parity with an empty page, multi-page data, special characters and a credit.
    const december = { ...scope, period: '2025-12', cutoff: '2025-12-31' };
    const historic = captureWorker(first, december);
    const page = { ...sample('1').pages[0], ...december, rows: [] };
    const empty = { version: '1', total: '0', count: 0, pages: [page] };
    assert.equal((await historic.finish(await historic.acquire(60), empty)).published, true);
    assert.deepEqual((await historic.latest()).snapshot.rows, []);
    const pages = [
      { ...page, version: '2', pages: 2, next: 'b',
        rows: [{ id: '2', customer: '源', label: 'A "🐔" B', amount: '1.25' }] },
      { ...page, version: '2', pages: 2, page: 2, cursor: 'b',
        rows: [{ id: '1', customer: '源', label: '抵扣', amount: '-1.35' }] },
    ];
    assert.equal((await historic.finish(await historic.acquire(60), {
      version: '2', total: '-0.10', count: 2, pages,
    })).published, true);
    assert.equal((await historic.latest()).snapshot.total, '-10');
    assert.equal((await a.latest()).snapshot.digest, fresh.snapshot.digest);
    const access = { company: 'A', book: scope.book, complete: true, asOf:300, customers: new Set(['local']) };
    const column = (minor) => ({ scope, revision: '1', balances: [{ customer: 'local', minor }] });
    const mapping = [
      { company: 'A', book: scope.book, stable: 'source-id', customer: 'local', revision: '1',
        since:'2025-01-01',status:'APPROVED',approvedAt:100,maker:'mapper',reviewer:'checker',proof:'mapping-proof' },
    ];
    const ledger = { revision:'approval-1',approvedAt:200,status:'APPROVED',collector:'reader',reviewer:'finance',
      source: collectSnapshot(scope,sample('2','110')), mappings:mapping };
    ledger.receipt = {id:'reviewed-1',basis:ledgerBasis(ledger)};
    const compare = (latest, rights = access) =>
      compareBooks(rights, column('12000'), ledger, latest, mapping);
    assert.equal(compare(snapshot).rows[0].diffBC, '-500');
    assert.equal(compare(fresh).rows[0].diffBC, '-800');
    assert.throws(() => compare(fresh, { ...access, complete: false }), /完整核对/);
    for (const sql of [
      "UPDATE r34.capture SET snapshot='{}' WHERE state='COMPLETE'",
      'DELETE FROM r34.capture',
      "UPDATE r34.content SET lines='[]'",
      'UPDATE r34.holder SET login=login',
      'DELETE FROM r34.holder',
      'TRUNCATE r34.capture,r34.holder',
    ]) {
      await assert.rejects(owner.query(sql), /禁止改写/);
    }
    await assert.rejects(configure('down'), /采集历史/);
    await assert.rejects(apply('down'), /采集历史/);
    await assert.rejects(captureWorker(other, scope).latest(), denied);
    assert.equal(await cross.latest(), undefined);
    assert.equal((await b.latest()).snapshot.digest, fresh.snapshot.digest);
    assert.equal((await appDb.query("SELECT * FROM r3_trial WHERE module='34'")).length, 0);
    assert.equal((await appDb.query('SELECT 1 FROM r2_journal')).length, 0);
    console.log(
      'R34_CAPTURE=PASS scoped=3 revoked=denied forged=denied lease=1 lost=denied runtime=denied stale=retained jan_content=2 jan_published=4 dec_empty_credit=verified B-C=-500/-800 journal=0 down=guarded',
    );
  } finally {
    for (const client of clients) await client.destroy();
    await owner.destroy();
  }
}
withDatabase(inspect, true, true, true, true, true, true).catch((e) => {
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
