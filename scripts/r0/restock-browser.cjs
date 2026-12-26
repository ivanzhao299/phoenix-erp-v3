const assert = require('node:assert/strict');
const { browserTrial } = require('./trial-browser.cjs');

async function check(ctx, f, { shop, position, recallFinal }) {
  const proof = async (actor, color) => {
    const sharp = require('../../apps/api/node_modules/sharp');
    const buffer = await sharp({ create: { width: 5, height: 5, channels: 3, background: color } })
      .png()
      .toBuffer();
    await actor.page
      .locator('input[type=file]')
      .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer });
  };
  await browserTrial(ctx, f, '门店收银', 'dispatch,post', async ({ page, submit, signIn }) => {
    await page.getByLabel('门店与终端').selectOption(shop);
    const lead = await signIn('super31', 'shopLead,attachment');
    await lead.page.getByLabel('门店与终端').selectOption(shop);
    await lead.page.getByText('当前没有可发运批次', { exact: false }).waitFor();
    assert.equal(await lead.page.getByRole('button', { name: /^发运补货 ·/ }).count(), 0);
    await page.getByRole('button', { name: /^发运补货 ·/ }).click();
    await page.getByLabel('外部凭据号').fill('UI-OUT-1');
    await submit('发运补货');
    await page.getByText('待签收 6 枚', { exact: false }).waitFor();
    assert.deepEqual(await position(), [3, 0, 0, 0, 144]);
    const receiver = await signIn('accept31', 'receive,post,attachment');
    await receiver.page.getByLabel('门店与终端').selectOption(shop);
    for (const q of [3, 0]) {
      await receiver.button('签收补货').click();
      await receiver.page.getByLabel('实收数量（枚）').fill('3');
      await receiver.page.getByLabel('外部凭据号').fill('UI-IN-' + q);
      await receiver.submit('签收补货');
      await receiver.page.getByText('待签收 ' + q + ' 枚', { exact: false }).waitFor();
      assert.deepEqual(await position(), [3, 6 - q, 0, 0, q * 24]);
      if (q) {
        await receiver.button('刷新业务').click();
        await receiver.page.getByText('待签收 3 枚', { exact: false }).waitFor();
      }
    }
    assert.equal(await receiver.button('签收补货').count(), 0);
    await receiver.page.getByText('已签清', { exact: true }).first().waitFor();
    await receiver.button('登记超收保管').click();
    await receiver.page.getByLabel('数量（枚）', { exact: true }).fill('3');
    await receiver.page.getByLabel('外部凭据号').fill('UI-CUSTODY-1');
    await proof(receiver, 'purple');
    await receiver.submit('登记超收保管');
    await receiver.page.getByText('待退交', { exact: true }).waitFor();
    await lead.button('刷新业务').click();
    await lead.button('确认退交').click();
    await lead.page.getByLabel('外部凭据号').fill('UI-BACK-1');
    await proof(lead, 'green');
    await lead.submit('确认退交');
    await lead.page.getByText('已退交', { exact: true }).first().waitFor();
    assert.deepEqual(await position(), [3, 6, 0, 0, 0]);
    await recallFinal();
    await receiver.button('刷新业务').click();
    await receiver.button('签收补货').click();
    await receiver.page.getByLabel('实收数量（枚）').fill('3');
    await receiver.page.getByLabel('外部凭据号').fill('UI-IN-3-R');
    await receiver.submit('签收补货');
    await receiver.page.getByText('已隔离，禁止销售', { exact: false }).waitFor();
    assert.deepEqual(await position(), [0, 0, 3, 6, 0]);
    console.log(
      'R31_RESTOCK_BROWSER=PASS sent=6+3 received=3+3+3 custody=returned frozen=6 quarantined=3 transit=0',
    );
  });
}
module.exports = { check };
