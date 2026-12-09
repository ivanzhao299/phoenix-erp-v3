import { expect } from '@playwright/test';
import { test } from './support/browser-test';
import { authenticateMockPage } from './support/auth';

const companyCode = 'COMP-LAO-AGRI';
const base = '/api/v2/finance/ar/manual-fx';
const finance = { username: 'fx-maker', role: 'ROLE_FINANCE', roles: ['ROLE_FINANCE'], companyCodes: [companyCode],
  permissions: ['MENU_FIN2_AR:V,E,A', 'MENU_FIN2_AR_LEDGER:V,E'] };

async function setup(page: Parameters<typeof authenticateMockPage>[0], periodClosed = false) {
  await authenticateMockPage(page, finance);
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  let quoteRevision = 2;
  let postAttempts = 0;
  let decisionAttempts = 0;
  const noExistingQuotes = periodClosed;
  const row = { id: 'req-1', kind: 'PUBLISH', valid_from: '2026-12-08', valid_through: '2026-12-09', rate: '0.00029500',
    source_reference: 'FIN-RATE-DEC', submitted_by: 'other-maker', submitted_at: '2026-12-09T08:00:00Z', status: 'PENDING_APPROVAL', can_decide: true };
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()); const path = url.pathname; const method = route.request().method();
    const body = method === 'POST' ? route.request().postDataJSON() as Record<string, unknown> : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === '/api/v2/finance/ar/company-flock-fx/runtime') return json({ company_code: companyCode, currency_code: url.searchParams.get('currencyCode'),
      finance_date: '2026-12-09', current_version: 1, event: { action: 'ACTIVATED' }, can_manage: false, ready: true, blockers: [] });
    if (path === base + '/requests' && method === 'GET') return json({ items: [row], finance_date: '2026-12-09', can_submit: true });
    if (path === base + '/preview') return json({ finance_date: '2026-12-09', days: noExistingQuotes ? [
      { date: '2026-12-09', quote_revision: null, decision_version: null, state: 'AVAILABLE',
        ...(periodClosed ? { blocker: 'PERIOD_NOT_OPEN' } : {}) },
    ] : [
      { date: '2026-12-08', quote_revision: 1, decision_version: null, state: 'QUOTE_EXISTS', rate: '0.00030000' },
      { date: '2026-12-09', quote_revision: quoteRevision, decision_version: 1, state: 'QUOTE_EXISTS', rate: '0.00030000' },
    ] });
    if (path === base + '/requests' && method === 'POST') {
      if (noExistingQuotes) return json({ ...row, id: 'req-new', status: 'PENDING_APPROVAL' });
      postAttempts += 1;
      if (postAttempts === 1) return route.fulfill({ status: 409, json: { message: '报价版本已变化，请重新预览' } });
      if (postAttempts === 2) return route.fulfill({ status: 503, json: { message: '暂时不可用' } });
      return json({ ...row, id: 'req-new', status: 'PENDING_APPROVAL' });
    }
    if (path === base + '/requests/req-1/decisions' && method === 'POST') {
      decisionAttempts += 1;
      if (decisionAttempts === 1) return route.fulfill({ status: 503, json: { message: '暂时不可用' } });
      return json({ ...row, status: body?.decision });
    }
    if (path === '/api/v2/finance/ar/summary') return json({ total_invoices: 0, open_invoices: 0, partial_invoices: 0, received_invoices: 0, overdue_invoices: 0, byCurrency: [] });
    if (path === '/api/v2/finance/ar/invoices' || path === '/api/v2/finance/ar/receipts') return json({ items: [], total: 0 });
    return json({ items: [], total: 0, data: [] });
  });
  await page.route('**/finance2/ar/client-revision', route => route.fulfill({ status: 204 }));
  return { calls, advanceRevision: () => { quoteRevision = 3; }, openPeriod: () => { periodClosed = false; } };
}

async function openWorkbench(page: Parameters<typeof authenticateMockPage>[0]) {
  await page.goto('/finance2/ar');
  const rollout = page.getByText('公司币种生产启用', { exact: true });
  await expect(rollout).toBeVisible();
  await rollout.click();
  const workbench = page.getByTestId('manual-fx-workbench');
  await expect(workbench).toBeVisible();
  return workbench;
}

test('manual FX range previews every date and submits the expected revision snapshot', async ({ page }) => {
  const { calls, advanceRevision } = await setup(page);
  await page.setViewportSize({ width: 1440, height: 960 });
  const workbench = await openWorkbench(page);
  const startDate = workbench.getByLabel('有效期起');
  const endDate = workbench.getByLabel('有效期止（含）');
  const rate = workbench.getByLabel('汇率（CNY/LAK）');
  const submit = workbench.getByRole('button', { name: '提交区间申请' });
  await startDate.fill('2026-12-08');
  await endDate.fill('2027-01-01');
  await expect(submit).toBeDisabled();
  await expect(endDate).toHaveAccessibleDescription(/同一自然月内的完整起止日期/);
  await endDate.fill('2026-12-09');
  await expect(workbench.getByTestId('manual-fx-days')).toContainText('已有报价');
  await workbench.getByRole('combobox', { name: '操作' }).selectOption('REPLACE');
  await workbench.getByLabel('报价来源或依据编号').fill('FIN-RATE-DEC');
  for (const invalid of ['3,370.9', '0', '0.123456789']) {
    await rate.fill(invalid);
    await expect(rate).toHaveAttribute('aria-invalid', 'true');
    await expect(submit).toBeDisabled();
  }
  await expect(rate).toHaveAccessibleDescription(/每 1 LAK 折合的 CNY/);
  expect(calls.some(call => call.method === 'POST' && call.path === base + '/requests')).toBe(false);
  await rate.fill('0.00029500');
  await expect(submit).toBeEnabled();
  let resumePreview: () => void = () => {};
  const previewPaused = new Promise<void>(resolve => { resumePreview = resolve; });
  await page.route('**/api/v2/finance/ar/manual-fx/preview?**', async route => {
    await previewPaused;
    await route.fallback();
  });
  try {
    await endDate.fill('2026-12-08');
    await endDate.fill('2026-12-09');
    await expect(submit).toBeDisabled();
  } finally {
    resumePreview();
  }
  await expect(submit).toBeEnabled();
  advanceRevision(); // The user still sees revision 2; submit must carry that exact reviewed token.
  await submit.click();
  const submitted = calls.find(call => call.method === 'POST' && call.path === base + '/requests');
  expect(submitted?.body).toMatchObject({ companyCode, kind: 'REPLACE', validFrom: '2026-12-08', validThrough: '2026-12-09',
    rate: '0.00029500', sourceReference: 'FIN-RATE-DEC', expectedDays: [
      { date: '2026-12-08', quoteRevision: 1, decisionVersion: null },
      { date: '2026-12-09', quoteRevision: 2, decisionVersion: 1 },
    ] });
  expect(typeof submitted?.body?.requestKey).toBe('string');
  await expect(workbench.getByRole('alert').filter({ hasText: '报价版本已变化，请重新预览' })).toBeVisible();
  await expect(workbench).toContainText('请重新预览后确认');
  await expect(submit).toBeDisabled();
  await workbench.getByRole('button', { name: '重新预览' }).click();
  await expect(workbench.getByTestId('manual-fx-days').locator('tbody tr').nth(1).locator('td').nth(1)).toHaveText('3');
  await expect(workbench.getByRole('alert').filter({ hasText: '报价版本已变化，请重新预览' })).toBeVisible();
  await workbench.getByRole('button', { name: '提交区间申请' }).click();
  await expect(workbench).toContainText('暂时不可用');
  const retry1 = calls.filter(call => call.method === 'POST' && call.path === base + '/requests')[1];
  await workbench.getByRole('button', { name: '提交区间申请' }).click();
  await expect(workbench).toContainText('申请已提交');
  const retries = calls.filter(call => call.method === 'POST' && call.path === base + '/requests');
  expect(retries[2].body?.requestKey).toBe(retry1.body?.requestKey);
  expect(retries[0].body?.requestKey).not.toBe(retries[1].body?.requestKey);
  await workbench.getByRole('button', { name: '批准' }).click();
  await workbench.getByLabel('审批依据').fill('FIN-APPROVAL-DEC');
  await workbench.getByRole('button', { name: '确认审批' }).click();
  await expect(workbench).toContainText('暂时不可用');
  await workbench.getByRole('button', { name: '确认审批' }).click();
  await expect(workbench).toContainText('报价区间已批准');
  const decisions = calls.filter(call => call.method === 'POST' && call.path === base + '/requests/req-1/decisions');
  expect(decisions[0].body?.decision).toBe('APPROVED');
  expect(decisions[1].body?.requestKey).toBe(decisions[0].body?.requestKey);
});

test('manual FX workbench remains usable on a narrow mobile viewport', async ({ page }) => {
  const { calls, openPeriod } = await setup(page, true);
  await page.setViewportSize({ width: 390, height: 844 });
  const workbench = await openWorkbench(page);
  await workbench.getByLabel('有效期起').fill('2026-12-09');
  await workbench.getByLabel('有效期止（含）').fill('2026-12-09');
  await workbench.getByLabel('汇率（CNY/LAK）').fill('0.00030');
  await workbench.getByLabel('报价来源或依据编号').fill('FIN-RATE-DEC');
  const submit = workbench.getByRole('button', { name: '提交区间申请' });
  await expect(workbench.getByTestId('manual-fx-days')).toContainText('记账期间未开放');
  await expect(submit).toBeVisible();
  await expect(submit).toBeDisabled();
  await expect(submit).toHaveCSS('opacity', '0.55');
  await expect(submit).toHaveAccessibleDescription(/2026-12-09 · 记账期间未开放/);
  await expect(workbench.getByText(/开放所选月份的生产记账期间/)).toBeVisible();
  expect(calls.some(call => call.method === 'POST' && call.path === base + '/requests')).toBe(false);
  openPeriod();
  await workbench.getByRole('button', { name: '重新预览' }).click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(workbench).toContainText('申请已提交');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});
