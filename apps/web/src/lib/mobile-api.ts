/**
 * mobile-api.ts — 手机端管理日报 API 客户端
 */

// ── 内存缓存（SWR 策略：TTL 内直接返回，过期��后台静默更新）────────────────────
interface MemCacheEntry { data: unknown; at: number }
const _memCache = new Map<string, MemCacheEntry>();

/**
 * 带 TTL 的内存缓存 GET
 * - TTL 内：直接返回缓存，零网络延迟
 * - 过期后：返回旧数据并在后台静默刷新（stale-while-revalidate）
 * - 无缓存：阻塞等待网络响应后写入缓存
 *
 * 适用于几乎不变的主数据（鸡舍列表、客户列表、药品目录等）
 */
async function getCached<T>(cacheKey: string, fetcher: () => Promise<T>, ttlMs: number): Promise<T> {
  const hit = _memCache.get(cacheKey);
  const now = Date.now();
  if (hit) {
    if (now - hit.at < ttlMs) return hit.data as T;        // 新鲜缓存��直接返回
    // 过期：立即返回旧数据，后台静默刷新（stale-while-revalidate）
    fetcher().then(fresh => _memCache.set(cacheKey, { data: fresh, at: Date.now() })).catch(() => {});
    return hit.data as T;
  }
  const data = await fetcher();
  _memCache.set(cacheKey, { data, at: now });
  return data;
}

/** 手动清除某个 key 的缓存（例如提交数据后强制刷新） */
export function invalidateCache(cacheKey: string) {
  for (const key of _memCache.keys()) {
    if (key === cacheKey || key.startsWith(`${cacheKey}:`)) _memCache.delete(key);
  }
}

function tok(): string {
  if (typeof window === 'undefined') return '';
  return sessionStorage.getItem('phoenix_token') || '';
}

async function get<T>(path: string): Promise<T> {
  const API_BASE = process.env.NEXT_PUBLIC_API_BASE || '';
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tok()}`,
    },
  });
  if (res.status === 401 || res.status === 403) throw new Error(`HTTP ${res.status}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (body.code && body.code !== 200) throw new Error(body.msg || '请求失败');
  return body.data ?? body;
}

async function post<T = any>(path: string, data: unknown): Promise<T> {
  const API_BASE = process.env.NEXT_PUBLIC_API_BASE || '';
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tok()}`,
    },
    body: JSON.stringify(data),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`HTTP ${res.status}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ── 类型定义 ──────────────────────────────────────────────────────────────────

export interface KpiData {
  stats: {
    eggs:  { value: string | number; unit: string; trend: string | null };
    sales: { value: string | number; unit: string; trend: string | null };
    stock: { value: string | number; unit: string; trend: string | null };
    alerts: { value: string | number; unit: string; trend: string | null };
  };
  meta: {
    today: string;
    layingTotal: number;
    todayEggs: number;
    todayLayRate: number | null;
  };
  alertList?: { level: string; msg: string }[];
}

export interface PackagingDailyReport {
  date: string;
  summary: {
    total_tasks:  number | string;
    total_packed: number | string;
  };
  by_grade: { grade: string; grade_name?: string; grade_name_en?: string; grade_name_lo?: string; qty: number | string; tasks: number | string }[];
}

export interface QcInspection {
  inspect_no: string;
  checkType:  string;
  checkTime:  string;
  result:     'PASS' | 'FAIL' | string;
  fail_items_json?: unknown;
}

export interface FarmLog {
  id:              number;
  flock_no:        string;
  house_code?:     string;
  occupancy_id?:   string | null;
  log_date:        string;
  shift?:          string;
  eggs_produced:   number | string;
  mortality_qty:   number | string;
  elimination_qty?: number | string;
  culling_reason?: string | null;
  dirty_eggs?:     number | string;
  broken_eggs?:    number | string;
  feed_consumed?:  number | string;
  water_consumed?: number | string;
}

type MobileEggLog = Pick<FarmLog, 'house_code' | 'flock_no' | 'shift' | 'eggs_produced' | 'dirty_eggs' | 'broken_eggs'> & {
  temp?: number | string | null;
  humidity?: number | string | null;
  report_version: string;
};

export interface FeedLedgerRow {
  id:              number | null;
  ledger_date:     string;
  material_name:   string;
  unit:            string;
  sort_order:      number;
  prev_stock:      number;
  inbound_qty:     number;
  outbound_detail: Record<string, number>;
  outbound_total:  number;
  current_stock:   number;
  daily_usage:     number;
  days_left:       number | null;
  alert:           'CRITICAL' | 'WARN' | null;
  note:            string;
}

export interface FlockRecord {
  flock_no:         string;
  house_code?:      string;
  farm_code?:       string;
  strain?:          string;
  placement_date?:  string;
  initial_qty:      number | string;
  current_qty:      number | string;
  current_lay_rate: number | string | null;
  status:           string;
}

export interface PackagingTrendItem {
  date: string;
  summary: { total_tasks: number; total_packed: number };
}

export interface DeviceAlert {
  id:              number;
  erp_house_code:  string;
  alert_type:      string;
  status:          'OPEN' | 'CONFIRMED' | 'CLOSED';
  message?:        string;
  value?:          number | string;
  threshold?:      number | string;
  created_at:      string;
}

export interface EggStockRow {
  grade:  string;
  name:   string;
  qty:    number;
  trays:  number;
}

export interface EggLedgerEntry {
  id:           number;
  log_date:     string;
  change_type:  string;
  grade:        string;
  qty_change:   number;
  house_code:   string | null;
  customer_no:  string | null;
  note:         string | null;
  operator:     string;
  created_at:   string;
}

export interface EggInboundItem {
  grade:      string;
  qty:        number;
  house_code: string;
}

export interface EggOutboundItem {
  grade:       string;
  qty:         number;
  customer_no: string;
}

export interface FarmCustomer {
  customer_code: string;
  customer_name: string;
}

export interface FarmSaleItem {
  grade:       string;
  grade_name:  string;
  qty:         number;
  trays:       number;
  unit_price:  number;
}

export interface FarmSaleRecord {
  order_no:      string;
  order_date:    string;
  customer_code: string;
  customer_name: string;
  total_amount:  number;
  status:        string;
  remark:        string | null;
  items:         Array<{
    grade:           string;
    product_name_zh: string;
    qty:             number;
    unit_price:      number;
    subtotal:        number;
  }>;
}

export interface MedicineWarehouse {
  company_code: string;
  site_code: string;
  warehouse_code: string;
}

export interface MedStockRow {
  vet_kind?: string | null;
  effective_vet_kind?: string | null;
  vet_kind_source?: 'EXPLICIT' | 'LEGACY' | 'UNCLASSIFIED' | null;
  material_code: string | null;
  other_units?: Array<{ qty: number; unit: string }>;
  medication_code: string;
  medication_name: string;
  dosage:          string;
  qty:             number;
  unit:            string;
}

export interface MedLedgerEntry {
  id:              number;
  log_date:        string;
  change_type:     string;
  medication_code: string;
  medication_name: string;
  qty_change:      number;
  house_code:      string | null;
  note:            string | null;
  operator:        string;
  created_at:      string;
}

export interface HenReportRow {
  house_code:     string;
  house_name?:    string | null;
  flock_no:       string;
  has_daily_log: boolean;
  occupancy_id?: string | null;
  current_qty:    number | null;
  initial_qty:    number;
  age_days:       number | null;
  eggs:           number;
  lay_rate:       string | null;
  mortality:      number;
  elimination:    number;
  total_loss:     number;
  dirty?:         number;
  broken?:        number;
  culling_reason: string | null;
  mortality_reason: string | null;  // G27-D: 与 PC G19-A 同步
  feed:           number | null;
  water: number | null;
  feed_missing: number;
  water_missing: number;
}

export interface DailyHenReport {
  code:    number;
  date:    string;
  rows:    HenReportRow[];
  totals: {
    logged_houses: number;
    current_qty: number;
    eggs:        number;
    lay_rate:    string | null;
    mortality:   number;
    elimination: number;
    total_loss:  number;
    feed:        number | null;
  };
}

export interface TrendRow {
  date:        string;
  eggs:        number | null;
  mortality:   number;
  elimination: number;
  feed:        number | null;
}

export interface FarmTrend {
  code:    number;
  days:    number;
  rows:    TrendRow[];
  summary: {
    current_days:    number;
    avg_eggs:        number | null;
    avg_mortality:   number;
    avg_elimination: number;
    avg_feed:        number | null;
    lay_rate:        string;
    prev_avg_eggs:   number | null;
    prev_lay_rate:   string;
    total_qty:       number;
  };
}

// ── API 方法 ──────────────────────────────────────────────────────────────────

export const mobileApi = {
  /** 综合 KPI（今日产蛋、存栏、销售、告警），只返回今日数据 */
  getKpi: () => get<KpiData>('/api/dashboard/kpi'),

  /** 包装日报（按日期，任何日期均有效） */
  getPackagingReport: (date: string) =>
    get<PackagingDailyReport>(`/api/packaging/daily-report?date=${date}`),

  /** 包装 N 日趋势（用于迷你柱状图，一次调用替代多次 daily-report） */
  getPackagingTrend: (endDate: string, days = 7) =>
    get<PackagingTrendItem[]>(`/api/packaging/daily-report-range?end_date=${endDate}&days=${days}`),

  /** 质检记录（按日期，支持跨权限查询） */
  getQcInspections: (date: string) =>
    get<QcInspection[]>(`/api/quality/inspections?start_date=${date}&end_date=${date}&limit=200`),

  getMobileDailySummary: (date: string, shift: string) =>
    get<MobileEggLog[]>(`/api/v3/farm/daily-logs/mobile-summary?${new URLSearchParams({ date, shift })}`),

  getFarmLogsForHouse: (date: string, house: string) =>
    get<FarmLog[]>(`/api/crud/brd_daily_logs?${new URLSearchParams({ log_date: date, house_code: house, limit: '2' })}`),

  /** 未处理告警列表（IoT 设备告警，管理员/农场经理可访问） */
  getOpenAlerts: () =>
    get<DeviceAlert[]>('/api/farm-device/alerts?status=OPEN'),

  /** 产蛋录入鸡群：所有在产状态（LAYING / PEAK / DECLINING）。 */
  getFlocks: () =>
    // 范围敏感数据不做 5 分钟内存缓存：管理员收窄范围后，下一次读取必须触发
    // perms_version 对账并收到 PERMS_CHANGED，而不是继续展示旧全量数据。
    get<{ data: FlockRecord[]; total: number }>('/api/crud/brd_flocks?status=LAYING&status=PEAK&status=DECLINING&limit=100'),

  /** 饲料台账 — 查询某日 */
  getFeedLedger: (date: string) =>
    get<FeedLedgerRow[]>(`/api/farm/feed/ledger?date=${date}`),

  /** 饲料台账 — 保存 */
  saveFeedLedger: (date: string, items: Partial<FeedLedgerRow>[]) =>
    post<{ code: number; msg?: string; data?: FeedLedgerRow[] }>('/api/farm/feed/ledger', { date, items }),

  /** G109 鸡舍列表明细（code+中文名+容量）——按当前用户农场/场区隔离 */
  getFeedHousesDetail: (): Promise<Array<{ house_code: string; house_name: string; capacity?: number | null; house_type?: string | null; current_birds?: number | null }>> =>
    get<Array<{ house_code: string; house_name: string; capacity?: number | null }>>('/api/farm/feed/houses')
      .then(rows => {
        if (!Array.isArray(rows)) throw new Error('鸡舍响应格式无效');
        return rows;
      }),

  /** 鸡舍 code 列表（向后兼容：以 code 为数据键的页面继续可用） */
  getFeedHouses: (): Promise<string[]> =>
    mobileApi.getFeedHousesDetail().then(rows => rows.map(r => r.house_code)),

  /** 鸡舍 code→中文名 映射（手机端显示用） */
  getFeedHouseMap: (): Promise<Record<string, string>> =>
    mobileApi.getFeedHousesDetail().then(rows =>
      Object.fromEntries(rows.map(r => [r.house_code, r.house_name || r.house_code]))),

  /** G109 场长新建本场鸡舍（farm/site/company 后端按 scope 自动派生）。返回信封 {code,data,msg} */
  createHouse: (body: { house_code: string; house_name: string; capacity?: number; house_type?: string }) =>
    post<{ code: number; data?: { house_code: string }; msg?: string }>('/api/farm/feed/houses', body),

  /**
   * G101 字典下拉（统一字典化）：拉 sys_dict 某类型的 ACTIVE 项 → [{value,label}]。
   *   value=dict_code（提交值），label=中文标签。10 分钟缓存（字典几乎不变）。
   *   调用方应自带硬编码兜底：dict 为空/失败时回退，零回归。
   */
  getDict: (dictType: string): Promise<{ value: string; label: string }[]> =>
    getCached(`dict:${dictType}`, () =>
      get<Array<{ code: string; labelZh?: string; labelEn?: string }>>(`/api/lookup/dict/${dictType}`)
        .then(rows => (rows ?? []).map(r => ({ value: r.code, label: r.labelZh || r.labelEn || r.code })))
        .catch(() => []),
      10 * 60_000),

  /** 鸡蛋库存快照 */
  getEggStock: () =>
    get<EggStockRow[]>('/api/farm/egg/stock'),

  /** 鸡蛋出入库流水（按日期范围） */
  getEggLedger: (start: string, end: string) =>
    get<EggLedgerEntry[]>(`/api/farm/egg/ledger?start=${start}&end=${end}`),

  /** 鸡蛋入库（鸡舍 → 库） */
  eggInbound: (date: string, items: EggInboundItem[], operator?: string) =>
    post('/api/farm/egg/inbound', { date, items, operator }),

  /** 鸡蛋出库（库 → 客户） */
  eggOutbound: (date: string, items: EggOutboundItem[], operator?: string, refNo?: string) =>
    post('/api/farm/egg/outbound', { date, items, operator, ref_no: refNo }),

  /** 鸡蛋报损 */
  eggWriteOff: (date: string, items: Array<{ grade: string; qty: number; reason: string }>, operator?: string) =>
    post('/api/farm/egg/write-off', { date, items, operator }),

  /** 农场客户列表（5 分钟缓存，几乎不变） */
  getFarmCustomers: () =>
    getCached('farmCustomers', () => get<FarmCustomer[]>('/api/farm/sales/customers'), 5 * 60_000),

  /** 农场销售记录（按日期） */
  getFarmSales: (date: string) =>
    get<FarmSaleRecord[]>(`/api/farm/sales?date=${date}`),

  /** 创建农场直销单 */
  createFarmSale: (data: {
    sale_date:     string;
    customer_code: string;
    customer_name: string;
    items:         FarmSaleItem[];
    remark?:       string;
    operator:      string;
  }) => post<{ order_no: string; total_amount: number }>('/api/farm/sales', data),

  /** 撤销农场销售单 */
  cancelFarmSale: (orderNo: string, operator: string) =>
    post(`/api/farm/sales/${orderNo}/cancel`, { operator }),

  /** 药品库存（含目录）（60 秒缓存） */
  getMedStock: () =>
    getCached('medStock', () => get<MedStockRow[]>('/api/farm/medicine/stock'), 60_000),

  /** 药品流水 */
  getMedLedger: (start: string, end: string) =>
    get<MedLedgerEntry[]>(`/api/farm/medicine/ledger?start=${start}&end=${end}`),

  getMedicineWarehouses: () => get<MedicineWarehouse[]>('/api/farm/medicine/inbound-warehouses'),

  /** 药品入库 */
  medInbound: (date: string, items: Array<MedicineWarehouse & { material_code: string; qty: number; note?: string }>, operator?: string) =>
    post('/api/farm/medicine/inbound', { date, items, operator }),

  /** 母鸡存栏日报（按日期） */
  getDailyHenReport: (date: string) =>
    get<DailyHenReport>(`/api/v3/farm/daily-hen-report?date=${date}`),

  /** 生产趋势（最近 N 天日均产蛋/死淘/饲料 + 上期对比） */
  getFarmTrend: (days: number) =>
    get<FarmTrend>(`/api/v3/farm/trend?days=${days}`),

  /** 提交/更新养殖日报（产蛋录入） */
  submitDailyLog: (payload: {
    house_code:    string;
    flock_no?:     string;
    log_date:      string;
    shift:         string;
    eggs_produced: number;
    dirty_eggs?:   number;
    broken_eggs?:  number;
    eggs_by_grade?: Record<string, number>;
    temp?:         number | null;
    humidity?:     number | null;
    operator?:     string;
    expectedReportVersion?: string | null;
  }) => post<{ code: number; msg: string; reportVersion?: string }>('/api/v3/farm/daily-logs', payload),
};

// ── Workflow / Approval / Notification API ────────────────────────────────────
// Token: sessionStorage.phoenix_token → localStorage.phoenix_token → auth_user.token

function _wfTok(): string {
  if (typeof window === 'undefined') return '';
  try {
    return (
      sessionStorage.getItem('phoenix_token') ||
      localStorage.getItem('phoenix_token') ||
      JSON.parse(localStorage.getItem('auth_user') || '{}').token ||
      ''
    );
  } catch { return ''; }
}

async function wfGet<T>(path: string): Promise<T> {
  const base = process.env.NEXT_PUBLIC_API_BASE || '';
  const res = await fetch(`${base}${path}`, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${_wfTok()}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function wfPost<T = unknown>(path: string, body?: unknown): Promise<T> {
  const base = process.env.NEXT_PUBLIC_API_BASE || '';
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${_wfTok()}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = (await res.json()).message ?? msg; } catch { /* */ }
    throw new Error(msg);
  }
  return res.json();
}

export interface WorkflowTask {
  taskSource:    'APPROVAL_ENGINE' | 'WORKFLOW_ENGINE';
  taskId:        string;
  instanceId:    string;
  instanceNo:    string | null;
  bizType:       string | null;
  bizId:         string | null;
  bizNo:         string | null;
  subject:       string | null;
  amount:        number | null;
  currencyCode:  string | null;
  companyCode:   string | null;
  companyName:   string | null;
  projectCode:   string | null;
  projectName:   string | null;
  requiredRole:  string | null;
  stepNo:        number | null;
  totalSteps:    number | null;
  currentStepNo: number | null;
  startedBy:       string | null;
  status:          string;
  createdAt:       string;
  // Phase F: SLA
  dueAt:           string | null;
  isOverdue:       boolean;
  escalationLevel: number;
}

export interface WorkflowTaskPage {
  items:    WorkflowTask[];
  total:    number;
  page:     number;
  pageSize: number;
}

export interface ApprovalReassignCandidate {
  userId:       string;
  displayName:  string;
  roleNameZh:   string | null;
}

type ApprovalHistoryResponse = WorkflowTaskPage | {
  list?: Array<Record<string, unknown>>;
  data?: Array<Record<string, unknown>> | {
    list?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
    total?: number;
    page?: number;
    pageSize?: number;
  };
  items?: Array<Record<string, unknown>>;
  total?: number;
  page?: number;
  pageSize?: number;
};

function normalizeApprovalHistory(raw: ApprovalHistoryResponse): WorkflowTaskPage {
  if (Array.isArray((raw as WorkflowTaskPage).items)) return raw as WorkflowTaskPage;
  const history = raw as Exclude<ApprovalHistoryResponse, WorkflowTaskPage>;
  const nested = history.data && !Array.isArray(history.data) ? history.data : undefined;
  const page = Number(history.page ?? nested?.page ?? 1);
  const pageSize = Number(history.pageSize ?? nested?.pageSize ?? 20);
  const rows: Array<Record<string, unknown>> =
    history.list ??
    (Array.isArray(history.data) ? history.data : undefined) ??
    history.items ??
    nested?.list ??
    nested?.items ??
    [];
  const items = rows.map((row): WorkflowTask => {
    const id = String(row.id ?? row.instanceId ?? row.instance_id ?? '');
    const status = String(row.status ?? 'DONE');
    return {
      taskSource: 'APPROVAL_ENGINE',
      taskId: `history-${id}`,
      instanceId: id,
      instanceNo: valueOrNull(row.instanceNo ?? row.instance_no),
      bizType: valueOrNull(row.bizType ?? row.biz_type),
      bizId: valueOrNull(row.bizId ?? row.biz_id),
      bizNo: valueOrNull(row.bizNo ?? row.biz_no),
      subject: valueOrNull(row.subject),
      amount: numberOrNull(row.amount),
      currencyCode: valueOrNull(row.currencyCode ?? row.currency_code),
      companyCode: valueOrNull(row.companyCode ?? row.company_code),
      companyName: valueOrNull(row.companyName ?? row.company_name),
      projectCode: valueOrNull(row.projectCode ?? row.project_code),
      projectName: valueOrNull(row.projectName ?? row.project_name),
      requiredRole: null,
      stepNo: numberOrNull(row.currentStepNo ?? row.current_step_no),
      totalSteps: numberOrNull(row.totalSteps ?? row.total_steps),
      currentStepNo: numberOrNull(row.currentStepNo ?? row.current_step_no),
      startedBy: valueOrNull(row.startedBy ?? row.started_by),
      status,
      createdAt: String(row.finishedAt ?? row.finished_at ?? row.startedAt ?? row.started_at ?? new Date().toISOString()),
      dueAt: null,
      isOverdue: false,
      escalationLevel: 0,
    };
  });

  return {
    items,
    total: Number(history.total ?? nested?.total ?? items.length),
    page,
    pageSize,
  };
}

function valueOrNull(value: unknown): string | null {
  if (value == null || value === '') return null;
  return String(value);
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export interface FormSubmissionSnapshot {
  id:              number;
  submissionNo:    string;
  formCode:        string;
  formVersionId:   number;
  dataJson:        Record<string, unknown>;
  schemaJson:      Record<string, unknown>;
  uiSchemaJson:    Record<string, unknown>;
  status:          string;
  submittedByName: string | null;
  formName:        string | null;
  createdAt:       string;
}

export interface InstanceDetail {
  id:               string;
  instanceNo:       string;
  bizType:          string;
  bizId:            string;
  bizNo:            string | null;
  subject:          string | null;
  status:           string;
  steps:            InstanceStep[];
  startedBy?:       string | null;
  startedAt?:       string | null;
  formSubmissionId?: string | null;
  formCode?:         string | null;
  formSubmission?:   FormSubmissionSnapshot | null;   // Phase I
  currentStepNo?: number;
}

export interface InstanceStep {
  id:            string;
  stepNo:        number;
  approverRole:  string | null;
  approverUserId?: string | null;
  approverName?: string | null;
  approverType?: string;
  status:        string;
  comment:       string | null;
  actedAt:       string | null;
  createdAt:     string;
}

export interface MobileNotification {
  id:               string;
  notificationType: string;
  title:            string;
  body:             string;
  status:           string;
  // 后端 /api/notifications 返回的是 linkType/linkId（原 refType/refId 命名与后端不符，
  // 导致移动端 handleTap 的 refType 判定恒为假、点通知不跳转）。保留可选别名兜底。
  linkId:           string | null;
  linkType:         string | null;
  refId?:           string | null;
  refType?:         string | null;
  createdAt:        string;
}

export const approvalApi = {
  /** 统一待办列表（ApprovalEngine + WorkflowEngine 合并） */
  getMyTasks: (params?: {
    page?: number; pageSize?: number;
    taskSource?: string; bizType?: string; keyword?: string;
  }): Promise<WorkflowTaskPage> => {
    const q = new URLSearchParams();
    if (params?.page)       q.set('page',       String(params.page));
    if (params?.pageSize)   q.set('pageSize',   String(params.pageSize));
    if (params?.taskSource) q.set('taskSource', params.taskSource);
    if (params?.bizType)    q.set('bizType',    params.bizType);
    if (params?.keyword)    q.set('keyword',    params.keyword);
    return wfGet<WorkflowTaskPage>(`/api/workflow/my-tasks?${q}`);
  },

  /** 审批历史（已办） */
  getHistory: async (params?: { page?: number; pageSize?: number; bizType?: string }): Promise<WorkflowTaskPage> => {
    const q = new URLSearchParams();
    if (params?.page)     q.set('page',     String(params.page));
    if (params?.pageSize) q.set('pageSize', String(params.pageSize));
    if (params?.bizType)  q.set('bizType',  params.bizType);
    const raw = await wfGet<ApprovalHistoryResponse>(`/api/approval/history?${q}`);
    return normalizeApprovalHistory(raw);
  },

  /** 实例详情 */
  getInstance: (instanceId: string): Promise<InstanceDetail> =>
    wfGet<InstanceDetail>(`/api/approval/instances/${instanceId}`),

  /** 审批通过 */
  approveInstance: (instanceId: string, comment?: string, expectedStepNo?: number): Promise<unknown> =>
    wfPost(`/api/approval/instances/${instanceId}/approve`, { comment: comment ?? '', expectedStepNo }),

  /** 审批拒绝（comment 必填） */
  rejectInstance: (instanceId: string, comment: string, expectedStepNo?: number): Promise<unknown> =>
    wfPost(`/api/approval/instances/${instanceId}/reject`, { comment, expectedStepNo }),

  /** 转交候选人（后端按角色权限与 DataScope 过滤） */
  getReassignCandidates: (instanceId: string): Promise<ApprovalReassignCandidate[]> =>
    wfGet<ApprovalReassignCandidate[]>(`/api/approval/instances/${instanceId}/reassign-candidates`),

  /** 转交审批（后端再次校验候选人权限与 DataScope） */
  reassignInstance: (instanceId: string, toUserId: string): Promise<unknown> =>
    wfPost(`/api/approval/instances/${instanceId}/reassign`, { toUserId }),

  /** 待办数量（用于首页角标） */
  getTaskCount: async (): Promise<number> => {
    try {
      const r = await wfGet<WorkflowTaskPage>('/api/workflow/my-tasks?page=1&pageSize=1');
      return r.total ?? 0;
    } catch { return 0; }
  },
};

export const notificationApi = {
  /** 通知列表 */
  list: (params?: { status?: string; page?: number; pageSize?: number }) => {
    const q = new URLSearchParams();
    if (params?.status)   q.set('status',   params.status);
    if (params?.page)     q.set('page',     String(params.page));
    if (params?.pageSize) q.set('pageSize', String(params.pageSize));
    return wfGet<{ items: MobileNotification[]; total: number; page: number; pageSize: number }>(
      `/api/notifications?${q}`,
    );
  },

  /** 未读数量（用于首页角标） */
  unreadCount: async (): Promise<number> => {
    try {
      const r = await wfGet<{ count: number }>('/api/notifications/unread-count');
      return r.count ?? 0;
    } catch { return 0; }
  },

  /** 标记单条已读 */
  markRead: (id: string) => wfPost(`/api/notifications/${id}/read`),

  /** 全部已读 */
  readAll: () => wfPost('/api/notifications/read-all'),
};
