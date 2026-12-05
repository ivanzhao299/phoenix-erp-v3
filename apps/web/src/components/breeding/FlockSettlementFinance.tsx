'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import request from '@/lib/api-client';
import FlockSettlementRestriction from './FlockSettlementRestriction';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import { StatusBadge } from '@/components/design-system';

type FinanceSummary = {
  document_id?: string;
  invoice_id?: string;
  ar_no?: string;
  currency_code: string;
  received_amount?: string;
  outstanding_amount?: string;
  collection_status: string;
  creation_status?: 'READY' | 'EXISTING' | 'REVIEW_REQUIRED' | 'OUT_OF_SCOPE';
  reason_code?: string | null;
  allowed_currency_codes?: string[];
  quote_revision?: number;
  exchange_rate?: string;
  base_currency?: string;
};

export default function FlockSettlementFinance({ documentId }: { documentId: string }) {
  const { user, canView } = usePermission('MENU_FIN2_AR');
  const scopeKey = JSON.stringify([documentId, user.userId ?? user.id ?? user.username, user.companyCode, user.companyCodes,
    user.scopeLevel, user.projectCodes, user.permissions, user.impersonatedBy]);
  return canView ? <FinanceSummaryPanel key={scopeKey} documentId={documentId} /> : null;
}

function FinanceSummaryPanel({ documentId }: { documentId: string }) {
  const { t, translateLiteral } = useLanguage();
  const path = '/v2/finance/ar/flock-settlements/' + encodeURIComponent(documentId);
  const [summary, setSummary] = useState<FinanceSummary>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const requestVersion = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const version = ++requestVersion.current;
    request<FinanceSummary>(path,{ signal:controller.signal,silent:true,cache:'no-store' }).then(result=>{
      if (controller.signal.aborted || version !== requestVersion.current) return;
      // Treat a mismatched payload as invalid. This guards against stale caches
      // and malformed server responses being shown against another delivery.
      const linked = /^[1-9][0-9]{0,18}$/.test(result.invoice_id ?? '') && result.ar_no === 'AR-FLOCK-' + documentId;
      if (result.document_id !== documentId || ((result.invoice_id || result.creation_status === 'EXISTING') && !linked)) {
        setSummary(undefined);
        setError(t('flockCash.loadError'));
        return;
      }
      // Older API responses predate creation_status. Keep them review-only; the
      // finance page is the only place allowed to progress invoice creation.
      setSummary({ ...result, creation_status: result.creation_status ?? 'REVIEW_REQUIRED' });
    }).catch((failure: unknown)=>{
      if (!controller.signal.aborted && version === requestVersion.current) {
        setSummary(undefined);
        setError(failure instanceof Error ? failure.message : t('flockCash.loadError'));
      }
    });
    return () => controller.abort();
  },[path,revision,documentId,t]);

  const label = (status: string) => t(String('flockCash.' + status),status);
  return <section aria-label={t('flockCash.title')}>
    <h4>{t('flockCash.title')}</h4>
    {summary?.exchange_rate && <p>{t('flockFx.quote')} · 1 {summary.currency_code} = {summary.exchange_rate} {summary.base_currency}</p>}
    {error && <p role="alert">{translateLiteral(error)} <button type="button" onClick={() => {
      setSummary(undefined);
      setError('');
      setRevision(value=>value+1);
    }}>{t('flockForm.reload')}</button></p>}
    {!summary && !error && <p role="status">{t('flockForm.loading')}</p>}
    {summary && summary.reason_code !== 'CURRENCY_MISMATCH' && <p>
      <StatusBadge status={summary.collection_status === 'RECEIVED' ? 'SUCCESS'
        : summary.collection_status === 'REVIEW_REQUIRED' ? 'WARNING' : 'INFO'}
        label={summary.creation_status === 'READY' ? t('flockFx.ready') : label(summary.collection_status)} />
      {summary.invoice_id && <> · {t('flockCash.received')} {summary.received_amount} {summary.currency_code}
        {' · '}{t('flockCash.outstanding')} {summary.outstanding_amount} {summary.currency_code}</>}
    </p>}
    {summary?.invoice_id && <Link href={{pathname:'/finance2/ar',query:{invoiceId:summary.invoice_id}}}>{summary.ar_no}</Link>}
    {summary?.creation_status === 'REVIEW_REQUIRED' && <p role="status">{t('flockCash.REVIEW_REQUIRED')}</p>}
    {summary?.creation_status === 'OUT_OF_SCOPE' && summary.reason_code !== 'READ_ONLY_PHASE' && <FlockSettlementRestriction
      reason={summary.reason_code} currency={summary.currency_code} allowedCurrencies={summary.allowed_currency_codes} />}
    {summary && !summary.invoice_id && <p>
      <Link href={{ pathname: '/finance2/ar', query: { deliveryId: documentId } }}>
        {t('flockCash.openFinanceReview')}
      </Link>
    </p>}
  </section>;
}
