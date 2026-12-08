import type { EntityManager } from 'typeorm';
import { flockFxCompany, flockFxCurrency, flockFxToday } from './flock-ar-fx';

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

/**
 * Resolves eligibility for callers that have opted into the company/currency
 * rollout. The legacy entry point above intentionally remains unchanged.
 * Approval alone never switches runtime behavior: an effective ACTIVATED
 * runtime event is required. Farm callers pass the owning company code; this
 * resolver does not grant or infer finance permissions.
 */
export async function resolveFlockArCompanyEligibility(
  db: EntityManager,
  legacyPolicies: readonly FlockArCompanyPolicy[] | null,
  companyCode: string,
  businessDate: string,
  currencyCode: string,
  mode: 'preview' | 'finance',
  processingDate = flockFxToday(),
): Promise<{ reason: string | null; allowedCurrencyCodes?: string[]; baseCurrency?: string }> {
  const [schema] = await db.query(`SELECT to_regclass('fin_flock_ar_currency_runtime_events') IS NOT NULL AS ready`);
  if (!schema?.ready) {
    return readFlockArCompanyEligibility(db, legacyPolicies, companyCode, businessDate, currencyCode, mode);
  }

  const [firstActivation] = await db.query(`SELECT MIN(effective_from)::text AS first_date
    FROM fin_flock_ar_currency_runtime_events
    WHERE company_code=$1 AND currency_code=$2 AND action='ACTIVATED'`, [companyCode, currencyCode]);
  if (!firstActivation?.first_date) {
    return readFlockArCompanyEligibility(db, legacyPolicies, companyCode, businessDate, currencyCode, mode);
  }
  // A configured future cutover is not live until the Lao processing date reaches it.
  const [liveActivation] = await db.query(`SELECT 1
    FROM fin_flock_ar_currency_runtime_events
    WHERE company_code=$1 AND currency_code=$2 AND action='ACTIVATED' AND effective_from <= $3::date
    LIMIT 1`, [companyCode, currencyCode, processingDate]);
  if (!liveActivation) {
    return readFlockArCompanyEligibility(db, legacyPolicies, companyCode, businessDate, currencyCode, mode);
  }
  if (businessDate < firstActivation.first_date) return { reason: 'ROLLOUT_DATE_NOT_ELIGIBLE' } as const;

  const [runtime] = await db.query(`SELECT r.action, r.policy_approval_version,
      EXISTS(SELECT 1 FROM fin_flock_ar_currency_policy_events a
        WHERE a.company_code=r.company_code AND a.currency_code=r.currency_code
          AND a.event_version=r.policy_approval_version AND a.event_type='APPROVED') AS activation_approval_valid
    FROM fin_flock_ar_currency_runtime_events r
    WHERE r.company_code=$1 AND r.currency_code=$2 AND r.effective_from <= $3::date
    ORDER BY r.effective_from DESC,r.event_version DESC LIMIT 1`, [companyCode, currencyCode, processingDate]);
  if (!runtime) return { reason: 'ROLLOUT_DATE_NOT_ELIGIBLE' } as const;
  if (runtime.action === 'HOLD') return { reason: 'ROLLOUT_HELD' } as const;
  if (!runtime.activation_approval_valid) return { reason: 'POLICY_MISSING' } as const;
  const [requestedRuntime] = await db.query(`SELECT action
    FROM fin_flock_ar_currency_runtime_events
    WHERE company_code=$1 AND currency_code=$2 AND effective_from <= $3::date
    ORDER BY effective_from DESC,event_version DESC LIMIT 1`, [companyCode, currencyCode, businessDate]);
  if (requestedRuntime?.action === 'HOLD') return { reason: 'ROLLOUT_HELD' } as const;

  // The runtime event pins the initial approval for audit. Renewed approvals
  // need no second switch, but one approved interval must contain both the
  // delivery date and today's Lao processing date. A historical backdate
  // therefore cannot bypass a current expiry or effective suspension.
  const [approved] = await db.query(`SELECT s.event_version AS request_version,
      a.event_version AS approval_version
    FROM fin_flock_ar_currency_policy_events s
    JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
      AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
    WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_type='SUBMITTED'
      AND s.valid_from <= LEAST($3::date,$4::date)
      AND GREATEST($3::date,$4::date) < s.valid_through_exclusive
      AND NOT EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events stop
        WHERE stop.company_code=s.company_code AND stop.currency_code=s.currency_code
          AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version
          AND stop.effective_date <= GREATEST($3::date,$4::date))
    ORDER BY a.event_version DESC LIMIT 1`, [companyCode, currencyCode, businessDate, processingDate]);
  if (!approved) return { reason: 'POLICY_MISSING' } as const;

  const [state] = await db.query(`SELECT
      EXISTS(SELECT 1 FROM sys_organizations WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS company_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='CNY' AND status='ACTIVE') AS base_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code=$2 AND status='ACTIVE') AS currency_active`,
  [companyCode, currencyCode]);
  if (!state?.company_active) return { reason: 'POLICY_MISSING' } as const;
  if (!state.base_active || !state.currency_active) {
    return { reason: mode === 'preview' ? 'CURRENCY_INACTIVE' : 'POLICY_MISSING' } as const;
  }

  const [allowed] = await db.query(`SELECT COALESCE(array_agg(currency_code ORDER BY currency_code), ARRAY[]::text[]) AS codes
    FROM (
      SELECT DISTINCT e.currency_code
      FROM fin_flock_ar_currency_runtime_events e
      JOIN LATERAL (SELECT r.action,r.policy_approval_version FROM fin_flock_ar_currency_runtime_events r
        WHERE r.company_code=e.company_code AND r.currency_code=e.currency_code
          AND r.effective_from <= $3::date
        ORDER BY r.effective_from DESC,r.event_version DESC LIMIT 1) latest ON latest.action='ACTIVATED'
      JOIN fin_flock_ar_currency_policy_events s ON s.company_code=e.company_code
        AND s.currency_code=e.currency_code AND s.event_type='SUBMITTED'
        AND s.valid_from <= LEAST($2::date,$3::date)
        AND GREATEST($2::date,$3::date) < s.valid_through_exclusive
      JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
        AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
      WHERE e.company_code=$1 AND e.action='ACTIVATED'
        AND EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events initial_approval
          WHERE initial_approval.company_code=e.company_code
            AND initial_approval.currency_code=e.currency_code
            AND initial_approval.event_version=latest.policy_approval_version
            AND initial_approval.event_type='APPROVED')
        AND NOT EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events stop
          WHERE stop.company_code=s.company_code AND stop.currency_code=s.currency_code
            AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version
            AND stop.effective_date <= GREATEST($2::date,$3::date))
        AND EXISTS(SELECT 1 FROM sys_dict d WHERE d.dict_type='SYS_CURRENCY'
          AND d.dict_code=e.currency_code AND d.status='ACTIVE')
    ) active`, [companyCode, businessDate, processingDate]);
  const allowedCurrencyCodes = allowed?.codes as string[] | undefined;
  if (!allowedCurrencyCodes?.includes(currencyCode)) return { reason: 'POLICY_MISSING' } as const;
  return { reason: null, allowedCurrencyCodes, baseCurrency: 'CNY' } as const;
}
