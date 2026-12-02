import { expect, test } from '@playwright/test';
import { authenticateMockPage } from './support/auth';

const operator = { username: 'production-fixture', role: 'ROLE_ADMIN', roles: ['ROLE_ADMIN'], permissions: ['*'] };

test.beforeEach(async ({ page }) => {
  await authenticateMockPage(page, operator);
  await page.route('**/api/**', route => route.fulfill({ json: { code: 200, data: [] } }));
});

test('scoped feed ledger distinguishes issues and blocks writes after a failed day read', async ({ page }) => {
  let fail = false;
  await page.route('**/api/farm/feed/scoped/rollout', route => route.fulfill({ json: { code: 200, data: { phase: 'ACTIVE' } } }));
  await page.route('**/api/farm/feed/scoped/farms', route => route.fulfill({
    json: { code: 200, data: [{ company_code: 'CO', farm_code: 'A', farm_name: '一号场', status: 'ACTIVE', canWrite: true }] },
  }));
  await page.route('**/api/farm/feed/scoped/day?**', route => {
    if (fail) return route.fulfill({ status: 503, json: { message: 'fixture' } });
    const date = new URL(route.request().url()).searchParams.get('date');
    return route.fulfill({ json: { code: 200, data: { date, company_code: 'CO', farm_code: 'A', version: 0,
      canWrite: true, warehouseCoverage: 'ALL', issueCoverage: 'VERIFIED', rows: [{ materialCode: 'CORN', name: '样料', unit: 'kg', canWrite: true, issued: '7', movements: [] }],
    } } });
  });
  await page.goto('/breeding/feed');
  await expect(page.getByRole('columnheader', { name: '仓储发放' })).toBeVisible();
  await page.getByRole('spinbutton', { name: '样料 · 实际耗用' }).fill('4');
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
  fail = true;
  page.once('dialog', dialog => dialog.accept());
  await page.locator('input[type=date]').fill('2026-11-18');
  await expect(page.getByRole('alert').filter({ hasText: '读取失败' })).toBeVisible();
  await expect(page.getByText('样料', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
});

test('equipment alert page renders transport and partial data errors as unknown', async ({ page }) => {
  let mode = 'transport';
  await page.route('**/api/v3/iot/devices/all-summary', route => {
    if (mode === 'transport') return route.fulfill({ status: 503, json: { message: 'fixture' } });
    if (mode === 'partial') return route.fulfill({ json: {
      ok: true, data: { summary: { totalAlarms: 0, diagnosticCode: 'DB_QUERY_FAILED' }, houses: [], recentAlarms: [] },
    } });
    return route.fulfill({ json: {
      ok: true, data: { summary: { totalAlarms: 0, diagnosticCode: 'OK' },
        houses: [{ houseCode: 'H1', dataFreshness: 'normal', onlineRate: 100 }], recentAlarms: [] },
    } });
  });
  await page.goto('/breeding/device-alerts');
  await expect(page.getByRole('alert').filter({ hasText: /读取失败|IoT|设备告警查询不完整/ })).toContainText('503');
  await expect(page.getByText('当前所有鸡舍环境指标正常，无告警', { exact: true })).toHaveCount(0);
  mode = 'partial';
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: /读取失败|IoT|设备告警查询不完整/ })).toContainText('设备告警查询不完整');
  mode = 'healthy';
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: /读取失败|IoT|设备告警查询不完整/ })).toHaveCount(0);
  await expect(page.getByText('本次查询未返回告警', { exact: true })).toBeVisible();
});

test('an unavailable rollout API never opens the legacy ledger as a fallback', async ({ page }) => {
  let legacyReads = 0;
  await page.route('**/api/farm/feed/scoped/rollout', route => route.fulfill({ status: 404, json: {} }));
  await page.route('**/api/farm/feed/ledger?**', route => {
    legacyReads++;
    return route.fulfill({ json: { code: 200, data: [] } });
  });
  await page.goto('/breeding/feed');
  await expect(page.getByRole('alert').filter({ hasText: '暂时无法确认饲料账的启用状态' })).toBeVisible();
  await expect(page.getByRole('button', { name: '重试' })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
  expect(legacyReads).toBe(0);
});

for (const path of ['/breeding/feed', '/mobile/feed']) {
  test('read-only farm catalog finds a zero-inventory feed code at ' + path, async ({ page }) => {
    await page.route('**/api/farm/feed/scoped/rollout', route => route.fulfill({
      json: { code: 200, data: { phase: 'LEGACY', canReadLegacy: false, canWriteLegacy: false } },
    }));
    await page.route('**/api/farm/feed/scoped/farms', route => route.fulfill({
      json: { code: 200, data: [{ company_code: 'CO', farm_code: 'A', farm_name: '一号场', status: 'ACTIVE' }] },
    }));
    await page.route('**/api/farm/feed/scoped/day?**', route => {
      const date = new URL(route.request().url()).searchParams.get('date');
      return route.fulfill({ json: { code: 200, data: { date, company_code: 'CO', farm_code: 'A', version: 0,
        canWrite: false, warehouseCoverage: 'NONE', issueCoverage: 'NONE',
        rows: [
          { materialCode: 'FEED-NEW', name: '刚改类的饲料', unit: 'kg', canWrite: true, issued: null, movements: [] },
          { materialCode: 'CORN', name: '玉米', unit: 'kg', canWrite: true, issued: null, movements: [] },
        ],
      } } });
    });
    if (path === '/mobile/feed') await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(path);
    await page.getByRole('searchbox', { name: '物料查询' }).fill('FEED-NEW');
    await expect(page.getByRole('row').filter({ hasText: 'FEED-NEW' })).toBeVisible();
    await expect(page.getByText('玉米', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '查阅旧版手工账' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  });
}

test('legacy mobile report accepts explicit zero and retries only the unresolved house', async ({ page }) => {
  await page.route('**/api/crud/brd_flocks?**', route => route.fulfill({ json: { data: [
    { house_code: 'H1', flock_no: 'F1' }, { house_code: 'H2', flock_no: 'F2' },
  ] } }));
  await page.route('**/api/v3/farm/daily-logs/mobile-summary?**', route => route.fulfill({ json: { data: [
    { house_code: 'H2', flock_no: 'F2', shift: '早班', eggs_produced: 0, report_version: '2:10' },
  ] } }));
  const posted: Array<{ house_code: string; eggs_produced: number; dirty_eggs: number; broken_eggs: number; expectedReportVersion: string | null }> = [];
  let failSecond = true;
  await page.route('**/api/v3/farm/daily-logs', route => {
    const entry = route.request().postDataJSON() as (typeof posted)[number];
    posted.push(entry);
    if (entry.house_code === 'H2' && failSecond) {
      failSecond = false;
      return route.fulfill({ status: 503, json: { message: 'fixture' } });
    }
    return route.fulfill({ status: 201, json: { code: 200 } });
  });
  await page.goto('/mobile/egglog');
  const send = page.getByRole('button', { name: /提交.*产蛋日报/ });
  await expect(send).toBeDisabled();
  const zero = page.getByRole('checkbox', { name: '本班确认零产蛋' });
  await zero.nth(0).check();
  await zero.nth(1).check();
  await send.click();
  await expect(page.getByRole('alert').filter({ hasText: 'H2' })).toContainText('提交结果待核');
  await expect(page.getByRole('status').filter({ hasText: 'H1' })).toBeVisible();
  await send.click();
  await expect(send).toBeDisabled();
  expect(posted.map(row => row.house_code)).toEqual(['H1', 'H2', 'H2']);
  expect(posted.map(row => row.expectedReportVersion)).toEqual([null, '2:10', '2:10']);
  for (const row of posted) expect(row).toMatchObject({ eggs_produced: 0, dirty_eggs: 0, broken_eggs: 0 });
});
