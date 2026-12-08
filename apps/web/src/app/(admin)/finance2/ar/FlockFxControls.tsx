'use client';

import { useEffect, useRef, useState } from 'react';
import { ConfirmDialogV2 } from '@/components/design-system';
import { inputField, secondaryActionButton } from '@/components/design-system/cockpit-styles';
import { AR_DIALOG_LAYER } from './overlay-layers';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import css from './FlockDeliveryLookup.module.css';

interface Controls {
  quote: { rate: string; rate_date?: string; revision: number; source_reference: string } | null;
  period: { state: 'OPEN' | 'CLOSED'; period_month?: string; version: number; source_reference: string } | null;
  can_manage: boolean;
  can_approve_quote?: boolean;
  rate_date?: string;
}

const controlsPath = '/v2/finance/ar/flock-fx/';
const pilotStart = '2026-12-04';
const pilotEnd = '2026-12-31';
const syntheticReferences = new Set(['ISSUE-677-SYNTHETIC-2026-12-05']);
const authorizedPeriodReference = 'ISSUE-677-SYNTHETIC-2026-12-05';

export default function FlockFxControls({ onChanged, originalDate }: { onChanged: () => void; originalDate: string }) {
  const { t } = useLanguage();
  const [values, setValues] = useState<Controls>();
  const [quoteDate, setQuoteDate] = useState(originalDate);
  const [rate, setRate] = useState('');
  const [sourceReference, setSourceReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmQuote, setConfirmQuote] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const active = useRef<AbortController | null>(null);
  const quoteDateRef = useRef(quoteDate);

  useEffect(() => () => active.current?.abort(), []);

  async function readControls(signal: AbortSignal, date: string) {
    const controls = await request<Controls>(controlsPath + 'controls?' + new URLSearchParams({ date }),
      { cache: 'no-store', signal });
    if (!signal.aborted && controls.rate_date && controls.rate_date !== date) throw new Error(t('flockCash.loadError'));
    if (!signal.aborted && quoteDateRef.current === date && (!controls.rate_date || controls.rate_date === date)) {
      setValues(controls);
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
    if (!values?.can_approve_quote || !isValidRate(rate) || !sourceReference.trim()) return;
    const expectedRevision = values.quote?.revision ?? 0;
    const selectedDate = quoteDate;
    const quoteValue = rate.trim();
    const reference = sourceReference.trim();
    setConfirmQuote(false);
    await act(async signal => {
      await request(controlsPath + 'quotes', {
        method: 'POST', retry: false, bindSession: true, signal,
        body: JSON.stringify({ rateDate: selectedDate, rate: quoteValue, expectedRevision, sourceReference: reference }),
      });
      if (!signal.aborted) {
        await readControls(signal, selectedDate);
        if (!signal.aborted) onChanged();
      }
    });
  }

  async function changePeriod() {
    if (!values?.can_manage || values.period?.state === 'CLOSED') return;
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

  const quoteIsSynthetic = Boolean(values?.quote
    && [...syntheticReferences].some(reference => reference.toUpperCase() === values.quote?.source_reference.trim().toUpperCase()));
  const quoteUsable = Boolean(values?.quote && !quoteIsSynthetic);
  const canApprove = Boolean(values?.can_approve_quote
    && quoteDate >= pilotStart && quoteDate <= pilotEnd && isValidRate(rate) && sourceReference.trim().length > 0);
  const periodMonth = quoteDate.slice(0, 7);

  return <details className={css.details} onToggle={event => {
    if (event.currentTarget.open && !values && !busy) void act(signal => readControls(signal, quoteDateRef.current));
  }}>
    <summary>{t('flockFx.controls')}</summary>
    <div className={css.fxControls}>
      <label>{t('flockFx.quoteDate')}
        <input aria-label={t('flockFx.quoteDate')} type="date" min={pilotStart} max={pilotEnd} value={quoteDate}
          disabled={busy} style={inputField} onChange={event => {
            const date = event.target.value;
            if (date >= pilotStart && date <= pilotEnd) void loadDate(date);
          }} />
      </label>
      {busy && <p role="status">{t('flockForm.loading')}</p>}
      {values && <>
        <section className={css.fxControlCard} aria-label={t('flockFx.quote')}>
          <h4>{t('flockFx.dailyQuote')}</h4>
          {values.quote && <>
            <p>{quoteIsSynthetic ? t('flockFx.legacyTestQuote') : t('flockFx.quoteApproved')} · {values.quote.rate_date ?? values.rate_date ?? quoteDate}
              {' · 1 LAK = '}{values.quote.rate}{' CNY · #'}{values.quote.revision}</p>
            <p className={css.inlineMeta}>{t('flockCash.configurationSource')} · {values.quote.source_reference}</p>
            {quoteIsSynthetic && <p role="note">{t('flockFx.legacyTestQuoteWarning')}</p>}
            {quoteUsable && <p className={css.inlineMeta}>{t('flockFx.quoteVersionHistory')}</p>}
          </>}
          {!quoteUsable && <p>{t('flockFx.quoteMissing')} · {quoteDate}</p>}
          {values.can_approve_quote && <div className={css.fxQuoteForm}>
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
          <p>{periodMonth} · {t(values.period?.state === 'OPEN' ? 'flockFx.periodOpen'
            : values.period ? 'flockFx.periodClosed' : 'flockFx.periodNotConfigured')}{values.period && <> · #{values.period.version}</>}</p>
          {values.period?.source_reference && <p className={css.inlineMeta}>{t('flockCash.configurationSource')} · {values.period.source_reference}</p>}
          {values.can_manage && periodMonth === '2026-12' && values.period?.state !== 'CLOSED' && <button type="button" style={secondaryActionButton} disabled={busy}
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
      message={<><strong>COMP-LAO-AGRI · {quoteDate}</strong><p>1 LAK = {rate || '—'} CNY</p>
        <p>{t('flockCash.configurationSource')} · {sourceReference || '—'}</p><p>{t('flockFx.approveQuoteConfirm')}</p></>}
      loading={busy} onCancel={() => setConfirmQuote(false)} onConfirm={() => void approveQuote()} />
    <ConfirmDialogV2 open={confirmOpen} title={t('flockFx.syntheticPeriod')} zIndex={AR_DIALOG_LAYER} message={<>
      <strong>COMP-LAO-AGRI · 2026-12</strong><p>{t('flockCash.configurationSource')} · {authorizedPeriodReference}</p>
      <p>{t('flockFx.openPeriodConfirm')}</p>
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
