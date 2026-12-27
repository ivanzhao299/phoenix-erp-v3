import { Actor, Entry, ensure, field, Fields, Item, normalize, uuid } from './records';

// The API and the form builder use one catalogue. A prefix of @ is an approved record,
// # is a dictionary, | separates ordered workflow options. ? marks an optional field.
type Definition = { title: string; fields: Record<string, string> };
function def(title: string, fields: Record<string, string>): Definition {
  return { title, fields };
}
const scope = { scope: '范围锚点@scope', target: '档案类型@kind' };
const base = {
  name: '名称',
  start: '生效时间?datetime',
  end: '失效时间?datetime',
  note: '备注?',
  translation: '多语言显示名?',
  sort: '排序?number',
};
const org = { parent: '上级组织?@organization' };
const address = {
  contact: '联系人?',
  phone: '联系电话?',
  registration: '登记标识?',
  currency: '结算币种#SYS_CURRENCY',
  term: '账期天数number',
};
const settings = {
  timezone: '时区',
  currency: '本币#SYS_CURRENCY',
  cutoff: '生产切日time',
  digits: '金额小数位number',
  language: '默认语言|中文|老挝文|英文',
};
export const definitions: Record<string, Definition> = {
  company: def('公司档案', {
    ...settings,
    region: '国家或地区',
    registration: '登记标识',
    unit: '事业群?@unit',
  }),
  unit: def('事业群', {}),
  organization: def('组织架构', { ...org, leader: '负责人?' }),
  project: def('项目档案', { ...org, leader: '责任人' }),
  station: def('场站', { ...org, timezone: '场站时区' }),
  farm: def('养殖场', { station: '所属场站@station', purpose: '用途' }),
  house: def('鸡舍', {
    farm: '养殖场@farm',
    type: '舍型#HOUSE_TYPE',
    local: '舍号',
    capacity: '容量（羽）number',
  }),
  standard: def('检验标准', {
    sku: '适用 SKU@sku',
    indicator: '检验项目',
    unit: '计量单位',
    minimum: '下限（含）number',
    maximum: '上限（含）number',
    samples: '最低抽样枚数number',
    life: '保质天数number',
  }),
  criterion: def('补充质检指标', {
    standard: '检验标准@standard',
    indicator: '指标名称',
    unit: '单位',
    minimum: '含下限number',
    maximum: '含上限number',
  }),
  warehouse: def('仓库', {
    station: '所属场站@station',
    purpose: '仓型#PURPOSE',
    owner: '责任范围',
    category: '允许货类',
  }),
  zone: def('库区', { warehouse: '所属仓库@warehouse', purpose: '用途#PURPOSE', local: '区码' }),
  location: def('库位', { zone: '所属库区@zone', local: '位码' }),
  driver: def('配送员', { license: '资格凭据', until: '资格截止date' }),
  vehicle: def('配送车辆', { plate: '车牌标识', capacity: '载量（枚）number' }),
  cash: def('结算账户', {
    currency: '币种#SYS_CURRENCY',
    holder: '持有人',
    bank: '脱敏账户标识',
    purpose: '用途',
    type: '类别|现金|银行',
  }),
  price: def('客户价目', {
    customer: '客户@customer',
    sku: '成品@sku',
    unitPrice: '含税每枚单价number',
    channel: '渠道',
  }),
  internalCustomer: def('内部客户与销售仓', {
    peer: '对方公司@company', party: '内部客户@customer', warehouse: '销售仓@warehouse',
  }),
  internalSupplier: def('内部供应商与采购仓', {
    peer: '对方公司@company', party: '内部供应商@supplier', warehouse: '采购仓@warehouse',
  }),
  fxUnit: def('外币及精度', { currency: '外币#SYS_CURRENCY', digits: '原币小数位number' }),
  shop: def('门店与终端', {
    warehouse: '门店仓@warehouse',
    location: '店内成品位@location',
    supply: '补货仓@warehouse',
    till: '现金账户@cash',
    clearing: '电子结算账户@cash',
    terminal: '终端标识',
    channel: '收款渠道',
  }),
  shelf: def('门店价目', { shop: '门店@shop', sku: '整包成品@sku', retailPrice: '每枚售价number' }),
  sensor: def('环境监测通道', {
    house: '所属鸡舍@house',
    vendor: '采集来源',
    device: '设备稳定标识',
    model: '型号',
    channel: '通道',
    metric: '指标名称',
    measure: '标准单位',
    period: '采样间隔（分）number',
    since: '绑定自datetime',
    untilAt: '绑定至datetime',
    floor: '物理下限',
    ceiling: '物理上限',
    lower: '低值预警线',
    upper: '高值预警线',
    band: '恢复回差number',
    trigger: '连续异常次数number',
    clear: '连续恢复次数number',
    stale: '缺报分钟number',
    escalate: '升级分钟number',
    mute: '维护静默至?datetime',
    attachment: '校准证据file',
  }),
  customer: def('客户', { ...address, type: '客户类型', credit: '信用额度number', billing: '开票信息?' }),
  supplier: def('供应商', {
    ...address,
    type: '供应商类别',
    qualification: '资质截止?date',
    settlement: '结算方式',
    bank: '合成账户引用?',
    attachment: '资质附件?file',
  }),
  material: def('物料', {
    type: '类别#MATERIAL_TYPE',
    unit: '基础单位#UNIT',
    purchaseUnit: '采购单位#UNIT',
    ratio: '采购换算系数number',
    quality: '质检#QUALITY',
    expiry: '保质天数number',
    template: '集团模板?@template',
  }),
  product: def('产品', {
    purpose: '用途#PURPOSE',
    unit: '基础单位#UNIT',
    quality: '质检#QUALITY',
    template: '集团模板?@template',
  }),
  grade: def('等级', {
    product: '产品@product',
    scheme: '方案',
    min: '克数下限（含）number',
    max: '克数上限（不含）number',
    defect: '缺陷分类?',
    template: '集团模板?@template',
  }),
  pack: def('包装规格', {
    pieces: '每包枚数number',
    packs: '每箱包数number',
    split: '拆零|否|是',
    template: '集团模板?@template',
  }),
  source: def('蛋品来源规则', {
    farm: '养殖场@farm',
    house: '产蛋舍@house',
    type: '舍型#HOUSE_TYPE',
    grades: '允许等级@grades',
  }),
  sku: def('SKU 档案', {
    material: '物料?@material',
    product: '产品?@product',
    grade: '等级?@grade',
    pack: '包装规格?@pack',
    source: '来源规则?@source',
    barcode: '条码',
    use: '用途|采购及生产领用|原料蛋|包装成品',
  }),
  dict: def('数据字典', { group: '字典类型', value: '稳定值' }),
  activation: def('公司模板启用', { template: '选择集团模板@template' }),
  template: def('集团模板', { type: '适用对象|material|product|grade|pack', spec: '模板说明' }),
  account: def('人员登记', { login: '登录名', roster: '核验名册编号' }),
  hold: def('稽核保全', { mode: '执行方式|保全|解除', proof: '案件及审批依据' }),
  successor: def('管理人交接', {
    member: '接任人员@user',
    office: '交接岗位|CONFIG|CONTROL',
    proof: '核验及交接依据',
  }),
  tenure: def('任职截止', { member: '人员@user', until: '任职截止datetime', proof: '核验依据' }),
  restore: def('恢复账号', { member: '被恢复人@user' }),
  policy: def('系统参数', { ...settings, station: '覆盖场站?@station' }),
  security: def('安全策略', {
    idle: '闲置分钟number',
    hours: '会话小时number',
    failures: '失败上限number',
    lock: '锁定分钟number',
  }),
  set: def('权限集', { actions: '动作@actions' }),
  role: def('角色与权限', { set: '权限集@set', conflict: '互斥角色?@role' }),
  grant: def('数据范围规则', {
    member: '人员@user',
    role: '角色@role',
    ...scope,
    effect: '效果|允许|拒绝',
    mode: '发放方式?|岗位授权|个人特例',
    reason: '授予理由',
  }),
};
export const actions = [
  'read',
  'create',
  'edit',
  'review',
  'freeze',
  'export',
  'sensitive',
  'credit',
  'bank',
  'attachment',
  'submit',
  'breed',
  'record',
  'confirm',
  'dispatch',
  'receive',
  'sign',
  'post',
  'inspect',
  'release',
  'reverse',
  'close',
  'admissionBusiness',
  'admissionFinance',
  'stock',
  'audit',
  'sell',
  'buy',
  'accept',
  'cost',
  'consume',
  'pos',
  'fx',
  'fxReview',
  'groupMatch',
  'groupReview',
  'shopLead',
  'expense',
  'claim',
  'expenseReview',
  'claimReview',
  'telemetry',
  'monitor',
  'alarmReview',
  'packaging',
  'deliver',
  'treasury',
  'pay',
  'settle',
  'financeView',
] as const;
export type Action = (typeof actions)[number];
export function fieldRight(key: string): Action {
  if (key === 'unitPrice') return 'sell';
  if (key === 'credit' || key === 'bank' || key === 'attachment') return key;
  return 'sensitive';
}
export const privateFields = [
  'unitPrice',
  'contact',
  'phone',
  'bank',
  'billing',
  'credit',
  'roster',
  'attachment',
];
export const globalKinds = [
  'group',
  'company',
  'unit',
  'security',
  'dict',
  'account',
  'role',
  'set',
  'hold',
  'successor',
  'restore',
  'tenure',
  'template',
];
export const managed = (kind: string) =>
  globalKinds.includes(kind) || ['grant', 'policy', 'activation'].includes(kind);
export const schema = (kind: string) => ({ ...base, ...definitions[kind]?.fields }) as Fields;
export function makeEntry(input: unknown, newId: () => string): Entry {
  ensure(input && typeof input === 'object' && !Array.isArray(input), '档案格式错误', 400);
  const r = input as Entry;
  ensure(
    typeof r.kind === 'string' &&
      Object.prototype.hasOwnProperty.call(definitions, r.kind) &&
      r.data &&
      typeof r.data === 'object' &&
      !Array.isArray(r.data),
    '档案类型无效',
    400,
  );
  const allowed = schema(r.kind),
    data: Fields = {};
  for (const [k, v] of Object.entries(r.data)) {
    ensure(Object.prototype.hasOwnProperty.call(allowed, k), '未知字段 ' + k, 400);
    if (v !== '') data[k] = field(v, k, k === 'grades' ? 4096 : 500);
  }
  const version = r.version ?? 0;
  ensure(Number.isSafeInteger(version) && version >= 0, '版本错误', 400);
  const state = r.state ?? 'ACTIVE';
  ensure(
    ['ACTIVE', 'DISABLED', 'ARCHIVED'].includes(state) && (version > 0 || state === 'ACTIVE'),
    '状态变更不允许',
  );
  return {
    id: version ? uuid(r.id) : uuid(newId()),
    kind: r.kind,
    company: globalKinds.includes(r.kind) ? 'ROOT' : uuid(r.company),
    state,
    version,
    data,
  };
}
function period(d: Fields, t: number) {
  return (!d.start || Date.parse(d.start) <= t) && (!d.end || t < Date.parse(d.end));
}
export function links(r: Entry) {
  const ids = r.company === 'ROOT' ? [] : [r.company];
  for (const [k, f] of Object.entries(schema(r.kind))) {
    if (
      !f.includes('@') ||
      ['member', 'actions', 'target', 'conflict'].includes(k) ||
      !r.data[k] ||
      r.data[k] === '*'
    )
      continue;
    ids.push(...(k === 'grades' ? r.data[k].split(',') : [r.data[k]]));
  }
  return ids;
}
// Only ownership can propagate a grant. References such as SKU, policy.station and price.customer cannot.
const owners: Partial<Record<string, [string, string]>> = {
  location: ['zone', 'zone'],
  zone: ['warehouse', 'warehouse'],
  warehouse: ['station', 'station'],
  shop: ['warehouse', 'warehouse'],
  shelf: ['shop', 'shop'],
  sensor: ['house', 'house'],
  house: ['farm', 'farm'],
  farm: ['station', 'station'],
  source: ['farm', 'farm'],
  station: ['parent', 'organization'],
  organization: ['parent', 'organization'],
  project: ['parent', 'organization'],
};

export class Catalog {
  index: Map<string, Item>;
  constructor(
    public items: Item[],
    public policyHistory: Item[] = [],
    // One evaluation instant per snapshot. Rebuild it from current data at approval.
    private readonly now = Date.now(),
    public readonly safeHouses = new Set<string>(),
    public readonly operations = false,
    public readonly trading = false,
  ) {
    this.index = new Map(items.map((r) => [r.id, r]));
    ensure(this.index.size === items.length && Number.isFinite(now), '档案标识重复或核验时刻无效');
  }
  active(r: Item | undefined, t = this.now, path = new Set<string>()): boolean {
    if (
      !r ||
      path.has(r.id) ||
      r.state !== 'ACTIVE' ||
      !period(r.data, t) ||
      (r.kind !== 'group' && !Object.prototype.hasOwnProperty.call(definitions, r.kind)) ||
      globalKinds.includes(r.kind) !== (r.company === 'ROOT')
    )
      return false;
    const next = new Set([...path, r.id]);
    if (
      r.data.template &&
      r.kind !== 'activation' &&
      !this.items.some(
        (x) =>
          x.kind === 'activation' &&
          x.company === r.company &&
          x.data.template === r.data.template &&
          this.active(x, t, next),
      )
    )
      return false;
    return (
      links(r).every((id) => {
        const parent = this.index.get(id);
        return (
          !!parent &&
          (parent.company === 'ROOT' || parent.company === r.company) &&
          (id !== r.company || parent.kind === 'company') &&
          this.active(parent, t, next)
        );
      }) &&
      Object.entries(schema(r.kind)).every(
        ([k, f]) =>
          !f.includes('#') ||
          !r.data[k] ||
          this.items.some(
            (d) =>
              d.kind === 'dict' &&
              d.data.group === f.split('#')[1] &&
              d.data.value === r.data[k] &&
              d.state === 'ACTIVE' &&
              period(d.data, t),
          ),
      )
    );
  }
  // Scope is inherited only through ownership links, never through a freely chosen reference.
  contains(row: Entry, scope: string) {
    let target: Entry | undefined = row;
    const seen = new Set<string>();
    while (target && !seen.has(target.id)) {
      if (target.company !== row.company) return false;
      if (target.id === scope) return true;
      seen.add(target.id);
      const parent: [string, string] | undefined = owners[target.kind];
      if (!parent) return false;
      target = this.index.get(target.data[parent[0]]);
      if (target?.kind !== parent[1]) return false;
    }
    return false;
  }
  // An upper bound for rendering a single view, never an authorization decision.
  // Keep read for company/dictionary/template access. can() still rechecks the full
  // grant, denials, current time and scope for every action that can be displayed.
  viewActions(a: Actor): readonly Action[] {
    if (a.office !== 'MEMBER') return actions;
    const possible = new Set(['read']);
    for (const grant of this.items) {
      if (grant.kind !== 'grant' || grant.data.member !== a.id || grant.data.effect === '拒绝') continue;
      const role = this.index.get(grant.data.role);
      const set = role && this.index.get(role.data.set);
      for (const key of set?.data.actions?.split(',') || []) possible.add(key);
    }
    return actions.filter((key) => possible.has(key));
  }
  can(a: Actor, action: Action, r: Entry): boolean {
    const stored = this.index.get(r.id);
    if (stored && (stored.kind !== r.kind || stored.company !== r.company)) return false;
    return this.permitted(a, action, r);
  }
  // Only a verified template activation may project a global record into a company.
  private permitted(a: Actor, action: Action, r: Entry): boolean {
    if (!a.id || !a.person || !(actions as readonly string[]).includes(action)) return false;
    if (r.kind !== 'group' && !Object.prototype.hasOwnProperty.call(definitions, r.kind)) return false;
    if (globalKinds.includes(r.kind) !== (r.company === 'ROOT')) return false;
    if (a.office !== 'MEMBER') {
      if (a.office !== 'CONFIG' && a.office !== 'CONTROL') return false;
      if (!managed(r.kind)) return false;
      if (action === 'read' || action === 'export' || action === 'audit') return true;
      if (action === 'review') return a.office === 'CONTROL';
      return a.office === 'CONFIG';
    }
    if (r.kind === 'template')
      return (
        action === 'read' &&
        ['material', 'product', 'grade', 'pack'].includes(r.data.type) &&
        this.items.some(
          (x) =>
            x.kind === 'activation' &&
            x.data.template === r.id &&
            this.active(x) &&
            this.permitted(a, 'read', { ...r, kind: r.data.type, company: x.company }),
        )
      );
    if (['company', 'group', 'dict', 'unit'].includes(r.kind)) {
      return (
        action === 'read' &&
        this.items.some(
          (g) =>
            g.kind === 'grant' &&
            g.data.member === a.id &&
            g.data.effect === '允许' &&
            this.active(g) &&
            (r.kind !== 'company' || g.company === r.id),
        )
      );
    }
    if (managed(r.kind)) return false;
    let allow = false;
    for (const grant of this.items) {
      const d = grant.data;
      if (grant.kind !== 'grant' || d.member !== a.id || grant.company !== r.company) continue;
      // Withdrawing a role or scope may remove an allow. A denial survives frozen dependencies.
      if (d.effect === '拒绝') {
        if (grant.state !== 'ACTIVE' || !period(d, this.now)) continue;
      } else if (d.effect !== '允许' || !this.active(grant)) continue;
      if (d.target !== '*' && d.target !== r.kind) continue;
      const role = this.index.get(d.role);
      const perms = role && this.index.get(role.data.set);
      if (role?.kind !== 'role' || perms?.kind !== 'set' || !perms.data.actions?.split(',').includes(action))
        continue;
      if (d.scope !== '*' && !this.contains(r, d.scope)) continue;
      if (d.effect === '拒绝') return false;
      allow = true;
    }
    return allow;
  }
  mask(a: Actor, r: Entry, exporting = false) {
    const data = { ...r.data };
    for (const key of privateFields)
      if (data[key]) {
        if (!exporting && key !== 'roster' && this.can(a, fieldRight(key), r)) continue;
        data[key] =
          key === 'bank' || key === 'phone'
            ? '••••' + (data[key].length > 4 ? data[key].slice(-4) : '')
            : '••••';
      }
    return { ...r, data };
  }
  validate(r: Entry) {
    ensure(Object.prototype.hasOwnProperty.call(definitions, r.kind), '未安装的档案类型');
    ensure(globalKinds.includes(r.kind) === (r.company === 'ROOT'), '档案归属不正确');
    const d = r.data,
      old = this.index.get(r.id);
    ensure(
      (old?.version ?? 0) === r.version && (!old || (old.kind === r.kind && old.company === r.company)),
      '档案版本或归属已变化',
    );
    ensure(!old?.data.system && old?.state !== 'ARCHIVED', '受保护的档案');
    if (r.state !== 'ACTIVE') {
      ensure(
        old &&
          !['company', 'security', 'policy', 'account', 'hold', 'successor', 'restore', 'tenure'].includes(
            r.kind,
          ),
        '不支持此停用操作',
      );
      ensure(
        ['DISABLED', 'ARCHIVED'].includes(r.state) &&
          Object.keys(d).length === Object.keys(old.data).length &&
          Object.entries(old.data).every(([k, value]) => d[k] === value),
        '停用或归档不得改写档案',
      );
      ensure(!this.items.some((x) => x.state === 'ACTIVE' && links(x).includes(r.id)), '存在有效下游引用');
      ensure(r.state !== 'ARCHIVED' || old.state === 'DISABLED', '归档前须停用');
      return { key: null };
    }
    const t = this.now;
    for (const [k, f] of Object.entries(schema(r.kind))) {
      const v = d[k];
      if (!v && f.includes('?')) continue;
      ensure(v, '请填写 ' + f.split(/[@#|?]/)[0], 400);
      if (f.endsWith('number')) ensure(/^\d{1,12}(\.\d{1,6})?$/.test(v), '数字或精度不正确', 400);
      if (f.endsWith('datetime') || f.endsWith('date'))
        ensure(Number.isFinite(Date.parse(v)), '日期无效', 400);
      if (f.endsWith('datetime')) ensure(/(Z|[+-]\d\d:\d\d)$/.test(v), '时间必须包含时区', 400);
      if (f.includes('|')) ensure(f.split('|').slice(1).includes(v), '选项无效', 400);
      if (f.includes('#'))
        ensure(
          this.items.some(
            (x) =>
              x.kind === 'dict' && x.data.group === f.split('#')[1] && x.data.value === v && this.active(x),
          ),
          '字典项失效',
        );
      if (f.includes('@') && !['member', 'target', 'actions'].includes(k)) {
        if (k === 'scope' && v === '*') continue;
        if (k === 'grades') {
          const values = v.split(',');
          ensure(
            new Set(values).size === values.length &&
              values.every((id) => {
                const grade = this.index.get(id);
                return grade?.kind === 'grade' && grade.company === r.company && this.active(grade, t);
              }),
            '允许等级无效或跨公司',
          );
          continue;
        }
        const p = this.index.get(v);
        ensure(
          p &&
            (k === 'scope'
              ? [
                  'project',
                  'organization',
                  'warehouse',
                  'zone',
                  'location',
                  'station',
                  'farm',
                  'house',
                ].includes(p.kind)
              : p.kind === f.split('@')[1]) &&
            (p.company === r.company || p.company === 'ROOT') &&
            this.active(p, t, new Set([r.id])),
          '父级失效、成环或跨公司引用',
        );
      }
    }
    if (r.company !== 'ROOT') {
      const parent = this.index.get(r.company);
      ensure(parent?.kind === 'company' && this.active(parent), '所属公司未启用');
    }
    ensure(!d.end || Date.parse(d.end) > Math.max(t, d.start ? Date.parse(d.start) : 0), '有效期错误');
    if (d.timezone) {
      try {
        new Intl.DateTimeFormat('zh', { timeZone: d.timezone });
      } catch {
        ensure(false, '时区无效');
      }
      if (r.kind !== 'station')
        ensure(/^([01]\d|2[0-3]):[0-5]\d$/.test(d.cutoff) && /^[0-6]$/.test(d.digits), '切点或精度无效');
    }
    if (old) {
      const pins: Record<string, string[]> = {
        grade: ['product'],
        source: ['farm', 'house', 'grades'],
        product: ['purpose'],
        sku: ['product', 'material', 'grade', 'source', 'pack', 'use'],
        grant: ['member', 'effect'],
      };
      if (pins[r.kind]?.some((k) => old.data[k] !== d[k]))
        ensure(
          !this.items.some((x) => x.state === 'ACTIVE' && links(x).includes(r.id)) && r.kind !== 'grant',
          '请先处置引用或另建档案',
        );
    }
    const same = this.items.filter(
      (x) => x.company === r.company && x.kind === r.kind && x.id !== r.id && x.state !== 'ARCHIVED',
    );
    let key: string | undefined;
    if (d.registration) key = (d.region || '') + ':' + d.registration;
    if (d.template && r.kind !== 'activation')
      ensure(
        this.index.get(d.template)?.data.type === r.kind &&
          this.items.some(
            (x) =>
              x.kind === 'activation' &&
              x.company === r.company &&
              x.data.template === d.template &&
              this.active(x),
          ),
        '模板未在本公司核准',
      );
    if (r.kind === 'activation') key = d.template;
    switch (r.kind) {
      case 'cash':
        ensure(d.currency === this.index.get(r.company)?.data.currency, '只支持公司本币');
        key = normalize(d.bank);
        break;
      case 'price':
        ensure(
          this.index.get(d.sku)?.data.use === '包装成品' && Number(d.unitPrice) > 0,
          '须选择成品并设置正价',
        );
        key = [d.customer, d.sku, d.channel].join(':');
        break;
      case 'security':
        ensure(
          [d.idle, d.hours, d.failures, d.lock].every((v) => /^[1-9]\d{0,2}$/.test(v)) &&
            +d.idle <= 30 &&
            +d.hours <= 8 &&
            +d.failures <= 5 &&
            +d.lock >= 15,
          '策略低于安全底线',
        );
        key = 'security';
        break;
      case 'policy': {
        const company = this.index.get(r.company)!;
        const station = this.index.get(d.station);
        ensure(d.timezone === (station || company).data.timezone, '时区应继承公司或场站');
        ensure(station || d.cutoff === company.data.cutoff, '生产切日仅按场站覆盖');
        ensure(!old || old.data.station === d.station, '不得改变覆盖层级');
        ensure(
          d.start && !d.end && (!old || Date.parse(d.start) > Date.parse(old.data.start)),
          '请指定新的完整业务日起点，结束时由后续版本替换',
        );
        const wall = new Intl.DateTimeFormat('sv-SE', {
          timeZone: d.timezone,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        }).format(new Date(d.start));
        ensure(
          !same.some((x) => x.state === 'ACTIVE' && x.data.station === d.station),
          '同一层级请更新已有策略',
        );
        const prior = old?.data.cutoff || company.data.cutoff;
        ensure(
          wall === prior + ':00' && new Date(d.start).getUTCMilliseconds() === 0,
          '须在原生产日切点启用',
        );
        ensure(this.index.get(r.company)?.data.currency === d.currency, '公司本币不可覆盖');
        key = d.station || 'company';
        break;
      }
      case 'role':
      case 'set':
        if (r.kind === 'role' && d.conflict) {
          const holders = this.items.filter(
            (g) => g.kind === 'grant' && g.data.effect === '允许' && this.active(g),
          );
          ensure(
            !holders.some(
              (g) =>
                g.data.role === r.id &&
                holders.some(
                  (other) =>
                    other.company === g.company &&
                    other.data.member === g.data.member &&
                    other.data.role === d.conflict,
                ),
            ),
            '现有成员存在互斥职责',
          );
        }
        if (r.kind === 'set')
          ensure(
            d.actions.split(',').every((v) => (actions as readonly string[]).includes(v)),
            '权限动作无效',
          );
        key = d.name;
        break;
      case 'grant': {
        if (d.mode === '个人特例') ensure(d.end && d.reason && d.scope, '个人特例须指定范围、理由和失效时间');
        ensure(
          d.target === '*' ||
            (Object.prototype.hasOwnProperty.call(definitions, d.target) && !managed(d.target)),
          '授权类型无效',
        );
        const role = this.index.get(d.role)!;
        if (d.effect === '允许')
          ensure(
            !same.some(
              (g) =>
                g.state === 'ACTIVE' &&
                g.data.member === d.member &&
                g.data.effect === '允许' &&
                (g.data.role === role.data.conflict || this.index.get(g.data.role)?.data.conflict === d.role),
            ),
            '成员职责互斥',
          );
        key = [d.member, d.role, d.scope, d.target, d.effect].join(':');
        break;
      }
      case 'account':
        ensure(!old, '人员绑定不可覆盖');
        key = normalize(d.login);
        break;
      case 'hold':
        ensure(
          !d.start && !d.end && (!old ? d.mode === '保全' : old.data.mode === '保全' && d.mode === '解除'),
          '先登记保全，解除请变更原记录',
        );
        break;
      case 'successor':
        ensure(!old && !d.start && !d.end, '管理交接须新建并即时生效');
        break;
      case 'restore':
        ensure(!old, '恢复需单独申请');
        break;
      case 'dict':
        ensure(
          !['HOUSE_TYPE', 'INV_STOCK_STATUS', 'R1_INSPECTION', 'R1_FLOCK_EVENT'].includes(d.group) &&
            (!old || (old.data.group === d.group && old.data.value === d.value)),
          '系统字典值不可改义',
        );
        key = d.group + ':' + d.value;
        break;
      case 'zone':
      case 'location':
        key = (d.warehouse || d.zone) + ':' + d.local;
        break;
      case 'customer':
      case 'supplier':
        ensure(/^\d+$/.test(d.term), '账期须为整数');
        break;
      case 'material':
        ensure(
          +d.ratio > 0 &&
            (d.unit === d.purchaseUnit ? +d.ratio === 1 : ['包', '盒', '箱'].includes(d.purchaseUnit)) &&
            (d.unit !== '枚' || Number.isInteger(+d.ratio)),
          '采购与库存单位换算无效',
        );
        break;
      case 'grade':
        ensure(
          +d.min < +d.max &&
            !same.some(
              (x) =>
                x.state === 'ACTIVE' &&
                (!x.data.end || !d.start || Date.parse(d.start) < Date.parse(x.data.end)) &&
                (!d.end || !x.data.start || Date.parse(x.data.start) < Date.parse(d.end)) &&
                x.data.product === d.product &&
                x.data.scheme === d.scheme &&
                +x.data.min < +d.max &&
                +x.data.max > +d.min,
            ),
          '等级区间重叠或无效',
        );
        break;
      case 'pack':
        ensure(
          [d.pieces, d.packs].every((v) => /^[1-9]\d{0,5}$/.test(v)),
          '包装换算须为正整数',
        );
        break;
      case 'internalCustomer':
      case 'internalSupplier':
        ensure(d.peer!==r.company && (!old || ['peer','party','warehouse'].every(k=>d[k]===old.data[k])),
          '内部往来双方须不同，变更关系须另建档案');
        key = JSON.stringify([d.party,d.warehouse]);
        break;
      case 'fxUnit':
        ensure(
          ['0', '2', '3'].includes(d.digits) && d.currency !== this.index.get(r.company)?.data.currency,
          '须选外币及 0、2 或 3 位精度',
        );
        ensure(
          !old || (old.data.currency === d.currency && old.data.digits === d.digits),
          '币种及精度须另立新版本',
        );
        key = d.currency;
        break;
      case 'shop': {
        const zone = this.index.get(this.index.get(d.location)!.data.zone)!;
        ensure(
          // D1 packs in a finished-goods zone of the originating warehouse.
          d.warehouse !== d.supply && ['原料', '成品'].includes(this.index.get(d.supply)?.data.purpose || '') &&
            zone.data.warehouse === d.warehouse &&
            zone.data.purpose === '成品' &&
            this.index.get(d.warehouse)?.data.purpose === '成品',
          '门店须独立成品仓及对应库位',
        );
        ensure(
          d.till !== d.clearing &&
            this.index.get(d.till)?.data.type === '现金' &&
            this.index.get(d.clearing)?.data.type === '银行',
          '必须分别设置现金、电子结算账户',
        );
        ensure(
          !same.some(
            (s) =>
              s.state === 'ACTIVE' &&
              (s.data.warehouse === d.warehouse || s.data.till === d.till || s.data.clearing === d.clearing),
          ),
          '门店仓或账户已绑定',
        );
        key = normalize(d.terminal);
        break;
      }
      case 'shelf':
        ensure(
          this.index.get(d.sku)?.data.use === '包装成品' &&
            Number(d.retailPrice) > 0 &&
            (d.retailPrice.split('.')[1] || '').length <= Number(this.index.get(r.company)?.data.digits),
          '仅允许本币正价整包成品',
        );
        key = d.shop + ':' + d.sku;
        break;
      case 'sensor': {
        const start = Date.parse(d.since),
          end = Date.parse(d.untilAt);
        ensure(
          end > start &&
            [d.period, d.trigger, d.clear, d.stale, d.escalate].every((v) => /^[1-9]\d{0,4}$/.test(v)) &&
            60 % Number(d.period) === 0 &&
            +d.stale >= +d.period,
          '核对采样周期、连续次数与绑定区间',
        );
        ensure(
          [d.lower, d.upper, d.floor, d.ceiling].every((v) => /^-?\d{1,9}(\.\d{1,6})?$/.test(v)) &&
            +d.floor < +d.lower &&
            +d.lower + 2 * Number(d.band) < +d.upper &&
            +d.upper < +d.ceiling,
          '核对物理界限、预警线与回差',
        );
        const stream = (v: Fields) => JSON.stringify([v.vendor, v.device, v.channel].map(normalize));
        ensure(
          !same.some(
            (s) =>
              stream(s.data) === stream(d) &&
              Date.parse(s.data.since) < end &&
              start < Date.parse(s.data.untilAt),
          ),
          '设备通道绑定时间重叠',
        );
        if (old)
          ensure(
            Object.keys(d).every(
              (k) => ['note', 'mute', 'name', 'sort', 'translation'].includes(k) || d[k] === old.data[k],
            ),
            '已批准绑定与规则须另建非重叠版本',
          );
        key = stream(d) + ':' + start;
        break;
      }
      case 'house':
        ensure(/^[1-9]\d{0,7}$/.test(d.capacity), '容量须为正整数');
        key = d.farm + ':' + d.local;
        break;
      case 'criterion':
        ensure(
          Number(d.minimum) <= Number(d.maximum) &&
            this.index.get(d.standard)?.data.indicator !== d.indicator,
          '附加指标范围或名称无效',
        );
        key = d.standard + ':' + d.indicator;
        break;
      case 'standard':
        ensure(
          Number(d.minimum) <= Number(d.maximum) &&
            [d.samples, d.life].every((x) => /^[1-9]\d{0,3}$/.test(x)),
          '请核对检验限值、样本与保质期',
        );
        key = d.sku;
        break;
      case 'source':
        ensure(
          this.index.get(d.house)?.data.farm === d.farm && this.index.get(d.house)?.data.type === d.type,
          '来源须指向本场产蛋舍',
        );
        key = d.farm + ':' + d.house;
        break;
      case 'sku': {
        ensure(!!d.material !== !!d.product, '只允许一个库存对象');
        if (d.product) {
          const product = this.index.get(d.product)!;
          const raw = d.use === '原料蛋' && product.data.purpose === '原料' && !d.pack;
          const packed = d.use === '包装成品' && product.data.purpose === '成品' && !!d.pack;
          ensure(
            product.data.unit === '枚' &&
              (raw || packed) &&
              this.index.get(d.grade)?.data.product === d.product &&
              this.index.get(d.source)?.data.grades.split(',').includes(d.grade),
            '等级、来源或包装不匹配',
          );
        } else ensure(!d.grade && !d.pack && !d.source && d.use === '采购及生产领用', '普通物料组合错误');
        key = [d.product || d.material, d.grade, d.pack, d.source, d.use].join(':');
        break;
      }
    }
    return { key: key ? normalize(key) : null };
  }
}

// Call with a fresh snapshot and current, active identities at decision time and again at execution.
// Attachment ownership, request state, transaction locks and version writes belong to the service.
export function canApprove(c: Catalog, author: Actor, reviewer: Actor, entries: readonly Entry[]) {
  if (
    !author.person ||
    !reviewer.person ||
    author.id === reviewer.id ||
    author.person === reviewer.person ||
    !entries.length
  )
    return false;
  return entries.every((r) => {
    const old = c.index.get(r.id);
    if ((old?.version ?? 0) !== r.version || !c.can(author, 'submit', r)) return false;
    const parties = [author.id, reviewer.id];
    if (r.kind === 'grant' && parties.includes(r.data.member)) return false;
    // An assignment to either party must not be broadened indirectly by editing its role or set.
    if (
      ['role', 'set'].includes(r.kind) &&
      c.items.some(
        (g) =>
          g.kind === 'grant' &&
          g.state === 'ACTIVE' &&
          parties.includes(g.data.member) &&
          (r.kind === 'role' ? g.data.role === r.id : c.index.get(g.data.role)?.data.set === r.id),
      )
    )
      return false;
    const eligible = (actor: Actor, action: Action) =>
      c.can(actor, 'read', r) &&
      c.can(actor, action, r) &&
      (!old || (c.can(actor, action, old) && c.can(actor, 'read', old))) &&
      (managed(r.kind) ||
        privateFields.every(
          (k) =>
            r.data[k] === old?.data[k] ||
            (c.can(actor, fieldRight(k), r) && (!old || c.can(actor, fieldRight(k), old))),
        ));
    return eligible(author, old ? 'edit' : 'create') && eligible(reviewer, 'review');
  });
}
