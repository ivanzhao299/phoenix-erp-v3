'use client';

import { useLanguage } from '@/contexts/LanguageContext';
import { flockSettlementReasonLabel } from './flock-settlement-labels';

interface Props {
  reason?: string | null;
  currency: string;
  allowedCurrencies?: string[];
}

export default function FlockSettlementRestriction({ reason, currency, allowedCurrencies }: Props) {
  const { t } = useLanguage();

  return <div role="status">
    {(reason === 'CURRENCY_MISMATCH' || reason?.startsWith('FX_')) && <p>{t('flockCash.postedFinanceReview')}</p>}
    <p>{t(flockSettlementReasonLabel(reason))}</p>
    {reason === 'CURRENCY_MISMATCH' && <>
      <p>{t('flockCash.deliveryCurrency')} {currency}
        {Boolean(allowedCurrencies?.length) && <> · {t('flockForm.financePreviewCurrencies')} {allowedCurrencies?.join(' / ')}</>}
      </p>
      <p>{t('flockCash.checkOriginalReferences')}</p>
    </>}
  </div>;
}
