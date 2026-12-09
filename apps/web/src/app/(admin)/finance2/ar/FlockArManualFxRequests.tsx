'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { primaryActionButton, secondaryActionButton } from '@/components/design-system/cockpit-styles';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import css from './FlockArCurrencyPolicies.module.css';
import { isFlockArFormDate } from './flock-ar-form-date';

type Kind = 'PUBLISH' | 'REPLACE' | 'STOP';
type Status = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
type RequestRow = {
  id: string; kind: Kind; valid_from: string; valid_through: string; rate?: string | null;
  source_reference: string; submitted_by: string; submitted_at: string; status: Status;
  decided_by?: string | null; decided_at?: string | null; decision_reference?: string | null; can_decide: boolean;
};
type Day = { date: string; quote_revision: number | null; decision_version: number | null; state: string; rate?: string; blocker?: string };
type ListResult = { items: RequestRow[]; finance_date: string; can_submit: boolean };
type PreviewResult = { finance_date: string; days: Day[] };
type PreviewContext = PreviewResult & { companyCode: string; validFrom: string; validThrough: string };
type IdempotencyKey = { fingerprint: string; key: string };
const path = '/v2/finance/ar/manual-fx/requests';
const initialDate = () => {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Vientiane', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = (type: string) => parts.find(value => value.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
};

export default function FlockArManualFxRequests({ companyCode, onChanged }: { companyCode: string; onChanged?: () => void }) {
  const { t } = useLanguage();
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [canSubmit, setCanSubmit] = useState(false);
  const [kind, setKind] = useState<Kind>('PUBLISH');
  const [validFrom, setValidFrom] = useState(initialDate);
  const [validThrough, setValidThrough] = useState(initialDate);
  const [rate, setRate] = useState('');
  const [source, setSource] = useState('');
  const [decisionSource, setDecisionSource] = useState('');
  const [preview, setPreview] = useState<PreviewContext | null>(null);
  const [financeDate, setFinanceDate] = useState('');
  const [loading, setLoading] = useState(false);
  const [previewRefreshing, setPreviewRefreshing] = useState(false);
  const [previewStale, setPreviewStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [notice, setNotice] = useState('');
  const [decisionRow, setDecisionRow] = useState<RequestRow | null>(null);
  const [decision, setDecision] = useState<'APPROVED' | 'REJECTED'>('APPROVED');
  const seq = useRef(0);
  const submitIdempotency = useRef<IdempotencyKey | null>(null);
  const decisionIdempotency = useRef<IdempotencyKey | null>(null);
  const startDateValid = isFlockArFormDate(validFrom);
  const endDateValid = isFlockArFormDate(validThrough) && validThrough !== '9999-12-31';
  const rangeValid = startDateValid && endDateValid && validThrough >= validFrom
    && validFrom.slice(0, 7) === validThrough.slice(0, 7);
  const needsRate = kind !== 'STOP';
  const rateValue = rate.trim();
  const rateValid = !needsRate || (/^\d{1,10}(?:\.\d{1,8})?$/.test(rateValue) && /[1-9]/.test(rateValue));
  const previewIsCurrent = preview?.companyCode === companyCode && preview.validFrom === validFrom && preview.validThrough === validThrough;
  const days = previewIsCurrent ? preview?.days ?? [] : [];
  const blockedDay = days.find(day =>
    (kind === 'PUBLISH' ? day.state === 'QUOTE_EXISTS' : day.state !== 'QUOTE_EXISTS')
    || Boolean(day.blocker && (kind !== 'STOP' || day.blocker === 'COMPANY_OR_CURRENCY_INACTIVE')));
  const canSend = canSubmit && rangeValid && rateValid && previewIsCurrent && !previewStale && !previewRefreshing && !previewError
    && days.length > 0 && !blockedDay && Boolean(source.trim()) && !saving;
  const blockedDayHint = blockedDay?.blocker && (kind !== 'STOP' || blockedDay.blocker === 'COMPANY_OR_CURRENCY_INACTIVE')
    ? t(`manualFx.blocker.${blockedDay.blocker}`, t('manualFx.rangeConflict')) : t('manualFx.rangeConflict');
  const makeRequestKey = (ref: { current: IdempotencyKey | null }, payload: unknown) => {
    const fingerprint = JSON.stringify(payload);
    if (ref.current?.fingerprint !== fingerprint) ref.current = { fingerprint, key: globalThis.crypto.randomUUID() };
    return ref.current.key;
  };
  const refreshList = useCallback(async (signal?: AbortSignal) => {
    const query = new URLSearchParams({ companyCode });
    const result = await request<ListResult>(`${path}?${query}`, { cache: 'no-store', signal });
    if (signal?.aborted) return;
    setRows(result.items ?? []); setCanSubmit(result.can_submit === true); setFinanceDate(result.finance_date ?? '');
  }, [companyCode]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void refreshList(controller.signal).catch(failure => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : t('manualFx.loadError'));
      });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyCode, refreshList, t]);

  useEffect(() => {
    if (!rangeValid) return;
    const controller = new AbortController();
    const current = ++seq.current;
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({ companyCode, validFrom, validThrough });
      void request<PreviewResult>(`/v2/finance/ar/manual-fx/preview?${query}`, { cache: 'no-store', signal: controller.signal })
        .then(result => { if (!controller.signal.aborted && current === seq.current) {
          setPreview({ ...result, days: result.days ?? [], companyCode, validFrom, validThrough });
          setPreviewStale(false); setPreviewError(''); setFinanceDate(result.finance_date ?? '');
        } })
        .catch(failure => { if (!controller.signal.aborted && current === seq.current) setPreviewError(failure instanceof Error ? failure.message : t('manualFx.loadError')); });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyCode, validFrom, validThrough, rangeValid, t]);

  function changeRangeDate(value: string, setDate: (date: string) => void) {
    seq.current++;
    setDate(value);
    setPreview(null);
    setPreviewRefreshing(false);
    setPreviewError('');
  }

  async function repreview() {
    if (!rangeValid || saving) return;
    const current = ++seq.current;
    setPreviewRefreshing(true); setPreviewError('');
    try {
      const query = new URLSearchParams({ companyCode, validFrom, validThrough });
      const result = await request<PreviewResult>(`/v2/finance/ar/manual-fx/preview?${query}`, { cache: 'no-store' });
      if (current !== seq.current) return;
      setPreview({ ...result, days: result.days ?? [], companyCode, validFrom, validThrough });
      setPreviewStale(false); setFinanceDate(result.finance_date ?? '');
    } catch (failure) { if (current === seq.current) setPreviewError(failure instanceof Error ? failure.message : t('manualFx.loadError')); }
    finally { if (current === seq.current) setPreviewRefreshing(false); }
  }

  async function submit() {
    if (!canSend) return;
    setSaving(true); setSubmitError(''); setNotice('');
    try {
      const expectedDays = days.map(day => ({ date: day.date, quoteRevision: day.quote_revision, decisionVersion: day.decision_version }));
      const payload = { companyCode, kind, validFrom, validThrough, ...(needsRate ? { rate: rateValue } : {}),
        sourceReference: source.trim(), expectedDays };
      await request(path, { method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({ ...payload, requestKey: makeRequestKey(submitIdempotency, payload) }) });
      submitIdempotency.current = null;
      setNotice(t('manualFx.submitted')); setRate(''); setSource('');
      try { await refreshList(); } catch (failure) { setError(failure instanceof Error ? failure.message : t('manualFx.loadError')); }
    } catch (failure) {
      setSubmitError(failure instanceof Error ? failure.message : t('manualFx.actionError'));
      if ((failure as { status?: number })?.status === 409) {
        setPreviewStale(true);
      }
    }
    finally { setSaving(false); }
  }

  async function decide() {
    if (!decisionRow || !decisionSource.trim() || saving || !decisionRow.can_decide) return;
    const rowId = decisionRow.id;
    setSaving(true); setError(''); setNotice('');
    try {
      const decisionPayload = { id: rowId, companyCode, decision, sourceReference: decisionSource.trim() };
      await request(`${path}/${encodeURIComponent(rowId)}/decisions`, { method: 'POST', retry: false, bindSession: true,
        body: JSON.stringify({ companyCode, decision, sourceReference: decisionSource.trim(), requestKey: makeRequestKey(decisionIdempotency, decisionPayload) }) });
      decisionIdempotency.current = null;
      setNotice(t(decision === 'APPROVED' ? 'manualFx.approved' : 'manualFx.rejected'));
      setDecisionRow(null); setDecisionSource('');
      try { await refreshList(); } catch (failure) { setError(failure instanceof Error ? failure.message : t('manualFx.loadError')); }
      if (decision === 'APPROVED') onChanged?.();
    } catch (failure) { setError(failure instanceof Error ? failure.message : t('manualFx.actionError')); }
    finally { setSaving(false); }
  }

  const statusLabel = (status: Status) => t(`manualFx.status.${status.toLowerCase()}`);
  return <section className={css.workbench} aria-labelledby="flock-manual-fx-title" data-testid="manual-fx-workbench">
    <header className={css.header}><div><h3 id="flock-manual-fx-title">{t('manualFx.title')}</h3>
      <p className={css.muted}>{t('manualFx.subtitle')} · {companyCode} · {financeDate || '—'}</p></div>
      <button type="button" style={secondaryActionButton} disabled={loading || saving} onClick={() => { setLoading(true); void refreshList().catch(f => setError(f instanceof Error ? f.message : t('manualFx.loadError'))).finally(() => setLoading(false)); }}>{t('manualFx.refresh')}</button></header>
    <div className={css.notice} role="note">{t('manualFx.noPosting')}</div>
    <div className={css.formGrid}>
      <label className={css.field}>{t('manualFx.kind')}<select value={kind} disabled={saving} onChange={event => setKind(event.target.value as Kind)}>
        <option value="PUBLISH">{t('manualFx.kind.publish')}</option><option value="REPLACE">{t('manualFx.kind.replace')}</option><option value="STOP">{t('manualFx.kind.stop')}</option>
      </select></label>
      <label className={css.field}>{t('manualFx.validFrom')}<input type="date" max="9999-12-31" value={validFrom} disabled={saving}
        aria-invalid={!startDateValid} aria-describedby={!rangeValid ? 'flock-manual-range-error' : undefined}
        onChange={event => changeRangeDate(event.target.value, setValidFrom)} /></label>
      <label className={css.field}>{t('manualFx.validThrough')}<input type="date" max="9999-12-30" value={validThrough} disabled={saving}
        aria-invalid={!rangeValid} aria-describedby={!rangeValid ? 'flock-manual-range-error' : undefined}
        onChange={event => changeRangeDate(event.target.value, setValidThrough)} /></label>
      {needsRate && <label className={css.field}>{t('manualFx.rate')}<input inputMode="decimal" value={rate} disabled={saving}
        aria-invalid={!!rateValue && !rateValid} aria-describedby="flock-manual-rate-hint"
        onChange={event => setRate(event.target.value)} placeholder="0.00000000" /></label>}
      <label className={css.field}>{t('manualFx.source')}<input maxLength={250} value={source} disabled={saving} onChange={event => setSource(event.target.value)} /></label>
      <div className={css.actions}><button type="button" className={css.submitButton} style={{ ...primaryActionButton, cursor: canSend ? 'pointer' : 'not-allowed' }}
        disabled={!canSend} aria-describedby={!canSend ? 'flock-manual-submit-hint' : undefined} onClick={() => void submit()}>{t('manualFx.submit')}</button>
        <button type="button" style={secondaryActionButton} disabled={previewRefreshing || saving || !rangeValid} onClick={() => void repreview()}>{t('manualFx.repreview')}</button></div>
    </div>
    <div id="flock-manual-submit-hint" className={css.formFeedback}>
      {!canSubmit && <p className={css.muted}>{t('manualFx.submitUnavailable')}</p>}
      {!rangeValid && <p className={css.error} id="flock-manual-range-error">{t('manualFx.invalidRange')}</p>}
      {needsRate && <p id="flock-manual-rate-hint" className={!rateValid && rateValue ? css.error : css.muted}>{t('manualFx.rateInputHint')}</p>}
      {blockedDay && <p className={css.muted}>{blockedDay.date} · {blockedDayHint}</p>}
      {blockedDay?.blocker === 'PERIOD_NOT_OPEN' && kind !== 'STOP' && <p className={css.muted}>{t('manualFx.periodSetupHint')}</p>}
      {rangeValid && !previewStale && !previewError && (previewRefreshing || !previewIsCurrent) && <p className={css.muted}>{t('manualFx.previewLoading')}</p>}
      {canSubmit && rangeValid && !source.trim() && <p className={css.muted}>{t('manualFx.sourceRequired')}</p>}
      {previewError && <p className={css.error} role="alert">{previewError}</p>}
      {submitError && <p className={css.error} role="alert">{submitError}</p>}
      {previewStale && <p className={css.error} role="alert">{t('manualFx.previewStale')}</p>}
    </div>
    <h4>{t('manualFx.preview')}</h4>
    <div className={css.tableWrap}><table className={css.table} data-testid="manual-fx-days"><thead><tr>
      <th>{t('manualFx.date')}</th><th>{t('manualFx.quoteRevision')}</th><th>{t('manualFx.rate')}</th><th>{t('manualFx.decisionVersion')}</th><th>{t('manualFx.dayState')}</th>
    </tr></thead><tbody>{days.map(day => <tr key={day.date}><td>{day.date}</td><td>{day.quote_revision ?? '—'}</td><td>{day.rate ?? '—'}</td><td>{day.decision_version ?? '—'}</td>
      <td><span className={css.status}>{day.state === 'QUOTE_EXISTS' && financeDate && day.date > financeDate
        ? t('manualFx.day.scheduled') : t(`manualFx.day.${day.state.toLowerCase()}`, day.state)}</span>
        {day.blocker && <div className={css.muted}>{t(`manualFx.blocker.${day.blocker}`, day.blocker)}</div>}</td></tr>)}
      {!days.length && <tr><td colSpan={5} className={css.muted}>{t('manualFx.noPreview')}</td></tr>}</tbody></table></div>
    <h4>{t('manualFx.requests')}</h4>
    <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{t('manualFx.kind')}</th><th>{t('manualFx.validity')}</th><th>{t('manualFx.rate')}</th><th>{t('manualFx.source')}</th><th>{t('manualFx.submitter')}</th><th>{t('manualFx.statusLabel')}</th><th>{t('manualFx.decider')}</th><th>{t('manualFx.actions')}</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}><td>{t(`manualFx.kind.${row.kind.toLowerCase()}`)}</td><td>{row.valid_from} – {row.valid_through}</td><td>{row.rate ?? '—'}</td><td>{row.source_reference}</td><td>{row.submitted_by}<div className={css.muted}>{row.submitted_at}</div></td><td><span className={css.status}>{statusLabel(row.status)}</span></td>
        <td>{row.decided_by ?? '—'}{row.decided_at && <div className={css.muted}>{row.decided_at}</div>}{row.decision_reference && <div className={css.muted}>{row.decision_reference}</div>}</td>
        <td>{row.status === 'PENDING_APPROVAL' && row.can_decide && <div className={css.actions}><button type="button" style={primaryActionButton} disabled={saving} onClick={() => { setDecisionRow(row); setDecision('APPROVED'); }}>{t('manualFx.approve')}</button><button type="button" style={secondaryActionButton} disabled={saving} onClick={() => { setDecisionRow(row); setDecision('REJECTED'); }}>{t('manualFx.reject')}</button></div>}</td></tr>)}
        {!rows.length && <tr><td colSpan={8} className={css.muted}>{t('manualFx.empty')}</td></tr>}</tbody></table></div>
    {decisionRow && <div className={css.preview} role="group" aria-label={t('manualFx.decisionPanel')}>
      <strong>{t(decision === 'APPROVED' ? 'manualFx.approve' : 'manualFx.reject')}: {decisionRow.kind} · {decisionRow.valid_from} – {decisionRow.valid_through}</strong>
      <label className={css.field}>{t('manualFx.decisionSource')}<input maxLength={250} value={decisionSource} disabled={saving} onChange={event => setDecisionSource(event.target.value)} /></label>
      <div className={css.actions}><button type="button" style={primaryActionButton} disabled={saving || !decisionSource.trim()} onClick={() => void decide()}>{t('manualFx.confirmDecision')}</button><button type="button" style={secondaryActionButton} disabled={saving} onClick={() => setDecisionRow(null)}>{t('manualFx.cancel')}</button></div>
    </div>}
    {notice && <p className={css.success} role="status">{notice}</p>}{error && <p className={css.error} role="alert">{error}</p>}
  </section>;
}
