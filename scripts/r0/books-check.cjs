const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { collectSnapshot, refreshSnapshot, compareBooks } = require('../../apps/api/dist/r0/books-comparison');
const scope = {
  company: 'A',
  book: 'books',
  period: '2026-01',
  cutoff: '2026-01-31',
  currency: 'CNY',
  digits: 2,
};
const access = { company: 'A', book: 'books', complete: true, customers: new Set(['one', 'two']) };
const line = (id, amount, customer = 'S1') => ({ id, amount, customer, label: '同名客户' });
const mapping = (stable, customer) => ({ company: 'A', book: 'books', stable, customer, revision: '1' });
const links = [mapping('S1', 'one')];
const balances = (amount, revision = '1') => ({
  scope,
  revision,
  balances: [{ customer: 'one', minor: amount }],
});
function pages(terms, version, total, ...lines) {
  return {
    version,
    count: lines.length,
    total,
    pages: lines.map((row, i) => ({
      ...terms,
      page: i + 1,
      pages: lines.length,
      version,
      cursor: i ? 'cursor' + i : '',
      next: i + 1 === lines.length ? '' : 'cursor' + (i + 1),
      rows: [row],
    })),
  };
}
function check() {
  const source = pages(scope, '1', '115', line('a', '70'), line('b', '45'));
  const ok = refreshSnapshot(scope, source);
  const abc = (current = ok, b = balances('11000'), a = balances('12000'), maps = links, scope = access) =>
    compareBooks(scope, a, b, current, maps);
  const pair = (...args) => abc(...args).rows.map((r) => [r.diffAB, r.diffBC]);
  assert.deepEqual(pair(), [['1000', '-500']]);
  assert.deepEqual(pair(ok, balances('11500', '2')), [['500', '0']]);
  for (const mutate of [
    (v) => v.pages.pop(),
    (v) => v.count++,
    (v) => (v.pages[0].next = ''),
    (v) => (v.pages[1].next = 'repeat'),
    (v) => (v.pages[1].version = '2'),
    (v) => (v.pages[1].book = 'other'),
    (v) => (v.pages[0].period = '2026-02'),
    (v) => (v.pages[0].rows[0].amount = '70.000'),
    (v) => (v.pages[0].rows[0].customer = ''),
    (v) => (v.pages[0].rows[0].id = 'b'),
    (v) => (v.total = '116'),
    (v) => (v.pages[0].currency = 'EUR'),
  ]) {
    const bad = structuredClone(source);
    mutate(bad);
    assert.throws(() => collectSnapshot(scope, bad));
    const stale = refreshSnapshot(scope, bad, ok.snapshot);
    assert.equal(stale.stale, true);
    assert.equal(abc(stale).rows[0].C, '11500');
    assert.deepEqual(pair(stale), [[null, null]]);
  }
  const reorder = pages(scope, '1', '115', line('b', '45'), line('a', '70'));
  assert.equal(refreshSnapshot(scope, reorder, ok.snapshot).duplicate, true);
  const changed = pages(scope, '2', '118', line('a', '70'), line('b', '48'));
  const second = refreshSnapshot(
    scope,
    pages(scope, '2', '115', line('a', '70'), line('b', '45')),
    ok.snapshot,
  );
  assert.equal(second.duplicate, true);
  assert.equal(second.snapshot.version, '2');
  assert.equal(second.snapshot.content, ok.snapshot.content);
  assert.notEqual(second.snapshot.digest, ok.snapshot.digest);
  const conflict = refreshSnapshot(scope, changed, second.snapshot);
  assert.equal(conflict.stale, true);
  assert.equal(conflict.snapshot.total, '11500');
  assert.equal(refreshSnapshot(scope, source, second.snapshot).stale, true);
  assert.throws(() => abc({ ...ok, snapshot: { ...ok.snapshot, version: '2' } }));
  assert.throws(() => abc({ ...ok, snapshot: { ...ok.snapshot, total: '0' } }));
  const next = refreshSnapshot(scope, changed, ok.snapshot);
  assert.equal(next.snapshot.total, '11800');
  assert.deepEqual(pair(next, balances('11500')), [['500', '-300']]);
  assert.equal(
    refreshSnapshot(scope, pages(scope, '1', '118', line('a', '70'), line('b', '48')), ok.snapshot).stale,
    true,
  );
  assert.throws(() => refreshSnapshot({ ...scope, book: 'other' }, changed, ok.snapshot));
  assert.throws(() => abc({ ...ok, snapshot: { ...ok.snapshot, digest: 'invalid' } }));
  assert.throws(() => abc(ok, undefined, undefined, [...links, mapping('S2', 'one')]));
  assert.throws(() => abc(ok, undefined, undefined, links, { ...access, complete: false }));
  assert.throws(() => abc(ok, undefined, undefined, links, { ...access, customers: new Set() }));
  assert.throws(() => abc(ok, { ...balances('11000'), scope: { ...scope, company: 'B' } }));
  for (const patch of [
    { currency: 'EUR' },
    { cutoff: '2026-01-28' },
    { period: '2026-02', cutoff: '2026-02-28' },
  ])
    assert.deepEqual(pair(ok, { ...balances('11000'), scope: { ...scope, ...patch } }), [[null, null]]);
  const split = refreshSnapshot(scope, pages(scope, '3', '115', line('a', '60'), line('b', '55', 'S2')));
  assert.deepEqual(pair(split), [[null, null]]);
  assert.equal(abc(split).pending, 1);
  const two = abc(split, undefined, undefined, [...links, mapping('S2', 'two')]);
  assert.deepEqual(
    two.rows.map((r) => r.C),
    ['6000', '5500'],
  );
  assert.equal(two.rows[1].A, null);
  const zero = refreshSnapshot(scope, pages(scope, '4', '0', line('a', '0')));
  assert.equal(abc(zero).rows[0].C, '0');
  const empty = structuredClone(source);
  empty.count = 0;
  empty.total = '0';
  empty.pages = [{ ...empty.pages[0], pages: 1, next: '', rows: [] }];
  assert.equal(abc(refreshSnapshot(scope, empty)).rows[0].C, null);
  assert.equal(collectSnapshot(scope, pages(scope, '5', '-0.01', line('n', '-0.01'))).total, '-1');
  console.log(
    'R34_N25=PASS A=120 B=110 C=115 gaps=+10/-5 corrected=118 stale=115 duplicate=denied names=distinct missing=null zero=0 scope=denied',
  );
}

// This hook runs only from sales-check, using that harness's disposable data source.
async function salesProbe(db, company, customer, day) {
  check();
  await db.transaction('REPEATABLE READ', async (tx) => {
    await tx.query('SET TRANSACTION READ ONLY');
    const [{ transaction_read_only: mode }] = await tx.query('SHOW transaction_read_only');
    assert.equal(mode, 'on');
    const beforeAfter = async () =>
      createHash('sha256')
        .update(
          JSON.stringify(
            await tx.query(`SELECT to_jsonb(d) AS doc FROM r1_documents d WHERE company=$1 ORDER BY id`, [
              company,
            ]),
          ),
        )
        .digest('hex');
    const prior = await beforeAfter();
    const balances = await tx.query(
      `SELECT party AS customer,
      SUM(CASE WHEN debit='AR' THEN amount ELSE -amount END)::text AS minor
      FROM r2_journal WHERE company=$1 AND day<=$2 AND currency='CNY' AND (debit='AR' OR credit='AR') GROUP BY party`,
      [company, day],
    );
    assert.deepEqual(balances, [{ customer, minor: '600' }]);
    const terms = { ...scope, company, period: day.slice(0, 7), cutoff: day };
    const actual = { scope: terms, revision: 'D3-signed', balances };
    const trusted = { ...access, company, customers: new Set([customer]) };
    const sample = refreshSnapshot(
      terms,
      pages(terms, '1', '5.75', line('one', '2.00'), line('two', '3.75')),
    );
    const reviewed = { ...actual, revision: 'sample-approval', balances: [{ customer, minor: '550' }] };
    const result = compareBooks(trusted, actual, reviewed, sample, [{ ...mapping('S1', customer), company }]);
    assert.deepEqual(
      result.rows.map((r) => [r.diffAB, r.diffBC]),
      [['50', '-25']],
    );
    assert.equal(await beforeAfter(), prior);
    console.log(
      'R34_D3=PASS readonly=on actual_AR=600 synthetic_ledger=550 synthetic_source=575 deltas=50/-25 documents=unchanged',
    );
  });
}
if (require.main === module) check();
module.exports = { salesProbe };
