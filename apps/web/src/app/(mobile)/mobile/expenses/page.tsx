'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronLeft, RefreshCw, Receipt, Clock, CheckCircle, XCircle, Wallet, Send } from 'lucide-react';
import { useMobileTheme } from '@/contexts/MobileThemeContext';
import { useMobilePermission } from '@/hooks/useMobilePermission';
import { useLanguage } from '@/contexts/LanguageContext';
import { usePermission } from '@/hooks/usePermission';
import { expenseFetch, FinanceUpgrade } from '@/lib/finance-upgrade';
import { linkedReimbursements } from '@/lib/expense-reimbursements';
import { authHeader } from '@/lib/mobile-auth-token';
import { mobileApi } from '@/lib/mobile-api';
import { AttachmentUploader } from '@/components/design-system/forms/AttachmentUploader';

// ── 类型 ──────────────────────────────────────────────────────────────────────
import u from "@/styles/uix-utils.module.css";
interface ExpenseRecord {
  id: number;
  expense_no: string;
  expense_type: string;
  currency_code: string;
  amount_original: string;
  status: string;
  expense_date: string | null;
  description: string | null;
  company_code: string;
  company_name: string;
  requester_name: string | null;
  created_at: string;
  attachment_urls?: string[] | string | null;
  reimbursements?: {
    id: number;
    reimb_no: string;
    status: string;
  }[];
}

// ── Auth ──────────────────────────────────────────────────────────────────────

async function apiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await expenseFetch(url, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...authHeader(),
      ...(opts?.headers ?? {})
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ── 常量 ──────────────────────────────────────────────────────────────────────

const EXPENSE_TYPES: Record<string, string> = {
  TRAVEL: '差旅',
  MEAL: '餐饮',
  ENTERTAINMENT: '招待',
  OFFICE: '办公',
  MATERIAL: '物料',
  TRANSPORT: '交通',
  OTHER: '其他'
};
const STATUS_CFG: Record<string, {
  label: string;
  color: string;
  icon: React.ElementType;
}> = {
  DRAFT: {
    label: '草稿',
    color: 'var(--gray-500)',
    icon: Receipt
  },
  PENDING_APPROVAL: {
    label: '审批中',
    color: 'var(--status-warning)',
    icon: Clock
  },
  APPROVED: {
    label: '已审批',
    color: 'var(--status-success)',
    icon: CheckCircle
  },
  REJECTED: {
    label: '已拒绝',
    color: 'var(--status-danger)',
    icon: XCircle
  },
  CANCELLED: {
    label: '已取消',
    color: 'var(--gray-400)',
    icon: XCircle
  },
  REIMBURSED: {
    label: '已报销',
    color: 'var(--color-accent)',
    icon: Wallet
  }
};
function fmt(n: string | number | null | undefined): string {
  return Number(n ?? 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}
type Tab = 'list' | 'create';

// ── 主组件 ────────────────────────────────────────────────────────────────────

export default function MobileExpensesPage() {
  const router = useRouter();
  const {
    isDark
  } = useMobileTheme();
  const { t } = useLanguage();
  const { canView: canReadReimbursements } = usePermission('MENU_FIN2_REIMBURSE');
  const { allowed, loading: permLoading } = useMobilePermission('expenses');  // F10 加固：页面级门禁
  // 费用类型 / 状态标签的 i18n 映射（在组件内按 t 翻译，键复用 mob.biz.*）
  const expenseTypeI18n: Record<string, string> = {
    TRAVEL: t('mob.biz.exp_type_travel', '差旅'),
    MEAL: t('mob.biz.exp_type_meal', '餐饮'),
    ENTERTAINMENT: t('mob.biz.exp_type_entertainment', '招待'),
    OFFICE: t('mob.biz.exp_type_office', '办公'),
    MATERIAL: t('mob.biz.exp_type_material', '物料'),
    TRANSPORT: t('mob.biz.exp_type_transport', '交通'),
    OTHER: t('mob.biz.exp_type_other', '其他'),
  };
  const statusLabelI18n: Record<string, string> = {
    DRAFT: t('mob.biz.status_draft', '草稿'),
    PENDING_APPROVAL: t('mob.biz.status_pending_approval', '审批中'),
    APPROVED: t('mob.biz.status_approved', '已审批'),
    REJECTED: t('mob.biz.status_rejected', '已拒绝'),
    CANCELLED: t('mob.biz.status_cancelled', '已取消'),
    REIMBURSED: t('mob.biz.status_reimbursed', '已报销'),
  };
  const expTypeLabel = (k: string) => expenseTypeI18n[k] ?? EXPENSE_TYPES[k] ?? k;
  const statusLabel = (k: string) => statusLabelI18n[k] ?? (STATUS_CFG[k]?.label ?? k);
  const [tab, setTab] = useState<Tab>('list');
  const [records, setRecords] = useState<ExpenseRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // 创建表单
  const [form, setForm] = useState({
    companyCode: '',
    expenseType: 'TRAVEL',
    currencyCode: 'CNY',
    amountOriginal: '',
    expenseDate: '',
    description: '',
    attachmentUrls: [] as string[]
  });
  const [saving, setSaving] = useState(false);
  const [edited, setEdited] = useState(false);
  const [saveErr, setSaveErr] = useState('');

  // G101：费用类型走字典 FIN_EXPENSE_TYPE（兜底 EXPENSE_TYPES，零回归）
  const [expTypeOpts, setExpTypeOpts] = useState(Object.keys(EXPENSE_TYPES).map(value => ({ value, label: expTypeLabel(value) })));
  useEffect(() => { mobileApi.getDict('FIN_EXPENSE_TYPE').then(d => { if (d.length) setExpTypeOpts(d); }); }, []);

  // 公司下拉：/api/lookup/companies 已按 DataScope 过滤（仅返回用户归属公司）；唯一则自动选中
  const [companyOpts, setCompanyOpts] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => {
    apiFetch<{ data: Array<{ companyCode?: string; orgCode?: string; orgNameCn?: string; orgName?: string }> }>('/api/lookup/companies')
      .then(res => {
        const opts = (res.data || []).map(c => ({
          value: c.companyCode || c.orgCode || '',
          label: c.orgNameCn || c.orgName || c.companyCode || c.orgCode || '',
        })).filter(o => o.value);
        setCompanyOpts(opts);
        if (opts.length === 1) setForm(f => (f.companyCode ? f : { ...f, companyCode: opts[0].value }));
      })
      .catch(() => {});
  }, []);

  // 币种走字典 SYS_CURRENCY（兜底常用 4 种，零回归）
  const [currencyOpts, setCurrencyOpts] = useState<{ value: string; label: string }[]>(
    ['CNY', 'USD', 'EUR', 'HKD'].map(c => ({ value: c, label: c })),
  );
  useEffect(() => { mobileApi.getDict('SYS_CURRENCY').then(d => { if (d.length) setCurrencyOpts(d); }); }, []);

  // 选中的记录（查看详情）
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ExpenseRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // ── 颜色主题 ──────────────────────────────────────────────────────────────

  const bg = isDark ? 'var(--gray-900)' : 'var(--slate-50)';
  const card = isDark ? 'var(--gray-800)' : 'var(--bg-card)';
  const text = isDark ? 'var(--gray-50)' : 'var(--slate-900)';
  const sub = isDark ? 'var(--gray-400)' : 'var(--slate-500)';
  const border = isDark ? 'var(--gray-700)' : 'var(--slate-100)';

  // ── 数据加载 ──────────────────────────────────────────────────────────────

  const loadList = useCallback((signal?: AbortSignal) => {
    return apiFetch<{ data: ExpenseRecord[] }>('/api/v2/finance/expenses?pageSize=50', { signal })
      .then(res => {
        if (signal?.aborted) return;
        setError('');
        setRecords(res.data);
      })
      .catch(() => {
        if (!signal?.aborted) setError(t('mob.biz.load_failed', '加载失败'));
      })
      .finally(() => {
        if (!signal?.aborted) setLoading(false);
      });
  }, [t]);
  useEffect(() => {
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [loadList]);
  const [detailRefresh, setDetailRefresh] = useState(0);
  useEffect(() => {
    if (selectedId === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function loadDetail() {
      setDetailLoading(true);
      setError('');
      try {
        const d = await apiFetch<ExpenseRecord>(`/api/v2/finance/expenses/${selectedId}`, { signal });
        const reimbursements = await linkedReimbursements<NonNullable<ExpenseRecord['reimbursements']>[number]>(
          apiFetch, d, canReadReimbursements, signal,
        ).catch(() => {
          if (!signal.aborted) setError(t('fin2.expenses.reimb_load_failed', '关联报销暂不可用'));
          return [];
        });
        if (!signal.aborted) setDetail({ ...d, reimbursements });
      } catch {
        if (!signal.aborted) {
          setDetail(null);
          setError(t('mob.biz.load_failed', '加载失败'));
        }
      } finally {
        if (!signal.aborted) setDetailLoading(false);
      }
    }
    void loadDetail();
    return () => controller.abort();
  }, [selectedId, detailRefresh, canReadReimbursements, t]);

  // ── 提交审批 ──────────────────────────────────────────────────────────────

  const submitApproval = async (id: number) => {
    try {
      await apiFetch(`/api/v2/finance/expenses/${id}/submit`, {
        method: 'POST',
        body: '{}'
      });
      setDetailRefresh(v => v + 1);
      setLoading(true);
      void loadList();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('mob.biz.submit_failed', '提交失败'));
    }
  };

  // ── 创建 ──────────────────────────────────────────────────────────────────

  const createExpense = async () => {
    if (!form.companyCode || !form.amountOriginal) {
      setSaveErr(t('mob.biz.company_amount_required', '公司代码和金额必填'));
      return;
    }
    setSaving(true);
    setSaveErr('');
    try {
      await apiFetch('/api/v2/finance/expenses', {
        method: 'POST',
        body: JSON.stringify({
          companyCode: form.companyCode,
          expenseType: form.expenseType,
          currencyCode: form.currencyCode,
          amountOriginal: Number(form.amountOriginal),
          expenseDate: form.expenseDate || undefined,
          description: form.description || undefined,
          attachmentUrls: form.attachmentUrls
        })
      });
      setForm({
        companyCode: '',
        expenseType: 'TRAVEL',
        currencyCode: 'CNY',
        amountOriginal: '',
        expenseDate: '',
        description: '',
        attachmentUrls: []
      });
      setEdited(false);
      setTab('list');
      setLoading(true);
      void loadList();
    } catch (e: unknown) {
      setSaveErr(e instanceof Error ? e.message : t('mob.biz.create_failed', '创建失败'));
    } finally {
      setSaving(false);
    }
  };

  // ── 样式工具 ──────────────────────────────────────────────────────────────

  const inp = (key: keyof typeof form, type = 'text', placeholder = '') => <input type={type} placeholder={placeholder} value={form[key]} onChange={e => setForm(f => ({
    ...f,
    [key]: e.target.value
  }))} style={{
    width: '100%',
    padding: '10px 12px',
    borderRadius: 10,
    border: `1.5px solid ${border}`,
    background: card,
    color: text,
    fontSize: 14,
    boxSizing: 'border-box'
  }} />;

  const normalizeAttachments = (value: ExpenseRecord['attachment_urls']): string[] => {
    if (Array.isArray(value)) return value.filter(Boolean).map(String);
    if (!value) return [];
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
      } catch {
        return value ? [value] : [];
      }
    }
    return [];
  };

  if (permLoading || !allowed) return null;  // F10：无权限不渲染（后端 @RequireMenu 兜底）

  // ── 详情视图 ─────────────────────────────────────────────────────────────

  if (selectedId !== null) {
    const cfg = detail ? STATUS_CFG[detail.status] ?? STATUS_CFG.DRAFT : STATUS_CFG.DRAFT;
    return <div style={{
      background: bg,
      minHeight: '100vh',
      padding: '16px 16px 32px'
    }}>
        <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        marginBottom: 20
      }}>
          <button onClick={() => setSelectedId(null)} style={{
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          color: sub
        }}>
            <ChevronLeft size={24} />
          </button>
          <span style={{
          fontWeight: 700,
          fontSize: 16,
          color: text
        }}>{t('mob.biz.expense_detail', '费用申请详情')}</span>
        </div>

        <FinanceUpgrade busy />
        {error && <div role="alert">{error}</div>}
        {detailLoading ? <div style={{
        textAlign: 'center',
        color: sub,
        paddingTop: 60
      }}>{t('mob.biz.loading_dots', '加载中...')}</div> : detail ? <>
            <div style={{
          background: card,
          borderRadius: 14,
          padding: 20,
          marginBottom: 12
        }}>
              <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            marginBottom: 12
          }}>
                <div style={{
              fontWeight: 800,
              fontSize: 15,
              color: text
            }}>{detail.expense_no}</div>
                <span style={{
              fontSize: 11,
              fontWeight: 700,
              padding: '3px 10px',
              borderRadius: 12,
              color: cfg.color,
              background: `${cfg.color}20`
            }}>
                  {statusLabel(detail.status)}
                </span>
              </div>
              <div style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '10px',
            fontSize: 13
          }}>
                {[[t('mob.biz.expense_type', '费用类型'), expTypeLabel(detail.expense_type)], [t('mob.biz.currency', '币种'), detail.currency_code], [t('mob.biz.amount', '金额'), `${detail.currency_code} ${fmt(detail.amount_original)}`], [t('mob.biz.expense_date', '费用日期'), detail.expense_date ?? '—'], [t('mob.biz.company', '公司'), detail.company_name], [t('mob.biz.requester', '申请人'), detail.requester_name ?? '—']].map(([k, v]) => <div key={k}>
                    <div style={{
                color: sub,
                fontSize: 11,
                marginBottom: 2
              }}>{k}</div>
                    <div style={{
                fontWeight: 600,
                color: text
              }}>{v}</div>
                  </div>)}
              </div>
              {detail.description && <div style={{
            marginTop: 12,
            paddingTop: 12,
            borderTop: `1px solid ${border}`,
            fontSize: 13,
            color: text
          }}>
                  {detail.description}
                </div>}
              {normalizeAttachments(detail.attachment_urls).length > 0 && <div style={{
            marginTop: 12,
            paddingTop: 12,
            borderTop: `1px solid ${border}`
          }}>
                  <div style={{
              color: sub,
              fontSize: 11,
              marginBottom: 8
            }}>{t('mob.biz.expense_voucher', '费用凭证')}</div>
                  <AttachmentUploader
                    value={normalizeAttachments(detail.attachment_urls)}
                    onChange={() => undefined}
                    readOnly
                    label={t('mob.biz.expense_voucher', '费用凭证')}
                  />
                </div>}
            </div>

            {detail.status === 'DRAFT' && <button onClick={() => void submitApproval(detail.id)} style={{
          width: '100%',
          padding: '13px',
          borderRadius: 12,
          border: 'none',
          background: 'var(--color-accent)',
          color: 'var(--bg-card)',
          fontWeight: 700,
          fontSize: 15,
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          marginBottom: 12
        }}>
                <Send size={16} /> {t('mob.biz.submit_approval', '提交审批')}
              </button>}

            {/* 关联报销 */}
            {canReadReimbursements && detail.reimbursements && detail.reimbursements.length > 0 && <div style={{
          background: card,
          borderRadius: 14,
          padding: 16
        }}>
                <div style={{
            fontWeight: 700,
            fontSize: 14,
            color: text,
            marginBottom: 10
          }}>{t('mob.biz.related_reimbursement', '关联报销')}</div>
                {detail.reimbursements.map(r => {
            const rCfg = STATUS_CFG[r.status] ?? STATUS_CFG.PENDING_APPROVAL;
            const rStatus = STATUS_CFG[r.status] ? r.status : 'PENDING_APPROVAL';
            return <div key={r.id} style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '8px 0',
              borderBottom: `1px solid ${border}`
            }}>
                      <span style={{
                fontSize: 13,
                color: text
              }}>{r.reimb_no}</span>
                      <span style={{
                fontSize: 11,
                fontWeight: 700,
                color: rCfg.color
              }}>{statusLabel(rStatus)}</span>
                    </div>;
          })}
              </div>}
          </> : <div style={{
        color: sub,
        textAlign: 'center',
        paddingTop: 60
      }}>{t('mob.biz.record_not_found', '记录不存在')}</div>}
      </div>;
  }

  // ── 主视图 ───────────────────────────────────────────────────────────────

  return <div onChangeCapture={() => { if (tab === 'create') setEdited(true); }} style={{
    background: bg,
    minHeight: '100vh',
    padding: '16px 16px 32px'
  }}>
      <FinanceUpgrade busy={saving || tab === 'create' || edited || form.attachmentUrls.length > 0} />
      {/* 顶部 */}
      <div style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 20
    }}>
        <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10
      }}>
          <button onClick={() => router.back()} style={{
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          color: sub
        }}>
            <ChevronLeft size={24} />
          </button>
          <span style={{
          fontWeight: 800,
          fontSize: 18,
          color: text
        }}>{t('mob.biz.expense_request', '费用申请')}</span>
        </div>
        <button onClick={() => { setLoading(true); void loadList(); }} disabled={loading} style={{
        background: 'none',
        border: 'none',
        cursor: 'pointer',
        color: sub
      }}>
          <RefreshCw size={18} style={{
          animation: loading ? 'spin 1s linear infinite' : 'none'
        }} />
        </button>
      </div>

      {/* Tab */}
      <div style={{
      display: 'flex',
      background: isDark ? 'var(--gray-700)' : 'var(--slate-200)',
      borderRadius: 10,
      padding: 3,
      marginBottom: 20
    }}>
        {(['list', 'create'] as Tab[]).map(tabKey => <button key={tabKey} onClick={() => setTab(tabKey)} style={{
        flex: 1,
        padding: '8px 0',
        borderRadius: 8,
        border: 'none',
        cursor: 'pointer',
        fontSize: 13,
        fontWeight: 600,
        background: tab === tabKey ? isDark ? 'var(--gray-800)' : 'var(--bg-card)' : 'transparent',
        color: tab === tabKey ? text : sub,
        boxShadow: tab === tabKey ? '0 1px 4px var(--overlay-black-10)' : 'none'
      }}>
            {tabKey === 'list' ? t('mob.biz.my_requests', '我的申请') : t('mob.biz.new_create', '+ 新建')}
          </button>)}
      </div>

      {/* 列表 Tab */}
      {tab === 'list' && <>
          {error && <div style={{
        color: 'var(--status-danger)',
        fontSize: 13,
        marginBottom: 12
      }}>{error}</div>}
          {loading ? <div style={{
        textAlign: 'center',
        color: sub,
        paddingTop: 60
      }}>{t('mob.biz.loading_dots', '加载中...')}</div> : records.length === 0 ? <div style={{
        textAlign: 'center',
        color: sub,
        paddingTop: 60
      }}>
              <Receipt size={40} style={{
          opacity: 0.3,
          marginBottom: 10
        }} />
              <div>{t('mob.biz.no_expense_request', '暂无费用申请')}</div>
              <div style={{
          fontSize: 12,
          marginTop: 4
        }}>{t('mob.biz.tap_new_to_create', '点击"新建"发起申请')}</div>
            </div> : records.map(item => {
        const cfg = STATUS_CFG[item.status] ?? STATUS_CFG.DRAFT;
        return <div key={item.id} onClick={() => { setDetail(null); setDetailLoading(true); setSelectedId(item.id); }} style={{
          background: card,
          borderRadius: 14,
          padding: 16,
          marginBottom: 10,
          cursor: 'pointer'
        }}>
                  <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            marginBottom: 8
          }}>
                    <div style={{
              fontWeight: 700,
              fontSize: 14,
              color: text
            }}>{item.expense_no}</div>
                    <span style={{
              fontSize: 11,
              fontWeight: 700,
              color: cfg.color,
              padding: '2px 8px',
              borderRadius: 10,
              background: `${cfg.color}18`
            }}>{statusLabel(item.status)}</span>
                  </div>
                  <div className={u.flexBetween}>
                    <div>
                      <div style={{
                fontSize: 12,
                color: sub
              }}>
                        {expTypeLabel(item.expense_type)}
                        {item.expense_date ? ` · ${item.expense_date}` : ''}
                      </div>
                      {item.description && <div style={{
                fontSize: 11,
                color: sub,
                marginTop: 2,
                maxWidth: 180,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}>{item.description}</div>}
                    </div>
                    <div style={{
              fontWeight: 800,
              fontSize: 16,
              color: text
            }}>{item.currency_code} {fmt(item.amount_original)}</div>
                  </div>
                </div>;
      })}
        </>}

      {/* 创建 Tab */}
      {tab === 'create' && <div style={{
      background: card,
      borderRadius: 14,
      padding: 20
    }}>
          <div style={{
        fontWeight: 700,
        fontSize: 15,
        color: text,
        marginBottom: 18
      }}>{t('mob.biz.new_expense_request', '新建费用申请')}</div>

          <div className={u.mb14}>
            <div style={{ fontSize: 12, color: sub, marginBottom: 6 }}>{t('mob.biz.company_required', '公司 *')}</div>
            <select value={form.companyCode} onChange={e => setForm(f => ({ ...f, companyCode: e.target.value }))} style={{
              width: '100%', padding: '10px 12px', borderRadius: 10,
              border: `1.5px solid ${border}`, background: card, color: text, fontSize: 14,
            }}>
              <option value="">{companyOpts.length ? t('mob.biz.select_company_dash', '— 请选择公司 —') : t('mob.biz.no_company_contact_admin', '（无可选公司，请联系管理员）')}</option>
              {companyOpts.map(o => <option key={o.value} value={o.value}>{o.label}（{o.value}）</option>)}
            </select>
          </div>

          <div className={u.mb14}>
            <div style={{
          fontSize: 12,
          color: sub,
          marginBottom: 6
        }}>{t('mob.biz.expense_type_required', '费用类型 *')}</div>
            <select value={form.expenseType} onChange={e => setForm(f => ({
          ...f,
          expenseType: e.target.value
        }))} style={{
          width: '100%',
          padding: '10px 12px',
          borderRadius: 10,
          border: `1.5px solid ${border}`,
          background: card,
          color: text,
          fontSize: 14
        }}>
              {expTypeOpts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>

          <div className={u.mb14}>
            <div style={{
          fontSize: 12,
          color: sub,
          marginBottom: 6
        }}>{t('mob.biz.currency', '币种')}</div>
            <select value={form.currencyCode} onChange={e => setForm(f => ({
          ...f,
          currencyCode: e.target.value
        }))} style={{
          width: '100%',
          padding: '10px 12px',
          borderRadius: 10,
          border: `1.5px solid ${border}`,
          background: card,
          color: text,
          fontSize: 14
        }}>
              {currencyOpts.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </div>

          {[{
        label: t('mob.biz.amount_required', '金额 *'),
        key: 'amountOriginal' as const,
        type: 'number',
        placeholder: '0.00'
      }, {
        label: t('mob.biz.expense_date', '费用日期'),
        key: 'expenseDate' as const,
        type: 'date',
        placeholder: ''
      }].map(({
        label,
        key,
        type,
        placeholder
      }) => <div key={key} className={u.mb14}>
              <div style={{
          fontSize: 12,
          color: sub,
          marginBottom: 6
        }}>{label}</div>
              {inp(key, type, placeholder)}
            </div>)}

          <div className={u.mb20}>
            <div style={{
          fontSize: 12,
          color: sub,
          marginBottom: 6
        }}>{t('mob.biz.expense_desc', '费用说明')}</div>
            <textarea value={form.description} onChange={e => setForm(f => ({
          ...f,
          description: e.target.value
        }))} rows={3} placeholder={t('mob.biz.expense_desc_placeholder', '请描述费用用途...')} style={{
          width: '100%',
          padding: '10px 12px',
          borderRadius: 10,
          border: `1.5px solid ${border}`,
          background: card,
          color: text,
          fontSize: 14,
          resize: 'none',
          boxSizing: 'border-box'
        }} />
          </div>

          <div className={u.mb20}>
            <div style={{
          fontSize: 12,
          color: sub,
          marginBottom: 6
        }}>{t('mob.biz.expense_voucher', '费用凭证')}</div>
            <div style={{
          padding: 10,
          borderRadius: 12,
          border: `1.5px solid ${border}`,
          background: isDark ? 'var(--gray-900)' : 'var(--slate-50)'
        }}>
              <AttachmentUploader
                value={form.attachmentUrls}
                onChange={urls => setForm(f => ({ ...f, attachmentUrls: urls }))}
                label={t('mob.biz.upload_voucher_label', '上传发票/小票/付款截图（可多选）')}
              />
            </div>
            <div style={{
          fontSize: 11,
          color: sub,
          marginTop: 6,
          lineHeight: 1.45
        }}>{t('mob.biz.voucher_hint', '支持 PDF、图片，多张凭证会随费用申请一并提交审批。')}</div>
          </div>

          {saveErr && <div style={{
        color: 'var(--status-danger)',
        fontSize: 13,
        marginBottom: 12
      }}>{saveErr}</div>}

          <button onClick={() => void createExpense()} disabled={saving} style={{
        width: '100%',
        padding: '13px',
        borderRadius: 12,
        border: 'none',
        background: 'var(--color-accent)',
        color: 'var(--bg-card)',
        fontWeight: 700,
        fontSize: 15,
        cursor: 'pointer'
      }}>
            {saving ? t('mob.biz.creating', '创建中...') : t('mob.biz.create_draft', '创建草稿')}
          </button>
          <div style={{
        fontSize: 12,
        color: sub,
        textAlign: 'center',
        marginTop: 8
      }}>{t('mob.biz.create_then_submit_hint', '创建后可在「我的申请」中提交审批')}</div>
        </div>}
    </div>;
}
