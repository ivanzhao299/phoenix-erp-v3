import type { EntityManager } from 'typeorm';
import { flockFxCompany, flockFxCurrency } from './flock-ar-fx';

export interface FlockArCompanyPolicy {
  companyCode: string;
  functionalCurrency: string;
  from: string;
  through: string;
  directSale: boolean;
  enabled: boolean;
  approvalReference: string;
  transactionCurrencies?: readonly string[];
}

// Null keeps the existing entry point available during the read-only rollout.
// An empty array in the write phase rejects all new dedicated receivables.
export const flockArCompanyPolicies: readonly FlockArCompanyPolicy[] | null = [
  {
    companyCode: flockFxCompany,
    functionalCurrency: 'CNY',
    transactionCurrencies: ['CNY', flockFxCurrency],
    from: '2026-12-04',
    through: '2027-12-31',
    directSale: true,
    enabled: true,
    approvalReference: 'Issue #665 · 2026-12-04 本会话转述孟赛财务确认，批准岗位：公司总裁',
  },
  {
    companyCode: 'COMP-LAO-XINGCHI',
    functionalCurrency: 'CNY',
    from: '2026-12-04',
    through: '2027-12-31',
    directSale: true,
    enabled: true,
    approvalReference: 'Issue #665 · 2026-12-04 本会话确认东鹏财务试点，批准岗位：运营总经理',
  },
];

export async function readFlockArCompanyEligibility(
  db: EntityManager,
  policies: readonly FlockArCompanyPolicy[] | null,
  companyCode: string,
  businessDate: string,
  currencyCode: string,
  mode: 'preview' | 'finance',
) {
  if (policies === null) return { reason: 'READ_ONLY_PHASE' } as const;
  const matches = policies.filter(policy => policy.companyCode === companyCode
    && policy.from <= businessDate && businessDate <= policy.through);
  if (matches.length !== 1 || !matches[0].approvalReference.trim()) {
    return { reason: 'POLICY_MISSING' } as const;
  }
  const policy = matches[0];
  if (!policy.enabled) return { reason: 'POLICY_DISABLED' } as const;
  if (!policy.directSale) return { reason: 'MODE_UNVERIFIED' } as const;

  const [runtime] = await db.query(`SELECT EXISTS(SELECT 1 FROM sys_organizations
      WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS company_active,
    EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code=$2 AND status='ACTIVE') AS policy_currency_active,
    EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code=$3 AND status='ACTIVE') AS requested_currency_active,
    ARRAY(SELECT DISTINCT dict_code::text FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND status='ACTIVE'
      AND dict_code=ANY($4::text[])) AS active_currencies,
    to_regclass('fin_flock_ar_fx_periods') IS NOT NULL AS fx_schema_ready`,
    [companyCode, policy.functionalCurrency, currencyCode, policy.transactionCurrencies ?? [policy.functionalCurrency]]);
  const configuredCurrencies = runtime.fx_schema_ready && policy.transactionCurrencies
    ? policy.transactionCurrencies : [policy.functionalCurrency];
  const allowedCurrencyCodes = runtime.company_active && runtime.policy_currency_active
    ? configuredCurrencies.filter(code => runtime.active_currencies.includes(code)) : undefined;
  const currencyMismatch = !configuredCurrencies.includes(currencyCode);
  // Finance lookup and creation preserve the existing mismatch reason for posted deliveries.
  if (mode === 'finance' && currencyMismatch) return { reason: 'CURRENCY_MISMATCH', allowedCurrencyCodes } as const;
  if (!runtime.company_active) return { reason: 'POLICY_MISSING' } as const;
  if (!runtime.requested_currency_active || !runtime.policy_currency_active) {
    return { reason: mode === 'preview' ? 'CURRENCY_INACTIVE' : 'POLICY_MISSING', allowedCurrencyCodes } as const;
  }
  return { reason: currencyMismatch ? 'CURRENCY_MISMATCH' : null, allowedCurrencyCodes, baseCurrency: policy.functionalCurrency } as const;
}
