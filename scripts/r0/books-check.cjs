const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { collectSnapshot, refreshSnapshot, compareBooks, ledgerBasis } = require('../../apps/api/dist/r0/books-comparison');
const scope = {
  company: 'A',
  book: 'books',
  period: '2026-01',
  cutoff: '2026-01-31',
  currency: 'CNY',
  digits: 2,
};
const access = { company: 'A', book: 'books', complete: true, asOf: 300, customers: new Set(['one', 'two']) };
const line = (id, amount, customer = 'S1') => ({ id, amount, customer, label: '同名客户' });
const mapping = (stable, customer) => ({
  company: 'A', book: 'books', stable, customer, revision: '1', status:'APPROVED',
  since:'2025-01-01', maker:'mapper', reviewer:'checker', approvedAt:100, proof:'document',
});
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
function reviewed(source, mappings, revision = '1', reviewer = 'finance') {
  const basis = { source, mappings, revision, status:'APPROVED', collector:'reader', reviewer, approvedAt:200 };
  return { ...basis, receipt:{ id:'receipt-'+revision, basis:ledgerBasis(basis) } };
}
function check() {
  const source = pages(scope, '10', '115', line('a', '70'), line('b', '45'));
  const ok = refreshSnapshot(scope, source);
  const abc = (current = ok, b = balances('11000'), a = balances('12000'), maps = links, scope = access) =>
    compareBooks(scope, a, approved(b), current, maps);
  function approved(col) {
    const minor = BigInt(col.balances[0].minor);
    const absolute = minor < 0n ? -minor : minor;
    const value = (minor < 0n ? '-' : '') + String(absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0');
    return reviewed(collectSnapshot(col.scope, pages(col.scope, '1', value, line('historical', value))),links,col.revision);
  }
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
  const reorder = pages(scope, '10', '115', line('b', '45'), line('a', '70'));
  assert.equal(refreshSnapshot(scope, reorder, ok.snapshot).duplicate, true);
  const changed = pages(scope, '20', '118', line('a', '70'), line('b', '48'));
  const second = refreshSnapshot(
    scope,
    pages(scope, '20', '115', line('a', '70'), line('b', '45')),
    ok.snapshot,
  );
  assert.equal(second.duplicate, true);
  assert.equal(second.snapshot.version, '20');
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
    refreshSnapshot(scope, pages(scope, '10', '118', line('a', '70'), line('b', '48')), ok.snapshot).stale,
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
  const split = refreshSnapshot(scope, pages(scope, '30', '115', line('a', '60'), line('b', '55', 'S2')));
  assert.deepEqual(pair(split), [[null, null]]);
  assert.equal(abc(split).pending, 1);
  const remapped = abc(split, balances('5500'), balances('5500'), [mapping('S1','two'),mapping('S2','one')]);
  assert.equal(remapped.rows[0].diffBC, null, 'stable customer changed: a zero gap is misleading');
  assert.equal(remapped.rows[0].reason,'客户映射已变化，须复核');
  assert.deepEqual(remapped.rows[0].ledgerMapping,{stable:'S1',revision:'1'});
  assert.deepEqual(remapped.rows[0].latestMapping,{stable:'S2',revision:'1'});
  assert.deepEqual(remapped.rows.map(r=>r.C),['5500','6000']);
  assert.equal(remapped.rows[0].B,'5500');
  const pinned=reviewed(ok.snapshot,links);
  const checkEdition=(ledger,latest=next,maps=links)=>compareBooks(access,balances('12000'),ledger,latest,maps);
  const revised=checkEdition(pinned);
  assert.equal(revised.rows[0].diffBC,'-300');
  assert.equal(revised.ledgerSourceVersion,'10');
  assert.equal(revised.sourceVersion,'20');
  assert.equal(revised.ledgerDigest,ok.snapshot.digest);
  assert.equal(checkEdition(pinned,second).rows[0].diffBC,'0');
  assert.equal(checkEdition(pinned,ok).rows[0].diffBC,'0');
  assert.equal(checkEdition(undefined).rows[0].B,null);
  assert.throws(()=>checkEdition({...pinned,status:'REVOKED'}),/撤销/);
  assert.throws(()=>checkEdition({...pinned,reviewer:'reader'}),/分离/);
  assert.throws(()=>checkEdition(reviewed(ok.snapshot,links,'1','mapper')),/分离/);
  assert.throws(()=>checkEdition(reviewed(ok.snapshot,[])),/不完整/);
  assert.throws(()=>checkEdition({...pinned,receipt:undefined}));
  assert.throws(()=>checkEdition({...pinned,approvedAt:301}),/时刻/);
  assert.throws(()=>checkEdition({...pinned,mappings:[{...links[0],revision:'9'}]}),/依据/);
  assert.throws(()=>checkEdition(reviewed(ok.snapshot,[{...links[0],approvedAt:201}])),/时刻/);
  assert.throws(()=>checkEdition({...pinned,source:next.snapshot}),/依据/);
  assert.throws(()=>checkEdition({...pinned,source:{...ok.snapshot,total:'0'}}),/摘要/);
  assert.throws(()=>checkEdition(reviewed(next.snapshot,links),ok),/版本/);
  assert.throws(()=>checkEdition(reviewed(second.snapshot,links)),/版本/);
  const relink = patch => [{...links[0],...patch}];
  for(const patch of [{since:'2026-02-01'},{until:scope.cutoff},{status:'PENDING'}]) {
    const held=checkEdition(pinned,next,relink(patch));
    assert.equal(held.pending, next.snapshot.rows.length);
    assert.equal(held.rows[0].diffBC,null);
  }
  for(const patch of [{status:'RETIRED'},{since:'2026-02-30'},{since:scope.cutoff,until:scope.cutoff},
    {company:'B'},{book:'foreign'},{approvedAt:301},{reviewer:'mapper'},{proof:''},{customer:'not-granted'}])
    assert.throws(()=>checkEdition(pinned,next,relink(patch)));
  const historical=relink({status:'RETIRED',until:'2026-02-01'});
  const future=relink({since:'2026-02-01',customer:'two',revision:'2'});
  const sameParty=relink({since:scope.cutoff,revision:'3'});
  assert.equal(checkEdition(pinned,next,[...historical,...future]).rows[0].diffBC,'-300');
  assert.equal(checkEdition(pinned,next,sameParty).rows[0].latestMapping.revision,'3');
  assert.throws(()=>checkEdition(pinned,next,[...historical,...sameParty]),/一对一/);
  console.log('R34_MAPPING=PASS changed=held corrected=-300 duplicate=0 cutoff=exclusive historical=retained independent=verified');
  const two = abc(split, undefined, undefined, [...links, mapping('S2', 'two')]);
  assert.deepEqual(
    two.rows.map((r) => r.C),
    ['6000', '5500'],
  );
  assert.equal(two.rows[1].A, null);
  const credit = refreshSnapshot(scope, pages(scope, '38', '-1.50', line('a', '-1.50')));
  assert.deepEqual(pair(credit, balances('-50'), balances('-200')), [['-150', '100']]);
  assert.deepEqual(pair(credit, balances('-150'), balances('-150')), [['0', '0']]);
  const wrongTotal = { ...ok.snapshot, total:'12000' };
  wrongTotal.digest = createHash('sha256')
    .update(JSON.stringify([wrongTotal.version,wrongTotal.content,wrongTotal.total])).digest('hex');
  assert.throws(() => checkEdition(reviewed(wrongTotal,links)), /摘要/);
  assert.throws(() => checkEdition(pinned,{...next,snapshot:wrongTotal}), /摘要/);
  console.log('R34_CREDIT=PASS negative=-150/100 equal=0 rebuilt-mismatch=denied');
  const zero = refreshSnapshot(scope, pages(scope, '40', '0', line('a', '0')));
  assert.equal(abc(zero).rows[0].C, '0');
  const empty = structuredClone(source);
  empty.count = 0;
  empty.total = '0';
  empty.pages = [{ ...empty.pages[0], pages: 1, next: '', rows: [] }];
  assert.equal(abc(refreshSnapshot(scope, empty)).rows[0].C, null);
  assert.equal(collectSnapshot(scope, pages(scope, '50', '-0.01', line('n', '-0.01'))).total, '-1');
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
      pages(terms, '2', '5.75', line('one', '2.00'), line('two', '3.75')),
    );
    const mappings = [{ ...mapping('S1',customer),company }];
    const approvedSource = collectSnapshot(terms,pages(terms,'1','5.50',line('old','5.50')));
    const result = compareBooks(trusted,actual,reviewed(approvedSource,mappings,'sample-approval'),sample,mappings);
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
