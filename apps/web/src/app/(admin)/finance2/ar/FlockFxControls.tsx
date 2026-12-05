'use client';

import { useState } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';

interface Controls {
  quote: { rate: string; revision: number; source_reference: string } | null;
  period: { state: 'OPEN' | 'CLOSED'; version: number; source_reference: string } | null;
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

  async function readControls() {
    setValues(await request<Controls>(controlsPath + 'controls?' + new URLSearchParams({ date: testDay }),
      { cache: 'no-store' }));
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

  async function saveQuote() {
    if (!values || values.quote) return;
    await act(async () => {
      await request(controlsPath + 'quotes', {
        method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({ rateDate: testDay, rate: testRate, expectedRevision: 0, sourceReference: testReference }),
      });
      await readControls();
      onChanged();
    });
  }

  async function changePeriod() {
    if (!values || values.period?.state === 'CLOSED') return;
    const state = values.period ? 'CLOSED' : 'OPEN';
    if (state === 'CLOSED' && !window.confirm(t('flockFx.closePeriodConfirm'))) return;
    await act(async () => {
      await request(controlsPath + 'periods', {
        method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({ month: testDay.slice(0, 7), state, expectedVersion: values.period?.version ?? 0,
          sourceReference: testReference }),
      });
      await readControls();
      onChanged();
    });
  }

  return <details>
    <summary>{t('flockFx.controls')}</summary>
    <div style={{ display: 'grid', gap: 10, paddingBlock: 8 }}>
      <p>{t('flockFx.syntheticQuote')} · {testDay} · {testRate} CNY/LAK</p>
      {!values && <button type="button" disabled={busy} onClick={() => void act(readControls)}>
        {t('fin2.common.search', '查询')}
      </button>}
      {values && <>
        <div>
          {values.quote
            ? <p>1 LAK = {values.quote.rate} CNY · #{values.quote.revision}</p>
            : <button type="button" disabled={busy} onClick={() => void saveQuote()}>{t('flockFx.approveQuote')}</button>}
        </div>
        <div>
          <p>{testDay.slice(0, 7)} · {t(values.period?.state === 'OPEN' ? 'flockFx.periodOpen' : 'flockFx.periodClosed')}</p>
          {values.period?.state !== 'CLOSED' && <button type="button" disabled={busy} onClick={() => void changePeriod()}>
            {t(values.period ? 'flockFx.closePeriod' : 'flockFx.syntheticPeriod')}
          </button>}
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </details>;
}
