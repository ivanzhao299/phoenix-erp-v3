// Run sequentially in five distinct signed-in browser contexts against one disposable DB.
const assert = require('node:assert/strict');
const sharp = require('../../apps/api/node_modules/sharp');
const { browserTrial } = require('./trial-browser.cjs');

async function journey(ctx, fixture, { account, project }) {
  const proof = async (actor, color) => {
    const buffer = await sharp({ create: { width: 5, height: 5, channels: 3, background: color } })
      .png()
      .toBuffer();
    await actor.page
      .locator('input[type=file]')
      .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer });
  };
  const open = async (actor, label) => actor.button(label).click();
  const download = async (actor, kind) => {
    const card = actor.page.locator('article').filter({ hasText: kind });
    const pending = actor.page.waitForEvent('download');
    await card.getByRole('button', { name: '查看凭证' }).click();
    const receipt = await pending;
    assert.equal(await receipt.failure(), null);
    assert.match(receipt.suggestedFilename(), /\.(png|webp|jpeg)$/);
  };
  await browserTrial(ctx, fixture, '费用与报销', 'claim,attachment', async (maker) => {
    const { signIn } = maker;
    await open(maker, '登记收款档案');
    await maker.page.getByLabel('本人收款账户后四位').fill('4137');
    await proof(maker, 'teal');
    await maker.submit('登记收款档案');
    const checker = await signIn('expense-review', 'claimReview,attachment');
    await open(checker, '核准档案');
    await checker.submit('核准档案');
    await open(maker, '刷新业务');
    await open(maker, '个人报销');
    await maker.page.getByLabel('费用项目').selectOption(project);
    for (const [key, value] of Object.entries({
      category: '交通',
      department: '巡场',
      source: 'rail',
      issuer: '铁路',
      voucher: 'CLAIM-UI-01',
      cap: '25',
      amount: '25',
    }))
      await maker.page.locator('input[name=' + key + ']').fill(value);
    await proof(maker, 'navy');
    await maker.submit('个人报销');
    await open(checker, '刷新业务');
    await download(checker, 'CLAIM-UI-01');
    await open(checker, '核准费用');
    await checker.page.getByLabel('核准金额').fill('20');
    await checker.page.getByLabel('核减理由').fill('按核准标准');
    await checker.submit('核准费用');
    const cashier = await signIn('expense-pay', 'pay,treasury,attachment');
    await open(cashier, '登记付款');
    await cashier.page.getByLabel('付款账户').selectOption(account);
    await cashier.page.getByLabel('付款回执').fill('BROWSER-PAY');
    await proof(cashier, 'olive');
    await cashier.submit('登记付款');
    await download(cashier, '费用付款');
    const reverse = 'reverse,pay,treasury,attachment';
    const requester = await signIn('expense-reverse', reverse);
    await open(requester, '申请退回付款');
    await requester.submit('申请退回付款');
    const auditor = await signIn('expense-audit', reverse);
    await open(auditor, '核准冲销');
    await auditor.page.getByLabel('退款回执').fill('BROWSER-REFUND');
    await proof(auditor, 'indigo');
    await auditor.submit('核准冲销');
    await open(requester, '刷新业务');
    await open(requester, '申请冲销费用');
    await requester.submit('申请冲销费用');
    await open(auditor, '刷新业务');
    await open(auditor, '核准冲销');
    await proof(auditor, 'magenta');
    await auditor.submit('核准冲销');
    const entries = await ctx.appDb.query(
      "SELECT debit,credit,amount::text FROM r2_journal WHERE debt IN (SELECT id FROM r1_documents WHERE author=$1 AND kind='t.spend') ORDER BY debit,credit",
      [maker.id],
    );
    assert.deepEqual(
      entries.map((r) => [r.debit, r.credit, r.amount].join('/')).sort(),
      ['EXPENSE/AP/2000', 'AP/CASH/2000', 'CASH/AP/2000', 'AP/EXPENSE/2000'].sort(),
    );
    await open(maker, '刷新业务');
    await maker.page.locator('article').filter({ hasText: 'CLAIM-UI-01' }).getByText('已冲销').waitFor();
    console.log(
      'R32_JOURNEY=PASS roles=5 receipt-downloads=2 reduced=500 paid=2000 recovered=2000 canceled=2000',
    );
  });
}
module.exports = { journey };
