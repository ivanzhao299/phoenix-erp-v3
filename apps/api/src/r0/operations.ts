import { Actor, Db, ensure, event, uuid } from './core';
import { Catalog } from './catalog';
import { Body } from './identity';
import { Operations, calendar, operationVisible, wholeInventory } from './operations-store';
import { expansion, extensionVisible } from './expansion';
import { trade, tradeBoard, visible } from './trading';
import { preflight } from './preflight';
import { daily } from './daily';
import { husbandry } from './husbandry';
import { handover, stock } from './stock';

export async function operations(db: Db, c: Catalog, a: Actor, b: Body, trace: string) {
  ensure(a.office === 'MEMBER', '管理身份不可代办业务', 403);
  const x = await new Operations(db, c, a, b, trace).init();
  if (b.action === 'extensionBoard') return expansion(x, true);
  if (b.action === 'tradeBoard') return tradeBoard(x);
  if (b.action === 'inspectionExport') {
    // Recheck the complete displayed selection. A stale, mixed or revoked selection fails as a unit.
    const denied = '检验单范围已变化或无导出权限';
    ensure(Array.isArray(b.selection) && b.selection.length > 0 && b.selection.length <= 500, denied, 403);
    const wanted = new Set(b.selection.map(uuid));
    ensure(wanted.size === b.selection.length, denied, 403);
    const rows = x.docs.filter((d) => d.kind === 'inspection' && wanted.has(d.id));
    ensure(rows.length === wanted.size && new Set(rows.map((d) => d.company)).size === 1, denied, 403);
    const result = rows.map((d) => {
      ensure(operationVisible(c, a, d, x.docs), denied, 403);
      const { location, sku, type, qty, sample, value, standard, standardVersion, measures } = d.data;
      ensure(location && sku, denied, 403);
      for (const id of [d.anchor, location, sku, standard, ...(measures || []).map((m) => m.id)]) {
        if (!id) continue;
        const scope = c.index.get(id);
        ensure(scope && scope.company === d.company && c.can(a, 'export', scope), denied, 403);
        if (id === location || id === d.anchor) ensure(c.can(a, 'inspect', scope), denied, 403);
      }
      // No attachments, free text, signatures, raw measures or linked document graph.
      return { code: d.code, version: d.version, stage: d.stage, type, qty, sample, value, standardVersion };
    });
    const total = result.reduce((n, row) => n + Number(row.qty), 0);
    ensure(Number.isSafeInteger(total) && total > 0, '检验数量异常');
    await event(db, a.id, 'inspection-export', rows[0].company, trace, 'OK', {
      documents: rows.map((d) => ({ id: d.id, version: d.version })),
    });
    return { count: result.length, total, rows: result };
  }
  if (b.action === 'opsBoard') {
    const can = (id: string) => {
      const p = c.index.get(id);
      return !!p && c.can(a, 'read', p);
    };
    const whole = (id: string) => wholeInventory(c, a, c.index.get(id)!);
    const byId = new Map(x.docs.map((d) => [d.id, d]));
    const docs = x.docs
      .filter((d) => !d.kind.startsWith('t.') && operationVisible(c, a, d, x.docs))
      .map((d) => {
        const data = { ...d.data };
        if (data.lines)
          data.lines = data.lines.map((l) => {
            const r = byId.get(l.report);
            return {
              ...l,
              report: r && can(r.anchor) ? l.report : '受限来源',
              sku: can(l.sku) ? l.sku : '受限品目',
            };
          });
        if (
          data.file &&
          (!c.can(a, 'attachment', c.index.get(d.anchor)!) ||
            (data.location && !c.can(a, 'attachment', c.index.get(data.location)!)))
        )
          delete data.file;
        return {
          ...d,
          data,
          authorLabel: x.users.find((u) => u.id === d.author)?.label || '原经办',
          ...(d.kind === 'report' ? x.quantity(d.id) : {}),
        };
      });
    const selected = b.company ? uuid(b.company) : null;
    const locations = c.items
      .filter(
        (i) =>
          (!selected || i.company === selected) &&
          i.kind === 'location' &&
          can(i.id) &&
          can(c.index.get(i.data.zone)?.data.warehouse || ''),
      )
      .map((i) => i.id);
    const before = b.beforeSeq;
    ensure(
      before === undefined ||
        (typeof before === 'string' &&
          /^[1-9][0-9]{0,18}$/.test(before) &&
          BigInt(before) <= 9223372036854775807n),
      '无效的流水游标',
      400,
    );
    const skus = c.items.filter((i) => i.kind === 'sku' && can(i.id)).map((i) => i.id);
    const ledger = await db.query(
      `SELECT e.seq,e.doc,e.version,e.lot,e.location,e.status,e.qty,e.inventory::text,e.at_time,e.reversal,
    l.production::text,l.origin,l.warehouse,l.company,l.sku,l.line,d.code FROM inv_ledger e JOIN r1_lots l ON e.lot=l.id JOIN r1_documents d ON d.id=e.doc
    WHERE e.location=ANY($1::uuid[]) AND l.sku=ANY($2::uuid[]) AND ($3::bigint IS NULL OR e.seq<$3) ORDER BY e.seq DESC LIMIT 101`,
      [locations, skus, before ?? null],
    );
    const nextLedger = ledger.length > 100 ? String(ledger[99].seq) : null;
    if (nextLedger) ledger.pop();
    const mask = (origin: Record<string, string>) => {
      const report = byId.get(origin.report);
      if (!report || !can(report.anchor)) {
        delete origin.report;
        delete origin.reportVersion;
      }
      if (origin.parent && (!report || !can(report.anchor))) origin.parent = '受限来源';
      if (origin.source && !can(origin.source)) delete origin.source;
      if (origin.standard && !can(origin.standard)) delete origin.standard;
    };
    for (const e of ledger) mask(e.origin);
    const rows: {
      warehouse: string;
      expires: string;
      sku: string;
      status: string;
      location: string;
      qty: string;
      origin: Record<string, string>;
      cost_state: string;
    }[] = await db.query(
      `SELECT v.*,l.warehouse,l.company,l.sku,l.production::text,l.expires::text,l.origin,l.line,CASE WHEN v2.doc IS NULL THEN 'UNKNOWN' ELSE 'CONFIRMED' END AS cost_state
    FROM inv_batches v JOIN r1_lots l ON v.lot=l.id LEFT JOIN r2_values v2 ON v2.lot=l.id WHERE location=ANY($1::uuid[]) ORDER BY l.expires,l.id`,
      [locations],
    );
    const batches = rows
      .filter((r) => can(r.sku))
      .map((r) => {
        const expired = r.expires <= calendar(c, c.index.get(r.warehouse)!, x.now).inventory;
        const report = x.docs.find((d) => d.id === r.origin.report),
          f = x.docs.find((d) => d.id === report?.data.flock);
        const restricted =
          !!report &&
          (x.docs.some((d) => d.kind === 't.recall' && d.data.ref === report.id) ||
            !f ||
            f.data.safe! > report.data.start!);
        const available =
          !expired &&
          !restricted &&
          r.status === 'AVAILABLE' &&
          c.active(c.index.get(r.location)) &&
          c.active(c.index.get(r.sku));
        mask(r.origin);
        return {
          ...r,
          expired,
          restricted,
          available: available ? Number(r.qty) : 0,
          saleable:
            available && r.cost_state === 'CONFIRMED' && r.origin.parent && !r.origin.wip
              ? Math.floor(Number(r.qty) / Number(r.origin.ratio)) * Number(r.origin.ratio)
              : 0,
        };
      });
    const runs = await db.query(
      "SELECT warehouse,day::text,mode,at_time,result->>'digest' AS digest FROM r1_runs WHERE warehouse=ANY($1::uuid[]) ORDER BY day DESC",
      [c.items.filter((i) => i.kind === 'warehouse' && whole(i.id)).map((i) => i.id)],
    );
    const houses = c.items
      .filter((i) => i.kind === 'house' && can(i.id))
      .map((h) => {
        const day = calendar(c, h, x.now).production,
          flock = x.docs.find((d) => d.anchor === h.id && d.kind === 'flock' && d.stage === 'ACTIVE');
        const reports = docs.filter(
          (d) =>
            d.kind === 'report' &&
            d.stage === 'CONFIRMED' &&
            d.data.flock === flock?.id &&
            d.data.day === day,
        );
        return {
          id: h.id,
          day,
          status: !flock
            ? '未占舍'
            : !reports.length
              ? '未报'
              : reports.every((d) => !d.data.total)
                ? '零产'
                : reports.every((d) => !d.remaining && !d.held)
                  ? '已交清'
                  : '已报',
        };
      });
    const candidates = c.items.filter(
      r => r.kind === 'warehouse' && c.active(r) && whole(r.id) && c.can(a, 'close', r),
    );
    // A disabled login remains a historical signer. Resolve only the people
    // needed for authorised warehouses, never return the mapping to the client.
    const allowed = new Set(candidates.map(w => w.id));
    const signers = new Map(x.users.map(u => [u.id, u.person]));
    const missing = new Set<string>();
    for (const d of x.docs) {
      if (!allowed.has(d.anchor) || !['opening', 'close'].includes(d.kind)) continue;
      for (const id of [d.author, d.data.reviewer]) if (id && !signers.has(id)) missing.add(id);
    }
    if (missing.size) {
      const prior = await db.query('SELECT id,person FROM r0_users WHERE id::text=ANY($1::text[])', [[...missing]]);
      for (const row of prior) signers.set(row.id, row.person);
    }
    const checklist = candidates
      .map((r) => preflight(x, r, runs, signers))
      .filter(Boolean);
    return {
      checklist,
      docs,
      batches,
      ledger,
      nextLedger,
      houses,
      runs,
    };
  }
  if (b.action === 'opsReceipt') {
    const [r] = await db.query('SELECT result FROM r0_receipts WHERE uid=$1 AND idem=$2', [
      a.id,
      uuid(b.intent),
    ]);
    // This lookup and ops posting share the same transaction advisory lock.
    // A late command must never commit after the user retires its intent.
    if (!r && b.retireMissing === true) {
      await db.query(
        "INSERT INTO r0_receipts(uid,idem,fingerprint,result) VALUES($1,$2,'retired',$3)",
        [a.id, uuid(b.intent), { retired: true }],
      );
      await event(db, a.id, 'ops.retire', uuid(b.intent), trace);
      return { found: false, retired: true };
    }
    if (!r || r.result.retired) return { found: false, retired: !!r };
    const d = x.docs.find((d) => d.id === r.result.id);
    ensure(d, '原请求已有记录，请核对原业务类型和查看范围', 403);
    ensure(
      d.data.trade?.module
        ? extensionVisible(x, d)
        : d.kind.startsWith('t.')
          ? visible(x, d)
          : operationVisible(c, a, d, x.docs),
      '无权回查原单',
      403,
    );
    x.right(c.index.get(d.anchor)!, 'read');
    if (d.data.location) x.right(c.index.get(d.data.location)!, 'read');
    return { found: true, ...r.result };
  }
  let d;
  switch (b.op) {
    case 'extension': {
      const r = await expansion(x);
      ensure('id' in r, '没有生成回执');
      return { id: r.id, version: r.version, code: r.code, stage: r.stage };
    }
    case 'trade':
      d = await trade(x);
      break;
    case 'preview':
    case 'seal':
      d = await daily(x);
      break;
    case 'opening':
    case 'approveOpening':
    case 'inspect':
    case 'release':
      d = await stock(x);
      break;
    case 'dispatch':
    case 'receive':
    case 'lock':
    case 'sign':
    case 'post':
    case 'reverse':
    case 'approveReverse':
    case 'confirmExtra':
    case 'declineExtra':
    case 'returnExtra':
    case 'withdraw':
    case 'reject':
      d = await handover(x);
      break;
    default:
      d = await husbandry(x);
  }
  return { id: d.id, version: d.version, code: d.code, stage: d.stage };
}
