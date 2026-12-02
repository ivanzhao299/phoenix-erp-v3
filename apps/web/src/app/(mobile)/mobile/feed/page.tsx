'use client';

import Link from 'next/link';

import { MobilePageShell } from '@/components/design-system/mobile/MobileKit';
import FeedLedgerRollout from '@/components/breeding/FeedLedgerRollout';
import { useState, useEffect, useCallback, useRef } from 'react';
import u from "@/styles/uix-utils.module.css";
import { useRouter } from 'next/navigation';
import { ArrowLeft, RefreshCw, Save, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Sun, Moon } from 'lucide-react';
import { mobileApi, FeedLedgerRow } from '@/lib/mobile-api';
import { useMobileTheme } from '@/contexts/MobileThemeContext';
import { useMobilePermission } from '@/hooks/useMobilePermission';
import { usePermission } from '@/hooks/usePermission';
import { useLanguage } from '@/contexts/LanguageContext';
import { MobilePageSkeleton, SkeletonCard, MobileEmptyState } from '@/components/mobile/MobileSkeleton';
import { useToast } from '@/contexts/ToastContext';
import { haptic } from '@/lib/haptic';
import { normalizeFeedLedgerHouses, unwrapFeedLedgerSaveResponse } from '@/lib/feed-ledger';
import { usePullToRefresh } from '@/hooks/usePullToRefresh';

// ── 工具函数 ──────────────────────────────────────────────────────────────────

function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(d: Date, n: number): Date {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  return r;
}
function toDate(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function numInput(val: number | string): string {
  return val === 0 || val === '0' ? '' : String(val);
}
const ALERT_COLOR = {
  CRITICAL: 'var(--status-danger)',
  WARN: 'var(--status-warning)'
} as const;

// ── 单行编辑卡片 ──────────────────────────────────────────────────────────────

function MaterialCard({
  row,
  houses,
  houseMap,
  editable,
  onChange
}: {
  row: FeedLedgerRow;
  houses: string[];
  houseMap: Record<string, string>;
  editable: boolean;
  onChange: (updated: Partial<FeedLedgerRow>) => void;
}) {
  const {
    t
  } = useMobileTheme();
  const { t: tr } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const alertColor = row.alert ? ALERT_COLOR[row.alert] : null;
  const daysLabel = row.days_left != null ? `${row.days_left}${tr('mob.brd.day_unit', '天')}` : '—';
  const daysColor = row.days_left == null ? t.textFaint : row.days_left <= 3 ? 'var(--status-danger)' : row.days_left <= 7 ? 'var(--status-warning)' : row.days_left <= 14 ? 'var(--status-warning)' : 'var(--status-success)';
  const setOutbound = (house: string, val: string) => {
    const detail = {
      ...row.outbound_detail,
      [house]: Number(val) || 0
    };
    onChange({
      outbound_detail: detail
    });
  };
  const inputStyle: React.CSSProperties = {
    width: '100%',
    height: 36,
    padding: '0 10px',
    background: t.inputBg,
    border: `1px solid ${t.inputBorder}`,
    borderRadius: 8,
    color: t.text,
    fontSize: 13,
    outline: 'none',
    boxSizing: 'border-box',
    WebkitAppearance: 'none'
  };
  return <div style={{
    borderRadius: 14,
    border: `1px solid ${alertColor ? alertColor + '50' : t.cardBorder}`,
    background: alertColor ? `${alertColor}08` : t.sectionBg,
    overflow: 'hidden',
    marginBottom: 8
  }}>
      {/* 主行 */}
      <button onClick={() => setExpanded(v => !v)} style={{
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      padding: '12px 14px',
      background: 'none',
      border: 'none',
      cursor: 'pointer',
      gap: 10,
      textAlign: 'left'
    }}>
        <div className={u.flex1}>
          <div className={u.flexRow8}>
            <span style={{
            fontSize: 14,
            fontWeight: 700,
            color: t.text
          }}>{row.material_name}</span>
            <span style={{
            fontSize: 11,
            color: t.textFaint
          }}>{row.unit}</span>
            {row.alert && <span style={{
            fontSize: 10,
            padding: '1px 6px',
            borderRadius: 4,
            fontWeight: 700,
            background: `${alertColor}20`,
            color: alertColor!
          }}>
                {row.alert === 'CRITICAL' ? `⚠ ${tr('mob.brd.suggest_purchase', '建议采购')}` : tr('mob.brd.attention', '关注')}
              </span>}
          </div>
          <div style={{
          display: 'flex',
          gap: 16,
          marginTop: 4
        }}>
            <span style={{
            fontSize: 12,
            color: t.textSub
          }}>
              {tr('mob.brd.stock', '库存')} <b style={{
              color: t.text
            }}>{row.current_stock.toLocaleString('zh-CN')}</b>
            </span>
            <span style={{
            fontSize: 12,
            color: daysColor,
            fontWeight: 600
          }}>
              {tr('mob.brd.available', '可用')} {daysLabel}
            </span>
          </div>
        </div>
        {expanded ? <ChevronUp size={16} color={t.textMuted} /> : <ChevronDown size={16} color={t.textMuted} />}
      </button>

      {/* 展开的输入区域 */}
      {expanded && <div style={{
      padding: '0 14px 14px',
      borderTop: `1px solid ${t.divider}`
    }}>
          {/* 前日库存 */}
          <div style={{
        display: 'flex',
        gap: 10,
        marginTop: 12,
        marginBottom: 10
      }}>
            <div className={u.flex1}>
              <div style={{
            fontSize: 10,
            color: t.textFaint,
            marginBottom: 4
          }}>{tr('mob.brd.prev_stock', '昨日库存')}</div>
              <div style={{
            fontSize: 14,
            color: t.textSub,
            padding: '8px 10px',
            background: t.sectionBg,
            borderRadius: 8,
            border: `1px solid ${t.divider}`
          }}>
                {row.prev_stock.toLocaleString('zh-CN')}
              </div>
            </div>
            <div className={u.flex1}>
              <div style={{
            fontSize: 10,
            color: t.textFaint,
            marginBottom: 4
          }}>{tr('mob.brd.today_inbound', '今日入库')}</div>
              <input disabled={!editable} type="number" inputMode="numeric" min="0" value={numInput(row.inbound_qty)} onChange={e => onChange({
            inbound_qty: Number(e.target.value) || 0
          })} placeholder="0" style={inputStyle} />
            </div>
            <div className={u.flex1}>
              <div style={{
            fontSize: 10,
            color: t.textFaint,
            marginBottom: 4
          }}>{tr('mob.brd.daily_usage', '日用量')}</div>
              <input disabled={!editable} type="number" inputMode="numeric" min="0" value={numInput(row.daily_usage)} onChange={e => onChange({
            daily_usage: Number(e.target.value) || 0
          })} placeholder="0" style={inputStyle} />
            </div>
          </div>

          {/* 各栋出库 */}
          <div style={{
        fontSize: 10,
        color: t.textFaint,
        marginBottom: 6
      }}>{tr('mob.brd.today_outbound_houses', '今日出库（各栋）')}</div>
          <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(3,1fr)',
        gap: 6
      }}>
            {houses.map(house => <div key={house}>
                <div style={{
            fontSize: 10,
            color: t.textFaint,
            marginBottom: 3,
            textAlign: 'center'
          }}>{houseMap[house] || house}</div>
                <input disabled={!editable} type="number" inputMode="numeric" min="0" value={numInput(row.outbound_detail[house] ?? 0)} onChange={e => setOutbound(house, e.target.value)} placeholder="0" style={{
            ...inputStyle,
            textAlign: 'center'
          }} />
              </div>)}
          </div>

          {/* 合计行 */}
          <div style={{
        display: 'flex',
        gap: 10,
        marginTop: 10,
        padding: '8px 10px',
        background: t.sectionBg,
        borderRadius: 8
      }}>
            <span style={{
          fontSize: 12,
          color: t.textMuted
        }}>{tr('mob.brd.outbound_total_label', '出库合计')}</span>
            <span style={{
          fontSize: 12,
          fontWeight: 700,
          color: 'var(--status-warning)'
        }}>{row.outbound_total.toLocaleString('zh-CN')}</span>
            <span style={{
          marginLeft: 'auto',
          fontSize: 12,
          color: t.textMuted
        }}>→ {tr('mob.brd.stock', '库存')}</span>
            <span style={{
          fontSize: 12,
          fontWeight: 700,
          color: 'var(--status-success)'
        }}>{row.current_stock.toLocaleString('zh-CN')}</span>
          </div>

          {/* 备注 */}
          <div style={{
        marginTop: 8
      }}>
            <input disabled={!editable} type="text" value={row.note} onChange={e => onChange({
          note: e.target.value
        })} placeholder={tr('mob.brd.note_placeholder_purchase', '备注（如：建议采购）')} style={{
          ...inputStyle,
          textAlign: 'left'
        }} />
          </div>
        </div>}
    </div>;
}

// ── 主页面 ────────────────────────────────────────────────────────────────────

function LegacyFeedLedger({ editable }: { editable: boolean }) {
  const router = useRouter();
  const {
    isDark,
    toggle,
    t
  } = useMobileTheme();
  const { t: tr } = useLanguage();
  const {
    allowed,
    loading: permLoading,
    readonly
  } = useMobilePermission('feed');
  const { canEdit: canEditMenu } = usePermission('MENU_BREEDING');
  const canEdit = editable && canEditMenu && !readonly;
  const toast = useToast();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date());
  const [date, setDate] = useState(today);
  const [rows, setRows] = useState<FeedLedgerRow[]>([]);
  const [houses, setHouses] = useState<string[]>([]);
  const [houseMap, setHouseMap] = useState<Record<string, string>>({}); // G109 code→中文名
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [failureAction, setFailureAction] = useState<'read' | 'write'>('read');
  const isToday = date === today;
  const requestId = useRef(0);
  const [loadedDate, setLoadedDate] = useState('');
  const loadData = useCallback(async (d: string) => {
    const id = ++requestId.current;
    setLoadedDate('');
    setRows([]);
    setLoading(true);
    setError('');
    setFailureAction('read');
    setSaved(false);
    try {
      const [ledger, houseList] = await Promise.all([mobileApi.getFeedLedger(d), mobileApi.getFeedHousesDetail()]);
      if (id !== requestId.current) return;
      if (!Array.isArray(ledger)) throw new Error('饲料台账响应无效，请重新查询');
      setRows(ledger);
      const names = normalizeFeedLedgerHouses(houseList);
      setHouses(Object.keys(names));
      setHouseMap(names);
      setLoadedDate(d);
    } catch (error) {
      if (id === requestId.current) setError(error instanceof Error ? error.message : '');
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);
  const {
    pullHandlers
  } = usePullToRefresh(() => saving ? Promise.resolve() : loadData(date));
  useEffect(() => {
    if (!allowed) return;
    loadData(date);
    return () => { requestId.current++; };
  }, [allowed, date, loadData]);
  if (permLoading) return <MobilePageSkeleton title={tr('mob.brd.feed_ledger', '饲料台账')} onBack={() => router.back()} />;
  if (!allowed) return null;

  // 当某行修改时，重新计算 outbound_total 和 current_stock
  const updateRow = (idx: number, patch: Partial<FeedLedgerRow>) => {
    setRows(prev => {
      const next = [...prev];
      const r = {
        ...next[idx],
        ...patch
      };
      const detail = r.outbound_detail ?? {};
      r.outbound_total = Object.values(detail).reduce((s: number, v: any) => s + (Number(v) || 0), 0);
      r.current_stock = Math.max(0, (r.prev_stock ?? 0) + (r.inbound_qty ?? 0) - r.outbound_total);
      const daily = r.daily_usage ?? 0;
      r.days_left = daily > 0 ? Math.floor(r.current_stock / daily) : null;
      r.alert = r.days_left != null && r.days_left <= 7 ? r.days_left <= 3 ? 'CRITICAL' : 'WARN' : null;
      next[idx] = r;
      return next;
    });
    setSaved(false);
  };
  const handleSave = async () => {
    if (!canEdit || !date || loading || saving || loadedDate !== date) return;
    setSaving(true);
    setError('');
    setFailureAction('write');
    try {
      const res = await mobileApi.saveFeedLedger(date, rows);
      setRows(unwrapFeedLedgerSaveResponse(res));
      haptic('success');
      toast.success(tr('mob.brd.feed_ledger_save_ok', '饲料台账保存成功'));
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (e: any) {
      haptic('error');
      toast.error(e.message || tr('mob.brd.save_fail', '保存失败'));
      setError(e.message || tr('mob.brd.save_fail', '保存失败'));
    } finally {
      setSaving(false);
    }
  };
  const prevDay = () => !saving && setDate(d => fmtDate(addDays(toDate(d), -1)));
  const nextDay = () => {
    if (!isToday && !saving) setDate(d => fmtDate(addDays(toDate(d), 1)));
  };
  const alertRows = rows.filter(r => r.alert);
  const dateLabel = isToday ? tr('mob.brd.today', '今天') : date === fmtDate(addDays(toDate(today), -1)) ? tr('mob.brd.yesterday', '昨天') : date;
  return <div style={{
    minHeight: '100svh',
    background: t.pageBg,
    display: 'flex',
    flexDirection: 'column'
  }}>
      {/* 头部 */}
      <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      padding: 'calc(env(safe-area-inset-top) + 14px) 16px 14px',
      background: t.appBarBg,
      backdropFilter: 'blur(20px)',
      borderBottom: `1px solid ${t.barBorder}`,
      position: 'sticky',
      top: 0,
      zIndex: 10
    }}>
        <button onClick={() => router.back()} style={{
        background: 'none',
        border: 'none',
        color: t.textSub,
        cursor: 'pointer',
        padding: 4
      }}>
          <ArrowLeft size={20} />
        </button>
        <span style={{
        fontSize: 15,
        fontWeight: 700,
        color: t.text,
        flex: 1
      }}>🌾 {tr('mob.brd.feed_ledger', '饲料台账')}</span>
        <button disabled={saving} onClick={() => loadData(date)} style={{
        background: 'none',
        border: 'none',
        color: t.textMuted,
        cursor: 'pointer',
        padding: 4
      }}>
          <RefreshCw size={16} />
        </button>
        <button onClick={toggle} style={{
        background: 'none',
        border: 'none',
        cursor: 'pointer',
        padding: 6,
        color: t.textSub,
        display: 'flex',
        alignItems: 'center'
      }}>
          {isDark ? <Sun size={18} /> : <Moon size={18} />}
        </button>
        {canEdit && <button onClick={handleSave} disabled={!date || saving || loading || loadedDate !== date} style={{
        display: 'flex',
        alignItems: 'center',
        gap: 5,
        padding: '8px 14px',
        borderRadius: 10,
        background: saved ? 'var(--status-success-bg-strong)' : 'var(--status-warning-bg-medium)',
        border: `1px solid ${saved ? 'var(--status-success)' : 'var(--status-warning-bg-strong)'}`,
        color: saved ? 'var(--status-success)' : 'var(--status-warning)',
        cursor: saving ? 'wait' : 'pointer',
        fontSize: 13,
        fontWeight: 700
      }}>
          <Save size={14} />
          {saving ? tr('mob.brd.saving', '保存中…') : saved ? tr('mob.brd.saved', '已保存') : tr('mob.brd.save', '保存')}
        </button>}
      </div>

      {/* 日期选择 */}
      <div style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '10px 16px',
      background: 'var(--status-warning-bg-faint)',
      borderBottom: '1px solid var(--status-warning-bg-light)'
    }}>
        <button onClick={prevDay} style={{
        background: 'none',
        border: 'none',
        color: t.textSub,
        cursor: 'pointer',
        padding: 6
      }}>
          <ChevronLeft size={20} />
        </button>
        <div className={u.tac}>
          <div style={{
          fontSize: 15,
          fontWeight: 700,
          color: t.text
        }}>{dateLabel}</div>
          {dateLabel !== date && <div style={{
          fontSize: 11,
          color: t.textMuted
        }}>{date}</div>}
        </div>
        <button onClick={nextDay} disabled={isToday} style={{
        background: 'none',
        border: 'none',
        color: isToday ? t.textFaint : t.textSub,
        cursor: isToday ? 'default' : 'pointer',
        padding: 6
      }}>
          <ChevronRight size={20} />
        </button>
      </div>

      {/* 内容 */}
      <div style={{
      flex: 1,
      overflowY: 'auto',
      padding: '12px 16px',
      paddingBottom: 'calc(24px + env(safe-area-inset-bottom))'
    }} {...pullHandlers}>
        {/* 预警汇总 */}
        {alertRows.length > 0 && <div style={{
        marginBottom: 12,
        padding: '12px 14px',
        borderRadius: 12,
        background: 'var(--status-danger-bg-faint)',
        border: '1px solid var(--status-danger-bg-medium)'
      }}>
            <div style={{
          fontSize: 12,
          fontWeight: 700,
          color: 'var(--status-danger)',
          marginBottom: 6
        }}>⚠ {tr('mob.brd.stock_alert', '库存预警')}</div>
            <div style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 8
        }}>
              {alertRows.map(r => <div key={r.material_name} style={{
            padding: '4px 10px',
            borderRadius: 8,
            fontSize: 12,
            background: r.alert === 'CRITICAL' ? 'var(--status-danger-bg-medium)' : 'var(--status-warning-bg-light)',
            color: r.alert === 'CRITICAL' ? 'var(--status-danger)' : 'var(--status-warning)',
            fontWeight: 600
          }}>
                  {r.material_name}
                  <span style={{
              marginLeft: 4,
              fontWeight: 400,
              opacity: 0.7
            }}>
                    {r.days_left}{tr('mob.brd.day_unit', '天')}
                  </span>
                </div>)}
            </div>
          </div>}

        {error && <div role="alert" style={{
        marginBottom: 12,
        padding: 12,
        borderRadius: 10,
        background: 'var(--status-danger-bg-light)',
        border: '1px solid var(--status-danger-bg-strong)',
        color: 'var(--status-danger)',
        fontSize: 13
      }}>
            {failureAction === 'read' ? tr('ui.feed加载失败', '读取失败：') : tr('ui.feed保存失败', '保存失败：')}{error}
          </div>}

        {loading ? <div>
            {[1, 2, 3, 4, 5].map(i => <SkeletonCard key={i} lines={3} />)}
          </div> : <>
            {rows.map((row, idx) => <MaterialCard key={row.material_name} row={row} houses={houses} houseMap={houseMap} editable={canEdit && !saving && loadedDate === date} onChange={patch => updateRow(idx, patch)} />)}
            {rows.length === 0 && !error && <MobileEmptyState icon="🌾" title={tr('mob.brd.no_feed_data', '暂无饲料数据')} desc={tr('mob.brd.no_feed_record_today', '今日还没有饲料记录，可以尝试刷新')} />}
          </>}
      </div>
    </div>;
}
export default function MobileFeedLedger() {
  const { allowed, readonly } = useMobilePermission('feed');
  const { t } = useLanguage();
  if (!allowed) return null;
  return <FeedLedgerRollout readonly={readonly} legacy={editable => <LegacyFeedLedger editable={editable} />} renderStandalone={content => (
    <MobilePageShell title={t('mob.brd.feed_ledger', '饲料台账')} left={
      <Link href="/mobile/home" aria-label={t('common.back', '返回')}
        style={{ display: 'grid', placeItems: 'center', width: 44, height: 44, color: 'inherit' }}>
        <ArrowLeft size={20} aria-hidden />
      </Link>
    }>
      {content}
    </MobilePageShell>
  )} />;
}
