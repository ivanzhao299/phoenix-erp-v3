import { ensure, field, Item } from './core';
import { Operations, Data, Doc, units, instant, calendar } from './operations-store';

function vacant(x: Operations, h: Item, at: string, qty: number, except?: string) {
  ensure(h.data.type === 'LAYER' && qty <= Number(h.data.capacity), '舍型或容量不符');
  ensure(
    !x.docs.some(
      (d) =>
        d.id !== except &&
        d.kind === 'flock' &&
        d.stage !== 'REJECTED' &&
        d.anchor === h.id &&
        (!d.data.closed || d.data.closed > at),
    ),
    '占舍时段重叠或尚未清洗验收',
  );
}
function production(x: Operations, h: Item, d: Data, skip?: string) {
  const f = x.get(d.flock, 'flock', ['ACTIVE']);
  const sku = x.item(d.sku, 'sku', h.company),
    source = x.item(sku.data.source, 'source', h.company);
  ensure(
    f.anchor === h.id &&
      sku.data.use === '原料蛋' &&
      source.data.house === h.id &&
      source.data.grades.split(',').includes(sku.data.grade),
    '舍群、来源或等级不匹配',
  );
  ensure(
    d.start! >= f.data.at! && d.start! < d.end! && d.end! <= x.now.toISOString(),
    '采集时段不在有效占栏时间内',
  );
  const p = calendar(x.c, h, new Date(d.start!));
  ensure(
    p.production === calendar(x.c, h, new Date(Date.parse(d.end!) - 1)).production,
    '一个采集段不能跨生产日',
  );
  ensure(p.production === calendar(x.c, h, x.now).production || d.reason, '迟报须说明原因');
  ensure(
    !x.docs.some(
      (r) =>
        r.kind === 'report' &&
        r.id !== skip &&
        ['PENDING', 'CONFIRMED'].includes(r.stage) &&
        r.data.flock === d.flock &&
        r.data.sku === sku.id &&
        r.data.start! < d.end! &&
        r.data.end! > d.start!,
    ),
    '该等级已有重叠采集段',
  );
  ensure(d.total === d.qty! + d.broken! + d.abnormal! && (d.total || d.reason), '分类合计不符或缺少零产原因');
  return { day: p.production, source: source.id, policy: p };
}
export function safeSource(x: Operations, r: Doc) {
  const h = x.item(r.anchor, 'house', r.company),
    f = x.get(r.data.flock, 'flock', ['ACTIVE']);
  const sku = x.item(r.data.sku, 'sku', h.company);
  ensure(
    f.anchor === h.id &&
      f.data.safe &&
      f.data.safe <= r.data.start! &&
      f.data.safe <= x.now.toISOString() &&
      f.data.file &&
      sku.data.use === '原料蛋' &&
      x.item(sku.data.source, 'source', r.company).data.house === h.id,
    '缺少安全依据、来源失效或采集处于限制期',
  );
  return { h, sku };
}
export async function husbandry(x: Operations) {
  const { b, a } = x;
  const reason = () => field(b.reason, '原因或依据', 300);
  switch (b.op) {
    case 'openFlock': {
      const h = x.item(b.house, 'house');
      x.right(h, 'breed');
      const at = instant(b.at),
        qty = units(b.qty),
        safe = instant(b.safe);
      ensure(at <= x.now.toISOString(), '入舍时间不能在未来');
      vacant(x, h, at, qty);
      return x.create('flock', 'PENDING', h, {
        qty,
        at,
        age: units(b.age, true),
        safe,
        origin: field(b.origin, '来源'),
        proof: reason(),
        file: await x.file(h),
      });
    }
    case 'rejectFlock':
    case 'approveFlock': {
      const f = x.current('flock', 'PENDING'),
        h = x.item(f.anchor, 'house');
      x.right(h, 'confirm');
      if (b.op === 'rejectFlock') {
        // Retain separation of duties even when the original applicant has left.
        const [applicant] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [f.author]);
        ensure(applicant?.person && applicant.person !== a.person, '需要不同自然人独立办理', 403);
        return x.change(f, 'REJECTED', { reviewer: a.id, signProof: reason() });
      }
      x.independent(a.id, f.author);
      x.right(h, 'breed', x.user(f.author));
      vacant(x, h, f.data.at!, f.data.qty!, f.id);
      return x.change(f, 'ACTIVE', { reviewer: a.id });
    }
    case 'flockEvent': {
      const f = x.current('flock', 'ACTIVE'),
        h = x.item(f.anchor, 'house');
      x.right(h, 'breed');
      const type = field(b.type, '事件'),
        qty = units(b.qty),
        at = instant(b.at);
      ensure(['死亡', '淘汰', '转群', '出售', '盘亏', '盘盈', '限制'].includes(type), '事件无效');
      ensure(at >= (f.data.basis || f.data.at!) && at <= x.now.toISOString(), '事件时刻不能倒序或超前');
      const target = type === '转群' ? x.item(b.target, 'house', f.company) : undefined;
      if (target) {
        x.right(target, 'breed');
        vacant(x, target, at, qty);
      }
      const safe = type === '限制' ? instant(b.safe) : undefined;
      if (safe) ensure(safe > f.data.safe! && safe > at, '新限制截止须晚于原截止与事件');
      ensure(type === '盘盈' || qty <= f.data.qty!, '存栏不足');
      // Apply safety holds immediately, even while the evidence is awaiting review.
      if (safe) await x.change(f, 'ACTIVE', { safe, basis: at });
      return x.create('event', safe ? 'APPLIED' : 'PENDING', h, {
        flock: f.id,
        referenceVersion: f.version,
        type,
        at,
        qty,
        target: target?.id,
        safe,
        proof: reason(),
      });
    }
    case 'approveEvent': {
      const d = x.current('event', 'PENDING'),
        v = d.data,
        h = x.item(d.anchor, 'house'),
        f = x.get(v.flock, 'flock', ['ACTIVE'], v.referenceVersion);
      x.right(h, 'confirm');
      x.independent(a.id, d.author);
      x.right(h, 'breed', x.user(d.author));
      const qty = f.data.qty! + (v.type === '盘盈' ? 1 : -1) * v.qty!;
      ensure(qty >= 0 && qty <= Number(h.data.capacity), '存栏或容量不符');
      if (v.target) {
        const t = x.item(v.target, 'house', h.company);
        x.right(t, 'confirm');
        x.right(t, 'breed', x.user(d.author));
        vacant(x, t, v.at!, v.qty!);
        const age = f.data.age! + Math.floor((Date.parse(v.at!) - Date.parse(f.data.at!)) / 86400000);
        await x.create('flock', 'ACTIVE', t, {
          age,
          qty: v.qty,
          at: v.at,
          origin: f.code,
          safe: f.data.safe,
          proof: f.data.proof,
          file: f.data.file,
          parent: f.id,
          ref: d.id,
          reviewer: a.id,
        });
      }
      if (!qty)
        ensure(
          !x.docs.some(
            (r) =>
              r.kind === 'report' &&
              r.data.flock === f.id &&
              (['DRAFT', 'PENDING'].includes(r.stage) ||
                (r.stage === 'CONFIRMED' &&
                  (x.quantity(r.id).posted !== r.data.qty || x.quantity(r.id).extra))),
          ),
          '尚有日报或交接未结',
        );
      await x.change(f, qty ? 'ACTIVE' : 'CLEAN', { qty, basis: v.at, ref: d.id });
      return x.change(d, 'APPLIED', { reviewer: a.id });
    }
    case 'clean': {
      const f = x.current('flock', 'CLEAN'),
        h = x.item(f.anchor, 'house');
      x.right(h, 'breed');
      ensure(
        !x.docs.some((d) => d.kind === 'cleaning' && d.stage === 'PENDING' && d.data.flock === f.id),
        '本次清洗已送核',
      );
      return x.create('cleaning', 'PENDING', h, { flock: f.id, proof: reason() });
    }
    case 'approveCleaning': {
      const d = x.current('cleaning', 'PENDING'),
        h = x.item(d.anchor, 'house'),
        f = x.get(d.data.flock, 'flock', ['CLEAN']);
      x.right(h, 'confirm');
      x.right(h, 'breed', x.user(d.author));
      x.independent(a.id, d.author);
      await x.change(f, 'CLOSED', { closed: x.now.toISOString(), ref: d.id });
      return x.change(d, 'APPLIED', { reviewer: a.id });
    }
    case 'report': {
      const f = x.get(b.flock, 'flock', ['ACTIVE']),
        h = x.item(f.anchor, 'house');
      x.right(h, 'record');
      const sku = x.item(b.sku, 'sku', f.company);
      x.right(sku, 'read');
      const data: Data = {
        flock: f.id,
        sku: sku.id,
        start: instant(b.start),
        end: instant(b.end),
        shift: field(b.shift, '班次'),
        qty: units(b.qty, true),
        broken: units(b.broken, true),
        abnormal: units(b.abnormal, true),
        total: units(b.total, true),
        reason: b.reason ? reason() : undefined,
      };
      if (data.broken || data.abnormal) data.proof = field(b.proof, '破损及异常处置凭据');
      Object.assign(data, production(x, h, data));
      ensure(
        !x.docs.some(
          (d) =>
            d.kind === 't.cost' &&
            d.data.flock === f.id &&
            d.data.trade?.production === data.day &&
            d.stage !== 'VOID',
        ),
        '已有成本申请，请先处理成本差异',
      );
      return x.create('report', b.draft === true ? 'DRAFT' : 'PENDING', h, data);
    }
    case 'submitReport':
    case 'confirmReport': {
      const submit = b.op === 'submitReport',
        r = x.current('report', submit ? 'DRAFT' : 'PENDING'),
        h = x.item(r.anchor, 'house');
      x.right(h, submit ? 'record' : 'confirm');
      const sku = x.item(r.data.sku, 'sku', h.company);
      x.right(sku, 'read');
      x.right(sku, 'read', x.user(r.author));
      x.right(h, 'record', x.user(r.author));
      if (submit) ensure(r.author === a.id, '仅限原记录人提交', 403);
      else x.independent(a.id, r.author);
      const p = production(x, h, r.data, r.id);
      ensure(p.day === r.data.day, '生产日归属已变化，请重新提交');
      return x.change(r, submit ? 'PENDING' : 'CONFIRMED', submit ? {} : { reviewer: a.id });
    }
    case 'correct': {
      const r = x.current('report', 'CONFIRMED'),
        h = x.item(r.anchor, 'house');
      x.right(h, 'record');
      x.right(x.item(r.data.sku, 'sku', h.company), 'read');
      return x.create('correction', 'PENDING', h, {
        ref: r.id,
        referenceVersion: r.version,
        qty: units(b.qty, true),
        reason: reason(),
      });
    }
    case 'approveCorrection': {
      const d = x.current('correction', 'PENDING'),
        h = x.item(d.anchor, 'house'),
        r = x.get(d.data.ref, 'report', ['CONFIRMED'], d.data.referenceVersion);
      x.right(h, 'confirm');
      x.independent(a.id, d.author);
      x.right(h, 'record', x.user(d.author));
      const sku = x.item(r.data.sku, 'sku', h.company);
      x.right(sku, 'read');
      x.right(sku, 'read', x.user(d.author));
      ensure(
        !x.docs.some(
          (o) =>
            o.kind === 't.cost' &&
            o.data.flock === r.data.flock &&
            o.data.trade?.production === r.data.day &&
            o.stage !== 'VOID',
        ),
        '成本已核认或待核认，禁止直接更正',
      );
      const q = x.quantity(r.id),
        qty = d.data.qty!;
      ensure(qty >= q.held + q.posted && !q.held, '不可低于已分配数，请先退回在途交接');
      x.get(r.data.flock, 'flock', ['ACTIVE']);
      await x.change(r, 'CONFIRMED', { qty, total: qty + r.data.broken! + r.data.abnormal!, ref: d.id });
      return x.change(d, 'APPLIED', { reviewer: a.id });
    }
    default:
      ensure(false, '未开放的养殖操作', 404);
  }
}
