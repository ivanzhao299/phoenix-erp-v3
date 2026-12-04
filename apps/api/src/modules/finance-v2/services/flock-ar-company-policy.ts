export interface FlockArCompanyPolicy {
  companyCode: string;
  functionalCurrency: string;
  from: string;
  through: string;
  directSale: boolean;
  enabled: boolean;
  approvalReference: string;
}

// Null keeps the existing entry point available during the read-only rollout.
// An empty array in the write phase rejects all new dedicated receivables.
export const flockArCompanyPolicies: readonly FlockArCompanyPolicy[] | null = [
  {
    companyCode: 'COMP-LAO-AGRI',
    functionalCurrency: 'CNY',
    from: '2026-12-04',
    through: '2027-12-31',
    directSale: true,
    enabled: true,
    approvalReference: 'Issue #665 · 2026-12-04 孟赛财务书面确认（由发起人转述），批准岗位：公司总裁',
  },
];

export function findFlockArCompanyPolicy(
  policies: readonly FlockArCompanyPolicy[] | null,
  companyCode: string,
  businessDate: string,
  currencyCode: string,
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
  if (policy.functionalCurrency !== currencyCode) return { reason: 'CURRENCY_MISMATCH' } as const;
  return { policy } as const;
}
