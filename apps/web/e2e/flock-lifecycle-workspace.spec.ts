import { expect, type Page } from '@playwright/test';
import { test } from './support/browser-test';
import { authenticateMockPage } from './support/auth';

const id = '12345678-1234-4234-8234-123456789abc';
const date = '2026-11-16';
const prefix = '/api/v3/farm/flock-lifecycle';
const admin = { username: 'fixture-admin', role: 'ROLE_ADMIN', roles: ['ROLE_ADMIN'], permissions: ['*'] };
const reviewer = {
  username: 'fixture-reviewer', role: 'ROLE_FARM_MGR', roles: ['ROLE_FARM_MGR'],
  permissions: ['MENU_FARM_DATA:V', 'MENU_FLOCK_APPROVE:A', 'MENU_PROD_INBOUND:V'],
};
const house = {
  house_code: 'H0', house_name: '鸡舍 0', farm_code: 'FARM', company_code: 'CO',
  entry_readiness: 'OCCUPIED', status: 'ACTIVE', flock_no: 'FL0', quantity: 100, occupancy_id: 'own-occupancy',
  max_capacity: 1000, version: 1, house_version: 2,
};
const document = {
  id, kind: 'MORTALITY', status: 'POSTED', house_code: house.house_code, flock_no: house.flock_no,
  business_date: date, company_code: house.company_code, farm_code: house.farm_code, version: 3,
  created_by: 'fixture', payload: { kind: 'MORTALITY', quantity: 10, reason: 'Fixture' },
};

async function workspaceFixture(page: Page, user = admin) {
  await authenticateMockPage(page, user);
  const requests: { pathname: string; params: URLSearchParams; method: string }[] = [];
  await page.route('**/api/**', route => {
    const { pathname, searchParams: params } = new URL(route.request().url());
    requests.push({ pathname, params, method: route.request().method() });
    const respond = (data: unknown) => route.fulfill({ json: { code: 200, data } });
    if (pathname === prefix + '/documents/search') {
      const items = params.get('review') === 'pending'
        ? [{ ...document, kind: 'CLOSE', status: 'APPROVED' }]
        : Array.from({ length: 40 }, (_, index) => index ? { ...document, id: `document-${index}` } : document);
      return respond({ items, nextCursor: null });
    }
    if (pathname === prefix + '/documents/' + id) {
      return respond({ ...document, events: [], audits: [], allowedActions: [], blockers: [] });
    }
    if (pathname === prefix + '/houses') {
      return respond(Array.from({ length: 12 }, (_, i) => ({ ...house, house_code: 'H' + i, occupancy_id: i === 0 ? house.occupancy_id : 'occupancy-' + i })));
    }
      if (pathname === '/api/v2/finance/ar/invoices') return route.fulfill({ json: { items: [], total: 0 } });
    return respond([]);
  });
  return requests;
}

test('desktop detail takes focus in view and returns focus to the list row', async ({ page }) => {
  const requests = await workspaceFixture(page);
  await page.goto('/breeding/flock-lifecycle/losses');
  const row = page.getByRole('button', { name: id, exact: true });
  await row.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(id, { exact: true }).first()).toBeVisible();
  await expect.poll(() => dialog.evaluate(element => element.contains(globalThis.document.activeElement))).toBe(true);
  await expect(dialog).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row).toBeFocused();
  expect(requests.some(({ pathname }) => pathname === prefix + '/care' || pathname === prefix + '/reports')).toBe(false);
});

test('legacy workbench exposes the reviewed shed day to a reviewer without posting rights', async ({ page }) => {
  const requests = await workspaceFixture(page, reviewer);
  await page.goto(`/breeding/flock-lifecycle?review=pending&houseCode=H0&date=${date}#flock-documents`);
  await expect(page.getByText('已审核', { exact: true }).first()).toBeVisible();
  expect(requests.some(({ pathname, params }) => pathname === prefix + '/documents/search'
    && params.get('review') === 'pending' && params.get('houseCode') === 'H0' && params.get('date') === date)).toBe(true);
  expect(requests.some(({ pathname }) => pathname === prefix + '/inbox')).toBe(false);
});

test.describe('mobile lifecycle', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('keeps the death and culling entry point and opens scoped document details in view', async ({ page }) => {
    await workspaceFixture(page);
    await page.goto('/mobile/flock-lifecycle');
    await expect(page).toHaveURL(/\/mobile\/flock-lifecycle\/losses\?entry=mortality/);
    await page.goto('/mobile/flock-lifecycle/losses?doc=' + id);
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(id, { exact: true }).first()).toBeVisible();
    await expect(dialog).toBeInViewport();
    await expect.poll(() => dialog.evaluate(element => element.contains(globalThis.document.activeElement))).toBe(true);
  });

  test('displays event-ledger totals and prevents a stale legacy summary from overwriting its report', async ({ page }) => {
    const requests = await workspaceFixture(page);
    await page.route('**/api/v3/farm/daily-hen-report?**', route => route.fulfill({
      json: {
        code: 200, date,
        rows: [
          { house_code: 'H0', flock_no: 'FL0', occupancy_id: 'own-occupancy', mortality: 10, elimination: 3, culling_reason: null },
          { house_code: 'H1', flock_no: 'FL1', occupancy_id: null, mortality: 0, elimination: 0, culling_reason: null },
        ],
        totals: { mortality: 10, elimination: 3, total_loss: 13 },
      },
    }));
    await page.route('**/api/crud/brd_daily_logs?**', route => route.fulfill({
      json: { code: 200, data: [{ id: 1, house_code: 'H1', flock_no: 'FL1', mortality_qty: 7, elimination_qty: 5, culling_reason: null }] },
    }));
    await page.goto('/mobile/mortality');
    const spin = page.getByRole('spinbutton');
    await expect(spin.nth(0)).toHaveValue('10');
    await expect(spin.nth(1)).toHaveValue('3');
    await expect(spin.nth(0)).toBeDisabled();
    await spin.nth(2).fill('1');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('H1 原日报与当前汇总不同，请在养殖日报核对后编辑。', { exact: true }).first()).toBeVisible();
    expect(requests.some(({ pathname, method }) => pathname.startsWith('/api/v3/farm/daily-logs') && method !== 'GET')).toBe(false);
  });
});

test('a lost draft response is recovered after refresh using the exact original create request', async ({ page }) => {
  await workspaceFixture(page);
  const requests: string[] = [];
  await page.route('**/api/v3/farm/flock-lifecycle/occupancies/search?**', route => route.fulfill({
    json: { code: 200, data: { items: [house], nextCursor: null } },
  }));
  await page.route('**/api/v3/farm/flock-lifecycle/balances', route => route.fulfill({
    json: { code: 200, data: [house] },
  }));
  await page.route('**/api/lookup/users**', route => route.fulfill({
    json: { code: 200, data: [{ username: 'fixture', real_name_zh: 'Fixture', status: 'ACTIVE' }] },
  }));
  await page.route('**/api/upload/contract', route => route.fulfill({
    status: 201, json: { fileId: 'FILE-fixture-evidence' },
  }));
  await page.route('**/api/v3/farm/flock-lifecycle/documents', route => {
    requests.push(route.request().postData() ?? '');
    if (requests.length <= 3) return route.abort('connectionreset');
    return route.fulfill({ status: 201, json: { code: 201, data: { ...document, status: 'DRAFT', version: 0 } } });
  });
  await page.goto(`/breeding/flock-lifecycle/losses?kind=MORTALITY&formHouseCode=H0&date=${date}`);
  const form = page.getByRole('dialog');
  await form.getByLabel(/实际羽数/).fill('3');
  await form.getByLabel(/实际处置方式/).fill('Fixture disposal');
  await form.getByLabel(/接收确认人/).fill('Fixture receiver');
  await form.getByLabel(/业务原因或交接说明/).fill('Fixture count');
  await form.getByRole('combobox', { name: '责任人' }).selectOption('fixture');
  await form.locator('input[type=file]').first().setInputFiles({
    name: 'fixture.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n'),
  });
  await expect(form.locator('input[type=file]').first()).toBeEnabled();
  await form.getByRole('button', { name: '保存草稿' }).click();
  await expect.poll(() => requests.length).toBe(3);
  const retry = page.getByRole('button', { name: '用原请求查回单据' });
  await expect(retry).toBeEnabled();
  await page.reload();
  await retry.click();
  await expect.poll(() => requests.length).toBe(4);
  expect(new Set(requests).size).toBe(1);
  expect(JSON.parse(requests[1])).toMatchObject({
    flockNo: 'FL0', houseCode: 'H0', businessDate: date, quantity: 3,
    expectedVersion: 1, evidence: ['FILE-fixture-evidence'],
  });
  await expect(page).toHaveURL(new RegExp('doc=' + id));
});

for (const device of ['desktop', 'mobile'] as const) {
  test.describe('farm to finance read-only handoff on ' + device, () => {
    if (device === 'mobile') test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test('opens the finance-owned delivery check without creating or changing a receivable', async ({ page }) => {
      await workspaceFixture(page);
      await page.route('**/api/v3/farm/flock-lifecycle/documents/' + id, route => route.fulfill({
        json: { code: 200, data: { ...document, kind:'SELL_HELD', events:[], audits:[], allowedActions:[], blockers:[],
          settlement:{quantity:6,finance_status:'PENDING_FINANCE',currency_code:'LAK',amount:'100.00'} } },
      }));
      const financeRequests: string[] = [];
      let financePageOpened = false;
      await page.route('**/api/v2/finance/ar/flock-settlements/' + id, route => {
        financeRequests.push(route.request().method());
        return route.fulfill({json: !financePageOpened ? {
          document_id:id,currency_code:'LAK',settlement_amount:'100.00',collection_status:'PENDING_FINANCE',creation_status:'READY',
        } : {document_id:id, invoice_id:'45',ar_no:'AR-FLOCK-' + id,currency_code:'LAK',
          received_amount:'25.50',outstanding_amount:'74.50',collection_status:'PARTIAL',creation_status:'EXISTING'}});
      });
      await page.goto((device === 'mobile' ? '/mobile/flock-lifecycle/held-deliveries?doc=' : '/breeding/flock-lifecycle/held-deliveries?doc=') + id);
      const financeLink = page.getByRole('link', { name: '到财务核单' });
      await expect(financeLink).toHaveAttribute('href', '/finance2/ar?deliveryId=' + id);
      expect(financeRequests.length).toBeGreaterThan(0);
      expect(financeRequests.every(method => method === 'GET')).toBe(true);
      // The farm only hands the posted delivery to finance; lookup remains read-only.
      // Return an existing invoice only after the finance page makes its own GET.
      financePageOpened = true;
      await financeLink.click();
      await expect(page).toHaveURL('/finance2/ar?deliveryId=' + id);
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      await expect(lookup.getByRole('textbox', { name: '交付单号' })).toHaveValue(id);
      await expect(lookup).toContainText('25.50 LAK');
      await expect(lookup).toContainText('74.50 LAK');
      expect(financeRequests.every(method => method === 'GET')).toBe(true);
    });
  });
}

test('distinguishes a missing prior-month shift from a report amendment', async ({ page }) => {
  await workspaceFixture(page);
  const day='2026-10-02';
  const report={id:27,shift:'AM',house_code:'H0',flock_no:'FL0',log_date:day,occupancy_id:'own-occupancy',
    eggs_produced:100,eggs_by_grade:{GRADE_1:100},report_hash:'0123abcd'};
  await page.route('**/api/v3/farm/flock-lifecycle/occupancies/search?**',route=>route.fulfill({json:{code:200,data:{items:[house],nextCursor:null}}}));
  await page.route('**/api/v3/farm/flock-lifecycle/reports/search?**',route=>route.fulfill({json:{code:200,data:{items:[report],hasHouseDayReports:true,nextCursor:null}}}));
  await page.route('**/api/v3/farm/flock-lifecycle/balances',route=>route.fulfill({json:{code:200,data:[house]}}));
  await page.route('**/api/v3/farm/flock-lifecycle/reports/missing-shifts?**',route=>{
    const query=new URL(route.request().url()).searchParams;
    expect(query.get('businessDate')).toBe(day);
    expect(query.get('occupancyId')).toBe(report.occupancy_id);
    return route.fulfill({json:{code:200,data:['PM']}});
  });
  await page.goto('/breeding/flock-lifecycle/corrections?kind=REPORT_CORRECTION&formHouseCode=H0&date=' + day);
  const choice=page.locator('select').filter({has:page.locator('option[value="shift:PM"]')});
  await expect(choice).toBeVisible();
  await choice.selectOption('shift:PM');
  await expect(page.getByText('保存后为本单申请历史授权，再由独立审核人审核并过账。',{exact:true})).toBeVisible();
  await expect(choice.locator('option[value="0"]')).toHaveCount(0);
  await page.goto('/breeding/flock-lifecycle/corrections?kind=REPORT_CORRECTION&formHouseCode=H0&date=' + day + '&shift=PM');
  await expect(choice).toHaveValue('shift:PM');
  await expect(choice).toBeDisabled();
});

test('recovers the same partial receipt after a lost confirmation response and refresh', async ({ page }) => {
  await workspaceFixture(page);
  const pending = {
    flockInvoiceId:'45', paymentKey:'ec7b4f08-31be-4f5d-916d-4bdb9f32f358',amountOriginal:25.5,
    currencyCode:'LAK',baseCurrency:'LAK',exchangeRate:1,companyCode:'CO',customerCode:'CUSTOMER',
    customerName:'Fixture customer',receivedAccountCode:'LAK-ACCOUNT',receiptDate:date,
  };
  const body=JSON.stringify(pending);
  const key='phoenix:farm:receipt:fixture-admin:45';
  await page.addInitScript(({key,body})=>{
    if (!sessionStorage.getItem('fixture-receipt-initialized')) {
      sessionStorage.setItem(key,body);
      sessionStorage.setItem('fixture-receipt-initialized','1');
    }
  },{key,body});
  const writes:string[]=[];
  let confirmations=0;
  await page.route('**/api/v2/finance/ar/invoices?*',route=>route.fulfill({json:{items:[],total:0,page:1}}));
  await page.route('**/api/v2/finance/ar/summary',route=>route.fulfill({json:{byCurrency:[]}}));
  await page.route('**/api/v2/finance/ar/invoices/45',route=>route.fulfill({json:{
    id:'45',ar_no:'AR-FLOCK-' + id,source_type:'MANUAL',company_code:'CO',customer_code:'CUSTOMER',customer_name:'Fixture',
    currency_code:'LAK',status:'OPEN',collection_status:'UNRECEIVED',aging_bucket:'NOT_DUE',
    amount_original:'100.00',received_amount_original:'0.00',balance_amount_original:'100.00',allocations:[],
  }}));
  await page.route('**/api/v2/finance/ar/receipts',route=>{
    if (route.request().method()==='POST') writes.push(route.request().postData() ?? '');
    return route.fulfill({json:{id:78}});
  });
  await page.route('**/api/v2/finance/ar/receipts/78/confirm',route=>{
    confirmations+=1;
    expect(route.request().postDataJSON()).toEqual({allocations:[{arInvoiceId:'45',allocatedAmountOriginal:25.5}]});
    if (confirmations===1) return route.abort('connectionreset');
    return route.fulfill({json:{id:'78',status:'CONFIRMED'}});
  });
  await page.goto('/finance2/ar?invoiceId=45');
  const open=page.getByRole('button',{name:'查回原收款请求',exact:true});
  await open.click();
  const modal=page.getByRole('dialog',{name:'待查回交付收款'});
  await modal.getByRole('button',{name:'查回原收款请求',exact:true}).click();
  await expect(modal.getByRole('alert')).toBeVisible();
  await page.reload();
  await open.click();
  await modal.getByRole('button',{name:'查回原收款请求',exact:true}).click();
  await expect(modal).toHaveCount(0);
  expect(writes).toEqual([body,body]);
  expect(confirmations).toBe(2);
  expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull();
});

const positiveClose = {
  quantity: 4500, balanceVersion: 7, createBlockers: ['FLOCK_CLOSE_NONZERO_BALANCE'],
  postCheck: { status: 'pending', reasons: [] },
};
const zeroClose = {
  quantity: 0, balanceVersion: 8, createBlockers: [], postCheck: { status: 'clear', reasons: [] },
};
const closePath = '/breeding/flock-lifecycle/turnaround';
const closeQuery = '?kind=CLOSE&formHouseCode=H0&formFlockNo=FL0&occupancyId=own-occupancy&date=' + date;
const previewPath = '**' + prefix + '/occupancies/own-occupancy/close-preview?**';
const vacancy = '已核实原舍实际腾空，待售鸡已移出本舍（如有）。';
const clear = '本次核对未发现过账阻断，过账时将再次核验。';

async function closeFixture(page: Page, user = admin) {
  const requests = await workspaceFixture(page, user);
  const mock = (path: string, data: unknown) => page.route('**/api/' + path, route => route.fulfill({ json: { code: 200, data } }));
  const flockPath = prefix.slice('/api/'.length);
  await mock(flockPath + '/houses', [
    { ...house, house_name: 'H0', quantity: 4500 },
    { ...house, house_name: 'H1', house_code: 'H1', flock_no: 'FL1', occupancy_id: 'zero-occupancy', quantity: 0 },
    { ...house, house_name: 'H2', house_code: 'H2', quantity: null },
    { ...house, house_name: 'H3', house_code: 'H3', flock_no: null, occupancy_id: null, quantity: null, entry_readiness: 'READY' },
  ]);
  await mock(flockPath + '/occupancies/search?**', { items: [house] });
  await mock(flockPath + '/occupancies/own-occupancy/close-blockers?**', []);
  await mock(flockPath + '/occupancies/own-occupancy/close-preview?**', zeroClose);
  await mock('lookup/users**', [{ username: 'fixture', real_name_zh: 'Fixture', status: 'ACTIVE' }]);
  await mock('crud/sys_dict?**', ['REPORTED', 'CONFIRMED_ZERO'].map(dict_code => ({
    dict_type: 'BRD_FINAL_PRODUCTION_CONFIRM', dict_code, dict_label_zh: dict_code, status: 'ACTIVE',
  })));
  await page.route('**/api/upload/contract', route => route.fulfill({ status: 201, json: { fileId: 'FILE-close' } }));
  return requests;
}

async function completeCloseEvidence(page: Page) {
  await page.getByLabel(/业务原因或交接说明/).fill('移至独立待售位置，核实原舍腾空');
  await page.getByRole('combobox', { name: '责任人' }).selectOption('fixture');
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'vacancy.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n'),
  });
}

for (const mobile of [false, true]) {
  test.describe('closure on ' + (mobile ? 'mobile' : 'desktop'), () => {
    if (mobile) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    test('routes occupied, zero, unknown and ready houses and guards direct entry', async ({ page }) => {
      const base = mobile ? '/mobile/flock-lifecycle/turnaround' : closePath;
      const requests = await closeFixture(page);
      await page.route(previewPath, route => route.fulfill({ json: { code: 200, data: positiveClose } }));
      await page.goto(base + '?date=' + date);
      const row = (code: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name: code, exact: true }) });
      await expect(row('H0').getByText('本群仍在栏 4,500 羽。')).toBeVisible();
      await expect(row('H0').getByRole('button', { name: '关闭当前鸡群' })).toHaveCount(0);
      for (const [name, kind] of [['淘汰移至待售', 'CULL'], ['登记实际死亡', 'MORTALITY'], ['只需腾出本舍：整群转舍', 'TRANSFER']]) {
        const href = await row('H0').getByRole('link', { name }).getAttribute('href');
        expect(Object.fromEntries(new URL(href!, 'http://localhost').searchParams)).toEqual({
          kind, formHouseCode: 'H0', formFlockNo: 'FL0', occupancyId: 'own-occupancy', date,
        });
      }
      await expect(row('H1').getByRole('button', { name: '关闭当前鸡群' })).toBeVisible();
      await expect(row('H2').getByText('请核对当前鸡群、占栏记录与存栏余额。')).toBeVisible();
      await expect(row('H2').getByRole('button', { name: '关闭当前鸡群' })).toHaveCount(0);
      await expect(row('H3').getByRole('button', { name: '新建入栏' })).toBeVisible();
      await row('H0').getByRole('button', { name: '核对关群条件' }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByText('本群仍在栏 4,500 羽。')).toBeVisible();
      await expect(dialog.getByText('生产交接未发现阻断。')).toBeVisible();
      await expect(dialog.getByText('其余过账条件待核。')).toBeVisible();
      await dialog.getByRole('combobox', { name: '最后产蛋确认' }).selectOption('CONFIRMED_ZERO');
      await dialog.getByLabel('业务日期').fill('2026-11-17');
      await expect(dialog.getByRole('link', { name: '登记实际死亡' })).toHaveAttribute('href', /date=2026-11-17/);
      await dialog.getByRole('link', { name: '登记实际死亡' }).click();
      await expect(page.getByLabel(/实际羽数/)).toHaveValue('');
      await page.goto(base + closeQuery);
      await expect(page.getByText('本群仍在栏 4,500 羽。', { exact: true }).last()).toBeVisible();
      await expect(page.getByRole('button', { name: '保存草稿' })).toBeDisabled();
      await expect(page.getByLabel(vacancy)).toHaveCount(0);
      expect(requests.filter(req => req.method === 'POST' && req.pathname === prefix + '/documents')).toHaveLength(0);
    });
  });
}

test('refresh clears a successful preflight immediately, retries failures and saves the checked version after sign-off', async ({ page }) => {
  await closeFixture(page);
  let failRefresh: (() => void) | undefined;
  let version = 8;
  let fail = false;
  await page.route(previewPath, async route => {
    if (fail) {
      await new Promise<void>(resolve => { failRefresh = resolve; });
      return route.fulfill({ status: 400, json: { message: 'unavailable' } });
    }
    return route.fulfill({ json: { code: 200, data: { ...zeroClose, balanceVersion: version,
      postCheck: version === 8 ? zeroClose.postCheck : { status: 'blocked', reasons: ['FLOCK_CLOSE_REPORT_REQUIRED'] } } } });
  });
  let packet;
  await page.route('**' + prefix + '/documents', route => {
    packet = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { code: 201, data: { ...document, kind: 'CLOSE', status: 'DRAFT' } } });
  });
  await page.goto(closePath + closeQuery);
  await expect(page.getByText(clear)).toBeVisible();
  const save = page.getByRole('button', { name: '保存草稿' });
  const sign = page.getByRole('checkbox', { name: vacancy });
  await expect(sign).not.toBeChecked();
  await sign.check();
  await expect(save).toBeDisabled();
  await sign.uncheck();
  await completeCloseEvidence(page);
  await expect(save).toBeDisabled();
  await sign.check();
  await expect(save).toBeEnabled();
  fail = true;
  const refresh = page.getByRole('button', { name: '重读核对结果' });
  await refresh.click();
  await expect(save).toBeDisabled();
  await expect(page.getByText(clear)).toHaveCount(0);
  await expect.poll(() => Boolean(failRefresh)).toBe(true);
  failRefresh!();
  await expect(page.getByText('核对失败，请刷新后重试。')).toBeVisible();
  await expect(save).toBeDisabled();
  version = 9;
  fail = false;
  await refresh.click();
  await expect(page.getByText('请确认关闭日日报，或提供真实零产蛋签认和附件。')).toBeVisible();
  await save.click();
  await expect(page).toHaveURL(new RegExp('doc=' + id));
  expect(packet).toMatchObject({ kind: 'CLOSE', businessDate: date, houseCode: 'H0', flockNo: 'FL0',
    expectedVersion: 9, finalProductionStatus: 'REPORTED', houseVacatedConfirmed: true, evidence: ['FILE-close'] });
});

test('discarded slow date and production-mode reads cannot replace the current close result', async ({ page }) => {
  await closeFixture(page);
  let release: (() => void) | undefined;
  await page.route(previewPath, async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('businessDate') === date) {
      await new Promise<void>(resolve => { release = resolve; });
      return route.fulfill({ json: { code: 200, data: zeroClose } });
    }
    const staleOccupancy = { quantity: null, balanceVersion: null, createBlockers: ['FLOCK_OCCUPANCY_REQUIRED'],
      postCheck: { status: 'pending', reasons: [] } };
    return route.fulfill({ json: { code: 200, data: params.get('finalProductionStatus') === 'CONFIRMED_ZERO' ? staleOccupancy : positiveClose } });
  });
  await page.goto(closePath + closeQuery);
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.locator('form input[type=date]:visible').fill('2026-11-15');
  await expect(page.getByText('本群仍在栏 4,500 羽。', { exact: true }).last()).toBeVisible();
  release!();
  await page.getByRole('combobox', { name: '最后产蛋确认' }).selectOption('CONFIRMED_ZERO');
  await expect(page.getByText('该业务日未找到有效占栏。')).toBeVisible();
  await expect(page.getByText(clear)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存草稿' })).toBeDisabled();
});

for (const duplicate of [false, true]) {
  test('close replay after reload ' + (duplicate ? 'exits recovery on a definitive duplicate' : 'returns the original receipt'), async ({ page }) => {
    await closeFixture(page);
    const writes: string[] = [];
    let recovering = false;
    await page.route('**' + prefix + '/documents', route => {
      writes.push(route.request().postData()!);
      if (!recovering) return route.abort('connectionreset');
      if (duplicate) return route.fulfill({ status: 409, json: { code: 'FLOCK_CLOSE_DUPLICATE', existingDocumentId: id } });
      return route.fulfill({ status: 201, json: { code: 201, data: { ...document, kind: 'CLOSE', status: 'DRAFT' } } });
    });
    await page.goto(closePath + closeQuery);
    await completeCloseEvidence(page);
    await page.getByLabel(vacancy).check();
    await page.getByRole('button', { name: '保存草稿' }).click();
    const retry = page.getByRole('button', { name: '用原请求查回单据' });
    await expect(retry).toBeEnabled();
    await page.reload();
    recovering = true;
    await retry.click();
    if (duplicate) {
      await expect(retry).toHaveCount(0);
      await expect(page.getByRole('link', { name: '返回原单' })).toHaveAttribute('href', '/breeding/flock-lifecycle/turnaround?doc=' + id);
      await expect(page.getByRole('button', { name: '保存草稿' })).toBeVisible();
    } else {
      await expect(page).toHaveURL(new RegExp('doc=' + id));
    }
    expect(writes.length).toBeGreaterThan(1);
    expect(new Set(writes).size).toBe(1);
    expect(JSON.parse(writes[0])).toMatchObject({ expectedVersion: 8, houseVacatedConfirmed: true, evidence: ['FILE-close'] });
    expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('phoenix-flock-create:')))).toBe(false);
  });
}

for (const permitted of [true, false]) {
  test('prior-month closure ' + (permitted ? 'binds history authorization to the original' : 'hands authorization to an eligible operator'), async ({ page }) => {
    await closeFixture(page, permitted ? admin : reviewer);
    const previousMonth = '2020-01-30';
    let needsAuthorization = true;
    let sourceDay = previousMonth;
    let status = 'DRAFT';
    await page.route('**' + prefix + '/documents/' + id, route => route.fulfill({ json: { code: 200, data: {
      ...document, kind: 'CLOSE', status, business_date: sourceDay, source_key: 'source-close', periodAuthorizationRequired: needsAuthorization,
      postCheck: { status: needsAuthorization ? 'blocked' : 'clear', reasons: needsAuthorization ? ['FLOCK_CLOSE_PERIOD_AUTH_REQUIRED'] : [] },
      payload: { houseVacatedConfirmed: true, responsible: 'fixture', evidence: ['FILE-close'] }, allowedActions: [], blockers: [],
    } } }));
    const url = closePath + '?doc=' + id;
    await page.goto(url);
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(vacancy)).toBeVisible();
    const history = dialog.getByRole('button', { name: '申请历史期间授权' });
    if (permitted) {
      await history.click();
      await expect(page).toHaveURL(new RegExp('documentId=' + id));
      await expect(page.getByRole('dialog').getByLabel(/原单/).first()).toHaveValue(id);
      await completeCloseEvidence(page);
      const receipt = '22222222-1234-4234-8234-123456789abc';
      let packet;
      await page.route('**' + prefix + '/documents', route => {
        packet = route.request().postDataJSON();
        return route.fulfill({ status: 201, json: { code: 201, data: { ...document, id: receipt, kind: 'HISTORY_AUTH', status: 'DRAFT' } } });
      });
      await page.getByRole('button', { name: '保存草稿' }).click();
      await expect(page).toHaveURL(new RegExp('doc=' + receipt));
      expect(packet).toMatchObject({ kind: 'HISTORY_AUTH', originalDocumentId: id, periodFrom: previousMonth, periodTo: previousMonth,
        businessDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date()), authorizedSourceKey: 'source-close' });
    } else {
      await expect(history).toHaveCount(0);
      await expect(dialog.getByText(/请转交具备制单和历史期间授权权限/)).toBeVisible();
    }
    for (const scenario of ['authorized', 'currentMonth', 'posted']) {
      needsAuthorization = scenario !== 'authorized';
      sourceDay = scenario === 'currentMonth' ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date()) : previousMonth;
      status = scenario === 'posted' ? 'POSTED' : 'DRAFT';
      await page.goto(url);
      await expect(dialog.getByText(vacancy)).toBeVisible();
      await expect(history).toHaveCount(0);
      await expect(dialog.getByText(/请转交具备制单和历史期间授权权限/)).toHaveCount(0);
    }
  });
}

test('opens the precise held batch from a posted cull on a 390px mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await workspaceFixture(page);
  const batch = '30000000-0000-4000-8000-000000000665';
  const other = '30000000-0000-4000-8000-000000000666';
  await page.route('**/api/v3/farm/flock-lifecycle/documents/' + id, route => route.fulfill({
    json: { code: 200, data: { ...document, kind: 'CULL', held_batch: { id: batch, quantity: 500, position_code: 'PEN' } } },
  }));
  await page.route('**/api/v3/farm/flock-lifecycle/held', route => route.fulfill({
    json: { code: 200, data: [
      { ...house, id: other, position_code: 'STORE', quantity: 500, document_id: id },
      { ...house, id: batch, position_code: 'PEN', quantity: 500, document_id: id },
    ] },
  }));
  await page.goto('/mobile/flock-lifecycle/losses?doc=' + id);
  const sourceAction = page.getByRole('dialog').getByRole('button', { name: /办理.*交付/ });
  await expect(sourceAction).toBeInViewport();
  await sourceAction.click();
  await expect(page).toHaveURL(new RegExp('/mobile/flock-lifecycle/held-deliveries.*heldId=' + batch));
  await page.goBack();
  await expect(sourceAction).toBeVisible();
  await page.getByRole('button', { name: '查看本批交付' }).click();
  await expect(page).toHaveURL(new RegExp('view=records.*listHeldId=' + batch));
  await expect.poll(() => requests.some(request => request.pathname === prefix + '/documents/search'
    && request.params.get('heldId') === batch)).toBe(true);

  await page.goto('/mobile/flock-lifecycle/held-deliveries');
  const card = page.getByRole('listitem').filter({ hasText: batch });
  const cardAction = card.getByRole('button', { name: /办理.*交付/ });
  await expect(cardAction).toBeVisible();
  const box = await cardAction.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await cardAction.click();
  await expect(page).toHaveURL(new RegExp('heldId=' + batch));
});

test('finance lookup shows signed facts and blocks creation during read-only rollout', async ({ page }) => {
  const financeUser = { username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], permissions: ['MENU_FIN2_AR:V,E'] };
  const seen = await workspaceFixture(page, financeUser);
  await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({ json: { items: [], total: 0, page: 1 } }));
  await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({ json: { byCurrency: [] } }));
  await page.route('**/api/v2/finance/ar/flock-settlements/' + id, route => route.fulfill({ json: {
    document_id: id, company_code: 'CO', business_date: date, customer_code: 'CUSTOMER',
    customer_name: 'Fixture customer', quantity: 300, unit_price: '10.000000', receipt_reference: 'SIGNED-665',
    settlement_amount: '3000.00', currency_code: 'LAK', creation_status: 'OUT_OF_SCOPE', reason_code: 'READ_ONLY_PHASE',
  } }));
  await page.goto('/finance2/ar');
  const lookup = page.getByRole('region', { name: '按交付单号办理' });
  await lookup.getByRole('textbox', { name: '交付单号' }).fill(id.toUpperCase());
  await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
  await expect(lookup.getByText('SIGNED-665')).toBeVisible();
  await expect(lookup.getByText('财务查号目前仅供核对。')).toBeVisible();
  await expect(lookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);
  expect(seen.some(request => request.method === 'POST' && request.pathname.includes('/flock-settlements/'))).toBe(false);
});

test('finance lookup reports LAK pilot mismatch and its allowed currencies without posting', async ({ page }) => {
  const financeUser = { username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], permissions: ['MENU_FIN2_AR:V,E'] };
  await workspaceFixture(page, financeUser);
  const methods: string[] = [];
  await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({ json: { items: [], total: 0, page: 1 } }));
  await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({ json: { byCurrency: [] } }));
  await page.route('**/api/v2/finance/ar/flock-settlements/' + id + '**', route => {
    methods.push(route.request().method());
    return route.fulfill({ json: {
      document_id: id, company_code: 'CO', business_date: date, customer_code: 'CUSTOMER',
      customer_name: 'Fixture customer', quantity: 5, unit_price: '2.000000', receipt_reference: 'SIGNED-677',
      settlement_amount: '10.00', currency_code: 'LAK', creation_status: 'OUT_OF_SCOPE',
      reason_code: 'CURRENCY_MISMATCH', allowed_currency_codes: ['CNY'],
    } });
  });
  await page.goto('/finance2/ar');
  const lookup = page.getByRole('region', { name: '按交付单号办理' });
  const input = lookup.getByRole('textbox', { name: '交付单号' });
  await input.fill(id.toUpperCase());
  await input.press('Enter');
  await expect(lookup.getByText('SIGNED-677')).toBeVisible();
  await lookup.getByText('原单信息', { exact: true }).click();
  await expect(lookup.getByText(id, { exact: true })).toBeVisible();
  await expect(lookup).toContainText('10.00 LAK');
  await expect(lookup).toContainText('已过账 · 待财务核对');
  await expect(lookup).toContainText('交付币种 LAK');
  await expect(lookup).toContainText('试点支持币种 CNY');
  await expect(lookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);
  expect(methods).toEqual(['GET']);
});

test('finance lookup blocks stale web revision, then verifies the LAK source on refreshed page', async ({ page }) => {
  const financeUser = { username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], permissions: ['MENU_FIN2_AR:V,E'] };
  const deliveryId = '10000000-0000-4000-8000-000000000677';
  await workspaceFixture(page, financeUser);
  const probes: string[] = [];
  const settlementMethods: string[] = [];
  await page.route('**/finance2/ar/client-revision', route => {
    probes.push(route.request().method());
    return route.fulfill({ status: probes.length === 1 ? 409 : 204 });
  });
  await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({ json: { items: [], total: 0, page: 1 } }));
  await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({ json: { byCurrency: [] } }));
  await page.route('**/api/v2/finance/ar/flock-settlements/' + deliveryId + '**', route => {
    settlementMethods.push(route.request().method());
    return route.fulfill({ json: {
      document_id: deliveryId, company_code: 'COMP-LAO-AGRI', business_date: '2026-12-05',
      customer_code: 'CUSTOMER', customer_name: 'Fixture customer', quantity: 500, unit_price: '1000.000000',
      receipt_reference: 'SIGNED-LOOKUP-677', settlement_amount: '500000.00', currency_code: 'LAK',
      creation_status: 'OUT_OF_SCOPE', reason_code: 'CURRENCY_MISMATCH',
      allowed_currency_codes: ['CNY'], collection_status: 'PENDING_FINANCE',
    } });
  });

  await page.goto('/finance2/ar');
  const lookup = page.getByRole('region', { name: '按交付单号办理' });
  await lookup.getByRole('textbox', { name: '交付单号' }).fill(deliveryId);
  await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
  const staleAlert = lookup.getByRole('alert');
  await expect(staleAlert).toContainText('系统有新版本，请刷新页面后重新核对。');
  await expect(staleAlert.getByRole('button', { name: '刷新页面' })).toBeVisible();
  expect(settlementMethods).toEqual([]);

  await staleAlert.getByRole('button', { name: '刷新页面' }).click();
  await expect(staleAlert).toHaveCount(0);
  const refreshedLookup = page.getByRole('region', { name: '按交付单号办理' });
  await refreshedLookup.getByRole('textbox', { name: '交付单号' }).fill(deliveryId);
  await refreshedLookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
  await expect(refreshedLookup.getByText('SIGNED-LOOKUP-677', { exact: true })).toBeVisible();
  await refreshedLookup.getByText('原单信息', { exact: true }).click();
  await expect(refreshedLookup.getByText(deliveryId, { exact: true })).toBeVisible();
  await expect(refreshedLookup).toContainText('500,000.00 LAK');
  await expect(refreshedLookup).toContainText('已过账 · 待财务核对');
  await expect(refreshedLookup).toContainText('交付币种 LAK');
  await expect(refreshedLookup).toContainText('试点支持币种 CNY');
  await expect(refreshedLookup.getByRole('button', { name: '查看应收' })).toHaveCount(0);
  await expect(refreshedLookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);
  expect(probes).toEqual(['HEAD', 'HEAD']);
  expect(settlementMethods).toEqual(['GET']);
});

test('finance lookup continues if the web revision probe is unavailable', async ({ page }) => {
  const financeUser = { username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], permissions: ['MENU_FIN2_AR:V,E'] };
  const deliveryId = '10000000-0000-4000-8000-000000000677';
  await workspaceFixture(page, financeUser);
  const settlementMethods: string[] = [];
  await page.route('**/finance2/ar/client-revision', route => route.abort('failed'));
  await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({ json: { items: [], total: 0, page: 1 } }));
  await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({ json: { byCurrency: [] } }));
  await page.route('**/api/v2/finance/ar/flock-settlements/' + deliveryId + '**', route => {
    settlementMethods.push(route.request().method());
    return route.fulfill({ json: {
      document_id: deliveryId, receipt_reference: 'SIGNED-LOOKUP-677', settlement_amount: '500000.00', currency_code: 'LAK',
      creation_status: 'OUT_OF_SCOPE', reason_code: 'CURRENCY_MISMATCH', allowed_currency_codes: ['CNY'],
      collection_status: 'PENDING_FINANCE',
    } });
  });
  await page.goto('/finance2/ar');
  const lookup = page.getByRole('region', { name: '按交付单号办理' });
  await lookup.getByRole('textbox', { name: '交付单号' }).fill(deliveryId);
  await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
  await expect(lookup.getByText('SIGNED-LOOKUP-677', { exact: true })).toBeVisible();
  await expect(lookup).toContainText('500,000.00 LAK');
  await expect(lookup).toContainText('试点支持币种 CNY');
  expect(settlementMethods).toEqual(['GET']);
});

for (const mobile of [false, true]) {
  test.describe('LAK delivery finance preview on ' + (mobile ? 'mobile' : 'desktop'), () => {
    if (mobile) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    async function openDeliveryForm(page: Page, setup?: () => Promise<unknown>) {
      const heldId = '30000000-0000-4000-8000-000000000677';
      await workspaceFixture(page);
      await page.route('**/api/v3/farm/flock-lifecycle/held', route => route.fulfill({ json: { code: 200, data: [
        { ...house, id: heldId, quantity: 500, position_code: 'PEN', held_id: heldId },
      ] } }));
      await page.route('**/api/v3/farm/flock-lifecycle/balances', route =>
        route.fulfill({ json: { code: 200, data: [house] } }));
      await page.route('**/api/crud/sys_dict?**', route => route.fulfill({ json: { code: 200, data: [
        { dict_type: 'SYS_CURRENCY', dict_code: 'LAK', dict_label_zh: 'LAK', status: 'ACTIVE', sort_no: 1 },
        { dict_type: 'SYS_CURRENCY', dict_code: 'CNY', dict_label_zh: 'CNY', status: 'ACTIVE', sort_no: 2 },
      ] } }));
      await page.route('**/api/lookup/customers**', route => route.fulfill({ json: { code: 200, data: [
        { code: 'CUSTOMER', name: 'Fixture customer', status: 'ACTIVE' },
      ] } }));
      await page.route('**/api/lookup/users**', route => route.fulfill({ json: { code: 200, data: [
        { username: 'fixture', real_name_zh: 'Fixture', status: 'ACTIVE' },
      ] } }));
      await setup?.();
      const base = mobile ? '/mobile/flock-lifecycle/held-deliveries' : '/breeding/flock-lifecycle/held-deliveries';
      await page.goto(`${base}?kind=SELL_HELD&heldId=${heldId}`);
      const form = mobile ? page.locator('section').filter({
        has: page.getByRole('heading', { name: '办理待售鸡交付', exact: true }),
      }).last() : page.getByRole('dialog');
      await expect(form.getByRole('combobox', { name: '客户', exact: true })).toBeVisible();
      return form;
    }

    test('saves the LAK delivery draft while finance marks it out of pilot scope', async ({ page }) => {
      const previewQueries: string[] = [];
      const writes: unknown[] = [];
      const form = await openDeliveryForm(page);
      await page.route('**/api/upload/contract', route => route.fulfill({
        status: 201, json: { fileId: 'FILE-delivery-evidence' },
      }));
      await page.route('**/api/v3/farm/flock-lifecycle/documents', route => {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ status: 201, json: { code: 201, data: { ...document, kind: 'SELL_HELD', status: 'DRAFT', version: 0 } } });
      });
      await page.route('**/api/v3/farm/flock-lifecycle/held/*/delivery-blockers?**', route => {
        const url = new URL(route.request().url());
        previewQueries.push(url.searchParams.get('currencyCode') ?? '');
        return route.fulfill({ json: { code: 200, data: {
          blocked: false, reason: null,
          financePreview: { status: 'OUT_OF_SCOPE', reasonCode: 'CURRENCY_MISMATCH', allowedCurrencyCodes: ['CNY'] },
        } } });
      });
      await form.getByLabel('币种').selectOption('LAK');
      const preview = form.getByRole('region', { name: '财务试点预检' });
      await expect(preview.getByRole('status').filter({ hasText: '交付可继续办理，请按原交付号交财务核对。' })).toBeVisible();
      await expect(preview).toContainText('试点支持币种');
      await expect(form.getByRole('status').filter({ hasText: '当前无休药阻断' })).toBeVisible();
      await form.getByLabel(/实际羽数/).fill('5');
      await form.getByRole('combobox', { name: '客户', exact: true }).selectOption('CUSTOMER');
      await form.getByLabel(/单价/).fill('2');
      await form.getByLabel(/客户签收回执/).fill('SIGNED-677');
      await form.getByLabel(/接收确认人/).fill('Fixture receiver');
      await form.getByLabel(/业务原因或交接说明/).fill('LAK pilot preview check');
      await form.getByRole('combobox', { name: '责任人' }).selectOption('fixture');
      await form.locator('input[type=file]').first().setInputFiles({
        name: 'fixture.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n'),
      });
      const save = form.getByRole('button', { name: '保存草稿' });
      await expect(save).toBeEnabled();
      expect(previewQueries).toContain('LAK');
      expect(writes).toHaveLength(0);
      await save.click();
      await expect(page).toHaveURL(new RegExp('doc=' + id));
      expect(writes).toEqual([expect.objectContaining({
        kind: 'SELL_HELD', currencyCode: 'LAK', quantity: 5, unitPrice: 2, customerCode: 'CUSTOMER',
        salesRef: 'SIGNED-677', evidence: ['FILE-delivery-evidence'],
      })]);
    });

    test('refreshes preview for CNY and discards a stale LAK response', async ({ page }) => {
      let releaseLak!: () => void;
      const lakHeld = new Promise<void>(resolve => { releaseLak = resolve; });
      const requests: string[] = [];
      const form = await openDeliveryForm(page);
      await page.route('**/api/v3/farm/flock-lifecycle/held/*/delivery-blockers?**', async route => {
        const currency = new URL(route.request().url()).searchParams.get('currencyCode') ?? '';
        requests.push(currency);
        if (currency === 'LAK') {
          await lakHeld;
          try {
            return await route.fulfill({ json: { code: 200, data: {
              blocked: false, reason: null,
              financePreview: { status: 'OUT_OF_SCOPE', reasonCode: 'CURRENCY_MISMATCH', allowedCurrencyCodes: ['CNY'] },
            } } });
          } catch {
            // The selected CNY scope aborts this superseded currency lookup.
          }
          return;
        }
        if (currency === 'CNY') return route.fulfill({ json: { code: 200, data: {
          blocked: false, reason: null,
          financePreview: { status: 'SUPPORTED', reasonCode: null, allowedCurrencyCodes: ['CNY'] },
        } } });
        return route.fulfill({ json: { code: 200, data: { blocked: false, reason: null,
          financePreview: { status: 'OUT_OF_SCOPE', reasonCode: 'CURRENCY_MISMATCH', allowedCurrencyCodes: ['CNY'] } } } });
      });
      const currency = form.getByLabel('币种');
      await currency.selectOption('LAK');
      await expect.poll(() => requests).toContain('LAK');
      await currency.selectOption('CNY');
      const preview = form.getByRole('region', { name: '财务试点预检' });
      await expect(preview.getByRole('status').filter({ hasText: '所选币种符合当前试点范围，凭已过账原单由财务核单。' })).toBeVisible();
      releaseLak();
      await expect(preview.getByRole('status').filter({ hasText: '所选币种符合当前试点范围，凭已过账原单由财务核单。' })).toBeVisible();
      expect(requests).toContain('CNY');
    });

    test('reports a failed LAK preview and keeps the withdrawal result separate on retry', async ({ page }) => {
      let retryReturnsWithdrawal = false;
      const form = await openDeliveryForm(page, () => page.route('**/api/v3/farm/flock-lifecycle/held/*/delivery-blockers?**', route => {
        const currency = new URL(route.request().url()).searchParams.get('currencyCode');
        if (!currency) return route.fulfill({ json: { code: 200, data: { blocked: false, reason: null } } });
        if (!retryReturnsWithdrawal) return route.fulfill({ status: 503, json: { message: 'Preview temporarily unavailable' } });
        return route.fulfill({ json: { code: 200, data: { blocked: true, reason: 'FLOCK_WITHDRAWAL_HOLD' } } });
      }));
      await expect(form.getByRole('status').filter({ hasText: '当前无休药阻断' })).toBeVisible();
      await expect(form.getByRole('button', { name: '保存草稿' })).toBeEnabled();
      await form.getByLabel('币种').selectOption('LAK');
      const preview = form.getByRole('region', { name: '财务试点预检' });
      await expect(preview).toContainText('暂不能确认应收资格');
      await expect(form.getByRole('button', { name: '保存草稿' })).toBeEnabled();
      retryReturnsWithdrawal = true;
      await form.getByRole('status').filter({ hasText: '过账时复核疗程及休药期' }).getByRole('button').click();
      await expect(form.getByRole('status').filter({ hasText: '疗程未结束或仍在休药期，请交兽医核对。' })).toBeVisible();
      await expect(preview).toHaveCount(0);
    });
  });
}

for (const scenario of ['created', 'late read', 'lost response', 'filtered', 'failed reads', 'conflict readback', 'stale before issue'] as const) {
  const title = scenario === 'stale before issue' ? 'finance workbench blocks issuance from a stale Web page'
    : `finance workbench reads the linked receivable after ${scenario}`;
  test(title, async ({ page }) => {
    const financeUser = { username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], permissions: ['MENU_FIN2_AR:V,E'] };
    await workspaceFixture(page, financeUser);
    const invoiceId = '677';
    const invoiceNo = 'AR-FLOCK-' + id;
    const invoice = {
      id: invoiceId, ar_no: invoiceNo, source_type: 'MANUAL', source_no: id,
      company_code: 'COMP-LAO-AGRI', customer_code: 'CUSTOMER', customer_name: 'Fixture customer',
      currency_code: 'CNY', amount_original: '5000.00', received_amount_original: '0.00',
      balance_amount_original: '5000.00', status: 'OPEN', collection_status: 'UNRECEIVED',
    };
    const delivery = {
      document_id: id, company_code: invoice.company_code, business_date: date, customer_code: invoice.customer_code,
      customer_name: invoice.customer_name, quantity: 500, unit_price: '10.000000', receipt_reference: 'SIGNED-677',
      settlement_amount: invoice.amount_original, currency_code: invoice.currency_code,
    };
    let created = false;
    let posts = 0;
    let reads = 0;
    let listReads = 0;
    let failList = scenario === 'failed reads';
    let failSummary = failList;
    let failDetail = failList;
    let releaseInitial!: () => void;
    let settleInitial!: () => void;
    const initialHeld = new Promise<void>(resolve => { releaseInitial = resolve; });
    const initialSettled = new Promise<void>(resolve => { settleInitial = resolve; });
    if (scenario === 'stale before issue') {
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: reads ? 409 : 204 }));
    }
    await page.route('**/api/v2/finance/ar/invoices?*', async route => {
      const status = new URL(route.request().url()).searchParams.get('status');
      const items = created && status !== 'RECEIVED' ? [invoice] : [];
      if (++listReads === 1 && scenario === 'late read') {
        await initialHeld;
        try {
          await route.fulfill({ json: { items, total: items.length, page: 1 } });
        } catch {
          // The browser can abort the superseded request before the old response is sent.
        } finally {
          settleInitial();
        }
        return;
      }
      if (created && failList) {
        failList = false;
        return route.fulfill({ status: 503, json: {} });
      }
      await route.fulfill({ json: { items, total: items.length, page: 1 } });
    });
    await page.route('**/api/v2/finance/ar/summary', route => {
      if (created && failSummary) {
        failSummary = false;
        return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({ json: {
        total_invoices: Number(created), open_invoices: Number(created),
        balance_amount_original: created ? '5000.00' : '0.00', byCurrency: created ? [{ currency_code: 'CNY' }] : [],
      } });
    });
    await page.route(url => url.pathname.endsWith('/ar/flock-settlements/' + id), route => {
      if (route.request().method() === 'POST') {
        posts++;
        if (scenario === 'conflict readback') return route.fulfill({ status: 409, json: { message: 'Confirm existing receivable' } });
        created = true;
        if (scenario === 'lost response') return route.abort('connectionreset');
      } else {
        reads++;
        if (scenario === 'conflict readback' && posts) return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({ json: {
        ...delivery, creation_status: created ? 'EXISTING' : 'READY',
        ...(created ? { invoice_id: invoiceId, ar_no: invoiceNo, collection_status: 'UNRECEIVED',
          received_amount: '0.00', outstanding_amount: '5000.00' } : {}),
      } });
    });
    await page.route('**/api/v2/finance/ar/invoices/' + invoiceId, route => {
      if (failDetail) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { ...invoice, invoice_date: date, due_date: null, allocations: [] } });
    });

    try {
      await page.goto('/finance2/ar');
      await expect.poll(() => listReads).toBeGreaterThan(0);
      if (scenario === 'filtered') await page.getByRole('button', { name: '已收清', exact: true }).click();
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      const input = lookup.getByRole('textbox', { name: '交付单号' });
      await input.fill(id.toUpperCase());
      await input.press('Enter');
      await expect(lookup.getByText('SIGNED-677')).toBeVisible();
      await lookup.getByRole('button', { name: '生成交付应收' }).click();
      await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click();
      if (scenario === 'stale before issue') {
        await expect(lookup.getByRole('alert')).toContainText('系统有新版本，请刷新页面后重新核对。');
        await expect(lookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);
        expect(posts).toBe(0);
        return;
      }
      if (scenario === 'conflict readback') {
        await expect(lookup.getByRole('alert')).toContainText('读取');
        await expect(lookup.getByRole('button', { name: '查询原单结果' })).toBeEnabled();
        await expect(lookup.getByRole('button', { name: /生成交付应收/ })).toHaveCount(0);
        expect(posts).toBe(1);
        return;
      }
      if (scenario === 'lost response') {
        await expect(lookup.getByRole('status').filter({ hasText: '提交结果待核' })).toBeVisible();
        expect(reads).toBe(1);
        await lookup.getByRole('button', { name: '查询原单结果' }).click();
      }
      await expect(lookup.getByText(invoiceNo, { exact: false })).toBeVisible();
      if (scenario === 'failed reads') {
        await page.getByRole('button', { name: '重试刷新列表' }).click();
        await page.getByRole('button', { name: '重试刷新汇总' }).click();
        await lookup.getByRole('button', { name: '查看应收' }).click();
        const retryDetail = page.getByRole('button', { name: '重试读取详情' });
        await expect(retryDetail).toBeVisible();
        failDetail = false;
        await retryDetail.click();
        await expect(page.getByRole('button', { name: '复制单据号' })).toBeVisible();
        await page.getByRole('button', { name: '关闭', exact: true }).click();
      }
      await expect(page.getByText('应收账单总数', { exact: true }).locator('../..')).toContainText('1');
      if (scenario === 'filtered') {
        await expect(page.getByText('此应收未显示在当前列表。')).toBeVisible();
        await expect(page.getByRole('cell', { name: invoiceNo })).toHaveCount(0);
        await lookup.getByRole('button', { name: '查看应收' }).click();
        await expect(page.getByText('应收发票详情')).toBeVisible();
        await expect(page.getByRole('button', { name: '关闭', exact: true })).toBeVisible();
        await page.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('button', { name: '清除筛选' }).click();
      }

      const row = page.getByRole('row').filter({ hasText: invoiceNo });
      await expect(row).toContainText('5,000.00');
      await expect(row).toContainText('待售鸡交付');
      if (scenario === 'late read') {
        releaseInitial();
        await initialSettled;
        await expect(row).toContainText(invoiceNo);
      }
      expect(posts).toBe(1);
    } finally {
      releaseInitial();
    }
  });
}

for (const device of ['desktop', 'mobile'] as const) {
  test.describe('Mongsai LAK receivable on ' + device, () => {
    if (device === 'mobile') test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test('shows approved quote and opens the same original-currency receivable', async ({ page }) => {
      await workspaceFixture(page, {
        username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
        permissions: ['MENU_FIN2_AR:V,E,A','MENU_FIN2_AR_LEDGER:V,E'],
      });
      const ar = {
        id: '677', source_type: 'MANUAL', source_no: id, ar_no: 'AR-FLOCK-' + id, company_code: 'COMP-LAO-AGRI',
        customer_code: 'CUSTOMER', customer_name: 'Fixture customer', currency_code: 'LAK', base_currency: 'CNY',
        invoice_date: '2026-12-05', exchange_rate: '0.00035783', flock_fx_quote_id: '17',
        amount_original: '500000.00', amount_base: '178.92', balance_amount_base: '178.92',
        received_amount_original: '0.00', balance_amount_original: '500000.00', status: 'OPEN', collection_status: 'UNRECEIVED',
      };
      let issued = false;
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
      await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({
        json: { items: issued ? [ar] : [], total: Number(issued), page: 1 },
      }));
      await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({
        json: { total_invoices: Number(issued), open_invoices: Number(issued),
          byCurrency: [{ currency_code: 'CNY', balance: '0' }, ...(issued ? [{ currency_code: 'LAK', balance: '500000' }] : [])] },
      }));
      await page.route('**/api/v2/finance/ar/invoices/677', route => route.fulfill({ json: { ...ar, allocations: [] } }));
      await page.route(url => url.pathname.endsWith('/ar/flock-settlements/' + id), async route => {
        if (route.request().method() === 'POST') {
          expect(new URL(route.request().url()).searchParams.get('quoteRevision')).toBe('1');
          issued = true;
        }
        await route.fulfill({ json: {
          document_id: id, company_code: ar.company_code, customer_code: ar.customer_code, customer_name: ar.customer_name,
          business_date: ar.invoice_date, receipt_reference: 'TEST-LAK', settlement_amount: ar.amount_original,
          currency_code: ar.currency_code, base_currency: ar.base_currency, exchange_rate: ar.exchange_rate, rate_date: ar.invoice_date,
          amount_base: ar.amount_base, quote_revision: 1,
          creation_status: issued ? 'EXISTING' : 'READY', collection_status: issued ? 'UNRECEIVED' : 'PENDING_FINANCE',
          ...(issued ? { invoice_id: ar.id, ar_no: ar.ar_no,
            received_amount: '0.00', outstanding_amount: ar.amount_original } : {}),
        } });
      });
      await page.goto('/finance2/ar');
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      const originalNumber = lookup.getByRole('textbox', { name: '交付单号' });
      await originalNumber.fill(id);
      await originalNumber.press('Enter');
      await expect(lookup).toContainText('500,000.00 LAK');
      await expect(lookup).toContainText('1 LAK = 0.00035783 CNY');
      await expect(lookup).toContainText('178.92 CNY');
      await expect(lookup.getByText('可开单 · 尚未生成应收')).toBeVisible();
      await expect(lookup.getByText('孟赛报价与记账期间')).toBeVisible();
      await lookup.getByRole('button', { name: '生成交付应收' }).click();
      await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click();
      await expect(lookup).toContainText(ar.ar_no);
      await expect(lookup).toContainText('178.92 CNY');
      await expect(page.getByRole('row', { name: new RegExp(ar.ar_no) })).toBeVisible();
      await lookup.getByRole('button', { name: '查看应收' }).click();
      const detail = page.getByRole('dialog');
      await expect(detail).toContainText('178.92');
      await expect(detail).toContainText('500,000.00');
    });

    test('deep-links an existing LAK receivable, keeps receipt currency bound, and shows both currency totals', async ({ page }) => {
      await workspaceFixture(page, {
        username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
        permissions: ['MENU_FIN2_AR:V,E,A','MENU_FIN2_AR_LEDGER:V,E'],
      });
      if (device === 'mobile') await page.addInitScript(() => localStorage.setItem('phoenix_theme', 'dark'));
      const original = '1030bdd4-a88c-4ba0-b764-302b20d30be8';
      const cnyDelivery = '2030bdd4-a88c-4ba0-b764-302b20d30be8';
      const lak = {
        id: '677', source_type: 'MANUAL', source_no: original, ar_no: 'AR-FLOCK-' + original,
        company_code: 'COMP-LAO-AGRI', customer_code: 'CUSTOMER', customer_name: 'Fixture customer',
        currency_code: 'LAK', base_currency: 'CNY', invoice_date: '2026-12-05', exchange_rate: '0.00035783',
        flock_fx_quote_id: '17', amount_original: '500000.00', amount_base: '178.92', balance_amount_base: '178.92',
        received_amount_original: '0.00', balance_amount_original: '500000.00', status: 'OPEN', collection_status: 'UNRECEIVED',
      };
      const cny = {
        ...lak, id: '678', source_no: 'CNY-ORDER', ar_no: 'AR-CNY-678', currency_code: 'CNY', base_currency: 'CNY',
        amount_original: '5000.00', amount_base: '5000.00', balance_amount_base: '5000.00', balance_amount_original: '5000.00',
        exchange_rate: undefined, flock_fx_quote_id: undefined,
      };
      let posts = 0;
      const settlementReads: string[] = [];
      const accountQueries: URL[] = [];
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
      await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({
        json: { items: [lak, cny], total: 2, page: 1 },
      }));
      await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({ json: {
        total_invoices: 2, open_invoices: 2, partial_invoices: 0, received_invoices: 0, overdue_invoices: 0,
        byCurrency: [
          { currency_code: 'CNY', amount: '5000.00', received: '0.00', balance: '5000.00', count: 1 },
          { currency_code: 'LAK', amount: '500000.00', received: '0.00', balance: '500000.00', count: 1 },
        ],
      } }));
      await page.route('**/api/v2/finance/ar/invoices/677', route => route.fulfill({ json: { ...lak, allocations: [] } }));
      await page.route('**/api/lookup/cash-accounts?*', route => {
        const url = new URL(route.request().url());
        accountQueries.push(url);
        const currency = url.searchParams.get('currency');
        return route.fulfill({ json: [{ accountCode: currency + '-BANK', accountName: currency + ' Bank', currencyCode: currency }] });
      });
      await page.route(url => url.pathname.endsWith('/ar/flock-settlements/' + original)
        || url.pathname.endsWith('/ar/flock-settlements/' + cnyDelivery), route => {
        if (route.request().method() === 'POST') posts++;
        const deliveryId = new URL(route.request().url()).pathname.split('/').at(-1) ?? '';
        settlementReads.push(deliveryId);
        const isLak = deliveryId === original;
        return route.fulfill({ json: isLak ? {
          document_id: original, company_code: lak.company_code, customer_code: lak.customer_code, customer_name: lak.customer_name,
          business_date: '2026-12-05', receipt_reference: 'cs', settlement_amount: lak.amount_original,
          currency_code: 'LAK', base_currency: 'CNY', exchange_rate: '0.00035783', rate_date: '2026-12-05', amount_base: '178.92',
          quote_revision: 1, creation_status: 'EXISTING', collection_status: lak.collection_status, invoice_id: lak.id, ar_no: lak.ar_no,
          received_amount: lak.received_amount_original, outstanding_amount: lak.balance_amount_original,
        } : {
          document_id: cnyDelivery, company_code: cny.company_code, customer_code: cny.customer_code, customer_name: cny.customer_name,
          business_date: '2026-12-05', receipt_reference: 'CNY-SIGNED', settlement_amount: cny.amount_original,
          currency_code: 'CNY', base_currency: 'CNY', creation_status: 'READY', collection_status: 'PENDING_FINANCE',
        } });
      });

      await page.goto('/finance2/ar?deliveryId=' + original);
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      await expect(lookup.getByRole('textbox', { name: '交付单号' })).toHaveValue(original);
      await expect(lookup).toContainText('cs');
      await expect(lookup).toContainText('500,000.00 LAK');
      await expect(lookup).toContainText('178.92 CNY');
      await expect(lookup.getByRole('button', { name: '查看应收' })).toBeVisible();
      if (device === 'mobile') {
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
        await expect.poll(() => lookup.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      }
      await expect.poll(() => settlementReads).toContain(original);

      const totals = page.getByRole('region', { name: '按原币汇总' });
      const cnyTotals = totals.getByRole('region', { name: 'CNY' });
      const lakTotals = totals.getByRole('region', { name: 'LAK' });
      await expect(cnyTotals).toContainText('应收金额');
      await expect(cnyTotals).toContainText('5,000.00 CNY');
      await expect(cnyTotals).toContainText('应收笔数');
      await expect(lakTotals).toContainText('500,000.00 LAK');
      await expect(lakTotals).toContainText('已收金额');
      await expect(lakTotals).toContainText('0.00 LAK');

      const lakRow = page.getByRole('row').filter({ hasText: lak.ar_no });
      const invoiceNumber = lakRow.getByRole('button', { name: lak.ar_no, exact: true });
      await invoiceNumber.focus();
      await page.keyboard.press('Enter');
      const detail = page.getByRole('dialog');
      await expect(detail).toContainText('应收发票详情');
      const startReceipt = detail.getByRole('button', { name: '录入收款' });
      await startReceipt.focus();
      await page.keyboard.press('Enter');
      const receipt = page.getByRole('dialog').filter({ hasText: '录入收款 — ' + lak.ar_no });
      await expect(receipt.locator('dl')).toContainText('收款币种');
      await expect(receipt.locator('dl')).toContainText('LAK');
      await expect(receipt.getByLabel('货币')).toHaveCount(0);
      const account = receipt.getByRole('combobox').last();
      await account.click();
      await expect(account.locator('option').filter({ hasText: /LAK Bank.*LAK/ })).toHaveCount(1);
      await expect(account.locator('option').filter({ hasText: /CNY Bank.*CNY/ })).toHaveCount(0);
      expect(accountQueries.some(url => url.searchParams.get('currency') === 'LAK'
        && url.searchParams.get('company') === lak.company_code)).toBe(true);

      await page.keyboard.press('Escape');
      await receipt.getByRole('button', { name: '取消', exact: true }).click();
      await expect(receipt).toBeHidden();
      await detail.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(detail).toBeHidden();
      await lookup.getByRole('textbox', { name: '交付单号' }).fill(cnyDelivery);
      await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
      await expect(lookup).toContainText('CNY-SIGNED');
      await expect(lookup).toContainText('可开单 · 尚未生成应收');
      await expect(lookup.getByText('孟赛报价与记账期间')).toHaveCount(0);
      await expect(lookup).not.toContainText('1 CNY =');
      expect(settlementReads).toContain(cnyDelivery);

      Object.assign(lak, {
        status: 'RECEIVED', collection_status: 'RECEIVED', received_amount_original: lak.amount_original,
        balance_amount_original: '0.00', balance_amount_base: '0.00',
      });
      await lookup.getByRole('textbox', { name: '交付单号' }).fill(original);
      await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
      await expect(lookup.getByRole('status')).toContainText('已收清');
      await expect(lookup.getByRole('definition').filter({ hasText: /^500,000\.00 LAK$/ })).toHaveCount(2);
      await expect(lookup.getByRole('definition').filter({ hasText: /^0\.00 LAK$/ })).toBeVisible();
      await expect(lookup).toContainText('178.92 CNY');
      await lookup.getByRole('button', { name: '查看应收' }).click();
      await expect(page.getByRole('dialog')).toContainText(lak.ar_no);
      await expect(page.getByRole('dialog').getByRole('button', { name: '录入收款' })).toHaveCount(0);
      expect(posts).toBe(0);
    });

    test('reads persisted FX settings and rechecks the original in shadow mode', async ({ page }) => {
      await workspaceFixture(page, {
        username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
        permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'],
      });
      const original = '1030bdd4-a88c-4ba0-b764-302b20d30be8';
      const requests: string[] = [];
      const controlDates: string[] = [];
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
      await page.route('**/api/v2/finance/ar/flock-fx/**', route => {
        requests.push(route.request().method());
        const date = new URL(route.request().url()).searchParams.get('date');
        if (date) controlDates.push(date);
        expect(date).toBe('2026-12-08');
        return route.fulfill({ json: {
          can_manage: false,
          can_approve_quote: false,
          period: { state: 'OPEN', version: 1 },
          quote: null,
        } });
      });
      await page.route('**/api/v2/finance/ar/flock-settlements/' + original, route => {
        requests.push(route.request().method());
        return route.fulfill({ json: {
          document_id: original, company_code: 'COMP-LAO-AGRI', business_date: '2026-12-08', receipt_reference: '151515',
          settlement_amount: '500000.00', currency_code: 'LAK', collection_status: 'PENDING_FINANCE',
          creation_status: 'OUT_OF_SCOPE', reason_code: 'FX_QUOTE_MISSING',
        } });
      });
      await page.goto('/finance2/ar');
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      const originalNumber = lookup.getByRole('textbox', { name: '交付单号' });
      await originalNumber.fill(original);
      await originalNumber.press('Enter');
      await expect(lookup.getByText('已过账 · 待财务核对')).toBeVisible();
      await lookup.getByText('孟赛报价与记账期间').click();
      await expect(lookup.getByText(/影子模式下，报价与期间配置只读/)).toBeVisible();
      const quoteControls = lookup.getByRole('region', { name: '核准报价' });
      await expect(quoteControls.getByText(/该日缺少已批准的 LAK→CNY 报价。 · 2026-12-08/)).toBeVisible();
      await expect(lookup.getByText(/2026-12 · 记账期间已开放 · #1/)).toBeVisible();
      await expect(lookup.getByRole('button', { name: '批准报价' })).toHaveCount(0);
      await expect(lookup.getByLabel('报价日期')).toHaveValue('2026-12-08');
      await expect(lookup.getByLabel('汇率（CNY/LAK）')).toHaveCount(0);
      await expect(lookup.getByLabel('报价来源或审批凭据编号')).toHaveCount(0);
      await expect.poll(() => requests.length).toBe(2);
      expect(requests).toEqual(['GET', 'GET']);

      await lookup.getByRole('button', { name: '重新核对配置与原单' }).click();
      await expect(lookup.getByText(/2026-12-08 · 该日缺少已批准的 LAK→CNY 报价/)).toBeVisible();
      await expect(lookup.getByRole('button', { name: '查看应收' })).toHaveCount(0);
      expect(requests).toEqual(['GET', 'GET', 'GET', 'GET']);
      expect(controlDates.every(date => date === '2026-12-08')).toBe(true);
    });

    test('requires a sourced daily quote confirmation and keeps lookup read-only', async ({ page }) => {
      await workspaceFixture(page, {
        username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
        permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'],
      });
      const original = 'f2b114d2-fd83-43c5-aaa9-9f2efe5c71be';
      const controlDates: string[] = [];
      const settlementMethods: string[] = [];
      const quoteWrites: { url: URL; body: Record<string, unknown> }[] = [];
      let approvedDailyQuote = false;
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
      await page.route('**/api/v2/finance/ar/invoices?*', route => route.fulfill({ json: { items: [], total: 0 } }));
      await page.route('**/api/v2/finance/ar/summary', route => route.fulfill({ json: { total_invoices: 0, open_invoices: 0 } }));
      await page.route('**/api/v2/finance/ar/flock-fx/controls?*', route => {
        const url = new URL(route.request().url());
        const requestedDate = url.searchParams.get('date') ?? '';
        controlDates.push(requestedDate);
        const historical = requestedDate === '2026-12-05';
        const quote = historical ? {
          rate: '0.00035783', rate_date: '2026-12-05', revision: 1,
          source_reference: 'ISSUE-677-SYNTHETIC-2026-12-05',
        } : approvedDailyQuote ? {
          rate: '0.00035000', rate_date: '2026-12-08', revision: 1,
          source_reference: 'E2E-SYNTHETIC-2026-12-08-DAILY-01',
        } : null;
        return route.fulfill({ json: {
          quote, period: { state: 'OPEN', period_month: '2026-12', version: 1, source_reference: 'PILOT-DEC-2026' },
          can_manage: true, can_approve_quote: !approvedDailyQuote,
        } });
      });
      await page.route('**/api/v2/finance/ar/flock-fx/quotes', async route => {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        quoteWrites.push({ url: new URL(route.request().url()), body });
        expect(body).toEqual({ rateDate: '2026-12-08', rate: '0.00035', sourceReference: 'E2E-SYNTHETIC-2026-12-08-DAILY-01', expectedRevision: 0 });
        approvedDailyQuote = true;
        await route.fulfill({ json: { rate: '0.00035', rate_date: '2026-12-08', revision: 1,
          source_reference: 'E2E-SYNTHETIC-2026-12-08-DAILY-01' } });
      });
      await page.route('**/api/v2/finance/ar/flock-settlements/' + original, route => {
        settlementMethods.push(route.request().method());
        const quoteReady = approvedDailyQuote;
        return route.fulfill({ json: {
          document_id: original, company_code: 'COMP-LAO-AGRI', business_date: '2026-12-08',
          customer_code: 'CUS-00002', customer_name: '测试客户2', receipt_reference: '151515',
          settlement_amount: '20000.00', currency_code: 'LAK', base_currency: quoteReady ? 'CNY' : undefined,
          exchange_rate: quoteReady ? '0.00035' : undefined, rate_date: quoteReady ? '2026-12-08' : undefined,
          amount_base: quoteReady ? '7.00' : undefined, quote_revision: quoteReady ? 1 : undefined,
          collection_status: 'PENDING_FINANCE', creation_status: quoteReady ? 'READY' : 'OUT_OF_SCOPE',
          reason_code: quoteReady ? undefined : 'FX_QUOTE_MISSING',
        } });
      });

      await page.goto('/finance2/ar');
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      const deliveryNumber = lookup.getByRole('textbox', { name: '交付单号' });
      await deliveryNumber.fill(original);
      await deliveryNumber.press('Enter');
      await expect(lookup).toContainText('151515');
      await expect(lookup).toContainText('20,000.00 LAK');
      await expect(lookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);
      await lookup.getByText('孟赛报价与记账期间').click();
      const quoteDate = lookup.getByLabel('报价日期');
      const quoteControls = lookup.getByRole('region', { name: '核准报价' });
      await expect(quoteDate).toHaveValue('2026-12-08');
      await expect(quoteControls.getByText(/该日缺少已批准的 LAK→CNY 报价。 · 2026-12-08/)).toBeVisible();
      await expect(lookup.getByLabel('报价方向')).toHaveValue('1 LAK = ___ CNY');

      // The 12/05 synthetic fixture remains visible for its own date only.
      await quoteDate.fill('2026-12-05');
      await expect(quoteControls.getByText(/历史合成测试报价/)).toBeVisible();
      await expect(quoteControls.getByText(/ISSUE-677-SYNTHETIC-2026-12-05/)).toBeVisible();
      await expect(quoteControls.getByLabel('汇率（CNY/LAK）')).toHaveValue('');
      await expect(quoteControls.getByLabel('报价来源或审批凭据编号')).toHaveValue('');
      const approveHistorical = quoteControls.getByRole('button', { name: '批准报价' });
      await expect(approveHistorical).toBeDisabled();
      await quoteControls.getByLabel('汇率（CNY/LAK）').fill('0.00035783');
      await quoteControls.getByLabel('报价来源或审批凭据编号').fill('E2E-SYNTHETIC-HISTORICAL-OVERRIDE');
      await expect(approveHistorical).toBeEnabled();
      await quoteDate.fill('2026-12-08');
      await expect(quoteControls.getByText(/该日缺少已批准的 LAK→CNY 报价。 · 2026-12-08/)).toBeVisible();

      await lookup.getByLabel('汇率（CNY/LAK）').fill('0.00035');
      await quoteControls.getByLabel('报价来源或审批凭据编号').fill('E2E-SYNTHETIC-2026-12-08-DAILY-01');
      const approve = quoteControls.getByRole('button', { name: '批准报价' });
      await expect(approve).toBeEnabled();
      await approve.click();
      const confirmation = page.getByRole('dialog').filter({ hasText: 'COMP-LAO-AGRI · 2026-12-08' });
      await expect(confirmation).toContainText('1 LAK = 0.00035 CNY');
      await expect(confirmation).toContainText('E2E-SYNTHETIC-2026-12-08-DAILY-01');
      await confirmation.getByRole('button', { name: '取消', exact: true }).click();
      await expect(confirmation).toBeHidden();
      expect(quoteWrites).toHaveLength(0);
      expect(settlementMethods.every(method => method === 'GET')).toBe(true);
      await expect(lookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);

      await approve.click();
      await page.getByRole('dialog').filter({ hasText: 'COMP-LAO-AGRI · 2026-12-08' })
        .getByRole('button', { name: '确认', exact: true }).click();
      await expect(quoteControls.getByText(/报价已批准 · 2026-12-08 · 1 LAK = 0.00035000 CNY · #1/)).toBeVisible();
      await expect(lookup.getByText('可开单 · 尚未生成应收')).toBeVisible();
      await expect(lookup).toContainText('7.00 CNY');
      await expect(lookup.getByRole('button', { name: '生成交付应收' })).toBeVisible();
      expect(quoteWrites).toHaveLength(1);
      expect(controlDates).toEqual(expect.arrayContaining(['2026-12-05', '2026-12-08']));
      expect(settlementMethods.every(method => method === 'GET')).toBe(true);
    });

    test('closes the period confirmation after opening the authorized test month', async ({ page }) => {
      await workspaceFixture(page, {
        username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
        permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'],
      });
      const original = 'f2b114d2-fd83-43c5-aaa9-9f2efe5c71be';
      let periodOpened = false;
      const periodWrites: Record<string, unknown>[] = [];
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
      await page.route('**/api/v2/finance/ar/flock-fx/controls?*', route => route.fulfill({ json: {
        quote: null, period: periodOpened ? { state: 'OPEN', period_month: '2026-12', version: 1,
          source_reference: 'ISSUE-677-SYNTHETIC-2026-12-05' } : null,
        can_manage: true, can_approve_quote: false,
      } }));
      await page.route('**/api/v2/finance/ar/flock-fx/periods', async route => {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        periodWrites.push(body);
        expect(body).toEqual({ month: '2026-12', state: 'OPEN', expectedVersion: 0,
          sourceReference: 'ISSUE-677-SYNTHETIC-2026-12-05' });
        periodOpened = true;
        await route.fulfill({ json: { state: 'OPEN', period_month: '2026-12', version: 1,
          source_reference: 'ISSUE-677-SYNTHETIC-2026-12-05' } });
      });
      await page.route('**/api/v2/finance/ar/flock-settlements/' + original, route => route.fulfill({ json: {
        document_id: original, company_code: 'COMP-LAO-AGRI', business_date: '2026-12-08', receipt_reference: '151515',
        settlement_amount: '20000.00', currency_code: 'LAK', collection_status: 'PENDING_FINANCE',
        creation_status: 'OUT_OF_SCOPE', reason_code: 'FX_QUOTE_MISSING',
      } }));

      await page.goto('/finance2/ar');
      const lookup = page.getByRole('region', { name: '按交付单号办理' });
      await lookup.getByRole('textbox', { name: '交付单号' }).fill(original);
      await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
      await lookup.getByText('孟赛报价与记账期间').click();
      const periodCard = lookup.getByRole('region', { name: '孟赛报价与记账期间' });
      const openPeriod = periodCard.getByRole('button', { name: '开放已授权的 2026 年 12 月测试期间' });
      await openPeriod.click();
      const confirmation = page.getByRole('dialog').filter({ hasText: 'COMP-LAO-AGRI · 2026-12' });
      await expect(confirmation).toContainText('ISSUE-677-SYNTHETIC-2026-12-05');
      await confirmation.getByRole('button', { name: '取消', exact: true }).click();
      await expect(confirmation).toBeHidden();
      expect(periodWrites).toHaveLength(0);

      await openPeriod.click();
      await page.getByRole('dialog').filter({ hasText: 'COMP-LAO-AGRI · 2026-12' })
        .getByRole('button', { name: '确认', exact: true }).click();
      await expect(confirmation).toBeHidden();
      await expect(periodCard).toContainText('2026-12 · 记账期间已开放 · #1');
      expect(periodWrites).toHaveLength(1);
      await expect(lookup.getByRole('button', { name: '生成交付应收' })).toHaveCount(0);
    });

    test('ignores an older FX settings response after searching for another delivery', async ({ page }) => {
      await workspaceFixture(page, {
        username: 'fixture-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
        permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'],
      });
      const nextOriginal = '1030bdd4-a88c-4ba0-b764-302b20d30be8';
      let oldReads = 0;
      let releaseControls = () => {};
      const holdControls = new Promise<void>(resolve => { releaseControls = resolve; });
      await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
      await page.route('**/api/v2/finance/ar/flock-fx/controls?*', async route => {
        await holdControls;
        await route.fulfill({ json: { quote: null, period: null, can_manage: true } });
      });
      await page.route('**/api/v2/finance/ar/flock-settlements/*', route => {
        const documentId = new URL(route.request().url()).pathname.split('/').at(-1);
        if (documentId === id) oldReads++;
        return route.fulfill({ json: {
          document_id: documentId, company_code: 'COMP-LAO-AGRI', business_date: documentId === nextOriginal ? '2026-12-08' : '2026-12-05', receipt_reference: documentId === id ? 'old' : 'cs',
          settlement_amount: '500000.00', currency_code: 'LAK', collection_status: 'PENDING_FINANCE',
          creation_status: 'OUT_OF_SCOPE', reason_code: 'FX_PERIOD_NOT_CONFIGURED',
        } });
      });
      try {
        await page.goto('/finance2/ar');
        const lookup = page.getByRole('region', { name: '按交付单号办理' });
        const originalNumber = lookup.getByRole('textbox', { name: '交付单号' });
        await originalNumber.fill(id);
        await originalNumber.press('Enter');
        const controlsRequested = page.waitForRequest('**/api/v2/finance/ar/flock-fx/controls?*');
        await lookup.getByText('孟赛报价与记账期间').click();
        const request = await controlsRequested;
        const settled = new Promise<void>(resolve => {
          const finish = (candidate: typeof request) => { if (candidate === request) resolve(); };
          page.on('requestfinished', finish);
          page.on('requestfailed', finish);
        });
        await originalNumber.fill(nextOriginal);
        await originalNumber.press('Enter');
        await expect(lookup.getByText('cs', { exact: true })).toBeVisible();
        releaseControls();
        await settled;
        await lookup.getByText('原单信息', { exact: true }).click();
        await expect(lookup.getByText(nextOriginal, { exact: true })).toBeVisible();
        expect(oldReads).toBe(1);
      } finally {
        releaseControls();
      }
    });
  });
}
