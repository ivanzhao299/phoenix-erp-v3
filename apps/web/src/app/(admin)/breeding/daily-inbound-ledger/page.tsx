'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { firstSite } from '@/lib/first-site';
import PageHeader from '@/components/PageHeader';
import { usePermission } from '@/hooks/usePermission';
import { useLanguage } from '@/contexts/LanguageContext';
import u from '@/styles/uix-utils.module.css';
import { formatBusinessEnum, formatMasterData } from '@/lib/business-display';

interface LedgerRow {
  id: number;
  document_id?: string;
  document_no?: string;
  batch_no?: string;
  production_date?: string;
  warehouse_code?: string;
  log_date: string;
  change_type: string;
  grade: string;
  grade_name?: string;
  grade_name_en?: string;
  grade_name_lo?: string;
  qty_change: number;
  house_code: string | null;
  house_name?: string | null;
  operator: string;
  note: string | null;
  created_at: string;
}

function day(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  if (firstSite) return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(d);
  return d.toISOString().slice(0, 10);
}

export default function DailyInboundLedgerPage() {
  const { t, lang } = useLanguage();
  const locale = lang === 'en' ? 'en-US' : lang === 'lo' ? 'lo-LA' : 'zh-CN';
  const { canView } = usePermission('MENU_PROD_INBOUND');
  const [start, setStart] = useState(day(-7));
  const [end, setEnd] = useState(day());
  const [rows, setRows] = useState<LedgerRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const latestRequest = useRef({ id: 0 });

  const load = useCallback(async () => {
    const requestId = ++latestRequest.current.id;
    setLoading(true);
    setError('');
    try {
      const token = localStorage.getItem('phoenix_token') || sessionStorage.getItem('phoenix_token') || '';
      const response = await fetch(`/api/farm/egg/ledger?start=${start}&end=${end}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
      });
      const body = await response.json();
      if (requestId !== latestRequest.current.id) return;
      if (!response.ok || body.code !== 200) throw new Error(body.message || '加载失败');
      if (!Array.isArray(body.data)) throw new Error(t('ui.读取失败', '读取失败'));
      setRows(body.data);
    } catch (e) {
      if (requestId === latestRequest.current.id) {
        setRows([]);
        setError(e instanceof TypeError ? t('ui.网络错误请检查后端服务', '网络错误，请检查后端服务')
          : e instanceof Error && e.message ? e.message : t('ui.读取失败', '读取失败'));
      }
    } finally {
      if (requestId === latestRequest.current.id) setLoading(false);
    }
  }, [start, end, t]);

  useEffect(() => {
    if (!canView) return;
    const generation = latestRequest.current;
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => {
      active = false;
      generation.id++;
    };
  }, [canView, load]);

  if (!canView) return <div className={u.emptyPad40}>{t('breeding.noPermInbound', '无权限访问日产蛋入库台账')}</div>;

  return <div className="animate-fade-in" style={{ padding: '24px 32px' }}>
    <PageHeader
      title={t('breeding.inboundLedgerTitle', '日产蛋入库台账')}
      subtitle={firstSite ? '按新加坡记账日查询正式交库和原单冲销，点击单号查看回执' : t('breeding.inboundLedgerSubtitle', '统一查询作业台包装交接与日产蛋入库形成的鸡蛋库存流水')}
      breadcrumb={[t('breeding.prodMgmt', '生产管理'), t('breeding.inboundLedgerTitle', '日产蛋入库台账')]}
    />
    <div style={{ display: 'flex', gap: 12, alignItems: 'end', margin: '18px 0' }}>
      <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>{t('ui.开始日期', '开始日期')}<input type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
      <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>{t('ui.结束日期', '结束日期')}<input type="date" value={end} onChange={e => setEnd(e.target.value)} /></label>
      <button type="button" onClick={() => void load()} disabled={loading} style={{ padding: '7px 16px' }}>{loading ? t('ui.查询中', '查询中…') : t('ui.查询', '查询')}</button>
    </div>
    {error && <div role="alert" style={{ color: 'var(--status-danger)', marginBottom: 12 }}>{error}</div>}
    <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 10 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
        <thead><tr>{['日期', '入库类型', '等级', '数量（枚）', '鸡舍', '操作人', '时间', firstSite ? '产蛋日 / 仓库 / 批次 / 单号' : '备注'].map(h => <th key={h} style={{ padding: 10, textAlign: 'left', borderBottom: '1px solid var(--border)' }}>{t(`ui.${h}`, h)}</th>)}</tr></thead>
        <tbody>
          {!loading && !error && rows.length === 0 && <tr><td colSpan={8} className={u.emptyCenter}>{t('ui.暂无入库记录', '暂无入库记录')}</td></tr>}
          {!loading && !error && rows.map(row => <tr key={row.id}>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>{row.log_date}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>{formatBusinessEnum('productionInbound', row.change_type, lang)}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>{formatMasterData(row, 'grade_name', row.grade, lang)}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)', fontWeight: 700, color: row.qty_change >= 0 ? 'var(--status-success)' : 'var(--status-danger)' }}>{row.qty_change > 0 ? '+' : ''}{Number(row.qty_change).toLocaleString()}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>{formatMasterData(row, 'house_name', row.house_code, lang)}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>{row.operator || '—'}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>{new Date(row.created_at).toLocaleString(locale)}</td>
            <td style={{ padding: 10, borderBottom: '1px solid var(--border)', maxWidth: 360 }}>{firstSite && row.document_id ? <>
              {row.production_date} · {row.warehouse_code}<br />{row.batch_no}<br />
              <Link href={`/breeding/production-inbound?documentId=${row.document_id}`}>{row.document_no}</Link>
            </> : row.note || '—'}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </div>;
}
