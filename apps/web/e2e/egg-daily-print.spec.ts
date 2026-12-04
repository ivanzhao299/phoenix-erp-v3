import { expect } from '@playwright/test';
import { authenticateMockPage } from './support/auth';
import { test } from './support/browser-test';

test('鸡蛋库存日报打印当前鸡场和归属提示，省略待核明细与按钮', async ({ page }) => {
  const user = {
    username: 'warehouse-fixture',
    role: 'WAREHOUSE',
    roles: ['WAREHOUSE'],
    permissions: ['MENU_WMS_VIEW:V'],
  };
  await authenticateMockPage(page, user);
  const date = '2026-12-02';
  const column = {
    key: 'GRADE_1/RED',
    grade: 'GRADE_1',
    shell: 'RED',
    enabled: true,
    opening: 0,
    production: 180,
    otherIn: 0,
    out: 0,
    adjustment: 0,
    internal: 0,
    closing: 180,
    lifts: 1,
    age: 1,
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/egg-daily/options')) {
      await route.fulfill({
        json: {
          data: { today: date, farms: [{ code: 'F', name: '验收鸡场' }] },
        },
      });
    } else if (path.endsWith('/egg-daily')) {
      await route.fulfill({
        json: {
          data: {
            date,
            farm: '验收鸡场',
            scope: '全场',
            asOf: date + 'T13:00:00.000Z',
            closed: true,
            covered: true,
            version: 'v1',
            columns: [column],
            total: column,
            issues: [],
            attribution: { farmCount: 1, companyCount: 0, version: 'attribution-v1' },
          },
        },
      });
    } else if (path.endsWith('/egg-daily/attribution')) {
      await route.fulfill({
        json: { data: { count: 1, rows: [{
          warehouse: '待核仓', batch: 'ATTRIBUTION-001', unit: '枚', opening: '4', change: '0', balance: '4',
          activity: false, reason: 'CONFLICTING_CANDIDATES', candidateCount: 2, latestAt: null, reference: 'IN-001',
        }] } },
      });
    } else {
      await route.fulfill({ json: { data: [] } });
    }
  });
  await page.goto('/warehouse/egg-daily');
  const table = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: '1号蛋 · 红壳' }) });
  await expect(table).toBeVisible();
  await expect(page.getByRole('button', { name: '打印日报' })).toBeEnabled();
  const attributionButton = page.getByRole('button', { name: /本场相关待核/ });
  await attributionButton.click();
  await expect(page.getByRole('cell', { name: 'ATTRIBUTION-001' })).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('heading', { name: /验收鸡场/ })).toBeVisible();
  await expect(
    table.getByRole('columnheader', { name: '1号蛋 · 红壳' }),
  ).toBeVisible();
  await expect(
    table.getByRole('cell', { name: '180', exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '打印日报' })).toBeHidden();
  await expect(page.getByRole('heading', { name: '鸡蛋流水归属待核' })).toBeVisible();
  await expect(page.getByText(/本场相关待核：1/)).toBeVisible();
  await expect(attributionButton).toBeHidden();
  await expect(page.getByRole('cell', { name: 'ATTRIBUTION-001' })).toBeHidden();
});
