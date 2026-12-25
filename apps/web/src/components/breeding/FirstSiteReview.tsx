'use client';

import { useEffect, useState } from 'react';
import request from '@/lib/api-client';
import { firstSiteRegisters } from '@/lib/first-site';
import { useLanguage } from '@/contexts/LanguageContext';
import s from './ProductionInboundWorkbench.module.css';

type Kind = typeof firstSiteRegisters[keyof typeof firstSiteRegisters];
type Row = Record<string, string | number | null>;

const labels: Record<string, string> = {
  house_code: '鸡舍', farm_code: '农场', company_code: '公司', site_code: '场区', status: '状态',
  flock_no: '鸡群', breed_code: '品种', quantity: '在栏数', occupancy_id: '占栏记录',
  began_on: '入舍日', ended_on: '离舍日', opened_document_id: '开栏单',
  scope_level: '取值层级', scope_code: '范围编码', mode: '库存来源', state: '准入状态',
  first_production_date: '首次生产日', warehouse_code: '仓库', zone_code: '库区',
  location_code: '库位', zone_status: '库区状态', admission: '准入范围',
};

const registers: Record<Kind, [string, string, string[]]> = {
  houses: ['鸡舍管理', '核对鸡舍归属与启用状态。', ['company_code','farm_code','site_code','house_code','status']],
  flocks: ['鸡群档案', '核对当前在栏鸡群、品种和数量。', ['house_code','flock_no','breed_code','quantity','status']],
  lifecycle: ['鸡群生命周期', '按入舍日倒序核对占栏区间。空白离舍日表示尚未离舍。', ['house_code','flock_no','occupancy_id','began_on','ended_on','opened_document_id']],
  source: ['库存来源模式', '依次核对农场、公司、集团的生效设置。缺少配置或准入记录时暂停交库。', ['house_code','scope_level','scope_code','mode','state','first_production_date']],
  warehouses: ['仓库主档', '开通前只列同场授权候选仓，开通后只列本舍已关联的授权仓。', ['warehouse_code','site_code','status','admission']],
  zones: ['库区管理', '核对库区归属和启用状态。', ['warehouse_code','zone_code','status','admission']],
  locations: ['库位管理', '库区缺失、停用或与实物标签不符时暂停交库。', ['warehouse_code','zone_code','zone_status','location_code','status','admission']],
};

export default function FirstSiteReview({kind}: {kind: Kind}) {
  const { t } = useLanguage();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  const [title, note, columns] = registers[kind];
  useEffect(() => {
    let active = true;
    request<Row[]>(`/v2/inventory/first-site-review/${kind}`).then(result => {
      if (!Array.isArray(result)) throw new Error();
      if (active) setRows(result);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [kind, revision]);

  const admission: Record<string,string> = {
    CANDIDATE: t('firstSite.candidate','候选 · 未准入'), ACTIVE: t('firstSite.active','已准入'),
    SUSPENDED: t('firstSite.suspended','已暂停'),
  };
  return <section className={s.page} data-register={kind}>
    <h1>{t(`firstSite.${kind}.title`,title)}</h1>
    <div className={s.actions}>
      <strong>{t('firstSite.readOnly','首场核对 · 只读')}</strong>
      <button type="button" disabled={!rows && !failed} onClick={() => {
        setRows(null); setFailed(false); refresh(n => n+1);
      }}>{t('common.refresh','刷新')}</button>
    </div>
    <p className={s.notice}>{t(`firstSite.${kind}.note`,note)}</p>
    {failed ? <p role="alert">{t('firstSite.failed','核对失败，请刷新或联系管理员。')}</p> :
      !rows ? <p role="status">{t('common.loading','加载中')}</p> :
      !rows.length ? <p role="status">{t('firstSite.empty','当前范围无可核对记录，请先确认授权、归属及准入。')}</p> :
      <div className={s.card}><div className={s.scroll}>
        <table className={s.table} aria-label={title}>
          <thead><tr>{columns.map(c => <th scope="col" key={c}>{t(`firstSite.fields.${c}`,labels[c])}</th>)}</tr></thead>
          <tbody>{rows.map((row,i) => <tr key={i}>{columns.map(c =>
            <td key={c}>{c==='admission' ? admission[String(row[c])] ?? '—' : row[c] ?? '—'}</td>)}</tr>)}</tbody>
        </table>
      </div></div>}
  </section>;
}
