import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
async function mode(pilot: boolean) {
  vi.stubEnv('NEXT_PUBLIC_FIRST_SITE', pilot ? '1' : '0');
  return import('./first-site');
}

it('keeps the 13 daily menus distinct from approvals, mobile and application infrastructure', async () => {
  const { firstSiteDailyPaths, firstSiteRegisters, retiredFirstSitePath: closed } = await mode(true);
  expect(new Set(firstSiteDailyPaths).size).toBe(13);
  expect(Object.keys(firstSiteRegisters)).toHaveLength(7);
  for (const path of [...firstSiteDailyPaths,'/breeding/production-admissions','/breeding/production-finance-review',
    '/mobile/production-inbound','/mobile/production-reports','/mobile/home','/api/lookup/houses','/_next/webpack-hmr']) {
    expect(closed(path),path).toBe(false);
  }
  for (const path of ['/breeding/production-cutovers','/breeding/daily-inbound','/warehouse/inbound',
    '/warehouse/query/edit','/warehouse/outbound','/warehouse/stocktake','/mobile/egg','/master-data/egg-sources/verification',
    '/breeding/flock-lifecycle/admissions','/terminal/packaging/dashboard','/warehouse/unknown']) {
    expect(closed(path),path).toBe(true);
  }
});

it('preserves the full navigation outside the pilot', async () => {
  const { approvalRoute, retiredFirstSitePath } = await mode(false);
  expect(approvalRoute).toBe('production-cutovers');
  expect(retiredFirstSitePath('/warehouse/inbound')).toBe(false);
  expect(retiredFirstSitePath('/breeding/flock-lifecycle/admissions')).toBe(false);
});

it('exposes only daily work in the business trial, excluding support desks', async () => {
  vi.stubEnv('NEXT_PUBLIC_FIRST_SITE_TRIAL', '1');
  const { retiredFirstSitePath, firstSiteDailyPaths } = await mode(true);
  for (const path of firstSiteDailyPaths) expect(retiredFirstSitePath(path)).toBe(false);
  for (const path of ['/breeding/production-admissions','/breeding/production-finance-review','/master-data/egg-sources'])
    expect(retiredFirstSitePath(path)).toBe(true);
});
