const reasonLabels: Readonly<Record<string, string>> = {
  READ_ONLY_PHASE: 'flockCash.reason.READ_ONLY_PHASE',
  POLICY_MISSING: 'flockCash.reason.POLICY_MISSING',
  POLICY_DISABLED: 'flockCash.reason.POLICY_DISABLED',
  CURRENCY_MISMATCH: 'flockCash.reason.CURRENCY_MISMATCH',
  CURRENCY_INACTIVE: 'flockCash.reason.CURRENCY_INACTIVE',
  MODE_UNVERIFIED: 'flockCash.reason.MODE_UNVERIFIED',
  ROLLOUT_DATE_NOT_ELIGIBLE: 'flockRollout.ROLLOUT_DATE_NOT_ELIGIBLE',
  ROLLOUT_HELD: 'flockRollout.ROLLOUT_HELD',
  ROLLOUT_ACCOUNT_UNAVAILABLE: 'flockRollout.ROLLOUT_ACCOUNT_UNAVAILABLE',
  ROLLOUT_PERIOD_NOT_OPEN: 'flockRollout.ROLLOUT_PERIOD_NOT_OPEN',
  FX_PERIOD_NOT_OPEN: 'flockFx.periodClosed',
  FX_PERIOD_NOT_CONFIGURED: 'flockFx.periodNotConfigured',
  FX_DELIVERY_DATE_IN_FUTURE: 'flockFx.futureDelivery',
  FX_AMOUNT_ROUNDS_TO_ZERO: 'flockFx.amountRoundsToZero',
  FX_QUOTE_MISSING: 'flockFx.quoteMissing',
  FX_QUOTE_STOPPED: 'manualFx.day.stopped',
  FX_QUOTE_TEST_ONLY: 'flockFx.legacyQuoteMissing',
  FX_QUOTE_CHANGED: 'flockFx.quoteChanged',
  FX_AMOUNT_OUT_OF_RANGE: 'flockFx.amountOutOfRange',
};

export function flockSettlementReasonLabel(reason?: string | null) {
  return (reason && Object.hasOwn(reasonLabels, reason) ? reasonLabels[reason] : undefined) ?? 'flockCash.OUT_OF_SCOPE';
}
