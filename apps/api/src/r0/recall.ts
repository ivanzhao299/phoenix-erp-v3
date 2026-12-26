import { ensure, field } from './core';
import { Doc, Operations } from './operations-store';
import { Business, meta, n, total } from './trade-store';

type Readable = (x: Operations, d: Doc) => boolean;
export function exposures(t: Business, recall: Doc, readable: Readable, viewer = t.x) {
  const lots = t.lots.filter((l) => l.origin.report === recall.data.ref);
  const ids = new Set(lots.map((l) => l.id));
  const affected = (kind: string) => t.by(kind).filter((d) => ids.has(d.data.lot!));
  const sales = [...affected('signed'), ...affected('retail')].map((d) => {
    const retail = d.kind === 't.retail';
    const qty = n(d) - total(t.by(retail ? 'retailBack' : 'return', d.id));
    const notice = t.by('recallNotice', recall.id).find((r) => meta(r).ticket === d.id);
    return {
      id: d.id,
      code: d.code,
      retail, party: retail ? meta(d).shop : meta(d).party,
      qty,
      original: n(d),
      notice: notice?.stage || '',
      visible: readable(viewer, d),
    };
  });
  const transit = affected('ship').map((d) => n(d) - total(t.by('signed', d.id)) - total(t.by('back', d.id)));
  for (const d of affected('restockOut')) transit.push(n(d) - total(t.by('restockIn', d.id)));
  const packagingLoss = affected('pack')
    .filter((d) => d.stage === 'POSTED')
    .reduce((sum, p) => sum + Number(meta(p).loss), 0);
  const shrink = affected('loss').filter((d) => d.stage === 'POSTED');
  return { lots, sales, transit, packagingLoss, shrink };
}

// A collection case records proof only. Stock, refunds and credits remain on their original ledgers.
export async function recallAction(t: Business, readable: Readable) {
  const { x, w } = t,
    { a, b } = x;
  t.right('release');
  const proof = field(b.proof, '核验凭据');
  const pending =
    b.task === 'ackRecall'
      ? t.current('recallNotice', 'PENDING')
      : b.task === 'verifyRecovery'
        ? t.current('recovery', 'PENDING')
        : null;
  const recall = pending ? x.get(pending.data.ref, 't.recall', ['POSTED']) : t.current('recall', 'POSTED');
  ensure(recall.anchor === w.id && !meta(recall).linked && recall.data.ref, '请由发起仓跟进原召回单');
  ensure(!t.by('recovery', recall.id).some((o) => o.stage === 'APPROVED'), '追收已核结');
  const report = x.get(recall.data.ref, 'report', ['CONFIRMED']);
  const { lots, sales, transit, packagingLoss, shrink } = exposures(t, recall, readable);
  const ids = lots.map((l) => l.id);
  const positions: { location: string }[] = await x.db.query(
    'SELECT DISTINCT location FROM inv_ledger WHERE lot=ANY($1::uuid[])',
    [ids],
  );
  const validate = (viewer: Operations) => {
    const who = viewer.a;
    t.item(report.anchor, 'house', 'release', who);
    const destinations = viewer === x ? sales : exposures(t, recall, readable, viewer).sales;
    ensure(lots.length > 0 && destinations.every((s) => s.visible), '需要全部去向的查阅权限', 403);
    for (const s of destinations) t.item(s.party, s.retail ? 'shop' : 'customer', 'read', who);
    for (const l of lots) {
      t.item(l.warehouse, 'warehouse', 'release', who);
      t.item(l.sku, 'sku', 'read', who);
    }
    for (const p of positions) t.item(p.location, 'location', 'release', who);
  };
  validate(x);
  if (pending) {
    t.independent(pending, 'release');
    const applicant = new Operations(x.db, x.c, x.user(pending.author), x.b, x.trace);
    applicant.docs = x.docs;
    applicant.users = x.users;
    applicant.now = x.now;
    validate(applicant);
  }
  if (b.task === 'notifyRecall' || b.task === 'ackRecall') {
    const ticket = sales.find((s) => s.id === (pending ? meta(pending).ticket : b.ticket));
    ensure(ticket && ticket.qty >= 0, '去向单不属于本召回或退回量异常');
    if (pending) {
      ensure(n(pending) === ticket.original, '原签收量已变化');
      return x.change(pending, 'APPROVED', { reviewer: a.id, signProof: proof });
    }
    ensure(!ticket.notice, '同一去向已登记通知');
    return t.create(
      'recallNotice',
      'PENDING',
      {
        external: field(b.external, '通知凭据号'),
        ticket: ticket.id,
        ticketCode: ticket.code,
        party: ticket.party,
      },
      { ref: recall.id, house: report.anchor, qty: ticket.original, proof, file: await x.file(w) },
    );
  }
  ensure(
    sales.every((s) => s.notice === 'APPROVED'),
    '尚有去向未核验通知',
  );
  ensure(sales.every((s) => s.qty === 0) && transit.every((q) => q === 0), '仍有未收回或在途数量');
  ensure(!t.by('retailBack').some(back => sales.some(s => s.retail && s.id === back.data.ref) &&
    !t.by('retailRefund',back.id).length), '门店退款尚未核清');
  const [movement] = await x.db.query(
    'SELECT coalesce(-sum(qty),0)::int AS amount FROM inv_ledger WHERE lot=ANY($1::uuid[]) AND doc=ANY($2::uuid[])',
    [ids, shrink.map((d) => d.id)],
  );
  const stockLoss = total(shrink);
  ensure(movement.amount === stockLoss && stockLoss >= 0, '损耗凭据与流水不符');
  const loss = packagingLoss + stockLoss;
  const [row] = await x.db.query(
    `SELECT coalesce(sum(qty),0)::int AS held,
    count(*) FILTER(WHERE qty<0 OR status NOT IN ('FROZEN','QUARANTINE'))::int AS other
    FROM inv_batches WHERE lot=ANY($1::uuid[])`,
    [ids],
  );
  ensure(
    !row.other && Number.isSafeInteger(loss) && loss >= 0 && row.held + loss === n(report),
    '隔离数量、损耗和来源不平',
  );
  if (pending) {
    ensure(n(pending) === row.held && meta(pending).loss === String(loss), '追收依据变化');
    return x.change(pending, 'APPROVED', { reviewer: a.id, signProof: proof });
  }
  ensure(b.task === 'requestRecovery' && !t.by('recovery', recall.id).length, '追收核结申请已存在');
  return t.create(
    'recovery',
    'PENDING',
    {
      external: field(b.external, '追收凭据号'),
      loss: String(loss),
      packagingLoss: String(packagingLoss),
      stockLoss: String(stockLoss),
    },
    { ref: recall.id, house: report.anchor, qty: row.held, proof, file: await x.file(w) },
  );
}
