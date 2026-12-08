import { expect } from '@playwright/test';
import { test } from './support/browser-test';
import { authenticateMockPage } from './support/auth';

const base = '/api/v2/finance/ar/flock-policies';
const finance = {
  username: 'policy-finance', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], companyCodes: ['COMP-LAO-AGRI'],
  permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'],
};

async function prepare(page: Parameters<typeof authenticateMockPage>[0]) {
  await authenticateMockPage(page, finance);
  const calls: { method: string; path: string; body?: unknown }[] = [];
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    const body = route.request().postDataJSON();
    calls.push({ method, path, body });
    const json = (data: unknown) => route.fulfill({ json: data });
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
  await panel.getByLabel('有效起始日').fill('2026-12-10');
  await panel.getByLabel('有效截止日（不含）').fill('2027-01-01');
  await panel.getByLabel('审批依据编号').fill('FIN-REQUEST-1');
  await panel.getByRole('button', { name: '提交审批' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '确认' }).click();
  await expect.poll(() => calls.some(call => call.method === 'POST' && call.path === base + '/requests')).toBe(true);
});

test('mobile policy workspace remains readable without horizontal page overflow', async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/finance2/ar');
  const panel = page.getByRole('region', { name: '公司币种资格审批' });
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('公司')).toBeVisible();
  await expect(panel.getByLabel('原币')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});
