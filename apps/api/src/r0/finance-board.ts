import { operationVisible, Operations, Doc } from './operations-store';
import { Business, meta, balance } from './trade-store';
import { outstanding, debtBook } from './trade-rules';
import { exposures } from './recall';

const debts = new Set(['t.receipt', 't.signed', 't.return', 't.discount', 't.purchaseBack']);
const readable = (viewer: Operations, d: Doc) => operationVisible(viewer.c, viewer.a, d, viewer.docs);
export function financeBoard(t: Business, finance: boolean) {
  const { x, w } = t,
    { c, a } = x;
  const treasury = c.can(a, 'treasury', w);
  const period = finance || (t.hasScope('settle') && t.hasScope('treasury'));
  const visible = t.docs.filter((d) => {
    if (!readable(x, d)) return false;
    if (d.kind === 't.open') return treasury || finance;
    if (d.anchor !== w.id) return false;
    if (['t.month', 't.reopen'].includes(d.kind)) return period;
    return (
      (treasury || finance) &&
      (debts.has(d.kind) || ['t.payment', 't.reverseApply', 't.reversePayment'].includes(d.kind))
    );
  });
  const authorized = new Set(visible.map((d) => d.id));
  const settlements = visible.map((d) => {
    const v = meta(d),
      { id, kind, stage, code, version } = d;
    const { ref, day, allocations, file } = d.data;
    const account = v.account ? c.index.get(v.account) : undefined;
    const summary = d.data.summary as Record<string, string> | undefined;
    const debt = debts.has(kind);
    const held = debt
      ? t
          .by('payment', id)
          .filter((p) => p.stage === 'APPROVED')
          .reduce((n, p) => n + BigInt(p.data.allocations?.find((l) => l.debt === id)?.amount || 0), 0n)
      : 0n;
    return {
      id,
      kind,
      code,
      version,
      stage,
      day,
      ref: ref && authorized.has(ref) ? ref : undefined,
      party: v.party,
      project: v.project,
      period: v.period,
      account: v.account,
      amount: v.amount,
      due: v.due,
      external: v.external,
      ...(account && kind === 't.open' && stage === 'POSTED' && finance
        ? {
            balance: String(
              balance(
                t.facts.filter((r) => r.account === account.id),
                'CASH',
              ),
            ),
          }
        : {}),
      ...(summary && period
        ? {
            cash: summary.CASH,
            inventory: summary.inventory,
            ar: summary.AR,
            ap: summary.AP,
            gross: summary.periodGross,
          }
        : {}),
      ...(debt
        ? { book: debtBook(d), open: String(outstanding(t, d)), available: String(outstanding(t, d) - held) }
        : { book: v.book }),
      ...(allocations ? { allocations } : {}),
      ...(file && c.can(a, 'attachment', w) && (!account || c.can(a, 'attachment', account)) ? { file } : {}),
    };
  });
  const recalls = t.docs
    .filter(
      (d) =>
        d.anchor === w.id &&
        ['t.recall', 't.recallNotice', 't.recovery'].includes(d.kind) &&
        !meta(d).linked &&
        readable(x, d),
    )
    .map((d) => {
      const { id, code, version, stage, kind } = d;
      const { ref, day, qty, file } = d.data;
      const tickets =
        kind === 't.recall'
          ? exposures(t, d, readable)
              .sales.filter((s) => s.visible)
              .map((s) => ({ id: s.id, code: s.code, notice: s.notice, qty: s.qty }))
          : undefined;
      return {
        id,
        code,
        version,
        stage,
        kind,
        day,
        qty,
        ref,
        tickets,
        external: meta(d).external,
        ...(file && c.can(a, 'attachment', w) ? { file } : {}),
      };
    });
  const recallLots = c.can(a, 'release', w)
    ? t.lots
        .filter(
          (l) =>
            l.warehouse === w.id &&
            l.origin.report &&
            !t.by('recall', l.origin.report).length &&
            c.index.has(l.sku) &&
            c.can(a, 'read', c.index.get(l.sku)!) &&
            t.docs.some((d) => d.id === l.origin.report && d.kind === 'report' && readable(x, d)),
        )
        .map((l) => ({ id: l.id, code: l.origin.code || l.id, sku: l.sku }))
    : [];
  return { settlements, recalls, recallLots };
}
