const assert = require('node:assert/strict');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial } = require('../../apps/api/dist/r0/trials');
const {
  convertMinor,
  direct,
  lockAmount,
  quoteTime,
  validateQuote,
  settle,
} = require('../../apps/api/dist/r0/fx-rates');
function verify() {
  const { previewBoundary } = require('../../apps/api/dist/r0/fx-preview');
  assert.equal(previewBoundary('America/New_York','2026-03').markAt,'2026-04-01T03:59:59.999Z');
  assert.equal(previewBoundary('America/New_York','2026-11').reverseAt,'2026-12-01T05:00:00.000Z');
  assert.equal(previewBoundary('Asia/Vientiane','2026-12').nextPeriod,'2027-01');
  assert.equal(previewBoundary('UTC','2024-02').markAt,'2024-02-29T23:59:59.999Z');
  assert.throws(()=>previewBoundary('UTC','2026-13'),/年月/);
  const from = '2026-01-01T00:00:00Z',
    until = '2026-02-01T00:00:00Z';
  const d = { company: 'A', fromCurrency: 'USD', currency: 'CNY', use: '交易' };
  const a = { ...d, id: 'a', version: 2, rate: '7.00', from, until };
  const b = { ...a, id: 'b', rate: '7.10', from: until, until: '2026-03-01T00:00:00Z' };
  const rows = [a, b, { ...a, id: 'c', company: 'B', rate: '6.11' }];
  assert.equal(direct(rows, d, '2026-02-01T06:59:59+07:00').id, 'a');
  assert.equal(direct(rows, d, until).id, 'b');
  assert.equal(direct(rows, { ...d, company: 'B' }, from).id, 'c');
  assert.equal(direct(rows, { ...d, fromCurrency: 'CNY' }, from).rate, '1');
  for (const p of [{ company: 'C' }, { use: '收付' }, { currency: 'USD', fromCurrency: 'CNY' }])
    assert.throws(() => direct(rows, { ...d, ...p }, from));
  assert.throws(() => quoteTime('2026-02-30T00:00Z'));
  assert.throws(() => direct(rows, d, b.until));
  assert.throws(() => direct([...rows, a], d, from));
  assert.throws(() => validateQuote(a, rows));
  validateQuote(b, [a]);
  assert.equal(convertMinor(1n, 3, 2, '5'), 1n);
  assert.equal(convertMinor(1n, 0, 3, '0.0005000000'), 1n);
  assert.equal(convertMinor(9007199254740993n, 2, 2, '1'), 9007199254740993n);
  for (const rate of ['1e3', '0', '1.00000000001', '-2']) assert.throws(() => convertMinor(1n, 0, 2, rate));
  assert.throws(() => convertMinor(10n ** 27n, 0, 3, '100'));
  const orig = lockAmount(rows, d, from, 10000n, 2, 2);
  assert.equal(orig.local, 70000n);
  for (const patch of [{ version: 3 }, { rate: '7.01' }, { id: 'other' }])
    assert.throws(() => lockAmount(rows, d, from, 10000n, 2, 2, { ...orig, ...patch }));
  for (const side of ['AR', 'AP']) {
    const sign = side === 'AR' ? 1n : -1n;
    const paid = convertMinor(6000n, 2, 2, '7.10');
    const partial = settle(side, orig.raw, orig.local, 0n, 6000n, paid);
    assert.equal(partial.gain, sign * 600n);
    const mark = convertMinor(partial.remaining, 2, 2, '7.20') - partial.carrying;
    assert.equal(mark, 800n);
    const last = convertMinor(4000n, 2, 2, '7.30');
    const full = settle(side, orig.raw, orig.local, 6000n, 4000n, last);
    assert.equal(full.carrying, 0n);
    assert.equal(full.remaining, 0n);
    assert.equal(paid + last, 71800n);
    assert.equal(partial.gain + full.gain, sign * 1800n);
  }
  assert.equal(settle('AR', 3n, 100n, 1n, 1n, 34n).released, 34n);
  assert.throws(() => settle('AP', 3n, 100n, 1n, 3n, 100n));
  console.log(
    'R33_RATE=PASS exact=0,2,3 UTC=half-open stale=denied N24=718/18 AR=+18 AP=-18 calculation-only',
  );
}
async function check(ctx, f) {
  const { seed, member, upload, op, ref, call, proof, warehouse, peer } = f;
  const { args, appDb } = ctx;
  const rate = {
    warehouse,
    task: 'quote',
    from: '2026-01-01T00:00:00Z',
    until: '2026-02-01T00:00:00Z',
    rate: '7.01',
    provider: 'sample',
    timezone: 'UTC',
    use: '交易',
    proof,
  };
  const maker = await member('maker33', 'fx,fxReview,attachment');
  const lead = await member('lead33', 'fxReview,attachment');
  const other = await member('other33', 'fxReview,attachment');
  const outsider = await member('other-dept33', 'financeView,attachment');
  const open = (a) => call(a, 'fxBoard', { warehouse });
  await assert.rejects(open(maker));
  await configureTrial(args, '33', true);
  const unitId = await seed('fxUnit', { currency: 'USD', digits: '2' });
  async function settlementPreview() {
    const spans = [
      ['交易','7.00','04','06'], ['收付','7.10','04','05'],
      ['期末','7.20','04','05'], ['收付','7.30','05','06'],
    ];
    async function prepare(unitId) {
    const prices = [];
    for (const [use, value, from, until] of spans) {
      const d = await op(maker,'fx',{...rate,unitId,use,rate:value,file:await upload(maker,warehouse),
        from:'2026-'+from+'-01T00:00:00Z',until:'2026-'+until+'-01T00:00:00Z'});
      const approved = await op(lead,'fx',{...ref(d),task:'approveQuote',warehouse,proof},peer);
      prices.push({...ref(approved),rate:value});
    }
    return prices;
    }
    const prices = await prepare(unitId);
    const data = {warehouse,unitId,preview:'settlement',prices,principal:'100',firstAmount:'60',
      initialAt:'2026-04-01T00:00:00Z', firstAt:'2026-04-10T00:00:00Z',
      period:'2026-04', markAt:'2026-04-30T16:59:59.999Z',lastAt:'2026-05-01T00:00:00Z'};
    const preview = (patch={}, user=lead) => call(user,'fxBoard',{...data,...patch});
    const counts = () => appDb.query('SELECT (SELECT count(*) FROM r1_documents) AS docs,(SELECT count(*) FROM r2_journal) AS entries');
    const secondary=await seed('warehouse',{station:f.station,purpose:'成品'});
    const before = await counts();
    await assert.rejects(preview({period:'2026-04',markAt:'2026-04-11T00:00:00Z',
      lastAt:'2026-04-12T00:00:00Z',prices:[...prices.slice(0,3),prices[1]]}),/期末/);
    const boundary = await call(lead,'fxBoard',{warehouse,preview:'boundary',period:data.period});
    assert.equal(boundary.markAt,data.markAt);
    assert.equal(boundary.reverseAt,'2026-04-30T17:00:00.000Z');
    await assert.rejects(preview({lastAt:data.markAt}), /次期/);
    await assert.rejects(preview({period:'2026-03'}), /期末/);
    await assert.rejects(preview({initialAt:'2026-03-31T16:59:59Z'}),/所选期间/);
    await assert.rejects(preview({firstAt:data.markAt}),/依次/);
    await assert.rejects(call(outsider,'fxBoard',{warehouse,preview:'boundary',period:data.period}), /权限/);
    const {preview:r}=await preview();
    assert.deepEqual(r.boundary,boundary);
    assert.equal(r.stages[2].at,data.markAt);
    assert.deepEqual((await preview({warehouse:secondary})).preview,r);
    const desk=await call(lead,'fxBoard',{warehouse:secondary});
    assert.equal(desk.rows.length,0);
    assert.ok(desk.prices.every(p=>!p.file&&!p.provider));
    assert.equal(r.paid,'71800');
    const early = { at:'2026-04-20T00:00:00Z', amount:'10', price:prices[1] };
    const later = { at:boundary.reverseAt, amount:'5', price:prices[1] };
    const {preview:many} = await preview({installments:[early,later]});
    assert.deepEqual(many.stages.map(s => s.raw),['10000','6000','1000','3000','500','2500']);
    assert.deepEqual(many.stages.map(s => s.carrying),['70000','28000','21000','21000','17500','0']);
    assert.deepEqual(many.stages.map(s => s.released),['0','42000','7000','0','3500','17500']);
    assert.deepEqual(many.stages.map(s => s.gain),['0','600','100','0','50','750']);
    assert.deepEqual(many.stages.map(s => s.payableGain),['0','-600','-100','0','-50','-750']);
    assert.equal(many.receivable.mark,'600');
    assert.equal(many.receivable.reverse,'-600');
    assert.equal(many.paid,'71500');
    assert.equal(many.receivable.realized,'1500');
    assert.equal(many.payable.realized,'-1500');
    const next = { ...later, at:'2026-05-01T00:00:00Z', price:prices[3] };
    const revised = { lastAt:'2026-05-02T00:00:00Z', installments:[later,next] };
    const {preview:switched} = await preview(revised);
    assert.deepEqual(switched.stages.slice(-3).map(s=>s.id),[prices[1].id,prices[3].id,prices[3].id]);
    assert.equal(switched.paid,'71700');
    await assert.rejects(preview({...revised,installments:[later,{...next,price:prices[1]}]}),/版本/);
    for (const installments of [
      null,{},[null],[early,early],[later,early],[{...early,at:data.markAt}],
      [{...early,at:data.lastAt}],[{...early,amount:'40'}],[{...early,amount:'0'}],
      [{...early,price:null}],[{...early,price:prices[3]}],[{...early,amount:'1.001'}],
      [{...early,price:{...early.price,version:99}}],Array(31).fill(early),
    ]) await assert.rejects(preview({installments}));
    console.log('R33_INSTALLMENTS=PASS before=10 after=5 balance=25 mark=6 reverse=-6 AR=15 AP=-15 invalid=14');
    assert.deepEqual(r.stages.map(s => s.local),['70000','42600','28800','29200']);
    assert.deepEqual(r.receivable,{first:'600',mark:'800',reverse:'-800',last:'1200',realized:'1800',remaining:'0',carrying:'0'});
    assert.deepEqual(r.payable,{first:'-600',mark:'-800',reverse:'800',last:'-1200',realized:'-1800',remaining:'0',carrying:'0'});
    for(const change of [{rate:'7.01'},{version:99},{id:prices[2].id}])
      await assert.rejects(preview({prices:[{...prices[0],...change},...prices.slice(1)]}),/版本/);
    await assert.rejects(preview({firstAmount:'100'}),/首次收付/);
    await assert.rejects(preview({firstAmount:'0.001'}),/精度/);
    await assert.rejects(preview({markAt:data.firstAt}),/期末/);
    await assert.rejects(preview({lastAt:'2026-06-01T00:00:00Z'}),/次期/);
    await assert.rejects(preview({},outsider),/权限/);
    assert.deepEqual(await counts(),before);
    if (process.argv.includes('--preview') || process.argv.includes('--browser')) {
      // Test-only precision fixtures; the selection comes from the approved FX unit.
      for (const [currency,digits] of [['LAK','0'],['THB','3']]) {
        const unitId=await seed('fxUnit',{currency,digits});
        const other={unitId, prices:await prepare(unitId)};
        const {preview:alt}=await preview(other);
        assert.equal(alt.fromDigits,Number(digits));
        assert.deepEqual(alt.receivable,r.receivable);
        await assert.rejects(preview({...other,firstAmount:digits==='0'?'60.1':'60.0001'}),/精度/);
        if (digits==='3') {
          const {preview:rounded} = await preview({...other,principal:'1.005',firstAmount:'0.001'});
          assert.equal(rounded.stages[0].local,'704');
          assert.equal(rounded.receivable.carrying,'0');
          const {preview:tail}=await preview({...other,principal:'1.005',firstAmount:'0.335',
            installments:[{...early,price:other.prices[1],amount:'0.335'}]});
          assert.deepEqual(tail.stages.map(s => s.released),['0','235','234','0','235']);
          assert.equal(tail.receivable.carrying,'0');
          assert.equal(BigInt(tail.paid)-704n,BigInt(tail.receivable.realized));
          console.log('R33_THIRDS=PASS raw=1005 carried=704 released=235+234+235 tail=0');
        }
      }
    }
    console.log('R33_N24=PASS approved=4 AR=+18 AP=-18 mark=8 reverse=-8 paid=718 stale=denied journal_delta=0');
    return data;
  }
  if (process.argv.includes('--browser')) {
    const sharp = require('../../apps/api/node_modules/sharp');
    return require('./trial-browser.cjs').browserTrial(
      ctx,
      f,
      '外币直接报价',
      'fx,attachment',
      async ({ page, button, submit, signIn }) => {
        await page.getByLabel('报价仓库').selectOption(warehouse);
        await button('交易报价').click();
        await page.getByRole('combobox', { name: '外币及精度' }).selectOption(unitId);
        for (const k of ['from', 'until', 'provider', 'rate', 'timezone'])
          await page.locator('input[name=' + k + ']').fill(rate[k]);
        const buffer = await sharp({ create: { width: 4, height: 5, channels: 3, background: 'purple' } })
          .png()
          .toBuffer();
        await page
          .locator('input[type=file]')
          .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer });
        await submit('交易报价');
        await page.getByText('待复核', { exact: true }).first().waitFor();
        assert.equal(await button('核准报价').count(), 0);
        const reader = await signIn('review33', 'fxReview,attachment');
        await reader.page.getByLabel('报价仓库').selectOption(warehouse);
        await reader.button('核准报价').click();
        await reader.submit('核准报价');
        await reader.page.getByText('已失效', { exact: true }).waitFor();
        await button('刷新业务').click();
        await button('申请替代').click();
        await page.getByLabel('替代汇率').fill('7.15');
        await page.getByLabel('替代报价来源').fill('更正报价');
        const revised = await sharp({ create: { width: 6, height: 5, channels: 3, background: 'orange' } })
          .png()
          .toBuffer();
        await page
          .locator('input[type=file]')
          .setInputFiles({ name: 'replacement.png', mimeType: 'image/png', buffer: revised });
        await submit('申请替代');
        await reader.button('刷新业务').click();
        await reader.button('核准报价').click();
        await reader.submit('核准报价');
        await reader.page.getByText('已替代', { exact: true }).first().waitFor();
        await button('刷新业务').click();
        await page.getByText('替代原报价', { exact: false }).first().waitFor();
        const preview=await settlementPreview();
        await button('刷新业务').click();
        await page.getByText('分次收付与汇差试算',{exact:true}).click();
        await page.getByLabel('试算原币').selectOption(unitId);
        await page.getByLabel('公司重估期间').fill(preview.period);
        for(const name of ['principal','firstAmount','initialAt','firstAt','lastAt'])
          await page.locator('input[name='+name+']').fill(preview[name].replace(/:00Z$/,'').replace(/Z$/,''));
        await button('按核准报价试算').click();
        await page.getByText('累计收付折合 718.00 CNY').waitFor();
        await page.getByText(/应付累计已实现损益 -18.00/).waitFor();
        await page.getByText(/期末（Asia\/Vientiane）2026-04-30T16:59:59.999Z/).waitFor();
        await page.getByText(/2026-05 转回时刻 2026-04-30T17:00:00.000Z/).waitFor();
        await button('增加中间收付').click();
        await page.getByLabel('中间收付原额').fill('10');
        await page.getByLabel('中间收付时刻（UTC）').fill('2026-04-20T00:00');
        await button('按核准报价试算').click();
        await page.getByText('累计收付折合 716.00 CNY').waitFor();
        await page.getByText(/冲销账面 70.00 · 应收损益 1.00 · 应付损益 -1.00 · 未结原币 30.00/).waitFor();
        await page.getByText(/重估前账面 210.00 · 重估后账面 216.00/).waitFor();
        await button('移除末笔中间收付').click();
        await page.getByText('累计收付折合 716.00 CNY').waitFor({state:'detached'});
        console.log('R33_INSTALLMENTS_BROWSER=PASS three=716 partial=70 remaining=30 mark=6');
        await page.getByLabel('尾款时刻（UTC）').fill('2026-04-30T16:00');
        await button('按核准报价试算').click();
        await page.getByRole('alert').filter({hasText:/次期/}).waitFor();
        await page.getByLabel('尾款时刻（UTC）').fill('2026-05-01T00:00');
        await page.getByLabel('试算原币').selectOption({ label: 'LAK' });
        await page.getByText('累计收付折合 718.00 CNY').waitFor({ state: 'detached' });
        await page.getByLabel('首次收付原额').fill('60.1');
        await button('按核准报价试算').click();
        await page.getByRole('alert').filter({ hasText: /精度/ }).waitFor();
        await page.getByLabel('首次收付原额').fill('60');
        await button('按核准报价试算').click();
        await page.getByText(/100 LAK × 7[.]00 = 700[.]00 CNY/).waitFor();
        await page.getByLabel('试算原币').selectOption({ label: 'THB' });
        await page.getByLabel('原币总额').fill('1.005');
        await page.getByLabel('首次收付原额').fill('0.001');
        await button('按核准报价试算').click();
        await page.getByText(/1[.]005 THB × 7[.]00 = 7[.]04 CNY/).waitFor();
        console.log('R33_N24_BROWSER=PASS precision=0,2,3 rounding=7.04 stale=cleared');
        await page.context().setOffline(true);
        await page.getByText('分次收付与汇差试算',{exact:true}).waitFor({state:'detached'});
        await page.context().setOffline(false);
        await page.getByText('分次收付与汇差试算',{exact:true}).waitFor();
        assert.equal(await page.getByText(/累计收付折合/).count(),0);
      },
    );
  }
  const submit = async (p = {}) =>
    op(maker, 'fx', { ...rate, unitId, file: await upload(maker, warehouse), ...p });
  const approve = (actor, row, node) =>
    op(actor, 'fx', { ...ref(row), task: 'approveQuote', warehouse, proof }, node);
  await assert.rejects(open(outsider));
  await assert.rejects(submit({ file: await upload(maker, f.location) }), /凭据/);
  await assert.rejects(submit({ timezone: 'Asia/Vientiane' }), /来源时区/);
  await assert.rejects(submit({ timezone: 'not-a-zone' }), /来源时区/);
  const a = await submit(),
    b = await submit({ rate: '7.02' });
  await assert.rejects(approve(maker, a), /自然人/);
  const file = (await open(lead)).rows.find((r) => r.id === a.id).file;
  assert.ok((await call(lead, 'file', { id: file, document: a.id })).bytes);
  const wrong = await upload(maker, f.location);
  const bind = (id) =>
    appDb.query("UPDATE r1_documents SET data=jsonb_set(data,'{file}',to_jsonb($1::text)) WHERE id=$2", [
      id,
      a.id,
    ]);
  await bind(wrong);
  assert.equal((await open(lead)).rows.find((r) => r.id === a.id).file, undefined);
  await assert.rejects(call(lead, 'file', { id: wrong, document: a.id }), /凭据/);
  await assert.rejects(approve(lead, a), /凭据/);
  await bind(file);
  const results = await Promise.allSettled([approve(lead, a), approve(other, b, peer)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /重叠/);
  const rows = (await open(lead)).rows;
  assert.equal(rows.filter((r) => r.stage === 'ACTIVE').length, 1);
  await op(lead, 'fx', {
    ...ref(rows.find((r) => r.stage === 'PENDING')),
    task: 'rejectQuote',
    warehouse,
    proof,
  });
  const next = await submit({ from: rate.until, until: '2026-03-01T00:00:00Z' });
  await appDb.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [maker.grant]);
  await assert.rejects(approve(lead, next), /授权/);
  await appDb.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [maker.grant]);
  await approve(lead, next);
  const base = rows.find((r) => r.stage === 'ACTIVE');
  const replacement = (value, p = {}) => submit({ ...ref(base), task: 'replaceQuote', rate: value, ...p });
  await assert.rejects(replacement('7.20', { file: base.file }), /凭据/);
  await assert.rejects(replacement('7.20', { version: base.version + 1 }), /版本/);
  const r1 = await replacement('7.20', { use: '期末', from: rate.until }),
    r2 = await replacement('7.21');
  await assert.rejects(approve(maker, r1), /自然人/);
  const before = (await open(lead)).rows;
  assert.equal(before.find((r) => r.id === base.id).stage, 'ACTIVE');
  assert.equal(before.find((r) => r.id === r1.id).use, base.use);
  assert.equal(before.find((r) => r.id === r1.id).from, base.from);
  const racing = await Promise.allSettled([approve(lead, r1), approve(other, r2, peer)]);
  assert.equal(racing.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(racing.find((r) => r.status === 'rejected').reason.message, /版本/);
  const after = (await open(lead)).rows;
  const current = after.filter((r) => r.from === base.from && r.stage === 'ACTIVE');
  assert.equal(current.length, 1);
  assert.equal(current[0].replaces, base.code);
  assert.equal(current[0].originalVersion, base.version);
  const old = after.find((r) => r.id === base.id);
  assert.equal(old.stage, 'SUPERSEDED');
  assert.equal(old.replacedBy, current[0].code);
  assert.equal(old.rate, base.rate);
  const [locked] = await appDb.query('SELECT snapshot FROM r1_steps WHERE doc=$1 AND version=$2', [
    base.id,
    base.version,
  ]);
  assert.equal(locked.snapshot.data.trade.rate, base.rate);
  assert.equal(locked.snapshot.stage, 'ACTIVE');
  assert.ok((await call(lead, 'file', { id: base.file, document: base.id })).bytes);
  await assert.rejects(replacement('7.22'), /版本/);
  await op(lead, 'fx', {
    ...ref(after.find((r) => r.stage === 'PENDING')),
    task: 'rejectQuote',
    warehouse,
    proof,
  });
  const third = await replacement('7.24', ref(current[0]));
  await appDb.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [maker.grant]);
  await assert.rejects(approve(lead, third), /授权/);
  await appDb.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [maker.grant]);
  await approve(lead, third);
  const editions = (await open(lead)).rows;
  const middle = editions.find((r) => r.id === current[0].id);
  const newest = editions.find((r) => r.id === third.id);
  assert.equal(middle.replaces, base.code);
  assert.equal(middle.replacedBy, newest.code);
  assert.equal(newest.replaces, middle.code);
  const { load } = require('../../apps/api/dist/r0/workflow');
  const { Operations } = require('../../apps/api/dist/r0/operations-store');
  const { replayForeignAmount } = require('../../apps/api/dist/r0/fx-quotes');
  const direction = {
    company: base.company,
    fromCurrency: base.fromCurrency,
    currency: base.currency,
    use: base.use,
  };
  const saved = lockAmount([base], direction, base.from, 10000n, 2, 2);
  const replay = async (person, patch = {}) =>
    appDb.transaction(async (tx) => {
      const x = await new Operations(
        tx,
        await load(tx),
        person,
        { warehouse },
        require('node:crypto').randomUUID(),
      ).init();
      return replayForeignAmount(x, { ...saved, ...patch });
    });
  assert.deepEqual(await replay(lead), saved);
  await assert.rejects(replay(outsider), /权限/);
  await assert.rejects(replay(lead, { version: 1 }), /核准版/);
  await assert.rejects(replay(lead, { local: saved.local + 1n }), /本币金额/);
  await assert.rejects(replay(lead, { rate: newest.rate }), /版本/);
  assert.notEqual(lockAmount([newest], direction, base.from, 10000n, 2, 2).local, saved.local);
  console.log('R33_REPLACEMENT=PASS concurrent=1 chain=3 history=retained scope=locked');
  const runPreview = process.argv.includes('--preview');
  const scenario = runPreview ? await settlementPreview() : null;
  // An unapproved quote cannot change or block the R2 close.
  await submit({ use: '期末' });
  await configureTrial(args, '33', false);
  await assert.rejects(submit(), /未启用/);
  assert.equal((await open(lead)).enabled, false);
  const history = (await open(lead)).rows;
  assert.equal(history.length, runPreview ? 19 : 7);
  if (scenario) await assert.rejects(call(lead,'fxBoard',scenario), /未启用/);
  assert.deepEqual(await replay(lead), saved);
  assert.equal(history.filter((r) => r.stage === 'PENDING').length, 1);
  assert.equal(
    (
      await appDb.query(
        "SELECT 1 FROM r2_journal j JOIN r1_documents d ON d.id=j.doc WHERE d.kind='t.fxQuote'",
      )
    ).length,
    0,
  );
  console.log('R33_QUOTE=PASS concurrent=1 self=denied scope=denied disabled=history journal=0');
}
module.exports = { check };
if (require.main === module) verify();
if (require.main === module && !process.argv.includes('--math'))
  withDatabase((ctx) => exercise(ctx, (f) => check(ctx, f)), true, true, true, true, true).catch((e) => {
    console.error(
      'R33_FAIL',
      e.code || e.name,
      e.message?.slice(0, 122),
      e.stack
        ?.split('\n')
        .filter((s) => s.includes('/r0/'))
        .slice(0, 5),
    );
    process.exitCode = 1;
  });
