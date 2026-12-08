'use client';

import { Suspense, useState, useEffect, useCallback, useId } from 'react';
import { useSearchParams } from 'next/navigation';
import { TrendingUp, Clock, CheckCircle, Search, RefreshCw, AlertTriangle, ChevronLeft, ChevronRight, Filter, Plus, X, AlertCircle, Ban, Receipt } from 'lucide-react';
import { formatMasterData } from '@/lib/business-display';
import PageHeader from '@/components/PageHeader';
import { StatusBadge, LoadingSkeleton, ModalV2, DrawerV2, Panel } from '@/components/design-system';
import { usePermission } from '@/hooks/usePermission'; // G23-A 子 menu 分流
import s from "@/components/ui/admin-ui.module.css";
import { DictSelect } from '@/components/shared-selectors/DictSelect';
import { CompanySelector, CustomerSelector, CashAccountSelector } from '@/components/shared-selectors/MasterDataSelectors';
import { useLanguage } from '@/contexts/LanguageContext';
import { invalidateCashAccountLookups } from '@/lib/request-cache';

import {
  primaryActionButton, secondaryActionButton, modalMask, modalPanel, inputField, formLabel,
  // g200a 模板 token(2026-06-19)
  MONO_FONT, actionPill, moneyCell, drawerHeroBox,
  detailInfoBox, recordRow, inlineAlert, actionGroupBox,
  inlineBadge, pillBadge,
  searchToolbar, toolbarFilterPill, toolbarSearchInput,
  tableContainer, tableHeaderCell, tableBodyCell, tablePagination,
  tabBar, tabItem, kpiCard,
} from '@/components/design-system/cockpit-styles';
// ── 类型 ─────────────────────────────────────────────────────────────────────
import u from "@/styles/uix-utils.module.css";
import { currencySymbol, formatMoneyWithCode } from '@/lib/currency';
import { companyDisplayName } from '@/lib/company-display';
import FlockDeliveryLookup from './FlockDeliveryLookup';
import FlockArCurrencyPolicies from './FlockArCurrencyPolicies';
import { documentIdPattern } from '@/components/breeding/flock-lifecycle-workspace';
import styles from './ArWorkbench.module.css';
import { AR_DETAIL_LAYER, AR_DIALOG_LAYER } from './overlay-layers';
interface ArInvoice {
  id: string;
  ar_no: string;
  source_type: string;
  source_no: string | null;
  company_code: string;
  company_name: string | null;
  project_code: string | null;
  customer_code: string | null;
  customer_name: string;
  invoice_no: string | null;
  invoice_date: string | null;
  due_date: string | null;
  currency_code: string;
  base_currency?: string;
  amount_base?: string;
  balance_amount_base?: string;
  exchange_rate?: string;
  flock_fx_quote_id?: string;
  amount_original: string;
  received_amount_original: string;
  balance_amount_original: string;
  status: string;
  collection_status: string;
  aging_bucket?: string;
  remark: string | null;
  created_at: string;
}
interface ArAllocation {
  id: string;
  receipt_no: string;
  receipt_id: string;
  allocated_amount_original: string;
  allocated_amount_base?: string;
  receipt_amount_base?: string;
  fx_difference?: string | null;
  currency_code: string;
  receipt_date: string;
  receipt_method: string | null;
  bank_ref: string | null;
  receipt_status: string;
}
interface ArInvoiceDetail extends ArInvoice {
  allocations: ArAllocation[];
}
interface ArReceipt {
  id: string;
  receipt_no: string;
  company_code: string;
  company_name: string | null;
  customer_code: string | null;
  customer_name: string;
  receipt_date: string;
  currency_code: string;
  amount_original: string;
  receipt_method: string | null;
  bank_ref: string | null;
  status: string;
}
interface ArSummary {
  source: string;
  total_invoices: number;
  open_invoices: number;
  partial_invoices: number;
  received_invoices: number;
  overdue_invoices: number;
  total_amount_original: string;
  received_amount_original: string;
  balance_amount_original: string;
  overdue_balance: string;
  byCurrency: {
    currency_code: string;
    amount: string;
    received?: string;
    balance: string;
    count: number | string;
  }[];
  byStatus: {
    status: string;
    count: number;
    amount: string;
  }[];
  topCustomers: {
    customer_code: string;
    customer_name: string;
    balance: string;
    count: number;
  }[];
  asOf: string;
}

// ── 工具函数 ──────────────────────────────────────────────────────────────────

function getToken() {
  if (typeof window === 'undefined') return '';
  return sessionStorage.getItem('phoenix_token') || localStorage.getItem('phoenix_token') || '';
}
async function apiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...opts,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      'Content-Type': 'application/json',
      ...opts?.headers
    }
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error((body as any)?.message ?? `HTTP ${res.status}`), { status: res.status });
  return body as T;
}
function fmtMoney(val: string | number | null | undefined, currency = 'CNY') {
  const n = Number(val ?? 0);
  const sym = currencySymbol(currency);
  return `${sym}${n.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function fmtDate(s: string | null | undefined) {
  return s ? s.slice(0, 10) : '—';
}
function isOverdue(due: string | null | undefined, status: string) {
  if (!due || ['RECEIVED', 'CANCELLED', 'WRITTEN_OFF'].includes(status)) return false;
  return new Date(due) < new Date();
}

// ── 账龄/来源 辅助组件（无背景色，仅文字色或 opacity tint）──────────────────

const AGING_MAP: Record<string, {
  label: string;
  colorClass: string;
}> = {
  NOT_DUE: {
    label: '未到期',
    colorClass: 'text-emerald-600 dark:text-emerald-400'
  },
  '0_30': {
    label: '逾期≤30天',
    colorClass: 'text-warning'
  },
  '31_60': {
    label: '逾期31-60',
    colorClass: 'text-orange-600 dark:text-orange-400'
  },
  '61_90': {
    label: '逾期61-90',
    colorClass: 'text-danger'
  },
  '90_PLUS': {
    label: '逾期>90天',
    colorClass: 'text-red-800 dark:text-red-300'
  }
};
const SOURCE_MAP: Record<string, {
  label: string;
  colorClass: string;
}> = {
  MANUAL: {
    label: '手工',
    colorClass: 'text-emerald-700 dark:text-emerald-300'
  },
  SALES_ORDER: {
    label: '销售订单',
    colorClass: 'text-blue-700 dark:text-blue-300'
  },
  CONTRACT: {
    label: '合同',
    colorClass: 'text-violet-700 dark:text-violet-300'
  },
  OPENING: {
    label: '期初',
    colorClass: 'text-text-muted'
  }
};
function AgingBadge({
  bucket
}: {
  bucket?: string;
}) {
  const { t } = useLanguage();
  const cfg = bucket ? AGING_MAP[bucket] : undefined;
  if (!bucket || !cfg || bucket === 'NOT_DUE') return null;
  return <span className={`text-[10px] font-bold ml-1 ${cfg.colorClass}`}>
      [{t(`fin2.ar.aging_${bucket.toLowerCase()}`, cfg.label)}]
    </span>;
}
function flockDeliveryId(invoice: ArInvoice) {
  const id = invoice.source_no;
  return invoice.source_type === 'MANUAL' && id && documentIdPattern.test(id)
    && invoice.ar_no === 'AR-FLOCK-' + id.toLowerCase() ? id : null;
}

function SourceBadge({ invoice }: { invoice: ArInvoice }) {
  const { t } = useLanguage();
  const type = invoice.source_type;
  if (flockDeliveryId(invoice)) return <span>{t('fin2.ar.source_flock_delivery')}</span>;
  const cfg = SOURCE_MAP[type] ?? {
    label: type,
    colorClass: 'text-text-muted'
  };
  // 用 opacity-based background tint
  return <span className={`inline-block text-[10px] font-bold px-1.5 py-0.5 rounded-md whitespace-nowrap
      bg-current/[0.08] ${cfg.colorClass}`}>
      {SOURCE_MAP[type] ? t(`fin2.ar.source_${type.toLowerCase()}`, cfg.label) : cfg.label}
    </span>;
}

// ── KPI Card ──────────────────────────────────────────────────────────────────

function KpiCard({
  label,
  value,
  sub,
  icon: Icon,
  color,
  loading
}: {
  label: string;
  value: string;
  sub?: string;
  icon: React.ElementType;
  color: string;
  loading: boolean;
}) {
  return <div style={kpiCard}>
      <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 8
    }}>
        <Icon size={14} color={color} />
        <span style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 500 }}>{label}</span>
      </div>
      <div style={{
      fontSize: 22,
      fontWeight: 800,
      color: 'var(--text-primary)',
      lineHeight: 1.2,
      marginTop: 2,
    }}>{loading ? '…' : value}</div>
      {sub && !loading && <div style={{
      fontSize: 11,
      color: 'var(--text-secondary)',
      marginTop: 'auto',
    }}>{sub}</div>}
    </div>;
}

// ── Modal 通用 input className ────────────────────────────────────────────────

// ── 创建 AR Modal ─────────────────────────────────────────────────────────────

function CreateArModal({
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
    customerCode: '',
    customerName: '',
    currencyCode: 'CNY',
    amountOriginal: '',
    invoiceNo: '',
    invoiceDate: '',
    dueDate: '',
    remark: ''
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const set = (k: string, v: string) => setForm(f => ({
    ...f,
    [k]: v
  }));
  const handleSubmit = async () => {
    if (!form.companyCode.trim()) {
      setErr(t('fin2.ar.err_select_company', '请选择公司'));
      return;
    }
    if (!form.customerName.trim()) {
      setErr(t('fin2.ar.err_select_customer', '请选择客户'));
      return;
    }
    if (!form.amountOriginal || Number(form.amountOriginal) <= 0) {
      setErr(t('fin2.ar.err_valid_amount', '请填写有效的发票金额'));
      return;
    }
    setSaving(true);
    setErr('');
    try {
      await apiFetch('/api/v2/finance/ar/invoices', {
        method: 'POST',
        body: JSON.stringify({
          companyCode: form.companyCode.trim(),
          companyName: form.companyName.trim() || undefined,
          customerCode: form.customerCode.trim() || undefined,
          customerName: form.customerName.trim(),
          currencyCode: form.currencyCode,
          amountOriginal: Number(form.amountOriginal),
          invoiceNo: form.invoiceNo.trim() || undefined,
          invoiceDate: form.invoiceDate || undefined,
          dueDate: form.dueDate || undefined,
          remark: form.remark.trim() || undefined
        })
      });
      onCreated();
      onClose();
    } catch (e: any) {
      setErr(e.message ?? t('fin2.common.create_failed', '创建失败'));
    } finally {
      setSaving(false);
    }
  };
  return <div style={modalMask} onClick={onClose}>
      <div style={modalPanel(480)} onClick={e => e.stopPropagation()}>
        <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 20
      }}>
          <div className="text-text" style={{
          fontWeight: 700,
          fontSize: 16
        }}>{t('fin2.ar.create_title', '新建应收发票')}</div>
          <button onClick={onClose} className="bg-transparent border-0 cursor-pointer p-0">
            <X size={18} className="text-text-dim" />
          </button>
        </div>
        <div style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12
      }}>
          <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 10
        }}>
            <div>
              <label style={formLabel}>
                {t('fin2.common.company', '公司')} <span className="text-red-500">*</span>
              </label>
              {/* G4-A：从 org_units(COMPANY) 主数据加载，DataScope 自动过滤 */}
              <CompanySelector value={form.companyCode} onChange={v => set('companyCode', v)} onPick={o => set('companyName', o?.label ?? '')} />
            </div>
            <div>
              <label style={formLabel}>{t('fin2.ar.currency', '货币')}</label>
              {/* G4-A：货币枚举来自 sys_dict(SYS_CURRENCY) */}
              <DictSelect dictType="SYS_CURRENCY" value={form.currencyCode} onChange={v => set('currencyCode', v)} allowEmpty={false} />
            </div>
          </div>
          <div>
            <label style={formLabel}>
              {t('fin2.common.customer', '客户')} <span className="text-red-500">*</span>
            </label>
            {/* G4-A：从客户主数据(仅ACTIVE)选择，自动带出名称 */}
            <CustomerSelector value={form.customerCode} onChange={v => set('customerCode', v)} onPick={o => set('customerName', o?.raw?.name ?? o?.label ?? '')} />
          </div>
          <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 10
        }}>
            <div>
              <label style={formLabel}>
                {t('fin2.ar.invoice_amount', '发票金额')} <span className="text-red-500">*</span>
              </label>
              <input style={inputField} type="number" min="0" step="0.01" value={form.amountOriginal} onChange={e => set('amountOriginal', e.target.value)} placeholder="0.00" />
            </div>
            <div>
              <label style={formLabel}>{t('fin2.ar.invoice_no', '发票号')}</label>
              <input style={inputField} value={form.invoiceNo} onChange={e => set('invoiceNo', e.target.value)} placeholder={t('fin2.common.optional', '可选')} />
            </div>
          </div>
          <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 10
        }}>
            <div>
              <label style={formLabel}>{t('fin2.ar.invoice_date', '发票日期')}</label>
              <input style={inputField} type="date" value={form.invoiceDate} onChange={e => set('invoiceDate', e.target.value)} />
            </div>
            <div>
              <label style={formLabel}>{t('fin2.ar.due_date', '到期日')}</label>
              <input style={inputField} type="date" value={form.dueDate} onChange={e => set('dueDate', e.target.value)} />
            </div>
          </div>
          <div>
            <label style={formLabel}>{t('fin2.common.remark', '备注')}</label>
            <textarea style={{ ...inputField, resize: 'none',
            height: 56 }} value={form.remark} onChange={e => set('remark', e.target.value)} />
          </div>
          {err && <div className="bg-danger/10 border border-danger/20 rounded-xl px-4 py-3 text-sm text-danger flex items-center gap-2">
              <AlertCircle size={13} /> {err}
            </div>}
          <div style={{
          display: 'flex',
          gap: 10,
          justifyContent: 'flex-end'
        }}>
            <button onClick={onClose} style={secondaryActionButton}>
              {t('fin2.common.cancel', '取消')}
            </button>
            <button onClick={handleSubmit} disabled={saving} style={{ ...primaryActionButton, ...(saving ? { opacity: 0.6, cursor: 'not-allowed' } : {}) }}>
              {saving ? t('fin2.common.creating', '创建中…') : t('fin2.ar.confirm_create', '确认创建')}
            </button>
          </div>
        </div>
      </div>
    </div>;
}

// ── 创建收款 Modal ─────────────────────────────────────────────────────────────

function flockPaymentStorage(invoice: ArInvoice | null | undefined, owner: string) {
  return invoice?.ar_no.startsWith('AR-FLOCK-') && owner
    ? 'phoenix:farm:receipt:' + owner + ':' + String(invoice.id) : '';
}

function CreateReceiptModal({
  selectedAr,
  onClose,
  onCreated,
  refreshKey
}: {
  selectedAr?: ArInvoice | null;
  onClose: () => void;
  onCreated: () => void;
  refreshKey?: number;
}) {
  const { t } = useLanguage();
  const { user } = usePermission('MENU_FIN2_AR');
  const owner = String(user.userId ?? user.username ?? '');
  const dedicated = Boolean(selectedAr?.ar_no.startsWith('AR-FLOCK-'));
  const foreignFlockReceipt = dedicated && Boolean(selectedAr?.flock_fx_quote_id);
  const paymentStorage = flockPaymentStorage(selectedAr,owner);
  const [pendingBody,setPendingBody] = useState(() => typeof window!=='undefined' && paymentStorage
    ? sessionStorage.getItem(paymentStorage) ?? '' : '');

  const [form, setForm] = useState({
    companyCode: selectedAr?.company_code ?? '',
    companyName: selectedAr?.company_name ?? '',
    customerName: selectedAr?.customer_name ?? '',
    customerCode: selectedAr?.customer_code ?? '',
    currencyCode: selectedAr?.currency_code ?? 'CNY',
    amountOriginal: selectedAr ? selectedAr.balance_amount_original : '',
    receiptDate: new Date().toISOString().slice(0, 10),
    receiptMethod: '',
    receivedAccountCode: '',
    bankRef: '',
    remark: ''
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [preparedFx, setPreparedFx] = useState<{ id: string; rate: string; base: string }>();
  const fieldId = useId();
  const receiptCompany = selectedAr?.company_code ?? form.companyCode;
  const receiptCurrency = selectedAr?.currency_code ?? form.currencyCode;
  const receiptCustomerCode = selectedAr ? selectedAr.customer_code ?? '' : form.customerCode;
  const receiptCustomerName = selectedAr?.customer_name ?? form.customerName;
  const set = (k: string, v: string) => setForm(f => ({
    ...f,
    [k]: v
  }));
  const handleSubmit = async (confirmFx = false) => {
    if (saving) return;
    if (!pendingBody) {
      if (!receiptCompany.trim()) {
        setErr(t('fin2.ar.err_select_company', '请选择公司'));
        return;
      }
      if (!receiptCustomerName.trim()) {
        setErr(t('fin2.ar.err_select_customer', '请选择客户'));
        return;
      }
      if (!form.receiptDate) {
        setErr(t('fin2.ar.err_select_receipt_date', '请选择收款日期'));
        return;
      }
      if (!form.amountOriginal || Number(form.amountOriginal) <= 0) {
        setErr(t('fin2.ar.err_valid_receipt_amount', '请填写有效收款金额'));
        return;
      }
      if (selectedAr && Number(form.amountOriginal) > Number(selectedAr.balance_amount_original)) {
        setErr(t('flockCash.amountExceedsOutstanding'));
        return;
      }
      if (!form.receivedAccountCode.trim()) {
        setErr(t('fin2.ar.err_select_receipt_account', '请选择收款账户'));
        return;
      }
      if (foreignFlockReceipt && !form.bankRef.trim()) {
        setErr(t('flockFx.paymentReferenceRequired'));
        return;
      }
    }
    setSaving(true);
    setErr('');
    let recoveredReceipt = false;
    try {
      const body = pendingBody || JSON.stringify({
        companyCode: receiptCompany.trim(),
        companyName: (selectedAr ? selectedAr.company_name ?? '' : form.companyName).trim() || undefined,
        customerName: receiptCustomerName.trim(),
        customerCode: receiptCustomerCode.trim() || undefined,
        currencyCode: receiptCurrency,
        amountOriginal: Number(form.amountOriginal),
        ...(dedicated ? { flockInvoiceId:String(selectedAr?.id), paymentKey:crypto.randomUUID(),
          ...(foreignFlockReceipt ? {} : { baseCurrency:receiptCurrency, exchangeRate:1 }) } : {}),
        receiptDate: form.receiptDate,
        receiptMethod: form.receiptMethod || undefined,
        receivedAccountCode: form.receivedAccountCode || undefined,
        bankRef: form.bankRef.trim() || undefined,
        remark: form.remark.trim() || undefined,
      });
      if (dedicated) {
        if (!paymentStorage) throw new Error(t('flockCash.captureError'));
        if (!pendingBody) { sessionStorage.setItem(paymentStorage,body); setPendingBody(body); }
      }
      const receipt = await apiFetch<{id:string|number;status?:string;exchange_rate:string;amount_base:string}>('/api/v2/finance/ar/receipts',{method:'POST',body});
      recoveredReceipt = Boolean(receipt?.id);
      if (dedicated && receipt?.status === 'CANCELLED') {
        if (paymentStorage) sessionStorage.removeItem(paymentStorage);
        setPendingBody('');
        setErr(t('flockCash.paymentCancelled'));
        return;
      }
      if (foreignFlockReceipt && receipt?.status === 'DRAFT'
        && (!confirmFx || preparedFx?.id !== String(receipt.id) || preparedFx.rate !== receipt.exchange_rate)) {
        setPreparedFx({ id: String(receipt.id), rate: receipt.exchange_rate, base: receipt.amount_base });
        return;
      }
      // confirm 才会进入资金账户流水/余额更新路径；有指定 AR 时同时核销到发票。
      if (receipt?.id) {
        await apiFetch(`/api/v2/finance/ar/receipts/${receipt.id}/confirm`, {
          method: 'POST',
          body: JSON.stringify(selectedAr ? {
            allocations: [{
              arInvoiceId: String(selectedAr.id),
              allocatedAmountOriginal: Number(JSON.parse(body).amountOriginal)
            }]
          } : {
            allocations: []
          })
        });
      }
      if (dedicated && !receipt?.id) throw new Error(t('flockCash.captureError'));
      if (paymentStorage) sessionStorage.removeItem(paymentStorage);
      setPendingBody('');
      invalidateCashAccountLookups();
      onCreated();
      onClose();
    } catch (e: any) {
      if (foreignFlockReceipt && !recoveredReceipt && !pendingBody && (e.status === 400 || e.status === 409)) {
        if (paymentStorage) sessionStorage.removeItem(paymentStorage);
        setPendingBody('');
      }
      setErr(e.message ?? t('fin2.common.create_failed', '创建失败'));
    } finally {
      setSaving(false);
    }
  };
  const cancelPending = async () => {
    if (!pendingBody || !paymentStorage || saving) return;
    setSaving(true);
    setErr('');
    try {
      const receipt=await apiFetch<{id:string|number;status?:string}>('/api/v2/finance/ar/receipts',{method:'POST',body:pendingBody});
      if (!receipt?.id) throw new Error(t('flockCash.captureError'));
      if (receipt.status !== 'CANCELLED') {
        await apiFetch('/api/v2/finance/ar/receipts/' + encodeURIComponent(String(receipt.id)) + '/cancel',{method:'POST',body:'{}'});
      }
      sessionStorage.removeItem(paymentStorage);
      setPendingBody('');
      setPreparedFx(undefined);
    } catch (failure) {
      setErr(failure instanceof Error ? failure.message : t('flockCash.captureError'));
    } finally { setSaving(false); }
  };
  if (pendingBody) return <ModalV2 open title={t('flockCash.pendingPayment')} zIndex={AR_DIALOG_LAYER} onClose={onClose} closeDisabled={saving}
    footer={<>
      <button type="button" disabled={saving} onClick={() => void cancelPending()}>{t('flockCash.cancelPending')}</button>
      <button type="button" disabled={saving} onClick={() => void handleSubmit(Boolean(preparedFx))}>
        {preparedFx ? t('fin2.ar.confirm_receipt', '确认收款') : t('flockCash.retryPayment')}
      </button>
    </>}>
    {preparedFx ? <p>{t('flockFx.quote')} · 1 LAK = {preparedFx.rate} CNY · {t('flockFx.cashBase')} {fmtMoney(preparedFx.base)}</p>
      : <p>{t('flockCash.pendingExplanation')}</p>}{err && <p role="alert">{err}</p>}
  </ModalV2>;
  const title = selectedAr
    ? `${t('fin2.ar.receipt_for', '录入收款')} — ${selectedAr.ar_no}`
    : t('fin2.ar.new_receipt', '新建收款');
  return <ModalV2 open title={title} width={500} zIndex={AR_DIALOG_LAYER} onClose={onClose} closeDisabled={saving}>
        {selectedAr && <dl className={styles.receiptIdentity}>
          <div><dt>{t('fin2.common.company', '公司')}</dt><dd>{companyDisplayName(selectedAr.company_name, receiptCompany)}</dd></div>
          <div><dt>{t('fin2.common.customer', '客户')}</dt><dd>{receiptCustomerName}</dd></div>
          <div><dt>{t('flockCash.receiptCurrency')}</dt><dd>{receiptCurrency}</dd></div>
          <div><dt>{t('fin2.ar.kpi_balance', '待收余额')}</dt><dd>{formatMoneyWithCode(selectedAr.balance_amount_original, receiptCurrency)}</dd></div>
          {selectedAr.due_date && <div><dt>{t('fin2.ar.due', '到期')}</dt><dd>{fmtDate(selectedAr.due_date)}</dd></div>}
        </dl>}
        <div style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12
      }}>
          {!selectedAr && <><div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 10
        }}>
            <div>
              <label style={formLabel}>{t('fin2.common.company', '公司')} *</label>
              {/* G4-A：公司主数据，DataScope 自动过滤 */}
              <CompanySelector value={form.companyCode} onChange={v => setForm(f => ({ ...f, companyCode: v, receivedAccountCode: '' }))} onPick={o => set('companyName', o?.label ?? '')} />
            </div>
            <div>
              <label style={formLabel}>{t('fin2.ar.currency', '货币')}</label>
              <DictSelect dictType="SYS_CURRENCY" value={form.currencyCode} onChange={v => setForm(previous => ({
                ...previous, currencyCode: v, receivedAccountCode: '',
              }))} allowEmpty={false} />
            </div>
          </div>
          <div>
            <label style={formLabel}>{t('fin2.common.customer', '客户')} *</label>
            {/* G4-A：客户主数据，自动带出名称 */}
            <CustomerSelector value={form.customerCode} onChange={v => set('customerCode', v)} onPick={o => set('customerName', o?.raw?.name ?? o?.label ?? '')} />
          </div></>}
          <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 10
        }}>
            <div>
              <label style={formLabel} htmlFor={fieldId + '-amount'}>{t('fin2.ar.receipt_amount', '收款金额')} *</label>
              <input id={fieldId + '-amount'} style={inputField} type="number" min="0.01" step="0.01" value={form.amountOriginal} onChange={e => set('amountOriginal', e.target.value)} />
            </div>
            <div>
              <label style={formLabel} htmlFor={fieldId + '-date'}>{t('fin2.ar.receipt_date', '收款日期')} *</label>
              <input id={fieldId + '-date'} style={inputField} type="date" value={form.receiptDate} onChange={e => set('receiptDate', e.target.value)} />
            </div>
          </div>
          <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 10
        }}>
            <div>
              <label style={formLabel}>{t('fin2.ar.receipt_method', '收款方式')}</label>
              {/* G4-A：收款方式枚举来自 sys_dict(FIN_RECEIPT_METHOD) */}
              <DictSelect dictType="FIN_RECEIPT_METHOD" value={form.receiptMethod} onChange={v => set('receiptMethod', v)} placeholder={t('fin2.ar.receipt_method_ph', '请选择收款方式')} />
            </div>
            <div>
              <label style={formLabel}>{t('fin2.ar.receipt_account', '收款账户')}</label>
              {/* G4-A：从资金账户主数据(仅ACTIVE)选择，value=account_code */}
              <CashAccountSelector value={form.receivedAccountCode} onChange={v => set('receivedAccountCode', v)} currencyCode={receiptCurrency} companyCode={receiptCompany} refreshKey={refreshKey} />
            </div>
          </div>
          <div>
            <label style={formLabel} htmlFor={fieldId + '-reference'}>{t('fin2.ar.bank_ref', '银行流水号')}</label>
            <input id={fieldId + '-reference'} style={inputField} value={form.bankRef} onChange={e => set('bankRef', e.target.value)}
              required={foreignFlockReceipt} maxLength={100}
              placeholder={foreignFlockReceipt ? t('flockFx.paymentReferenceRequired') : t('fin2.common.optional', '可选')} />
          </div>
          <div>
            <label style={formLabel}>{t('fin2.common.remark', '备注')}</label>
            <textarea style={{ ...inputField, resize: 'none',
            height: 52 }} value={form.remark} onChange={e => set('remark', e.target.value)} />
          </div>
          {selectedAr && <div className="bg-info/10 border border-blue-200 dark:border-blue-800 rounded-lg px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
              {foreignFlockReceipt ? t('flockFx.reviewCashQuote') : t('fin2.ar.auto_allocate_1', '提交后将自动核销到')}{' '}
              <strong>{selectedAr.ar_no}</strong>
            </div>}
          {err && <div className="bg-danger/10 border border-danger/20 rounded-xl px-4 py-3 text-sm text-danger flex items-center gap-2">
              <AlertCircle size={13} /> {err}
            </div>}
          <div style={{
          display: 'flex',
          gap: 10,
          justifyContent: 'flex-end'
        }}>
            <button onClick={onClose} style={secondaryActionButton}>
              {t('fin2.common.cancel', '取消')}
            </button>
            <button onClick={() => void handleSubmit()} disabled={saving} style={{ ...primaryActionButton, ...(saving ? { opacity: 0.6, cursor: 'not-allowed' } : {}) }}>
              {saving ? t('fin2.common.processing', '处理中…') : foreignFlockReceipt ? t('flockFx.reviewCashQuote') : t('fin2.ar.confirm_receipt', '确认收款')}
            </button>
          </div>
        </div>
    </ModalV2>;
}

// ── AR 详情侧抽屉 ──────────────────────────────────────────────────────────────

function ArDetailDrawer({
  invoiceId,
  onClose,
  onChanged
}: {
  invoiceId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t, lang } = useLanguage();
  const { canApprove, canEdit, user } = usePermission("MENU_FIN2_AR");
  const [detail, setDetail] = useState<ArInvoiceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailError, setDetailError] = useState(false);
  const [detailRevision, setDetailRevision] = useState(0);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [showCancel, setShowCancel] = useState(false);
  const [cancelErr, setCancelErr] = useState('');
  const [showReceipt, setShowReceipt] = useState(false);
  const [reversing, setReversing] = useState(false);
  const [reverseTarget, setReverseTarget] = useState<ArAllocation>();
  const [reverseReason, setReverseReason] = useState('');
  const [reverseError, setReverseError] = useState('');
  const [refundReference, setRefundReference] = useState('');
  const [refundDate, setRefundDate] = useState('');
  const refundEvidenceMissing = Boolean(detail?.flock_fx_quote_id) && (!refundReference.trim() || !refundDate);
  async function reverseReceipt() {
    if (!reverseTarget || !reverseReason.trim() || reversing || refundEvidenceMissing) return;
    setReversing(true);
    setReverseError('');
    try {
      await apiFetch('/api/v2/finance/ar/receipts/' + encodeURIComponent(reverseTarget.receipt_id) + '/reverse-flock',
        {method:'POST',body:JSON.stringify({reason:reverseReason.trim(),
          ...(detail?.flock_fx_quote_id ? { refundReference: refundReference.trim(), refundDate } : {})})});
      invalidateCashAccountLookups();
      setReverseTarget(undefined);
      load();
      onChanged();
    } catch (error) {
      setReverseError(error instanceof Error ? error.message : t('flockCash.reverseError'));
    } finally {
      setReversing(false);
    }
  }
  const [cashRefreshKey, setCashRefreshKey] = useState(0);
  const load = () => {
    setLoading(true);
    setDetail(null);
    setDetailError(false);
    setDetailRevision(value => value + 1);
  };
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<ArInvoiceDetail>(`/api/v2/finance/ar/invoices/${encodeURIComponent(invoiceId)}`, {
      signal: controller.signal, cache: 'no-store',
    }).then(data => {
      if (String(data.id) !== invoiceId) throw new Error('Invalid invoice response');
      if (!controller.signal.aborted) setDetail(data);
    }).catch(() => {
      if (!controller.signal.aborted) setDetailError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [invoiceId, detailRevision]);
  const handleCancel = async () => {
    setCancelling(true);
    setCancelErr('');
    try {
      await apiFetch(`/api/v2/finance/ar/invoices/${invoiceId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({
          reason: cancelReason
        })
      });
      onChanged();
      onClose();
    } catch (e: any) {
      setCancelErr(e.message ?? t('fin2.ar.cancel_failed', '取消失败'));
    } finally {
      setCancelling(false);
    }
  };
  const flockInvoice = detail?.ar_no.startsWith('AR-FLOCK-');
  const deliveryId = detail && flockDeliveryId(detail);
  const pendingStorage = flockPaymentStorage(detail,String(user.userId ?? user.username ?? ''));
  const recoverable = Boolean(typeof window!=='undefined' && pendingStorage && sessionStorage.getItem(pendingStorage));
  const canCancel = detail && !flockInvoice && !['RECEIVED', 'CANCELLED', 'WRITTEN_OFF'].includes(detail.status) && Number(detail.received_amount_original) === 0;
  return <>
    <DrawerV2 open title={t('fin2.ar.detail_title', '应收发票详情')} width={480} zIndex={AR_DETAIL_LAYER} onClose={onClose}>
        {loading && <div className="text-text-muted" style={{ textAlign: 'center', padding: 40 }}>{t('fin2.common.loading', '加载中…')}</div>}

        {detailError && <div role="alert" style={inlineAlert('danger')}>
          {t('fin2.ar.detail_load_failed')}{' '}
          <button type="button" onClick={load}>{t('fin2.ar.retry_detail')}</button>
        </div>}
        {!loading && detail && <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* 基本信息块 — token detailInfoBox */}
            <div style={detailInfoBox}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <span style={{ fontFamily: MONO_FONT, fontWeight: 700, fontSize: 13, color: 'var(--status-success)' }}>
                  {detail.ar_no}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <SourceBadge invoice={detail} />
                  <StatusBadge status={detail.status} size="sm" />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 16px', fontSize: 12 }}>
                {[[t('fin2.common.customer', '客户'), detail.customer_name], [t('fin2.common.company', '公司'), formatMasterData(detail, 'company_name', detail.company_code, lang)], [t('fin2.ar.invoice_no', '发票号'), detail.invoice_no ?? '—'], [t('fin2.ar.invoice_date', '发票日期'), fmtDate(detail.invoice_date)], [t('fin2.ar.due_date', '到期日'), fmtDate(detail.due_date)], [t('fin2.common.project', '项目'), formatMasterData(detail, 'project_name', detail.project_code, lang)], [t('fin2.common.remark', '备注'), detail.remark ?? '—']].map(([k, v]) => (
                  <div key={k}>
                    <span className="text-text-muted">{k}：</span>
                    <span className={`text-text ${u.fw500}`} data-i18n-skip="true">{v}</span>
                  </div>
                ))}
              </div>
              {deliveryId && <p>
                {t('flockCash.deliveryId')} · <code>{deliveryId}</code>{' '}
                <button type="button" onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(deliveryId);
                    setCopyStatus('copied');
                  } catch {
                    setCopyStatus('failed');
                  }
                }}>{t('breeding.lifecycleWorkspace.copyId')}</button>{' '}
                {copyStatus && <span role="status">{t(copyStatus === 'copied'
                  ? 'breeding.lifecycleWorkspace.copied' : 'breeding.lifecycleWorkspace.copyFailed')}</span>}
              </p>}
            </div>
            {detail.flock_fx_quote_id && <p>{t('flockCash.invoiceBase')} {fmtMoney(detail.amount_base, detail.base_currency)}
              {' · '}{t('flockFx.baseOutstanding')} {fmtMoney(detail.balance_amount_base, detail.base_currency)}
              {' · '}1 {detail.currency_code} = {detail.exchange_rate} {detail.base_currency}</p>}

            {/* 3 金额卡 — moneyCell + tone,放大字号 */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
              {([
                { label: t('fin2.ar.invoice_amount', '发票金额'), value: fmtMoney(detail.amount_original,          detail.currency_code), tone: 'default' as const },
                { label: t('fin2.ar.received_amount', '已收金额'), value: fmtMoney(detail.received_amount_original, detail.currency_code), tone: 'success' as const },
                { label: t('fin2.ar.balance_due', '待收余额'), value: fmtMoney(detail.balance_amount_original,  detail.currency_code), tone: (Number(detail.balance_amount_original) > 0 ? 'danger' : 'default') as 'danger' | 'default' },
              ]).map(item => (
                <div key={item.label} style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px', textAlign: 'center' }}>
                  <div className="text-text-muted" style={{ fontSize: 11, marginBottom: 4 }}>{item.label}</div>
                  <div style={{ ...moneyCell(item.tone, 'md'), display: 'block', textAlign: 'center' }}>{item.value}</div>
                </div>
              ))}
            </div>

            {/* 账龄告警 — token inlineAlert('danger') */}
            {detail.aging_bucket && detail.aging_bucket !== 'NOT_DUE' && AGING_MAP[detail.aging_bucket] && (
              <div style={inlineAlert('danger')}>
                <AlertTriangle size={13} /> {t('fin2.common.aging', '账龄')}：{AGING_MAP[detail.aging_bucket] ? t(`fin2.ar.aging_${detail.aging_bucket.toLowerCase()}`, AGING_MAP[detail.aging_bucket].label) : detail.aging_bucket}
              </div>
            )}

            {/* 收款核销记录 */}
            <div>
              <div className="text-text-muted" style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                {t('fin2.ar.receipt_records', '收款核销记录')}（{detail.allocations.length} {t('fin2.common.rows_unit', '条')}）
              </div>
              {detail.allocations.length === 0 ? (
                <div className="text-text-muted" style={{ textAlign: 'center', padding: '12px 0', fontSize: 12 }}>{t('fin2.ar.no_receipt_records', '暂无收款记录')}</div>
              ) : detail.allocations.map(a => (
                /* g200a:token recordRow('success') — 白底 + 左 3px success 色条 */
                <div key={a.id} style={recordRow('success')}>
                  <div>
                    <div style={{ fontFamily: MONO_FONT, color: 'var(--status-success)', fontWeight: 600, marginBottom: 2 }}>{a.receipt_no}</div>
                    <div className="text-text-muted" style={{ fontSize: 11 }}>
                      {fmtDate(a.receipt_date)}
                      {a.receipt_method && <span> · {a.receipt_method}</span>}
                      {a.bank_ref && <span> · {a.bank_ref}</span>}
                      <span style={{ marginLeft: 6 }}><StatusBadge status={a.receipt_status} size="sm" /></span>
                      {a.fx_difference != null && <span> · {t('flockFx.cashBase')} {fmtMoney(a.receipt_amount_base)}
                        {' · '}{t('flockFx.arRelease')} {fmtMoney(a.allocated_amount_base)}
                        {' · '}{t('flockFx.difference')} {fmtMoney(a.fx_difference)}</span>}
                    </div>
                  </div>
                  <div style={moneyCell('success', 'md')}>
                    {fmtMoney(a.allocated_amount_original, a.currency_code)}
                    {flockInvoice && canApprove && a.receipt_status==='CONFIRMED' && <button type="button" style={actionPill('danger')}
                      onClick={() => { setReverseTarget(a); setReverseReason(''); setReverseError(''); setRefundReference(''); setRefundDate(''); }}>{t('flockCash.reverse')}</button>}
                  </div>
                </div>
              ))}
            </div>

            {/* 录入收款 */}
            {(!flockInvoice || canEdit && canApprove) && (recoverable || !['RECEIVED', 'CANCELLED', 'WRITTEN_OFF'].includes(detail.status) && Number(detail.balance_amount_original) > 0) && (
              <div>
                <button type="button" disabled={showReceipt} onClick={() => setShowReceipt(true)} style={actionPill('success')}>
                  <Receipt size={11} /> {recoverable ? t('flockCash.retryPayment') : t('fin2.ar.receipt_for', '录入收款')}
                </button>
              </div>
            )}

            {/* 取消 */}
            {canCancel && (
              <div style={actionGroupBox}>
                {!showCancel ? (
                  <button onClick={() => setShowCancel(true)} style={actionPill('danger')}>
                    <Ban size={11} /> {t('fin2.ar.cancel_invoice', '取消此应收发票')}
                  </button>
                ) : (
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--status-danger)', marginBottom: 8 }}>{t('fin2.ar.confirm_cancel_invoice', '确认取消应收发票')}</div>
                    <textarea
                      value={cancelReason}
                      onChange={e => setCancelReason(e.target.value)}
                      placeholder={t('fin2.ar.cancel_reason_ph', '取消原因（可选）')}
                      style={{ ...inputField, height: 56, resize: 'none', fontFamily: 'inherit' }}
                    />
                    {cancelErr && <div style={{ fontSize: 12, color: 'var(--status-danger)', marginTop: 4 }}>{cancelErr}</div>}
                    <div style={{ display: 'flex', gap: 8, marginTop: 10, justifyContent: 'flex-end' }}>
                      <button onClick={() => { setShowCancel(false); setCancelErr(''); }} style={actionPill('default')}>{t('fin2.common.discard', '放弃')}</button>
                      <button onClick={handleCancel} disabled={cancelling} style={actionPill('danger', cancelling)}>
                        {cancelling ? t('fin2.common.processing', '处理中…') : t('fin2.ar.confirm_cancel', '确认取消')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>}
    </DrawerV2>
    <ModalV2 open={Boolean(reverseTarget)} title={t('flockCash.reverse')} zIndex={AR_DIALOG_LAYER} closeDisabled={reversing} onClose={() => setReverseTarget(undefined)}
        footer={<button type="button" style={actionPill('danger')} disabled={reversing || !reverseReason.trim() || refundEvidenceMissing}
          onClick={() => void reverseReceipt()}>{t('flockCash.reverseConfirm')}</button>}>
        <p>{reverseTarget?.receipt_no} · {reverseTarget && fmtMoney(reverseTarget.allocated_amount_original,reverseTarget.currency_code)}</p>
        <label>{t('flockCash.reverseReason')}<textarea value={reverseReason} maxLength={500}
          disabled={reversing} onChange={event=>setReverseReason(event.target.value)} style={inputField} /></label>
        {detail?.flock_fx_quote_id && <>
          <label>{t('flockFx.refundDate')}<input type="date" style={inputField} value={refundDate} onChange={event => setRefundDate(event.target.value)} /></label>
          <label>{t('flockFx.refundReference')}<input style={inputField} value={refundReference} maxLength={100}
            onChange={event => setRefundReference(event.target.value)} /></label>
        </>}
        {reverseError && <p role="alert">{reverseError}</p>}
      </ModalV2>

      {/* 收款 Modal 浮在抽屉外层 */}
      {showReceipt && detail && <CreateReceiptModal refreshKey={cashRefreshKey} selectedAr={detail} onClose={() => setShowReceipt(false)} onCreated={() => {
      setCashRefreshKey(k => k + 1);
      setShowReceipt(false);
      load();
      onChanged();
    }} />}
  </>;
}

// ── Tab 类型 ──────────────────────────────────────────────────────────────────

type TabKey = 'invoices' | 'receipts' | 'aging';

// ── 主页面 ────────────────────────────────────────────────────────────────────

export default function Finance2ArPage() {
  const { user } = usePermission('MENU_FIN2_AR');
  const identity = JSON.stringify([user.userId ?? user.id ?? user.username, user.companyCode,
    user.companyCodes, user.scopeLevel, user.projectCodes, user.permissions, user.impersonatedBy]);
  return <Suspense fallback={<LoadingSkeleton variant="table" rows={4} />}>
    <ArRoute identity={identity} />
  </Suspense>;
}

function ArRoute({ identity }: { identity: string }) {
  const params = useSearchParams();
  const deliveryId = params.get('deliveryId') ?? undefined;
  const requestedInvoice = params.get('invoiceId');
  const invoiceId = deliveryId === undefined && requestedInvoice && /^[1-9][0-9]{0,18}$/.test(requestedInvoice) ? requestedInvoice : null;
  return <ArWorkbench key={JSON.stringify([identity, deliveryId, invoiceId])} deliveryId={deliveryId} invoiceId={invoiceId} />;
}

function ArWorkbench({ deliveryId, invoiceId }: { deliveryId?: string; invoiceId: string | null }) {
  // 对齐后端守卫:fin-ar.controller 所有写操作守卫父码 MENU_FIN2_AR(发票/收款均父码),
  //   子码 _MASTER/_TXN 后端从不校验→FE 子码门控会与实际可达性不一致,故 gate 对齐到父码。
  //   注:确认收款(confirm)后端要 MENU_FIN2_AR:A,此处按钮仅控"录入"(:C),审批态由后端兜底。
  const { canCreate: canCreateAr }    = usePermission('MENU_FIN2_AR');
  const { canCreate: canCreateArTxn } = usePermission('MENU_FIN2_AR');
  const { t } = useLanguage();
  const [tab, setTab] = useState<TabKey>('invoices');

  // AR 列表
  const [invoices, setInvoices] = useState<ArInvoice[]>([]);
  const [invTotal, setInvTotal] = useState(0);
  const [invPage, setInvPage] = useState(1);
  const [invLoading, setInvLoading] = useState(true);
  const [invError, setInvError] = useState(false);
  const [invoiceRevision, setInvoiceRevision] = useState(0);

  // AR 筛选
  const [status, setStatus] = useState('');
  const [keyword, setKeyword] = useState('');
  const [searchInput, setSearchInput] = useState('');

  // 收款列表
  const [receipts, setReceipts] = useState<ArReceipt[]>([]);
  const [recTotal, setRecTotal] = useState(0);
  const [recPage, setRecPage] = useState(1);
  const [recLoading, setRecLoading] = useState(false);

  // 汇总
  const [summary, setSummary] = useState<ArSummary | null>(null);
  const [sumLoading, setSumLoading] = useState(true);
  const [sumError, setSumError] = useState(false);
  const [summaryRevision, setSummaryRevision] = useState(0);

  // 账龄
  const [aging, setAging] = useState<any>(null);
  const [agingLoading, setAgingLoading] = useState(false);

  // 模态框
  const [showCreate, setShowCreate] = useState(false);
  const [showReceipt, setShowReceipt] = useState(false);
  const [selectedInvId, setSelectedInvId] = useState(invoiceId);
  const [cashRefreshKey, setCashRefreshKey] = useState(0);
  const [linkedInvoice, setLinkedInvoice] = useState<{ id: string; documentId: string }>();
  const [refreshedInvoice, setRefreshedInvoice] = useState<{ id: string; revision: number }>();
  const PAGE_SIZE = 20;

  // ── 数据加载 ────────────────────────────────────────────────────────────────

  function refreshInvoices(page = 1) {
    setInvPage(page);
    setInvoiceRevision(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const q = new URLSearchParams({ page: String(invPage), pageSize: String(PAGE_SIZE) });
    if (status) q.set('status', status);
    if (keyword) q.set('keyword', keyword);
    setInvLoading(true);
    setInvError(false);
    apiFetch<{ items: ArInvoice[]; total: number }>(`/api/v2/finance/ar/invoices?${q}`, {
      signal: controller.signal, cache: 'no-store',
    }).then(result => {
      if (!controller.signal.aborted) {
        setInvoices(result.items);
        setInvTotal(result.total);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setInvError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setInvLoading(false);
    });
    return () => controller.abort();
  }, [invPage, status, keyword, invoiceRevision]);
  const loadReceipts = useCallback(async (p = recPage) => {
    setRecLoading(true);
    try {
      const q = new URLSearchParams({
        page: String(p),
        pageSize: String(PAGE_SIZE)
      });
      const res = await apiFetch<{
        items: ArReceipt[];
        total: number;
        page: number;
      }>(`/api/v2/finance/ar/receipts?${q}`);
      setReceipts(res.items);
      setRecTotal(res.total);
      setRecPage(res.page);
    } catch {} finally {
      setRecLoading(false);
    }
  }, [recPage]);
  function refreshSummary() {
    setSummaryRevision(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    setSumLoading(true);
    setSumError(false);
    apiFetch<ArSummary>('/api/v2/finance/ar/summary', {
      signal: controller.signal, cache: 'no-store',
    }).then(result => {
      if (!controller.signal.aborted) setSummary(result);
    }).catch(() => {
      if (!controller.signal.aborted) setSumError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setSumLoading(false);
    });
    return () => controller.abort();
  }, [summaryRevision]);
  const loadAging = useCallback(async () => {
    setAgingLoading(true);
    try {
      const a = await apiFetch<any>('/api/v2/finance/ar/aging');
      setAging(a);
    } catch {} finally {
      setAgingLoading(false);
    }
  }, []);
  useEffect(() => {
    if (tab === 'receipts') loadReceipts(1);
  }, [tab]);
  useEffect(() => {
    if (tab === 'aging') loadAging();
  }, [tab]);
  const invTotalPages = Math.max(1, Math.ceil(invTotal / PAGE_SIZE));
  const recTotalPages = Math.max(1, Math.ceil(recTotal / PAGE_SIZE));

  // ── 渲染 ────────────────────────────────────────────────────────────────────

  return <div>
      <PageHeader title={t('fin2.ar.page_title', '应收账款管理')} subtitle={t('fin2.ar.page_subtitle', '客户应收账款 · 收款核销 · 账龄分析')} breadcrumb={[t('fin2.common.finance_mgmt', '财务管理'), t('fin2.ar.breadcrumb', '应收账款')]} actions={<div style={{
      display: 'flex',
      gap: 8
    }}>
            <button onClick={() => { refreshInvoices(); refreshSummary(); }} disabled={invLoading} style={secondaryActionButton}>
              <RefreshCw size={13} style={{ animation: invLoading ? 'spin 1s linear infinite' : 'none' }} /> {t('fin2.common.refresh', '刷新')}
            </button>
            {canCreateArTxn && (
              <button onClick={() => setShowReceipt(true)} style={secondaryActionButton}>
                <Receipt size={13} /> {t('fin2.ar.receipt_for', '录入收款')}
              </button>
            )}
            {canCreateAr && (
              <button onClick={() => setShowCreate(true)} style={primaryActionButton}>
                <Plus size={13} /> {t('fin2.ar.create_title', '新建应收发票')}
              </button>
            )}
          </div>} />

      {sumError && <div role="alert" style={inlineAlert('danger')}>
        {t('fin2.ar.summary_refresh_failed')} · {t(summary ? 'fin2.ar.last_read' : 'fin2.ar.unavailable')}{' '}
        <button type="button" onClick={refreshSummary}>{t('fin2.ar.retry_summary')}</button>
      </div>}
      {/* KPI */}
      <div style={{
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))',
      gap: 10,
      marginBottom: 20
    }}>
        <KpiCard label={t('fin2.ar.kpi_total', '应收账单总数')} value={String(summary?.total_invoices ?? '—')} icon={TrendingUp} color="var(--status-success)" loading={sumLoading} />
        <KpiCard label={t('fin2.ar.kpi_open', '未收款')} value={String(summary?.open_invoices ?? '—')} icon={Clock} color="var(--status-warning)" loading={sumLoading} />
        <KpiCard label={t('fin2.ar.kpi_partial', '部分收款')} value={String(summary?.partial_invoices ?? '—')} icon={TrendingUp} color="var(--status-info)" loading={sumLoading} />
        <KpiCard label={t('fin2.ar.kpi_received', '已收清')} value={String(summary?.received_invoices ?? '—')} icon={CheckCircle} color="var(--status-success)" loading={sumLoading} />
        <KpiCard label={t('fin2.ar.kpi_overdue', '逾期笔数')} value={String(summary?.overdue_invoices ?? '—')} icon={AlertTriangle} color="var(--status-danger)" loading={sumLoading} />
      </div>
      {Boolean(summary?.byCurrency?.length) && <section aria-label={t('flockCash.currencySummary')} className={styles.currencySummary}>
        <Panel title={t('flockCash.currencySummary')}>
          <div className={styles.currencyGrid}>
            {[...(summary?.byCurrency ?? [])].sort((a, b) => a.currency_code.localeCompare(b.currency_code)).map(row => (
              <section key={row.currency_code} aria-label={row.currency_code} className={styles.currencyGroup}>
                <h3>{row.currency_code}</h3>
                <dl>
                  <div><dt>{t('flockCash.currencyInvoiced')}</dt><dd>{formatMoneyWithCode(row.amount, row.currency_code)}</dd></div>
                  <div><dt>{t('flockCash.currencyReceived')}</dt><dd>{formatMoneyWithCode(row.received, row.currency_code)}</dd></div>
                  <div><dt>{t('fin2.ar.kpi_balance', '待收余额')}</dt><dd>{formatMoneyWithCode(row.balance, row.currency_code)}</dd></div>
                  <div><dt>{t('flockCash.currencyCount')}</dt><dd>{row.count}</dd></div>
                </dl>
              </section>
            ))}
          </div>
        </Panel>
      </section>}

      <FlockArCurrencyPolicies />

      {/* Tabs */}
      <div style={tabBar}>
        {([{
        key: 'invoices',
        label: t('fin2.ar.tab_invoices', '应收账单')
      }, {
        key: 'receipts',
        label: t('fin2.ar.tab_receipts', '收款记录')
      }, {
        key: 'aging',
        label: t('fin2.ar.tab_aging', '账龄分析')
      }] as {
        key: TabKey;
        label: string;
      }[]).map(t => (
        <button key={t.key} onClick={() => {
          if (t.key !== 'invoices') setLinkedInvoice(undefined);
          setTab(t.key);
        }} style={tabItem(tab === t.key)}>
          {t.label}
        </button>
      ))}
      </div>

      {/* ── Tab: 应收账单 ── */}
      {tab === 'invoices' && <>
          {/* 筛选 + 搜索 工具栏 */}
          <div style={searchToolbar}>
            <Filter size={14} color="var(--text-secondary)" />
            {[{
          key: 'OPEN',
          label: t('fin2.ar.kpi_open', '未收款')
        }, {
          key: 'PARTIALLY_RECEIVED',
          label: t('fin2.ar.kpi_partial', '部分收款')
        }, {
          key: 'RECEIVED',
          label: t('fin2.ar.kpi_received', '已收清')
        }, {
          key: 'OVERDUE',
          label: t('fin2.ar.filter_overdue', '已逾期')
        }, {
          key: 'CANCELLED',
          label: t('fin2.common.cancelled', '已取消')
        }].map(sItem => (
          <button key={sItem.key} onClick={() => {
            setStatus(p => p === sItem.key ? '' : sItem.key);
            setInvPage(1);
          }} style={toolbarFilterPill(status === sItem.key)}>
            {sItem.label}
          </button>
        ))}
            <div style={{ flex: 1 }} />
            <div style={{ display: 'flex', gap: 8 }}>
              <input aria-label={t('flockCash.searchInvoices')} value={searchInput} onChange={e => setSearchInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && (setKeyword(searchInput.trim()), setInvPage(1))} placeholder={t('fin2.ar.search_ph', '应收编号 / 客户 / 发票号…')} style={toolbarSearchInput} />
              <button onClick={() => {
            setKeyword(searchInput.trim());
            setInvPage(1);
          }} style={primaryActionButton}>
                <Search size={13} /> {t('flockCash.searchInvoices')}
              </button>
            </div>
          </div>

          <FlockDeliveryLookup
            initialDocumentId={deliveryId}
            onOpenInvoice={setSelectedInvId}
            onClear={() => setLinkedInvoice(undefined)}
            onLinked={invoice => {
              setLinkedInvoice(invoice);
              refreshInvoices();
              refreshSummary();
            }}
            refreshedInvoice={refreshedInvoice}
          />

          {invError && <div role="alert" style={inlineAlert('danger')}>
            {t('fin2.ar.list_refresh_failed')} · {t(invoices.length ? 'fin2.ar.last_read' : 'fin2.ar.unavailable')}{' '}
            <button type="button" onClick={() => refreshInvoices(invPage)}>{t('fin2.ar.retry_list')}</button>
          </div>}
          {linkedInvoice && !invLoading && !invError && !invoices.some(row => String(row.id) === linkedInvoice.id) &&
            <p role="status">{t('fin2.ar.linked_outside_list')}{' '}{(status || keyword) && <button type="button" onClick={() => {
              setStatus('');
              setKeyword('');
              setSearchInput('');
              setInvPage(1);
            }}>{t('fin2.ar.clear_filters')}</button>}</p>}

          {/* 表格 */}
          <div style={tableContainer}>
            <div className={u.scrollX}>
              <table className={s.table}>
                <thead>
                  <tr>
                    {[['ar_no', '应收编号'], ['source', '来源'], ['customer', '客户'], ['company', '公司'], ['invoice_date', '发票日期'], ['due_date', '到期日'], ['invoice_amount', '发票金额'], ['balance_due', '待收余额'], ['status', '状态']].map(([k, h]) => <th key={k} className={u.nowrap}>{t(`fin2.ar.col_${k}`, h)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {invLoading && invoices.length === 0 ? <tr><td colSpan={9} style={{
                  padding: 16
                }}><LoadingSkeleton variant="table" rows={10} cols={9} /></td></tr> : invError && invoices.length === 0 ? null : invoices.length === 0 ? <tr><td colSpan={9} className="text-text-muted" style={{
                  textAlign: 'center',
                  padding: 40
                }}>
                      {t(status || keyword ? 'fin2.ar.no_matches' : 'fin2.ar.no_invoices')}
                    </td></tr> : invoices.map((r, i) => <tr key={r.id} onClick={() => setSelectedInvId(r.id)}
                      data-linked-invoice={linkedInvoice?.id === String(r.id) || undefined}
                      className={`border-b border-border/30 cursor-pointer hover:bg-bg-muted/50 transition-colors ${i % 2 === 0 ? '' : 'bg-bg-muted/20'} ${styles.invoiceRow}`}>
                      <td className={`font-mono text-emerald-600 dark:text-emerald-400 ${u.nowrap}`}>
                        <button type="button" className={styles.invoiceLink} onClick={event => {
                          event.stopPropagation();
                          setSelectedInvId(r.id);
                        }}>{r.ar_no}</button>
                        {linkedInvoice?.id === String(r.id) && <span className={styles.linkedInvoiceLabel}>
                          {t('flockCash.matchedInvoice')}
                        </span>}
                      </td>
                      <td><SourceBadge invoice={r} /></td>
                      <td style={{
                  maxWidth: 150
                }}>
                        <div className={`text-text ${u.fw600}`}>{r.customer_name}</div>
                        {r.customer_code && <div className={`text-text-muted ${u.fs11}`}>{r.customer_code}</div>}
                      </td>
                      <td className={`text-text-muted ${u.nowrap}`}>{companyDisplayName(r.company_name, r.company_code)}</td>
                      <td className={`text-text-muted ${u.nowrap}`}>{fmtDate(r.invoice_date)}</td>
                      <td className={u.nowrap}>
                        <span className={isOverdue(r.due_date, r.status) ? 'text-danger' : 'text-text-muted'}>
                          {fmtDate(r.due_date)}
                        </span>
                        <AgingBadge bucket={r.aging_bucket} />
                      </td>
                      <td className={`text-text ${u.nowrap}`}>
                        {fmtMoney(r.amount_original, r.currency_code)}
                      </td>
                      <td className={`${Number(r.balance_amount_original) > 0 ? 'text-danger' : 'text-text-muted'} ${u.nowrap}`}>
                        {fmtMoney(r.balance_amount_original, r.currency_code)}
                      </td>
                      <td><StatusBadge status={r.status} size="sm" /></td>
                    </tr>)}
                </tbody>
              </table>
            </div>
            <div style={tablePagination}>
              <span>{t('fin2.common.total', '共')} {invError && invoices.length === 0 ? '—' : invTotal} {t('fin2.common.rows_unit', '条')}（{t('fin2.common.page_no', '第')} {invPage} / {invTotalPages} {t('fin2.common.page_unit', '页')}）</span>
              <div style={{
            display: 'flex',
            gap: 6
          }}>
                <button onClick={() => {
              setInvPage(invPage - 1);
            }} disabled={invPage <= 1 || invLoading} className="p-1.5 rounded-lg border border-border bg-bg-page text-text-muted hover:bg-bg-muted disabled:opacity-40 disabled:cursor-not-allowed flex items-center cursor-pointer">
                  <ChevronLeft size={14} />
                </button>
                <span style={{
              padding: '0 8px'
            }}>{invPage} / {invTotalPages}</span>
                <button onClick={() => {
              setInvPage(invPage + 1);
            }} disabled={invPage >= invTotalPages || invLoading} className="p-1.5 rounded-lg border border-border bg-bg-page text-text-muted hover:bg-bg-muted disabled:opacity-40 disabled:cursor-not-allowed flex items-center cursor-pointer">
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          </div>
        </>}

      {/* ── Tab: 收款记录 ── */}
      {tab === 'receipts' && <div style={tableContainer}>
          <div className={u.scrollX}>
            <table className={s.table}>
              <thead>
                <tr>
                  {[['receipt_no', '收款编号'], ['customer', '客户'], ['company', '公司'], ['receipt_date', '收款日期'], ['receipt_amount', '收款金额'], ['method', '方式'], ['ref_no', '流水号'], ['status', '状态']].map(([k, h]) => <th key={k} className={u.nowrap}>{t(`fin2.ar.rcol_${k}`, h)}</th>)}
                </tr>
              </thead>
              <tbody>
                {recLoading && receipts.length === 0 ? <tr><td colSpan={8} className="text-text-muted" style={{
                textAlign: 'center',
                padding: 40
              }}>{t('fin2.common.loading', '加载中…')}</td></tr> : receipts.length === 0 ? <tr><td colSpan={8} className="text-text-muted" style={{
                textAlign: 'center',
                padding: 40
              }}>
                    {t('fin2.ar.no_receipts', '暂无收款记录。')}
                  </td></tr> : receipts.map((r, i) => <tr key={r.id} className={`border-b border-border/30 ${i % 2 === 0 ? '' : 'bg-bg-muted/20'}`}>
                    <td className={`font-mono text-emerald-600 dark:text-emerald-400 ${u.nowrap}`}>
                      {r.receipt_no}
                    </td>
                    <td className="text-text" style={{
                maxWidth: 140
              }}>
                      {r.customer_name}
                    </td>
                    <td className="text-text-muted">{companyDisplayName(r.company_name, r.company_code)}</td>
                    <td className={`text-text-muted ${u.nowrap}`}>{fmtDate(r.receipt_date)}</td>
                    <td className={`text-emerald-600 dark:text-emerald-400 ${u.nowrap}`}>
                      {fmtMoney(r.amount_original, r.currency_code)}
                    </td>
                    <td className="text-text-muted">{r.receipt_method ?? '—'}</td>
                    <td className={`text-text-muted font-mono ${u.fs12}`}>
                      {r.bank_ref ?? '—'}
                    </td>
                    <td><StatusBadge status={r.status} size="sm" /></td>
                  </tr>)}
              </tbody>
            </table>
          </div>
          <div style={tablePagination}>
            <span>{t('fin2.common.total', '共')} {recTotal} {t('fin2.common.rows_unit', '条')}</span>
            <div style={{
          display: 'flex',
          gap: 6
        }}>
              <button onClick={() => {
            const p = recPage - 1;
            setRecPage(p);
            loadReceipts(p);
          }} disabled={recPage <= 1 || recLoading} className="p-1.5 rounded-lg border border-border bg-bg-page text-text-muted hover:bg-bg-muted disabled:opacity-40 disabled:cursor-not-allowed flex items-center cursor-pointer">
                <ChevronLeft size={14} />
              </button>
              <span style={{
            padding: '0 8px'
          }}>{recPage} / {recTotalPages}</span>
              <button onClick={() => {
            const p = recPage + 1;
            setRecPage(p);
            loadReceipts(p);
          }} disabled={recPage >= recTotalPages || recLoading} className="p-1.5 rounded-lg border border-border bg-bg-page text-text-muted hover:bg-bg-muted disabled:opacity-40 disabled:cursor-not-allowed flex items-center cursor-pointer">
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        </div>}

      {/* ── Tab: 账龄分析 ── */}
      {tab === 'aging' && <div>
          {agingLoading ? <div className="text-text-muted" style={{
        textAlign: 'center',
        padding: 40
      }}>{t('fin2.common.loading', '加载中…')}</div> : !aging ? null : <>
              {/* 汇总桶 */}
              {Array.isArray(aging.byCurrency) && aging.byCurrency.length > 1 && <p>{t('flockFx.separateCurrencies')} ·{' '}
                {aging.byCurrency.map((row: { currencyCode: string; totalBalance: number }) =>
                  fmtMoney(row.totalBalance, row.currencyCode)).join(' · ')}</p>}
              {(!Array.isArray(aging.byCurrency) || aging.byCurrency.length <= 1) && <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
          gap: 10,
          marginBottom: 20
        }}>
                {[{
            key: 'NOT_DUE',
            label: t('fin2.ar.bucket_not_due', '未到期'),
            value: aging.buckets?.NOT_DUE ?? 0,
            colorClass: 'text-emerald-600 dark:text-emerald-400',
            borderColor: 'border-emerald-200 dark:border-emerald-800'
          }, {
            key: '0_30',
            label: t('fin2.ar.bucket_0_30', '逾期≤30天'),
            value: aging.buckets?.['0_30'] ?? 0,
            colorClass: 'text-warning',
            borderColor: 'border-warning/20'
          }, {
            key: '31_60',
            label: t('fin2.ar.bucket_31_60', '逾期31-60天'),
            value: aging.buckets?.['31_60'] ?? 0,
            colorClass: 'text-orange-600 dark:text-orange-400',
            borderColor: 'border-orange-200 dark:border-orange-800'
          }, {
            key: '61_90',
            label: t('fin2.ar.bucket_61_90', '逾期61-90天'),
            value: aging.buckets?.['61_90'] ?? 0,
            colorClass: 'text-danger',
            borderColor: 'border-danger/20'
          }, {
            key: '90_PLUS',
            label: t('fin2.ar.bucket_90_plus', '逾期>90天'),
            value: aging.buckets?.['90_PLUS'] ?? 0,
            colorClass: 'text-red-800 dark:text-red-300',
            borderColor: 'border-red-300 dark:border-red-700'
          }].map(b => <div key={b.key} className={`bg-bg-card border ${b.borderColor} rounded-xl px-3.5 py-3 text-center`} style={{
            boxShadow: '0 1px 4px var(--overlay-black-04)'
          }}>
                    <div className="text-text-muted text-xs mb-1">{b.label}</div>
                    <div className={`text-base font-extrabold ${b.colorClass}`}>
                      {b.value.toLocaleString('zh-CN', {
                minimumFractionDigits: 2
              })}
                    </div>
                  </div>)}
              </div>}

              {/* 客户明细 */}
              <div style={tableContainer}>
                <div className="border-b border-border text-text-muted px-4 py-3 text-sm font-semibold">
                  {t('fin2.ar.customer_aging_detail', '客户账龄明细')}（{t('fin2.ar.as_of', '截至')} {new Date().toLocaleDateString('zh-CN')}）
                </div>
                <div className={u.scrollX}>
                  <table className={s.table}>
                    <thead>
                      <tr>
                        {[['customer', '客户'], ['currency', '币种'], ['not_due', '未到期'], ['le_30', '≤30天'], ['31_60', '31-60天'], ['61_90', '61-90天'], ['gt_90', '>90天'], ['total', '合计']].map(([k, h]) => <th key={k} style={{
                    whiteSpace: 'nowrap',
                    textAlign: k === 'customer' ? 'left' : 'right'
                  }}>{t(`fin2.ar.acol_${k}`, h)}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {(aging.byCustomer ?? []).length === 0 ? <tr><td colSpan={8} className="text-text-muted" style={{
                    textAlign: 'center',
                    padding: 30
                  }}>{t('fin2.ar.no_aging', '暂无账龄数据')}</td></tr> : (aging.byCustomer ?? []).map((row: any, i: number) => <tr key={i} className={`border-b border-border/30 ${i % 2 === 0 ? '' : 'bg-bg-muted/20'}`}>
                          <td className="text-text">
                            {row.customer_name ?? '—'}
                            {row.customer_code && <div className={`text-text-muted ${u.fs10}`}>{row.customer_code}</div>}
                          </td>
                          <td className={`text-text-muted ${u.tar}`}>{row.currency_code}</td>
                          {['not_due', 'bucket_0_30', 'bucket_31_60', 'bucket_61_90', 'bucket_90_plus', 'total_balance'].map(k => <td key={k} style={{
                    textAlign: 'right',
                    fontVariantNumeric: 'tabular-nums',
                    fontWeight: k === 'total_balance' ? 700 : 400
                  }} className={k === 'total_balance' ? 'text-text' : Number(row[k] ?? 0) > 0 && k !== 'not_due' ? 'text-danger' : 'text-text-muted'}>
                              {Number(row[k] ?? 0).toLocaleString('zh-CN', {
                      minimumFractionDigits: 2
                    })}
                            </td>)}
                        </tr>)}
                    </tbody>
                  </table>
                </div>
              </div>
            </>}
        </div>}

      {/* 模态框 */}
      {showCreate && <CreateArModal onClose={() => setShowCreate(false)} onCreated={() => {
      refreshInvoices();
      refreshSummary();
    }} />}
      {showReceipt && <CreateReceiptModal refreshKey={cashRefreshKey} onClose={() => setShowReceipt(false)} onCreated={() => {
      setCashRefreshKey(k => k + 1);
      loadReceipts(1);
      refreshSummary();
      setTab('receipts');
    }} />}
      {selectedInvId && <ArDetailDrawer key={selectedInvId} invoiceId={selectedInvId} onClose={() => setSelectedInvId(null)} onChanged={() => {
      refreshInvoices(invPage);
      refreshSummary();
      setRefreshedInvoice(previous => ({ id: selectedInvId, revision: (previous?.revision ?? 0) + 1 }));
    }} />}
    </div>;
}
