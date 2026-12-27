import { ensure } from './core';
import { Doc } from './operations-store';
import { meta, n } from './trade-store';

// A report freezes all outstanding pieces at the current dispatch version.
// Each independent count releases only the pieces found. Only receipts move stock.
export function restockTrace(out: Doc, related: (kind: string, id: string) => Doc[]) {
  const receipts = related('restockIn', out.id);
  const events = new Map<number, Doc>();
  const reports = new Map<number, Doc>();
  const add = (version: number | undefined, doc: Doc, map: Map<number, Doc>) => {
    ensure(
      version && Number.isSafeInteger(version) && version > 0 && version <= out.version && !map.has(version),
      '门店在途版本冲突',
    );
    map.set(version, doc);
  };
  for (const doc of receipts) add(doc.data.referenceVersion, doc, events);
  const files = new Set<string>();
  for (const report of related('shopShortage', out.id)) {
    const r = report.data;
    add(r.referenceVersion, report, reports);
    const findings = related('shopFound', report.id);
    ensure(
      report.version === findings.length + 1 &&
        r.file &&
        !files.has(r.file) &&
        !r.moves?.length &&
        report.author !== out.author &&
        r.location === out.data.target &&
        r.lot === out.data.lot &&
        r.sku === out.data.sku &&
        meta(report).sent === meta(out).external &&
        report.anchor === meta(out).dest &&
        meta(report).supply === out.anchor,
      '门店短少来源或找回版本不符',
    );
    files.add(r.file);
    for (const found of findings) {
      const f = found.data;
      ensure(
        found.stage === 'POSTED' &&
          found.version === 1 &&
          found.author !== report.author &&
          found.author !== out.author &&
          f.file &&
          !files.has(f.file) &&
          !f.moves?.length &&
          f.location === r.location &&
          f.lot === r.lot &&
          f.sku === r.sku &&
          found.anchor === report.anchor &&
          meta(found).sent === meta(report).sent &&
          meta(found).supply === out.anchor,
        '门店短少找回凭据或复核人不符',
      );
      files.add(f.file);
      // Older single full recoveries did not carry an explicit dispatch version.
      const legacy = f.referenceVersion === undefined && findings.length === 1 && n(found) === n(report);
      add(legacy ? r.referenceVersion : f.referenceVersion, found, events);
    }
  }
  ensure(out.version === events.size + 1, '门店在途版本断链');
  let received = 0,
    missing = 0;
  let hold: Doc | undefined;
  const ordered: Doc[] = [];
  for (let version = 1; version <= out.version; version++) {
    const report = reports.get(version);
    if (report) {
      ensure(
        !hold &&
          n(report) > 0 &&
          n(report) === n(out) - received &&
          meta(report).received === String(received),
        '门店短少数量或来源批次不符',
      );
      missing = n(report);
      hold = report;
    }
    if (version === out.version) break;
    const event = events.get(version);
    ensure(
      event && Number.isSafeInteger(n(event)) && n(event) > 0 && n(event) % Number(meta(out).pieces) === 0,
      '门店在途数量或版本不符',
    );
    if (event.kind === 't.shopFound') {
      ensure(
        hold &&
          event.data.ref === hold.id &&
          meta(event).received === String(received) &&
          n(event) <= missing,
        '门店短少找回超过待核数量或顺序错误',
      );
      missing -= n(event);
      if (!missing) {
        ensure(
          hold.stage === 'CLOSED' && hold.data.receipt === event.id && hold.data.reviewer === event.author,
          '门店短少未结或末次找回不符',
        );
        hold = undefined;
      }
    } else {
      received += n(event);
      ensure(received + missing <= n(out), '门店短少未核实即签收');
      ordered.push(event);
    }
  }
  ensure(!hold || hold.stage === 'PENDING', '门店短少未核清');
  return { ordered, hold, missing, receivable: n(out) - received - missing };
}
