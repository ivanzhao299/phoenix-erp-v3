'use client';

import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import FlockSettlementRestriction from '@/components/breeding/FlockSettlementRestriction';
import { documentIdPattern } from '@/components/breeding/flock-lifecycle-workspace';
import { ConfirmDialogV2 } from '@/components/design-system';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import request, { type ApiError } from '@/lib/api-client';
import FlockFxControls from './FlockFxControls';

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
  base_currency?: string;
  amount_base?: string;
  exchange_rate?: string;
  rate_date?: string;
  quote_revision?: number;
  creation_status?: 'READY' | 'EXISTING' | 'REVIEW_REQUIRED' | 'OUT_OF_SCOPE';
  reason_code?: string | null;
  allowed_currency_codes?: string[];
  collection_status?: 'UNRECEIVED' | 'PARTIAL' | 'RECEIVED' | 'REVIEW_REQUIRED' | 'PENDING_FINANCE';
};

const lookupPath = (id: string) => '/v2/finance/ar/flock-settlements/' + encodeURIComponent(id);

async function hasNewWebRevision(signal: AbortSignal) {
  try {
    const response = await fetch('/finance2/ar/client-revision', {
      method: 'HEAD',
      headers: { 'X-Phoenix-Web-Revision': process.env.NEXT_PUBLIC_BUILD_SHA ?? '' },
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
    });
    return response.status === 409;
  } catch {
    // The authoritative finance lookup remains available if the version check cannot run.
    return false;
  }
}

type Props = {
  onOpenInvoice: (id: string) => void;
  onLinked: (invoice: { id: string; documentId: string }) => void;
  refreshedInvoice?: { id: string; revision: number };
  onClear?: () => void;
};

export default function FlockDeliveryLookup(props: Props) {
  const { canView, canEdit, canApprove, user } = usePermission('MENU_FIN2_AR');
  const ledgerPermission = usePermission('MENU_FIN2_AR_LEDGER');
  if (!canView) return null;
  const identity = JSON.stringify([user.userId ?? user.id ?? user.username, user.companyCode, user.companyCodes, user.impersonatedBy]);
  return <DeliveryLookup key={identity} {...props} editable={canEdit} canApprove={canApprove && ledgerPermission.canEdit} />;
}

function DeliveryLookup({ editable, canApprove, onOpenInvoice, onLinked, refreshedInvoice, onClear }: Props & {
  editable: boolean;
  canApprove: boolean;
}) {
  const { t } = useLanguage();
  const [input, setInput] = useState('');
  const [result, setResult] = useState<Delivery>();
  const [confirmId, setConfirmId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [updateRequired, setUpdateRequired] = useState(false);
  const active = useRef<AbortController>(null);
  const posting = useRef(false);
  useEffect(() => () => active.current?.abort(), []);
  const id = input.trim().toLowerCase();

  function clear() {
    active.current?.abort();
    setResult(undefined);
    setConfirmId('');
    setBusy(false);
    setError('');
    setPending(false);
    onClear?.();
  }

  async function load(documentId: string, action: 'read' | 'post' | 'recover' | 'refresh') {
    if (posting.current) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const create = action === 'post';
    posting.current = create;
    setBusy(true);
    if (action === 'read') {
      onClear?.();
      setResult(undefined);
    }
    setConfirmId('');
    setError('');
    let readAfterConflict = false;
    try {
      const outdated = await hasNewWebRevision(controller.signal);
      if (controller.signal.aborted) return;
      if (outdated) {
        setResult(undefined);
        setPending(false);
        setUpdateRequired(true);
        if (action !== 'read') onClear?.();
        return;
      }
      const params = new URLSearchParams({ workbench: 'true' });
      if (result?.quote_revision) params.set('quoteRevision', String(result.quote_revision));
      const data = await request<Delivery>(lookupPath(documentId) + (create ? '?' + params.toString() : ''), {
        method: create ? 'POST' : 'GET', signal: controller.signal, silent: true, cache: 'no-store',
        ...(create ? { bindSession: true, retry: false } : {}),
      });
      if (controller.signal.aborted) return;
      const linked = typeof data.invoice_id === 'string' && /^[1-9]\d*$/.test(data.invoice_id)
        && data.ar_no === 'AR-FLOCK-' + documentId;
      if (data.document_id !== documentId || ((create || data.invoice_id || data.creation_status === 'EXISTING') && !linked)) {
        throw new Error(t('flockCash.loadError'));
      }
      setResult(data);
      setPending(action === 'recover' && data.creation_status === 'READY');
      if (linked && data.invoice_id && action !== 'refresh') onLinked({ id: data.invoice_id, documentId });
    } catch (failure) {
      if (controller.signal.aborted) return;
      const status = (failure as ApiError | undefined)?.status;
      if (create && status === 409) {
        readAfterConflict = true;
        setResult(undefined);
        setPending(true);
      } else if (create && (!status || status >= 500)) {
        setResult(undefined);
        setPending(true);
      } else {
        if (status === 401 || status === 403 || status === 404) {
          setResult(undefined);
          setPending(false);
          onClear?.();
        }
        setError(status === 403 ? t('flockCash.accessDenied')
          : status === 404 ? t('flockCash.notFound') : t('flockCash.loadError'));
      }
    } finally {
      if (!controller.signal.aborted) {
        posting.current = false;
        setBusy(false);
      }
    }
    if (readAfterConflict) void load(documentId, 'recover');
  }

  const refreshLinked = useEffectEvent((invoiceId: string) => {
    if (result?.invoice_id === invoiceId) void load(result.document_id, 'refresh');
  });

  useEffect(() => {
    if (refreshedInvoice) refreshLinked(refreshedInvoice.id);
  }, [refreshedInvoice]);

  function search(event: FormEvent) {
    event.preventDefault();
    if (documentIdPattern.test(id) && !busy && !updateRequired) void load(id, pending ? 'recover' : 'read');
  }

  const canIssue = editable && !busy && !updateRequired && result?.document_id === id && result.creation_status === 'READY';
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
    [t('flockFx.quote'), result.exchange_rate && ('1 ' + result.currency_code + ' = ' + result.exchange_rate + ' ' + result.base_currency + ' · ' + result.rate_date)],
    [t('flockFx.baseAmount'), result.amount_base && result.amount_base + ' ' + result.base_currency],
  ];
  return <section aria-label={lookupLabel} style={{ marginBottom: 16 }}>
    <h3>{lookupLabel}</h3>
    <form onSubmit={search}>
      <label>{t('flockCash.deliveryId')} <input value={input} size={38} maxLength={100} disabled={busy && posting.current}
        onChange={event => { if (!posting.current) { clear(); setInput(event.target.value); } }} /></label>{' '}
      <button type="submit" disabled={busy || updateRequired || !documentIdPattern.test(id)}>{pending ? t('flockCash.recover') : t('fin2.common.search', '查询')}</button>
    </form>
    {updateRequired && <p role="alert">{t('flockCash.updatePageFirst')}{' '}
      <button type="button" onClick={() => window.location.reload()}>{t('flockCash.reloadPage')}</button>
    </p>}
    {busy && <p role="status">{t('flockForm.loading')}</p>}
    {pending && <p role="status">{t('flockCash.resultPending')}</p>}
    {error && <p role="alert">{error}{' '}
      {result?.invoice_id && <button type="button" onClick={() => void load(result.document_id, 'refresh')}>
        {t('flockCash.retrySummary')}
      </button>}
    </p>}
    {result && fields && <div aria-live="polite">
      <dl>{fields.filter(([, value]) => value != null).map(([label, value]) =>
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {result.creation_status === 'REVIEW_REQUIRED' && <p role="status">{t('flockCash.REVIEW_REQUIRED')}</p>}
      {result.creation_status === 'OUT_OF_SCOPE' && <FlockSettlementRestriction
        reason={result.reason_code} currency={result.currency_code} allowedCurrencies={result.allowed_currency_codes} />}
      {result.creation_status === 'READY' && result.quote_revision && <p role="status">{t('flockFx.ready')}</p>}
      {!result.creation_status && !result.invoice_id && <p role="status">{t('flockCash.OUT_OF_SCOPE')}</p>}
      {result.invoice_id && <>
        <p role="status">{t('flockCash.linked')} · {result.ar_no ?? result.invoice_id}
          {result.collection_status && <> · {t(`flockCash.${result.collection_status}`)}</>}
        </p>
        <button type="button" onClick={() => onOpenInvoice(result.invoice_id!)}>{t('flockCash.openInvoice', '查看应收')}</button>
        <p>{error && <>{t('fin2.ar.last_read')} · </>}{t('flockCash.received')} {result.received_amount} {result.currency_code} ·{' '}
          {t('flockCash.outstanding')} {result.outstanding_amount} {result.currency_code}</p>
      </>}
      {canIssue && <button type="button" onClick={() => setConfirmId(id)}>{t(pending ? 'flockCash.retryCreate' : 'flockCash.create')}</button>}
      {canApprove && result.company_code === 'COMP-LAO-AGRI' && result.currency_code === 'LAK' && result.business_date
        && (result.base_currency === 'CNY' || result.reason_code?.startsWith('FX_')) &&
        <FlockFxControls key={result.document_id}
          onChanged={() => void load(result.document_id, 'refresh')} />}
    </div>}
    <ConfirmDialogV2 open={Boolean(confirmId) && canIssue} title={t('flockCash.create')}
      message={t('flockCash.createExplanation')} loading={busy} onCancel={() => setConfirmId('')}
      onConfirm={() => { if (canIssue && id === confirmId) void load(confirmId, 'post'); }} />
  </section>;
}
