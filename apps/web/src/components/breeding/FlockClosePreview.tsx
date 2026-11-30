'use client';

import Link from 'next/link';
import { DictSelect } from '@/components/shared-selectors/DictSelect';
import { useLanguage } from '@/contexts/LanguageContext';
import { businessToday, lifecycleBase, sectionForKind, type LifecycleRow } from './flock-lifecycle-workspace';
import { useLifecycleRead } from './flock-lifecycle-workspace-api';
import { useLifecycleLabels } from './flock-lifecycle-workspace-labels';
import css from './FlockLifecycleWorkspace.module.css';

type PostCheck = { status: 'blocked' | 'clear' | 'pending'; reasons: string[] };
type ClosePreview = {
  quantity: number | null;
  balanceVersion: number | null;
  createBlockers: string[];
  postCheck: PostCheck;
};

export function useClosePreview(occupancyId: string, day: string, production: string) {
  const path = occupancyId && day ? '/occupancies/' + encodeURIComponent(occupancyId) : '';
  const query = new URLSearchParams({ businessDate: day });
  const handover = useLifecycleRead<LifecycleRow[]>(path ? path + '/close-blockers?' + query : null, true);
  query.set('finalProductionStatus', production);
  const preview = useLifecycleRead<ClosePreview>(path ? path + '/close-preview?' + query : null, true);
  const data = preview.data;
  const valid = data && Array.isArray(data.createBlockers) && Array.isArray(data.postCheck?.reasons)
    && ['blocked', 'pending', 'clear'].includes(data.postCheck.status);
  const canDraft = Boolean(valid && data.createBlockers.length === 0 && data.quantity === 0 &&
    typeof data.balanceVersion === 'number' && Number.isSafeInteger(data.balanceVersion) && data.balanceVersion >= 0);
  return { preview, handover, data: valid ? data : undefined, canDraft };
}

export function FlockPostCheck({ check }: { check: PostCheck }) {
  const { label, blockerLabel } = useLifecycleLabels();
  return <section className={css.detailSection}>
    <h4>{label('closePostCheck')}</h4>
    <p>{label({ clear: 'postCheckClear', blocked: 'postCheckBlocked', pending: 'postCheckPending' }[check.status])}</p>
    {check.reasons.length > 0 && <ul>{check.reasons.map(code => <li key={code}>{blockerLabel(code)}</li>)}</ul>}
  </section>;
}

export function DispositionLinks({ houseCode, flockNo, occupancyId, day, mobile }: {
  houseCode: string; flockNo: string; occupancyId: string; day: string; mobile: boolean;
}) {
  const { label } = useLifecycleLabels();
  return <div className={css.dispositions}>
    {(['CULL', 'MORTALITY', 'TRANSFER'] as const).map(kind => {
      const params = new URLSearchParams({ kind, formHouseCode: houseCode, formFlockNo: flockNo, occupancyId, date: day });
      const name = { CULL: 'createCull', MORTALITY: 'actualMortality', TRANSFER: 'vacateByTransfer' }[kind];
      return <Link key={kind} href={lifecycleBase(mobile) + '/' + sectionForKind(kind) + '?' + params}>{label(name)}</Link>;
    })}
  </div>;
}

export function ClosePreviewPanel({ checks, production, setProduction, day, mobile, houseCode, flockNo, occupancyId,
  canCreateDisposition, canOpenWorkbench, onRefresh }: {
  checks: ReturnType<typeof useClosePreview>; production: string; setProduction: (value: string) => void;
  day: string; mobile: boolean; houseCode: string; flockNo: string; occupancyId: string;
  canCreateDisposition: boolean; canOpenWorkbench: boolean; onRefresh?: () => void;
}) {
  const { t } = useLanguage();
  const { label, blockerLabel, locale } = useLifecycleLabels();
  const { data, canDraft, preview, handover } = checks;
  const quantity = data?.quantity;
  return <>
    <label>{t('flockForm.finalProductionStatus')}
      <DictSelect dictType="BRD_FINAL_PRODUCTION_CONFIRM" ariaLabel={t('flockForm.finalProductionStatus')}
        value={production} onChange={setProduction} allowEmpty={false} />
    </label>
    <section className={css.detailSection} aria-live="polite">
      <h4>{label('closeDraftCheck')}</h4>
      {preview.loading && <p role="status">{label('loading')}</p>}
      {(preview.error || day && !preview.loading && !data) && <p role="alert">{label('closeCheckFailed')}</p>}
      {data && <>
        {typeof quantity === 'number' && quantity > 0 && <p>{label('remainingFlock', { count: new Intl.NumberFormat(locale).format(quantity) })}</p>}
        {quantity === 0 && <p>{t('flockForm.zeroBalance')}</p>}
        {data.createBlockers.length > 0 && <ul>{data.createBlockers.map(code => <li key={code}>{blockerLabel(code)}</li>)}</ul>}
        {canDraft && <p>{label('closeDraftClear')}</p>}
        {!canDraft && !data.createBlockers.length && <p>{label('reviewOccupancy')}</p>}
        {data.createBlockers.includes('FLOCK_CLOSE_DUPLICATE') && <Link href={lifecycleBase(mobile) + '/turnaround?' +
          new URLSearchParams({ view: 'records', flockNo, houseCode })}>{label('viewFlockDocuments')}</Link>}
        {typeof quantity === 'number' && quantity > 0 && (canCreateDisposition
          ? <DispositionLinks {...{ houseCode, flockNo, occupancyId, day, mobile }} /> : <p>{label('dispositionHandoff')}</p>)}
        <FlockPostCheck check={data.postCheck} />
        {day > businessToday() && <p>{label('earliestClosePost', { date: day })}</p>}
      </>}
    </section>
    <section className={css.detailSection}>
      <h4>{label('closeHandover')}</h4>
      {handover.loading && <p role="status">{label('loading')}</p>}
      {handover.error && <p role="alert">{label('closeCheckFailed')}</p>}
      {handover.data?.length === 0 && <p>{label('noBlockers')}</p>}
      {handover.data?.map((item, index) => <p key={index}>{item.reason === 'OTHER_SCOPE_REVIEW'
        ? label('blockedOtherScope') : [blockerLabel(String(item.reason)), item.reference, label('handoverHandoff')].filter(Boolean).join(' · ')}</p>)}
      {canOpenWorkbench && handover.data?.some(item => item.reason !== 'OTHER_SCOPE_REVIEW') &&
        <Link href={mobile ? '/mobile/production-inbound' : '/breeding/production-inbound'}>{label('reviewBack')}</Link>}
    </section>
    <div className={css.actions}><button type="button" onClick={() => { preview.reload(); handover.reload(); onRefresh?.(); }}>{t('flockForm.refreshChecks')}</button></div>
  </>;
}
