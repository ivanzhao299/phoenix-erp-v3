'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import { secondaryActionButton } from '@/components/design-system/cockpit-styles';
import ScopedFeedLedger from './ScopedFeedLedger';
import styles from './ScopedFeedLedger.module.css';

type Phase = 'LEGACY' | 'PILOT' | 'ACTIVE';
type Rollout = { phase: Phase; canReadLegacy?: boolean; canWriteLegacy?: boolean };

export default function FeedLedgerRollout({
  legacy, readonly = false, renderStandalone = content => content,
}: {
  legacy: (editable: boolean) => ReactNode;
  readonly?: boolean;
  renderStandalone?: (content: ReactNode) => ReactNode;
}) {
  const { t } = useLanguage();
  const [rollout, setRollout] = useState<Rollout>();
  const [checkFailed, setCheckFailed] = useState(false);
  const [preview, setPreview] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ code: number; data?: Rollout }>('/farm/feed/scoped/rollout', { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        const value = result?.data?.phase;
        if (result.code !== 200 || (value !== 'LEGACY' && value !== 'PILOT' && value !== 'ACTIVE')) {
          setCheckFailed(true);
          return;
        }
        setRollout(result.data);
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setCheckFailed(true);
      });
    return () => controller.abort();
  }, [revision]);

  if (checkFailed) return renderStandalone(<div role="alert">
    <p>{t('ui.feedRolloutUnavailable', '暂时无法确认饲料账的启用状态。')}</p>
    <button type="button" style={secondaryActionButton} onClick={() => {
      setCheckFailed(false);
      setRevision(value => value + 1);
    }}>{t('common.retry', '重试')}</button>
  </div>);
  if (!rollout) return renderStandalone(<p role="status">{t('common.loading', '加载中…')}</p>);

  const showingLegacy = preview && rollout.canReadLegacy === true;
  const switcher = rollout.canReadLegacy && <div className={styles.filters}>
    <button type="button" style={secondaryActionButton} onClick={() => setPreview(value => !value)}>
      {showingLegacy ? t('ui.feedScopedEntry', '按农场核对新版饲料账') : t('ui.feedLegacyEntry', '查阅旧版手工账')}
    </button>
  </div>;
  if (showingLegacy) return <>{switcher}{legacy(!readonly && rollout.canWriteLegacy === true)}</>;
  return renderStandalone(<>{switcher}<ScopedFeedLedger readonly={readonly} /></>);
}
