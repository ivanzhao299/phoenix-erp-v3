'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CompanySelector } from '@/components/shared-selectors/MasterDataSelectors';
import { ConfirmDialogV2 } from '@/components/design-system';
import { secondaryActionButton, primaryActionButton, inputField } from '@/components/design-system/cockpit-styles';
import { usePermission } from '@/hooks/usePermission';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import css from './FlockArCurrencyPolicies.module.css';
import { AR_DIALOG_LAYER } from './overlay-layers';
import FlockArCompanyRollout from './FlockArCompanyRollout';
import { isFlockArFormDate } from './flock-ar-form-date';

type Currency = 'CNY' | 'LAK';
type Policy = {
  id?: string; version?: number; status?: string; state?: string; companyCode?: string; company_code?: string;
  request_version?: number; current_version?: number; approval_version?: number; can_decide?: boolean; can_suspend?: boolean;
  decision?: string;
  currencyCode?: Currency; currency_code?: Currency; validFrom?: string; valid_from?: string;
  validThroughExclusive?: string; valid_through_exclusive?: string; approvalReference?: string;
  approval_reference?: string; submittedBy?: string; submitted_by?: string; approvedBy?: string; approved_by?: string;
  decisionReference?: string; decision_reference?: string;
};
type ListResponse = Policy[] | { items?: Policy[]; records?: Policy[]; policies?: Policy[]; currentVersion?: number; current_version?: number; can_submit?: boolean; can_decide?: boolean };
type Preview = { eligible?: boolean; status?: string; policyVersion?: number; policy_version?: number; current_version?: number; validFrom?: string; valid_from?: string; validThroughExclusive?: string; valid_through_exclusive?: string; reason?: string; functional_currency?: string; finance_time_zone?: string; legacy?: { allowed: boolean; reason?: string }; comparison?: string; runtime?: string; policy?: { approval_version?: number; approvalVersion?: number } | null };
type PolicyAction = { kind: 'submit' | 'approve' | 'reject' | 'suspend'; row?: Policy };

const basePath = '/v2/finance/ar/flock-policies';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Vientiane' });
const rowArray = (value: ListResponse): Policy[] => Array.isArray(value) ? value : value.items ?? value.records ?? value.policies ?? [];
const get = <T,>(...values: (T | undefined)[]): T | undefined => values.find(value => value !== undefined && value !== null);

export default function FlockArCurrencyPolicies() {
  const { t } = useLanguage();
  const { canView, canEdit, user } = usePermission('MENU_FIN2_AR_LEDGER');
  const arPermission = usePermission('MENU_FIN2_AR');
  const companyCodes = Array.isArray(user.companyCodes) ? user.companyCodes as string[] : [];
  const [companyCode, setCompanyCode] = useState(companyCodes.length === 1 ? companyCodes[0] : '');
  const [currency, setCurrency] = useState<Currency>('LAK');
  const [businessDate, setBusinessDate] = useState(today());
  const [validFrom, setValidFrom] = useState(today());
  const [validThrough, setValidThrough] = useState('');
  const [reference, setReference] = useState('');
  const [decisionReference, setDecisionReference] = useState('');
  const [rows, setRows] = useState<Policy[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [expectedVersion, setExpectedVersion] = useState(0);
  const [apiCapabilities, setApiCapabilities] = useState({ canSubmit: false, canDecide: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingAction, setPendingAction] = useState<PolicyAction | null>(null);
  const readSequence = useRef(0);
  const shadow = Boolean(user.impersonatedBy);
  const hasSubmitPermission = canView && canEdit && arPermission.canEdit && !shadow;
  const canDecide = canView && canEdit && arPermission.canApprove && !shadow;
  const startDateValid = isFlockArFormDate(validFrom);
  const endDateValid = isFlockArFormDate(validThrough);
  const dateError = !startDateValid || !endDateValid ? t('flockPolicy.dateIncomplete')
    : validThrough <= validFrom ? t('flockPolicy.dateOrder') : '';
  const submitHint = dateError || (!reference.trim() ? t('flockPolicy.submitReferenceRequired') : '');
  const submitDisabled = busy || !companyCode || !!submitHint;

  const refresh = useCallback(async () => {
    const sequence = ++readSequence.current;
    if (!companyCode || !canView) { setRows([]); setPreview(null); setApiCapabilities({ canSubmit: false, canDecide: false }); return; }
    setBusy(true); setError('');
    try {
      const qs = new URLSearchParams({ companyCode, currencyCode: currency });
      const data = await request<ListResponse>(`${basePath}?${qs}`, { cache: 'no-store' });
      if (sequence !== readSequence.current) return;
      setRows(rowArray(data));
      setApiCapabilities({ canSubmit: !Array.isArray(data) && data.can_submit === true,
        canDecide: !Array.isArray(data) && data.can_decide === true });
      const version = !Array.isArray(data) ? get(data.currentVersion, data.current_version) : undefined;
      setExpectedVersion(typeof version === 'number' ? version : Math.max(0, ...rowArray(data).map(row => Number(row.current_version) || 0)));
      const params = new URLSearchParams({ companyCode, currencyCode: currency, businessDate });
      const result = await request<Preview>(`${basePath}/preview?${params}`, { cache: 'no-store' });
      if (sequence === readSequence.current) setPreview(result);
    } catch (failure) {
      if (sequence !== readSequence.current) return;
      setApiCapabilities({ canSubmit: false, canDecide: false });
      setError(failure instanceof Error ? failure.message : t('flockPolicy.loadError'));
    } finally { if (sequence === readSequence.current) setBusy(false); }
  }, [businessDate, canView, companyCode, currency, t]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void refresh(); }, 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  function beginAction(action: PolicyAction) {
    setActionError('');
    setPendingAction(action);
  }

  function clearActionFeedback() {
    setActionError('');
    setNotice('');
  }

  async function runAction() {
    if (!pendingAction || !companyCode) return;
    const action = pendingAction;
    if ((action.kind === 'reject' || action.kind === 'suspend') && !decisionReference.trim()) {
      setActionError(t('flockPolicy.referenceRequired'));
      return;
    }
    setBusy(true); setActionError(''); setNotice('');
    try {
      const row = action.row;
      const requestVersion = Number(row?.request_version ?? row?.version ?? expectedVersion);
      const rowCurrency = get(row?.currencyCode, row?.currency_code, currency) as Currency;
      const bodyBase = { companyCode, currencyCode: rowCurrency, expectedVersion: Number(row?.current_version ?? expectedVersion) };
      if (action.kind === 'submit') {
        await request(basePath + '/requests', { method: 'POST', retry: false, bindSession: true, body: JSON.stringify({
          companyCode, currencyCode: currency, validFrom, validThroughExclusive: validThrough,
          approvalReference: reference.trim(), requestKey: globalThis.crypto.randomUUID(), expectedVersion,
        }) });
      } else if (action.kind === 'approve' && requestVersion) {
        await request(`${basePath}/requests/${requestVersion}/approve`, { method: 'POST', retry: false, bindSession: true, body: JSON.stringify(bodyBase) });
      } else if (action.kind === 'reject' && requestVersion) {
        await request(`${basePath}/requests/${requestVersion}/reject`, { method: 'POST', retry: false, bindSession: true, body: JSON.stringify({ ...bodyBase, decisionReference: decisionReference.trim() }) });
      } else if (action.kind === 'suspend' && row?.approval_version) {
        await request(`${basePath}/approvals/${row.approval_version}/suspend`, { method: 'POST', retry: false, bindSession: true, body: JSON.stringify({ ...bodyBase, expectedVersion: Number(row.current_version ?? expectedVersion), effectiveDate: businessDate, decisionReference: decisionReference.trim() }) });
      }
      setNotice(t('flockPolicy.saved'));
      setReference(''); setDecisionReference(''); setPendingAction(null);
      await refresh();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : t('flockPolicy.actionError');
      const conflict = (failure as { status?: number })?.status === 409;
      setActionError(conflict ? `${message} ${t('flockPolicy.conflict')}` : message);
      await refresh();
    } finally { setBusy(false); }
  }

  const confirmation = useMemo(() => {
    if (!pendingAction) return '';
    return t(`flockPolicy.confirm.${pendingAction.kind}`);
  }, [pendingAction, t]);

  if (!canView) return null;
  const previewEligible = preview?.eligible === true || String(preview?.status ?? '').toUpperCase() === 'APPROVED';
  return <section className={css.workbench} aria-labelledby="flock-ar-policy-title">
    <header className={css.header}><div><h2 id="flock-ar-policy-title">{t('flockPolicy.title')}</h2>
      <div className={css.muted}>{t('flockPolicy.subtitle')}</div></div>
      <button type="button" style={secondaryActionButton} onClick={() => void refresh()} disabled={busy}>{t('flockPolicy.refresh')}</button>
    </header>
    <div className={css.notice} role="note">{t(preview?.runtime === 'CONFIGURED' ? 'flockRollout.configuredNotice' : 'flockPolicy.runtimeNotice')}</div>
    <div className={css.filters}>
      <label className={css.field}>{t('flockPolicy.company')}<CompanySelector value={companyCode} onChange={value => {
        clearActionFeedback();
        setCompanyCode(value);
      }} /></label>
      <label className={css.field}>{t('flockPolicy.currency')}<select value={currency} disabled={busy} onChange={event => {
        clearActionFeedback();
        setCurrency(event.target.value as Currency);
      }}><option value="CNY">CNY</option><option value="LAK">LAK</option></select></label>
      <label className={css.field}>{t('flockPolicy.previewDate')}<input type="date" value={businessDate} disabled={busy} onChange={event => setBusinessDate(event.target.value)} /></label>
      <div className={css.actions}><button type="button" style={secondaryActionButton} disabled={busy || !companyCode} onClick={() => void refresh()}>{t('flockPolicy.check')}</button></div>
    </div>
    {preview && <div className={css.preview} role="status"><strong>{previewEligible ? t('flockPolicy.previewEligible') : t('flockPolicy.previewNotEligible')}</strong>
      {' · '}{preview.policy?.approval_version ? `#${preview.policy.approval_version}` : ''}{preview.reason ? ` · ${preview.reason}` : ''}
      {preview.functional_currency && <p>{t('flockPolicy.functionalCurrency')}: {preview.functional_currency} · {t('flockPolicy.timeZone')}: {preview.finance_time_zone}</p>}
      {preview.runtime === 'LEGACY' && <p>{t('flockPolicy.legacyRuntime')} · {preview.legacy?.allowed ? t('flockPolicy.legacyAllowed') : t('flockPolicy.legacyBlocked')}{preview.legacy?.reason ? ` · ${preview.legacy.reason}` : ''}</p>}
      {preview.comparison && <p>{t('flockPolicy.comparison')}: {preview.comparison}</p>}</div>}
    {shadow && <p className={css.muted}>{t('flockPolicy.shadowReadOnly')}</p>}
    {!shadow && !hasSubmitPermission && !canDecide && <p className={css.muted}>{t('flockPolicy.permissionNotice')}</p>}
    {hasSubmitPermission && apiCapabilities.canSubmit && <>
      <h3>{t('flockPolicy.requestTitle')}</h3>
      <div className={css.formGrid}>
        <label className={css.field}>{t('flockPolicy.validFrom')}<input type="date" max="9999-12-31" value={validFrom} disabled={busy}
          aria-invalid={!startDateValid} aria-describedby={dateError ? 'flock-policy-submit-hint' : undefined}
          onChange={event => setValidFrom(event.target.value)} /></label>
        <label className={css.field}>{t('flockPolicy.validThrough')}<input type="date" max="9999-12-31" required value={validThrough} disabled={busy}
          aria-invalid={!endDateValid || (startDateValid && validThrough <= validFrom)} aria-describedby={dateError ? 'flock-policy-submit-hint' : undefined}
          onChange={event => setValidThrough(event.target.value)} /></label>
        <label className={css.field}>{t('flockPolicy.approvalReference')}<input maxLength={250} value={reference} disabled={busy} style={inputField} onChange={event => setReference(event.target.value)} /></label>
        <button type="button" className={css.submitButton} style={{ ...primaryActionButton, cursor: submitDisabled ? 'not-allowed' : 'pointer' }}
          disabled={submitDisabled} aria-describedby={submitHint ? 'flock-policy-submit-hint' : undefined}
          onClick={() => beginAction({ kind: 'submit' })}>{t('flockPolicy.submit')}</button>
      </div>
      {submitHint && <div className={css.formFeedback} role="status"><p id="flock-policy-submit-hint" className={css.muted}>{submitHint}</p></div>}
    </>}
    <div className={css.tableWrap}><table className={css.table}><thead><tr>
      <th>{t('flockPolicy.currency')}</th><th>{t('flockPolicy.validity')}</th><th>{t('flockPolicy.status')}</th><th>{t('flockPolicy.version')}</th><th>{t('flockPolicy.approvalReference')}</th><th>{t('flockPolicy.actions')}</th>
    </tr></thead><tbody>{rows.map((row, index) => {
      const status = String(get(row.status, row.state, row.decision, '—'));
      const isPending = /PENDING|SUBMITTED/i.test(status);
      const isApproved = /APPROVED|ACTIVE/i.test(status);
      return <tr key={row.id ?? `${row.request_version ?? row.version}-${index}`}>
        <td>{get(row.currencyCode, row.currency_code, currency)}</td>
        <td>{get(row.validFrom, row.valid_from, '—')} – {get(row.validThroughExclusive, row.valid_through_exclusive, t('flockPolicy.noEnd'))}</td>
        <td><span className={css.status}>{t(`flockPolicy.state.${status.toLowerCase()}`, status)}</span></td>
        <td>{row.request_version ?? row.version ?? '—'}</td><td>{get(row.approvalReference, row.approval_reference, '—')}</td>
        <td><div className={css.actions}>{canDecide && apiCapabilities.canDecide && row.can_decide !== false && isPending && row.request_version && <>
          <button type="button" style={primaryActionButton} disabled={busy || String(get(row.submittedBy, row.submitted_by, '')) === String(user.username ?? '')} onClick={() => beginAction({ kind: 'approve', row })}>{t('flockPolicy.approve')}</button>
          <button type="button" style={secondaryActionButton} disabled={busy} onClick={() => beginAction({ kind: 'reject', row })}>{t('flockPolicy.reject')}</button>
        </>}{canDecide && apiCapabilities.canDecide && row.can_suspend !== false && isApproved && row.approval_version && <button type="button" style={secondaryActionButton} disabled={busy} onClick={() => beginAction({ kind: 'suspend', row })}>{t('flockPolicy.suspend')}</button>}</div></td>
      </tr>;
    })}{!rows.length && <tr><td colSpan={6} className={css.muted}>{busy ? t('flockPolicy.loading') : t('flockPolicy.empty')}</td></tr>}</tbody></table></div>
    {notice && <p className={css.success} role="status">{notice}</p>}{error && <p className={css.error} role="alert">{error}</p>}
    {!pendingAction && actionError && <p className={css.error} role="alert">{actionError}</p>}
    {companyCode && <FlockArCompanyRollout key={`${companyCode}:${currency}`} companyCode={companyCode} currencyCode={currency} />}
    <ConfirmDialogV2 open={Boolean(pendingAction)} title={t('flockPolicy.confirmTitle')} message={<>
      <p>{confirmation}</p><p><strong>{companyCode} · {get(pendingAction?.row?.currencyCode, pendingAction?.row?.currency_code, currency)}</strong></p>
      {(pendingAction?.kind === 'reject' || pendingAction?.kind === 'suspend') && <label className={css.field}>{t('flockPolicy.decisionReference')}<input maxLength={250} value={decisionReference} onChange={event => setDecisionReference(event.target.value)} /></label>}
      {pendingAction && actionError && <p className={css.error} role="alert">{actionError}</p>}
    </>} loading={busy} zIndex={AR_DIALOG_LAYER} onCancel={() => setPendingAction(null)} onConfirm={() => void runAction()} />
  </section>;
}
