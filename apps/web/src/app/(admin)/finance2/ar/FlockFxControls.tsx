'use client';

import { useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';

interface Controls {
  quote: { rate: string; revision: number; source_reference: string } | null;
  period: { state: 'OPEN' | 'CLOSED'; version: number; source_reference: string } | null;
  can_manage: boolean;
}

const controlsPath = '/v2/finance/ar/flock-fx/';
const testDay = '2026-12-05';
const testRate = '0.00035783';
const testReference = 'ISSUE-677-SYNTHETIC-2026-12-05';

export default function FlockFxControls({ onChanged }: { onChanged: () => void }) {
  const { t } = useLanguage();
  const [values, setValues] = useState<Controls>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function readControls(signal: AbortSignal) {
    try {
      const controls = await request<Controls>(controlsPath + 'controls?' + new URLSearchParams({ date: testDay }),
        { cache: 'no-store', signal });
      if (!signal.aborted) setValues(controls);
    } catch (failure) {
      if (!signal.aborted) setValues(undefined);
      throw failure;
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
      active.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function refresh(signal: AbortSignal) {
    await readControls(signal);
    if (!signal.aborted) onChanged();
  }

  async function saveQuote() {
    if (!values?.can_manage || values.quote) return;
    await act(async signal => {
      await request(controlsPath + 'quotes', {
        method: 'POST', retry: false, bindSession: true, signal,
        body: JSON.stringify({ rateDate: testDay, rate: testRate, expectedRevision: 0, sourceReference: testReference }),
      });
      if (!signal.aborted) await refresh(signal);
    });
  }

  async function changePeriod() {
    if (!values?.can_manage || values.period?.state === 'CLOSED') return;
    const state = values.period ? 'CLOSED' : 'OPEN';
    if (state === 'CLOSED' && !window.confirm(t('flockFx.closePeriodConfirm'))) return;
    await act(async signal => {
      await request(controlsPath + 'periods', {
        method: 'POST', retry: false, bindSession: true, signal,
        body: JSON.stringify({ month: testDay.slice(0, 7), state, expectedVersion: values.period?.version ?? 0,
          sourceReference: testReference }),
      });
      if (!signal.aborted) await refresh(signal);
    });
  }

  return <details onToggle={event => { if (event.currentTarget.open) void act(refresh); }}>
    <summary>{t('flockFx.controls')}</summary>
    <div style={{ display: 'grid', gap: 10, paddingBlock: 8 }}>
      <p>{t('flockFx.syntheticQuote')} · {testDay} · {testRate} CNY/LAK</p>
      {busy && <p role="status">{t('flockForm.loading')}</p>}
      {values && <>
        <div>
          {values.quote
            ? <p>{t('flockFx.quoteApproved')} · 1 LAK = {values.quote.rate} CNY · #{values.quote.revision}</p>
            : <p>{t('flockFx.quoteMissing')}</p>}
          {values.can_manage && !values.quote && <button type="button" disabled={busy} onClick={() => void saveQuote()}>
            {t('flockFx.approveQuote')}
          </button>}
        </div>
        <div>
          <p>{testDay.slice(0, 7)} · {t(values.period?.state === 'OPEN' ? 'flockFx.periodOpen'
            : values.period ? 'flockFx.periodClosed' : 'flockFx.periodNotConfigured')}
          {values.period && <> · #{values.period.version}</>}</p>
          {values.can_manage && values.period?.state !== 'CLOSED' && <button type="button" disabled={busy} onClick={() => void changePeriod()}>
            {t(values.period ? 'flockFx.closePeriod' : 'flockFx.syntheticPeriod')}
          </button>}
        </div>
        {values.can_manage === false && <p>{t('flockFx.shadowReadOnly')}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      {(values || error) && <button type="button" disabled={busy} onClick={() => void act(refresh)}>
        {t('flockFx.refreshControls')}
      </button>}
    </div>
  </details>;
}
