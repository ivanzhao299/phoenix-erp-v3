import { expect } from '@playwright/test';
import { test } from './support/browser-test';
import { authenticateMockPage } from './support/auth';

const documentId = '50d11d2a-0139-43c5-9e65-041f9517c0a1';
const companyCode = 'COMP-LAO-AGRI';
const date = '2026-12-08';
const base = '/api/v2/finance/ar/company-flock-fx';
const finance = { username: 'company-fx-reviewer', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'],
  companyCodes: [companyCode], permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'] };

async function fixture(page: Parameters<typeof authenticateMockPage>[0], lakEligible = true) {
  await authenticateMockPage(page, finance);
  let period: Record<string, unknown> | null = { company_code: companyCode, period_month: '2026-12-01', state: 'OPEN', version: 4,
    source_reference: 'LEGACY-PERIOD', control_purpose: 'LEGACY_UNVERIFIED', request_key: 'legacy' };
  let quote: Record<string, unknown> | null = { company_code: companyCode, rate_date: date, rate: '0.00099999', revision: 2,
    source_reference: 'LEGACY-QUOTE', control_purpose: 'LEGACY_UNVERIFIED', request_key: 'legacy' };
  let active: Record<string, unknown> | null = null;
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    const body = method === 'POST' ? route.request().postDataJSON() as Record<string, unknown> : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === '/api/v2/finance/ar/flock-settlements/' + documentId) return json({
      document_id: documentId, company_code: companyCode, company_currency_rollout: true, business_date: date,
      customer_code: 'CUS-77', customer_name: '测试客户', receipt_reference: 'RECEIPT-77', quantity: 20,
      unit_price: '1000.00', settlement_amount: '20000.00', currency_code: 'LAK',
      creation_status: 'OUT_OF_SCOPE', reason_code: 'FX_QUOTE_TEST_ONLY', collection_status: 'PENDING_FINANCE',
    });
    if (path === base + '/controls') return json({ company_code: companyCode, currency_pair: 'LAK/CNY', functional_currency: 'CNY',
      finance_time_zone: 'Asia/Vientiane', rate_date: url.searchParams.get('rateDate'), currency_eligible_for_new_business: lakEligible,
      can_manage: true, can_open_production_period: true,
      quote: quote?.control_purpose === 'PRODUCTION' ? quote : null, latest_quote_snapshot: quote, period });
    if (path === base + '/runtime') return json({
      company_code: companyCode, currency_code: url.searchParams.get('currencyCode'), finance_date: date, current_version: active ? 1 : 0,
      event: active, can_manage: true, ready: true, blockers: [],
    });
    if (path === base + '/runtime-events' && method === 'POST') {
      expect(body).toMatchObject({ companyCode, currencyCode: 'LAK', action: 'ACTIVATED', expectedFinanceDate: date,
        sourceReference: 'FIN-RELEASE', expectedVersion: 0 });
      active = { action: 'ACTIVATED' };
      return json(active);
    }
    if (path === base + '/periods' && method === 'POST') {
      expect(body).toMatchObject({ companyCode, periodMonth: '2026-12-01', sourceReference: 'FIN-PERIOD-2026-12', expectedVersion: 4 });
      expect(typeof body?.requestKey).toBe('string');
      period = { company_code: companyCode, period_month: '2026-12-01', state: 'OPEN', version: 5,
        source_reference: 'FIN-PERIOD-2026-12', control_purpose: 'PRODUCTION', request_key: String(body?.requestKey) };
      return json(period);
    }
    if (path === base + '/quotes' && method === 'POST') {
      expect(body).toMatchObject({ companyCode, rateDate: date, rate: '0.00035783', sourceReference: 'FIN-RATE-2026-12-08', expectedRevision: 2 });
      expect(typeof body?.requestKey).toBe('string');
      quote = { company_code: companyCode, rate_date: date, rate: '0.00035783', revision: 3,
        source_reference: 'FIN-RATE-2026-12-08', control_purpose: 'PRODUCTION', request_key: String(body?.requestKey) };
      return json(quote);
    }
    if (path === '/api/v2/finance/ar/summary') return json({ total_invoices: 0, open_invoices: 0, partial_invoices: 0, received_invoices: 0, overdue_invoices: 0, byCurrency: [] });
    if (path === '/api/v2/finance/ar/invoices') return json({ items: [], total: 0, page: 1 });
    if (path === '/api/v2/finance/ar/receipts') return json({ items: [], total: 0, page: 1 });
    if (path.startsWith('/api/v2/finance/ar/')) return json({ items: [], total: 0, data: [] });
    return json([]);
  });
  await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
  return calls;
}

test('rollout controls use company-scoped production paths and never post a period close', async ({ page }) => {
  const calls = await fixture(page);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/finance2/ar');
  const lookup = page.getByRole('region', { name: '按交付单号办理' });
  await lookup.getByRole('textbox', { name: '交付单号' }).fill(documentId);
  await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
  await expect(lookup).toContainText('20,000.00 LAK');
  await lookup.getByText('公司 LAK 报价与记账期间').click();
  await expect(lookup).toContainText('符合资格');
  await expect(lookup).toContainText('存在非生产报价记录，但不展示或沿用其汇率');
  await expect(lookup).toContainText('存在旧记账期间记录，尚未核验为生产期间');
  await expect(lookup).not.toContainText('0.00099999');

  await lookup.getByLabel('期间审批依据编号').fill('FIN-PERIOD-2026-12');
  await lookup.getByRole('button', { name: '开放公司生产记账期间' }).click();
  const periodDialog = page.getByRole('dialog').filter({ hasText: `${companyCode} · 2026-12` });
  await periodDialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(lookup).toContainText('记账期间已开放');

  await lookup.getByLabel('汇率（CNY/LAK）').fill('0.00035783');
  await lookup.getByLabel('报价来源或审批凭据编号').fill('FIN-RATE-2026-12-08');
  await lookup.getByRole('button', { name: '批准报价' }).click();
  await page.getByRole('dialog').filter({ hasText: `${companyCode} · ${date}` })
    .getByRole('button', { name: '确认', exact: true }).click();
  await expect(lookup).toContainText('1 LAK = 0.00035783 CNY · #3');
  expect(calls.some(call => call.method === 'POST' && call.path === base + '/periods')).toBe(true);
  expect(calls.some(call => call.method === 'POST' && call.path === base + '/quotes')).toBe(true);
  expect(calls.some(call => call.method === 'POST' && call.path === '/api/v2/finance/ar/flock-fx/periods')).toBe(false);
  expect(calls.some(call => call.method === 'POST' && call.path === '/api/v2/finance/ar/flock-fx/quotes')).toBe(false);
});

test('rollout control card fits mobile viewport and only shows its matching company/date', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/finance2/ar');
  const lookup = page.getByRole('region', { name: '按交付单号办理' });
  await lookup.getByRole('textbox', { name: '交付单号' }).fill(documentId);
  await lookup.getByRole('textbox', { name: '交付单号' }).press('Enter');
  await lookup.getByText('公司 LAK 报价与记账期间').click();
  await expect(lookup).toContainText('现行公司币种资格');
  await expect(lookup.getByLabel('报价日期')).toHaveValue(date);
  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(pageOverflow).toBe(false);
});

test('company currency runtime activation uses the displayed Lao release day and requires explicit confirmation', async ({ page }) => {
  const calls = await fixture(page);
  await page.goto('/finance2/ar');
  const approvals = page.getByRole('region', { name: '公司币种资格审批' });
  await approvals.getByText('公司币种生产启用', { exact: true }).click();
  await expect(approvals).toContainText(`${companyCode} · LAK · ${date} · 尚未切换`);
  await expect(approvals.getByRole('button', { name: '启用此公司币种' })).toBeDisabled();
  await approvals.getByLabel('上线或暂停依据').fill('FIN-RELEASE');
  await approvals.getByRole('button', { name: '启用此公司币种' }).click();
  expect(calls.some(call => call.path === base + '/runtime-events')).toBe(false);
  await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click();
  await expect(approvals).toContainText(`${companyCode} · LAK · ${date} · 已启用`);
  expect(calls.filter(call => call.path === base + '/runtime-events')).toHaveLength(1);
});

test('CNY-first can prepare the production period before LAK qualification', async ({ page }) => {
  await fixture(page, false);
  await page.goto('/finance2/ar');
  const approvals = page.getByRole('region', { name: '公司币种资格审批' });
  await approvals.getByRole('combobox', { name: '原币' }).selectOption('CNY');
  await approvals.getByText('公司币种生产启用', { exact: true }).click();
  await expect(approvals).toContainText(`${companyCode} · CNY · ${date} · 尚未切换`);
  await approvals.getByText('公司 LAK 报价与记账期间', { exact: true }).click();
  await expect(approvals).toContainText('不符合资格');
  await expect(approvals.getByRole('button', { name: '开放公司生产记账期间' })).toBeVisible();
  await expect(approvals.getByLabel('汇率（CNY/LAK）')).toHaveCount(0);
});
