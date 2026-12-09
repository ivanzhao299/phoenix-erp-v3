'use client';

import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import css from './FlockDeliveryLookup.module.css';
import FlockSettlementRestriction from '@/components/breeding/FlockSettlementRestriction';
import { flockSettlementReasonLabel } from '@/components/breeding/flock-settlement-labels';
import { documentIdPattern } from '@/components/breeding/flock-lifecycle-workspace';
import { ConfirmDialogV2, Panel, StatusBadge } from '@/components/design-system';
import { inputField, primaryActionButton, secondaryActionButton } from '@/components/design-system/cockpit-styles';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import request, { type ApiError } from '@/lib/api-client';
import { formatMoneyWithCode } from '@/lib/currency';
import FlockFxControls from './FlockFxControls';
import { AR_DIALOG_LAYER } from './overlay-layers';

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
  quote_source_reference?: string;
  company_currency_rollout?: boolean;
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
  initialDocumentId?: string;
};

export default function FlockDeliveryLookup(props: Props) {
  const { canView, canEdit, canApprove, user } = usePermission('MENU_FIN2_AR');
  const ledgerPermission = usePermission('MENU_FIN2_AR_LEDGER');
  if (!canView) return null;
  const identity = JSON.stringify([user.userId ?? user.id ?? user.username, user.companyCode, user.companyCodes,
    user.scopeLevel, user.projectCodes, user.permissions, user.impersonatedBy]);
  return <DeliveryLookup key={identity} {...props} editable={canEdit} canApprove={canApprove && ledgerPermission.canEdit} />;
}

function DeliveryLookup({ editable, canApprove, onOpenInvoice, onLinked, refreshedInvoice, onClear, initialDocumentId }: Props & {
  editable: boolean;
  canApprove: boolean;
}) {
  const { t } = useLanguage();
  const initialId = initialDocumentId?.trim().toLowerCase();
  const [input, setInput] = useState(initialId ?? '');
  const [result, setResult] = useState<Delivery>();
  const [confirmId, setConfirmId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => initialId !== undefined && !documentIdPattern.test(initialId)
    ? t('flockCash.invalidDeliveryId') : '');
  const [pending, setPending] = useState(false);
  const [updateRequired, setUpdateRequired] = useState(false);
  const [copied, setCopied] = useState<{ documentId: string; status: 'copied' | 'copyFailed' }>();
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
    setCopied(undefined);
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

  const openInitialDocument = useEffectEvent((documentId: string) => void load(documentId, 'read'));

  useEffect(() => {
    if (!initialId || !documentIdPattern.test(initialId)) return;
    const frame = requestAnimationFrame(() => openInitialDocument(initialId));
    return () => cancelAnimationFrame(frame);
  }, [initialId]);

  useEffect(() => {
    if (refreshedInvoice) refreshLinked(refreshedInvoice.id);
  }, [refreshedInvoice]);

  function search(event: FormEvent) {
    event.preventDefault();
    if (documentIdPattern.test(id) && !busy && !updateRequired) void load(id, pending ? 'recover' : 'read');
  }

  const canIssue = editable && !busy && !error && !updateRequired && result?.document_id === id && result.creation_status === 'READY';
  const lookupLabel = t('flockCash.lookup');
  const fields = result && [
    [t('flockCash.deliveryId'), result.document_id],
    [t('flockCash.company'), result.company_code],
    [t('flockCash.deliveryDate'), result.business_date],
    [t('flockCash.batch'), result.held_id],
    [t('flockCash.quantity'), result.quantity],
    [t('flockCash.unitPrice'), result.unit_price && result.unit_price + ' ' + result.currency_code],
  ];
  const sameCurrency = result?.currency_code === 'CNY'
    && (result.creation_status === 'READY' || result.creation_status === 'EXISTING');
  const baseCurrency = result?.base_currency ?? (sameCurrency ? 'CNY' : undefined);
  const baseAmount = result?.amount_base ?? (sameCurrency ? result.settlement_amount : undefined);
  const collectionLabel = result?.collection_status ? t(`flockCash.${result.collection_status}`) : t('flockCash.unknown');
  const fxRestriction = result?.creation_status === 'OUT_OF_SCOPE' && result.reason_code?.startsWith('FX_');
  const summaryStatus = result?.invoice_id ? `${t('flockCash.linked')} · ${collectionLabel}`
    : result?.creation_status === 'READY' ? t('flockFx.ready')
      : result?.creation_status === 'REVIEW_REQUIRED' ? t('flockCash.REVIEW_REQUIRED')
        : fxRestriction ? [result.business_date, t(flockSettlementReasonLabel(result.reason_code))].filter(Boolean).join(' · ')
          : result ? t('flockCash.OUT_OF_SCOPE') : '';
  const badgeStatus = fxRestriction || result?.collection_status === 'REVIEW_REQUIRED' || result?.creation_status === 'REVIEW_REQUIRED'
    ? 'WARNING' : result?.collection_status === 'RECEIVED' || result?.creation_status === 'READY' ? 'SUCCESS' : 'INFO';
  const reviewReason = result?.reason_code === 'AR_IDENTITY_CONFLICT' ? t('flockCash.identityConflict')
    : result?.reason_code === 'OTHER_AR_REFERENCE' ? t('flockCash.otherArReference')
      : result?.invoice_id && result.collection_status === 'REVIEW_REQUIRED' ? t('flockCash.cashReview') : '';

  async function copyDocumentId(documentId: string) {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(documentId);
      setCopied({ documentId, status: 'copied' });
    } catch {
      setCopied({ documentId, status: 'copyFailed' });
    }
  }

  return <section aria-label={lookupLabel} className={css.lookup}>
    <Panel title={lookupLabel}>
    <form onSubmit={search} className={css.lookupForm}>
      <label>{t('flockCash.deliveryId')} <input value={input} maxLength={100} disabled={busy && posting.current}
        style={inputField} onChange={event => { if (!posting.current) { clear(); setInput(event.target.value); } }} /></label>
      <button type="submit" style={primaryActionButton} disabled={busy || updateRequired || !documentIdPattern.test(id)}>
        {pending ? t('flockCash.recover') : t('flockCash.searchDelivery')}
      </button>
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
    {result && fields && <div className={css.result}>
      <section className={css.summary} aria-label={t('flockCash.summary')}>
        <div className={css.summaryHeader}>
          <div>
            <div role="status">
              <StatusBadge status={badgeStatus} label={summaryStatus} size="md" className={css.statusBadge} />
              {error && <span className={css.inlineMeta}>{t('fin2.ar.last_read')}</span>}
            </div>
            {(result.customer_name || result.customer_code) && <p className={css.inlineMeta}>
              {t('flockCash.customer')} · {[result.customer_name, result.customer_code].filter(Boolean).join(' · ')}
            </p>}
            {result.receipt_reference && <p className={css.inlineMeta}>
              {t('flockCash.receiptRef')} · <span>{result.receipt_reference}</span>
            </p>}
            {reviewReason && <p className={css.inlineMeta}>{reviewReason}</p>}
          </div>
          {result.invoice_id ? <button type="button" style={primaryActionButton} onClick={() => onOpenInvoice(result.invoice_id!)}>
            {t('flockCash.openInvoice', '查看应收')}
          </button> : canIssue && <button type="button" style={primaryActionButton} onClick={() => setConfirmId(id)}>
            {t(pending ? 'flockCash.retryCreate' : 'flockCash.create')}
          </button>}
        </div>
        {result.invoice_id && <p className={css.invoiceNumber}>{t('flockCash.arNumber')} · {result.ar_no}</p>}
        <dl className={css.amounts}>
          <div><dt>{t('flockCash.total')}</dt><dd>{formatMoneyWithCode(result.settlement_amount, result.currency_code)}</dd></div>
          {baseCurrency && <div><dt>{t('flockCash.invoiceBase')}</dt><dd>{formatMoneyWithCode(baseAmount, baseCurrency)}</dd></div>}
          {result.invoice_id && <>
            <div><dt>{t('flockCash.received')}</dt><dd>{formatMoneyWithCode(result.received_amount, result.currency_code)}</dd></div>
            <div><dt>{t('flockCash.outstanding')}</dt><dd>{formatMoneyWithCode(result.outstanding_amount, result.currency_code)}</dd></div>
          </>}
        </dl>
        {result.exchange_rate && baseCurrency && <p className={css.inlineMeta}>
          {t('flockFx.quote')} · 1 {result.currency_code} = {result.exchange_rate} {baseCurrency}
          {result.rate_date && <> · {result.rate_date}</>}
          {result.quote_revision && <> · #{result.quote_revision}</>}
          {result.quote_source_reference && <> · {t('flockCash.configurationSource')} · {result.quote_source_reference}</>}
        </p>}
      </section>
      {result.creation_status === 'OUT_OF_SCOPE' && !fxRestriction && <FlockSettlementRestriction
        reason={result.reason_code} currency={result.currency_code} allowedCurrencies={result.allowed_currency_codes} />}
      {fxRestriction && <p className={css.inlineMeta}>{t('flockCash.postedFinanceReview')}</p>}
      <details className={css.details}>
        <summary>{t('flockCash.originalDetails')}</summary>
        <dl className={css.fields}>{fields.map(([label, value]) =>
          <div key={label}><dt>{label}</dt><dd>{value == null || value === ''
            ? t('flockCash.unknown') : label === t('flockCash.deliveryId') ? <code>{value}</code> : value}</dd></div>)}</dl>
        <div className={css.copyActions}>
          <button type="button" style={secondaryActionButton} onClick={() => void copyDocumentId(result.document_id)}>
            {t('breeding.lifecycleWorkspace.copyId')}
          </button>
          {copied?.documentId === result.document_id && <span role="status">{t(`breeding.lifecycleWorkspace.${copied.status}`)}</span>}
        </div>
      </details>
      {canApprove && result.company_currency_rollout === true && result.company_code && result.currency_code === 'LAK' && result.business_date &&
        <FlockFxControls key={result.document_id} companyCode={result.company_code} companyRollout
          originalDate={result.business_date} onChanged={() => void load(result.document_id, 'refresh')} />}
      {canApprove && result.company_currency_rollout !== true && result.company_code === 'COMP-LAO-AGRI' && result.currency_code === 'LAK' && result.business_date
        && (result.base_currency === 'CNY' || result.reason_code?.startsWith('FX_')) &&
        <FlockFxControls key={result.document_id}
          originalDate={result.business_date}
          onChanged={() => void load(result.document_id, 'refresh')} />}
    </div>}
    </Panel>
    <ConfirmDialogV2 open={Boolean(confirmId) && canIssue} title={t('flockCash.create')} zIndex={AR_DIALOG_LAYER}
      message={t('flockCash.createExplanation')} loading={busy} onCancel={() => setConfirmId('')}
      onConfirm={() => { if (canIssue && id === confirmId) void load(confirmId, 'post'); }} />
  </section>;
}
