import { randomUUID } from 'node:crypto';
import { ensure, field, Item, uuid, Actor, Fields } from './core';
import { Action } from './catalog';
import { operationVisible, Operations, Doc, Data, Move, calendar, units } from './operations-store';
import { leg } from './stock';

export const books = [
  'CASH',
  'AP',
  'AR',
  'STOCK',
  'FIELD',
  'CROP',
  'TRANSIT',
  'SALES',
  'COGS',
  'OPEN',
  'DUE_IN',
  'DUE_OUT',
  'LOSS',
] as const;
export type Book = (typeof books)[number];
export type Fact = {
  doc: string;
  version: number;
  line: number;
  day: string;
  debit: Book;
  credit: Book;
  amount: string;
  account: string;
  debt: string;
  party: string;
  lot: string;
};
export type Lot = {
  id: string;
  doc: string;
  sku: string;
  qty: number;
  warehouse: string;
  production: string;
  expires: string;
  origin: Fields;
  amount: string | null;
  valuationDoc?: string;
};
export const meta = (d: Doc) => d.data.trade!;
export const n = (d: Doc) => d.data.qty!;
export const total = (ds: Doc[]) => ds.reduce((s, d) => s + n(d), 0);
export function fixed(v: unknown, digits: number, zero = false) {
  const raw = field(v, '数值', 23);
  ensure(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(raw), '请输入十进制数值', 400);
  const [i, j = ''] = raw.split('.');
  ensure(j.length <= digits, '精度超出允许范围', 400);
  const result = BigInt(i + j.padEnd(digits, '0'));
  ensure(zero || result > 0n, '必须为正数', 400);
  return result;
}
export const grams = (raw: unknown, zero = false) => units(Number(fixed(raw, 3, zero)), zero);
export function allocation(amount: bigint, qty: number, done: number, count: number) {
  ensure(
    amount >= 0n &&
      [qty, done, count].every(Number.isSafeInteger) &&
      qty > 0 &&
      done >= 0 &&
      count >= 0 &&
      done + count <= qty,
    '累计数量超过来源',
  );
  const at = (q: number) => (2n * amount * BigInt(q) + BigInt(qty)) / (2n * BigInt(qty));
  return at(done + count) - at(done);
}
export function balance(rows: Fact[], book: Book) {
  return rows.reduce(
    (s, r) => s + (r.debit === book ? BigInt(r.amount) : r.credit === book ? -BigInt(r.amount) : 0n),
    0n,
  );
}
export function statement(rows: Fact[]) {
  const result: Fields = {};
  for (const k of books)
    result[k] = String(balance(rows, k) * (['AP', 'DUE_OUT', 'SALES', 'OPEN'].includes(k) ? -1n : 1n));
  result.gross = String(BigInt(result.SALES) - BigInt(result.COGS));
  result.operating = String(BigInt(result.gross) - BigInt(result.LOSS));
  result.inventory = String(
    BigInt(result.STOCK) + BigInt(result.FIELD) + BigInt(result.CROP) + BigInt(result.TRANSIT),
  );
  return result;
}
export class Business {
  readonly company: Item;
  readonly digits: number;
  readonly day: string;
  readonly currency: string;
  docs: Doc[];
  facts: Fact[] = [];
  lots: Lot[] = [];
  constructor(
    readonly x: Operations,
    readonly w: Item,
  ) {
    this.company = x.item(w.company, 'company');
    this.currency = this.company.data.currency;
    this.digits = Number(this.company.data.digits);
    ensure(
      this.currency && Number.isInteger(this.digits) && this.digits >= 0 && this.digits <= 6,
      '本币精度无效',
    );
    this.day = calendar(x.c, this.companyAsAnchor(), x.now).inventory;
    this.docs = x.docs.filter((d) => d.company === w.company);
    x.right(w, 'read');
  }
  private companyAsAnchor() {
    return { ...this.w, data: {} };
  }
  async init() {
    this.facts = await this.x.db.query(
      'SELECT *,day::text AS day FROM r2_journal WHERE company=$1 AND day<=$2 ORDER BY r2_journal.day,doc,version,line',
      [this.w.company, this.day],
    );
    this.lots = await this.x.db.query(
      'SELECT l.*,l.expires::text AS expires,l.production::text AS production,v.amount,v.doc AS "valuationDoc" FROM r1_lots l LEFT JOIN r2_values v ON v.lot=l.id WHERE l.company=$1 ORDER BY l.expires,l.production,l.id',
      [this.w.company],
    );
    return this;
  }
  amount(v: unknown, zero = false) {
    return fixed(v, this.digits, zero);
  }
  item(id: unknown, kind: string, action: Action = 'read', actor?: Actor) {
    const r = this.x.item(id, kind, this.w.company);
    this.x.right(r, action, actor);
    return r;
  }
  location(id: unknown, action: Action, purpose?: string, actor?: Actor) {
    const loc = this.item(id, 'location', action, actor),
      z = this.item(loc.data.zone, 'zone', 'read', actor);
    ensure(
      z.data.warehouse === this.w.id && (!purpose || purpose === z.data.purpose),
      '库位不属于指定仓库或用途错误',
    );
    return loc;
  }
  right(action: Action, actor?: Actor) {
    this.x.right(this.w, action, actor);
  }
  hasScope(action: Action, actor = this.x.a) {
    return this.x.c.items
      .filter(
        (i) =>
          i.company === this.w.company &&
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
        (i) =>
          this.x.c.can(actor, 'read', i) &&
          (!['warehouse', 'cash'].includes(i.kind) || this.x.c.can(actor, action, i)),
      );
  }
  full(action: Action, actor?: Actor) {
    ensure(this.hasScope(action, actor), '公司汇总需完整范围授权', 403);
  }
  requireOpen(day = this.day) {
    ensure(
      !this.docs.some(
        (d) => d.kind === 't.month' && d.stage === 'SEALED' && meta(d).period >= day.slice(0, 7),
      ),
      '财务期间已封存',
    );
  }
  by(kind: string, ref?: string) {
    return this.docs.filter(
      (d) => d.kind === 't.' + kind && (!ref || d.data.ref === ref) && d.stage !== 'VOID',
    );
  }
  current(kind: string, ...stages: string[]) {
    const d = this.x.current('t.' + kind, ...stages);
    ensure(d.anchor === this.w.id, '原单仓库不匹配', 403);
    return d;
  }
  visibleCurrent(kind: string, ...stages: string[]) {
    const d = this.current(kind, ...stages);
    ensure(operationVisible(this.x.c, this.x.a, d, this.x.docs), '原单超出当前授权', 403);
    return d;
  }
  async reject(d: Doc, proof: string) {
    // Releasing a pending hold must remain possible after the preparer leaves.
    const [author] = await this.x.db.query('SELECT person FROM r0_users WHERE id=$1', [d.author]);
    ensure(
      author?.person && this.x.a.person && author.person !== this.x.a.person,
      '需要不同自然人独立办理',
      403,
    );
    return this.x.change(d, 'VOID', { reviewer: this.x.a.id, signProof: proof });
  }
  independent(d: Doc, action: Action) {
    this.x.independent(this.x.a.id, d.author);
    this.right(action, this.x.user(d.author));
  }
  async create(kind: string, stage: string, trade: Fields, data: Data = {}, anchor = this.w) {
    this.requireOpen();
    if (trade.external)
      ensure(!this.by(kind).some((d) => meta(d).external === trade.external), '外部凭据已使用');
    const doc = await this.x.create('t.' + kind, stage, anchor, {
      ...data,
      day: this.day,
      trade: { ...trade, currency: this.currency, digits: String(this.digits) },
    });
    this.docs.unshift(doc);
    return doc;
  }
  async move(
    kind: string,
    trade: Fields,
    data: Data,
    moves: Move[],
    fresh?: { sku: Item; production: string; expires: string; origin: object; amount: bigint; wip?: number },
  ) {
    const x = this.x;
    ensure(
      !moves.some((m) =>
        this.by('count').some((d) => d.stage === 'PENDING' && d.data.location === m.location),
      ),
      '库位盘点冻结中',
    );
    ensure(
      this.docs.some((d) => d.kind === 'opening' && d.anchor === this.w.id && d.stage === 'POSTED'),
      '须先核准开仓',
    );
    const day = calendar(x.c, this.w, x.now).inventory;
    ensure(
      !this.docs.some(
        (d) => d.anchor === this.w.id && d.kind === 'close' && d.stage === 'SEALED' && d.data.day! >= day,
      ),
      '库存日已封存',
    );
    const d = await this.create(kind, 'POSTED', trade, { ...data, inventoryDay: day, moves });
    if (fresh) {
      const last = moves[moves.length - 1],
        m = fresh.wip && fresh.wip < Number(trade.good) ? moves[moves.length - 2] : last;
      ensure(
        (fresh.expires > day || (kind === 'transferIn' && m.status === 'QUARANTINE')) &&
          (fresh.production <= day || ['pack', 'transferIn'].includes(kind)),
        '批次生产日或效期无效',
      );
      const add = async (row: Move, line: number, amount: bigint, wip: boolean) => {
        await x.db.query(
          'INSERT INTO r1_lots(id,doc,line,sku,warehouse,company,qty,production,expires,origin) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [
            row.lot,
            d.id,
            line,
            fresh.sku.id,
            this.w.id,
            d.company,
            row.qty,
            fresh.production,
            fresh.expires,
            {
              ...fresh.origin,
              sku: fresh.sku.code,
              version: fresh.sku.version,
              name: fresh.sku.data.name,
              code: d.code,
              wip,
            },
          ],
        );
        await this.value(d, row.lot, amount, { source: data.ref, wip });
      };
      if (fresh.wip) {
        const complete = m === last ? 0n : allocation(fresh.amount, m.qty + last.qty, 0, m.qty);
        if (m !== last) await add(m, 1, complete, false);
        await add(last, 2, fresh.amount - complete, true);
      } else await add(m, 1, fresh.amount, false);
    }
    for (const [i, m] of moves.entries()) await leg(x, d, m.lot, m.location, m.status, m.qty, i + 1);
    return d;
  }
  async value(d: Doc, lot: string, amount: bigint, basis: object) {
    this.requireOpen();
    ensure(d.company === this.w.company && amount >= 0n && amount < 10n ** 28n, '估值公司或金额异常');
    ensure(
      (
        await this.x.db.query('SELECT FROM r1_lots WHERE id=$1 AND company=$2 AND warehouse=$3', [
          lot,
          this.w.company,
          this.w.id,
        ])
      ).length,
      '估值批次不属于当前仓库',
    );
    await this.x.db.query('INSERT INTO r2_values(lot,doc,version,amount,basis) VALUES($1,$2,$3,$4,$5)', [
      lot,
      d.id,
      d.version,
      String(amount),
      basis,
    ]);
  }
  lot(id: unknown, usable = true) {
    const l = this.lots.find((v) => v.id === uuid(id) && v.warehouse === this.w.id);
    ensure(l, '批次不在指定范围');
    this.item(l.sku, 'sku');
    if (usable) {
      ensure(l.expires > calendar(this.x.c, this.w, this.x.now).inventory, '批次已过期');
      if (l.origin.report) {
        ensure(!this.by('recall', l.origin.report).length, '来源处于召回状态');
        const r = this.x.get(l.origin.report, 'report', ['CONFIRMED']),
          f = this.x.get(r.data.flock, 'flock', ['ACTIVE', 'CLEAN', 'CLOSED']);
        ensure(f.data.safe! <= r.data.start!, '批次存在安全限制');
      }
    }
    return l;
  }
  async available(l: Lot, loc: string, qty: number, status = 'AVAILABLE') {
    const [r] = await this.x.db.query(
      'SELECT qty FROM inv_batches WHERE lot=$1 AND location=$2 AND status=$3',
      [l.id, loc, status],
    );
    ensure(Number(r?.qty) >= qty, '对应批次、库位或状态数量不足');
  }
  async post(
    d: Doc,
    debit: Book,
    credit: Book,
    amount: bigint,
    opts: { day?: string; debt?: string; party?: string; account?: string; lot?: string } = {},
  ) {
    this.requireOpen(opts.day);
    ensure(!opts.day || opts.day <= this.day, '禁止未来期间记账');
    if (opts.lot)
      ensure(
        (await this.x.db.query('SELECT FROM r1_lots WHERE id=$1 AND company=$2', [opts.lot, this.w.company]))
          .length,
        '分录批次公司不匹配',
      );
    if (opts.debt)
      ensure(
        this.docs.some((r) => r.id === opts.debt && r.company === this.w.company),
        '债项公司不匹配',
      );
    if (opts.party) ensure(this.x.c.index.get(opts.party)?.company === this.w.company, '往来方公司不匹配');
    if (opts.account) this.item(opts.account, 'cash');
    ensure(
      d.company === this.w.company && debit !== credit && amount >= 0n && amount < 10n ** 28n,
      '分录公司、科目或金额异常',
    );
    if (!amount) return;
    const line = this.facts.filter((f) => f.doc === d.id && f.version === d.version).length + 1;
    const [fact] = await this.x.db.query(
      `INSERT INTO r2_journal(doc,version,line,company,day,currency,debit,credit,amount,debt,party,account,lot)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *,day::text AS day`,
      [
        d.id,
        d.version,
        line,
        d.company,
        opts.day ?? this.day,
        this.currency,
        debit,
        credit,
        String(amount),
        opts.debt || d.id,
        opts.party,
        opts.account,
        opts.lot,
      ],
    );
    this.facts.push(fact);
  }
}
export const move = (lot: string, location: string, qty: number, status = 'AVAILABLE'): Move => ({
  lot,
  location,
  qty,
  status,
});
export const freshLot = () => randomUUID();

export async function outgoingCost(t: Business, l: Lot, qty: number) {
  ensure(l.amount !== null, '成品尚未核价');
  const [left] = await t.x.db.query('SELECT coalesce(sum(qty),0) AS qty FROM inv_batches WHERE lot=$1', [
    l.id,
  ]);
  const remaining = Number(left.qty);
  ensure(qty <= remaining, '实存不足');
  // Distribute the remaining value after all prior sales, returns, losses and transfers.
  const rows = t.facts.filter(
    (f) =>
      f.lot === l.id && f.doc !== (l.valuationDoc || l.doc) && (f.debit === 'STOCK' || f.credit === 'STOCK'),
  );
  const value = BigInt(l.amount) + balance(rows, 'STOCK');
  ensure(value >= 0n, '批次成本异常');
  return allocation(value, remaining, 0, qty);
}
