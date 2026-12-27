import { randomUUID } from 'node:crypto';
import { ensure, field, Item, uuid } from './core';
import { Operations, Doc, units, calendar, plus, Line } from './operations-store';
import { WmsService } from '../modules/wms/wms.service';
import { safeSource } from './safe-source';

export function destination(x: Operations, id: unknown, company?: string) {
  const loc = x.item(id, 'location', company),
    z = x.item(loc.data.zone, 'zone', loc.company),
    w = x.item(z.data.warehouse, 'warehouse', loc.company);
  ensure(
    (w.data.purpose === '原料' ||
      (['opening', 'approveOpening'].includes(String(x.b.op)) && w.data.purpose === '成品')) &&
      z.data.purpose === '待检',
    '自产蛋必须交至原料仓待检区',
  );
  return { loc, w };
}
export async function leg(
  x: Operations,
  d: Doc,
  lot: string,
  location: string,
  status: string,
  qty: number,
  index: number,
  reversal?: string,
) {
  const policy = calendar(x.c, x.item(d.anchor, 'warehouse'), x.now);
  if (x.c.trading) {
    ensure(
      !x.docs.some(
        (o) =>
          o.company === d.company &&
          o.kind === 't.month' &&
          o.stage === 'SEALED' &&
          o.data.trade!.period >= policy.inventory.slice(0, 7),
      ),
      '财务期间已封存',
    );
    ensure(
      !x.docs.some((o) => o.kind === 't.count' && o.stage === 'PENDING' && o.data.location === location),
      '库位盘点冻结中',
    );
  }
  await WmsService.postPilotLeg(x.db, {
    lot,
    location,
    doc: d.id,
    failedVoid: d.kind === 't.voidTicket' && !!d.data.trade?.failedRef,
    refundedVoid: d.kind === 't.voidTicket' && !!d.data.trade?.paymentReference,
    version: d.version,
    leg: index,
    actor: x.a.id,
    inventory: policy.inventory,
    policy,
    intent: uuid(x.b.key),
    qty,
    status,
    reversal,
  });
}
export async function establish(
  x: Operations,
  d: Doc,
  sku: Item,
  production: string,
  qty: number,
  index: number,
  line?: Line,
) {
  const standard = x.standard(sku),
    id = randomUUID(),
    { loc, w } = destination(x, d.data.location, d.company);
  const policy = calendar(x.c, w, x.now),
    expires = plus(production, Number(standard.data.life));
  ensure(expires > policy.inventory, '批次已过期');
  const origin = {
    sku: sku.code,
    name: sku.data.name,
    version: sku.version,
    unit: '枚',
    ratio: 1,
    grade: x.item(sku.data.grade, 'grade').data.name,
    standard: standard.id,
    standardVersion: standard.version,
    source: sku.data.source,
    report: line?.report,
    reportVersion: line?.version,
    location: loc.code,
    warehouse: w.code,
    code: d.code,
  };
  await x.db.query(
    `INSERT INTO r1_lots(id,doc,line,sku,warehouse,company,qty,production,expires,origin)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, d.id, index, sku.id, w.id, w.company, qty, production, expires, origin],
  );
  await leg(x, d, id, loc.id, 'QUARANTINE', qty, index);
}
export async function stock(x: Operations) {
  const { b, a } = x;
  if (b.op === 'opening') {
    const { loc, w } = destination(x, b.location);
    x.right(loc, 'stock');
    x.right(w, 'stock');
    const qty = units(b.qty, true),
      sku = qty ? x.item(b.sku, 'sku', w.company) : undefined;
    const day = calendar(x.c, w, x.now).inventory;
    ensure(w.data.purpose === '原料' || qty === 0, '门店仓须从零开场，按实际补货入账');
    if (sku) {
      x.right(sku, 'read');
      ensure(sku.data.use === '原料蛋', '仅支持经核认的原料蛋期初');
      x.standard(sku);
      const h = x.item(x.item(sku.data.source, 'source', w.company).data.house, 'house', w.company);
      ensure(x.item(h.data.farm, 'farm').data.station === w.data.station, '不能接收其他场站的期初');
    }
    const extra = b.openingLots ?? [];
    ensure(
      Array.isArray(extra) && extra.length <= 99 && (!extra.length || qty > 0),
      '多批开仓须同时填写首批数据',
    );
    const openingLots = extra.map((row) => {
      ensure(row && typeof row === 'object', '期初批次格式不正确', 400);
      const other = x.item(row.sku, 'sku', w.company),
        s = x.standard(other),
        date = field(row.production, '生产日');
      x.right(other, 'read');
      x.right(s, 'read');
      ensure(
        other.data.use === '原料蛋' &&
          x.item(x.item(other.data.source, 'source', w.company).data.farm, 'farm', w.company).data.station ===
            w.data.station,
        '期初来源不符',
      );
      ensure(
        /^\d{4}-\d\d-\d\d$/.test(date) &&
          Number.isFinite(Date.parse(date)) &&
          plus(date, 0) === date &&
          date <= day &&
          plus(date, Number(s.data.life)) > day,
        '期初生产日或效期无效',
      );
      return {
        sku: other.id,
        skuVersion: other.version,
        standard: s.id,
        standardVersion: s.version,
        qty: units(row.qty),
        production: date,
      };
    });
    const production = qty ? field(b.production, '生产日') : day;
    ensure(
      /^\d{4}-\d\d-\d\d$/.test(production) &&
        Number.isFinite(Date.parse(production)) &&
        plus(production, 0) === production &&
        production <= day,
      '期初生产日无效',
    );
    ensure(
      !x.docs.some((d) => d.kind === 'opening' && d.anchor === w.id && d.stage === 'POSTED'),
      '已经核准期初',
    );
    return x.create('opening', 'PENDING', w, {
      qty,
      openingLots,
      sku: sku?.id,
      referenceVersion: sku?.version,
      standardVersion: sku ? x.standard(sku).version : undefined,
      location: loc.id,
      day,
      from: production,
      proof: field(b.proof, '实盘及来源核认凭据'),
      file: await x.file(loc),
    });
  }
  if (b.op === 'approveOpening') {
    const d = x.current('opening', 'PENDING'),
      { loc, w } = destination(x, d.data.location, d.company);
    x.independent(a.id, d.author);
    x.right(w, 'confirm');
    x.right(loc, 'confirm');
    x.right(w, 'stock', x.user(d.author));
    x.right(loc, 'stock', x.user(d.author));
    ensure(d.data.day === calendar(x.c, w, x.now).inventory, '库存日已变，请重新盘点');
    if (d.data.qty) {
      const sku = x.item(d.data.sku, 'sku', w.company);
      x.right(sku, 'read');
      x.right(sku, 'read', x.user(d.author));
      ensure(
        sku.version === d.data.referenceVersion && x.standard(sku).version === d.data.standardVersion,
        '期初引用已变化，请重新核准',
      );
    }
    await x.change(d, 'POSTED', { reviewer: a.id });
    for (const [i, row] of (d.data.openingLots || []).entries()) {
      const sku = x.item(row.sku, 'sku', w.company),
        s = x.standard(sku);
      for (const who of [a, x.user(d.author)]) {
        x.right(sku, 'read', who);
        x.right(s, 'read', who);
      }
      ensure(
        sku.version === row.skuVersion && s.id === row.standard && s.version === row.standardVersion,
        '期初引用变化，请重审',
      );
      await establish(x, d, sku, row.production, row.qty, i + 2);
    }
    if (d.data.qty) await establish(x, d, x.item(d.data.sku, 'sku', w.company), d.data.from!, d.data.qty, 1);
    return d;
  }
  const submit = b.op === 'inspect';
  const d = submit ? null : x.current('inspection', 'PENDING');
  const lot = uuid(submit ? b.lot : d!.data.lot);
  const [r] = await x.db.query(`SELECT l.*,l.expires::text AS until FROM r1_lots l WHERE id=$1`, [lot]);
  ensure(r, '未找到批次');
  const w = x.item(r.warehouse, 'warehouse'),
    sku = x.item(r.sku, 'sku', w.company);
  const loc = x.item(submit ? b.location : d!.data.location, 'location', w.company);
  const zone = x.item(loc.data.zone, 'zone', w.company);
  ensure(zone.data.warehouse === w.id, '库位不属于批次所在仓库');
  ensure(!r.origin.wip, '在制余数需要继续包装');
  ensure(sku.data.use !== '采购及生产领用', '采购批按验收结论入账');
  const action = submit ? 'inspect' : 'release';
  x.right(sku, 'read');
  x.right(loc, action);
  x.right(w, action);
  const type = x.dictionary('R1_INSPECTION', submit ? field(b.type, '处置类型') : d!.data.type!);
  const qty = submit ? units(b.qty) : d!.data.qty!;
  if (type === '放行' && r.origin.report)
    ensure(
      !x.docs.some(
        (v) =>
          v.kind === 't.recall' &&
          v.stage === 'POSTED' &&
          v.company === w.company &&
          v.data.ref === r.origin.report,
      ),
      '召回中的来源禁止放行',
    );
  if (r.origin.parent && type === '放行') ensure(qty % Number(r.origin.ratio) === 0, '成品须整包放行');
  const options: Record<string, string[]> = {
    放行: ['QUARANTINE', 'AVAILABLE'],
    隔离破损: ['QUARANTINE', 'DAMAGED'],
    销毁: ['DAMAGED', ''],
    冻结: ['AVAILABLE', 'FROZEN'],
    退回复检: ['FROZEN', 'QUARANTINE'],
  };
  ensure(Object.prototype.hasOwnProperty.call(options, type), '处置类型无效');
  const [from, to] = options[type];
  if (from === 'FROZEN' || from === 'DAMAGED') {
    ensure(
      !x.docs.some(
        (r) =>
          r.kind === 'ncr' &&
          r.stage !== 'NCR_CLOSED' &&
          r.data.lot === lot &&
          r.data.location === loc.id &&
          r.data.to === from,
      ),
      '该批次的不合格报告尚未结案',
    );
  }
  if (!to)
    ensure(
      r.cost_state === 'UNKNOWN' &&
        (!x.c.trading || !(await x.db.query('SELECT FROM r2_values WHERE lot=$1', [lot])).length),
      '计价批须先核认损失',
    );
  const [balance] = await x.db.query(
    'SELECT qty FROM inv_batches WHERE lot=$1 AND location=$2 AND status=$3',
    [lot, loc.id, from],
  );
  ensure(Number(balance?.qty) >= qty, '对应状态实存不足');
  const standard = type === '放行' ? x.standard(sku) : undefined;
  if (standard) {
    ensure(!r.origin.wip, '在制批仅可续包');
    ensure(r.until > calendar(x.c, w, x.now).inventory, '过期不得放行');
    if (r.origin.report) {
      const report = x.get(r.origin.report, 'report', ['CONFIRMED']);
      const f = x.get(report.data.flock, 'flock', ['ACTIVE', 'CLOSED', 'CLEAN']);
      ensure(f.data.file && f.data.safe! <= report.data.start!, '来源存在安全限制');
    }
  }
  const limits = standard
    ? x.c.items.filter((i) => i.kind === 'criterion' && i.data.standard === standard.id && x.c.active(i))
    : [];
  if (standard) x.right(standard, 'read');
  const measures = limits.map((limit) => {
    x.right(limit, 'read');
    const saved = d?.data.measures?.find((v) => v.id === limit.id);
    if (d) {
      x.right(limit, 'read', x.user(d.author));
      ensure(saved?.version === limit.version, '附加指标已经更新');
    }
    const value = d ? saved?.value : (b.measures as Record<string, unknown> | undefined)?.[limit.id];
    ensure(
      typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= Number(limit.data.minimum) &&
        value <= Number(limit.data.maximum),
      '请核对附加实测指标',
    );
    return { id: limit.id, version: limit.version, value };
  });
  ensure(!d || measures.length === (d.data.measures?.length || 0), '附加检验项目发生变化');
  if (!d) {
    const value = b.value,
      sample = standard ? units(b.sample) : undefined;
    if (standard)
      ensure(
        sample! >= Number(standard.data.samples) &&
          sample! <= Number(balance.qty) &&
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= Number(standard.data.minimum) &&
          value <= Number(standard.data.maximum),
        '请核对抽样量和实测限值',
      );
    return x.create('inspection', 'PENDING', w, {
      sku: sku.id,
      location: loc.id,
      qty,
      type,
      lot,
      from,
      to,
      standard: standard?.id,
      standardVersion: standard?.version,
      sample,
      measures,
      value: standard ? Number(value) : undefined,
      proof: field(b.proof, '检验或处置证据'),
      file: await x.file(loc),
    });
  }
  x.independent(a.id, d.author);
  x.right(sku, 'read', x.user(d.author));
  if (standard) x.right(standard, 'read', x.user(d.author));
  x.right(w, 'inspect', x.user(d.author));
  x.right(loc, 'inspect', x.user(d.author));
  ensure(
    d.data.standard === standard?.id && d.data.standardVersion === standard?.version,
    '标准已变化，须重新检验',
  );
  await x.change(d, 'APPLIED', { reviewer: a.id, signProof: field(b.reason, '复核结论') });
  await leg(x, d, lot, loc.id, from, -qty, 1);
  if (to) await leg(x, d, lot, loc.id, to, qty, 2);
  return d;
}

function verifyLine(x: Operations, d: Doc, l: Line) {
  const report = x.get(l.report, 'report', ['CONFIRMED'], l.version);
  const { h, sku } = safeSource(x, report);
  const s = x.standard(sku);
  x.right(h, 'dispatch', x.user(d.author));
  x.right(sku, 'read', x.user(d.author));
  ensure(
    h.company === d.company &&
      sku.id === l.sku &&
      sku.version === l.skuVersion &&
      s.id === l.standard &&
      s.version === l.standardVersion &&
      x.quantity(report.id).remaining >= 0,
    '交接来源、标准或额度已变化',
  );
  return sku;
}
export async function handover(x: Operations) {
  const { b, a } = x;
  if (b.op === 'dispatch') {
    const { loc, w } = destination(x, b.location);
    x.right(loc, 'dispatch');
    x.right(w, 'dispatch');
    ensure(
      x.docs.some((d) => d.anchor === w.id && d.kind === 'opening' && d.stage === 'POSTED'),
      '先完成仓库期初实盘核准',
    );
    ensure(Array.isArray(b.lines) && b.lines.length > 0 && b.lines.length <= 100, '交接行数无效', 400);
    const seen = new Set<string>();
    const lines: Line[] = b.lines.map((v) => {
      ensure(v && typeof v === 'object', '交接行无效', 400);
      const r = x.get(v.report, 'report', ['CONFIRMED'], units(v.version)),
        { h, sku } = safeSource(x, r);
      x.right(h, 'dispatch');
      x.right(sku, 'read');
      const standard = x.standard(sku),
        sent = units(v.qty);
      ensure(
        h.company === w.company &&
          x.item(h.data.farm, 'farm').data.station === w.data.station &&
          !seen.has(r.id) &&
          sent <= x.quantity(r.id).remaining,
        '归属不匹配、重复行或交接余量不足',
      );
      seen.add(r.id);
      return {
        report: r.id,
        version: r.version,
        sku: sku.id,
        skuVersion: sku.version,
        production: r.data.day!,
        sent,
        accepted: 0,
        extra: 0,
        returned: 0,
        standard: standard.id,
        standardVersion: standard.version,
      };
    });
    return x.create('handover', 'SENT', w, { location: loc.id, lines, proof: field(b.proof, '交接凭据') });
  }
  const transitions: Record<string, string[]> = {
    withdraw: ['SENT'],
    reject: ['SENT', 'RECEIVED', 'FROZEN', 'SIGNED'],
    receive: ['SENT'],
    lock: ['RECEIVED'],
    sign: ['FROZEN'],
    post: ['SIGNED'],
    returnExtra: ['RECEIVED', 'FROZEN', 'SIGNED', 'POSTED'],
    confirmExtra: ['RECEIVED', 'FROZEN', 'SIGNED', 'POSTED'],
    declineExtra: ['RECEIVED', 'FROZEN', 'SIGNED', 'POSTED'],
    reverse: ['POSTED'],
    approveReverse: ['PENDING'],
  };
  const op = field(b.op, '交接动作');
  ensure(Object.prototype.hasOwnProperty.call(transitions, op), '交接动作无效', 400);
  const reversal = op === 'approveReverse' ? x.current('reversal', 'PENDING') : null;
  const d = reversal
    ? x.get(reversal.data.ref, 'handover', ['POSTED'], reversal.data.referenceVersion)
    : x.current('handover', ...transitions[op]);
  const { loc, w } = destination(x, d.data.location, d.company),
    v = d.data,
    lines = v.lines!;
  const check = (right: 'receive' | 'sign' | 'post' | 'dispatch' | 'reverse', who = a) => {
    for (const line of lines) {
      x.right(x.c.index.get(line.sku)!, 'read', who);
      x.right(x.c.index.get(line.standard)!, 'read', who);
    }
    x.right(w, right, who);
    x.right(loc, right, who);
  };
  if (op === 'confirmExtra' || op === 'declineExtra') {
    const request = d.data.returnRequest;
    ensure(request, '没有待签认的退交');
    check('dispatch');
    x.independent(request.actor, a.id);
    const basis = field(b.reason, '独立签收依据');
    if (op === 'declineExtra') return x.change(d, d.stage, { returnRequest: null, basis });
    check('receive', x.user(request.actor));
    for (const [i, l] of lines.entries()) {
      ensure(l.returned + request.amounts[i] <= l.extra, '超过待退保管量');
      l.returned += request.amounts[i];
    }
    return x.change(d, d.stage, { lines, returnRequest: null, basis, receipt: request.reference });
  }
  ensure(!d.data.returnRequest, '须先复核待退交保管量');
  if (op === 'reject' || op === 'withdraw') {
    if (op === 'withdraw') {
      check('dispatch');
      ensure(d.author === a.id, '仅限本人撤回', 403);
    } else check(d.stage === 'FROZEN' ? 'sign' : 'receive');
    ensure(
      lines.every((l) => l.extra === l.returned),
      '请先结清保管差额',
    );
    return x.change(d, 'REJECTED', { reason: field(b.reason, '退回原因') });
  }
  if (op === 'returnExtra') {
    check('receive');
    ensure(
      lines.some((l) => l.extra > l.returned),
      '没有未退保管量',
    );
    const amounts = b.actual;
    ensure(!amounts || (Array.isArray(amounts) && amounts.length === lines.length), '请核对退交行数', 400);
    let count = 0;
    const requested: number[] = [];
    for (const [i, l] of lines.entries()) {
      const rest = l.extra - l.returned,
        n = Array.isArray(amounts) ? units(amounts[i], true) : rest;
      ensure(n <= rest, '超过未退交保管量');
      requested.push(n);
      count += n;
    }
    ensure(count > 0, '本次未退交');
    return x.change(d, d.stage, {
      returnRequest: {
        actor: a.id,
        amounts: requested,
        proof: field(b.reason, '退交凭据'),
        reference: randomUUID(),
      },
    });
  }
  if (op === 'reverse' || reversal) {
    check('reverse');
    ensure(
      lines.every((l) => l.extra === l.returned),
      '请先结清差额',
    );
    if (x.c.trading)
      ensure(
        !(await x.db.query('SELECT FROM r1_lots l JOIN r2_values v ON l.id=v.lot WHERE l.doc=$1', [d.id]))
          .length,
        '已计价来源不可直接冲销',
      );
    const entries: {
      seq: string;
      doc: string;
      day: string;
      qty: number;
      lot: string;
      location: string;
      status: string;
    }[] = await x.db.query(
      `SELECT e.*,e.inventory::text AS day FROM inv_ledger e JOIN r1_lots l ON l.id=e.lot WHERE l.doc=$1 ORDER BY seq`,
      [d.id],
    );
    ensure(
      entries.length === lines.filter((l) => l.accepted > 0).length &&
        entries.every(
          (e) =>
            e.doc === d.id &&
            e.qty > 0 &&
            !x.docs.some(
              (s) =>
                s.kind === 'close' && s.anchor === d.anchor && s.stage === 'SEALED' && s.data.day! >= e.day,
            ),
        ),
      '存在下游流水或已封存',
    );
    for (const l of lines) {
      const r = x.get(l.report, 'report', ['CONFIRMED']);
      x.get(r.data.flock, 'flock', ['ACTIVE']);
    }
    if (!reversal)
      return x.create('reversal', 'PENDING', w, {
        ref: d.id,
        referenceVersion: d.version,
        reason: field(b.reason, '冲销理由'),
        location: loc.id,
      });
    x.independent(a.id, reversal.author);
    check('reverse', x.user(reversal.author));
    await x.change(reversal, 'APPLIED', { reviewer: a.id });
    for (const [i, e] of entries.entries())
      await leg(x, reversal, e.lot, e.location, e.status, -e.qty, i + 1, e.seq);
    return x.change(d, 'REVERSED', { ref: reversal.id });
  }
  check('dispatch', x.user(d.author));
  for (const l of lines) verifyLine(x, d, l);
  if (op === 'receive') {
    check('receive');
    x.independent(a.id, d.author);
    const actual = b.actual;
    ensure(Array.isArray(actual) && actual.length === lines.length, '逐行填写实际收到的枚数', 400);
    for (const [i, l] of lines.entries()) {
      const n = units(actual[i], true);
      l.accepted = Math.min(l.sent, n);
      l.extra = n - l.accepted;
    }
    ensure(
      lines.some((l) => l.accepted > 0),
      '全单未收请办理拒收',
    );
    return x.change(d, 'RECEIVED', {
      lines,
      receiver: a.id,
      receipt: field(b.proof, '签收凭据'),
      received: x.now.toISOString(),
    });
  }
  check('receive', x.user(v.receiver));
  if (op === 'lock') {
    check('receive');
    ensure(a.id === v.receiver, '由签收人冻结数量', 403);
    return x.change(d, 'FROZEN');
  }
  if (op === 'sign') {
    check('sign');
    x.independent(d.author, v.receiver, a.id);
    return x.change(d, 'SIGNED', {
      signer: a.id,
      signed: x.now.toISOString(),
      signProof: field(b.reason, '核签依据'),
    });
  }
  check('post');
  check('sign', x.user(v.signer));
  x.independent(d.author, v.receiver, v.signer);
  ensure(a.id === v.receiver, '由原签收人过账', 403);
  await x.change(d, 'POSTED', { day: calendar(x.c, w, x.now).inventory });
  for (const [i, l] of lines.entries())
    if (l.accepted) await establish(x, d, verifyLine(x, d, l), l.production, l.accepted, i + 1, l);
  return d;
}
