import { useSyncExternalStore } from 'react';

function listenForNetwork(sync: () => void) {
  window.addEventListener('online', sync);
  window.addEventListener('offline', sync);
  return () => {
    window.removeEventListener('online', sync);
    window.removeEventListener('offline', sync);
  };
}
export function useOffline() {
  return useSyncExternalStore(listenForNetwork, () => !navigator.onLine, () => false);
}

export type Fields = Record<string, string>;
export type Row = {
  id: string;
  code: string;
  kind: string;
  state: string;
  version: number;
  company: string;
  data: Fields;
  active: boolean;
  usable: boolean;
  rights: string[];
  refs: string[];
};
export type Task = {
  id: string;
  stage: string;
  entries: Row[];
  review: boolean;
  reason: string;
  decision?: string;
  author: string;
  submitted: string;
  flow: string;
};
export type User = {
  id: string;
  login: string;
  label: string;
  office: string;
  status: string;
  version: number;
  locked_until: string;
  last_login: string;
  needs_reset: boolean;
};
export type Snapshot = {
  modules: string[];
  delayed: number;
  trend: { id: string; version: number; changed_at: string }[];
  reset?: { approved: boolean };
  quality: {
    delegates?: { id: string; label: string }[];
    record_id: string;
    owner_id: string;
    state: string;
    owner: string;
    reason: string;
    version: number;
  }[];
  me: User & { sid: string };
  items: Row[];
  requests: Task[];
  accounts: User[];
  kinds: Record<string, { title: string; fields: Fields; create: boolean }>;
  actions: string[];
  targets: string[];
  sessions: Fields[];
  audit: (Fields & { detail: object })[];
  inbox: Fields[];
  policy: Record<string, number>;
};
// Session IDs are public identifiers. The authentication cookie stays HttpOnly.
const changed = 'r0-session-changed';
let session = '';
let generation = 0;
function discardSession() {
  session = '';
  generation++;
  window.dispatchEvent(new Event(changed));
}
export function watchSession(reset: () => void) {
  const notify = (event: StorageEvent) => {
    if (event.key === changed || event.key === null) discardSession();
  };
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) discardSession();
  };
  window.addEventListener(changed, reset);
  window.addEventListener('storage', notify);
  window.addEventListener('pageshow', restore);
  return () => {
    window.removeEventListener(changed, reset);
    window.removeEventListener('storage', notify);
    window.removeEventListener('pageshow', restore);
  };
}
function notifyTabs() {
  // No identity or credentials are persisted. Server-side session binding is mandatory
  // even when the browser blocks local storage or the other tab is suspended.
  try {
    localStorage.setItem(changed, crypto.randomUUID());
  } catch {
    return;
  }
}
type Receipt = { found: boolean; stage?: string; code?: string; retired?: boolean };
export async function resolveIntent(intent: string) {
  let receipt = await request<Receipt>('opsReceipt', { intent });
  if (!receipt.found && !receipt.retired && window.confirm('尚无回执。确认停止此请求？服务器将阻止迟到的原请求；如已入账则返回原单。'))
    receipt = await request<Receipt>('opsReceipt', { intent, retireMissing: true });
  const message = receipt.found
    ? '已确认回执 ' + receipt.code
    : receipt.retired ? '原请求已作废，可重新办理' : '尚未确认，已保留请求号';
  return { stage: receipt.found ? receipt.stage : undefined, resolved: receipt.found || receipt.retired === true, message };
}
export async function request<T = Record<string, string>>(action: string, body: object = {}): Promise<T> {
  if (!navigator.onLine) throw new Error('网络已断开，已暂停提交');
  const current = generation;
  const response = await fetch('/api/r0/command', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-R0-Client': '1', ...(session ? { 'X-R0-Session': session } : {}) },
    body: JSON.stringify({ action, key: crypto.randomUUID(), ...body }),
  });
  const data = await response.json();
  if (current !== generation) throw new Error('会话已改变，已忽略旧响应');
  if (session && (response.status === 401 ||
      (response.status === 403 && ['view', 'opsBoard', 'tradeBoard', 'extensionBoard', 'file', 'download', 'history'].includes(action))))
    discardSession();
  if (!response.ok)
    throw Object.assign(new Error(data.error + ' · ' + String(data.trace || '').slice(0, 8)), {
      status: response.status,
    });
  if (action === 'view') session = data.me.sid;
  if (action === 'login') {
    generation++;
    session = data.sid;
    notifyTabs();
  } else if (['logout', 'password', 'factorFinish'].includes(action)) {
    discardSession();
    notifyTabs();
  }
  return data;
}
export const when = (date?: string) =>
  date ? new Date(date).toLocaleString('zh-CN', { hour12: false }) : '—';
export const title: Fields = {
  capitalDesk: '股东权益与资本流',
  biDesk: '经营分析与 BI',
  capital: '经办资本事项',
  capitalReview: '核准资本事项',
  capitalView: '查阅权益',
  capitalPay: '执行退付',
  capitalSign: '签发权益表',
  bi: '经营分析',
  biSign: '签发经营报表',
  biExport: '下载签发版',
  fxDesk: '跨公司与多币种',
  checkDesk: '好业财三方核对',
  fx: '外币经办',
  fxReview: '报价与重估审核',
  fxPay: '外币收付执行',
  groupMatch: '内部交易申报',
  groupReview: '集团抵销复核',
  checkSync: '只读采集',
  checkView: '查看三方核对',
  checkMap: '客户映射',
  checkReview: '对账复核',
  checkHandle: '差异调查',
  retailDesk: '门店与收银',
  expenseDesk: '费用与报销',
  environmentDesk: '环境监测',
  shop: '门店与终端',
  shelf: '门店价目',
  sensor: '设备与预警规则',
  pos: '门店收银',
  shopLead: '门店复核',
  expense: '经营费用',
  claim: '个人报销',
  expenseReview: '费用复核',
  claimReview: '报销复核',
  funds: '账户调拨',
  monitor: '环境值班',
  alarmReview: '预警复核',
  telemetry: '环境采集',
  active: '有效档案',
  overview: '工作概览',
  production: '养殖与报产',
  inventory: '库存与质检',
  handover: '生产交接',
  house: '鸡舍',
  standard: '检验标准',
  purchase: '采购管理',
  processing: '场存与包装',
  sales: '销售履约',
  finance: '财务结算中心',
  buy: '采购经办',
  accept: '采购验收',
  financeView: '财务全账查看',
  treasury: '资金核销',
  pay: '执行收付',
  sell: '销售经办',
  deliver: '配送签收',
  settle: '经营月结',
  packaging: '包装转换',
  consume: '场端领耗',
  cost: '成本核价',
  tenure: '任职截止',
  successor: '管理人交接',
  submit: '提交复核',
  breed: '舍群登记',
  record: '报产',
  confirm: '业务核准',
  dispatch: '发出交接',
  receive: '签收保管',
  sign: '独立核签',
  post: '库存过账',
  inspect: '送检处置',
  release: '质检复核',
  reverse: '冲销',
  close: '日结',
  stock: '库存实盘',
  approvals: '申请与复核',
  quality: '数据质量',
  users: '用户管理',
  sessions: '在线会话',
  audit: '操作审计',
  messages: '站内通知',
  profile: '安全与偏好',
  ASSIGNED: '已认领',
  FIXED: '待复检',
  CLOSED: '已关闭',
  ACTIVE: '已启用',
  DISABLED: '已停用',
  FROZEN: '已冻结',
  ARCHIVED: '已归档',
  INVITED: '待激活',
  PENDING: '待复核',
  APPROVED: '已生效',
  DRAFT: '草稿',
  REJECTED: '已退回',
  WITHDRAWN: '已撤回',
  SCHEDULED: '待生效',
  CONFIG: '系统配置',
  CONTROL: '独立复核',
  MEMBER: '业务人员',
  read: '查看',
  create: '新建',
  edit: '修改',
  review: '复核',
  freeze: '冻结',
  export: '导出',
  sensitive: '联系与开票资料',
  credit: '客户信用',
  bank: '账户引用',
  attachment: '附件',
  group: '集团',
  company: '公司档案',
  unit: '事业群',
  project: '项目档案',
  farm: '养殖场',
  station: '场站',
  organization: '组织架构',
  warehouse: '仓库',
  zone: '库区',
  location: '库位',
  supplier: '供应商',
  customer: '客户',
  dict: '数据字典',
  product: '产品',
  grade: '等级',
  material: '物料',
  pack: '包装规格',
  sku: 'SKU',
  source: '蛋品来源规则',
  template: '集团模板',
  grant: '范围授权',
  set: '权限集',
  role: '角色',
};
export const caption = (f: string) => f.split(/[@#|?]|datetime|number|date|time|file/)[0];
export const globalKind = (kind: string) =>
  !['policy', 'activation', 'grant'].includes(kind) &&
  [
    'company',
    'group',
    'unit',
    'role',
    'set',
    'dict',
    'account',
    'hold',
    'successor',
    'restore',
    'tenure',
    'security',
    'template',
  ].includes(kind);
export function download(data: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 500);
}
