import { expect } from '@playwright/test';
import { test } from './support/browser-test';
import { authenticateMockPage } from './support/auth';

const base = '/api/v2/finance/ar/flock-policies';
const finance = {
  username: 'policy-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], companyCodes: ['COMP-LAO-AGRI'],
  permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'],
};

async function prepare(page: Parameters<typeof authenticateMockPage>[0], submitFailure?: { status: number; message: string }) {
  await authenticateMockPage(page, finance);
  const calls: { method: string; path: string; body?: unknown }[] = [];
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    const body = route.request().postDataJSON();
    calls.push({ method, path, body });
    const json = (data: unknown) => route.fulfill({ json: data });
    if (path === base + '/requests' && method === 'POST' && submitFailure) {
      return route.fulfill({ status: submitFailure.status, json: { message: submitFailure.message } });
    }
    if (path === '/api/lookup/companies') return json([{ companyCode: 'COMP-LAO-AGRI', orgNameCn: '孟赛公司' }]);
    if (path === base) return json({
      current_version: 1, can_submit: true, can_decide: true, functional_currency: 'CNY',
      items: [{ company_code: 'COMP-LAO-AGRI', currency_code: 'LAK', request_version: 1, current_version: 1,
        valid_from: '2026-12-01', valid_through_exclusive: '2027-01-01', approval_reference: 'FIN-TEST-1',
        submitted_by: 'other-user', decision: 'PENDING_APPROVAL', status: 'PENDING_APPROVAL', can_decide: true }],
    });
    if (path === base + '/preview') return json({ company_code: 'COMP-LAO-AGRI', currency_code: 'LAK',
      functional_currency: 'CNY', finance_time_zone: 'Asia/Vientiane', business_date: url.searchParams.get('businessDate'),
      status: 'PENDING_APPROVAL', current_version: 1, policy: null,
      legacy: { allowed: false, reason: 'LEGACY_RULE_BLOCKED' }, comparison: 'DIFFERENT', runtime: 'LEGACY' });
    if (path === '/api/v2/finance/ar/summary') return json({ total_invoices: 0, open_invoices: 0, partial_invoices: 0, received_invoices: 0, overdue_invoices: 0, byCurrency: [] });
    if (path === '/api/v2/finance/ar/invoices') return json({ items: [], total: 0, page: 1 });
    if (path === '/api/v2/finance/ar/receipts') return json({ items: [], total: 0, page: 1 });
    if (path.startsWith('/api/v2/finance/ar/')) return json({ items: [], total: 0, data: [] });
    return json([]);
  });
  return calls;
}

test('desktop policy workspace shows approval state separately from legacy runtime and submits a request', async ({ page }) => {
  const calls = await prepare(page);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/finance2/ar');
  const panel = page.getByRole('region', { name: '公司币种资格审批' });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('当前农场交付和财务开单仍按现行运行规则判断');
  await expect(panel).toContainText('与审批配置对比');
  await expect(panel).toContainText('待审批');
  await expect(panel.getByRole('button', { name: '批准' })).toBeVisible();
  const submit = panel.getByRole('button', { name: '提交审批' });
  const endDate = panel.getByLabel('有效截止日（不含）');
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveCSS('opacity', '0.55');
  await expect(endDate).toHaveAccessibleDescription(/请填写完整/);
  await panel.getByLabel('有效起始日').fill('2026-12-10');
  await endDate.fill('2026-12-10');
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAccessibleDescription(/须晚于起始日/);
  await endDate.fill('2027-01-08');
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveAccessibleDescription(/请填写审批依据/);
  expect(calls.some(call => call.method === 'POST' && call.path === base + '/requests')).toBe(false);
  await panel.getByLabel('审批依据编号').fill('FIN-REQUEST-1');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '确认' }).click();
  await expect.poll(() => calls.find(call => call.method === 'POST' && call.path === base + '/requests')?.body)
    .toMatchObject({ companyCode: 'COMP-LAO-AGRI', currencyCode: 'LAK', validThroughExclusive: '2027-01-08' });
  await expect(panel).toContainText('操作已完成');
});

test('mobile policy keeps the submission error visible through automatic and manual refresh', async ({ page }) => {
  const message = '当前申请版本已更新，请核对审批列表';
  const calls = await prepare(page, { status: 409, message });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/finance2/ar');
  const panel = page.getByRole('region', { name: '公司币种资格审批' });
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('公司')).toBeVisible();
  await expect(panel.getByLabel('原币')).toBeVisible();
  const submit = panel.getByRole('button', { name: '提交审批' });
  await expect(submit).toBeDisabled();
  await expect(panel.getByText('请填写完整的起始日和截止日，可用日历选择。')).toBeVisible();
  await panel.getByLabel('有效起始日').fill('2026-12-10');
  await panel.getByLabel('有效截止日（不含）').fill('2027-01-08');
  await panel.getByLabel('审批依据编号').fill('FIN-REQUEST-1');
  await submit.click();
  const dialog = page.getByRole('dialog');
  const readCount = () => calls.filter(call => call.method === 'GET' && call.path === base + '/preview').length;
  const readsBeforeSubmit = readCount();
  await dialog.getByRole('button', { name: '确认' }).click();
  await expect.poll(readCount).toBeGreaterThan(readsBeforeSubmit);
  await expect(dialog.getByRole('alert')).toContainText(message);
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(panel.getByRole('alert')).toContainText(message);
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText(message);
  await expect(panel.getByLabel('审批依据编号')).toHaveValue('FIN-REQUEST-1');
  await panel.getByRole('combobox', { name: '原币' }).selectOption('CNY');
  await expect(panel.getByRole('alert').filter({ hasText: message })).toHaveCount(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});
