const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

exports.verifyCash = async ({ db, f, open2, cashier, lead, read, run, till, clearing, deposit, location }) => {
  const { member, ref, upload, peer, call } = f;
  const custodian = await member('cash-receiver31', 'treasury,attachment');
  assert.deepEqual((await read(cashier)).depositAccounts, [deposit]);
  const sent = {
    ...ref(open2), destination: deposit, amount: '7', external: 'TILL-OUT', file: await upload(cashier, location),
  };
  for (const patch of [{ destination: till }, { destination: clearing }, { amount: '100.01' },
    { version: open2.version + 1 }, { file: await upload(cashier, till) }])
    await assert.rejects(run(cashier, 'sendTill', { ...sent, ...patch }));
  const send = { ...sent, key: randomUUID() };
  const out = await run(cashier, 'sendTill', send);
  assert.equal((await run(cashier, 'sendTill', send, peer)).id, out.id);
  const amounts = async () => (await db.query(
    "SELECT account, sum(CASE WHEN debit='CASH' THEN amount ELSE -amount END)::text AS value " +
    "FROM r2_journal WHERE account=ANY($1) AND 'CASH' IN (debit,credit) GROUP BY account",
    [[till,deposit]],
  )).reduce((sum,r) => ({...sum,[r.account]:r.value}),{});
  assert.deepEqual(await amounts(), { [till]: '9300' });
  assert.deepEqual((await read(custodian)).docs.map(d=>d.id), [out.id]);
  assert.ok(!(await read(lead)).docs.some(d => d.id === out.id));
  assert.ok((await read(custodian)).docs.some(d => d.id === out.id && d.transfer.canReceive));
  await assert.rejects(run(cashier, 'countShift', { ...ref(open2), actual: '93' }), /在途/);
  await assert.rejects(run(cashier, 'sendTill', { ...sent, external: 'other' }), /在途/);
  const incoming = { ...ref(out), actual: '7', external: 'TILL-IN', file: await upload(custodian, location) };
  await assert.rejects(run(cashier, 'receiveTill', { ...incoming, file: sent.file }), /不同自然人/);
  await assert.rejects(run(lead, 'receiveTill', { ...incoming, file: await upload(lead,location) }), /授权/);
  for (const patch of [{ actual: '6' }, { external: 'till-out' }, { file: sent.file }, { version: out.version+1 }])
    await assert.rejects(run(custodian, 'receiveTill', { ...incoming, ...patch }));
  assert.deepEqual(await amounts(), { [till]:'9300' });
  const limited = await member('cash-limited31', 'treasury,attachment');
  const deny = await f.seed('set', { actions:'treasury' }, 'ROOT');
  await f.seed('grant', { member:limited.id, role:await f.seed('role',{set:deny},'ROOT'),
    target:'cash', scope:deposit, effect:'拒绝' });
  assert.deepEqual((await read(limited)).docs, []);
  await assert.rejects(run(limited,'receiveTill',{...incoming,file:await upload(limited,location)}), /授权/);
  const alias = await member('cash-alias31', 'shopLead,treasury,attachment');
  await db.query('UPDATE r0_users SET person=$1 WHERE id=$2',[cashier.person,alias.id]);
  alias.person = cashier.person;
  await assert.rejects(run(alias, 'receiveTill', { ...incoming, file: await upload(alias,location) }), /不同自然人/);
  const { load, protectStock } = require('../../apps/api/dist/r0/workflow');
  const cat = await load(db.manager);
  for (const id of [till,deposit])
    await assert.rejects(protectStock(db.manager,cat,cat.index.get(id)), /交存仍在途/);
  await db.query("UPDATE r0_users SET status='DISABLED' WHERE id=$1", [cashier.id]);
  assert.ok((await read(custodian)).docs.some(d => d.id === out.id && d.transfer.canReceive));
  const requests = [0,1].map(() => ({...incoming,key:randomUUID()}));
  const race = await Promise.allSettled(requests.map((b,i) => run(custodian,'receiveTill',b,i ? peer : undefined)));
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  const winner = race.findIndex(r=>r.status === 'fulfilled');
  const receipt = race[winner].value;
  await db.query("UPDATE r0_users SET status='ACTIVE' WHERE id=$1",[cashier.id]);
  for (const id of [till,deposit]) await protectStock(db.manager,cat,cat.index.get(id));
  assert.equal((await run(custodian,'receiveTill',requests[winner],peer)).id, receipt.id);
  assert.equal((await call(custodian,'opsReceipt',{intent:requests[winner].key})).code, receipt.code);
  await assert.rejects(run(cashier, 'sendTill', { ...sent, external: 'till-in' }), /回执/);
  await assert.rejects(run(cashier, 'sendTill', { ...sent, external:'next-bag' }), /凭据已使用/);
  assert.deepEqual(await amounts(), { [till]: '9300', [deposit]: '700' });
  const legs = await db.query('SELECT account, debit, credit FROM r2_journal WHERE debt=$1 ORDER BY debit DESC',[out.id]);
  assert.deepEqual(legs, [
    { account:till, debit:'CASH_TRANSIT', credit:'CASH' },
    { account:deposit, debit:'CASH', credit:'CASH_TRANSIT' },
  ]);
  console.log('R31_TILL=PASS till=9300 destination=700 transit=0 hold=denied independent=1 replay=1 disabled=received alias=denied account-freeze=blocked');
};

exports.browserCash = (ctx, f, deposit) =>
  require('./trial-browser.cjs').browserTrial(
    ctx, f, '门店收银', 'pos,attachment',
    async ({ page, button, submit, signIn, id }) => {
      async function attach(view, background) {
        const sharp = require('../../apps/api/node_modules/sharp');
        const buffer = await sharp({ create: { width: 5, height: 6, channels: 3, background } }).png().toBuffer();
        await view.locator('input[type=file]').setInputFiles({ name:'receipt.png', mimeType:'image/png', buffer });
      }
      await button('开班').click();
      await page.getByLabel('实收备用金').fill('100');
      await submit('开班');
      await button('交存现金').click();
      await page.locator('select[name=destination]').selectOption(deposit);
      await page.getByLabel('交存金额').fill('7');
      await page.getByLabel('外部凭据号').fill('till-browser-out');
      await attach(page,'navy');
      await submit('交存现金');
      await page.getByText('在途待核收', { exact:true }).waitFor();
      assert.equal(await button('点收交班').count(), 0);
      assert.equal(await button('核收交存').count(), 0);
      const finance = await signIn('cash-receipt31', 'treasury,attachment');
      await finance.button('核收交存').click();
      await finance.page.getByLabel('实收金额').fill('7');
      await finance.page.getByLabel('外部凭据号').fill('till-browser-in');
      await attach(finance.page,'orange');
      await finance.submit('核收交存');
      await finance.page.getByText('已核收',{exact:true}).first().waitFor();
      if (process.argv.includes('--relief')) {
        await ctx.appDb.query("UPDATE r0_users SET status='DISABLED' WHERE id=$1", [id]);
        const relief = await signIn('relief-counter31', 'pos,attachment');
        const supervisor = await signIn('relief-lead31', 'shopLead,attachment');
        await supervisor.button('指定代点').click();
        await supervisor.page.locator('select[name=assignee]').selectOption(relief.id);
        await attach(supervisor.page, 'green');
        await supervisor.submit('指定代点');
        await relief.page.reload();
        await relief.button('门店收银').click();
        await relief.button('点收交班').click();
        assert.equal(await relief.button('交存现金').count(), 0);
        await relief.page.getByLabel('实点现金').fill('93');
        await relief.submit('点收交班');
        await supervisor.page.reload();
        await supervisor.button('门店收银').click();
        await supervisor.button('复点封班').click();
        await supervisor.page.getByLabel('实点现金').fill('93');
        await supervisor.submit('复点封班');
        await supervisor.page.getByText('已封班',{exact:true}).first().waitFor();
        // Restore the fixture user so the shared harness can separately revoke its grant.
        await ctx.appDb.query("UPDATE r0_users SET status='ACTIVE' WHERE id=$1", [id]);
        console.log('R31_RELIEF_BROWSER=PASS cashier=disabled deposit=7 replacement=93 supervisor=sealed');
        return;
      }
      await page.reload();
      await button('门店收银').click();
      await button('点收交班').click();
      await page.getByLabel('实点现金').fill('93');
      await submit('点收交班');
      await page.getByText('待复点',{exact:true}).first().waitFor();
      console.log('R31_TILL_BROWSER=PASS sent=7 received=7 counted=93 roles=2');
    },
  );
