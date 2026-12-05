'use client';

import { useState, type FormEvent } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';

interface Controls {
  quote: { rate: string; revision: number; source_reference: string } | null;
  period: { state: 'OPEN' | 'CLOSED'; version: number; source_reference: string } | null;
}

const controlsPath = '/v2/finance/ar/flock-fx/';

export default function FlockFxControls({ day, onChanged }: { day: string; onChanged: () => void }) {
  const { t } = useLanguage();
  const [date, setDate] = useState(day);
  const [loaded, setLoaded] = useState<{ date: string; values: Controls }>();
  const [rate, setRate] = useState('');
  const [quoteReference, setQuoteReference] = useState('');
  const [periodReference, setPeriodReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const values = loaded?.date === date ? loaded.values : undefined;

  async function readDate() {
    const result = await request<Controls>(controlsPath + 'controls?' + new URLSearchParams({ date }), { cache: 'no-store' });
    setLoaded({ date, values: result });
  }

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('flockCash.loadError'));
    } finally {
      setBusy(false);
    }
  }

  async function saveQuote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!values || !quoteReference.trim()) return;
    await act(async () => {
      await request(controlsPath + 'quotes', {
        method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({ rateDate: date, rate, expectedRevision: values.quote?.revision ?? 0, sourceReference: quoteReference.trim() }),
      });
      setRate('');
      setQuoteReference('');
      await readDate();
      onChanged();
    });
  }

  async function changePeriod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!values || !periodReference.trim() || values.period?.state === 'CLOSED') return;
    const state = values.period ? 'CLOSED' : 'OPEN';
    if (state === 'CLOSED' && !window.confirm(t('flockFx.closePeriodConfirm'))) return;
    await act(async () => {
      await request(controlsPath + 'periods', {
        method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({ month: date.slice(0, 7), state, expectedVersion: values.period?.version ?? 0, sourceReference: periodReference.trim() }),
      });
      setPeriodReference('');
      await readDate();
      onChanged();
    });
  }

  return <details>
    <summary>{t('flockFx.controls')}</summary>
    <div style={{ display: 'grid', gap: 10, paddingBlock: 8 }}>
      <div>
        <label>{t('flockFx.quoteDate')} <input type="date" value={date} disabled={busy}
          onChange={event => { setDate(event.target.value); setLoaded(undefined); }} /></label>{' '}
        <button type="button" disabled={busy || !date} onClick={() => void act(readDate)}>{t('fin2.common.search', '查询')}</button>
      </div>
      {values && <>
        <form onSubmit={saveQuote}>
          <p>{values.quote ? <>1 LAK = {values.quote.rate} CNY · #{values.quote.revision} · {values.quote.source_reference}</>
            : t('flockFx.quoteMissing')}</p>
          <label>LAK → CNY <input required inputMode="decimal" value={rate} disabled={busy} onChange={event => setRate(event.target.value)} /></label>{' '}
          <label>{t('flockFx.sourceReference')} <input required value={quoteReference} maxLength={250} disabled={busy}
            onChange={event => setQuoteReference(event.target.value)} /></label>{' '}
          <button type="submit" disabled={busy}>{t('flockFx.approveQuote')}</button>
        </form>
        <form onSubmit={changePeriod}>
          <p>{date.slice(0, 7)} · {t(values.period?.state === 'OPEN' ? 'flockFx.periodOpen' : 'flockFx.periodClosed')}
            {values.period && <> · {values.period.source_reference}</>}</p>
          {values.period?.state !== 'CLOSED' && <>
            <label>{t('flockFx.sourceReference')} <input required value={periodReference} maxLength={250} disabled={busy}
              onChange={event => setPeriodReference(event.target.value)} /></label>{' '}
            <button type="submit" disabled={busy}>{t(values.period ? 'flockFx.closePeriod' : 'flockFx.openPeriod')}</button>
          </>}
        </form>
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </details>;
}
