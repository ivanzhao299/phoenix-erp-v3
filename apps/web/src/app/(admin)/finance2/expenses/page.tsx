'use client';

import { useState, useEffect, useCallback } from 'react';
import u from "@/styles/uix-utils.module.css";
import { Receipt, Plus, RefreshCw, Send, ChevronRight, AlertTriangle, DollarSign, Calendar, Building2 } from 'lucide-react';
import PageHeader from '@/components/PageHeader';
import { StatusBadge, LoadingSkeleton } from '@/components/design-system';
import { expenseFetch, FinanceUpgrade } from '@/lib/finance-upgrade';
import { linkedReimbursements } from '@/lib/expense-reimbursements';
import { usePermission } from '@/hooks/usePermission'; // G23-A 子 menu 分流
import { DictSelect } from '@/components/shared-selectors/DictSelect';
import { CompanySelector } from '@/components/shared-selectors/MasterDataSelectors';
import { currencySymbol } from '@/lib/currency';
import { DrawerV2 } from '@/components/design-system/drawers/DrawerV2';
import { ModalV2 } from '@/components/design-system/dialogs/ModalV2';
import { useLanguage } from '@/contexts/LanguageContext';

import {
  primaryActionButton, secondaryActionButton, modalMask, modalPanel, inputField, formLabel,
  drawerMask, drawerPanel, drawerHeader, drawerHeaderTitle, drawerCloseButton, drawerFooter,
  inlineBadge, pillBadge,
  searchToolbar, toolbarFilterPill, toolbarSearchInput,
  tableContainer, tablePagination,
  // g200a 模板 token(2026-06-19)
  MONO_FONT, kpiCardCompact, kpiCardCompactLabel, kpiCardCompactValue,
  actionPill, moneyCell, inlineAlert,
} from '@/components/design-system/cockpit-styles';
// ── 类型 ─────────────────────────────────────────────────────────────────────

interface ExpenseRequest {
  id: number;
  expense_no: string;
  requester_name: string;
  company_code: string;
  company_name: string;
  expense_type: string;
  currency_code: string;
  amount_original: string;
  amount_base: string;
  expense_date: string | null;
  description: string | null;
  status: string;
  created_at: string;
  wf_instance_id: string | null;
  reimbursements?: Reimbursement[];
  wfTimeline?: WfStep[];
}
interface Reimbursement {
  id: number;
  reimb_no: string;
  reimb_amount_original: string;
  status: string;
  created_at: string;
}
interface WfStep {
  step_no: number;
  approver_role: string;
  approver_name: string;
  status: string;
  action: string | null;
  actor_username: string | null;
  comment: string | null;
  acted_at: string | null;
  due_at: string | null;
}
interface ApprovalCandidate {
  userId: string;
  displayName: string;
  roleNameZh: string | null;
}
interface Summary {
  totalExpenses: number;
  pendingApproval: number;
  approved: number;
  reimbursed: number;
  totalAmountOriginal: number;
}
interface ReimbursementCounts {
  pendingReimb: number;
  approvedReimb: number;
  paidToday: number;
}

// ── Auth ──────────────────────────────────────────────────────────────────────

function getToken() {
  if (typeof window === 'undefined') return '';
  return sessionStorage.getItem('phoenix_token') || localStorage.getItem('phoenix_token') || '';
}
async function apiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await expenseFetch(url, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getToken()}`,
      ...(opts?.headers ?? {})
    }
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.message ?? `HTTP ${res.status}`);
  }
  return res.json();
}

// ── 常量 ─────────────────────────────────────────────────────────────────────

const EXPENSE_TYPES: Record<string, string> = {
  TRAVEL: '差旅',
  MEAL: '餐饮',
  ENTERTAINMENT: '招待',
  OFFICE: '办公',
  MATERIAL: '物料',
  TRANSPORT: '交通',
  OTHER: '其他'
};
const STEP_STATUS_CFG: Record<string, {
  color: string;
  label: string;
}> = {
  PENDING: {
    color: 'var(--status-warning)',
    label: '待审批'
  },
  APPROVED: {
    color: 'var(--status-success)',
    label: '已通过'
  },
  REJECTED: {
    color: 'var(--status-danger)',
    label: '已拒绝'
  }
};
function fmt(n: string | number | null | undefined): string {
  return Number(n ?? 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

// ── 子组件：创建弹窗 ──────────────────────────────────────────────────────────

function CreateExpenseModal({
  onClose,
  onCreated
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useLanguage();
  const [form, setForm] = useState({
    companyCode: '',
    companyName: '',
    expenseType: 'TRAVEL',
    currencyCode: 'CNY',
    amountOriginal: '',
    expenseDate: '',
    description: '',
    remark: ''
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (!form.companyCode || !form.amountOriginal) {
      setError(t('fin2.expenses.company_amount_required','公司代码和金额必填'));
      return;
    }
    setSaving(true);
    setError('');
    try {
      await apiFetch('/api/v2/finance/expenses', {
        method: 'POST',
        body: JSON.stringify({
          companyCode: form.companyCode,
          companyName: form.companyName,
          expenseType: form.expenseType,
          currencyCode: form.currencyCode,
          amountOriginal: Number(form.amountOriginal),
          expenseDate: form.expenseDate || undefined,
          description: form.description || undefined,
          remark: form.remark || undefined
        })
      });
      onCreated();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('fin2.common.create_failed','创建失败'));
    } finally {
      setSaving(false);
    }
  };
  const field = (label: string, node: React.ReactNode) => <div className={u.mb14}>
      <div className={`text-text-muted text-xs ${u.mb4}`}>{label}</div>
      {node}
    </div>;
  const inp = (key: keyof typeof form, type = 'text', placeholder = '') => <input type={type} placeholder={placeholder} value={form[key]} onChange={e => setForm(f => ({
    ...f,
    [key]: e.target.value
  }))} className="px-3 py-1.5 rounded-lg text-sm border border-border bg-bg-page text-text placeholder:text-text-dim outline-none focus:border-emerald-400 w-full" style={{
    boxSizing: 'border-box'
  }} />;
  return <div style={modalMask} onClick={onClose}>
      <div style={modalPanel(460)} onClick={e => e.stopPropagation()}>
        <div className="text-text" style={{
        fontWeight: 800,
        fontSize: 16,
        marginBottom: 20
      }}>{t('fin2.expenses.create_title','新建费用申请')}</div>
        {/* G4-A：公司主数据，自动带出名称，DataScope 自动过滤 */}
        {field(`${t('fin2.common.company','公司')} *`, <CompanySelector value={form.companyCode} onChange={v => setForm(f => ({
        ...f,
        companyCode: v
      }))} onPick={o => setForm(f => ({
        ...f,
        companyName: o?.label ?? ''
      }))} />)}
        {/* G4-A：费用类型枚举来自 sys_dict(FIN_EXPENSE_TYPE) */}
        {field(`${t('fin2.expenses.expense_type','费用类型')} *`, <DictSelect dictType="FIN_EXPENSE_TYPE" value={form.expenseType} onChange={v => setForm(f => ({
        ...f,
        expenseType: v
      }))} allowEmpty={false} />)}
        {/* G4-A：货币枚举来自 sys_dict(SYS_CURRENCY) */}
        {field(`${t('fin2.common.currency','币种')} *`, <DictSelect dictType="SYS_CURRENCY" value={form.currencyCode} onChange={v => setForm(f => ({
        ...f,
        currencyCode: v
      }))} allowEmpty={false} />)}
        {field(`${t('fin2.common.amount','金额')} *`, inp('amountOriginal', 'number', '0.00'))}
        {field(t('fin2.expenses.expense_date','费用日期'), inp('expenseDate', 'date'))}
        {field(t('fin2.expenses.expense_desc','费用说明'), <textarea value={form.description} onChange={e => setForm(f => ({
        ...f,
        description: e.target.value
      }))} rows={3} placeholder={t('fin2.expenses.expense_desc_ph','费用用途、说明...')} className="px-3 py-1.5 rounded-lg text-sm border border-border bg-bg-page text-text placeholder:text-text-dim outline-none focus:border-emerald-400 w-full" style={{
        resize: 'vertical',
        boxSizing: 'border-box'
      }} />)}
        {field(t('fin2.common.remark','备注'), inp('remark', 'text', t('fin2.expenses.optional_fill','选填')))}
        {error && <div style={{ ...inlineAlert('danger'), marginBottom: 12 }}>{error}</div>}
        <div style={drawerFooter}>
          <button onClick={onClose} style={secondaryActionButton}>{t('fin2.common.cancel','取消')}</button>
          <button onClick={() => void submit()} disabled={saving} style={{ ...primaryActionButton, opacity: saving ? 0.6 : 1, cursor: saving ? 'not-allowed' : 'pointer' }}>
            {saving ? t('fin2.expenses.creating_dots','创建中...') : t('fin2.expenses.create_draft','创建草稿')}
          </button>
        </div>
      </div>
    </div>;
}

// ── 子组件：详情抽屉 ──────────────────────────────────────────────────────────

function ExpenseDrawer({
  id,
  onClose,
  onRefresh
}: {
  id: number;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const { t } = useLanguage();
  const { canView: canReadReimbursements } = usePermission('MENU_FIN2_REIMBURSE');
  const [data, setData] = useState<ExpenseRequest | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState('');
  const [pickOpen, setPickOpen] = useState(false);
  const [pickLoading, setPickLoading] = useState(false);
  const [approvers, setApprovers] = useState<ApprovalCandidate[]>([]);
  const [pickedApproverId, setPickedApproverId] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    return apiFetch<ExpenseRequest>(`/api/v2/finance/expenses/${id}`, { signal }).then(async d => {
      const linked = await linkedReimbursements<Reimbursement>(apiFetch, d, canReadReimbursements, signal)
        .catch(() => {
          if (!signal?.aborted) setError(t('fin2.expenses.reimb_load_failed', '关联报销暂不可用'));
          return [];
        });
      if (!signal?.aborted) setData({ ...d, reimbursements: linked });
    }).catch((e: unknown) => {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : t('fin2.common.load_failed','加载失败'));
    }).finally(() => {
      if (!signal?.aborted) setLoading(false);
    });
  }, [id, t, canReadReimbursements]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  const action = async (url: string, body: Record<string, unknown> = {}) => {
    setActing(true);
    setError('');
    try {
      await apiFetch(url, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      await load();
      onRefresh();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('fin2.common.op_failed','操作失败'));
    } finally {
      setActing(false);
    }
  };
  const openSubmit = async () => {
    if (!data) return;
    setError('');
    setPickOpen(true);
    setPickLoading(true);
    setPickedApproverId('');
    try {
      const params = new URLSearchParams({
        menuCode: 'MENU_FIN2_EXPENSE',
        requiredPerm: 'E',
        companyCode: data.company_code,
      });
      const candidates = await apiFetch<unknown>(`/api/approval/eligible-approvers?${params}`);
      const list = Array.isArray(candidates) ? candidates as ApprovalCandidate[] : [];
      setApprovers(list);
      if (list[0]?.userId) setPickedApproverId(list[0].userId);
    } catch (e: unknown) {
      setApprovers([]);
      setError(e instanceof Error ? e.message : t('fin2.expenses.approver_load_failed', '审批人加载失败'));
    } finally {
      setPickLoading(false);
    }
  };
  const submitToApprover = async () => {
    if (!pickedApproverId) return;
    setPickOpen(false);
    await action(`/api/v2/finance/expenses/${id}/submit`, { pickedApproverId });
  };
  return <DrawerV2 open title={loading || !data ? t('fin2.expenses.detail_title','费用详情') : data.expense_no} onClose={onClose} width={540}>
      {!data && error ? <div role="alert">{error}</div> : loading || !data ? <div className="text-text-muted" style={{ padding: 28 }}>{t('fin2.expenses.loading_dots','加载中...')}</div> : <>
      <div style={{ marginBottom: 20 }}>
        <StatusBadge status={data.status} />
      </div>

      {/* 基本信息 */}
      <div className="bg-bg-muted" style={{
      borderRadius: 12,
      padding: '14px 16px',
      marginBottom: 16
    }}>
        <div style={{
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        gap: '8px 16px',
        fontSize: 13
      }}>
          {[[t('fin2.expenses.requester','申请人'), data.requester_name ?? '—'], [t('fin2.common.company','公司'), data.company_name ?? data.company_code], [t('fin2.expenses.expense_type','费用类型'), EXPENSE_TYPES[data.expense_type] ?? data.expense_type], [t('fin2.common.currency','币种'), data.currency_code], [t('fin2.expenses.request_amount','申请金额'), `${currencySymbol(data.currency_code)}${fmt(data.amount_original)}`], [t('fin2.expenses.expense_date','费用日期'), data.expense_date ?? '—'], [t('fin2.expenses.created_at','创建时间'), new Date(data.created_at).toLocaleString('zh-CN')]].map(([k, v]) => <div key={k}><span className="text-text-muted">{k}：</span><span className={u.fw600}>{v}</span></div>)}
        </div>
        {data.description && <div className="text-text-muted" style={{
        marginTop: 10,
        fontSize: 13,
        borderTop: '1px solid var(--slate-200)',
        paddingTop: 8
      }}>
            <span className="text-text-muted">{t('fin2.expenses.desc_label','说明')}：</span>{data.description}
          </div>}
      </div>

      {/* 操作按钮 */}
      {error && <div className="bg-danger/10 border border-danger/20 rounded-xl px-4 py-3 text-sm text-danger flex items-center gap-2" style={{
      marginBottom: 10
    }}>
          {error}
        </div>}
      <div style={{
      display: 'flex',
      gap: 8,
      marginBottom: 16,
      flexWrap: 'wrap'
    }}>
        {data.status === 'DRAFT' && <button onClick={() => void openSubmit()} disabled={acting} style={primaryActionButton}>
            <Send size={13} /> {t('fin2.common.submit_approval','提交审批')}
          </button>}
        {['DRAFT', 'REJECTED'].includes(data.status) && <button onClick={() => void action(`/api/v2/finance/expenses/${id}/cancel`)} disabled={acting} style={actionPill('danger', acting)}>
            {t('fin2.expenses.cancel_request','取消申请')}
          </button>}
      </div>

      <ModalV2
        open={pickOpen}
        title={t('fin2.expenses.pick_approver', '提交审批 · 选择下一审批人')}
        width={460}
        onClose={() => setPickOpen(false)}
        footer={<>
          <button type="button" onClick={() => setPickOpen(false)} style={secondaryActionButton}>
            {t('fin2.common.cancel', '取消')}
          </button>
          <button
            type="button"
            onClick={() => void submitToApprover()}
            disabled={!pickedApproverId || acting}
            style={{
              ...primaryActionButton,
              opacity: pickedApproverId && !acting ? 1 : 0.55,
              cursor: pickedApproverId && !acting ? 'pointer' : 'not-allowed',
            }}
          >
            {t('fin2.expenses.submit_selected', '提交给所选审批人')}
          </button>
        </>}
      >
        <div style={{ color: 'var(--text-secondary)', fontSize: 12.5, lineHeight: 1.6, marginBottom: 12 }}>
          {t('fin2.expenses.approver_hint', '仅显示具备费用审批权限且数据域覆盖本公司的人员。')}
        </div>
        {pickLoading ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-secondary)' }}>
            {t('fin2.expenses.approver_loading', '正在加载审批人…')}
          </div>
        ) : approvers.length === 0 ? (
          <div style={{ padding: 20, textAlign: 'center', color: 'var(--status-warning)', lineHeight: 1.6 }}>
            {t('fin2.expenses.no_approver', '当前公司没有符合权限和数据域要求的审批人，请先由管理员补齐配置。')}
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
            {approvers.map(candidate => {
              const selected = pickedApproverId === candidate.userId;
              return (
                <button
                  type="button"
                  key={candidate.userId}
                  onClick={() => setPickedApproverId(candidate.userId)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '10px 12px',
                    borderRadius: 8,
                    border: `1px solid ${selected ? 'var(--color-primary)' : 'var(--border)'}`,
                    background: selected
                      ? 'color-mix(in srgb, var(--color-primary) 8%, var(--bg-card))'
                      : 'var(--bg-card)',
                    color: 'var(--text-primary)',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <span style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    background: selected ? 'var(--color-primary)' : 'var(--border)',
                  }} />
                  <strong>{candidate.displayName}</strong>
                  {candidate.roleNameZh && (
                    <span style={{ marginLeft: 'auto', color: 'var(--text-secondary)', fontSize: 11 }}>
                      {candidate.roleNameZh}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </ModalV2>

      {/* Workflow Timeline */}
      {data.wfTimeline && data.wfTimeline.length > 0 && <div className={u.mb16}>
          <div className="text-text-muted" style={{
        fontSize: 13,
        fontWeight: 700,
        marginBottom: 10
      }}>{t('fin2.expenses.approval_flow','审批流程')}</div>
          {data.wfTimeline.map((step, i) => {
        const cfgRaw = STEP_STATUS_CFG[step.status] ?? {
          color: 'var(--gray-500)',
          label: step.status
        };
        const cfg = { color: cfgRaw.color, label: STEP_STATUS_CFG[step.status] ? t(`fin2.expenses.step_${step.status.toLowerCase()}`, cfgRaw.label) : cfgRaw.label };
        return <div key={i} style={{
          display: 'flex',
          gap: 12,
          marginBottom: 10
        }}>
                <div style={{
            width: 24,
            height: 24,
            borderRadius: '50%',
            background: `${cfg.color}20`,
            border: `2px solid ${cfg.color}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            fontSize: 10,
            fontWeight: 700,
            color: cfg.color
          }}>
                  {step.step_no}
                </div>
                <div className={u.flex1}>
                  <div className="text-text" style={{
              fontSize: 13,
              fontWeight: 600
            }}>{step.approver_name ?? step.approver_role}</div>
                  <div className={`text-text-muted ${u.fs11}`}>
                    {cfg.label}
                    {step.actor_username && ` · ${step.actor_username}`}
                    {step.acted_at && ` · ${new Date(step.acted_at).toLocaleString('zh-CN')}`}
                  </div>
                  {step.comment && <div className="text-text-muted" style={{
              fontSize: 11,
              marginTop: 2
            }}>{step.comment}</div>}
                </div>
              </div>;
      })}
        </div>}

      {/* 关联报销 */}
      {canReadReimbursements && data.reimbursements && data.reimbursements.length > 0 && <div>
          <div className="text-text-muted" style={{
        fontSize: 13,
        fontWeight: 700,
        marginBottom: 8
      }}>{t('fin2.expenses.related_reimb','关联报销')}</div>
          {data.reimbursements.map(r => <div key={r.id} className="bg-bg-muted" style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '10px 14px',
        borderRadius: 10,
        marginBottom: 6
      }}>
              <div>
                <div className="text-text" style={{
            fontSize: 13,
            fontWeight: 700
          }}>{r.reimb_no}</div>
                <div className={`text-text-muted ${u.fs11}`} style={{ fontVariantNumeric: 'tabular-nums' }}>{currencySymbol(data.currency_code)}{fmt(r.reimb_amount_original)}</div>
              </div>
              <StatusBadge status={r.status} />
            </div>)}
        </div>}
    </>}
    </DrawerV2>;
}

// ── 主页面 ────────────────────────────────────────────────────────────────────

export default function ExpensesPage() {
  // 对齐后端守卫:fin-expense.controller 写操作守卫父码 MENU_FIN2_EXPENSE:E,子码 _MASTER 后端不校验。
  const { canView: canReadReimbursements } = usePermission('MENU_FIN2_REIMBURSE');
  const [reimbursements, setReimbursements] = useState<ReimbursementCounts | null>(null);
  const { canCreate: canCreateExpense } = usePermission('MENU_FIN2_EXPENSE');
  const { t } = useLanguage();
  const [items, setItems] = useState<ExpenseRequest[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState('');
  const pageSize = 20;
  const load = useCallback(async (signal?: AbortSignal) => {
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize)
    });
    if (statusFilter) params.set('status', statusFilter);
    if (typeFilter) params.set('expenseType', typeFilter);
    return Promise.allSettled([apiFetch<{
      data: ExpenseRequest[];
      total: number;
    }>(`/api/v2/finance/expenses?${params}`, { signal }), apiFetch<Summary>('/api/v2/finance/expenses/summary', { signal }),
      canReadReimbursements ? apiFetch<ReimbursementCounts>('/api/v2/finance/expenses/reimbursements/summary', { signal }) : null,
    ]).then(([list, sum, reimb]) => {
      if (signal?.aborted) return;
      setError('');
      setReimbursements(reimb.status === 'fulfilled' ? reimb.value : null);
      if (list.status === 'fulfilled') {
        setItems(list.value.data);
        setTotal(list.value.total);
      } else {
        setItems([]);
        setTotal(0);
        setError(t('fin2.common.load_failed', '加载失败'));
      }
      setSummary(sum.status === 'fulfilled' ? sum.value : null);
    }).catch((e: unknown) => {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : t('fin2.common.load_failed','加载失败'));
    }).finally(() => {
      if (!signal?.aborted) setLoading(false);
    });
  }, [page, statusFilter, typeFilter, canReadReimbursements, t]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  return <div>
      <FinanceUpgrade busy={showCreate || selectedId !== null} />
      <PageHeader title={t('fin2.expenses.page_title','费用申请')} subtitle={t('fin2.expenses.page_subtitle','费用申请 · 审批流程 · 自动生成报销')} breadcrumb={[t('fin2.common.finance_mgmt','财务管理'), t('fin2.expenses.page_title','费用申请')]} actions={<div style={{
      display: 'flex',
      gap: 8
    }}>
            <button onClick={() => { setLoading(true); void load(); }} disabled={loading} style={secondaryActionButton}>
              <RefreshCw size={13} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} /> {t('fin2.common.refresh','刷新')}
            </button>
            {canCreateExpense && (
              <button onClick={() => setShowCreate(true)} style={primaryActionButton}>
                <Plus size={13} /> {t('fin2.expenses.create_btn','新建申请')}
              </button>
            )}
          </div>} />

      {/* g200a KPI 6 卡(2026-06-19):Tailwind 浅色背景 → kpiCardCompact token */}
      {summary && <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
        gap: 10,
        marginBottom: 20,
      }}>
        {([
          { label: t('fin2.expenses.kpi_total','申请总数'),  value: String(summary.totalExpenses),         tone: 'brand'   as const },
          { label: t('fin2.expenses.kpi_pending','审批中'),    value: String(summary.pendingApproval),       tone: 'warning' as const },
          { label: t('fin2.common.approved','已审批'),    value: String(summary.approved),              tone: 'success' as const },
          { label: t('fin2.expenses.kpi_reimbursed','已报销'),    value: String(summary.reimbursed),            tone: 'brand'   as const },
          ...(canReadReimbursements && reimbursements ? [
            { label: t('fin2.expenses.kpi_pending_reimb','待报销'), value: String(reimbursements.pendingReimb + reimbursements.approvedReimb), tone: 'warning' as const },
            { label: t('fin2.expenses.kpi_paid_today','今日已付款'), value: String(reimbursements.paidToday) + ' ' + t('fin2.common.count_unit','笔'), tone: 'success' as const },
          ] : []),
        ]).map(c => (
          <div key={c.label} style={kpiCardCompact(c.tone)}>
            <div style={kpiCardCompactLabel}>{c.label}</div>
            <div style={kpiCardCompactValue(c.tone)}>{c.value}</div>
          </div>
        ))}
      </div>}

      {/* 筛选 工具栏 */}
      <div style={searchToolbar}>
        <select value={statusFilter} onChange={e => {
        setLoading(true);
        setStatusFilter(e.target.value);
        setPage(1);
      }} style={{ ...inputField, width: 'auto', padding: '6px 12px', fontSize: 13 }}>
          <option value="">{t('fin2.expenses.all_status','全部状态')}</option>
          <option value="DRAFT">{t('fin2.common.draft','草稿')}</option>
          <option value="PENDING_APPROVAL">{t('fin2.expenses.kpi_pending','审批中')}</option>
          <option value="APPROVED">{t('fin2.common.approved','已审批')}</option>
          <option value="REJECTED">{t('fin2.expenses.rejected','已拒绝')}</option>
          <option value="CANCELLED">{t('fin2.common.cancelled','已取消')}</option>
          <option value="REIMBURSED">{t('fin2.expenses.kpi_reimbursed','已报销')}</option>
        </select>
        <select value={typeFilter} onChange={e => {
        setLoading(true);
        setTypeFilter(e.target.value);
        setPage(1);
      }} style={{ ...inputField, width: 'auto', padding: '6px 12px', fontSize: 13 }}>
          <option value="">{t('fin2.expenses.all_types','全部类型')}</option>
          {Object.entries(EXPENSE_TYPES).map(([k, v]) => <option key={k} value={k}>{t(`fin2.expenses.type_${k.toLowerCase()}`, v)}</option>)}
        </select>
      </div>

      {error && <div style={{ ...inlineAlert('danger'), marginBottom: 12 }}>
        <AlertTriangle size={13} />{error}
      </div>}

      {/* 列表 */}
      <div style={tableContainer}>
        {loading && <div style={{ padding: 20 }}><LoadingSkeleton variant="table" rows={10} cols={5} /></div>}
        {!loading && items.length === 0 && <div className="text-text-muted" style={{
        padding: 40,
        textAlign: 'center'
      }}>
            <Receipt size={32} style={{
          marginBottom: 8,
          opacity: 0.4
        }} />
            <div>{t('fin2.expenses.empty','暂无费用申请')}</div>
          </div>}
        {!loading && items.map((item, i) => <div key={item.id} onClick={() => setSelectedId(item.id)} className={`border-b border-border/30 transition-colors hover:bg-bg-muted/50 cursor-pointer ${i % 2 !== 0 ? 'bg-bg-muted/20' : ''}`} style={{
        padding: '14px 20px',
        display: 'flex',
        alignItems: 'center',
        gap: 14
      }}>
            <div className="bg-indigo-50 dark:bg-indigo-900/30 rounded-xl flex items-center justify-center flex-shrink-0" style={{
          width: 36,
          height: 36
        }}>
              <Receipt size={16} className="text-indigo-500" />
            </div>
            <div style={{
          flex: 1,
          minWidth: 0
        }}>
              <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginBottom: 3
          }}>
                <span className="text-text" style={{
              fontWeight: 700,
              fontSize: 14
            }}>{item.expense_no}</span>
                <StatusBadge status={item.status} />
                <span className="bg-bg-muted text-text-muted" style={{
              fontSize: 11,
              padding: '1px 6px',
              borderRadius: 6
            }}>
                  {EXPENSE_TYPES[item.expense_type] ? t(`fin2.expenses.type_${item.expense_type.toLowerCase()}`, EXPENSE_TYPES[item.expense_type]) : item.expense_type}
                </span>
              </div>
              <div className="text-text-muted" style={{
            fontSize: 12,
            display: 'flex',
            gap: 12
          }}>
                <span><Building2 size={11} style={{
                verticalAlign: 'middle',
                marginRight: 2
              }} />{item.company_name ?? item.company_code}</span>
                {item.requester_name && <span>{item.requester_name}</span>}
                {item.expense_date && <span><Calendar size={11} style={{
                verticalAlign: 'middle',
                marginRight: 2
              }} />{item.expense_date}</span>}
              </div>
            </div>
            <div style={{
          textAlign: 'right',
          flexShrink: 0
        }}>
              <div className="text-text" style={{
            fontWeight: 800,
            fontSize: 15,
            fontVariantNumeric: 'tabular-nums'
          }}>{currencySymbol(item.currency_code)}{fmt(item.amount_original)}</div>
              <div className={`text-text-muted ${u.fs11}`}>{new Date(item.created_at).toLocaleDateString('zh-CN')}</div>
            </div>
            <ChevronRight size={14} className="text-text-dim" />
          </div>)}
      </div>

      {/* 分页 */}
      {total > pageSize && <div style={{
      display: 'flex',
      justifyContent: 'center',
      gap: 8,
      marginTop: 16,
      alignItems: 'center'
    }}>
          {page > 1 && <button onClick={() => { setLoading(true); setPage(p => p - 1); }} className="p-1.5 rounded-lg border border-border bg-bg-page text-text-muted hover:bg-bg-muted disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer text-sm px-3 py-1.5">
              {t('fin2.expenses.prev_page','上一页')}
            </button>}
          <span className="text-text-muted" style={{
        fontSize: 13,
        padding: '6px 14px'
      }}>{t('fin2.expenses.page_label','第')} {page} {t('fin2.expenses.page_unit','页')} / {t('fin2.common.total','共')} {Math.ceil(total / pageSize)} {t('fin2.expenses.page_unit','页')}</span>
          {page * pageSize < total && <button onClick={() => { setLoading(true); setPage(p => p + 1); }} className="p-1.5 rounded-lg border border-border bg-bg-page text-text-muted hover:bg-bg-muted disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer text-sm px-3 py-1.5">
              {t('fin2.expenses.next_page','下一页')}
            </button>}
        </div>}

      {/* Modals */}
      {showCreate && <CreateExpenseModal onClose={() => setShowCreate(false)} onCreated={() => {
      setShowCreate(false);
      void load();
    }} />}
      {selectedId !== null && <ExpenseDrawer id={selectedId} onClose={() => setSelectedId(null)} onRefresh={() => void load()} />}
    </div>;
}
