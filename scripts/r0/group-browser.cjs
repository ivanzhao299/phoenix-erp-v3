const assert = require('node:assert/strict');
exports.verify = async (ctx, f, foreign, warehouse, hub, reissue) => {
  const grantByMember = new Map();
  const seed = async (kind, data, company) => {
    const key = await f.seed(kind, data, company);
    if (kind === 'grant') grantByMember.set(data.member, await f.seed(kind, data, foreign));
    return key;
  };
  await require('./trial-browser.cjs').browserTrial(
    ctx,
    { ...f, seed },
    '内部往来配对',
    'financeView,groupMatch',
    async ({ page, button, submit, signIn, id }) => {
      await page.getByRole('combobox', { name: '业务仓' }).selectOption(warehouse);
      const peer = await signIn('group-browser-review', 'financeView,groupReview');
      await peer.page.getByRole('combobox', { name: '业务仓' }).selectOption(hub);
      assert.equal(await button('代退申报').count(), 0);
      await peer.button('代退申报').click();
      await peer.submit('代退申报');
      await peer.button('代退申报').waitFor({ state: 'detached' });
      await peer.page.getByText('已代退', { exact: true }).nth(1).waitFor();
      await peer.page.getByText('已撤销', { exact: true }).first().waitFor();
      await reissue();
      await button('刷新业务').click();
      await button('申请配对').click();
      await page.getByLabel('配对金额', { exact: false }).fill('5.98');
      await submit('申请配对');
      await page.getByText('待复核', { exact: true }).first().waitFor();
      assert.equal(await button('核准配对').count(), 0);

      await peer.page.getByRole('combobox', { name: '业务仓' }).selectOption(warehouse);
      const auditor = await f.member('browser-adjust-review', 'treasury,post');
      const hold = await f.act(f.selling, 'discount', {
        ...f.ref(f.signed),
        amount: '1',
        external: 'browser-adjust',
        file: await f.upload(f.selling, warehouse),
      });
      await peer.button('刷新业务').click();
      await peer.page.getByText('配对暂停', { exact: true }).first().waitFor();
      assert.equal(await peer.button('核准配对').count(), 0);
      await peer.button('退回配对').waitFor();
      await f.act(auditor, 'rejectAdjustment', f.ref(hold));
      await peer.button('刷新业务').click();
      const review = peer.page.locator('article').filter({has: peer.button('核准配对')});
      await review.getByText(/销售依据 .*净数量 3 枚/).waitFor();
      await review.getByText(/采购依据 .*净数量 99700 g/).waitFor();
      await peer.button('核准配对').click();
      await peer.submit('核准配对');
      await peer.button('核准配对').waitFor({ state: 'detached' });
      await button('刷新业务').click();
      await page.getByText('可配 0.00 CNY', { exact: true }).first().waitFor();
      await page.getByText(/原单 3 枚 · 已退 0 · 净数量 3 枚/).first().waitFor();
      await page.getByText('单位不同，仅核对金额，货物关系待核。', { exact: true }).first().waitFor();
      await button('申请撤销配对').first().click();
      await submit('申请撤销配对');
      await page.getByText('待撤销复核', { exact: true }).first().waitFor();
      await ctx.appDb.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [grantByMember.get(id)]);
      await peer.button('刷新业务').click();
      await peer.button('退回撤销申请').waitFor();
      assert.equal(await peer.button('核准撤销配对').count(), 0);
      await peer.button('退回撤销申请').click();
      await peer.submit('退回撤销申请');
      await peer.page.getByText('撤销已退回，原配对仍有效。', { exact: true }).first().waitFor();
      console.log('R33_REVERSE_BROWSER=PASS confirm=hidden returned=active');
    },
  );
  console.log(
    'R33_GROUP_BROWSER=PASS two-nodes=1 match=598 dual=approved self=hidden pending=blocked rejected=resumed retired=reissued history=retained',
  );
};
