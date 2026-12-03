'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { flockSettlementReasonLabel } from '@/components/breeding/flock-settlement-labels';
import { documentIdPattern } from '@/components/breeding/flock-lifecycle-workspace';
import { ConfirmDialogV2 } from '@/components/design-system';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import request from '@/lib/api-client';

type Delivery = {
  document_id: string;
  company_code?: string;
  business_date?: string;
  customer_code?: string;
  customer_name?: string;
  held_id?: string;
  quantity?: number;
  unit_price?: string;
  receipt_reference?: string;
  settlement_amount: string;
  currency_code: string;
  invoice_id?: string;
  ar_no?: string;
  received_amount?: string;
  outstanding_amount?: string;
  creation_status?: 'READY' | 'EXISTING' | 'REVIEW_REQUIRED' | 'OUT_OF_SCOPE';
  reason_code?: string;
};

const lookupPath = (id: string) => '/v2/finance/ar/flock-settlements/' + encodeURIComponent(id);
type Props = { onOpenInvoice: (id: string) => void };

export default function FlockDeliveryLookup(props: Props) {
  const { canView, canEdit, user } = usePermission('MENU_FIN2_AR');
  if (!canView) return null;
  const identity = JSON.stringify([user.userId ?? user.id ?? user.username, user.companyCode, user.companyCodes]);
  return <DeliveryLookup key={identity} {...props} editable={canEdit} />;
}

function DeliveryLookup({ editable, onOpenInvoice }: Props & { editable: boolean }) {
  const { t } = useLanguage();
  const [input, setInput] = useState('');
  const [result, setResult] = useState<Delivery>();
  const [confirmId, setConfirmId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController>(null);
  useEffect(() => () => active.current?.abort(), []);
  const id = input.trim().toLowerCase();

  function clear() {
    active.current?.abort();
    active.current = null;
    setResult(undefined);
    setConfirmId('');
    setBusy(false);
    setError('');
  }

  async function load(documentId: string, create: boolean) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setResult(undefined);
    setConfirmId('');
    setError('');
    try {
      const data = await request<Delivery>(lookupPath(documentId) + (create ? '?workbench=true' : ''), {
        method: create ? 'POST' : 'GET', signal: controller.signal, silent: true,
      });
      if (controller.signal.aborted) return;
      if (data.document_id !== documentId) throw new Error(t('flockCash.loadError'));
      setResult(data);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : t('flockCash.loadError'));
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function search(event: FormEvent) {
    event.preventDefault();
    if (documentIdPattern.test(id) && !busy) void load(id, false);
  }

  const canIssue = editable && result?.document_id === id && result.creation_status === 'READY';
  const lookupLabel = t('flockCash.lookup');
  const fields = result && [
    [t('flockCash.deliveryId'), result.document_id],
    [t('flockCash.company'), result.company_code],
    [t('flockCash.deliveryDate'), result.business_date],
    [t('flockCash.customer'), result.customer_name
      ? [result.customer_name, result.customer_code].filter(Boolean).join(' · ') : result.customer_code],
    [t('flockCash.batch'), result.held_id],
    [t('flockCash.quantity'), result.quantity],
    [t('flockCash.unitPrice'), result.unit_price && result.unit_price + ' ' + result.currency_code],
    [t('flockCash.receiptRef'), result.receipt_reference],
    [t('flockCash.total'), result.settlement_amount + ' ' + result.currency_code],
  ];
  return <section aria-label={lookupLabel} style={{ marginBottom: 16 }}>
    <h3>{lookupLabel}</h3>
    <form onSubmit={search}>
      <label>{t('flockCash.deliveryId')} <input value={input} size={38} maxLength={100}
        onChange={event => { setInput(event.target.value); clear(); }} /></label>{' '}
      <button type="submit" disabled={busy || !documentIdPattern.test(id)}>{t('fin2.common.search', '查询')}</button>
    </form>
    {busy && <p role="status">{t('flockForm.loading')}</p>}
    {error && <p role="alert">{error}</p>}
    {result && fields && <div aria-live="polite">
      <dl>{fields.filter(([, value]) => value != null).map(([label, value]) =>
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {result.creation_status === 'REVIEW_REQUIRED' && <p role="status">{t('flockCash.REVIEW_REQUIRED')}</p>}
      {result.creation_status === 'OUT_OF_SCOPE' && <p role="status">
        {t(flockSettlementReasonLabel(result.reason_code))}
      </p>}
      {!result.creation_status && !result.invoice_id && <p role="status">{t('flockCash.OUT_OF_SCOPE')}</p>}
      {result.invoice_id && (!result.creation_status || result.creation_status === 'EXISTING') && <>
        <button type="button" onClick={() => onOpenInvoice(result.invoice_id!)}>{result.ar_no ?? result.invoice_id}</button>
        <p>{t('flockCash.received')} {result.received_amount} {result.currency_code} ·{' '}
          {t('flockCash.outstanding')} {result.outstanding_amount} {result.currency_code}</p>
      </>}
      {canIssue && <button type="button" onClick={() => setConfirmId(id)}>{t('flockCash.create')}</button>}
    </div>}
    <ConfirmDialogV2 open={Boolean(confirmId) && canIssue} title={t('flockCash.create')}
      message={t('flockCash.createExplanation')} onCancel={() => setConfirmId('')}
      onConfirm={() => { if (canIssue && id === confirmId) void load(confirmId, true); }} />
  </section>;
}
