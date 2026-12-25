// Navigation only. API guards and signed approvals remain authoritative.
export const firstSite = process.env.NEXT_PUBLIC_FIRST_SITE === '1';
export const firstSiteTrial = firstSite && process.env.NEXT_PUBLIC_FIRST_SITE_TRIAL === '1';
export const approvalRoute = firstSite ? 'production-admissions' : 'production-cutovers';

export const firstSiteRegisters = {
  '/breeding/henhouse': 'houses',
  '/breeding/flock': 'flocks',
  '/breeding/flock-lifecycle': 'lifecycle',
  '/warehouse/source-mode': 'source',
  '/warehouse/warehouses': 'warehouses',
  '/warehouse/zones': 'zones',
  '/warehouse/locations': 'locations',
} as const;

export const firstSiteDailyPaths = [
  ...Object.keys(firstSiteRegisters), '/breeding/daily', '/breeding/production-inbound',
  '/breeding/daily-inbound-ledger', '/warehouse/query', '/warehouse/ledger', '/warehouse/egg-daily',
];

const pilotPages = new Set([
  ...firstSiteDailyPaths,
  ...(firstSiteTrial ? [] : ['/breeding/production-admissions', '/breeding/production-finance-review', '/master-data/egg-sources']),
  '/', '/home', '/login', '/mobile/login', '/mobile/home', '/mobile/production-reports', '/mobile/production-inbound',
]);

export function retiredFirstSitePath(path: string) {
  if (!firstSite || /^\/(?:api|_next|icons)\//.test(path) || /^\/(?:favicon\.ico|manifest\.(?:json|webmanifest))$/.test(path)) return false;
  return !pilotPages.has(path.length > 1 ? path.replace(/\/$/, '') : path);
}
