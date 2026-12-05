'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import request from '@/lib/api-client';
import FlockSettlementRestriction from './FlockSettlementRestriction';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import { ConfirmDialogV2, StatusBadge } from '@/components/design-system';

type FinanceSummary = {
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
  const permission = usePermission('MENU_FIN2_AR');
  return permission.canView ? <FinanceSummaryPanel key={documentId} documentId={documentId} editable={permission.canEdit} /> : null;
}

function FinanceSummaryPanel({ documentId, editable }: { documentId: string; editable: boolean }) {
  const { t, translateLiteral } = useLanguage();
  const path = '/v2/finance/ar/flock-settlements/' + encodeURIComponent(documentId);
  const [summary, setSummary] = useState<FinanceSummary>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const requestVersion = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const version = ++requestVersion.current;
    request<FinanceSummary>(path,{ signal:controller.signal,silent:true }).then(result=>{
      if (!controller.signal.aborted && version === requestVersion.current) setSummary(result);
    }).catch((failure: unknown)=>{
      if (!controller.signal.aborted && version === requestVersion.current) setError(failure instanceof Error ? failure.message : '');
    });
    return () => controller.abort();
  },[path,revision]);

  async function create() {
    setBusy(true);
    setError('');
    try {
      const version = requestVersion.current;
      const target = path + (summary?.quote_revision ? '?quoteRevision=' + summary.quote_revision : '');
      const result = await request<FinanceSummary>(target,{ method:'POST',body:'{}',silent:true });
      if (version === requestVersion.current) setSummary(result);
      setConfirm(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('flockCash.loadError'));
    } finally {
      setBusy(false);
    }
  }

  const canIssue = Boolean(editable && summary && !summary.invoice_id
    && (summary.creation_status === 'READY' || !summary.creation_status || summary.reason_code === 'READ_ONLY_PHASE'));
  const label = (status: string) => t(String('flockCash.' + status),status);
  return <section aria-label={t('flockCash.title')}>
    <h4>{t('flockCash.title')}</h4>
    {summary?.exchange_rate && <p>{t('flockFx.quote')} · 1 {summary.currency_code} = {summary.exchange_rate} {summary.base_currency}</p>}
    {error && <p role="alert">{translateLiteral(error)} <button type="button" disabled={busy} onClick={() => {
      setError('');
      setRevision(value=>value+1);
    }}>{t('flockForm.reload')}</button></p>}
    {!summary && !error && <p role="status">{t('flockForm.loading')}</p>}
    {summary && summary.reason_code !== 'CURRENCY_MISMATCH' && <p>
      <StatusBadge status={summary.collection_status} label={label(summary.collection_status)} />
      {summary.invoice_id && <> · {t('flockCash.received')} {summary.received_amount} {summary.currency_code}
        {' · '}{t('flockCash.outstanding')} {summary.outstanding_amount} {summary.currency_code}</>}
    </p>}
    {summary?.invoice_id && <Link href={{pathname:'/finance2/ar',query:{invoiceId:summary.invoice_id}}}>{summary.ar_no}</Link>}
    {canIssue && <button type="button" onClick={() => setConfirm(true)}>{t('flockCash.create')}</button>}
    {summary?.creation_status === 'REVIEW_REQUIRED' && <p role="status">{t('flockCash.REVIEW_REQUIRED')}</p>}
    {summary?.creation_status === 'OUT_OF_SCOPE' && summary.reason_code !== 'READ_ONLY_PHASE' && <FlockSettlementRestriction
      reason={summary.reason_code} currency={summary.currency_code} allowedCurrencies={summary.allowed_currency_codes} />}
    <ConfirmDialogV2 open={confirm && canIssue} title={t('flockCash.create')} message={<>
      <p>{t('flockCash.createExplanation')}</p>{error && <p role="alert">{translateLiteral(error)}</p>}
    </>} onConfirm={() => void create()} onCancel={() => { setConfirm(false); setError(''); }} loading={busy} />
  </section>;
}
