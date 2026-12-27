import { group, groupBoard } from './group-matching';
import { fx, fxBoard } from './fx-quotes';
import { retail, retailBoard } from './retail';
import { expense, expenseBoard } from './expense';
import { monitor, monitorBoard } from './monitor';
import { trialEnabled, installed } from './trial-registry';
import { Actor, Db, ensure, event, uuid } from './core';
import { Catalog } from './catalog';
import { Body } from './identity';
import { Operations, calendar, operationVisible, wholeInventory } from './operations-store';
import { reportActions, reportAction, reportRead } from './nonconformance';
import { admissionSigners, admissionView, recordAdmission } from './admission';
import { tradeBoard, trade } from './trading';
import { daily } from './daily';
import { husbandry } from './husbandry';
import { handover, stock } from './stock';

export async function operations(db: Db, c: Catalog, a: Actor, b: Body, trace: string) {
  ensure(c.operations, '作业模块尚未安装', 403);
  ensure(a.office === 'MEMBER', '管理身份不可代办业务', 403);
  const x = await new Operations(db, c, a, b, trace).init();
  if (b.action === 'groupBoard') return groupBoard(x);
  if (b.action === 'fxBoard') return fxBoard(x);
  if (b.action === 'retailBoard') return retailBoard(x);
  if (b.action === 'expenseBoard') return expenseBoard(x);
  if (b.action === 'monitorBoard') {
    ensure(await installed(db), '监测未安装', 403);
    const on = await trialEnabled(db, '36');
    if (!on) {
      const history = await db.query("SELECT 1 FROM r3_trial WHERE module='36' AND NOT enabled");
      ensure(history.length && x.docs.some(d => d.data.trade?.module === '36' && d.company === b.company &&
        operationVisible(c, a, d, x.docs)), '监测未启用', 403);
    }
    return monitorBoard(x, on);
  }
  if (b.action === 'ncrDetail' || b.action === 'ncrExport') return reportRead(x);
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
  if (b.action === 'tradeBoard') return tradeBoard(x);
  if (b.action === 'opsBoard') {
    const selected = b.company ? uuid(b.company) : null;
    const inCompany = (company: string) => !selected || company === selected;
    const can = (id: string) => {
      const p = c.index.get(id);
      return !!p && c.can(a, 'read', p);
    };
    const whole = (id: string) => wholeInventory(c, a, c.index.get(id)!);
    const byId = new Map(x.docs.map((d) => [d.id, d]));
    const docs = x.docs
      .filter(
        (d) =>
          inCompany(d.company) &&
          !d.kind.startsWith('t.') &&
          d.kind !== 'admission' &&
          operationVisible(c, a, d, x.docs),
      )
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
          ...reportActions(x, d),
          data:
            d.kind === 'ncr'
              ? {
                  ...data,
                  assignee: x.users.find((u) => u.id === data.assignee)?.label || '原经办',
                  assignedBy: undefined,
                  reviewer: undefined,
                }
              : data,
          authorLabel: x.users.find((u) => u.id === d.author)?.label || '原经办',
          ...(d.kind === 'report' ? x.quantity(d.id) : {}),
        };
      });
    const locations = c.items
      .filter(
        (i) =>
          inCompany(i.company) &&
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
      delete origin.previous;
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
      `SELECT v.*,l.warehouse,l.company,l.sku,l.production::text,l.expires::text,l.origin,l.line,${c.trading ? "CASE WHEN EXISTS(SELECT FROM r2_values WHERE lot=l.id) THEN 'CONFIRMED' ELSE l.cost_state END" : 'l.cost_state'} AS cost_state FROM inv_batches v JOIN r1_lots l ON v.lot=l.id WHERE location=ANY($1::uuid[]) ORDER BY l.expires,l.id`,
      [locations],
    );
    const batches = rows
      .filter((r) => can(r.sku))
      .map((r) => {
        const expired = r.expires <= calendar(c, c.index.get(r.warehouse)!, x.now).inventory;
        const report = x.docs.find((d) => d.id === r.origin.report),
          f = x.docs.find((d) => d.id === report?.data.flock);
        const restricted =
          !!r.origin.report &&
          (!report || !f || !f.data.safe || !f.data.file || f.data.safe > report.data.start!);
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
            available &&
            r.cost_state === 'CONFIRMED' &&
            r.origin.parent &&
            !r.origin.wip &&
            Number(r.origin.ratio) > 0
              ? Math.floor(Number(r.qty) / Number(r.origin.ratio)) * Number(r.origin.ratio)
              : 0,
        };
      });
    const runs = await db.query(
      "SELECT warehouse,day::text,mode,at_time,result->>'digest' AS digest FROM r1_runs WHERE warehouse=ANY($1::uuid[]) ORDER BY day DESC",
      [c.items.filter((i) => i.kind === 'warehouse' && inCompany(i.company) && whole(i.id)).map((i) => i.id)],
    );
    const houses = c.items
      .filter((i) => i.kind === 'house' && inCompany(i.company) && can(i.id))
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
      (r) =>
        r.kind === 'warehouse' && inCompany(r.company) && c.active(r) && whole(r.id) && c.can(a, 'close', r),
    );
    const signers = await admissionSigners(x, candidates);
    const checklist = candidates.map((r) => admissionView(x, r, runs, signers)?.board).filter(Boolean);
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
      await db.query("INSERT INTO r0_receipts(uid,idem,fingerprint,result) VALUES($1,$2,'retired',$3)", [
        a.id,
        uuid(b.intent),
        { retired: true },
      ]);
      await event(db, a.id, 'ops.retire', uuid(b.intent), trace);
      return { found: false, retired: true };
    }
    if (!r || r.result.retired) return { found: false, retired: !!r };
    const d = x.docs.find((d) => d.id === r.result.id);
    ensure(d, '原请求已有记录，请核对原业务类型和查看范围', 403);
    ensure(operationVisible(c, a, d, x.docs), '无权回查原单', 403);
    x.right(c.index.get(d.anchor)!, 'read');
    if (d.data.location) x.right(c.index.get(d.data.location)!, 'read');
    return { found: true, ...r.result };
  }
  let d;
  switch (b.op) {
    case 'group':
      d = await group(x);
      break;
    case 'fx':
      d = await fx(x);
      break;
    case 'retail':
      d = await retail(x);
      break;
    case 'expense':
      d = await expense(x);
      break;
    case 'monitor':
      d = await monitor(x);
      break;
    case 'trade':
      d = await trade(x);
      break;
    case 'openNcr':
    case 'assignNcr':
    case 'correctNcr':
    case 'returnNcr':
    case 'closeNcr':
      d = await reportAction(x);
      break;
    case 'recordAdmission':
    case 'signAdmissionBusiness':
    case 'signAdmissionFinance':
      d = await recordAdmission(x);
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
