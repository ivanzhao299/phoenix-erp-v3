import { randomUUID } from 'node:crypto';
import { Actor, Db, employed, ensure, event, field, Item, uuid } from './core';
import { Action, actions, Catalog } from './catalog';
import { Body } from './identity';
import { policyAt } from './calendar';

export type Line = {
  report: string;
  version: number;
  sku: string;
  production: string;
  sent: number;
  accepted: number;
  extra: number;
  returned: number;
  skuVersion: number;
  standard: string;
  standardVersion: number;
};
export type Move = { lot: string; location: string; status: string; qty: number };
export type Allocation = { debt: string; version: number; amount: string; project?: string };
export type Data = {
  allocations?: Allocation[];
  trade?: Record<string, string>;
  moves?: Move[];
  measures?: { id: string; version: number; value: number }[];
  openingLots?: {
    sku: string;
    skuVersion: number;
    standard: string;
    standardVersion: number;
    qty: number;
    production: string;
  }[];
  house?: string;
  warehouse?: string;
  location?: string;
  flock?: string;
  qty?: number;
  at?: string;
  safe?: string;
  age?: number;
  origin?: string;
  proof?: string;
  reason?: string;
  target?: string;
  parent?: string;
  day?: string;
  inventoryDay?: string;
  sku?: string;
  shift?: string;
  start?: string;
  end?: string;
  broken?: number;
  abnormal?: number;
  total?: number;
  source?: string;
  ref?: string;
  referenceVersion?: number;
  assignee?: string;
  assignedBy?: string;
  assignmentReason?: string;
  correction?: string;
  reversalReviewer?: string;
  returnReason?: string;
  type?: string;
  lines?: Line[];
  receiver?: string;
  signer?: string;
  reviewer?: string;
  receipt?: string;
  received?: string;
  signed?: string;
  closed?: string;
  lot?: string;
  standard?: string;
  standardVersion?: number;
  sample?: number;
  value?: number;
  result?: string;
  policy?: object;
  digest?: string;
  summary?: object;
  evaluation?: { edition: number; checks: { name: string; ok: boolean }[] };
  returnRequest?: { actor: string; amounts: number[]; reference: string; proof: string } | null;
  file?: string;
  signProof?: string;
  basis?: string;
  from?: string;
  to?: string;
};
export type Doc = {
  id: string;
  code: string;
  company: string;
  anchor: string;
  author: string;
  kind: string;
  stage: string;
  version: number;
  data: Data;
  changed_at: Date;
};
export const units = (n: unknown, zero = false) => {
  ensure(
    typeof n === 'number' && Number.isSafeInteger(n) && n >= (zero ? 0 : 1) && n <= 99999999,
    '请输入有效的整数数量',
    400,
  );
  return n;
};
export function instant(v: unknown) {
  const s = field(v, '时间');
  ensure(/T.*(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s)), '时间须包含时区', 400);
  return new Date(s).toISOString();
}
export function plus(day: string, n: number) {
  return new Date(Date.parse(day + 'T00:00:00Z') + 86400000 * n).toISOString().slice(0, 10);
}
export function calendar(c: Catalog, anchor: Item, time: Date) {
  const station = anchor.data.station || c.index.get(anchor.data.farm)?.data.station;
  return policyAt(c, c.index.get(anchor.company)!, station ? c.index.get(station) : undefined, time);
}
// Daily snapshots and their digests cannot be filtered after sealing. SKU grants are
// currently company-wide by type. A partial reader must use the scoped detail view.
export function wholeInventory(c: Catalog, actor: Actor, warehouse: Item) {
  return (
    c.can(actor, 'read', warehouse) &&
    c.items.every(
      (r) =>
        !(
          (r.kind === 'location' && c.contains(r, warehouse.id)) ||
          (r.kind === 'sku' && r.company === warehouse.company)
        ) || c.can(actor, 'read', r),
    )
  );
}

export function qualityRight(c: Catalog, actor: Actor, d: Doc, action: 'inspect' | 'stock' | 'release') {
  return [d.anchor, d.data.location].every((id) => {
    const item = id && c.index.get(id);
    return !!item && item.company === d.company && c.can(actor, 'read', item) && c.can(actor, action, item);
  });
}

export function companyTradeScope(c: Catalog, actor: Actor, company: string, action: Action) {
  return c.items
    .filter(
      (i) =>
        i.company === company &&
        [
          'cash',
          'warehouse',
          'location',
          'supplier',
          'customer',
          'sku',
          'house',
          'project',
          'driver',
          'vehicle',
          'price',
          'zone',
          'material',
          'farm',
          'station',
          'source',
          'pack',
          'grade',
          'standard',
        ].includes(i.kind),
    )
    .every(
      (i) => c.can(actor, 'read', i) && (!['warehouse', 'cash'].includes(i.kind) || c.can(actor, action, i)),
    );
}

export function operationVisible(c: Catalog, actor: Actor, d: Doc, docs: Doc[] = []): boolean {
  if (d.kind === 'ncr') {
    const src = docs.find(
      (s) =>
        s.id === d.data.ref &&
        s.kind === 'inspection' &&
        s.stage === 'APPLIED' &&
        s.version === d.data.referenceVersion &&
        s.company === d.company &&
        s.anchor === d.anchor,
    );
    if (
      !src ||
      !['FROZEN', 'DAMAGED'].includes(src.data.to || '') ||
      (['location', 'lot', 'sku', 'qty', 'to', 'type'] as const).some(
        (k) => !src.data[k] || src.data[k] !== d.data[k],
      ) ||
      !operationVisible(c, actor, src)
    )
      return false;
    if (
      !qualityRight(c, actor, d, 'inspect') &&
      !qualityRight(c, actor, d, 'release') &&
      !(actor.id === d.data.assignee && qualityRight(c, actor, d, 'stock'))
    )
      return false;
  }
  if (d.kind === 'correction' || d.kind === 'reversal') {
    const kind = d.kind === 'correction' ? 'report' : 'handover';
    const src = docs.find((s) => s.id === d.data.ref && s.kind === kind && s.company === d.company);
    if (!src || !operationVisible(c, actor, src)) return false;
  }
  const w = c.index.get(d.anchor);
  if (!w || !c.can(actor, 'read', w)) return false;
  const r = d.data;
  const read = (id: string | undefined) => {
    if (!id) return true;
    const p = c.index.get(id);
    return !!p && c.can(actor, 'read', p);
  };
  if (d.kind === 't.groupOffer' || d.kind === 't.groupPair') {
    if (r.trade?.module !== '33' || w.company !== d.company || w.kind !== 'warehouse') return false;
    const side = (offer: Doc | undefined, role:'groupMatch'|'groupReview') => {
      if (!offer || offer.kind !== 't.groupOffer' || offer.data.trade?.module !== '33') return false;
      const v = offer.data.trade, ar = v.book === 'AR';
      const scope = c.index.get(v.scopeId), party = c.index.get(v.party), hub = c.index.get(offer.anchor);
      const peer = c.index.get(v.peer);
      const src = docs.find(q=>q.id===offer.data.ref && q.kind===(ar?'t.signed':'t.receipt'));
      return !!(src && src.company===offer.company && src.anchor===offer.anchor && src.stage==='POSTED' &&
        src.data.trade?.party===v.party && src.version===offer.data.referenceVersion &&
        (ar || v.book==='AP') && peer?.kind==='company' && peer.id!==offer.company && c.active(peer) && read(peer.id) &&
        scope?.kind===(ar?'internalCustomer':'internalSupplier') && scope.data.peer===peer.id &&
        scope.data.party===v.party && scope.data.warehouse===offer.anchor && party?.kind===(ar?'customer':'supplier') &&
        hub?.kind==='warehouse' && [hub,party,scope].every(item=>item.company===offer.company && c.active(item) &&
          read(item.id) && c.can(actor,role,item)) && c.can(actor,'financeView',hub) &&
        operationVisible(c,actor,src,docs));
    };
    const ar = docs.find(q=>q.id===r.ref), ap = docs.find(q=>q.id===r.trade?.other);
    return (['groupMatch','groupReview'] as const).some(role=> d.kind==='t.groupOffer' ? side(d,role) :
      ar?.company===d.company && ar.anchor===d.anchor && ar.data.trade?.book==='AR' &&
      ap?.data.trade?.book==='AP' && ar.data.trade.peer===ap.company && ap.data.trade.peer===ar.company &&
      side(ar,role) && side(ap,role));
  }
  if (r.trade?.module === '33' || d.kind === 't.fxQuote') {
    const unit = r.trade && c.index.get(r.trade.unitId);
    return d.kind === 't.fxQuote' && r.trade?.module === '33' && w.kind === 'warehouse' && w.company === d.company &&
      !!unit && unit.kind === 'fxUnit' && unit.company === d.company && read(unit.id) &&
      (['fx', 'fxReview'] as const).some(action => c.can(actor,action,w) && c.can(actor,action,unit));
  }
  if (r.trade?.module === '31') {
    const shop = c.index.get(r.trade.shop);
    const dest = shop && c.index.get(shop.data.warehouse);
    if (!shop || shop.kind !== 'shop' || shop.company !== d.company || !dest || dest.company !== d.company ||
        ![shop.id, dest.id, r.trade.shelf, r.sku, r.location, r.target, r.trade.supply, r.trade.pack].every(read)) return false;
    if (['t.tillOut', 't.tillIn'].includes(d.kind)) {
      const target = c.index.get(r.trade.destination);
      if (w.id !== dest.id || r.location !== shop.data.location || r.trade.account !== shop.data.till ||
          !target || target.company !== d.company || target.kind !== 'cash' || !read(target.id) ||
          !read(shop.data.till)) return false;
      const sender = d.kind === 't.tillOut' && d.author === actor.id &&
        [w, shop].every(item => c.can(actor, 'pos', item));
      const loc = c.index.get(shop.data.location);
      return sender || (!!loc && [w, shop, loc, target].every(item => c.can(actor, 'treasury', item)));
    }
    const retail = (['pos', 'shopLead'] as const).some(k => c.can(actor, k, dest) && c.can(actor, k, shop));
    if (['t.shopExcess', 't.excessBack','t.shopShortage','t.shopFound'].includes(d.kind))
      return dest.id === w.id && r.location === shop.data.location && r.trade.supply === shop.data.supply &&
        ((c.can(actor, 'shopLead', dest) && c.can(actor, 'shopLead', shop)) ||
          (c.can(actor, 'receive', dest) && c.can(actor, 'receive', shop) && c.can(actor, 'post', dest)));
    if (!['t.restock', 't.restockOut', 't.restockIn'].includes(d.kind)) return dest.id === w.id && retail;
    const source = c.index.get(shop.data.supply);
    const out = d.kind === 't.restockOut';
    if (!source || source.id !== r.trade.supply || source.company !== d.company ||
        (out ? source.id !== w.id || r.trade.dest !== dest.id || r.target !== shop.data.location
          : dest.id !== w.id || r.location !== shop.data.location)) return false;
    return retail || (d.stage !== 'PENDING' && d.stage !== 'VOID' &&
      ((c.can(actor, 'dispatch', source) && c.can(actor, 'post', source)) ||
        (c.can(actor, 'receive', dest) && c.can(actor, 'receive', shop) && c.can(actor, 'post', dest))));
  }
  if (r.trade?.module === '32') {
    const v = r.trade;
    if (!['t.beneficiary', 't.spend', 't.disburse', 't.expenseUndo', 't.recoverSpend', 't.cancelSpend'].includes(d.kind) ||
        ![v.project, v.account, v.party].every(read)) return false;
    const scoped = (role: Action) => c.can(actor, role, w) &&
      (!v.project || c.can(actor, role, c.index.get(v.project)!));
    if (d.kind === 't.beneficiary') return (d.author === actor.id && scoped('claim')) || scoped('claimReview');
    const personal = v.type === 'claim';
    const payer = scoped('pay') && c.can(actor, 'treasury', w);
    if (d.kind !== 't.spend') {
      const source = docs.find(o => o.id === r.ref && o.version === r.referenceVersion && o.anchor === d.anchor &&
        o.company === d.company && o.kind === (v.undo === 'disburse' ? 't.disburse' : 't.spend') && o.stage === 'POSTED');
      return payer && (d.kind === 't.disburse' || scoped('reverse')) &&
        (!v.account || c.can(actor,'treasury',c.index.get(v.account)!)) && !!source &&
        source.data.trade?.project === v.project && operationVisible(c,actor,source,docs);
    }
    return (d.author === actor.id && scoped(personal ? 'claim' : 'expense')) ||
      scoped(personal ? 'claimReview' : 'expenseReview') || (payer && d.stage === 'POSTED');
  }
  if (r.trade?.module === '36') {
    const sensor = c.index.get(r.trade.sensor);
    if (!sensor || sensor.kind !== 'sensor' || sensor.company !== d.company ||
        sensor.data.house !== w.id || !read(sensor.id)) return false;
    if (d.kind === 't.sensorBatch' && actor.id === d.author && c.can(actor, 'telemetry', w)) return true;
    return (d.kind === 't.handle' || d.kind === 't.sensorBatch') &&
      (c.can(actor, 'monitor', w) || c.can(actor, 'alarmReview', w));
  }
  if (d.kind.startsWith('t.')) {
    if (
      ['t.sale', 't.reserve', 't.cancel', 't.load', 't.ship', 't.signed', 't.back'].includes(d.kind) &&
      ![r.trade?.party, r.trade?.priceId, r.trade?.driver, r.trade?.vehicle].every(read)
    )
      return false;
    const rights: Record<string, Action[]> = {
      't.open': ['treasury', 'financeView'],
      't.payment': ['treasury', 'financeView'],
      't.reverseApply': ['treasury', 'financeView'],
      't.reversePayment': ['treasury', 'financeView'],
      't.month': ['settle', 'financeView'],
      't.reopen': ['settle', 'financeView'],
      't.recall': ['release'],
      't.recallNotice': ['release'],
      't.recovery': ['release'],
      't.request': ['buy', 'confirm'],
      't.order': ['buy', 'receive'],
      't.arrival': ['receive', 'inspect', 'accept'],
      't.custodyBack': ['receive', 'accept'],
      't.receipt': ['buy', 'accept', 'financeView', 'treasury'],
      't.purchaseBack': ['buy', 'treasury', 'financeView'],
      't.adjust': [
        ...actions.filter((k) => k === (r.trade?.task === 'purchaseBack' ? 'buy' : 'sell')),
        'treasury',
      ],
      't.count': ['stock', 'confirm'],
      't.loss': ['stock', 'post'],
      't.transfer': ['dispatch', 'confirm'],
      't.transferOut': ['dispatch', 'post'],
      't.transferIn': ['receive', 'post'],
      't.issue': ['post', 'consume'],
      't.fieldReceive': ['post', 'consume'],
      't.restore': ['consume', 'post'],
      't.consume': ['consume', 'cost'],
      't.cost': ['cost'],
      't.sale': ['sell', 'confirm', 'post'],
      't.reserve': ['post', 'deliver'],
      't.cancel': ['post'],
      't.load': ['post', 'deliver'],
      't.ship': ['deliver', 'post', 'sell'],
      't.signed': ['deliver', 'sell', 'financeView', 'treasury'],
      't.return': ['sell', 'treasury', 'financeView'],
      't.discount': ['sell', 'treasury', 'financeView'],
      't.back': ['deliver', 'post'],
      't.work': ['packaging', 'confirm'],
      't.pack': ['packaging', 'post'],
    };
    if (
      ['t.request', 't.order', 't.arrival', 't.receipt', 't.custodyBack'].includes(d.kind) &&
      ![r.trade?.project, r.trade?.party, r.trade?.material].every(read)
    )
      return false;
    if (
      ['t.adjust', 't.purchaseBack', 't.return', 't.discount'].includes(d.kind) &&
      ![r.trade?.party, r.trade?.priceId, r.trade?.project].every(read)
    )
      return false;
    if (['t.open', 't.payment', 't.reverseApply', 't.reversePayment'].includes(d.kind)) {
      const account = c.index.get(r.trade?.account || '');
      if (
        !account ||
        account.kind !== 'cash' ||
        account.company !== d.company ||
        !read(account.id) ||
        !read(r.trade?.party) ||
        !read(r.trade?.project) ||
        !(['treasury', 'financeView'] as const).some((k) => c.can(actor, k, w) && c.can(actor, k, account))
      )
        return false;
      if (
        d.kind !== 't.open' &&
        (!r.allocations?.length ||
          !r.allocations.every((line) => {
            const debt = docs.find((o) => o.id === line.debt);
            return (
              debt &&
              ['t.receipt', 't.signed', 't.return', 't.discount', 't.purchaseBack'].includes(debt.kind) &&
              debt.anchor === d.anchor &&
              debt.company === d.company &&
              debt.stage === 'POSTED' &&
              debt.version === line.version &&
              debt.data.trade?.party === r.trade?.party &&
              debt.data.trade?.project === line.project &&
              operationVisible(c, actor, debt, docs)
            );
          }))
      )
        return false;
    }
    if (
      ['t.month', 't.reopen'].includes(d.kind) &&
      !companyTradeScope(c, actor, d.company, 'financeView') &&
      !(
        companyTradeScope(c, actor, d.company, 'settle') && companyTradeScope(c, actor, d.company, 'treasury')
      )
    )
      return false;
    if (d.kind === 't.recallNotice') {
      const signed = docs.find(
        (o) => o.id === r.trade?.ticket && ['t.signed','t.retail'].includes(o.kind) && o.company === d.company,
      );
      if (!signed || !operationVisible(c, actor, signed, docs)) return false;
    }
    if (!c.trading || !rights[d.kind]?.some((k) => c.can(actor, k, w)) || !read(r.house)) return false;
  }
  if (d.kind === 'admission') return c.can(actor, 'close', w) && wholeInventory(c, actor, w);
  if ((d.kind === 'close' || (d.kind === 'inspection' && !r.sku)) && !wholeInventory(c, actor, w))
    return false;
  return (
    [r.sku, r.standard, r.location, r.target].every(read) &&
    (!r.openingLots || r.openingLots.every((l) => read(l.sku) && read(l.standard))) &&
    (!r.measures || r.measures.every((m) => read(m.id))) &&
    (!r.lines || r.lines.every((l) => read(l.sku) && read(l.standard)))
  );
}
export class Operations {
  now: Date;
  docs: Doc[] = [];
  users: (Actor & { version?: number })[] = [];
  constructor(
    public db: Db,
    public c: Catalog,
    public a: Actor,
    public b: Body,
    public trace: string,
  ) {}
  async init() {
    this.now = (await this.db.query('SELECT clock_timestamp() AS t'))[0].t;
    this.docs = await this.db.query('SELECT * FROM r1_documents ORDER BY changed_at DESC,code');
    this.users = await this.db.query(
      `SELECT id,person,login,label,office,version FROM r0_users u WHERE status='ACTIVE' AND ${employed}`,
    );
    return this;
  }
  user(id: string | undefined) {
    const who = this.users.find((u) => u.id === id);
    ensure(who, '签认账号已失效', 403);
    return who;
  }
  item(id: unknown, kind: string, company?: string) {
    const r = this.c.index.get(uuid(id));
    ensure(
      r?.kind === kind && (!company || r.company === company) && this.c.active(r),
      '引用对象、归属或有效期不正确',
    );
    return r;
  }
  right(r: Item, action: Action, who = this.a) {
    ensure(this.c.can(who, 'read', r) && this.c.can(who, action, r), '操作超出当前授权', 403);
  }
  independent(...ids: (string | undefined)[]) {
    const people = ids.map((x) => this.user(x).person);
    ensure(new Set(people).size === people.length, '需要不同自然人独立办理', 403);
  }
  get(id: unknown, kind: string, stages: string[], version?: unknown) {
    const d = this.docs.find((x) => x.id === uuid(id));
    ensure(
      d && d.kind === kind && stages.includes(d.stage) && (version === undefined || version === d.version),
      '单据不存在、状态或版本已变化',
    );
    return d;
  }
  current(kind: string, ...stages: string[]) {
    return this.get(this.b.id, kind, stages, units(this.b.version));
  }
  async create(kind: string, stage: string, anchor: Item, data: Data) {
    const [doc] = await this.db.query(
      `INSERT INTO r1_documents(id,kind,stage,company,anchor,author,version,data)
   VALUES($1,$2,$3,$4,$5,$6,1,$7) RETURNING *`,
      [randomUUID(), kind, stage, anchor.company, anchor.id, this.a.id, data],
    );
    this.docs.unshift(doc);
    return this.step(doc);
  }
  async change(doc: Doc, stage: string, patch: Data = {}) {
    const [saved] = await this.db
      .query(
        `UPDATE r1_documents SET stage=$2,data=data||$3::jsonb,version=version+1,changed_at=now()
   WHERE id=$1 AND version=$4 RETURNING *`,
        [doc.id, stage, patch, doc.version],
      )
      .then((r) => r[0]);
    ensure(saved, '单据已变化');
    Object.assign(doc, saved);
    return this.step(doc);
  }
  private async step(d: Doc) {
    const op = field(this.b.op, '作业', 40);
    await this.db.query(
      // A seal follows its timer even when both are written in the same transaction.
      'INSERT INTO r1_steps(doc,version,actor,op,snapshot,trace,at_time) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())',
      [d.id, d.version, this.a.id, op, d, this.trace],
    );
    await event(this.db, this.a.id, 'ops.' + op, d.id, this.trace, 'OK', {
      version: d.version,
      code: d.code,
    });
    return d;
  }
  quantity(report: string) {
    let held = 0,
      posted = 0,
      extra = 0;
    for (const doc of this.docs) {
      if (doc.kind !== 'handover') continue;
      for (const l of doc.data.lines!) {
        if (l.report !== report) continue;
        extra += l.extra - l.returned;
        if (doc.stage === 'POSTED') posted += l.accepted;
        else if (['RECEIVED', 'FROZEN', 'SIGNED'].includes(doc.stage)) held += l.accepted;
        else if (doc.stage === 'SENT') held += l.sent;
      }
    }
    const normal = this.docs.find((d) => d.id === report)!.data.qty!;
    return { held, posted, extra, remaining: normal - held - posted };
  }
  dictionary(group: 'R1_INSPECTION' | 'R1_FLOCK_EVENT', value: string) {
    const item = this.c.items.find(
      (r) =>
        r.kind === 'dict' &&
        r.data.system === '1' &&
        r.data.group === group &&
        r.data.value === value &&
        this.c.active(r),
    );
    ensure(item && this.c.can(this.a, 'read', item), '作业字典不可用');
    return value;
  }
  standard(sku: Item) {
    const r = this.c.items.find(
      (r) => r.kind === 'standard' && r.company === sku.company && r.data.sku === sku.id && this.c.active(r),
    );
    ensure(r, '缺少已生效的检验标准或保质期');
    return r;
  }
  async file(anchor: Item) {
    this.right(anchor, 'attachment');
    const company = anchor.company;
    const id = uuid(this.b.file);
    const [f] = await this.db.query('SELECT id FROM r0_files WHERE company=$1 AND owner_id=$2 AND id=$3', [
      company,
      this.a.id,
      id,
    ]);
    ensure(f, '附件范围无效', 403);
    if (this.c.trading) {
      const [scope] = await this.db.query('SELECT anchor FROM r2_file_scope WHERE file=$1', [id]);
      if (this.b.op === 'trade' || this.b.op === 'retail' || this.b.op === 'expense' || this.b.op === 'fx' || scope) ensure(scope?.anchor === anchor.id, '凭据与当前作业对象不符', 403);
    }
    return id;
  }
}
