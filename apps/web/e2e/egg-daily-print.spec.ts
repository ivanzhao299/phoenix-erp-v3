import { expect } from '@playwright/test';
import { authenticateMockPage } from './support/auth';
import { test } from './support/browser-test';

test('鸡蛋库存日报在屏幕与打印预览中都显示当前鸡场的表格', async ({ page }) => {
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
          },
        },
      });
    } else {
      await route.fulfill({ json: { data: [] } });
    }
  });
  await page.goto('/warehouse/egg-daily');
  const table = page.getByRole('table');
  await expect(table).toBeVisible();
  await expect(page.getByRole('button', { name: '打印日报' })).toBeEnabled();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('heading', { name: /验收鸡场/ })).toBeVisible();
  await expect(
    table.getByRole('columnheader', { name: '1号蛋 · 红壳' }),
  ).toBeVisible();
  await expect(
    table.getByRole('cell', { name: '180', exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '打印日报' })).toBeHidden();
});
