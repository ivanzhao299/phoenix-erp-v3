const reasonLabels: Readonly<Record<string, string>> = {
  READ_ONLY_PHASE: 'flockCash.reason.READ_ONLY_PHASE',
  POLICY_MISSING: 'flockCash.reason.POLICY_MISSING',
  POLICY_DISABLED: 'flockCash.reason.POLICY_DISABLED',
  CURRENCY_MISMATCH: 'flockCash.reason.CURRENCY_MISMATCH',
  CURRENCY_INACTIVE: 'flockCash.reason.CURRENCY_INACTIVE',
  MODE_UNVERIFIED: 'flockCash.reason.MODE_UNVERIFIED',
  FX_PERIOD_NOT_OPEN: 'flockFx.periodClosed',
  FX_QUOTE_MISSING: 'flockFx.quoteMissing',
  FX_QUOTE_CHANGED: 'flockFx.quoteChanged',
};

export function flockSettlementReasonLabel(reason?: string | null) {
  return (reason && Object.hasOwn(reasonLabels, reason) ? reasonLabels[reason] : undefined) ?? 'flockCash.OUT_OF_SCOPE';
}
