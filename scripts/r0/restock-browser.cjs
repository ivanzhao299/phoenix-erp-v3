const assert = require('node:assert/strict');
const { browserTrial } = require('./trial-browser.cjs');

// Lose the response after the API commit, then recover from a different tab.
// Only the opaque pending key is shared. An offline click cannot enqueue a sale.
async function lostReceipt(receiver, shop, position, proof) {
  const { page, button } = receiver;
  const pending = '查回上一笔请求';
  const submit = button('确认签收补货');
  await page.getByLabel('办理依据').fill(proof);
  await page.context().setOffline(true);
  try {
    await page.getByText(/网络已断开，恢复连接后/).waitFor();
    assert.ok(await submit.isDisabled());
    assert.deepEqual(await position(), [3, 0, 0, 0, 144]);
  } finally {
    await page.context().setOffline(false);
  }
  await page.getByText(/网络已断开，恢复连接后/).waitFor({ state: 'hidden' });
  let posts = 0,
    key,
    code;
  const intercept = async (route) => {
    const input = route.request().postDataJSON();
    if (input.action !== 'ops') return route.fallback();
    posts++;
    if (input.task !== 'receiveStock' || posts !== 1) return route.abort();
    key = input.key;
    const response = await route.fetch({ timeout: 10000 });
    if (response.status() === 200) code = (await response.json()).code;
    await route.abort('connectionreset');
  };
  await page.route('**/api/r0/command', intercept);
  try {
    await submit.click();
    await button(pending).waitFor();
    assert.ok(key && code);
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    const fresh = await page.context().newPage();
    const lookups = [];
    fresh.setDefaultTimeout(12000);
    fresh.on('request', (request) => {
      if (!request.url().endsWith('/api/r0/command')) return;
      const input = request.postDataJSON();
      if (input.action === 'ops') posts++;
      if (input.action === 'opsReceipt') lookups.push(input.intent);
    });
    try {
      await fresh.goto(page.url());
      await fresh.getByRole('button', { name: '门店收银', exact: true }).click();
      await fresh.getByLabel('门店与终端').selectOption(shop);
      await fresh.getByRole('button', { name: pending, exact: true }).click();
      await fresh.getByText('已确认回执 ' + code, { exact: true }).waitFor();
      assert.deepEqual(lookups, [key]);
      assert.equal(posts, 1);
    } finally {
      await fresh.close();
    }
    await page.reload();
    await button('门店收银').click();
    await page.getByLabel('门店与终端').selectOption(shop);
    await page.getByText('待签收 3 枚', { exact: false }).waitFor();
    assert.equal(await button(pending).count(), 0);
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    console.log(
      'R31_RECOVER=PASS offline=disabled commit=1 reply=lost lookup=1 fresh_tab=confirmed remaining=3',
    );
  } finally {
    await page.unroute('**/api/r0/command', intercept);
  }
}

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
    const partial = process.argv.includes('--partial-found');
    if (partial) {
      await receiver.button('登记短少').click();
      await receiver.page.getByLabel('外部凭据号').fill('UI-SHORT-6');
      await proof(receiver, 'red');
      await receiver.submit('登记短少');
      await receiver.page.getByText('短少待核，暂停签收', { exact: false }).waitFor();
      await lead.button('刷新业务').click();
      await lead.button('核实找回').click();
      const found = lead.page.getByLabel('本次找回数量（枚）');
      assert.equal(await found.getAttribute('max'), '6');
      await found.fill('3');
      await lead.page.getByLabel('外部凭据号').fill('UI-FOUND-FIRST');
      await proof(lead, 'orange');
      await lead.submit('核实找回');
      await receiver.button('刷新业务').click();
      await receiver.page.getByText('仅可签收已找回的 3 枚', { exact: false }).waitFor();
      assert.equal(await receiver.button('登记短少').count(), 0);
    }
    for (const q of [3, 0]) {
      await receiver.button('签收补货').click();
      if (partial) assert.equal(await receiver.page.getByLabel('实收数量（枚）').getAttribute('max'), '3');
      await receiver.page.getByLabel('实收数量（枚）').fill('3');
      await receiver.page.getByLabel('外部凭据号').fill('UI-IN-' + q);
      if (q === 3) await lostReceipt(receiver, shop, position, f.proof);
      else await receiver.submit('签收补货');
      await receiver.page.getByText('待签收 ' + q + ' 枚', { exact: false }).waitFor();
      assert.deepEqual(await position(), [3, 6 - q, 0, 0, q * 24]);
      if (q) {
        if (!partial) {
          await receiver.button('登记短少').click();
          await receiver.page.getByLabel('外部凭据号').fill('UI-SHORT-1');
          await proof(receiver, 'red');
          await receiver.submit('登记短少');
        }
        await receiver.page.getByText('短少待核，暂停签收', { exact: false }).waitFor();
        assert.equal(await receiver.button('签收补货').count(), 0);
        await lead.button('刷新业务').click();
        await lead.button('核实找回').click();
        assert.equal(await lead.page.getByLabel('本次找回数量（枚）').getAttribute('max'), '3');
        await lead.page.getByLabel('本次找回数量（枚）').fill('3');
        await lead.page.getByLabel('外部凭据号').fill('UI-FOUND-1');
        await proof(lead, 'blue');
        await lead.submit('核实找回');
        await lead.page.getByText('已核实找回', { exact: true }).first().waitFor();
        assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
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
