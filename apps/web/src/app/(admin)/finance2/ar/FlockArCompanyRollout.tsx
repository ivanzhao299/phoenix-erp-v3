'use client';

import { useEffect, useState } from 'react';
import { ConfirmDialogV2 } from '@/components/design-system';
import { inputField, primaryActionButton } from '@/components/design-system/cockpit-styles';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import FlockFxControls from './FlockFxControls';
import FlockArManualFxRequests from './FlockArManualFxRequests';
import css from './FlockArCurrencyPolicies.module.css';
import { AR_DIALOG_LAYER } from './overlay-layers';

type Rollout = {
  company_code: string;
  currency_code: 'CNY' | 'LAK';
  finance_date: string;
  current_version: number;
  event: { action: 'ACTIVATED' | 'HOLD' } | null;
  can_manage: boolean;
  ready: boolean;
  blockers: string[];
};

const controlsPath = '/v2/finance/ar/company-flock-fx';

export default function FlockArCompanyRollout({ companyCode, currencyCode }: {
  companyCode: string;
  currencyCode: 'CNY' | 'LAK';
}) {
  const { t } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<Rollout>();
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'ACTIVATED' | 'HOLD'>();
  const [saving, setSaving] = useState(false);
  const reload = () => setRefresh(value => value + 1);

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ companyCode, currencyCode });
    void request<Rollout>(`${controlsPath}/runtime?${query}`, { cache: 'no-store', signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted && result.company_code === companyCode && result.currency_code === currencyCode) setState(result);
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : t('flockPolicy.loadError'));
      });
    return () => controller.abort();
  }, [companyCode, currencyCode, expanded, refresh, t]);

  async function confirm() {
    if (!pending || !state || !source.trim()) return;
    setSaving(true);
    setError('');
    try {
      await request(controlsPath + '/runtime-events', {
        method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({
          companyCode, currencyCode, action: pending, sourceReference: source.trim(),
          expectedVersion: state.current_version, expectedFinanceDate: state.finance_date,
        }),
      });
      setSource('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('flockPolicy.actionError'));
    } finally {
      setPending(undefined);
      setState(undefined);
      setSaving(false);
      reload();
    }
  }

  const active = state?.event?.action === 'ACTIVATED';
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{t('flockRollout.title')}</summary>
    {expanded && state && <>
      <p role="status">{companyCode} · {currencyCode} · {state.finance_date} · {
        t(active ? 'flockRollout.active' : state.event ? 'flockRollout.held' : 'flockRollout.legacy')
      }</p>
      <p className={css.muted}>{t('flockRollout.sameMonth')}</p>
      {state.blockers?.length > 0 && <ul>{state.blockers.map(blocker =>
        <li key={blocker}>{t(`flockRollout.${blocker}`, blocker)}</li>)}</ul>}
      {state.blockers.includes('ROLLOUT_ACCOUNT_UNAVAILABLE') &&
        <a href="/finance2/cash-accounts">{t('flockRollout.accounts')}</a>}
      {state.can_manage && <FlockFxControls companyCode={companyCode} companyRollout originalDate={state.finance_date} onChanged={reload} />}
      {currencyCode === 'LAK' && <FlockArManualFxRequests companyCode={companyCode} onChanged={reload} />}
      {state.can_manage && <div className={css.actions}>
        <label className={css.field}>{t('flockRollout.reference')}<input value={source} maxLength={250} style={inputField}
          onChange={event => setSource(event.target.value)} /></label>
        <button type="button" style={primaryActionButton} disabled={saving || !source.trim() || (!active && !state.ready)}
          onClick={() => setPending(active ? 'HOLD' : 'ACTIVATED')}>
          {t(active ? 'flockRollout.holdAction' : 'flockRollout.activateAction')}
        </button>
      </div>}
    </>}
    {error && <p className={css.error} role="alert">{error}</p>}
    <ConfirmDialogV2 open={!!pending}
      title={t(pending === 'HOLD' ? 'flockRollout.holdAction' : 'flockRollout.activateAction')}
      message={<p>{companyCode} · {currencyCode} · {state?.finance_date} · {source}</p>}
      loading={saving} zIndex={AR_DIALOG_LAYER} onCancel={() => setPending(undefined)} onConfirm={() => void confirm()} />
  </details>;
}
