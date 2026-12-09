'use client';

import { useEffect, useRef, useState } from 'react';
import { ConfirmDialogV2 } from '@/components/design-system';
import { inputField, secondaryActionButton } from '@/components/design-system/cockpit-styles';
import { AR_DIALOG_LAYER } from './overlay-layers';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import css from './FlockDeliveryLookup.module.css';

interface Controls {
  quote: { company_code?: string; rate: string; rate_date?: string; revision: number; source_reference: string; control_purpose?: string } | null;
  latest_quote_snapshot?: { company_code: string; rate_date: string; revision: number; control_purpose?: string } | null;
  period: { company_code?: string; state: 'OPEN' | 'CLOSED'; period_month?: string; version: number; source_reference: string; control_purpose?: string } | null;
  can_manage: boolean;
  can_approve_quote?: boolean;
  quote_state?: 'AVAILABLE' | 'SCHEDULED' | 'STOPPED' | 'MISSING';
  rate_date?: string;
  company_code?: string;
  currency_eligible_for_new_business?: boolean;
  can_open_production_period?: boolean;
  has_unverified_quote?: boolean;
  latest_quote_revision?: number;
}

const controlsPath = '/v2/finance/ar/flock-fx/';
const pilotStart = '2026-12-04';
const pilotEnd = '2026-12-31';
const syntheticReferences = new Set(['ISSUE-677-SYNTHETIC-2026-12-05']);
const authorizedPeriodReference = 'ISSUE-677-SYNTHETIC-2026-12-05';
const companyControlsPath = '/v2/finance/ar/company-flock-fx/';

export default function FlockFxControls({ onChanged, originalDate, companyCode, companyRollout = false }: {
  onChanged: () => void; originalDate: string; companyCode?: string; companyRollout?: boolean;
}) {
  const { t } = useLanguage();
  const [values, setValues] = useState<Controls>();
  const [quoteDate, setQuoteDate] = useState(originalDate);
  const [rate, setRate] = useState('');
  const [sourceReference, setSourceReference] = useState('');
  const [periodReference, setPeriodReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmQuote, setConfirmQuote] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const active = useRef<AbortController | null>(null);
  const quoteDateRef = useRef(quoteDate);

  useEffect(() => () => active.current?.abort(), []);

  async function readControls(signal: AbortSignal, date: string) {
    const endpoint = companyRollout && companyCode ? companyControlsPath + 'controls?'
      + new URLSearchParams({ companyCode, rateDate: date })
      : controlsPath + 'controls?' + new URLSearchParams({ date });
    const controls = await request<Controls>(endpoint, { cache: 'no-store', signal });
    if (companyRollout && (controls.company_code !== companyCode || controls.rate_date !== date)) {
      throw new Error(t('flockFx.companyControlMismatch'));
    }
    if (companyRollout && controls.period && (controls.period.company_code !== companyCode
      || controls.period.period_month?.slice(0, 7) !== date.slice(0, 7))) {
      throw new Error(t('flockFx.companyControlMismatch'));
    }
    if (!signal.aborted && controls.rate_date && controls.rate_date !== date) throw new Error(t('flockCash.loadError'));
    if (!signal.aborted && quoteDateRef.current === date && (!controls.rate_date || controls.rate_date === date)) {
      const productionQuote = companyRollout && controls.quote && (controls.quote.control_purpose !== 'PRODUCTION'
        || controls.quote.company_code !== companyCode || controls.quote.rate_date !== date) ? null : controls.quote;
      const latest = controls.latest_quote_snapshot;
      const matchingLatest = latest?.company_code === companyCode && latest?.rate_date === date ? latest : null;
      setValues({ ...controls, quote: productionQuote,
        latest_quote_revision: matchingLatest?.revision ?? productionQuote?.revision,
        has_unverified_quote: companyRollout && !!matchingLatest && matchingLatest.control_purpose !== 'PRODUCTION' });
      setRate('');
      setSourceReference('');
    }
  }

  async function act(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(signal);
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : t('flockCash.loadError'));
    } finally {
      if (active.current === controller) active.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function refresh(signal: AbortSignal) {
    const date = quoteDateRef.current;
    await readControls(signal, date);
    if (!signal.aborted && quoteDateRef.current === date) onChanged();
  }

  async function loadDate(date: string) {
    quoteDateRef.current = date;
    setQuoteDate(date);
    setValues(undefined);
    setRate('');
    setSourceReference('');
    setPeriodReference('');
    setPeriodReference('');
    setError('');
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      await readControls(controller.signal, date);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : t('flockCash.loadError'));
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function approveQuote() {
    if (!values || !(companyRollout
      ? values.can_manage && values.currency_eligible_for_new_business && values.can_approve_quote !== false
      : values.can_approve_quote)
      || !isValidRate(rate) || !sourceReference.trim() || (companyRollout && !productionPeriodOpen)) return;
    const expectedRevision = companyRollout ? (values.latest_quote_revision ?? 0) : (values.quote?.revision ?? 0);
    const selectedDate = quoteDate;
    const quoteValue = rate.trim();
    const reference = sourceReference.trim();
    setConfirmQuote(false);
    await act(async signal => {
      await request(companyRollout ? companyControlsPath + 'quotes' : controlsPath + 'quotes', {
        method: 'POST', retry: false, bindSession: true, signal,
        body: JSON.stringify(companyRollout
          ? { companyCode, rateDate: selectedDate, rate: quoteValue, sourceReference: reference,
              requestKey: globalThis.crypto.randomUUID(), expectedRevision }
          : { rateDate: selectedDate, rate: quoteValue, expectedRevision, sourceReference: reference }),
      });
      if (!signal.aborted) {
        await readControls(signal, selectedDate);
        if (!signal.aborted) onChanged();
      }
    });
  }

  async function changePeriod() {
    if (!values?.can_manage || values.period?.state === 'CLOSED'
      || (companyRollout && (!values.can_open_production_period || !periodReference.trim()))) return;
    if (companyRollout) {
      const periodMonth = quoteDate.slice(0, 7) + '-01';
      await act(async signal => {
        await request(companyControlsPath + 'periods', {
          method: 'POST', retry: false, bindSession: true, signal,
          body: JSON.stringify({ companyCode, periodMonth, sourceReference: periodReference.trim(),
            requestKey: globalThis.crypto.randomUUID(), expectedVersion: values.period?.version ?? 0 }),
        });
        if (!signal.aborted) await refresh(signal);
      });
      setConfirmOpen(false);
      return;
    }
    const state = values.period ? 'CLOSED' : 'OPEN';
    const month = quoteDate.slice(0, 7);
    if (month !== '2026-12') return;
    const reference = values.period?.source_reference ?? authorizedPeriodReference;
    await act(async signal => {
      await request(controlsPath + 'periods', {
        method: 'POST', retry: false, bindSession: true, signal,
        body: JSON.stringify({ month, state, expectedVersion: values.period?.version ?? 0,
          sourceReference: reference }),
      });
      if (!signal.aborted) await refresh(signal);
    });
    setConfirmOpen(false);
    setConfirmClose(false);
  }

  const quoteIsSynthetic = Boolean(!companyRollout && values?.quote
    && [...syntheticReferences].some(reference => reference.toUpperCase() === values.quote?.source_reference.trim().toUpperCase()));
  const quoteIsProduction = Boolean(companyRollout && values?.quote?.control_purpose === 'PRODUCTION'
    && values.quote.company_code === companyCode && values.quote.rate_date === quoteDate);
  const quoteUsable = Boolean(values?.quote && (companyRollout ? quoteIsProduction : !quoteIsSynthetic));
  const productionPeriodOpen = companyRollout && values?.period?.control_purpose === 'PRODUCTION'
    && values.period.state === 'OPEN' && values.period.company_code === companyCode;
  const canEnterQuote = companyRollout
    ? values?.can_manage && values.currency_eligible_for_new_business && productionPeriodOpen && values.can_approve_quote !== false
    : values?.can_approve_quote;
  const canApprove = Boolean(canEnterQuote
    && (companyRollout || (quoteDate >= pilotStart && quoteDate <= pilotEnd))
    && isValidRate(rate) && sourceReference.trim().length > 0);
  const periodMonth = quoteDate.slice(0, 7);

  return <details className={css.details} onToggle={event => {
    if (event.currentTarget.open && !values && !busy) void act(signal => readControls(signal, quoteDateRef.current));
  }}>
    <summary>{t(companyRollout ? 'flockFx.companyControls' : 'flockFx.controls')}</summary>
    <div className={css.fxControls}>
      <label>{t('flockFx.quoteDate')}
        <input aria-label={t('flockFx.quoteDate')} type="date" min={companyRollout ? undefined : pilotStart} max={companyRollout ? undefined : pilotEnd} value={quoteDate}
          disabled={busy} style={inputField} onChange={event => {
            const date = event.target.value;
            if (date && (companyRollout || (date >= pilotStart && date <= pilotEnd))) void loadDate(date);
          }} />
      </label>
      {busy && <p role="status">{t('flockForm.loading')}</p>}
      {values && <>
        {companyRollout && <p role="status">{t('flockFx.companyEligibility')} · {values.currency_eligible_for_new_business ? t('flockFx.companyEligible') : t('flockFx.companyIneligible')}</p>}
        <section className={css.fxControlCard} aria-label={t('flockFx.quote')}>
          <h4>{t('flockFx.dailyQuote')}</h4>
          {values.quote && <>
            <p>{quoteIsSynthetic ? t('flockFx.legacyTestQuote') : values.quote_state === 'SCHEDULED'
              ? t('manualFx.day.scheduled') : t('flockFx.quoteApproved')} · {values.quote.rate_date ?? values.rate_date ?? quoteDate}
              {' · 1 LAK = '}{values.quote.rate}{' CNY · #'}{values.quote.revision}</p>
            <p className={css.inlineMeta}>{t('flockCash.configurationSource')} · {values.quote.source_reference}</p>
            {quoteIsSynthetic && <p role="note">{t('flockFx.legacyTestQuoteWarning')}</p>}
            {quoteUsable && <p className={css.inlineMeta}>{t('flockFx.quoteVersionHistory')}</p>}
          </>}
          {!quoteUsable && <p>{values.quote_state === 'STOPPED'
            ? t('flockPolicy.state.suspended') : t('flockFx.quoteMissing')} · {quoteDate}</p>}
          {companyRollout && values.has_unverified_quote && <p role="note">{t('flockFx.companyUnverifiedQuote')}</p>}
          {canEnterQuote && <div className={css.fxQuoteForm}>
            <label>{t('flockFx.rateDirection')}
              <input aria-label={t('flockFx.rateDirection')} value="1 LAK = ___ CNY" readOnly style={inputField} />
            </label>
            <label>{t('flockFx.rate')}
              <input aria-label={t('flockFx.rate')} inputMode="decimal" type="text" autoComplete="off"
                value={rate} disabled={busy} style={inputField} onChange={event => setRate(event.target.value)} />
            </label>
            <label>{t('flockFx.sourceReference')}
              <input aria-label={t('flockFx.sourceReference')} maxLength={250} required value={sourceReference} disabled={busy}
                style={inputField} onChange={event => setSourceReference(event.target.value)} />
            </label>
            <button type="button" style={secondaryActionButton} disabled={busy || !canApprove}
              onClick={() => setConfirmQuote(true)}>{t(quoteUsable ? 'flockFx.approveNewQuote' : 'flockFx.approveQuote')}</button>
          </div>}
          {values.can_manage === false && <p>{t('flockFx.shadowReadOnly')}</p>}
        </section>
        <section className={css.fxControlCard} aria-label={t('flockFx.controls')}>
          <h4>{t('flockFx.period')}</h4>
          <p>{periodMonth} · {t(companyRollout
            ? values.period?.control_purpose === 'PRODUCTION' && values.period.state === 'OPEN' ? 'flockFx.periodOpen'
              : values.period?.control_purpose === 'PRODUCTION' && values.period.state === 'CLOSED' ? 'flockFx.periodClosed'
                : values.period ? values.period.control_purpose === 'TEST' ? 'flockFx.companyTestPeriod' : 'flockFx.companyUnverifiedPeriod' : 'flockFx.periodNotConfigured'
            : values.period?.state === 'OPEN' ? 'flockFx.periodOpen' : values.period ? 'flockFx.periodClosed' : 'flockFx.periodNotConfigured')}{values.period && <> · #{values.period.version}</>}</p>
          {values.period?.source_reference && <p className={css.inlineMeta}>{t('flockCash.configurationSource')} · {values.period.source_reference}</p>}
          {companyRollout && values.period?.control_purpose !== 'PRODUCTION' && values.period?.control_purpose !== 'TEST' && <label>{t('flockFx.periodSourceReference')}
            <input aria-label={t('flockFx.periodSourceReference')} maxLength={250} value={periodReference} disabled={busy}
              style={inputField} onChange={event => setPeriodReference(event.target.value)} /></label>}
          {companyRollout
            ? values.can_manage && values.can_open_production_period && values.period?.state !== 'CLOSED'
              && values.period?.control_purpose !== 'TEST' && !productionPeriodOpen &&
              <button type="button" style={secondaryActionButton} disabled={busy || !periodReference.trim()} onClick={() => setConfirmOpen(true)}>{t('flockFx.companyOpenPeriod')}</button>
            : values.can_manage && periodMonth === '2026-12' && values.period?.state !== 'CLOSED' && <button type="button" style={secondaryActionButton} disabled={busy}
                onClick={() => values.period ? setConfirmClose(true) : setConfirmOpen(true)}>
                {t(values.period ? 'flockFx.closePeriod' : 'flockFx.syntheticPeriod')}
              </button>}
        </section>
      </>}
      {error && <p role="alert">{error}</p>}
      {(values || error) && <button type="button" style={secondaryActionButton} disabled={busy} onClick={() => void act(refresh)}>
        {t('flockFx.refreshControls')}
      </button>}
    </div>
    <ConfirmDialogV2 open={confirmQuote} title={t('flockFx.approveQuote')} zIndex={AR_DIALOG_LAYER}
      message={<><strong>{companyRollout ? companyCode : 'COMP-LAO-AGRI'} · {quoteDate}</strong><p>1 LAK = {rate || '—'} CNY</p>
        <p>{t('flockCash.configurationSource')} · {sourceReference || '—'}</p><p>{t('flockFx.approveQuoteConfirm')}</p></>}
      loading={busy} onCancel={() => setConfirmQuote(false)} onConfirm={() => void approveQuote()} />
    <ConfirmDialogV2 open={confirmOpen} title={t(companyRollout ? 'flockFx.companyOpenPeriod' : 'flockFx.syntheticPeriod')} zIndex={AR_DIALOG_LAYER} message={<>
      <strong>{companyRollout ? companyCode : 'COMP-LAO-AGRI'} · {companyRollout ? periodMonth : '2026-12'}</strong>
      <p>{t('flockCash.configurationSource')} · {companyRollout ? periodReference : authorizedPeriodReference}</p>
      <p>{t(companyRollout ? 'flockFx.companyOpenPeriodConfirm' : 'flockFx.openPeriodConfirm')}</p>
    </>} loading={busy} onCancel={() => setConfirmOpen(false)} onConfirm={() => void changePeriod()} />
    <ConfirmDialogV2 open={confirmClose} title={t('flockFx.closePeriod')} zIndex={AR_DIALOG_LAYER} message={<>
      <strong>COMP-LAO-AGRI · {periodMonth}</strong><p>{t('flockFx.closePeriodConfirm')}</p>
    </>}
      danger loading={busy} onCancel={() => setConfirmClose(false)} onConfirm={() => void changePeriod()} />
  </details>;
}

function isValidRate(value: string) {
  if (!/^\d{1,10}(\.\d{1,8})?$/.test(value.trim())) return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}
