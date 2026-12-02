'use client';

import { useEffect, useRef, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import request from '@/lib/api-client';
import { primaryActionButton, secondaryActionButton } from '@/components/design-system/cockpit-styles';
import styles from './ScopedFeedLedger.module.css';

type Farm = { farm_code: string; farm_name: string; company_code: string; status: string; canWrite: boolean; writeReason?: string; canReadLegacy?: boolean; canWriteLegacy?: boolean };
type Movement = { houseCode: string; batchNo: string; outboundNo: string; quantity: number };
type Item = {
  materialCode: string; name: string; unit: string; canWrite: boolean; saved?: boolean;
  opening: string | null; issued: string | null; consumed: string | null; counted: string | null;
  note: string; movements: Movement[];
};
type Day = { date: string; farm_code: string; company_code: string; version: number; rows: Item[]; warehouseCoverage: 'ALL' | 'AUTHORIZED' | 'NONE'; issueCoverage?: 'VERIFIED' | 'UNVERIFIED' | 'NONE'; issueStatus?: 'COMPLETE' | 'PARTIAL' | 'UNVERIFIED'; warehouseDataStatus?: 'COMPLETE' | 'PARTIAL' | 'UNVERIFIED'; canWrite?: boolean; readOnlyReason?: string; writeReason?: string };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date());
const keyOf = (farm: Farm) => farm.company_code + ':' + farm.farm_code;

async function feedRequest<T>(path: string, options?: Parameters<typeof request>[1]) {
  const response = await request<{ code: number; data: T }>('/farm/feed/' + path, options);
  if (response?.code !== 200 || response.data == null) throw new Error('饲料台账响应无效，请重新查询');
  return response.data;
}

export default function ScopedFeedLedger({ readonly = false }: { readonly?: boolean }) {
  const { user, canEdit } = usePermission('MENU_BREEDING');
  const actor = String(user.userId ?? user.id ?? user.username ?? '');
  return <FeedDayForm key={actor} actor={actor} editable={!!actor && canEdit && !readonly} />;
}

function FeedDayForm({ editable, actor }: { editable: boolean; actor: string }) {
  const { t } = useLanguage();
  const [farms, setFarms] = useState<Farm[]>([]);
  const [selection, setSelection] = useState('');
  const [date, setDate] = useState(today);
  const [day, setDay] = useState<Day>();
  const [loaded, setLoaded] = useState('');
  const [localDraft, setLocalDraft] = useState<{ key: string; version: number; items: Record<string, Item> }>();
  const [reason, setReason] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const [saveFailure, setSaveFailure] = useState('');
  const [receipt, setReceipt] = useState('');
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  const writing = useRef(false);
  const farm = farms.find(item => keyOf(item) === selection);
  const farmCode = farm?.farm_code ?? '';
  const companyCode = farm?.company_code ?? '';
  const range = selection + ':' + date;
  const draftKey = 'feed-ledger-draft:v2:' + JSON.stringify([actor, companyCode, farmCode, date]);
  const activeDraft = localDraft?.key === draftKey ? localDraft : undefined;
  const draft = activeDraft?.items ?? {};

  useEffect(() => {
    if (!actor || !farmCode) return;
    let mounted = true;
    void Promise.resolve().then(() => {
      if (!mounted) return;
      try {
        const storage = window.sessionStorage;
        if (storage.getItem('feed-ledger-draft:actor') !== actor) {
          for (let index = storage.length - 1; index >= 0; index--) {
            const key = storage.key(index);
            if (key?.startsWith('feed-ledger-draft:')) storage.removeItem(key);
          }
          storage.setItem('feed-ledger-draft:actor', actor);
        }
        const stored = storage.getItem(draftKey);
        if (stored) setLocalDraft({ ...JSON.parse(stored), key: draftKey });
      } catch {
        setSaveFailure('本机草稿无法读取，请保留页面并刷新服务器数据');
      }
    });
    return () => { mounted = false; };
  }, [actor, farmCode, draftKey]);

  function keepDraft(version: number, items: Record<string, Item>) {
    const value = { key: draftKey, version, items };
    setLocalDraft(value);
    try {
      window.sessionStorage.setItem(draftKey, JSON.stringify(value));
    } catch {
      setSaveFailure('本机草稿无法保存，请在关闭页面前完成登记');
    }
  }

  useEffect(() => {
    const selectedDate = new URLSearchParams(window.location.search).get('date');
    if (selectedDate && /^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) queueMicrotask(() => setDate(selectedDate));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void feedRequest<Farm[]>('scoped/farms', { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result)) throw new Error('授权农场候选无效');
      setFarms(result);
      if (result.length === 1) setSelection(existing => existing || keyOf(result[0]));
      setLoading(false);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setFailure(String(error.message));
      setLoading(false);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!farmCode || !companyCode || !date) return;
    const controller = new AbortController();
    const id = ++generation.current;
    void Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      setLoading(true);
      setFailure('');
      setSaveFailure('');
      setReceipt('');
      setLoaded('');
      try {
        const query = new URLSearchParams({ farmCode, companyCode, date });
        const result = await feedRequest<Day>('scoped/day?' + query, { signal: controller.signal });
        if (id !== generation.current) return;
        if (result.date !== date || result.farm_code !== farmCode || result.company_code !== companyCode || !Array.isArray(result.rows)) {
          throw new Error('返回的台账范围与查询不符');
        }
        setDay(result);
        setLoaded(range);
      } catch (error) {
        if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : '读取失败');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    });
    return () => { generation.current++; controller.abort(); };
  }, [companyCode, farmCode, date, range, reload]);

  const ready = !loading && loaded === range && !!day;
  const writable = ready && editable && day?.canWrite === true && !saving;
  const conflict = !!day && !!activeDraft && activeDraft.version !== day.version;
  const rowKey = (row: Item) => JSON.stringify([row.materialCode, row.unit]);
  const needsReason = day?.rows.some(row => row.saved && draft[rowKey(row)]) ?? false;
  const update = (row: Item, patch: Partial<Item>) => {
    if (!day) return;
    keepDraft(activeDraft?.version ?? day.version, { ...draft, [rowKey(row)]: { ...row, ...draft[rowKey(row)], ...patch } });
    setReceipt('');
  };
  const quantity = (value: string | null) => value == null || value === '' ? null : Number(value);

  async function save() {
    if (!writable || !day || conflict || writing.current || !Object.keys(draft).length) return;
    if (Object.keys(draft).length > 300 || (needsReason && !reason.trim())) {
      setSaveFailure('单次最多保存 300 行，更正已登记行须填写原因');
      return;
    }
    writing.current = true;
    setSaving(true);
    setSaveFailure('');
    try {
      const items = Object.values(draft).map(row => ({
        materialCode: row.materialCode, unit: row.unit,
        consumed: quantity(row.consumed), counted: quantity(row.counted), note: row.note,
      }));
      const restored = await feedRequest<Day>('scoped/day', {
        method: 'POST', bindSession: true, body: JSON.stringify({ farmCode, companyCode, date, version: day.version, reason, items }),
      });
      if (restored.date !== date || restored.farm_code !== farmCode || restored.company_code !== companyCode || !Array.isArray(restored.rows)) {
        throw new Error('保存回执待核');
      }
      setDay(restored);
      setLocalDraft(undefined);
      setReason('');
      window.sessionStorage.removeItem(draftKey);
      setReceipt(t('ui.饲料台账已保存', '台账已保存') + ' · ' + date + ' · v' + restored.version);
    } catch (error) {
      setSaveFailure((error instanceof Error ? error.message : '保存失败') + '。草稿已保留。请刷新核对版本和回执后再决定是否重试');
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return <div>
    <PageHeader title={t('ui.饲料台账','饲料台账')}
      subtitle={t('ui.饲料台账定义','发放按 WMS 已过账单据的业务日显示。现场实际耗用与盘余独立登记。')}
      breadcrumb={[t('ui.养殖生产','养殖生产'), t('ui.饲料台账','饲料台账')]} />
    <div className={styles.filters}>
      <label>{t('ui.所属农场','所属农场')}
        <select value={selection} disabled={saving} onChange={event => {
          if (Object.keys(draft).length && !window.confirm('当前农场有未保存内容，切换后草稿会保留在原农场与日期。继续切换吗？')) return;
          setLoaded(''); setSelection(event.target.value);
        }}>
          <option value="">{t('common.select','请选择')}</option>
          {farms.map(row => <option key={keyOf(row)} value={keyOf(row)}>{row.farm_name || row.farm_code} · {row.company_code}</option>)}
        </select>
      </label>
      <label>{t('common.date','日期')}
        <input type="date" value={date} disabled={saving} onChange={event => {
          if (Object.keys(draft).length && !window.confirm('当前日期有未保存内容，切换后草稿会保留在原农场与日期。继续切换吗？')) return;
          setLoaded(''); setDate(event.target.value);
        }} />
      </label>
      <label>{t("ui.feedSearchMaterial", "物料查询")}<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={t("ui.feedSearchPlaceholder", "物料码或名称")} /></label>
      <button type="button" style={secondaryActionButton} disabled={saving || !farm} onClick={() => setReload(value => value + 1)}>{t('common.refresh','刷新')}</button>
      {editable && <button type="button" style={primaryActionButton} disabled={!writable || conflict || !Object.keys(draft).length} onClick={save}>{t('common.save','保存')}</button>}
    </div>
    {failure && <p role="alert">{t('ui.feed加载失败','读取失败：')}{failure}</p>}
    {saveFailure && <p role="alert">{t('ui.feed保存失败','保存失败：')}{saveFailure}</p>}
    {receipt && <p role="status">{receipt}</p>}
    {loading && <p role="status">{t('common.loading','加载中…')}</p>}
    {!loading && !farm && !failure && <p>{t('ui.请选择农场','请选择农场')}</p>}
    {ready && day && <>
      {!day.canWrite && <p role="status">{day.readOnlyReason || t('ui.feedPilotReadOnly', '当前农场的新版饲料账仅供核对。')}</p>}
      {day.warehouseCoverage === 'NONE' && <p role="status">当前账号无本公司授权仓，发放量待核。</p>}
      {day.warehouseCoverage === 'AUTHORIZED' && <p role="status">发放量仅合计本公司已授权仓库。</p>}
      {day.issueCoverage === 'UNVERIFIED' && <p role="status">{t("ui.feedHistoricalIssueUnverified", "部分历史发放归属待核。")}</p>}
      {!day.rows.length && <p role="status">当天没有可查的饲料或已确认发放。</p>}
      {writable && needsReason && <label>更正原因<input value={reason} maxLength={500} onChange={event => setReason(event.target.value)} /></label>}
      {conflict && <div role="alert">
        <p>{t("ui.feedDraftVersionChanged", "服务器已更新到版本 {server}，草稿基于版本 {draft}。请逐行比较草稿与已保存值。").replace('{server}', String(day.version)).replace('{draft}', String(activeDraft?.version))}</p>
        <button type="button" style={secondaryActionButton} disabled={!writable}
          onClick={() => keepDraft(day.version, draft)}>{t("ui.feedKeepReviewedDraft", "已核对，保留草稿")}</button>
      </div>}
      <div className={styles.tableViewport}>
        <table className={styles.feedTable}>
          <thead><tr>{['物料', '昨日盘余', '仓储发放', '实际耗用', '现场盘余', '备注'].map(label => <th key={label}>{t('ui.' + label,label)}</th>)}</tr></thead>
          <tbody>{day.rows.filter(row => (row.materialCode + ' ' + row.name).toLowerCase().includes(search.trim().toLowerCase())).map(row => {
            const entry = draft[rowKey(row)] ?? row;
            const canEditRow = writable && row.canWrite;
            return <tr key={rowKey(row)}>
              <th scope="row">{row.name}<small>{row.materialCode} · {row.unit}</small></th>
              <td>{row.opening ?? '待核'}</td>
              <td>{row.issued ?? '待核'}{row.movements.length > 0 && <details>
                <summary>{t('ui.查看发放分段','发放分段')}</summary>
                <ul>{row.movements.map((move, index) => <li key={index}>{move.houseCode} · {move.outboundNo} · {move.batchNo} · {move.quantity} {row.unit}</li>)}</ul>
              </details>}</td>
              <td>{conflict && draft[rowKey(row)] && <small>{t("ui.feedSavedValue", "已保存")} {row.consumed ?? t("ui.feedValueNotEntered", "未填")}</small>}{canEditRow ? <input type="number" min="0" step=".001" aria-label={row.name + ' · ' + t('ui.实际耗用','实际耗用')}
                value={entry.consumed ?? ''} onChange={event => update(entry, { consumed: event.target.value })} /> : entry.consumed ?? '—'}</td>
              <td>{conflict && draft[rowKey(row)] && <small>{t("ui.feedSavedValue", "已保存")} {row.counted ?? t("ui.feedValueNotEntered", "未填")}</small>}{canEditRow ? <input type="number" min="0" step=".001" aria-label={row.name + ' · ' + t('ui.现场盘余','现场盘余')}
                value={entry.counted ?? ''} onChange={event => update(entry, { counted: event.target.value })} /> : entry.counted ?? '—'}</td>
              <td>{canEditRow ? <input maxLength={200} aria-label={row.name + ' · ' + t('common.remark','备注')} value={entry.note}
                onChange={event => update(entry, { note: event.target.value })} /> : entry.note}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </>}
  </div>;
}
